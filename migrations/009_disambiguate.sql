-- 009_disambiguate.sql
-- Additive migration on top of 006_card_await.sql.
--
-- Adds a `disambiguate` conversation state. When a free-text message is an
-- ambiguous bare business phrase ("Agência de negócios holandesa") that could
-- mean EITHER searching for a business OR registering a new one, the intent
-- router parks the user here and asks them to choose, instead of guessing wrong
-- and dropping them into the sticky Adicionar flow.
--
-- Flow (driven by src/flow.ts):
--   <any>        --ambiguous text-->   disambiguate   (ask: Consultar / Adicionar)
--   disambiguate --"1" / consultar-->  consult_await  (run the search)
--   disambiguate --"2" / adicionar-->  add_collecting (start a new cadastro)
--
-- Without this value, setConversationState(..., 'disambiguate') fails with
-- "22P02 invalid input value for enum conversation_state: disambiguate".

BEGIN;

ALTER TYPE conversation_state ADD VALUE IF NOT EXISTS 'disambiguate';

COMMIT;

-- Rollback (manual):
-- Enum values added to conversation_state ('disambiguate') cannot be dropped
-- in Postgres; leaving the value in place is harmless.
