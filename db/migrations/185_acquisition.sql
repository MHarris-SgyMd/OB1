-- =============================================================================
-- Migration 185: how a thought's content was obtained — the write event's
--                acquisition, recorded on the audit row (SMD-3895 PR 1)
-- =============================================================================
--
-- WHY
--   A thought records who wrote it, not how its content was obtained: seen
--   first-hand, told by someone, copied from a source, or concluded. Two notes
--   copied from one report read as two sources, and SMD-3904 (grouping
--   evidence by common root) needs to know. 184's stance (stated, retrieved,
--   inferred) says part of it.
--
-- WHAT (the maintainer's decisions, 2026-12-23)
--   1. thought_audit.acquisition, a new column beside stance (the way 046
--      keeps trust and actor kind apart): observed, reported, copied,
--      inferred or unknown, NULL where the write declared none. thought_audit
--      is the audit log, not the core thoughts table, which is untouched.
--   2. validate_write_event (184's, carried whole, the event's one shape rule,
--      which upsert_thought and update_thought call) takes the event key
--      acquisition, one of the five words, and returns it.
--   3. The grounding rule holds for acquisition inferred as for stance
--      inferred (ob1_write_event_grounded, 184's, carried): an event declaring
--      either inferred names what it was inferred from in cites, or is
--      refused OB007, UNGROUNDED, save with allow_ungrounded.
--   4. ob1_append_thought_event (055's, carried whole, the one writer of an
--      audit row) writes the event's acquisition, and counts it a
--      declaration in its late gate as it counts a stance.
--
-- NOT HERE
--   An unchanged write declaring acquisition alone records no event:
--   upsert_thought, update_thought and the audit trigger decide whether an
--   unchanged write is an event by a stance, cites or a window, and carrying
--   those three bodies for one key is a change of its own. A write that
--   changes something, or declares a stance or cites beside it, records it;
--   the server answers an edit declaring acquisition alone as one with
--   nothing to update.
--   Upstream references (SMD-3895 PR 2) and the derivation read (PR 3). The
--   tool argument is the server's (capture_thought and update_thought).
--
-- SAFETY
--   One column added, nullable, no default, no rewrite; three functions
--   replaced. No row changes. Re-applied: the column and its CHECK kept, the
--   same three bodies. test-schema [168].
--
-- Prerequisites
--   046 (thought_audit.stance), 055 (ob1_append_thought_event) and 184
--   (ob1_write_event_grounded, validate_write_event). Refused by name without
--   them.
-- =============================================================================

DO $qc$
DECLARE
  v_missing text;
BEGIN
  SELECT string_agg(p.name, ', ' ORDER BY p.ord) INTO v_missing FROM (VALUES
      (0, '046 (thought_audit.stance)', NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass('thought_audit') AND attname = 'stance' AND NOT attisdropped)),
      (1, '055 (ob1_append_thought_event)', to_regprocedure('ob1_append_thought_event(uuid, text, text, jsonb, jsonb)') IS NULL),
      (2, '184 (ob1_write_event_grounded)', to_regprocedure('ob1_write_event_grounded(jsonb, boolean)') IS NULL)
    ) AS p(ord, name, missing)
   WHERE p.missing;
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION USING
      MESSAGE = 'migration 185 needs ' || v_missing || '; this schema lacks it',
      -- ASCII only: Bun's client hands a HINT holding a non-ASCII character back mis-decoded (030's fourth review pass).
      HINT = 'The ledger records the migrations but the schema is older. Re-apply every migration in one transaction: cd db && bun migrate.ts --url <url> --reapply',
      ERRCODE = 'invalid_schema_definition';
  END IF;
END
$qc$;

-- ---------------------------------------------------------------------------
-- 1. The column, nullable, its five words held by a CHECK.
-- ---------------------------------------------------------------------------
ALTER TABLE thought_audit ADD COLUMN IF NOT EXISTS acquisition text;

DO $chk$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'thought_audit_acquisition_check') THEN
    ALTER TABLE thought_audit ADD CONSTRAINT thought_audit_acquisition_check
      CHECK (acquisition IS NULL OR acquisition IN ('observed', 'reported', 'copied', 'inferred', 'unknown'));
  END IF;
END
$chk$;

COMMENT ON COLUMN thought_audit.acquisition IS
  'How the content was obtained, as the write declared it (SMD-3895): observed (first-hand), reported (told by someone), copied (from a source), inferred (concluded; held to the grounding rule as stance inferred is) or unknown; NULL where it declared none. Beside stance, not a widening of it. Migration 185 / SMD-3895.';

