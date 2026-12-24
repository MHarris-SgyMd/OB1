-- The key that reviewed, as the brain knows it (SMD-3982): its registry kind
-- (ob1_agents.kind, set with set_agent_kind: operator, agent or ingested; null
-- for a key no one classified) and its agent id, beside actor_id, its name.
-- Only a write key of kind operator confirms a memory, so the kind recorded is
-- the one the check read. actor_label stays the request body's note of who
-- reviewed, never read as the actor. A review recorded before this migration
-- keeps null in both: its kind was never read.

ALTER TABLE review_actions ADD COLUMN IF NOT EXISTS actor_kind TEXT
  CHECK (actor_kind IS NULL OR actor_kind IN ('operator', 'agent', 'ingested'));
ALTER TABLE review_actions ADD COLUMN IF NOT EXISTS actor_agent_id TEXT;
