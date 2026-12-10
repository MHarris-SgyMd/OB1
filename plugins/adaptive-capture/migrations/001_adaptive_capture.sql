-- Adaptive capture's learning tables (SMD-3320): one outcome per text
-- classified, and the auto-classify threshold each type has learnt. Ported from
-- recipes/adaptive-capture-classification's schema.sql, whose public tables the
-- plugin does not adopt (neither dogfood brain had them). Its other two tables
-- go: ab_comparisons compared two models, and a plugin asks the brain's one;
-- correction_learnings belonged to a spell-correction layer the recipe
-- described and never built. The thought a confirmed capture becomes is the
-- core's: an outcome names it by id, with no foreign key into the core.

CREATE TABLE IF NOT EXISTS classification_outcomes (
  id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  -- The model that answered: the brain's classifier, as its answer named it.
  model           text        NOT NULL,
  -- The type the classifier chose, from the plugin's own list (TYPES in index.ts).
  item_type       text        NOT NULL,
  -- 0 to 10, after the consistency check's penalty; 10 for a type the caller named.
  confidence      integer     NOT NULL CHECK (confidence BETWEEN 0 AND 10),
  auto_classified boolean     NOT NULL,
  -- The caller named the type (hint_type): the classifier chose nothing, so its verdict moves no threshold.
  hinted          boolean     NOT NULL DEFAULT false,
  title           text        NOT NULL,
  tags            text[]      NOT NULL DEFAULT '{}',
  project         text,
  due_date        date,
  -- The text classified, kept only until the outcome is completed: then it is the thought's, or was declined.
  text            text,
  -- The key that classified it, by name and by its agent id (null when the registry gave none): the only key that
  -- completes it. The ids are compared when both are known, so a key minted later under a retired name takes over none
  -- of its open outcomes, and a registry away at either call strands none.
  classified_by   text        NOT NULL,
  classified_agent text,
  -- What the text is, as the caller declared it (capture_thought's trust), for the capture; null for none.
  trust           text        CHECK (trust IN ('operator', 'agent', 'ingested')),
  -- Random: the capture's client_key for a key that can read (the core takes none from a capture-only key), so a
  -- completion retried after its capture landed captures once, and no other writer can name it.
  capture_key     uuid        NOT NULL DEFAULT gen_random_uuid(),
  -- When a completion took the outcome, and its token: another waits it out, or takes it past the lease (a server
  -- stopped mid-capture); a completion gives back, or completes, only the claim its token names.
  claimed_at      timestamptz,
  claim_token     uuid,
  user_accepted   boolean,
  -- The type the person said it should have been, when they corrected it.
  user_correction text,
  thought_id      uuid,
  created_at      timestamptz NOT NULL DEFAULT now(),
  completed_at    timestamptz,
  CHECK ((completed_at IS NULL) = (user_accepted IS NULL)),
  CHECK (completed_at IS NULL OR text IS NULL)
);

CREATE INDEX IF NOT EXISTS classification_outcomes_type ON classification_outcomes (item_type);

CREATE TABLE IF NOT EXISTS capture_thresholds (
  item_type    text             PRIMARY KEY,
  -- The confidence (0 to 1) at or above which a type is auto-classified: 0.75 to start, moved 0.02 a completion.
  threshold    double precision NOT NULL CHECK (threshold BETWEEN 0.5 AND 0.95),
  sample_count integer          NOT NULL DEFAULT 0 CHECK (sample_count >= 0),
  updated_at   timestamptz      NOT NULL DEFAULT now()
);
