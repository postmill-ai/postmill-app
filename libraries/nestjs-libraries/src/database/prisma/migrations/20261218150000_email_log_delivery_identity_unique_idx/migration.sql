-- Attach the unique delivery identity after 20261218140000 has normalized
-- sentinels and collapsed duplicates. The schema guard flags bare
-- CREATE UNIQUE INDEX on existing tables, so enforce it as a table constraint.
-- EmailLog can be large, so operators should schedule this migration during a
-- low-traffic deploy window.
ALTER TABLE "EmailLog"
  ADD CONSTRAINT "EmailLog_provider_providerMessageId_toAddress_key"
  UNIQUE ("provider", "providerMessageId", "toAddress");
