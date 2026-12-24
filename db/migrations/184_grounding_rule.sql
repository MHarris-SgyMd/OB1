-- =============================================================================
-- Migration 184: the grounding rule — a write that declares its content
--                inferred names the thoughts it was inferred from, or is
--                refused UNGROUNDED (SMD-1733)
-- =============================================================================
--
-- WHY
--   "Honest Lying" (arXiv 2605.29463) found that what stopped an agent's
--   beliefs freezing was grounded reflection: it must cite specific evidence
--   before it may record a conclusion. Labelling an unsourced inference is
--   the detection half; refusing it at the write is the prevention half, and
--   the cheap one. 046 put a stance (stated, retrieved, inferred) and cites on
--   the write event (SMD-1730), and nothing yet asks that an inference cite.
--
-- WHAT (the maintainer's decisions, 2026-12-22)
--   1. validate_write_event (046's, carried whole, the one copy of the event's
--      shape rule, which upsert_thought and update_thought call: a raw write
--      that sets ob1.event by hand is held to 046's stance CHECK alone, as it
--      was) refuses an event whose stance is inferred and whose cites are
--      empty, SQLSTATE OB007 (OB005 and OB006 are 139's), its message
--      beginning UNGROUNDED.
--   2. The event gains one key, allow_ungrounded (a boolean, write scope at
--      the server), for an inference whose evidence is outside the brain: it
--      lets the write through. It is read and not returned, so the audit row
--      records the stance and the cites the write declared; an inferred row
--      with no cites is one the override let through, or a raw write that
--      set ob1.event by hand (1).
--   3. What grounds a write is its event's cites. The REST core puts there
--      the call's cites, its derived_from and its support record's sources
--      (every relation but contradicts), those that exist, never the write's
--      own thought, so a support record written after the thought still
--      grounds it (SMD-3896's record is a write of its own). A raw SQL writer
--      that declares inferred names its sources in cites.
--   4. A write that declares no stance, or stated or retrieved, is refused
--      nothing new.
--   5. ob1_write_event_grounded(event, allow) is the rule, one IMMUTABLE
--      function the validator calls: preflight reads the call in the
--      validator's body to tell 184's validator from 046's re-applied by hand.
--
-- NOT HERE
--   A tool argument: the server's (capture_thought and update_thought take
--   stance, cites and allow_ungrounded; SMD-1733's server half). Per-statement
--   citations (042's record_citation, still unwired: SMD-1712). How content
--   was obtained (observed, reported, copied: SMD-3895, which widens stance).
--
-- SAFETY
--   Two functions replaced or added; no table, no row. No writer sets a
--   stance before this migration (0 of 26,451 events on the canary), so no
--   write that landed before it would be refused now. Re-applied: the same
--   two bodies. test-schema [167].
--
-- Prerequisites
--   046 (validate_write_event, thought_audit.stance and cites) and 025/032
--   (validate_derived_from, which the validator calls for cites). Refused by
--   name without them.
-- =============================================================================

DO $qc$
DECLARE
  v_missing text;
BEGIN
  SELECT string_agg(p.name, ', ' ORDER BY p.ord) INTO v_missing FROM (VALUES
      (0, '032 (validate_derived_from)', to_regprocedure('validate_derived_from(jsonb)') IS NULL),
      (1, '046 (validate_write_event)', to_regprocedure('validate_write_event(jsonb)') IS NULL),
      (2, '046 (thought_audit.stance)', NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass('thought_audit') AND attname = 'stance' AND NOT attisdropped))
    ) AS p(ord, name, missing)
   WHERE p.missing;
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION USING
      MESSAGE = 'migration 184 needs ' || v_missing || '; this schema lacks it',
      -- ASCII only: Bun's client hands a HINT holding a non-ASCII character back mis-decoded (030's fourth review pass).
      HINT = 'The ledger records the migrations but the schema is older. Re-apply every migration in one transaction: cd db && bun migrate.ts --url <url> --reapply',
      ERRCODE = 'invalid_schema_definition';
  END IF;
END
$qc$;

-- ---------------------------------------------------------------------------
-- 1. The rule: an event (validate_write_event's normalised object) is
--    grounded unless it declares inferred with no cites and no override. NULL
--    (no event) is grounded. IMMUTABLE: it reads its arguments alone.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ob1_write_event_grounded(p_event jsonb, p_allow boolean)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT NOT (COALESCE(p_event->>'stance', '') = 'inferred'
              AND COALESCE(jsonb_array_length(CASE WHEN jsonb_typeof(p_event->'cites') = 'array' THEN p_event->'cites' END), 0) = 0
              AND p_allow IS NOT TRUE)
$$;

COMMENT ON FUNCTION ob1_write_event_grounded(jsonb, boolean) IS
  'The grounding rule (SMD-1733): false when the write event (validate_write_event''s normalised object) declares stance inferred with no cites and p_allow is not true; true otherwise, NULL events included. validate_write_event refuses a false (SQLSTATE OB007, UNGROUNDED). Migration 184 / SMD-1733.';

-- ---------------------------------------------------------------------------
-- 2. validate_write_event — 046's, carried whole, with the override's key and
--    the rule before it returns.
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
   WHERE k NOT IN ('stance', 'cites', 'valid_from', 'valid_until', 'trust', 'actor_kind', 'allow_ungrounded');
  IF v_key IS NOT NULL THEN
    RAISE EXCEPTION
      'event carries a key the shape does not have: % — the keys are stance, cites, valid_from, valid_until, trust, actor_kind, allow_ungrounded.',
      v_key;
  END IF;

  IF v ? 'stance' AND jsonb_typeof(v->'stance') <> 'null' THEN
    IF jsonb_typeof(v->'stance') <> 'string' OR (v->>'stance') NOT IN ('stated', 'retrieved', 'inferred') THEN
      RAISE EXCEPTION 'event.stance must be stated, retrieved or inferred, got %.', v->'stance';
    END IF;
    v_out := v_out || jsonb_build_object('stance', v->>'stance');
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
  'The write event''s shape rule (046): NULL and JSON null are NULL; otherwise an object with only stance (stated|retrieved|inferred), cites (UUID strings naming existing thoughts — lowercased, de-duplicated, sorted), valid_from / valid_until (timestamps, in order), trust and actor_kind (operator|agent|ingested — claims the audit trigger checks against the key) and allow_ungrounded (a boolean, read and not returned), returned normalised, or an exception. Since 184 an event declaring stance inferred with no cites is refused, SQLSTATE OB007 (UNGROUNDED), unless allow_ungrounded is true (ob1_write_event_grounded). Called by upsert_thought (both inserting forms) and update_thought. Migration 046 / SMD-1730; 184 / SMD-1733.';
