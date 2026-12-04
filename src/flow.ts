/**
 * WhatsAppFlow — a DB-backed state machine driving the conversation.
 *
 * Despite the name it is transport-agnostic and runs every configured channel
 * (WhatsApp via WAHA and/or Telegram) at the same time: each inbound message
 * carries its `channel`, and every reply is sent back out on the SAME channel
 * via the TransportRouter. A user chatting on Telegram is driven through
 * Telegram; a user on WhatsApp through WhatsApp — independently.
 *
 * States live in the `conversation_states` table (003_conversation_state.sql);
 * each inbound message is routed by the user's current state:
 *
 *   idle              photo             -> business-card flow 1 (extract_card job)
 *   idle              "oi" / menu       -> show menu, state=menu
 *   menu              "1" / adicionar   -> create draft, state=add_collecting
 *   menu              "2" / consultar   -> state=consult_await
 *   add_collecting    image             -> upload + embed_media, remember mediaId (stays here)
 *   add_collecting    text/"Processar"  -> enrich_text job over text + collected photos -> proposal
 *   consult_await     text              -> embedding search, send results, state=idle
 *   awaiting_decision "1"/"2"           -> confirm / reject the proposed entity
 *
 * On top of that exact routing sits an intent-classifier FALLBACK: when a state
 * can't parse a free-text message (a stray query at the menu, a sentence in
 * idle), `tryRouteByIntent` asks one cheap LLM call what the user wants and jumps
 * into the matching flow instead of answering "não entendi". The state machine
 * still owns every step; the classifier only decides where to re-enter it.
 *
 * Heavy lifting (OCR / web enrichment / embedding) runs out of band in the
 * worker that drains the `jobs` table; this class only enqueues and messages.
 */

import { createHash, randomUUID } from 'node:crypto';

import type { OpenRouterChat } from './agent/OpenRouterChat.js';
import { log, logErr } from './log.js';
import { ptBR } from './messages.pt-BR.js';
import type { EmbeddingClient } from './embeddings/EmbeddingClient.js';
import type { Repository } from './repository/Repository.js';
import type { Storage } from './storage/Storage.js';
import type { Collection, ConversationState, Entity, EntityMatch, JobType } from './types/domain.js';
import type { Channel, IncomingMessage, MessageTransport } from './transport/MessageTransport.js';
import type { TransportRouter } from './transport/TransportRouter.js';
import type { VoiceTranscriber } from './voice/DeepgramClient.js';

/** Consultar tuning. */
const CONSULT_MAX_RESULTS = 3; // businesses shown to the user
const CONSULT_COLLECTION_MAX = 10; // businesses shown when listing a whole collection
const CONSULT_MAX_MEDIA = 3; // images per business
const CONSULT_CANDIDATES = 8; // vector candidates fetched before reranking
const CONSULT_MIN_SIMILARITY = 0.25; // floor to drop obvious noise pre-rerank
// Fallback (rerank unavailable): keep only candidates within this cosine gap of
// the top hit, since similarity has a high, compressed baseline here.
const CONSULT_FALLBACK_GAP = 0.06;

export class WhatsAppFlow {
  constructor(
    private readonly transports: TransportRouter,
    private readonly repo: Repository,
    private readonly embeddings: EmbeddingClient,
    private readonly storage: Storage,
    private readonly chat: OpenRouterChat,
    private readonly rerankModel: string,
    /** Optional speech-to-text; when absent, voice messages ask the user to type. */
    private readonly voice?: VoiceTranscriber,
  ) {}

  /** Wire this as every transport's message handler. */
  handle = async (msg: IncomingMessage): Promise<void> => {
    const transport = this.transports.get(msg.channel);
    try {
      log('flow', `handle message id=${msg.id} channel=${msg.channel} from=${msg.from} type=${msg.type}`);
      const user = await this.repo.upsertUserByWaId(msg.from, {
        name: msg.from,
        contact: msg.from,
        waId: msg.from,
      });
      await this.repo.updateUser(user.id, { lastSeenAt: new Date().toISOString() });
      await transport.markSeen?.(msg);

      // Voice: transcribe audio to text, then route exactly like a typed message.
      if (msg.type === 'audio') {
        const transcript = await this.transcribeVoice(msg, transport);
        if (!transcript) return; // transcribeVoice already messaged the user
        msg = { ...msg, type: 'text', text: transcript, media: undefined };
      }

      let text = (msg.text ?? '').trim();
      const hasDownloadableMedia = Boolean(msg.media?.url || msg.media?.base64);
      const mediaSignalled =
        msg.type === 'image' ||
        msg.type === 'document' ||
        msg.type === 'video' ||
        msg.type === 'audio' ||
        msg.type === 'other' ||
        Boolean(msg.media);

      // Media was announced but we can't fetch the bytes (WAHA media download off).
      if (mediaSignalled && !hasDownloadableMedia) {
        logErr('flow', `media present but not downloadable (type=${msg.type}); check transport media config`);
        await transport.sendText(msg.chatId, ptBR.askForPhoto);
        return;
      }

      const state = await this.repo.getConversationState(user.id);
      log('flow', `state=${state.state} hasMedia=${hasDownloadableMedia}`);

      // Global escape hatch: "0" from anywhere, or a message that is ONLY a
      // greeting, opens the menu. A greeting that carries a real request
      // ("Bom dia, quero buscar lojas náuticas") is NOT swallowed — we strip the
      // greeting and let the request flow on to the state machine / classifier.
      if (!hasDownloadableMedia && msg.type === 'text') {
        const greet = parseGreeting(text);
        if (text === '0' || greet.showMenu) {
          // Don't abandon an in-progress card capture: process it first so the
          // photos the user already sent aren't silently dropped.
          if (await this.flushCardCaptureIfPending(user.id, msg.chatId, state, transport)) return;
          log('flow', `${text === '0' ? '"0"' : 'greeting'} -> menu`);
          await this.showMenu(user.id, msg.chatId, transport);
          return;
        }
        if (greet.rest !== text) {
          log('flow', `greeting prefix stripped -> "${greet.rest}"`);
          text = greet.rest;
        }
      }

      switch (state.state) {
        case 'menu':
          if (hasDownloadableMedia) await this.onCardPhoto(msg, user.id, transport);
          else await this.onMenuChoice(user.id, msg.chatId, text, state, transport);
          return;

        case 'card_await':
          // User explicitly chose "Adicionar cartão": the next photo IS a card,
          // so skip the card-vs-photo check and keep the card wording.
          if (hasDownloadableMedia) await this.onCardPhoto(msg, user.id, transport, { explicitCard: true });
          else await transport.sendText(msg.chatId, ptBR.cardAwaitPrompt);
          return;

        case 'card_collecting':
          if (hasDownloadableMedia) {
            // Another photo of the same card (back, extra angle) — attach it.
            await this.onCardCollectingPhoto(msg, user.id, state.context, transport);
          } else {
            // Anything else ("Processar agora", "pronto", etc.) closes the capture.
            await this.finishCardCapture(user.id, msg.chatId, state.context, transport);
          }
          return;

        case 'add_collecting':
          if (hasDownloadableMedia) await this.onAddMedia(msg, user.id, state.context, transport);
          else await this.onAddText(user.id, msg.chatId, text, state.context, transport);
          return;

        case 'collection_await':
          if (hasDownloadableMedia) {
            // Expecting a name, not a photo — nudge, but keep any photo useful by
            // telling them to name the collection first.
            await transport.sendText(msg.chatId, ptBR.collectionPrompt());
          } else {
            await this.onCollectionName(user.id, msg.chatId, text, transport);
          }
          return;

        case 'consult_await':
          if (hasDownloadableMedia) {
            await transport.sendText(msg.chatId, ptBR.consultPrompt);
          } else {
            await this.onConsultQuery(user.id, msg.chatId, text, transport);
          }
          return;

        case 'contact_find':
          if (hasDownloadableMedia) {
            await transport.sendText(msg.chatId, ptBR.contactFindPrompt);
          } else {
            await this.onContactFind(user.id, msg.chatId, text, transport);
          }
          return;

        case 'contact_await':
          if (hasDownloadableMedia) {
            // A business-card photo of the person is an optional alternative to text/audio.
            await this.onContactMedia(msg, user.id, state.context, transport);
          } else {
            await this.onContactProvide(user.id, msg.chatId, text, state.context, transport);
          }
          return;

        case 'disambiguate':
          if (hasDownloadableMedia) {
            // A photo answers neither "1" nor "2"; treat it as a fresh card.
            await this.onCardPhoto(msg, user.id, transport);
          } else {
            await this.onDisambiguate(user.id, msg.chatId, text, state.context, transport);
          }
          return;

        case 'awaiting_decision': {
          const decision = parseDecision(text);
          if (decision) {
            await this.onDecision(user.id, msg.chatId, decision, state.context, transport);
          } else if (hasDownloadableMedia) {
            // New card while a proposal was pending: start a fresh capture.
            await this.onCardPhoto(msg, user.id, transport);
          } else if (!(await this.tryRouteByIntent(user.id, msg.chatId, text, state, transport))) {
            await transport.sendText(msg.chatId, ptBR.notUnderstood);
          }
          return;
        }

        case 'idle':
        default:
          if (hasDownloadableMedia) {
            await this.onCardPhoto(msg, user.id, transport);
          } else if (!(await this.tryRouteByIntent(user.id, msg.chatId, text, state, transport))) {
            await transport.sendText(msg.chatId, ptBR.idleHint);
          }
          return;
      }
    } catch (err) {
      logErr('flow', `handle failed for message ${msg.id}`, err);
      await transport
        .sendText(msg.chatId, 'Ops, tive um problema ao processar sua mensagem. Tente novamente.')
        .catch(() => undefined);
    }
  };