-- ---------------------------------------------------------------------------
-- 2. The grounding rule, acquisition inferred held to it as stance inferred is.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ob1_write_event_grounded(p_event jsonb, p_allow boolean)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT NOT ((COALESCE(p_event->>'stance', '') = 'inferred' OR COALESCE(p_event->>'acquisition', '') = 'inferred')
              AND COALESCE(jsonb_array_length(CASE WHEN jsonb_typeof(p_event->'cites') = 'array' THEN p_event->'cites' END), 0) = 0
              AND p_allow IS NOT TRUE)
$$;

COMMENT ON FUNCTION ob1_write_event_grounded(jsonb, boolean) IS
  'The grounding rule (SMD-1733): false when the write event (validate_write_event''s normalised object) declares stance inferred (since 185, or acquisition inferred) with no cites and p_allow is not true; true otherwise, NULL events included. validate_write_event refuses a false (SQLSTATE OB007, UNGROUNDED). Migration 184 / SMD-1733; 185 / SMD-3895.';

-- ---------------------------------------------------------------------------
-- 3. validate_write_event — 184's, carried whole, with the acquisition key.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION validate_write_event(p_event jsonb)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
AS $$
DECLARE
  v        jsonb := p_event;
  v_out    jsonb := '{}'::jsonb;
  v_key    text;
  v_from   timestamptz;
  v_until  timestamptz;
  v_ts     timestamptz;
  v_cites  jsonb;
  v_allow  boolean;
