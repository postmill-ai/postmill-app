-- KAN-1595: Reddit's upvote_ratio arrives as a 0–1 fraction, but percent
-- metrics are displayed as 0–100. The Reddit adapter now normalizes on write;
-- convert existing rows once so historical KPIs, charts, and drill-downs match.
-- The range guard keeps the step from double-scaling rows a new adapter has
-- already written as a percentage.
UPDATE "PostAnalyticsSnapshot"
SET "value" = "value" * 100
WHERE "metric" = 'upvote_ratio'
  AND "value" >= 0 AND "value" <= 1;

UPDATE "AnalyticsSnapshot"
SET "value" = "value" * 100
WHERE "metric" = 'upvote_ratio'
  AND "value" >= 0 AND "value" <= 1;

-- Anomalies persist the same metric units (levels for flow metrics,
-- day-over-day deltas for stock metrics); keep them consistent with snapshots.
UPDATE "AnalyticsAnomaly"
SET "value" = "value" * 100,
    "baseline" = "baseline" * 100
WHERE "metric" = 'upvote_ratio'
  AND ABS("value") <= 1
  AND ABS("baseline") <= 1;