  /* ===================== menu ===================== */

  private async showMenu(userId: string, chatId: string, transport: MessageTransport): Promise<void> {
    await this.repo.setConversationState(userId, 'menu', {});
    let body = ptBR.menu;
    // Show the active collection so the user knows where scanned cards land.
    const active = await this.activeCollection(userId);
    if (active) body += ptBR.menuActiveCollection(active.name);
    await transport.sendText(chatId, body);
  }

  /** The collection newly scanned cards are stamped with, or null if none set. */
  private async activeCollection(userId: string) {
    const user = await this.repo.getUserById(userId);
    if (!user?.activeCollectionId) return null;
    return this.repo.getCollectionById(user.activeCollectionId);
  }

  /* ===================== Coleções ===================== */

  /** collection_await: set/clear the user's active collection by name. */
  private async onCollectionName(
    userId: string,
    chatId: string,
    text: string,
    transport: MessageTransport,
  ): Promise<void> {
    const name = text.trim();
    if (!name) {
      await transport.sendText(chatId, ptBR.collectionPrompt());
      return;
    }
    // "nenhuma" / "limpar" / "remover" stops grouping.
    if (/^(nenhuma|nenhum|limpar|remover|parar|sair)$/i.test(name)) {
      await this.repo.updateUser(userId, { activeCollectionId: null });
      await this.repo.setConversationState(userId, 'idle', {});
      await transport.sendText(chatId, ptBR.collectionCleared);
      return;
    }
    const collection = await this.repo.upsertCollectionByName(userId, name);
    await this.repo.updateUser(userId, { activeCollectionId: collection.id });
    // Back to idle so the user can immediately send the cards to be grouped.
    await this.repo.setConversationState(userId, 'idle', {});
    log('flow', `collection: user ${userId} active collection -> ${collection.id} (${collection.name})`);
    await transport.sendText(chatId, ptBR.collectionSet(collection.name));
  }

  /** The user's active collection id, if any — stamped onto new entities. */
  private async activeCollectionId(userId: string): Promise<string | undefined> {
    const user = await this.repo.getUserById(userId);
    return user?.activeCollectionId ?? undefined;
  }

  private async onMenuChoice(
    userId: string,
    chatId: string,
    text: string,
    state: ConversationState,
    transport: MessageTransport,
  ): Promise<void> {
    const choice = parseMenuChoice(text);
    if (choice === 'add') {
      await this.enterAdicionar(userId, chatId, transport);
    } else if (choice === 'card') {
      await this.repo.setConversationState(userId, 'card_await', {});
      await transport.sendText(chatId, ptBR.cardAwaitPrompt);
    } else if (choice === 'collection') {
      await this.repo.setConversationState(userId, 'collection_await', {});
      const active = await this.activeCollection(userId);
      await transport.sendText(chatId, ptBR.collectionPrompt(active?.name));
    } else if (choice === 'consult') {
      await this.repo.setConversationState(userId, 'consult_await', {});
      await transport.sendText(chatId, ptBR.consultPrompt);
    } else if (choice === 'contact') {
      await this.repo.setConversationState(userId, 'contact_find', {});
      await transport.sendText(chatId, ptBR.contactFindPrompt);
    } else if (!(await this.tryRouteByIntent(userId, chatId, text, state, transport))) {
      // A digit/keyword didn't match; the classifier didn't recognise an intent
      // either — only then fall back to re-explaining the menu.
      await transport.sendText(chatId, ptBR.menuNotUnderstood);
    }
  }

  /* ===================== intent routing (fallback over the state machine) =====================
   *
   * The state machine still owns every step; this only rescues free-text messages
   * that the CURRENT state couldn't parse (a menu digit, a decision, a prompt
   * reply). Instead of answering "não entendi", we ask the classifier what the
   * user wants and jump straight into the matching flow's entry point. Runs only
   * on the not-understood path, so deterministic digits/buttons never pay for it.
   */

  /** Classify a stray free-text message and route it into the matching flow.
   *  Returns true when it handled the message, false when nothing matched (the
   *  caller then sends its usual "não entendi" fallback). */
  private async tryRouteByIntent(
    userId: string,
    chatId: string,
    text: string,
    state: ConversationState,
    transport: MessageTransport,
  ): Promise<boolean> {
    if (!text.trim()) return false;
    const classified = await this.classifyIntent(text);
    let intent = classified.intent;
    const query = classified.query;
    // Guard the costly, sticky "add" route: entering it parks the user in
    // add_collecting, where every following message is read as a business
    // description. A bare phrase ("Agência de negócios holandesa") could be a
    // search OR a registration, so unless the message carries an explicit add cue
    // (cadastrar / adicionar / registrar / novo negócio…), don't guess — ask.
    if (intent === 'add' && !hasAddIntent(text)) {
      log('flow', `intent: "add" without an explicit cue -> ask (ambiguous) for "${text}"`);
      intent = 'ambiguous';
    }
    log('flow', `intent: "${text}" -> ${intent}${query ? ` query="${query}"` : ''}`);
    switch (intent) {
      case 'consult':
        await this.repo.setConversationState(userId, 'consult_await', {});
        await this.onConsultQuery(userId, chatId, query || text, transport);
        return true;
      case 'add':
        await this.enterAdicionar(userId, chatId, transport);
        return true;
      case 'ambiguous':
        // Could be search or registration — let the user decide.
        await this.askConsultOrAdd(userId, chatId, query || text, transport);
        return true;
      case 'card':
        await this.repo.setConversationState(userId, 'card_await', {});
        await transport.sendText(chatId, ptBR.cardAwaitPrompt);
        return true;
      case 'collection': {
        await this.repo.setConversationState(userId, 'collection_await', {});
        const active = await this.activeCollection(userId);
        await transport.sendText(chatId, ptBR.collectionPrompt(active?.name));
        return true;
      }
      case 'contact':
        await this.repo.setConversationState(userId, 'contact_find', {});
        await this.onContactFind(userId, chatId, query, transport);
        return true;
      case 'accept':
      case 'reject':
        // Only meaningful while a proposal is pending; otherwise ignore so a bare
        // "sim"/"não" elsewhere doesn't confirm a stale entity.
        if (state.state === 'awaiting_decision') {
          await this.onDecision(userId, chatId, intent, state.context, transport);
          return true;
        }
        return false;
      case 'menu':
        await this.showMenu(userId, chatId, transport);
        return true;
      default:
        return false;
    }
  }

