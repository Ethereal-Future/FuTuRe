-- Enforce one event per (aggregateId, version) so concurrent appends cannot
-- both commit the same stream version (issue #1874).
CREATE UNIQUE INDEX IF NOT EXISTS "EventStore_aggregateId_version_key"
  ON "EventStore"("aggregateId", "version");
