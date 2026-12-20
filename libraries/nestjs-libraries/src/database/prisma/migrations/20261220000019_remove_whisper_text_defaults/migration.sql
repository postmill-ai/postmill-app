-- Whisper-1 is a transcription-only model, but the OpenAI catalog used to
-- advertise it with text generation enabled. That let it be stored as a normal
-- text/chat default, where every request then hit the chat-completions endpoint
-- and failed. The catalog now marks it speech-only; clear the stale defaults so
-- the resolver can auto-pick a real chat model instead of warning on every read.
-- Data-only and idempotent (no schema change).

DELETE FROM "OrgDefaultModel"
WHERE "domain" = 'ai' AND "model" = 'whisper-1';

UPDATE "AIOrgProviderConfig"
SET "defaultModel" = NULL
WHERE "defaultModel" = 'whisper-1';

UPDATE "AIOrgProviderConfig"
SET "reasoningModel" = NULL
WHERE "reasoningModel" = 'whisper-1';