  /** One cheap LLM call that maps a free-text message to a flow intent. */
  private async classifyIntent(text: string): Promise<{ intent: Intent; query: string }> {
    try {
      const res = await this.chat.complete({
        model: this.rerankModel,
        temperature: 0,
        messages: [
          { role: 'system', content: INTENT_SYSTEM },
          { role: 'user', content: text },
        ],
      });
      const raw = typeof res.content === 'string' ? res.content : '';
      return parseIntent(raw);
    } catch (err) {
      logErr('flow', 'intent classification failed', err);
      return { intent: 'unknown', query: '' };
    }
  }

  /* ===================== disambiguation (search vs register) ===================== */

  /** Park the user and ask whether they want to Consultar or Adicionar. */
  private async askConsultOrAdd(
    userId: string,
    chatId: string,
    phrase: string,
    transport: MessageTransport,
  ): Promise<void> {
    await this.repo.setConversationState(userId, 'disambiguate', { query: phrase, chatId });
    log('flow', `disambiguate: asking consult-or-add for "${phrase}"`);
    await transport.sendButtons(chatId, ptBR.disambiguatePrompt(phrase), [
      { id: 'disambiguate_consult', title: ptBR.disambiguateConsult },
      { id: 'disambiguate_add', title: ptBR.disambiguateAdd },
    ]);
  }

  /** disambiguate: route the user's choice to search or to a new cadastro. */
  private async onDisambiguate(
    userId: string,
    chatId: string,
    text: string,
    context: Record<string, unknown>,
    transport: MessageTransport,
  ): Promise<void> {
    const choice = parseDisambiguation(text);
    const query = typeof context.query === 'string' ? context.query : '';
    if (choice === 'consult') {
      await this.repo.setConversationState(userId, 'consult_await', {});
      // Reuse the phrase they already gave; onConsultQuery handles an empty one.
      await this.onConsultQuery(userId, chatId, query, transport);
      return;
    }
    if (choice === 'add') {
      await this.enterAdicionar(userId, chatId, transport);
      return;
    }
    // Neither 1 nor 2 — re-ask without losing the remembered phrase.
    await transport.sendText(chatId, ptBR.disambiguateNotUnderstood);
  }

  /* ===================== Adicionar ===================== */

  private async enterAdicionar(userId: string, chatId: string, transport: MessageTransport): Promise<void> {
    // Seed a draft entity that both the free text and any images attach to.
    const entity = await this.repo.createEntity({
      name: 'Novo cadastro',
      status: 'pending_review',
      source: 'manual',
      collectionId: await this.activeCollectionId(userId),
      createdBy: userId,
    });
    log('flow', `adicionar: draft entity ${entity.id} created for user ${userId}`);
    await this.repo.setConversationState(userId, 'add_collecting', { entityId: entity.id, chatId });
    await transport.sendText(chatId, ptBR.addPrompt);
  }

  private async onAddText(
    userId: string,
    chatId: string,
    text: string,
    context: Record<string, unknown>,
    transport: MessageTransport,
  ): Promise<void> {
    const entityId = typeof context.entityId === 'string' ? context.entityId : null;
    if (!entityId) {
      // Context lost somehow — restart the Adicionar flow cleanly.
      await this.enterAdicionar(userId, chatId, transport);
      return;
    }

    // Photos collected so far in this draft (cards/photos of the business). The
    // enrichment reads them together with the typed description so a card dropped
    // under "Adicionar" is actually OCR'd, not just stored as an image.
    const mediaIds = Array.isArray(context.mediaIds) ? (context.mediaIds as string[]) : [];
    const captions = Array.isArray(context.captions) ? (context.captions as string[]) : [];
    const finishing = isAddFinish(text);
    // Combine photo captions collected earlier with any description typed now.
    const description = [...captions, finishing ? '' : text.trim()].filter(Boolean).join('\n').trim();

    // Nothing to enrich: no description/caption and no photos waiting.
    if (!description && mediaIds.length === 0) {
      await transport.sendText(chatId, ptBR.addNeedDescription);
      return;
    }

    await transport.sendText(chatId, ptBR.addAnalyzing);
    await transport.sendTyping?.(chatId, true);
    const job = await this.repo.enqueueJob({
      userId,
      job: 'enrich_text',
      entityId,
      payload: { chatId, channel: transport.channel, text: description, mediaIds },
    });
    log(
      'flow',
      `adicionar: enrich job ${job.id} enqueued for entity ${entityId} (text=${description ? 'yes' : 'no'}, media=${mediaIds.length})`,
    );
    await transport.sendTyping?.(chatId, false);
  }

  private async onAddMedia(
    msg: IncomingMessage,
    userId: string,
    context: Record<string, unknown>,
    transport: MessageTransport,
  ): Promise<void> {
    const entityId = typeof context.entityId === 'string' ? context.entityId : null;
    if (!entityId) {
      await this.enterAdicionar(userId, msg.chatId, transport);
      return;
    }

    const { data, mimeType } = await transport.downloadMedia(msg);
    const sha256 = createHash('sha256').update(data).digest('hex');
    const key = `business/${userId}/${randomUUID()}.${extForMime(mimeType)}`;
    const storageKey = await this.storage.upload({ key, data, contentType: mimeType });
    log('flow', `adicionar: media uploaded key=${storageKey} for entity ${entityId}`);

    const media = await this.repo.createMedia({
      entityId,
      storageUrl: storageKey,
      mediaType: mimeType === 'application/pdf' ? 'document' : 'image',
      mimeType,
      sha256,
      waMessageId: msg.id,
    });

    await this.repo.enqueueJob({
      userId,
      job: 'embed_media',
      entityId,
      entityMediaId: media.id,
      payload: { chatId: msg.chatId, channel: transport.channel },
    });
    log('flow', `adicionar: embed_media job enqueued for media ${media.id}`);

    // Remember every collected photo so the final enrichment reads them all
    // (card OCR + any typed context) in a single proposal. A caption on the photo
    // is kept too — it's often where the business description actually is.
    const mediaIds = Array.isArray(context.mediaIds) ? (context.mediaIds as string[]) : [];
    mediaIds.push(media.id);
    const captions = Array.isArray(context.captions) ? (context.captions as string[]) : [];
    const caption = (msg.text ?? '').trim();
    if (caption) captions.push(caption);
    await this.repo.setConversationState(userId, 'add_collecting', { ...context, mediaIds, captions });

    await transport.sendButtons(msg.chatId, ptBR.addMediaReceived, [
      { id: 'add_done', title: ptBR.cardProcessNow },
    ]);
  }

  /* ===================== Consultar ===================== */

