-- Attach the unique delivery identity after 20261218140000 has normalized
-- sentinels and collapsed duplicates. The schema guard flags bare
-- CREATE UNIQUE INDEX on existing tables, so enforce it as a table constraint.
-- EmailLog can be large, and ALTER TABLE ... ADD CONSTRAINT UNIQUE builds the
-- unique index while holding a lock that blocks writes to EmailLog; schedule
-- this migration in a maintenance window.
ALTER TABLE "EmailLog"
  ADD CONSTRAINT "EmailLog_provider_providerMessageId_toAddress_key"
  UNIQUE ("provider", "providerMessageId", "toAddress");
