-- KAN-1601: Pinterest's PIN_CLICK_RATE arrives as a 0–1 fraction, but percent
-- metrics are displayed as 0–100. The Pinterest adapter now normalizes on
-- write; convert existing rows once so historical KPIs, charts, and drills
-- match. The range guard keeps the step from double-scaling rows a new adapter
-- has already written as a percentage.
UPDATE "AnalyticsSnapshot"
SET "value" = "value" * 100
WHERE "metric" = 'pin_click_rate'
  AND "value" >= 0 AND "value" <= 1;

-- Post-level rows are not emitted by the Pinterest adapter today, but the
-- metric key is shared; normalize any historical rows the same way.
UPDATE "PostAnalyticsSnapshot"
SET "value" = "value" * 100
WHERE "metric" = 'pin_click_rate'
  AND "value" >= 0 AND "value" <= 1;

-- Anomalies persist the same metric units; keep them consistent with snapshots.
UPDATE "AnalyticsAnomaly"
SET "value" = "value" * 100,
    "baseline" = "baseline" * 100
WHERE "metric" = 'pin_click_rate'
  AND ABS("value") <= 1
  AND ABS("baseline") <= 1;