  private async onConsultQuery(
    userId: string,
    chatId: string,
    query: string,
    transport: MessageTransport,
  ): Promise<void> {
    if (!query) {
      await transport.sendText(chatId, ptBR.consultPrompt);
      return;
    }
    await transport.sendText(chatId, ptBR.consultSearching);
    await transport.sendTyping?.(chatId, true);

    // Does the query name one of THIS user's collections? ("negócios da Feira Rio
    // 2022"). The agent gets the collection names and decides; if so, we scope
    // the results to that collection instead of the global semantic search.
    const collections = await this.repo.listCollectionsByUser(userId);
    const resolved = collections.length ? await this.resolveCollection(query, collections) : null;

    let matches: EntityMatch[];
    let header: string;

    if (resolved) {
      const entities = await this.repo.listEntitiesByCollection(resolved.collection.id, {
        status: 'confirmed',
        limit: 50,
      });
      await this.repo.setConversationState(userId, 'idle', {});
      await transport.sendTyping?.(chatId, false);
      if (entities.length === 0) {
        await transport.sendText(chatId, ptBR.consultCollectionEmpty(resolved.collection.name));
        return;
      }
      const candidates = entities.map(entityToMatch);
      // If the user asked for something specific WITHIN the collection, rerank by
      // it (direct hits first, then adjacent — the whole collection is in scope).
      let ranked = candidates;
      if (resolved.residual) {
        const r = await this.rerankMatches(resolved.residual, candidates);
        ranked = [...r.direct, ...r.adjacent];
      }
      matches = ranked.slice(0, CONSULT_COLLECTION_MAX);
      header = ptBR.consultCollectionHeader(resolved.collection.name, matches.length);
      log('flow', `consultar: scoped to collection "${resolved.collection.name}" -> ${matches.length} result(s)`);
    } else {
      matches = (await this.searchConfirmed(query)).slice(0, CONSULT_MAX_RESULTS);
      // Back to idle regardless of outcome; a new "oi" reopens the menu.
      await this.repo.setConversationState(userId, 'idle', {});
      await transport.sendTyping?.(chatId, false);
      if (matches.length === 0) {
        await transport.sendText(chatId, ptBR.consultNoResults);
        return;
      }
      header = ptBR.consultHeader(matches.length);
    }

    await transport.sendText(chatId, header);
    for (const match of matches) {
      const entity = await this.repo.getEntityById(match.id);
      if (!entity) continue;
      await transport.sendText(
        chatId,
        ptBR.consultResult({
          name: entity.name,
          category: entity.category,
          description: entity.description,
          phone: entity.phone,
          email: entity.email,
          website: entity.website,
          address: entity.address,
        }),
      );
      // Extra contacts (beyond the entity's primary fields), if any.
      const contacts = await this.repo.listContactsByEntity(entity.id);
      if (contacts.length) await transport.sendText(chatId, ptBR.consultContacts(contacts));
      await this.sendEntityMedia(chatId, entity.id, entity.name, transport);
    }
  }

  /**
   * Shared retrieval: embed the query, pull a wide candidate set across ALL
   * confirmed businesses (shared directory), then rerank down to the ones that
   * actually satisfy the query. Used by Consultar and by "Adicionar contato".
   */
  /**
   * Decide whether the user's natural-language query refers to one of their
   * collections. The agent receives the collection NAMES as context and returns
   * the matched one (even on a loose/typo'd reference like "rio fair 2022" ->
   * "Feira Rio 2022") plus the residual query — the part that is NOT the
   * collection name, used to rank businesses within it. Returns null when the
   * query doesn't point at any collection (normal semantic search then runs).
   */
  private async resolveCollection(
    query: string,
    collections: Collection[],
  ): Promise<{ collection: Collection; residual: string } | null> {
    const list = collections.map((c, i) => `${i + 1}. ${c.name}`).join('\n');
    try {
      const res = await this.chat.complete({
        model: this.rerankModel,
        temperature: 0,
        messages: [
          {
            role: 'system',
            content:
              'O usuário está buscando negócios que ele cadastrou. Ele PODE estar se referindo ' +
              'a uma COLEÇÃO (um grupo de cartões que ele coletou num lugar/evento), ou pode ser ' +
              'uma busca comum por tipo de negócio.\n\n' +
              `Coleções do usuário:\n${list}\n\n` +
              'Se a busca se referir a uma dessas coleções — mesmo que o nome não seja exato ' +
              '(ex.: "rio fair 2022" ou "feira do rio" se referem a "Feira Rio 2022") — responda ' +
              'o NÚMERO dela. Se não se referir a nenhuma, responda 0. Em "query", devolva a parte ' +
              'da busca que NÃO é o nome da coleção (o que procurar dentro dela); se não sobrar ' +
              'nada, use string vazia.\n\n' +
              'Responda APENAS com JSON: {"collection": <numero ou 0>, "query": "<restante>"}.',
          },
          { role: 'user', content: query },
        ],
      });
      const raw = typeof res.content === 'string' ? res.content : '';
      const parsed = parseCollectionPick(raw, collections.length);
      if (!parsed || parsed.n === 0) return null;
      log('flow', `consultar: query "${query}" -> collection #${parsed.n} residual="${parsed.query}"`);
      return { collection: collections[parsed.n - 1]!, residual: parsed.query.trim() };
    } catch (err) {
      logErr('flow', 'consultar: collection resolution failed, using semantic search', err);
      return null;
    }
  }

  private async searchConfirmed(query: string): Promise<EntityMatch[]> {
    // Three independent lookups, always run together and merged (no mode switch):
    //  - a direct BUSINESS-name lookup, for a brand/proper-name query
    //    ("Actisense") that names the business itself;
    //  - a direct CONTACT-name lookup, for queries that name a PERSON (CEO,
    //    sales rep, …) whose name lives in entity_contacts and never reaches
    //    the description embedding; and
    //  - the semantic vector search + LLM rerank, for everything else.
    const byNameP = this.repo
      .findEntitiesByName(query, { status: 'confirmed', limit: CONSULT_CANDIDATES })
      .catch((err) => {
        logErr('flow', 'consultar: name lookup failed, using semantic only', err);
        return [] as EntityMatch[];
      });
    const byContactP = this.repo
      .findEntitiesByContactName(query, { status: 'confirmed', limit: CONSULT_CANDIDATES })
      .catch((err) => {
        logErr('flow', 'consultar: contact-name lookup failed, using semantic only', err);
        return [] as EntityMatch[];
      });

    const vec = await this.embeddings.embedText(query);
    const candidates = await this.repo.searchEntities(vec, {
      status: 'confirmed',
      matchCount: CONSULT_CANDIDATES,
      similarityThreshold: CONSULT_MIN_SIMILARITY,
    });
    const reranked = await this.rerankMatches(query, candidates);

    const [byName, byContact] = await Promise.all([byNameP, byContactP]);

    // A direct business-name or contact-name hit means the user is looking up a
    // SPECIFIC business, not a category. In that case keep only precise results —
    // the name/contact hits plus the semantic DIRECT hits — and drop the
    // "adjacent" (same-domain) tier that would otherwise pull in neighbours
    // (e.g. searching "Actisense" must not return other maritime-electronics
    // businesses). With no name/contact hit it's a concept query, so adjacency
    // is kept for recall ("calças" -> "calçados").
    const isNameLookup = byName.length > 0 || byContact.length > 0;
    const semantic = isNameLookup ? reranked.direct : [...reranked.direct, ...reranked.adjacent];

    // Name hits first (most precise), then contact hits, then semantic; dedupe.
    const matches = dedupeById([...byName, ...byContact, ...semantic]);
    log(
      'flow',
      `search: query="${query}" -> ${byName.length} name + ${byContact.length} contact-name + ` +
        `${candidates.length} vector candidate(s) [${reranked.direct.length} direct, ` +
        `${reranked.adjacent.length} adjacent${isNameLookup ? ', adjacent dropped (name lookup)' : ''}] ` +
        `-> ${matches.length} match(es)`,
    );
    return matches;
  }