BEGIN
  IF v IS NULL OR jsonb_typeof(v) = 'null' THEN
    RETURN NULL;
  END IF;
  IF jsonb_typeof(v) <> 'object' THEN
    RAISE EXCEPTION
      'event must be a JSON object, got %. A client that binds a JS string to a jsonb parameter double-encodes it — pass an object, or cast explicitly.',
      jsonb_typeof(v);
  END IF;

  SELECT string_agg(k, ', ' ORDER BY k) INTO v_key
    FROM jsonb_object_keys(v) AS k
   WHERE k NOT IN ('stance', 'cites', 'valid_from', 'valid_until', 'trust', 'actor_kind', 'allow_ungrounded', 'acquisition');
  IF v_key IS NOT NULL THEN
    RAISE EXCEPTION
      'event carries a key the shape does not have: % — the keys are stance, cites, valid_from, valid_until, trust, actor_kind, allow_ungrounded, acquisition.',
      v_key;
  END IF;

  IF v ? 'stance' AND jsonb_typeof(v->'stance') <> 'null' THEN
    IF jsonb_typeof(v->'stance') <> 'string' OR (v->>'stance') NOT IN ('stated', 'retrieved', 'inferred') THEN
      RAISE EXCEPTION 'event.stance must be stated, retrieved or inferred, got %.', v->'stance';
    END IF;
    v_out := v_out || jsonb_build_object('stance', v->>'stance');
  END IF;

  -- 185 (SMD-3895): how the content was obtained, one of five words.
  IF v ? 'acquisition' AND jsonb_typeof(v->'acquisition') <> 'null' THEN
    IF jsonb_typeof(v->'acquisition') <> 'string' OR (v->>'acquisition') NOT IN ('observed', 'reported', 'copied', 'inferred', 'unknown') THEN
      RAISE EXCEPTION 'event.acquisition must be observed, reported, copied, inferred or unknown, got %.', left((v->'acquisition')::text, 80);
    END IF;
    v_out := v_out || jsonb_build_object('acquisition', v->>'acquisition');
  END IF;

  FOREACH v_key IN ARRAY ARRAY['trust', 'actor_kind'] LOOP
    IF v ? v_key AND jsonb_typeof(v->v_key) <> 'null' THEN
      IF jsonb_typeof(v->v_key) <> 'string' OR (v->>v_key) NOT IN ('operator', 'agent', 'ingested') THEN
        RAISE EXCEPTION 'event.% must be operator, agent or ingested, got %.', v_key, v->v_key;
      END IF;
      v_out := v_out || jsonb_build_object(v_key, v->>v_key);
    END IF;
  END LOOP;

  IF v ? 'cites' AND jsonb_typeof(v->'cites') <> 'null' THEN
    -- One rule, one copy: derived_from's (032's validate_derived_from) — a JSON
    -- array of UUID strings naming thoughts that exist, lowercased,
    -- de-duplicated, sorted; [] and JSON null are NULL. Its refusals name
    -- derived_from, so they are re-raised naming the event's field. A
    -- subtransaction, entered only when cites are named (first review pass:
    -- the first draft carried a second copy of the rule).
    BEGIN
      v_cites := validate_derived_from(v->'cites');
    EXCEPTION WHEN others THEN
      -- The rule's message echoes the input; bounded here, since a client
      -- can send a long one (run-it: a 100,000-character cite came back whole).
      RAISE EXCEPTION '%', left(replace(SQLERRM, 'derived_from', 'event.cites'), 500)
        || CASE WHEN length(SQLERRM) > 500 THEN '…' ELSE '' END;
    END;
    IF v_cites IS NOT NULL THEN
      v_out := v_out || jsonb_build_object('cites', v_cites);
    END IF;
  END IF;

  IF (v ? 'valid_from' AND jsonb_typeof(v->'valid_from') <> 'null')
     OR (v ? 'valid_until' AND jsonb_typeof(v->'valid_until') <> 'null') THEN
    -- A timestamp is a string that begins as a date does — YYYY-MM-DD — before
    -- Postgres is asked to read it: its input function also takes 'now',
    -- 'today', 'yesterday' and 'infinity', and a client's "now" would land as
    -- the call's time and read as a fact about the world (run-it, first
    -- review pass). An input with no zone is read as UTC, not in the
    -- session's TimeZone: two servers over one brain, or one behind a pooler
    -- at UTC, must record the same instant for one declaration (fourth
    -- review pass). An input with a zone is read as Postgres reads it. Which
    -- an input is, Postgres decides, not a pattern of ours: ' UTC' is APPENDED
    -- and the cast tried — it succeeds only when the input carried no zone,
    -- since Postgres refuses two — and on failure the input is cast as it
    -- came, and refused if that fails too. The fifth pass had a pattern for
    -- "has a zone", and Postgres's timestamp reader accepts more trailing
    -- words than any zone — AM, PM, BC, AD, a weekday — so "10:00 PM" went
    -- through the zoned reader and landed in the session's zone (run-it,
    -- sixth review pass); before that, the naive reader had DISCARDED a
    -- trailing zone or a one- or three-digit offset, so "10:00:00 -5" read
    -- as 10:00 (run-it, fifth review pass). Postgres's reading is the
    -- contract, including its corners: "-5" is -05:00, "+123" is +01:23, and
    -- a bare "UTC+5" or "GMT-3" is a POSIX zone, hours WEST of Greenwich, as
    -- Etc/GMT+5 is — a client that means Karachi writes "+05:00" or
    -- Asia/Karachi. Independent of the session's TimeZone, and measured so
    -- across ninety inputs (run-it, seventh review pass); an ABBREVIATION —
    -- EST, IST, CST — resolves through the session's timezone_abbreviations,
    -- Postgres's own table, which the server never sets and no pooler does:
    -- a client that must not depend on it writes an offset or a region name.
    -- One copy of the rule for both bounds, in the loop; the echo bounded,
    -- as the other refusals' are. A subtransaction, entered only when a
    -- window is named; a second only for a zoned input.
    FOREACH v_key IN ARRAY ARRAY['valid_from', 'valid_until'] LOOP
      IF v ? v_key AND jsonb_typeof(v->v_key) <> 'null' THEN
        IF jsonb_typeof(v->v_key) <> 'string' OR (v->>v_key) !~ '^\d{4}-\d{2}-\d{2}' THEN
          RAISE EXCEPTION 'event.% must be a timestamp string beginning YYYY-MM-DD, got %.', v_key, left((v->v_key)::text, 80);
        END IF;
        BEGIN
          v_ts := ((v->>v_key) || ' UTC')::timestamptz;
        EXCEPTION WHEN others THEN
          BEGIN
            v_ts := (v->>v_key)::timestamptz;
          EXCEPTION WHEN others THEN
            RAISE EXCEPTION 'event.% must be a timestamp, got %.', v_key, left((v->v_key)::text, 80);
          END;
        END;
        IF v_key = 'valid_from' THEN v_from := v_ts; ELSE v_until := v_ts; END IF;
      END IF;
    END LOOP;
    IF v_from IS NOT NULL AND v_until IS NOT NULL AND v_from > v_until THEN
      RAISE EXCEPTION 'event.valid_from (%) is after valid_until (%).', v_from, v_until;
    END IF;
    IF v_from IS NOT NULL THEN
      v_out := v_out || jsonb_build_object('valid_from', v_from);
    END IF;
    IF v_until IS NOT NULL THEN
      v_out := v_out || jsonb_build_object('valid_until', v_until);
    END IF;
  END IF;

  -- 184 (SMD-1733): the override is a boolean the write gives, read here and
  -- not returned: the audit row records what the write declared (its stance
  -- and its cites), and an inferred row with no cites is one the override let
  -- through, or a raw write that set ob1.event by hand.
  IF v ? 'allow_ungrounded' AND jsonb_typeof(v->'allow_ungrounded') <> 'null' THEN
    IF jsonb_typeof(v->'allow_ungrounded') <> 'boolean' THEN
      RAISE EXCEPTION 'event.allow_ungrounded must be true or false, got %.', left((v->'allow_ungrounded')::text, 80);
    END IF;
    v_allow := (v->'allow_ungrounded')::boolean;
  END IF;

  -- The grounding rule (184, SMD-1733): an event that declares its write
  -- inferred names what it was inferred from, or says it may stand without.
  IF NOT ob1_write_event_grounded(v_out, v_allow) THEN
    RAISE EXCEPTION USING ERRCODE = 'OB007',
      MESSAGE = 'UNGROUNDED: the write declares its content inferred and names nothing it was inferred from',
      HINT = 'Name the thoughts it was inferred from in event.cites, declare it stated, or set event.allow_ungrounded to true where the evidence is outside the brain.';
  END IF;

  RETURN NULLIF(v_out, '{}'::jsonb);
