-- =============================================================================
-- Migration 169: a parent's row names its children — the `parent_of` link
--                (SMD-5218 PR 1)
-- =============================================================================
--
-- WHY
--   Board-sync takes in the issues of the board's synced projects and writes,
--   on each one's row, the links Linear states: its parent as
--   `child_of`, the relations it holds, and those held toward it
--   (`blocked_by`, `relates_to` from inverseRelations). A parent and its child
--   are linked only on the child's row. A sub-issue outside those projects
--   (one with no project is the common case) is never taken in, so its link
--   is lost, and its parent's row says nothing of it. The claimed-neighbour
--   reads (SMD-4517's note, SMD-5137's claimed_neighbours) go by the links
--   the brain holds: a parent whose claimed sub-issue has no project reads
--   `known: true` with no neighbour, and the agent runner would start it
--   beside the live claim.
--
--   053's relation set has no word for the parent's side: `blocks` has
--   `blocked_by`, `child_of` had nothing. This file adds `parent_of`, so a
--   row can say "this ticket is the parent of X" as it says "this ticket is
--   blocked by X". Board-sync writes it from Linear's `children` (SMD-5218
--   PR 2); this file only admits it and teaches the brain's own readers.
--
-- WHAT
--   * thought_facets_validate: 134's body verbatim but the link relation
--     check, which admits `parent_of`, and its message.
--   * record_source_links: 053's body verbatim but the cleaning list, which
--     keeps `parent_of` where it dropped and counted it, as it still does
--     any other word.
--   * consolidation_tickets_linked: 079's body verbatim but the relation
--     list: a parent_of link joins its two tickets, as the child's child_of
--     does, so a pair of thoughts filed under a parent and its child is not
--     judged for supersession whichever row holds the link.
--   Each function's catalog comment names the word and 169.
--   The server reads the word too (store-sql.ts: claimedNeighbours, a thread's
--   linked tickets; brain-info.ts: the board findings' answers), turning it
--   round as it turns `child_of`: on the parent's row, `parent_of X` makes X
--   a child. When both rows are synced the two links name one pair, and each
--   reader counts it once.
--
-- NOT HERE
--   * 135's ob1_item_serves still reads a ticket's parent off the ticket's own
--     row's child_of: a thought filed under a sub-issue with no row inherits
--     nothing from the parent its parent_of names. A gap of its own, outside
--     the neighbour reads.
--   * No row is written or rewritten: board-sync's next pass of each parent
--     writes its parent_of links (PR 2), through record_source_links.
--
-- SAFETY
--   Three functions redefined with their signatures unchanged; no table,
--   column or row changed. A link already stored is as valid as before.
--   MINOR under MAINTAINING.md's versioning.
--
-- Prerequisites
--   053 (thought_sources, thought_facets' link kind, record_source_links), 079
--   (consolidation_tickets_linked) and 134 (the validator this file carries,
--   and the deliverable functions it calls). Applied by `bun db/migrate.ts`.
--   Re-applied: the functions are replaced as they were.
-- =============================================================================

-- Refused up front, by name, on a schema the ledger records but does not hold
-- (052's shape).
DO $qc$
DECLARE
  v_need text[][] := ARRAY[
    ARRAY['record_source_links(uuid, text, jsonb)', '053 (record_source_links)'],
    ARRAY['consolidation_tickets_linked(jsonb, jsonb)', '079 (consolidation_tickets_linked)'],
    ARRAY['ob1_deliverable_payload(uuid)', '134 (ob1_deliverable_payload)']];
  i int;
BEGIN
  IF to_regclass('thought_sources') IS NULL THEN
    RAISE EXCEPTION USING
      MESSAGE = 'migration 169 needs 053 (thought_sources); this schema lacks it',
      HINT = 'The ledger records the migrations but the schema is older. Re-apply every migration in one transaction: cd db && bun migrate.ts --url <url> --reapply',
      ERRCODE = 'invalid_schema_definition';
  END IF;
  IF to_regclass('deliverable_events') IS NULL THEN
    RAISE EXCEPTION USING
      MESSAGE = 'migration 169 needs 134 (deliverable_events); this schema lacks it',
      HINT = 'The ledger records the migrations but the schema is older. Re-apply every migration in one transaction: cd db && bun migrate.ts --url <url> --reapply',
      ERRCODE = 'invalid_schema_definition';
  END IF;
  FOR i IN 1 .. array_length(v_need, 1) LOOP
    IF to_regprocedure(v_need[i][1]) IS NULL THEN
      RAISE EXCEPTION USING
        MESSAGE = format('migration 169 needs %s; this schema lacks it', v_need[i][2]),
        -- ASCII only: Bun's client hands a HINT holding a non-ASCII character back mis-decoded (030's fourth review pass).
        HINT = 'The ledger records the migrations but the schema is older. Re-apply every migration in one transaction: cd db && bun migrate.ts --url <url> --reapply',
        ERRCODE = 'invalid_schema_definition';
    END IF;
  END LOOP;
END
$qc$;

-- ---------------------------------------------------------------------------
-- 1. thought_facets_validate — 134's body, admitting parent_of
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION thought_facets_validate()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_source   text;
  v_deleted  text;
  v_text     text;
  v_stance   text;
  v_relation text;
  v_system   text;
  v_target   text;
  v_conf     jsonb;
  v_key      text;
  v_by       text;
  v_want     jsonb;
BEGIN
  IF jsonb_typeof(NEW.payload) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION USING ERRCODE = 'check_violation',
      MESSAGE = format('thought_facets.payload must be a JSON object, got %s', COALESCE(jsonb_typeof(NEW.payload), 'null'));
  END IF;
  -- 084: a facet keeps its kind. An UPDATE turning a link into a citation
  -- was admitted by the citation branch, so a role holding the capture
  -- group's UPDATE could forge a citation of any thought and have its delete
  -- refused (CITED); the same for a link or a relation made from another
  -- kind. No writer changes a kind (SMD-1873 PR 2 review pass 2).
  IF TG_OP = 'UPDATE' AND NEW.kind IS DISTINCT FROM OLD.kind THEN
    RAISE EXCEPTION USING ERRCODE = 'check_violation',
      MESSAGE = format('a facet keeps its kind: a %s is not turned into a %s; write a new facet', OLD.kind, NEW.kind);
  END IF;
  IF NEW.kind IS DISTINCT FROM 'citation' AND NEW.kind IS DISTINCT FROM 'link' AND NEW.kind IS DISTINCT FROM 'relation'
     AND NEW.kind IS DISTINCT FROM 'subject' AND NEW.kind IS DISTINCT FROM 'deliverable' THEN
    RAISE EXCEPTION USING ERRCODE = 'check_violation',
      MESSAGE = format('thought_facets.kind %L is not a registered facet kind', NEW.kind),
      HINT = 'The registered kinds are: citation (migration 042), link (migration 053), relation (migration 084), subject (migration 111), deliverable (migration 134). A new kind is registered by a migration that extends thought_facets_validate.';
  END IF;

  IF NEW.kind = 'deliverable' THEN
    -- ob1:deliverable-facet-is-the-projection (134)
    -- A deliverable (SMD-1715) is its events: the facet is admitted only as
    -- their projection of the newest one, so a status moves by an event
    -- (verify_deliverable), whose trigger checks the move, and never by an
    -- UPDATE of the facet, forbidden or allowed. Under the deliverable's lock,
    -- so the newest event read is the one a writer in flight leaves, and READ
    -- COMMITTED alone, so that read is not an older snapshot's (review pass 1).
    PERFORM ob1_priority_isolation('a deliverable facet');
    PERFORM ob1_deliverable_lock(NEW.thought_id);
    IF TG_OP = 'UPDATE' AND (NEW.id IS DISTINCT FROM OLD.id OR NEW.thought_id IS DISTINCT FROM OLD.thought_id
                             OR NEW.created_at IS DISTINCT FROM OLD.created_at) THEN
      RAISE EXCEPTION USING ERRCODE = 'check_violation',
        MESSAGE = 'a deliverable facet stays on its thought: its id, thought and created_at are as written';
    END IF;
    IF NEW.valid_until IS NOT NULL OR NEW.superseded_by IS NOT NULL THEN
      RAISE EXCEPTION USING ERRCODE = 'check_violation',
        MESSAGE = 'a deliverable facet stands while its thought does: valid_until and superseded_by stay unset';
    END IF;
    v_want := ob1_deliverable_payload(NEW.thought_id);
    IF v_want IS NULL THEN
      RAISE EXCEPTION USING ERRCODE = 'check_violation',
        MESSAGE = format('thought %s has no deliverable events: a deliverable is recorded by record_deliverable, and its facet is their projection', NEW.thought_id);
    END IF;
    IF NEW.payload IS DISTINCT FROM v_want THEN
      RAISE EXCEPTION USING ERRCODE = 'check_violation',
        MESSAGE = format('a deliverable facet is the projection of its events: thought %s stands %s as of event %s, and this row says %s. A status moves by a new event (verify_deliverable), whose trigger allows only unverified -> verified, unverified -> corrected, verified -> corrected and corrected -> verified',
                         NEW.thought_id, v_want->>'status', v_want->>'seq', COALESCE(left(NEW.payload->>'status', 40), 'no status')),
        HINT = 'ob1_rebuild_deliverable_projection() makes every deliverable facet current from its events.';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.kind = 'subject' THEN
    -- ob1:subject-facet (111)
    -- A thought's own subject (SMD-3306), written once and only ever closed,
    -- as a relation is: the one UPDATE is the close — record_thought_subject
    -- setting valid_until with every other column as it was. A rewrite would
    -- leave its lineage naming what it no longer says.
    IF TG_OP = 'UPDATE' THEN
      IF NEW.id = OLD.id AND NEW.thought_id = OLD.thought_id AND NEW.payload = OLD.payload
         AND NEW.superseded_by IS NOT DISTINCT FROM OLD.superseded_by AND NEW.created_at = OLD.created_at
         AND OLD.valid_until IS NULL AND NEW.valid_until IS NOT NULL AND NEW.valid_until <= now() THEN
        RETURN NEW;
      END IF;
      RAISE EXCEPTION USING ERRCODE = 'check_violation',
        MESSAGE = 'a subject is written once and only closed: the one update it takes sets valid_until, not in the future, on a standing subject, every other column as it was',
        HINT = 'record_thought_subject replaces a subject (the old one closed, a new one written); write a new row rather than edit one.';
    END IF;
    IF NEW.valid_until IS NOT NULL OR NEW.superseded_by IS NOT NULL THEN
      RAISE EXCEPTION USING ERRCODE = 'check_violation',
        MESSAGE = 'a subject is written standing: valid_until and superseded_by are set only by its close';
    END IF;
    v_key := NEW.payload->>'key';
    v_by  := NEW.payload->>'by';
    IF jsonb_typeof(NEW.payload->'key') IS DISTINCT FROM 'string' OR NOT subject_key_valid(v_key) THEN
      RAISE EXCEPTION USING ERRCODE = 'check_violation',
        MESSAGE = format('a subject''s key is ticket:<ID>, pr:<number>, version:<v1.2.3> or phrase:<lower-case words>, got %L', left(v_key, 80));
    END IF;
    IF v_by IS NULL OR v_by NOT IN ('metadata', 'first_line', 'model') THEN
      RAISE EXCEPTION USING ERRCODE = 'check_violation',
        MESSAGE = format('a subject says how it was found: by is metadata, first_line or model, got %L', v_by);
    END IF;
    IF jsonb_typeof(NEW.payload->'judge_key') IS DISTINCT FROM 'string' OR btrim(NEW.payload->>'judge_key') = '' OR length(NEW.payload->>'judge_key') > 200 THEN
      RAISE EXCEPTION USING ERRCODE = 'check_violation',
        MESSAGE = 'a subject names the pass that found it: judge_key, a non-empty string of at most 200 characters';
    END IF;
    -- Origin is the validator's word, not the writer's: a pass derived it.
    NEW.payload := NEW.payload || jsonb_build_object('origin', 'derived');
    RETURN NEW;
  END IF;

  IF NEW.kind = 'relation' THEN
    -- ob1:relation-facet (084; distinct since 102)
    -- A relation is written once and only ever closed. The one UPDATE is the
    -- close — record_thought_relation, or the target's delete, setting
    -- valid_until with every other column as it was — and it is not re-judged:
    -- the target may be gone by then. Any other UPDATE of a relation, or one
    -- turning another kind into a relation, is refused: a rewrite would leave
    -- its lineage naming what it no longer says, and a re-open could stand an
    -- edge on a deleted thought (SMD-1873 PR 2 review pass 1).
    IF TG_OP = 'UPDATE' THEN
      -- The close sets valid_until to a time not in the future: a future one
      -- would leave the row off the one-standing index while
      -- thought_facet_active still counted it active (review pass 2).
      IF NEW.id = OLD.id AND NEW.thought_id = OLD.thought_id AND NEW.payload = OLD.payload
         AND NEW.superseded_by IS NOT DISTINCT FROM OLD.superseded_by AND NEW.created_at = OLD.created_at
         AND OLD.valid_until IS NULL AND NEW.valid_until IS NOT NULL AND NEW.valid_until <= now() THEN
        RETURN NEW;
      END IF;
      RAISE EXCEPTION USING ERRCODE = 'check_violation',
        MESSAGE = 'a relation is written once and only closed: the one update it takes sets valid_until, not in the future, on a standing relation, every other column as it was',
        HINT = 'record_thought_relation replaces a relation (the old one closed, a new one written); write a new row rather than edit one.';
    END IF;
    IF NEW.valid_until IS NOT NULL OR NEW.superseded_by IS NOT NULL THEN
      RAISE EXCEPTION USING ERRCODE = 'check_violation',
        MESSAGE = 'a relation is written standing: valid_until and superseded_by are set only by its close';
    END IF;
    v_relation := NEW.payload->>'relation';
    v_target   := NEW.payload->>'target';
    v_conf     := NEW.payload->'confidence';
    IF v_relation IS NULL OR v_relation NOT IN ('related', 'evolves', 'duplicate', 'distinct') THEN
      RAISE EXCEPTION USING ERRCODE = 'check_violation',
        MESSAGE = format('a relation''s relation must be related, evolves, duplicate or distinct, got %L', v_relation);
    END IF;
    IF jsonb_typeof(NEW.payload->'target') IS DISTINCT FROM 'string'
       OR v_target !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
      RAISE EXCEPTION USING ERRCODE = 'check_violation',
        MESSAGE = format('a relation''s target must be a thought id, got %L', left(v_target, 60));
    END IF;
    IF v_target::uuid = NEW.thought_id THEN
      RAISE EXCEPTION USING ERRCODE = 'check_violation',
        MESSAGE = 'a thought is not related to itself';
    END IF;
    IF jsonb_typeof(NEW.payload->'judge_key') IS DISTINCT FROM 'string' OR btrim(NEW.payload->>'judge_key') = '' OR length(NEW.payload->>'judge_key') > 200 THEN
      RAISE EXCEPTION USING ERRCODE = 'check_violation',
        MESSAGE = 'a relation names the pass that judged it: judge_key, a non-empty string of at most 200 characters';
    END IF;
    -- ob1:thread-edge (120)
    -- A relation naming a subject key is a thread's edge (SMD-3306 PR 7a-1), written by
    -- thread_relink: the next thought on the key's thread goes on from the one before it, so
    -- evolves, under the threads' judge key, thread:<version>, with no confidence — its order is
    -- the subjects' order, not a judgement. Any other relation is the judge's: no key, and no
    -- thread's judge key. The validator, not the writer, says which (its origin below).
    IF NEW.payload ? 'key' THEN
      v_key := NEW.payload->>'key';
      IF jsonb_typeof(NEW.payload->'key') IS DISTINCT FROM 'string' OR NOT subject_key_valid(v_key) THEN
        RAISE EXCEPTION USING ERRCODE = 'check_violation',
          MESSAGE = format('a thread''s edge names its thread by a subject key, ticket:<ID>, pr:<number>, version:<v1.2.3> or phrase:<lower-case words>, got %L', left(v_key, 80));
      END IF;
      IF v_relation IS DISTINCT FROM 'evolves' THEN
        RAISE EXCEPTION USING ERRCODE = 'check_violation',
          MESSAGE = format('a thread''s edge is evolves, the next thought on the thread going on from the one before it, got %L', v_relation);
      END IF;
      IF NEW.payload->>'judge_key' NOT LIKE 'thread:%' THEN
        RAISE EXCEPTION USING ERRCODE = 'check_violation',
          MESSAGE = format('a thread''s edge names the threads'' version as its judge key, thread:<version>, got %L', left(NEW.payload->>'judge_key', 80));
      END IF;
      IF v_conf IS NOT NULL AND jsonb_typeof(v_conf) <> 'null' THEN
        RAISE EXCEPTION USING ERRCODE = 'check_violation',
          MESSAGE = 'a thread''s edge carries no confidence: its order is the subjects'' order, not a judgement';
      END IF;
    ELSIF NEW.payload->>'judge_key' LIKE 'thread:%' THEN
      RAISE EXCEPTION USING ERRCODE = 'check_violation',
        MESSAGE = 'a judge key thread:<version> is a thread''s edge''s, which names the subject key of its thread';
    END IF;
    IF v_conf IS NOT NULL AND jsonb_typeof(v_conf) <> 'null'
       AND (jsonb_typeof(v_conf) <> 'number' OR (v_conf)::numeric < 0 OR (v_conf)::numeric > 1) THEN
      RAISE EXCEPTION USING ERRCODE = 'check_violation',
        MESSAGE = format('a relation''s confidence is a number from 0 to 1, got %s', left(v_conf::text, 40));
    END IF;
    IF v_target IS DISTINCT FROM (v_target::uuid)::text THEN
      NEW.payload := NEW.payload || jsonb_build_object('target', v_target::uuid);
      v_target := (v_target::uuid)::text;
    END IF;
    -- The target must exist when the edge is written; locked FOR KEY SHARE so
    -- a delete of it waits, and then closes the edge (084's trigger on thoughts).
    PERFORM 1 FROM thoughts WHERE id = v_target::uuid FOR KEY SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION USING ERRCODE = 'check_violation',
        MESSAGE = format('a relation''s target %s is not a thought', v_target);
    END IF;
    -- Origin is the validator's word, not the writer's: a pass judged it, or, since 120, a
    -- thread's order made it.
    NEW.payload := NEW.payload || jsonb_build_object('origin', CASE WHEN NEW.payload ? 'key' THEN 'thread' ELSE 'judged' END);
    RETURN NEW;
  END IF;

  IF NEW.kind = 'link' THEN
    -- ob1:link-facet (053)
    -- A close — record_source_links setting valid_until with the payload as
    -- it was — is not a new link and is not re-judged: an identity re-pointed
    -- onto the target since (record_thought_source on the same thought) would
    -- otherwise make the row impossible to close, and every later structure
    -- write on the thought would fail (fourth review pass).
    -- Exactly a close and nothing else: the same link row, on the same
    -- thought, going from open to closed — a raw UPDATE that moves the row to
    -- another thought, re-opens it or turns a citation into a link is judged
    -- like any write (fifth review pass, independent read).
    IF TG_OP = 'UPDATE' AND OLD.kind = 'link' AND NEW.thought_id = OLD.thought_id
       AND NEW.payload = OLD.payload AND OLD.valid_until IS NULL AND NEW.valid_until IS NOT NULL THEN
      RETURN NEW;
    END IF;
    v_relation := NEW.payload->>'relation';
    v_system   := NEW.payload->>'system';
    v_target   := NEW.payload->>'target';
    IF v_relation IS NULL OR v_relation NOT IN ('references', 'child_of', 'parent_of', 'blocks', 'blocked_by', 'relates_to', 'duplicate_of') THEN
      RAISE EXCEPTION USING ERRCODE = 'check_violation',
        MESSAGE = format('a link''s relation must be references, child_of, parent_of, blocks, blocked_by, relates_to or duplicate_of, got %L', v_relation);
    END IF;
    IF v_system IS NULL OR v_system !~ '^[a-z][a-z0-9_-]*$' THEN
      RAISE EXCEPTION USING ERRCODE = 'check_violation',
        MESSAGE = format('a link names its source system as one lower-case word, got %L', v_system);
    END IF;
    IF jsonb_typeof(NEW.payload->'target') IS DISTINCT FROM 'string' OR btrim(v_target) = '' OR length(v_target) > 512 THEN
      RAISE EXCEPTION USING ERRCODE = 'check_violation',
        MESSAGE = 'a link names its target by identity within the system: a non-empty string of at most 512 characters';
    END IF;
    IF EXISTS (SELECT 1 FROM thought_sources s WHERE s.thought_id = NEW.thought_id AND s.system = v_system AND s.identity = v_target) THEN
      RAISE EXCEPTION USING ERRCODE = 'check_violation',
        MESSAGE = format('a thought does not link to itself (%s %s)', v_system, v_target);
    END IF;
    -- Origin is the validator's word, not the writer's: the source said it.
    NEW.payload := NEW.payload || jsonb_build_object('origin', 'structured');
    RETURN NEW;
  END IF;

  v_text    := NEW.payload->>'text';
  v_stance  := NEW.payload->>'stance';
  v_source  := NEW.payload->>'source_id';
  v_deleted := NEW.payload->>'source_deleted_id';

  IF jsonb_typeof(NEW.payload->'text') IS DISTINCT FROM 'string' OR btrim(v_text) = '' THEN
    RAISE EXCEPTION USING ERRCODE = 'check_violation',
      MESSAGE = 'a citation needs a non-empty text: the statement that rests on the source';
  END IF;
  IF v_stance IS NULL OR v_stance NOT IN ('stated', 'retrieved', 'inferred') THEN
    RAISE EXCEPTION USING ERRCODE = 'check_violation',
      MESSAGE = format('a citation''s stance must be stated, retrieved or inferred, got %L', v_stance);
  END IF;

  IF v_source IS NULL THEN
    IF v_deleted IS NULL
       OR v_deleted !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       OR NEW.payload->>'source_deleted_at' IS NULL THEN
      RAISE EXCEPTION USING ERRCODE = 'check_violation',
        MESSAGE = 'a citation names its source: payload.source_id must be a thought id (null only with source_deleted_id and source_deleted_at — the shape the guard writes when a source is deleted, or a detached row restored whole)';
    END IF;
    BEGIN
      PERFORM (NEW.payload->>'source_deleted_at')::timestamptz;
    EXCEPTION WHEN OTHERS THEN
      RAISE EXCEPTION USING ERRCODE = 'check_violation',
        MESSAGE = format('a detached citation''s source_deleted_at must be a timestamp, got %L', left(NEW.payload->>'source_deleted_at', 40));
    END;
    IF v_deleted IS DISTINCT FROM (v_deleted::uuid)::text THEN
      NEW.payload := NEW.payload || jsonb_build_object('source_deleted_id', v_deleted::uuid);
      v_deleted := (v_deleted::uuid)::text;
    END IF;
    IF TG_OP = 'INSERT' AND EXISTS (SELECT 1 FROM thoughts WHERE id = v_deleted::uuid) THEN
      NEW.payload := (NEW.payload - 'source_deleted_id' - 'source_deleted_at') || jsonb_build_object('source_id', v_deleted::uuid);
      v_source := v_deleted;
    ELSE
      IF TG_OP = 'INSERT' OR OLD.payload->>'source_id' IS NOT NULL THEN
        IF TG_OP = 'UPDATE' AND v_deleted::uuid IS DISTINCT FROM (OLD.payload->>'source_id')::uuid THEN
          RAISE EXCEPTION USING ERRCODE = 'check_violation',
            MESSAGE = format('a citation is detached only from the source it had (%s), not %s', OLD.payload->>'source_id', v_deleted);
        END IF;
        IF EXISTS (SELECT 1 FROM thoughts WHERE id = v_deleted::uuid) THEN
          RAISE EXCEPTION USING ERRCODE = 'check_violation',
            MESSAGE = format('a citation is detached only when its source is gone; thought %s still exists', v_deleted);
        END IF;
      ELSIF v_deleted::uuid IS DISTINCT FROM (OLD.payload->>'source_deleted_id')::uuid THEN
        RAISE EXCEPTION USING ERRCODE = 'check_violation',
          MESSAGE = 'a detached citation keeps the source it lost';
      END IF;
      RETURN NEW;
    END IF;
  END IF;

  IF v_source !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    RAISE EXCEPTION USING ERRCODE = 'check_violation',
      MESSAGE = format('a citation''s source_id must be a thought id, got %L', left(v_source, 60));
  END IF;
  IF v_source::uuid = NEW.thought_id THEN
    RAISE EXCEPTION USING ERRCODE = 'check_violation',
      MESSAGE = 'a thought cannot cite itself as a source';
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.payload->>'source_id' IS NULL AND OLD.payload ? 'source_deleted_id' THEN
    IF v_source::uuid IS DISTINCT FROM (OLD.payload->>'source_deleted_id')::uuid THEN
      RAISE EXCEPTION USING ERRCODE = 'check_violation',
        MESSAGE = format('a detached citation is not re-pointed at a new source (it rested on %s, deleted %s); record a new citation — it may only be re-attached to %s once that thought exists again', OLD.payload->>'source_deleted_id', OLD.payload->>'source_deleted_at', OLD.payload->>'source_deleted_id');
    END IF;
    NEW.payload := NEW.payload - 'source_deleted_id' - 'source_deleted_at';
  END IF;
  IF v_source IS DISTINCT FROM (v_source::uuid)::text THEN
    NEW.payload := NEW.payload || jsonb_build_object('source_id', v_source::uuid);
    v_source := (v_source::uuid)::text;
  END IF;
  IF NEW.payload ? 'source_deleted_id' OR NEW.payload ? 'source_deleted_at' THEN
    RAISE EXCEPTION USING ERRCODE = 'check_violation',
      MESSAGE = 'a citation with a source carries no source_deleted_id or source_deleted_at — those are the detached shape''s, written when the source is deleted';
  END IF;
  IF TG_OP = 'INSERT' OR v_source IS DISTINCT FROM (OLD.payload->>'source_id') THEN
    PERFORM 1 FROM thoughts WHERE id = v_source::uuid FOR KEY SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION USING ERRCODE = 'check_violation',
        MESSAGE = format('a citation''s source_id %s is not a thought', v_source);
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

COMMENT ON FUNCTION thought_facets_validate() IS
  'BEFORE INSERT OR UPDATE on thought_facets: refuses an unregistered kind. For a citation (042): a missing text, a stance outside stated | retrieved | inferred, a source_id that is not an existing thought or is the citing thought itself — all as check_violation — stores source_id lower-case, locks the source row FOR KEY SHARE; source_id may be null only in the detached shape, which keeps what it lost and is not re-pointed. For a link (053): relation one of references | child_of | parent_of (since 169) | blocks | blocked_by | relates_to | duplicate_of, system one lower-case word, target a non-empty identity within it, never the thought''s own (thought_sources); writes origin = structured. For a relation (084): written standing (no valid_until, no superseded_by), relation one of related | evolves | duplicate | distinct (distinct since 102), target an existing thought (locked FOR KEY SHARE) that is not the thought itself, stored lower-case, judge_key a non-empty string of at most 200 characters, confidence a number in 0..1 or absent; writes origin = judged; afterwards only its close (valid_until set, not in the future, every other column as it was) is admitted — no rewrite, re-open or move. For a subject (111): written standing, key a subject key (subject_key_valid), by one of metadata | first_line | model, judge_key a non-empty string of at most 200 characters; writes origin = derived; afterwards only its close, as a relation''s. For a relation since 120: one naming a subject key is a thread''s edge — relation evolves, the key a subject key (subject_key_valid), judge_key thread:<version>, no confidence — and writes origin = thread; any other must name no thread''s judge key, and writes origin = judged. Since 084 no facet changes its kind on UPDATE. A pure close of a link passes unjudged. For a deliverable (134): standing, on the thought it was written on, its payload exactly the projection of the thought''s deliverable_events (ob1_deliverable_payload), read under the deliverable''s lock and READ COMMITTED alone; a thought with no events has none, and an UPDATE of its status, forbidden or allowed, is refused unless an event moved it first. Migrations 042, 053, 084, 102, 111, 120, 134, 169.';

-- ---------------------------------------------------------------------------
-- 2. record_source_links — 053's body, keeping parent_of
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION record_source_links(
  p_thought_id uuid,
  p_system     text,
  p_links      jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_added   int := 0;
  v_closed  int := 0;
  v_dropped int := 0;
  v_total   int := 0;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM thoughts WHERE id = p_thought_id) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'NOT_FOUND');
  END IF;
  IF p_system IS NULL OR p_system !~ '^[a-z][a-z0-9_-]*$' THEN
    RAISE EXCEPTION 'record_source_links: p_system must name the source system as one lower-case word, got %', COALESCE(p_system, 'NULL');
  END IF;
  IF p_links IS NULL OR jsonb_typeof(p_links) <> 'array' THEN
    RAISE EXCEPTION 'record_source_links: p_links must be a JSON array of {relation, target}, got %', COALESCE(jsonb_typeof(p_links), 'NULL');
  END IF;

  -- The set the source states, cleaned to what the validator admits: a
  -- malformed item, an unknown relation or a self-reference is dropped and
  -- counted, not refused whole — one bad link must not lose the other forty.
  CREATE TEMP TABLE IF NOT EXISTS _rsl_in (relation text, target text) ON COMMIT DROP;
  DELETE FROM _rsl_in WHERE true;
  INSERT INTO _rsl_in (relation, target)
  SELECT DISTINCT lower(btrim(x->>'relation')), btrim(x->>'target')
    FROM jsonb_array_elements(p_links) x
   WHERE jsonb_typeof(x) = 'object'
     AND lower(btrim(x->>'relation')) IN ('references', 'child_of', 'parent_of', 'blocks', 'blocked_by', 'relates_to', 'duplicate_of')
     AND jsonb_typeof(x->'target') = 'string'
     AND btrim(x->>'target') <> '' AND length(btrim(x->>'target')) <= 512
     AND NOT EXISTS (SELECT 1 FROM thought_sources s WHERE s.thought_id = p_thought_id AND s.system = p_system AND s.identity = btrim(x->>'target'));
  SELECT count(*) INTO v_total FROM _rsl_in;
  v_dropped := (SELECT count(*) FROM jsonb_array_elements(p_links)) - v_total;

  -- Links this system stated before and does not now: closed, kept as history.
  WITH c AS (
    UPDATE thought_facets f
       SET valid_until = now()
     WHERE f.thought_id = p_thought_id AND f.kind = 'link' AND f.valid_until IS NULL
       AND f.payload->>'system' = p_system
       AND NOT EXISTS (SELECT 1 FROM _rsl_in i WHERE i.relation = f.payload->>'relation' AND i.target = f.payload->>'target')
    RETURNING 1)
  SELECT count(*) INTO v_closed FROM c;

  -- Links stated now and not active: added. An active one is kept as it is.
  WITH a AS (
    INSERT INTO thought_facets (thought_id, kind, payload)
    SELECT p_thought_id, 'link', jsonb_build_object('relation', i.relation, 'system', p_system, 'target', i.target)
      FROM _rsl_in i
     WHERE NOT EXISTS (
       SELECT 1 FROM thought_facets f
        WHERE f.thought_id = p_thought_id AND f.kind = 'link' AND f.valid_until IS NULL
          AND f.payload->>'system' = p_system AND f.payload->>'relation' = i.relation AND f.payload->>'target' = i.target)
    RETURNING 1)
  SELECT count(*) INTO v_added FROM a;

  RETURN jsonb_build_object('ok', true, 'added', v_added, 'closed', v_closed, 'kept', v_total - v_added, 'dropped', v_dropped);
END;
$$;

COMMENT ON FUNCTION record_source_links(uuid, text, jsonb) IS
  'One thought''s links from one source system, as a SET (053): every {relation, target} stated is active after the call — added when it was not, kept when it was — and every active link of that system not stated is closed (valid_until = now(), history, never deleted). The same set twice writes nothing. A malformed item, an unknown relation or a self-reference is dropped and counted. Returns {ok, added, closed, kept, dropped}; NOT_FOUND for a thought that is not there. The relations are 053''s six and, since 169, parent_of (SMD-5218). SMD-1867.';

-- ---------------------------------------------------------------------------
-- 3. consolidation_tickets_linked — 079's body, a parent_of link joining its
--    two tickets as child_of does
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION consolidation_tickets_linked(p_a jsonb, p_b jsonb)
RETURNS boolean
LANGUAGE sql
STABLE
AS $$
  SELECT CASE WHEN k.a IS NULL OR k.b IS NULL OR k.a = k.b THEN false ELSE EXISTS (
    SELECT 1
      FROM thought_facets f
      JOIN thoughts h ON h.id = f.thought_id
     WHERE f.kind = 'link'
       AND f.payload->>'system' = 'linear'
       AND f.valid_until IS NULL
       AND f.payload->>'relation' IN ('child_of', 'parent_of', 'blocks', 'blocked_by', 'relates_to')
       AND ((f.payload->>'target' = k.b AND coalesce(h.metadata->>'ticket', h.metadata->>'issue') = k.a)
         OR (f.payload->>'target' = k.a AND coalesce(h.metadata->>'ticket', h.metadata->>'issue') = k.b))
  ) END
    FROM (SELECT coalesce(p_a->>'ticket', p_a->>'issue') AS a, coalesce(p_b->>'ticket', p_b->>'issue') AS b) k
$$;

COMMENT ON FUNCTION consolidation_tickets_linked(jsonb, jsonb) IS
  'Whether two thoughts (their metadata) are filed under two different tickets — metadata->>''ticket'', else metadata->>''issue'', as node_state reads them — that an active Linear link relates in either direction (thought_facets kind link, system linear, relation child_of | parent_of (since 169) | blocks | blocked_by | relates_to; neither a text reference nor duplicate_of counts). The pair rule consolidation_candidates applies since 079, and the reason db/consolidate.ts names when it settles a stale proposal. Read-only. Migrations 079, 169 (SMD-2448, SMD-5218).';