  /**
   * Rerank vector candidates with the LLM to fix embedding similarity's high,
   * compressed baseline. The goal is precision WITHOUT killing recall: keep
   * businesses that directly match AND those in a related/adjacent domain
   * (e.g. a query for "calças" should surface a "calçados"/clothing store — all
   * vestuário), excluding only the clearly-unrelated (a restaurant query must
   * not return an offroad-parts shop). Returns two tiers so callers can decide
   * whether to keep the adjacent ones: `direct` (atende diretamente) and
   * `adjacent` (relacionado), each most-relevant first. Falls back to a
   * similarity gap (all as `direct`) if the call fails.
   */
  private async rerankMatches(
    query: string,
    candidates: EntityMatch[],
  ): Promise<{ direct: EntityMatch[]; adjacent: EntityMatch[] }> {
    if (candidates.length <= 1) return { direct: candidates, adjacent: [] };

    const list = candidates
      .map((c, i) => {
        const desc = (c.description ?? '').replace(/\s+/g, ' ').slice(0, 300);
        return `${i + 1}. ${c.name}\n${desc}`;
      })
      .join('\n\n');

    try {
      const res = await this.chat.complete({
        model: this.rerankModel,
        temperature: 0,
        messages: [
          {
            role: 'system',
            content:
              'Para cada negócio da lista (identificado pelo seu número), avalie a relevância para a ' +
              'busca do usuário e atribua uma nota:\n' +
              '2 = atende diretamente à busca;\n' +
              '1 = relacionado ou adjacente — mesmo universo ou ramo amplo (ex.: "calças" se relaciona ' +
              'com "calçados" e roupas, pois tudo é vestuário; "pizza" se relaciona com restaurantes);\n' +
              '0 = sem relação com a busca.\n' +
              'Responda APENAS com um objeto JSON que mapeia o número de cada negócio para sua nota. ' +
              'Exemplo para 3 negócios: {"1":0,"2":2,"3":1}.',
          },
          { role: 'user', content: `Busca do usuário: "${query}"\n\nNegócios:\n${list}` },
        ],
      });

      const raw = typeof res.content === 'string' ? res.content : '';
      const picked = parseScoreMap(raw, candidates.length);
      if (picked === null) throw new Error('unparseable rerank response');
      return {
        direct: picked.direct.map((n) => candidates[n - 1]!),
        adjacent: picked.adjacent.map((n) => candidates[n - 1]!),
      };
    } catch (err) {
      logErr('flow', 'consultar: rerank failed, falling back to similarity gap', err);
      const top = candidates[0]!.similarity;
      // Can't tier without the model; treat the near-top cluster as direct hits.
      return {
        direct: candidates.filter((c) => c.similarity >= top - CONSULT_FALLBACK_GAP),
        adjacent: [],
      };
    }
  }

  /** Send up to CONSULT_MAX_MEDIA images (card/photos) for a matched entity. */
  private async sendEntityMedia(
    chatId: string,
    entityId: string,
    caption: string,
    transport: MessageTransport,
  ): Promise<void> {
    const media = await this.repo.listMediaByEntity(entityId);
    const images = media.filter((m) => m.mediaType === 'image').slice(0, CONSULT_MAX_MEDIA);
    for (const item of images) {
      try {
        const url = await this.storage.getSignedUrl(item.storageUrl, 600);
        await transport.sendImage(chatId, {
          url,
          mimeType: item.mimeType ?? 'image/jpeg',
          caption,
        });
      } catch (err) {
        logErr('flow', `consultar: failed to send media ${item.id}`, err);
      }
    }
  }

  /* ===================== Adicionar contato (to an existing business) ===================== */

  /** contact_find: resolve the described business and move to contact_await. */
  private async onContactFind(
    userId: string,
    chatId: string,
    query: string,
    transport: MessageTransport,
  ): Promise<void> {
    if (!query) {
      await transport.sendText(chatId, ptBR.contactFindPrompt);
      return;
    }
    await transport.sendText(chatId, ptBR.consultSearching);
    await transport.sendTyping?.(chatId, true);
    const [best] = await this.searchConfirmed(query);
    await transport.sendTyping?.(chatId, false);

    if (!best) {
      // Stay in contact_find so the user can rephrase.
      await transport.sendText(chatId, ptBR.contactNotFound);
      return;
    }
    await this.repo.setConversationState(userId, 'contact_await', {
      entityId: best.id,
      entityName: best.name,
      chatId,
    });
    await transport.sendText(chatId, ptBR.contactFoundAsk(best.name));
  }

  /** contact_await: enqueue contact extraction from the user's text/voice. */
  private async onContactProvide(
    userId: string,
    chatId: string,
    text: string,
    context: Record<string, unknown>,
    transport: MessageTransport,
  ): Promise<void> {
    const entityId = typeof context.entityId === 'string' ? context.entityId : null;
    if (!entityId) {
      // Context lost — restart the contact flow.
      await this.repo.setConversationState(userId, 'contact_find', {});
      await transport.sendText(chatId, ptBR.contactFindPrompt);
      return;
    }
    if (!text) {
      await transport.sendText(chatId, ptBR.contactNeedDetails);
      return;
    }

    await transport.sendText(chatId, ptBR.contactAnalyzing);
    await transport.sendTyping?.(chatId, true);
    const job = await this.repo.enqueueJob({
      userId,
      job: 'add_contact',
      entityId,
      payload: { chatId, channel: transport.channel, text, entityName: context.entityName ?? '' },
    });
    log('flow', `contato: add_contact job ${job.id} enqueued for entity ${entityId}`);
    // Back to idle; the worker messages the result when done.
    await this.repo.setConversationState(userId, 'idle', {});
    await transport.sendTyping?.(chatId, false);
  }

  /** contact_await: a business-card photo of the person — optional alt to text/voice. */
  private async onContactMedia(
    msg: IncomingMessage,
    userId: string,
    context: Record<string, unknown>,
    transport: MessageTransport,
  ): Promise<void> {
    const entityId = typeof context.entityId === 'string' ? context.entityId : null;
    if (!entityId) {
      await this.repo.setConversationState(userId, 'contact_find', {});
      await transport.sendText(msg.chatId, ptBR.contactFindPrompt);
      return;
    }

    // Store the card photo against the business, then extract the person from it.
    const mediaId = await this.storeCardMedia(msg, userId, entityId, transport);
    await transport.sendText(msg.chatId, ptBR.contactAnalyzing);
    await transport.sendTyping?.(msg.chatId, true);
    const job = await this.repo.enqueueJob({
      userId,
      job: 'add_contact',
      entityId,
      entityMediaId: mediaId,
      payload: {
        chatId: msg.chatId,
        channel: transport.channel,
        mediaIds: [mediaId],
        entityName: context.entityName ?? '',
      },
    });
    log('flow', `contato: add_contact (card photo) job ${job.id} enqueued for entity ${entityId}`);
    await this.repo.setConversationState(userId, 'idle', {});
    await transport.sendTyping?.(msg.chatId, false);
  }

  /** Called by the worker after contacts are extracted + saved. */
  async announceContactsSaved(
    chatId: string,
    channel: Channel,
    count: number,
    entityName: string,
  ): Promise<void> {
    const transport = this.transports.get(channel);
    if (count === 0) {
      await transport.sendText(chatId, ptBR.contactNone);
      return;
    }
    await transport.sendText(chatId, ptBR.contactSaved(count, entityName));
  }

  /** Called by the worker when a job gives up after exhausting its retries. */
  async announceProcessingFailed(chatId: string, channel: Channel, jobType: JobType): Promise<void> {
    const kind =
      jobType === 'add_contact' ? 'contact' : jobType === 'extract_card' || jobType === 'enrich_text' ? 'card' : 'generic';
    await this.transports.get(channel).sendText(chatId, ptBR.processingFailed(kind));
  }

  /* ===================== voice ===================== */

  /**
   * Transcribe an inbound audio message to text. Returns the transcript, or null
   * when voice is unavailable / unintelligible (in which case the user has
   * already been told how to proceed). Echoes what was understood on success.
   */
  private async transcribeVoice(msg: IncomingMessage, transport: MessageTransport): Promise<string | null> {
    if (!this.voice) {
      await transport.sendText(msg.chatId, ptBR.voiceUnavailable);
      return null;
    }
    try {
      await transport.sendTyping?.(msg.chatId, true);
      const { data, mimeType } = await transport.downloadMedia(msg);
      const transcript = await this.voice.transcribe(data, mimeType);
      await transport.sendTyping?.(msg.chatId, false);
      if (!transcript) {
        await transport.sendText(msg.chatId, ptBR.voiceNotUnderstood);
        return null;
      }
      await transport.sendText(msg.chatId, ptBR.voiceHeard(transcript));
      return transcript;
    } catch (err) {
      logErr('flow', `voice transcription failed for ${msg.id}`, err);
      await transport.sendTyping?.(msg.chatId, false).catch(() => undefined);
      await transport.sendText(msg.chatId, ptBR.voiceNotUnderstood).catch(() => undefined);
      return null;
    }
  }