END;
$$;

COMMENT ON FUNCTION validate_write_event(jsonb) IS
  'The write event''s shape rule (046): NULL and JSON null are NULL; otherwise an object with only stance (stated|retrieved|inferred), cites (UUID strings naming existing thoughts — lowercased, de-duplicated, sorted), valid_from / valid_until (timestamps, in order), trust and actor_kind (operator|agent|ingested — claims the audit trigger checks against the key) allow_ungrounded (a boolean, read and not returned) and, since 185, acquisition (observed|reported|copied|inferred|unknown), returned normalised, or an exception. Since 184 an event declaring stance inferred (since 185, or acquisition inferred) with no cites is refused, SQLSTATE OB007 (UNGROUNDED), unless allow_ungrounded is true (ob1_write_event_grounded). Called by upsert_thought (both inserting forms) and update_thought. Migration 046 / SMD-1730; 184 / SMD-1733; 185 / SMD-3895.';

-- ---------------------------------------------------------------------------
-- 4. ob1_append_thought_event — 055's, carried whole, writing the acquisition.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ob1_append_thought_event(
  p_thought uuid,
  p_action  text,
  p_source  text,
  p_diff    jsonb,
  p_event   jsonb
)
RETURNS uuid
LANGUAGE plpgsql
AS $$
DECLARE
  actor      jsonb := ob1_current_actor();
  event      jsonb := CASE WHEN p_action = 'delete' THEN NULL ELSE p_event END;
  v_agent    uuid;
  v_kind     text;
  v_declared text;
  v_trust    text;
  v_origin   text;
  v_claimed  jsonb := '{}'::jsonb;
  v_context  jsonb;
  v_id       uuid;