  /* ===================== decision (shared by card + text adds) ===================== */

  private async onDecision(
    userId: string,
    chatId: string,
    decision: 'accept' | 'reject',
    context: Record<string, unknown>,
    transport: MessageTransport,
  ): Promise<void> {
    let entityId = typeof context.entityId === 'string' ? context.entityId : null;
    if (!entityId) {
      // Backward-compat: fall back to the most recent entity awaiting review.
      const [pending] = await this.repo.listEntitiesByUser(userId, {
        status: 'pending_review',
        limit: 1,
      });
      entityId = pending?.id ?? null;
    }

    await this.repo.setConversationState(userId, 'idle', {});

    if (!entityId) {
      await transport.sendText(chatId, ptBR.notUnderstood);
      return;
    }

    if (decision === 'reject') {
      await this.repo.setEntityStatus(entityId, 'rejected');
      await transport.sendText(chatId, ptBR.discarded);
      return;
    }

    const entity = await this.repo.setEntityStatus(entityId, 'confirmed');
    // The agent normally embeds during enrichment; embed here only as a fallback.
    if (entity.description && !entity.descriptionEmbedding) {
      const vec = await this.embeddings.embedText(entity.description);
      await this.repo.setEntityEmbedding(entity.id, vec, this.embeddings.model);
    }
    // Tell the user which business was saved and (if any) which collection it
    // joined. Park in `menu` so the inline "5 = trocar coleção" / "0 = menu"
    // shortcuts work, while sending another card still continues scanning.
    const collection = entity.collectionId
      ? await this.repo.getCollectionById(entity.collectionId)
      : null;
    await this.repo.setConversationState(userId, 'menu', {});
    await transport.sendText(
      chatId,
      ptBR.saved({ entityName: entity.name, collectionName: collection?.name }),
    );
  }

  /* ===================== business-card flow 1 ===================== */

  /**
   * First card photo: create the draft entity, attach the photo, and park the
   * user in `card_collecting` so they can OPTIONALLY add the back (or more
   * photos) before the agent runs. A button lets them process immediately.
   */
  private async onCardPhoto(
    msg: IncomingMessage,
    userId: string,
    transport: MessageTransport,
    opts: { explicitCard?: boolean } = {},
  ): Promise<void> {
    log('flow', `onCardPhoto start msg=${msg.id} mediaUrl=${msg.media?.url ?? '(none)'}`);
    await transport.sendTyping?.(msg.chatId, true);

    const entity = await this.repo.createEntity({
      name: 'Novo cadastro',
      status: 'pending_review',
      source: 'business_card',
      collectionId: await this.activeCollectionId(userId),
      createdBy: userId,
    });

    const mediaId = await this.storeCardMedia(msg, userId, entity.id, transport);
    // A photo can arrive WITH a caption ("Nova empresa: Gucci Brasil que faz
    // bolsas..."). Keep it: the image alone may carry no readable business text,
    // but the caption often does — both feed the extraction together.
    const caption = (msg.text ?? '').trim();

    // Is this actually a business card, or just a photo (product, person, place)?
    // When the user explicitly chose "Adicionar cartão" we trust that; otherwise
    // we take a quick look so the acknowledgement copy isn't card-specific for a
    // plain photo. Falls back to "card" (the historical wording) on any failure.
    const isCard = opts.explicitCard ? true : await this.looksLikeCard(mediaId);

    await this.repo.setConversationState(userId, 'card_collecting', {
      entityId: entity.id,
      chatId: msg.chatId,
      channel: transport.channel,
      mediaIds: [mediaId],
      captions: caption ? [caption] : [],
      kind: isCard ? 'card' : 'photo',
    });
    log('flow', `card_collecting: entity ${entity.id} started with media ${mediaId} kind=${isCard ? 'card' : 'photo'}${caption ? ' (+caption)' : ''}`);

    await transport.sendTyping?.(msg.chatId, false);
    await transport.sendButtons(msg.chatId, isCard ? ptBR.cardFrontReceived : ptBR.photoFrontReceived, [
      { id: 'card_done', title: ptBR.cardProcessNow },
    ]);
  }

  /**
   * Quick vision check: does the stored image look like a business card / flyer
   * with printed contact info, or just a photo? Uses the agent's vision model
   * (wired in as `rerankModel`). Best-effort — any error defaults to `true` so
   * the capture copy stays as it historically was.
   */
  private async looksLikeCard(mediaId: string): Promise<boolean> {
    try {
      const media = await this.repo.getMediaById(mediaId);
      if (!media) return true;
      const url = await this.storage.getSignedUrl(media.storageUrl, 600);
      const res = await this.chat.complete({
        model: this.rerankModel,
        temperature: 0,
        messages: [
          {
            role: 'system',
            content:
              'Você vê UMA imagem enviada a um app que cataloga negócios. Responda se ela é um ' +
              'CARTÃO DE VISITA, folheto ou panfleto com informações de contato impressas, OU ' +
              'apenas outra foto (produto, pessoa, local, logo solto, etc.). ' +
              'Responda APENAS com JSON: {"card": true} se for cartão/folheto, ou {"card": false}.',
          },
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Isto é um cartão de visita/folheto?' },
              { type: 'image_url', image_url: { url } },
            ],
          },
        ],
      });
      const raw = typeof res.content === 'string' ? res.content : '';
      const m = raw.match(/\{[\s\S]*\}/);
      if (!m) return true;
      const parsed = JSON.parse(m[0]) as { card?: unknown };
      return parsed.card !== false; // only an explicit false flips to "photo"
    } catch (err) {
      logErr('flow', 'card-vs-photo classification failed, assuming card', err);
      return true;
    }
  }

  /** An extra photo of the same card (back/angle) while in `card_collecting`. */
  private async onCardCollectingPhoto(
    msg: IncomingMessage,
    userId: string,
    context: Record<string, unknown>,
    transport: MessageTransport,
  ): Promise<void> {
    const entityId = typeof context.entityId === 'string' ? context.entityId : null;
    if (!entityId) {
      // Context lost — treat this photo as a fresh capture.
      await this.onCardPhoto(msg, userId, transport);
      return;
    }
    const mediaId = await this.storeCardMedia(msg, userId, entityId, transport);
    const mediaIds = Array.isArray(context.mediaIds) ? (context.mediaIds as string[]) : [];
    mediaIds.push(mediaId);
    // Carry any caption on this follow-up photo too.
    const captions = Array.isArray(context.captions) ? (context.captions as string[]) : [];
    const caption = (msg.text ?? '').trim();
    if (caption) captions.push(caption);
    await this.repo.setConversationState(userId, 'card_collecting', { ...context, mediaIds, captions });
    log('flow', `card_collecting: entity ${entityId} now has ${mediaIds.length} photo(s)`);
    // Keep the "Processar agora" action on the follow-up too, like the first photo.
    await transport.sendButtons(msg.chatId, ptBR.cardMoreReceived, [
      { id: 'card_done', title: ptBR.cardProcessNow },
    ]);
  }

  /**
   * If the user is mid card-capture with at least one photo, close and process
   * it instead of dropping the draft. Lets the global "0"/greeting escape (and any
   * other exit) flush a pending card rather than abandoning the photos already
   * sent. Returns true when it handled (processed) the capture.
   */
  private async flushCardCaptureIfPending(
    userId: string,
    chatId: string,
    state: ConversationState,
    transport: MessageTransport,
  ): Promise<boolean> {
    if (state.state !== 'card_collecting') return false;
    const mediaIds = Array.isArray(state.context.mediaIds) ? (state.context.mediaIds as string[]) : [];
    if (mediaIds.length === 0) return false;
    log('flow', `card: flushing pending capture (${mediaIds.length} photo(s)) instead of dropping it`);
    await this.finishCardCapture(userId, chatId, state.context, transport);
    return true;
  }

  /** Close the capture and enqueue a single extraction over all collected photos. */
  private async finishCardCapture(
    userId: string,
    chatId: string,
    context: Record<string, unknown>,
    transport: MessageTransport,
  ): Promise<void> {
    const entityId = typeof context.entityId === 'string' ? context.entityId : null;
    const mediaIds = Array.isArray(context.mediaIds) ? (context.mediaIds as string[]) : [];
    if (!entityId || mediaIds.length === 0) {
      // Nothing captured — nudge the user back to a known state.
      await this.repo.setConversationState(userId, 'idle', {});
      await transport.sendText(chatId, ptBR.idleHint);
      return;
    }

    // Back to idle while the worker runs; it moves us to awaiting_decision when done.
    await this.repo.setConversationState(userId, 'idle', {});
    await transport.sendText(chatId, ptBR.cardProcessing);
    await transport.sendTyping?.(chatId, true);

    // Any caption(s) the user typed with the photo(s) ride along so the agent
    // reads them together with the image text.
    const captions = Array.isArray(context.captions) ? (context.captions as string[]) : [];
    const text = captions.join('\n').trim();
    const job = await this.repo.enqueueJob({
      userId,
      job: 'extract_card',
      entityId,
      entityMediaId: mediaIds[0], // primary; the rest ride in payload.mediaIds
      payload: { chatId, channel: transport.channel, mediaIds, text },
    });
    log(
      'flow',
      `card: extract_card job ${job.id} enqueued for entity ${entityId} (${mediaIds.length} photo(s)${text ? ' +caption' : ''})`,
    );
    await transport.sendTyping?.(chatId, false);
  }

  /** Download, hash, upload to storage, and create the media row; returns its id. */
  private async storeCardMedia(
    msg: IncomingMessage,
    userId: string,
    entityId: string,
    transport: MessageTransport,
  ): Promise<string> {
    // Download bytes now (provider media URLs are short-lived) and hand to storage.
    const { data, mimeType } = await transport.downloadMedia(msg);
    log('flow', `card media downloaded ${data.length} bytes mime=${mimeType}`);

    const sha256 = createHash('sha256').update(data).digest('hex');
    const key = `cards/${userId}/${randomUUID()}.${extForMime(mimeType)}`;
    const storageKey = await this.storage.upload({ key, data, contentType: mimeType });
    log('flow', `card media uploaded key=${storageKey}`);

    const media = await this.repo.createMedia({
      entityId,
      storageUrl: storageKey, // object path; resolve to a signed URL on read
      mediaType: 'image',
      mimeType,
      sha256,
      waMessageId: msg.id,
    });
    return media.id;
  }

  /**
   * Called by the worker once the agent has written + embedded the entity.
   * Parks the user in `awaiting_decision` and sends the proposal on `channel`
   * (the backend the originating message came in on).
   */
  async presentProposal(
    userId: string,
    chatId: string,
    channel: Channel,
    entityId: string,
    proposal: { name: string; summary: string },
  ): Promise<void> {
    await this.repo.setConversationState(userId, 'awaiting_decision', { entityId });
    // Enrich the proposal with the contact details the agent saved on the entity
    // (phone/email/website/address/category), so the user sees them before confirming.
    const entity = await this.repo.getEntityById(entityId).catch(() => null);
    const body = ptBR.proposal({
      name: proposal.name,
      summary: proposal.summary,
      category: entity?.category,
      phone: entity?.phone,
      email: entity?.email,
      website: entity?.website,
      address: entity?.address,
    });
    await this.transports.get(channel).sendButtons(chatId, body, [
      { id: 'accept', title: ptBR.accept },
      { id: 'reject', title: ptBR.reject },
    ]);
  }

  /**
   * Called by the worker when an extraction produced nothing usable (a bare photo
   * with no caption/description). Instead of offering to save an empty record, we
   * keep the draft (and its photos) in `add_collecting` and ask for a description;
   * a typed reply then re-enriches the SAME entity together with the photo(s).
   */
  async presentExtractionGap(
    userId: string,
    chatId: string,
    channel: Channel,
    entityId: string,
    mediaIds: string[],
  ): Promise<void> {
    await this.repo.setConversationState(userId, 'add_collecting', { entityId, chatId, mediaIds });
    await this.transports.get(channel).sendText(chatId, ptBR.extractionGap);
  }
}

function extForMime(mime: string): string {
  switch (mime) {
    case 'image/jpeg':
      return 'jpg';
    case 'image/png':
      return 'png';
    case 'image/webp':
      return 'webp';
    case 'application/pdf':
      return 'pdf';
    default:
      return 'bin';
  }
}

/**
 * Decide what a text message's greeting means. A message that is ONLY a greeting
 * (optionally with a pleasantry) — or an explicit menu/start request — opens the
 * menu. A greeting that PREFIXES a real request ("Bom dia, quero buscar lojas")
 * returns the request in `rest`, so the caller strips the greeting and routes the
 * request instead of swallowing it into the menu.
 */
function parseGreeting(text: string): { showMenu: boolean; rest: string } {
  const t = text.trim();
  // Explicit menu/start requests always open the menu.
  if (/^(menu|start|come[çc]ar|in[íi]cio)[\s!.?]*$/i.test(t)) return { showMenu: true, rest: '' };
  // One or more leading social greetings (oi, olá, bom dia, …).
  const m = t.match(/^((oi+|ol[áa]|al[ôo]|e a[íi]|hey|bom dia|boa tarde|boa noite)[\s,!.?]*)+/i);
  if (!m) return { showMenu: false, rest: t };
  // Also consume a trailing pleasantry so "Oi, tudo bem?" counts as greeting-only.
  const rest = t
    .slice(m[0].length)
    .replace(/^(tudo bem|tudo bom|como vai|como voc[êe] est[áa]|beleza|blz|td bem)[\s,!.?]*/i, '')
    .trim();
  return { showMenu: rest.length === 0, rest };
}

/** Finish words that shouldn't be mistaken for a business description. */
function isFinishWord(text: string): boolean {
  return /^(pronto|finalizar|concluir|terminar|fim|ok)$/i.test(text.trim());
}

/**
 * True when a message carries an explicit intent to REGISTER a new business —
 * a cadastro verb (cadastrar / adicionar / registrar / incluir / criar) or a
 * "novo negócio / nova empresa" phrase. Used to gate the sticky "add" route: a
 * bare business mention without any of these is treated as a search instead.
 */
function hasAddIntent(text: string): boolean {
  const t = text.toLowerCase();
  return (
    /\b(cadastr|adicion|registr|inclu[íi]|cria[rndo])/.test(t) ||
    /\bnov[oa]s?\s+(neg[óo]cio|empresa|cadastro|contato|cart[ãa]o)/.test(t)
  );
}

/**
 * True when a message in the Adicionar flow means "process what I've sent now"
 * — a finish word, the "Processar agora" button text, or its `add_done` id —
 * rather than a business description to enrich from.
 */
function isAddFinish(text: string): boolean {
  const t = text.trim();
  return isFinishWord(t) || /^(add_done|card_done|processar( agora)?)$/i.test(t);
}