BEGIN
  /**
   * A malformed id must not break the mutation (008: audit observes, it does
   * not obstruct). Guarded by a pattern rather than BEGIN … EXCEPTION, which
   * would open a subtransaction on every row (046). The pattern is the
   * canonical hyphenated form, the only one this server emits.
   */
  v_agent := CASE
    WHEN actor->>'agent_id' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    THEN (actor->>'agent_id')::uuid
  END;

  /**
   * ob1:audit-event-from-the-key — a CONTRACT SENTINEL, not prose (the 014
   * convention); preflight's `audit events` check and test-schema read it.
   *
   * 046: actor_kind is the REGISTRY's word for who holds the key —
   * ob1_agents.kind by the id the envelope carries (010) or, for a writer
   * that never resolved one, by the key's name. The payload's own actor_kind
   * is never copied: the database never sees the key, so the row the
   * operator classified is the one thing a claim can be checked against.
   * NULL is honest — an unclassified key, or a mutation made outside the
   * server. The boundary (046): the envelope's name and id are the SERVER's
   * word; what is enforced is that the EVENT's claims cannot exceed the
   * envelope's identity.
   *
   * Only when an envelope is there to look up: a raw write with no actor set
   * must not probe the registry — a SELECT the writer's role may not hold,
   * whose answer could only be NULL.
   */
  IF v_agent IS NOT NULL OR actor->>'name' IS NOT NULL THEN
    v_kind := ob1_registry_kind(v_agent, actor->>'name');
  END IF;

  /**
   * trust is the CEILING on the content, and the key's kind is the highest it
   * can be (046): undeclared, it is the kind; declared lower, the declaration
   * stands; declared higher, it is clamped and the attempt recorded under
   * `claimed`. A key of unknown kind supports only a declared `ingested`.
   * ob1_trust_ceiling is the one copy, which the amendment gate and the
   * backfill call too.
   */
  v_declared := event->>'trust';
  v_trust := ob1_trust_ceiling(v_kind, v_declared);
  IF v_declared IS NOT NULL AND v_declared IS DISTINCT FROM v_trust THEN
    v_claimed := v_claimed || jsonb_build_object('trust', v_declared);
  END IF;
  IF event->>'actor_kind' IS NOT NULL AND (event->>'actor_kind') IS DISTINCT FROM v_kind THEN
    v_claimed := v_claimed || jsonb_build_object('actor_kind', event->>'actor_kind');
  END IF;

  -- The free-form remainder (046): everything the envelope carried that has no
  -- column. `via` joins the strip list when it is a door (ob1_door_of, read
  -- once, so the column and the strip cannot disagree); `source` LEAVES it —
  -- the column is the row's own metadata.source, one vocabulary. A `claimed`
  -- the envelope sent moves under caller_claimed first: `claimed` is THIS
  -- function's key, read by the gate and the backfill as the declaration filed
  -- while the key was unclassified, and a caller must not pre-seed it.
  v_context := COALESCE(actor - 'name' - 'session' - 'agent_id', '{}'::jsonb);
  v_origin := ob1_door_of(actor);
  IF v_origin IS NOT NULL THEN
    v_context := v_context - 'via';
  END IF;
  IF v_context ? 'claimed' THEN
    v_context := (v_context - 'claimed') || jsonb_build_object('caller_claimed', v_context->'claimed');
  END IF;
  IF v_claimed <> '{}'::jsonb THEN
    v_context := v_context || jsonb_build_object('claimed', v_claimed);
  END IF;

  -- 046's late gate: an unchanged write whose event carried only a trust or an
  -- actor_kind the key supports — a lowering, honoured — is nothing to record.
  -- One the key does NOT support — a clamp — is a fact about the caller, and
  -- this row is the only place SMD-1724 can count it. Stance, cites and a
  -- window were let through by the trigger's no-op guard.
  IF p_action = 'update' AND p_diff = '{}'::jsonb
     AND NOT COALESCE(event ?| ARRAY['stance', 'cites', 'valid_from', 'valid_until', 'acquisition'], false)
     AND v_claimed = '{}'::jsonb THEN
    RETURN NULL;
  END IF;

  INSERT INTO thought_audit (
    thought_id, action, source, actor_name, canonical_agent_id,
    author_session_id, diff, actor_context,
    actor_kind, trust, origin, stance, cites, valid_from, valid_until, acquisition)
  VALUES (
    p_thought,
    p_action,
    -- 046: the row's own metadata.source, and nothing else.
    p_source,
    actor->>'name',
    v_agent,
    actor->>'session',
    p_diff,
    -- NULL rather than an empty object when the actor carries nothing extra.
    NULLIF(v_context, '{}'::jsonb),
    v_kind,
    v_trust,
    v_origin,
    -- NULL throughout on a tombstone: a tombstone declares nothing (046).
    event->>'stance',
    CASE WHEN event ? 'cites' THEN ARRAY(SELECT jsonb_array_elements_text(event->'cites'))::uuid[] END,
    (event->>'valid_from')::timestamptz,
    (event->>'valid_until')::timestamptz,
    -- 185 (SMD-3895): how the content was obtained, as the write declared it.
    event->>'acquisition'
  )
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

COMMENT ON FUNCTION ob1_append_thought_event(uuid, text, text, jsonb, jsonb) IS
  'Append one thought_audit row — 046''s trigger tail as a function: who from the ob1.actor envelope and the registry (ob1_registry_kind by the envelope''s id, else its name; never from the payload), the trust ceiling (ob1_trust_ceiling), the door (ob1_door_of), a claim the key could not support filed under actor_context.claimed, the event''s stance / cites / window and, since 185, its acquisition (none on a delete), and 046''s late gate (an update with an empty diff declaring only a trust or kind the key supports writes nothing). Returns the row''s id, or NULL when the gate dropped it. thoughts_write_audit calls it for every audited write; SMD-1997 step 2 makes the write functions call it before the row exists. Migration 055 / SMD-2115; 185 / SMD-3895.';