function parseMenuChoice(text: string): 'add' | 'card' | 'consult' | 'contact' | 'collection' | null {
  const t = text.trim().toLowerCase();
  // Check "contato" before "consultar" so "con…" variants don't collide.
  if (/^(3|contato|adicionar contato)\b/.test(t)) return 'contact';
  // "Adicionar cartão" is folded into option 1 (Adicionar negócio), so it no
  // longer has a menu digit — but the keyword still routes to the dedicated
  // card-capture flow. Checked before "adicionar" so it isn't read as plain add.
  if (/^(cart[ãa]o|adicionar cart[ãa]o)\b/.test(t)) return 'card';
  // Collection is now menu option 4; keep 5 for anyone echoing the old numbering.
  if (/^(4|5|cole[çc][ãa]o|cole[çc][õo]es|agrupar)\b/.test(t)) return 'collection';
  if (/^(1|adicionar|add|cadastrar)\b/.test(t)) return 'add';
  if (/^(2|consultar|buscar|procurar|pesquisar)\b/.test(t)) return 'consult';
  return null;
}

/**
 * Parse the rerank model's `{itemNumber: score}` reply into two tiers of
 * candidate numbers, each keeping vector (candidate) order:
 *   - `direct`:   scored >= 2 (atende diretamente à busca);
 *   - `adjacent`: scored === 1 (relacionado/adjacente).
 * Scores of 0 (and anything out of range) are dropped. Returns null if no JSON
 * object is found (caller falls back); empty tiers are a valid "nothing" answer.
 */
function parseScoreMap(text: string, max: number): { direct: number[]; adjacent: number[] } | null {
  const m = text.match(/\{[^}]*\}/);
  if (!m) return null;
  let obj: unknown;
  try {
    obj = JSON.parse(m[0]);
  } catch {
    return null;
  }
  if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) return null;
  const direct: number[] = [];
  const adjacent: number[] = [];
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const n = Number(k);
    const s = typeof v === 'number' ? v : Number(v);
    if (!Number.isInteger(n) || n < 1 || n > max || !Number.isFinite(s)) continue;
    if (s >= 2) direct.push(n);
    else if (s >= 1) adjacent.push(n);
  }
  // Preserve the candidates' (similarity) order within each tier.
  direct.sort((a, b) => a - b);
  adjacent.sort((a, b) => a - b);
  return { direct, adjacent };
}

/** Keep the first occurrence of each entity id, preserving order. */
function dedupeById(matches: EntityMatch[]): EntityMatch[] {
  const seen = new Set<string>();
  const out: EntityMatch[] = [];
  for (const m of matches) {
    if (seen.has(m.id)) continue;
    seen.add(m.id);
    out.push(m);
  }
  return out;
}

/** Adapt a full Entity into the EntityMatch shape the renderer/reranker expect. */
function entityToMatch(e: Entity): EntityMatch {
  return {
    id: e.id,
    name: e.name,
    description: e.description,
    metadata: e.metadata,
    status: e.status,
    createdBy: e.createdBy,
    similarity: 1, // not a vector hit; it's a direct collection membership
  };
}

/**
 * Parse the collection resolver's `{"collection": n, "query": "..."}` reply.
 * Returns null if no JSON object is found; n === 0 means "no collection".
 */
function parseCollectionPick(text: string, max: number): { n: number; query: string } | null {
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) return null;
  let obj: unknown;
  try {
    obj = JSON.parse(m[0]);
  } catch {
    return null;
  }
  if (typeof obj !== 'object' || obj === null) return null;
  const rec = obj as Record<string, unknown>;
  const n = Number(rec.collection);
  if (!Number.isInteger(n) || n < 0 || n > max) return null;
  const query = typeof rec.query === 'string' ? rec.query : '';
  return { n, query };
}

function parseDecision(text: string): 'accept' | 'reject' | null {
  const t = text.trim().toLowerCase();
  if (/^(1|aceitar|aceito|sim|ok|confirmar?)/.test(t)) return 'accept';
  if (/^(2|recusar|recuso|n[ãa]o|cancelar)/.test(t)) return 'reject';
  return null;
}

/* ===================== intent classification ===================== */

export type Intent =
  | 'add'
  | 'consult'
  | 'contact'
  | 'card'
  | 'collection'
  | 'accept'
  | 'reject'
  | 'menu'
  | 'ambiguous'
  | 'unknown';

const INTENT_SYSTEM =
  'Você roteia mensagens de um assistente de WhatsApp que cataloga negócios a partir de ' +
  'cartões de visita. O usuário mandou uma mensagem que NÃO era uma opção de menu nem uma ' +
  'resposta esperada. Descubra a INTENÇÃO dela e classifique em UMA destas:\n' +
  '- "consultar": procurar/buscar negócios que ele já cadastrou, com um VERBO ou pista de ' +
  'busca ("procurar...", "tem...", "quais...", "onde...", "me mostra...", "ver os...").\n' +
  '- "adicionar": cadastrar um negócio novo — SOMENTE quando ele diz explicitamente que quer ' +
  'cadastrar/adicionar/registrar/incluir um negócio novo ("quero cadastrar...", "adiciona a ' +
  'empresa...", "registrar um negócio").\n' +
  '- "ambiguo": a mensagem é só o NOME, RAMO ou LUGAR de um negócio, sem verbo que diga se é ' +
  'buscar ou cadastrar (ex.: "Agência de negócios holandesa", "hospedagem em São Francisco do ' +
  'Sul", "shopping marítimo"). Nesses casos NÃO adivinhe entre consultar e adicionar — use ' +
  '"ambiguo" para perguntarmos ao usuário. Na dúvida entre consultar e adicionar, use "ambiguo".\n' +
  '- "cartao": escanear/enviar a foto de um cartão de visita.\n' +
  '- "contato": adicionar uma PESSOA de contato a um negócio existente.\n' +
  '- "colecao": agrupar cartões numa coleção / trocar a coleção ativa.\n' +
  '- "aceitar" / "recusar": confirmar ou rejeitar algo que foi proposto.\n' +
  '- "menu": pediu para ver as opções/ajuda.\n' +
  '- "desconhecido": nada disso ou impossível saber.\n\n' +
  'Em "query", devolva o texto limpo do negócio (nome/ramo/lugar) quando a intenção for ' +
  '"consultar" ou "ambiguo" (ex.: "shopping marítimo"); caso contrário use string vazia.\n' +
  'Responda APENAS com JSON: {"intent":"<uma das opções>","query":"<texto ou vazio>"}.';

/** Parse the intent classifier's JSON reply. Unknown/garbled -> {unknown,''}. */
function parseIntent(text: string): { intent: Intent; query: string } {
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) return { intent: 'unknown', query: '' };
  let obj: unknown;
  try {
    obj = JSON.parse(m[0]);
  } catch {
    return { intent: 'unknown', query: '' };
  }
  if (typeof obj !== 'object' || obj === null) return { intent: 'unknown', query: '' };
  const rec = obj as Record<string, unknown>;
  const raw = String(rec.intent ?? '').trim().toLowerCase();
  const query = typeof rec.query === 'string' ? rec.query.trim() : '';
  const map: Record<string, Intent> = {
    consultar: 'consult',
    consult: 'consult',
    adicionar: 'add',
    add: 'add',
    cartao: 'card',
    'cartão': 'card',
    card: 'card',
    contato: 'contact',
    contact: 'contact',
    colecao: 'collection',
    'coleção': 'collection',
    collection: 'collection',
    aceitar: 'accept',
    accept: 'accept',
    recusar: 'reject',
    reject: 'reject',
    menu: 'menu',
    ambiguo: 'ambiguous',
    'ambíguo': 'ambiguous',
    ambiguous: 'ambiguous',
  };
  return { intent: map[raw] ?? 'unknown', query };
}

/** Parse a Consultar(1) / Adicionar(2) disambiguation reply. */
function parseDisambiguation(text: string): 'consult' | 'add' | null {
  const t = text.trim().toLowerCase();
  if (/^(1|consultar|consulta|buscar|busca|procurar|pesquisar|ver)\b/.test(t)) return 'consult';
  if (/^(2|adicionar|adiciona|cadastrar|cadastra|registrar|novo|nova)\b/.test(t)) return 'add';
  // Button ids, if the transport delivers them verbatim.
  if (t === 'disambiguate_consult') return 'consult';
  if (t === 'disambiguate_add') return 'add';
  return null;
}
