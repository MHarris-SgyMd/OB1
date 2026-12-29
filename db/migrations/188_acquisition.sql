-- =============================================================================
-- Migration 188: how a thought's content was obtained — the write event's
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
--   5. The writers that decide whether a write changing nothing is an event
--      count acquisition as they count a stance (the maintainer, 2026-12-24,
--      after review pass 1 found a no-op change's acquisition dropped while
--      the reply said it was declared): upsert_thought's two inserting forms,
--      update_thought and the audit trigger, each 187's (SMD-2011's stated
--      window) carried whole with acquisition added to its declared-event
--      list. A
--      write that changes nothing and declares acquisition alone records an
--      audit event with an empty diff, as one declaring a stance does.
--
-- NOT HERE
--   Upstream references (SMD-3895 PR 2) and the derivation read (PR 3). The
--   tool argument is the server's (capture_thought and update_thought).
--
-- SAFETY
--   One column added, nullable, no default, no rewrite; seven functions
--   replaced, each keeping its signature, so its grants. No row changes.
--   Re-applied: the column and its CHECK kept, the same seven bodies.
--   test-schema [170].
--
-- Prerequisites
--   046 (thought_audit.stance), 055 (ob1_append_thought_event), what the
--   upsert_thought bodies call (055's, 060's, 061's and 073's functions, as
--   080's own guard asks: 188 replaces those bodies, so a by-hand 060, 061
--   or 073 that put an earlier one back is no reason to refuse), 148
--   (update_thought's 11-argument form), 179 (the valid window), 184
--   (ob1_write_event_grounded, validate_write_event) and 187 (the stated
--   window the carried bodies write: thoughts.stated_until and
--   ob1_window_close). Refused by name without them.
-- =============================================================================

DO $qc$
DECLARE
  v_missing text;
BEGIN
  SELECT string_agg(p.name, ', ' ORDER BY p.ord) INTO v_missing FROM (VALUES
      (0, '046 (thought_audit.stance)', NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass('thought_audit') AND attname = 'stance' AND NOT attisdropped)),
      (1, '055 (ob1_append_thought_event)', to_regprocedure('ob1_append_thought_event(uuid, text, text, jsonb, jsonb)') IS NULL),
      (2, '055, 060, 061 and 073 (ob1_actor_stamp_kept, ob1_refresh_thought_vector, ob1_record_derivation, ob1_declared_trust, ob1_actor_stamp)',
          to_regprocedure('ob1_declared_trust(jsonb, jsonb, jsonb)') IS NULL OR to_regprocedure('ob1_actor_stamp(jsonb, text)') IS NULL
          OR to_regprocedure('ob1_actor_stamp_kept(jsonb, jsonb)') IS NULL
          OR to_regprocedure('ob1_record_derivation(text, uuid, uuid[], text[], text, jsonb, uuid)') IS NULL
          OR to_regprocedure('ob1_refresh_thought_vector(uuid, vector, text)') IS NULL),
      (3, '148 (update_thought, 11 arguments)', to_regprocedure('update_thought(uuid, text, jsonb, vector, jsonb, timestamptz, jsonb, text, jsonb, jsonb, jsonb)') IS NULL),
      (4, '179 (ob1_close_windows)', to_regprocedure('ob1_close_windows(integer)') IS NULL),
      (5, '184 (ob1_write_event_grounded)', to_regprocedure('ob1_write_event_grounded(jsonb, boolean)') IS NULL),
      (6, '187 (thoughts.stated_until, ob1_window_close)',
          NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass('thoughts') AND attname = 'stated_until' AND NOT attisdropped)
          OR NOT EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'ob1_window_close'))
    ) AS p(ord, name, missing)
   WHERE p.missing;
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION USING
      MESSAGE = 'migration 188 needs ' || v_missing || '; this schema lacks it',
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
  'How the content was obtained, as the write declared it (SMD-3895): observed (first-hand), reported (told by someone), copied (from a source), inferred (concluded; held to the grounding rule as stance inferred is) or unknown; NULL where it declared none. Beside stance, not a widening of it. Migration 188 / SMD-3895.';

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
  'The grounding rule (SMD-1733): false when the write event (validate_write_event''s normalised object) declares stance inferred (since 188, or acquisition inferred) with no cites and p_allow is not true; true otherwise, NULL events included. validate_write_event refuses a false (SQLSTATE OB007, UNGROUNDED). Migration 184 / SMD-1733; 188 / SMD-3895.';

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

  -- 188 (SMD-3895): how the content was obtained, one of five words.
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
  'The write event''s shape rule (046): NULL and JSON null are NULL; otherwise an object with only stance (stated|retrieved|inferred), cites (UUID strings naming existing thoughts — lowercased, de-duplicated, sorted), valid_from / valid_until (timestamps, in order), trust and actor_kind (operator|agent|ingested — claims the audit trigger checks against the key) allow_ungrounded (a boolean, read and not returned) and, since 188, acquisition (observed|reported|copied|inferred|unknown), returned normalised, or an exception. Since 184 an event declaring stance inferred (since 188, or acquisition inferred) with no cites is refused, SQLSTATE OB007 (UNGROUNDED), unless allow_ungrounded is true (ob1_write_event_grounded). Called by upsert_thought (both inserting forms) and update_thought. Migration 046 / SMD-1730; 184 / SMD-1733; 188 / SMD-3895.';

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
    -- 188 (SMD-3895): how the content was obtained, as the write declared it.
    event->>'acquisition'
  )
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

COMMENT ON FUNCTION ob1_append_thought_event(uuid, text, text, jsonb, jsonb) IS
  'Append one thought_audit row — 046''s trigger tail as a function: who from the ob1.actor envelope and the registry (ob1_registry_kind by the envelope''s id, else its name; never from the payload), the trust ceiling (ob1_trust_ceiling), the door (ob1_door_of), a claim the key could not support filed under actor_context.claimed, the event''s stance / cites / window and, since 188, its acquisition (none on a delete), and 046''s late gate (an update with an empty diff declaring only a trust or kind the key supports writes nothing). Returns the row''s id, or NULL when the gate dropped it. thoughts_write_audit calls it for every audited write; SMD-1997 step 2 makes the write functions call it before the row exists. Migration 055 / SMD-2115; 188 / SMD-3895.';

-- ---------------------------------------------------------------------------
-- 5. upsert_thought(text, jsonb) — 187's, carried whole: an event declaring
--    acquisition is a declared event.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION upsert_thought(p_content text, p_payload jsonb DEFAULT '{}')
RETURNS jsonb AS $$
DECLARE
  v_fingerprint text;
  v_id          uuid;
  v_existed     boolean := false;
  v_event       jsonb;
  v_decl        jsonb;  -- 073: v_event with the payload's trust folded in
  v_old_meta    jsonb;
  v_new_meta    jsonb;
  v_diff        jsonb;
  v_ev          uuid;
  v_keep        boolean;  -- 080: p_payload.recapture = 'keep'
BEGIN
  -- 005's guard, carried forward verbatim.
  IF p_payload IS NOT NULL AND jsonb_typeof(p_payload) <> 'object' THEN
    RAISE EXCEPTION
      'upsert_thought: p_payload must be a JSON object, got %. A client that binds a JS string to a jsonb parameter double-encodes it — pass an object, or cast explicitly.',
      jsonb_typeof(p_payload);
  END IF;

  -- 060: 005's guard for the payload's metadata too — an array, a string or
  -- a number there made the row's metadata that shape, after which every
  -- later event had no source and no mark (run-it, second review pass;
  -- 046's COALESCE accepted it). A JSON null stays, as 046 and the
  -- projector keep it.
  IF p_payload ? 'metadata' AND jsonb_typeof(p_payload->'metadata') NOT IN ('object', 'null') THEN
    RAISE EXCEPTION
      'upsert_thought: p_payload.metadata must be a JSON object, got %. A client that binds a JS string to a jsonb parameter double-encodes it — pass an object, or cast explicitly.',
      jsonb_typeof(p_payload->'metadata');
  END IF;

  -- 080: what a re-capture may write — 'merge', the default, or 'keep' —
  -- refused here by the key's name, before the write is known to be one.
  -- A JSON null is no word, as the lineage envelope's is.
  IF p_payload ? 'recapture' AND jsonb_typeof(p_payload->'recapture') <> 'null'
     AND (jsonb_typeof(p_payload->'recapture') <> 'string' OR p_payload->>'recapture' NOT IN ('keep', 'merge')) THEN
    RAISE EXCEPTION 'upsert_thought: p_payload.recapture must be "keep" or "merge", got %.', p_payload->'recapture';
  END IF;
  v_keep := COALESCE(p_payload->>'recapture' = 'keep', false);

  -- 008's actor, as the 3-argument form has read it since then (033): the
  -- append attributes the capture through the two-step fallback instead of
  -- recording NULL. Transaction-local.
  IF p_payload ? 'actor' THEN
    PERFORM set_config('ob1.actor', p_payload->>'actor', true);
  END IF;

  -- 046: the write event's shape, refused here as a bad payload is. 060: the
  -- event rides the append, and the setting a raw write later in this
  -- transaction would read is cleared here, as 046 cleared it before its
  -- write.
  v_event := validate_write_event(p_payload->'event');
  PERFORM set_config('ob1.event', '', true);
  -- ob1:write-stamps-trust — a CONTRACT SENTINEL, not prose (the 014
  -- convention); preflight's `atomic capture` and `edit signature` read it.
  -- 073: a payload's metadata.trust is a declaration — folded into the event
  -- once the row is read (v_decl, below: on a re-capture an echo of the
  -- row's own trust is none), so the stamp and the append weigh one word
  -- (ob1_declared_trust), and a new text is stamped with its trust
  -- (ob1_actor_stamp(jsonb, text)).

  v_fingerprint := content_fingerprint_of(p_content);

  -- ob1:capture-takes-fingerprint-lock — a CONTRACT SENTINEL, not prose (the
  -- 014 convention); preflight's `atomic capture` reads it. 033: the lock 018
  -- takes for an edit that would take this key, spelled the same, taken
  -- before the row read so a concurrent writer of this text has committed
  -- before the read runs (READ COMMITTED).
  PERFORM pg_advisory_xact_lock(hashtextextended(v_fingerprint, 0));

  -- 060: the row read the 3-argument form has had since 035, under the same
  -- advisory lock — 046's form was a pure INSERT ... ON CONFLICT with no row
  -- lock. A named delta, unobservable to a caller: the advisory lock already
  -- serialises every writer of this text.
  SELECT id, metadata INTO v_id, v_old_meta
    FROM thoughts WHERE content_fingerprint = v_fingerprint FOR NO KEY UPDATE;

  -- ob1:capture-sets-write-event — a CONTRACT SENTINEL, not prose (the 014
  -- convention); preflight's `atomic capture` reads it. 046: the declared
  -- event reaches the audit row — since 060 by the append itself, not by a
  -- setting the trigger reads.
  -- ob1:capture-appends-then-projects — a CONTRACT SENTINEL, not prose (the
  -- 014 convention); preflight's `atomic capture` reads it. 060: the event
  -- is appended first and the row projected from it.
  v_existed := FOUND;
  IF NOT v_existed THEN
    BEGIN
      v_id       := gen_random_uuid();
      v_decl     := ob1_declared_trust(v_event, p_payload->'metadata', NULL);
      v_new_meta := ob1_actor_stamp(COALESCE(p_payload->'metadata', '{}'::jsonb), v_decl->>'trust');
      v_diff     := ob1_thought_diff('capture', NULL, p_content, NULL, v_new_meta, false, false,
                                     NULL, NULL, NULL, NULL, NULL, v_fingerprint);
      -- ob1:capture-states-its-window — a CONTRACT SENTINEL, not prose (the 014
      -- convention); test-schema [169] reads it. 187 (SMD-2011): the window
      -- the event states is the row's.
      v_diff     := v_diff || COALESCE(ob1_capture_window(v_event), '{}'::jsonb);
      v_ev       := ob1_append_thought_event(v_id, 'capture', v_new_meta->>'source', v_diff, v_decl);
      IF v_ev IS NULL THEN
        RAISE EXCEPTION 'upsert_thought: the append recorded no capture event for %', v_id;
      END IF;
      PERFORM ob1_project_thought_event(v_ev);
    EXCEPTION WHEN unique_violation THEN
      -- A writer that takes no fingerprint lock — a raw import, a backfill,
      -- a community schema — committed this text between the row read and
      -- the projection. 046's INSERT ... ON CONFLICT merged into it; the
      -- projector's INSERT meets the unique index. The event rolls back with
      -- this block; the row that landed is read under the lock still held
      -- and merged as a re-capture (run-it, first review pass). A raw row
      -- written on THIS connection inside the append — a trigger on the log
      -- — rolls back with the block, so nothing is found and the violation
      -- is re-raised as itself (run-it, second review pass).
      SELECT id, metadata INTO v_id, v_old_meta
        FROM thoughts WHERE content_fingerprint = v_fingerprint FOR NO KEY UPDATE;
      IF NOT FOUND THEN
        RAISE;
      END IF;
      v_existed := true;
      v_ev := NULL;
    END;
  END IF;
  IF v_existed AND v_keep THEN
    -- ob1:recapture-keep-leaves-the-row — a CONTRACT SENTINEL, not prose (the
    -- 014 convention); preflight's `atomic capture` reads it. 080: under
    -- 'keep' (the server's word for a key that cannot read) the existing row
    -- is left as it is — no merge, no event, no updated_at; this form takes
    -- no vector, so nothing at all (SMD-2539).
    NULL;
  ELSIF v_existed THEN
    -- A re-capture: the metadata merged as 046's ON CONFLICT merged it, the
    -- stamp kept (050: the mark follows the content, and the content is the
    -- same), 046's no-op gate — an update event only when the merge changed
    -- something or the envelope declared stance, cites, a window or (188) an acquisition; a write
    -- that changes nothing writes nothing and moves no updated_at (060's
    -- named delta).
    v_decl     := ob1_declared_trust(v_event, p_payload->'metadata', v_old_meta);
    v_new_meta := ob1_actor_stamp_kept(v_old_meta || COALESCE(p_payload->'metadata', '{}'::jsonb), v_old_meta);
    v_diff     := ob1_thought_diff('update', p_content, p_content, v_old_meta, v_new_meta, false, false,
                                   NULL, NULL, NULL, NULL, v_fingerprint, v_fingerprint);
    IF v_diff <> '{}'::jsonb OR COALESCE(v_decl ?| ARRAY['stance', 'cites', 'valid_from', 'valid_until', 'trust', 'actor_kind', 'acquisition'], false) THEN
      v_ev := ob1_append_thought_event(v_id, 'update', v_new_meta->>'source', v_diff, v_decl);
      IF v_ev IS NOT NULL THEN  -- 046's late gate may drop an unchanged write carrying only a trust or an actor_kind
        PERFORM ob1_project_thought_event(v_ev);
      END IF;
    END IF;
  END IF;

  RETURN jsonb_build_object('id', v_id, 'fingerprint', v_fingerprint)
         -- 187 (SMD-2011): whether the window the event stated is the row's. A
         -- re-capture's is not, as its provenance is not (035). And the ends as
         -- the database read them: a region's clock is an instant only here.
         || CASE WHEN COALESCE(v_event ?| ARRAY['valid_from', 'valid_until'], false)
                 THEN jsonb_build_object('window', jsonb_build_object('written', NOT v_existed, 'from', v_event->'valid_from', 'until', v_event->'valid_until')) ELSE '{}'::jsonb END;
END;
$$ LANGUAGE plpgsql;

COMMENT ON FUNCTION upsert_thought(text, jsonb) IS
  'Capture without a vector: content + metadata, merged into the row holding the same normalised text. Reads p_payload.actor (008, here since 033) for the audit row. Takes the fingerprint advisory lock before the row read (033), the one update_thought takes, so a capture and an edit of one text are serialised (READ COMMITTED), and since 060 locks the row it lands on FOR NO KEY UPDATE as the 3-argument form does. Refuses a non-object payload (005). Reads no provenance from the envelope. Reads p_payload.event (046) — {stance, cites, valid_from, valid_until, trust, actor_kind, acquisition} — validated by validate_write_event and carried by the append. Since 060 the event is appended first (ob1_append_thought_event) and the row projected from it (ob1_project_thought_event); a re-capture that changes nothing writes nothing and moves no updated_at. Called by PostgREST clients by name and the two-step capture fallback; the servers capture through the 3- and 4-argument forms. Since 073 a payload''s metadata.trust is a declaration folded into the event (ob1_declared_trust) and a new text''s metadata carries the trust the append records (ob1_actor_stamp(jsonb, text)); a re-capture keeps the row''s. Since 080 p_payload.recapture = ''keep'' leaves an existing row as it is — no merge, no event, no updated_at; absent or ''merge'' is the merge above, any other value is refused (SMD-2539). Since 187 (SMD-2011) a fresh text''s row takes the window its event states (valid_from; stated_until and valid_until at the stated end), a re-capture''s row keeps its own (update_thought states one there), and an event stating one is answered window: {written, from, until}, the ends as read. Migration 003 / 005 / 033 / 035 / 046 / 060 (SMD-2116) / 073 (SMD-1724) / 080 (SMD-2539) / 187 (SMD-2011). Since 188 (SMD-3895) an event declaring acquisition is one too: a re-capture that changes nothing and declares it records an update event.';

-- ---------------------------------------------------------------------------
-- 6. upsert_thought(text, jsonb, vector) — 187's, carried whole: so too.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION upsert_thought(
  p_content   text,
  p_payload   jsonb,
  p_embedding vector({{EMBEDDING_DIM}})
)
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_fingerprint    text;
  v_id             uuid;
  -- 022: whether a row was there to lock, and the model its vector — and so
  -- its windows — was labelled with before this write (NULL: unknown). 035:
  -- read for every capture, so `existed` in the return is always right.
  v_existed        boolean := false;
  v_old_label      text;
  -- 060: the rest of the row the after-image is computed from.
  v_old_meta       jsonb;
  v_old_has_vec    boolean;
  v_old_sup        uuid;
  v_old_derived    jsonb;
  -- 035: the row's pointer after the write — the fresh row's, or the one the
  -- existing row keeps — returned so a caller told `existed` can say what
  -- stands instead of guessing.
  v_supersedes_now uuid;
  -- 025: the provenance the envelope carries, if any — written on a fresh
  -- row only (035).
  v_derived        jsonb;
  v_supersedes     text  := p_payload->>'supersedes';
  v_event          jsonb;  -- 046
  v_decl           jsonb;  -- 073: v_event with the payload's trust folded in
  v_new_meta       jsonb;
  v_diff           jsonb;
  v_ev             uuid;
  v_label          text := p_payload->>'embedding_model';  -- 021
  -- 061: the lineage envelope — {"metadata": recipe, "chunks": recipe} —
  -- what the caller's producers declare about the tags (and, for the
  -- 4-argument form, the windows) this write carries. Absent: no row.
  v_lineage        jsonb := p_payload->'lineage';
  -- 080: p_payload.recapture = 'keep' — an existing row is left as it is,
  -- save a vector it lacks (SMD-2539).
  v_keep           boolean;
BEGIN
  /**
   * Migration 005's guard, carried forward verbatim.
   *
   * This is the trap in redefining a function from a later migration: CREATE OR
   * REPLACE takes the whole body, so every change made to it in between is
   * silently reverted. Anything that redefines upsert_thought again must carry
   * this, the actor, the event and the locks forward too.
   */
  IF p_payload IS NOT NULL AND jsonb_typeof(p_payload) <> 'object' THEN
    RAISE EXCEPTION
      'upsert_thought: p_payload must be a JSON object, got %. A client that binds a JS string to a jsonb parameter double-encodes it — pass an object, or cast explicitly.',
      jsonb_typeof(p_payload);
  END IF;

  -- 025: derived_from is validated HERE — the write is the choke point, or an
  -- untrusted-input hole (SMD-1253). 033: through 032's validate_derived_from,
  -- the one copy of the rule. 035: validated before the write is known to be
  -- a dedup, so a bad reference is refused whether or not the text is new.
  v_derived := validate_derived_from(p_payload->'derived_from');

  -- 025: supersedes existence is the self-FK's job; check only its SHAPE here,
  -- so a bad string fails with a message about supersedes rather than a raw
  -- uuid cast error, and the FK reports a missing target.
  IF v_supersedes IS NOT NULL
     AND v_supersedes !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    RAISE EXCEPTION
      'upsert_thought: supersedes must be a thought UUID string, got %.', v_supersedes;
  END IF;

  -- 060: 005's guard for the payload's metadata too (the 2-argument form
  -- says why); a JSON null stays.
  IF p_payload ? 'metadata' AND jsonb_typeof(p_payload->'metadata') NOT IN ('object', 'null') THEN
    RAISE EXCEPTION
      'upsert_thought: p_payload.metadata must be a JSON object, got %. A client that binds a JS string to a jsonb parameter double-encodes it — pass an object, or cast explicitly.',
      jsonb_typeof(p_payload->'metadata');
  END IF;

  -- 061: 005's guard for the lineage envelope; a JSON null is no envelope.
  IF v_lineage IS NOT NULL AND jsonb_typeof(v_lineage) NOT IN ('object', 'null') THEN
    RAISE EXCEPTION
      'upsert_thought: p_payload.lineage must be a JSON object, got %. A client that binds a JS string to a jsonb parameter double-encodes it — pass an object, or cast explicitly.',
      jsonb_typeof(v_lineage);
  END IF;
  -- …and each recipe it names is an object carrying a boolean deterministic,
  -- refused HERE by the key's name — not three frames down in the writer
  -- (run-it, first review pass: a scalar was ignored and an object without
  -- the key failed the capture naming ob1_record_derivation).
  IF v_lineage ? 'metadata' AND (jsonb_typeof(v_lineage->'metadata') <> 'object' OR COALESCE(jsonb_typeof(v_lineage->'metadata'->'deterministic'), '') <> 'boolean') THEN
    RAISE EXCEPTION 'upsert_thought: p_payload.lineage.metadata must be a JSON object carrying a boolean "deterministic", got %.', v_lineage->'metadata';
  END IF;
  IF v_lineage ? 'chunks' AND (jsonb_typeof(v_lineage->'chunks') <> 'object' OR COALESCE(jsonb_typeof(v_lineage->'chunks'->'deterministic'), '') <> 'boolean') THEN
    RAISE EXCEPTION 'upsert_thought: p_payload.lineage.chunks must be a JSON object carrying a boolean "deterministic", got %.', v_lineage->'chunks';
  END IF;

  -- 080: what a re-capture may write — 'merge', the default, or 'keep' —
  -- refused here by the key's name, before the write is known to be one.
  -- A JSON null is no word, as the lineage envelope's is.
  IF p_payload ? 'recapture' AND jsonb_typeof(p_payload->'recapture') <> 'null'
     AND (jsonb_typeof(p_payload->'recapture') <> 'string' OR p_payload->>'recapture' NOT IN ('keep', 'merge')) THEN
    RAISE EXCEPTION 'upsert_thought: p_payload.recapture must be "keep" or "merge", got %.', p_payload->'recapture';
  END IF;
  v_keep := COALESCE(p_payload->>'recapture' = 'keep', false);

  -- Transaction-local, so it cannot outlive this call on a pooled connection.
  IF p_payload ? 'actor' THEN
    PERFORM set_config('ob1.actor', p_payload->>'actor', true);
  END IF;

  -- 046: the write event's shape, refused here as a bad derived_from is. 060:
  -- the event rides the append; the setting a raw write later in this
  -- transaction would read is cleared here, as 046 cleared it before its write.
  v_event := validate_write_event(p_payload->'event');
  PERFORM set_config('ob1.event', '', true);
  -- ob1:write-stamps-trust — a CONTRACT SENTINEL, not prose (the 014
  -- convention); preflight's `atomic capture` and `edit signature` read it.
  -- 073: a payload's metadata.trust is a declaration — folded into the event
  -- once the row is read (v_decl, below: on a re-capture an echo of the
  -- row's own trust is none), so the stamp and the append weigh one word
  -- (ob1_declared_trust), and a new text is stamped with its trust
  -- (ob1_actor_stamp(jsonb, text)).

  v_fingerprint := content_fingerprint_of(p_content);

  -- 035: no supersession lock here. 033 took it first when the envelope named
  -- supersedes, to order the ON CONFLICT fill of a NULL pointer against
  -- update_thought's cycle walk; the fill is gone, and the pointer a fresh
  -- row writes is one no concurrent walk can reach.

  -- ob1:capture-takes-fingerprint-lock — a CONTRACT SENTINEL, not prose (the
  -- 014 convention); preflight's `atomic capture` reads it. 033: the lock 018
  -- takes for an edit that would take this key, spelled the same. Taken
  -- BEFORE the row read, so a concurrent writer of this text — an edit
  -- taking the key, a first capture racing this one, an edit moving another
  -- row onto it — has committed before the read runs and the read finds its
  -- row (READ COMMITTED: a fresh snapshot per statement).
  PERFORM pg_advisory_xact_lock(hashtextextended(v_fingerprint, 0));

  -- 022/035: the row this capture lands on, if any, locked — so the write
  -- below lands on THIS row, not on one a concurrent writer commits meanwhile
  -- — and its label before the write, which says whether its windows still
  -- hold. FOR NO KEY UPDATE: ordered against update_thought's row lock, not
  -- against the FOR KEY SHARE every foreign key onto this row holds. 060: the
  -- rest of the row too, for the after-image.
  SELECT id, embedding_model, metadata, embedding IS NOT NULL, supersedes, derived_from
    INTO v_id, v_old_label, v_old_meta, v_old_has_vec, v_old_sup, v_old_derived
    FROM thoughts WHERE content_fingerprint = v_fingerprint FOR NO KEY UPDATE;
  v_existed := FOUND;

  -- ob1:capture-sets-write-event — a CONTRACT SENTINEL, not prose (the 014
  -- convention); preflight's `atomic capture` check reads it. 046: the
  -- declared event reaches the audit row — since 060 by the append itself.
  -- ob1:capture-appends-then-projects — a CONTRACT SENTINEL, not prose (the
  -- 014 convention); preflight's `atomic capture` reads it. 060: the event
  -- is appended first and the row projected from it, the caller's vector
  -- and label (021) riding the projection.
  IF NOT v_existed THEN
    BEGIN
      v_id       := gen_random_uuid();
      -- 050: a new text — the writer from the envelope. 025: derived_from and
      -- supersedes written on a fresh row, validated above.
      v_decl     := ob1_declared_trust(v_event, p_payload->'metadata', NULL);
      v_new_meta := ob1_actor_stamp(COALESCE(p_payload->'metadata', '{}'::jsonb), v_decl->>'trust');
      v_diff     := ob1_thought_diff('capture', NULL, p_content, NULL, v_new_meta, false, p_embedding IS NOT NULL,
                                     NULL, v_supersedes::uuid, NULL, v_derived, NULL, v_fingerprint);
      -- ob1:capture-states-its-window — a CONTRACT SENTINEL, not prose (the 014
      -- convention); test-schema [169] reads it. 187 (SMD-2011): the window
      -- the event states is the row's.
      v_diff     := v_diff || COALESCE(ob1_capture_window(v_event), '{}'::jsonb);
      v_ev       := ob1_append_thought_event(v_id, 'capture', v_new_meta->>'source', v_diff, v_decl);
      IF v_ev IS NULL THEN
        RAISE EXCEPTION 'upsert_thought: the append recorded no capture event for %', v_id;
      END IF;
      PERFORM ob1_project_thought_event(v_ev, p_embedding, v_label);
      v_supersedes_now := v_supersedes::uuid;
    EXCEPTION WHEN unique_violation THEN
      -- A writer that takes no fingerprint lock — a raw import, a backfill,
      -- a community schema — committed this text between the row read and
      -- the projection. 046's INSERT ... ON CONFLICT merged into it; the
      -- projector's INSERT meets the unique index. The event rolls back with
      -- this block; the row that landed is read under the lock still held
      -- and merged as a re-capture below (run-it, first review pass).
      SELECT id, embedding_model, metadata, embedding IS NOT NULL, supersedes, derived_from
        INTO v_id, v_old_label, v_old_meta, v_old_has_vec, v_old_sup, v_old_derived
        FROM thoughts WHERE content_fingerprint = v_fingerprint FOR NO KEY UPDATE;
      IF NOT FOUND THEN
        RAISE;
      END IF;
      v_existed := true;
      v_ev := NULL;
      -- 080: and the capture diff the rolled-back block computed — a local
      -- survives the rollback, and under 'keep' nothing below recomputes it,
      -- so the lineage gate read its `metadata` key and recorded the capture
      -- key's tag recipe on the row that landed (SMD-2539 review pass 1).
      v_diff := NULL;
    END;
  END IF;
  IF v_existed AND v_keep THEN
    -- ob1:recapture-keep-leaves-the-row — a CONTRACT SENTINEL, not prose (the
    -- 014 convention); preflight's `atomic capture` reads it. 080: under
    -- 'keep' (the server's word for a key that cannot read) the existing row
    -- is left as it is — no merge, no event, no updated_at, no vector
    -- refresh, no window DELETE — save a vector onto a row that has none: an
    -- update event carrying the vector's presence alone, the row's metadata
    -- on both sides and nothing declared, projected with the caller's vector
    -- and label (SMD-2539). The provenance is 035's: not written.
    IF p_embedding IS NOT NULL AND NOT v_old_has_vec THEN
      v_diff := ob1_thought_diff('update', p_content, p_content, v_old_meta, v_old_meta,
                                 false, true,
                                 v_old_sup, v_old_sup, v_old_derived, v_old_derived, v_fingerprint, v_fingerprint);
      v_ev   := ob1_append_thought_event(v_id, 'update', v_old_meta->>'source', v_diff, NULL);
      IF v_ev IS NOT NULL THEN
        PERFORM ob1_project_thought_event(v_ev, p_embedding, v_label);
      END IF;
    END IF;
    v_supersedes_now := v_old_sup;
  ELSIF v_existed THEN
    -- ob1:re-capture-writes-no-provenance — a CONTRACT SENTINEL, not prose
    -- (the 014 convention); preflight's `atomic capture` reads it. 035: the
    -- envelope's derived_from and supersedes are NOT written on an existing
    -- row — the diff below carries the old values on both sides, so the
    -- event names no move and the projector leaves them. Setting, changing
    -- or clearing provenance on an existing thought is update_thought's,
    -- through its p_provenance envelope (032).
    -- 050: the same text — the mark as it was. 046's gate: an update event
    -- only when the merge changed something, the vector's presence flipped
    -- or the envelope declared stance, cites, a window or (188) an acquisition.
    v_decl     := ob1_declared_trust(v_event, p_payload->'metadata', v_old_meta);
    v_new_meta := ob1_actor_stamp_kept(v_old_meta || COALESCE(p_payload->'metadata', '{}'::jsonb), v_old_meta);
    v_diff     := ob1_thought_diff('update', p_content, p_content, v_old_meta, v_new_meta,
                                   v_old_has_vec, v_old_has_vec OR p_embedding IS NOT NULL,
                                   v_old_sup, v_old_sup, v_old_derived, v_old_derived, v_fingerprint, v_fingerprint);
    IF v_diff <> '{}'::jsonb OR COALESCE(v_decl ?| ARRAY['stance', 'cites', 'valid_from', 'valid_until', 'trust', 'actor_kind', 'acquisition'], false) THEN
      v_ev := ob1_append_thought_event(v_id, 'update', v_new_meta->>'source', v_diff, v_decl);
    END IF;
    IF v_ev IS NOT NULL THEN
      -- The vector rides the projection: kept when none arrives (021), the
      -- caller's when one does.
      PERFORM ob1_project_thought_event(v_ev, p_embedding, v_label);
    ELSIF p_embedding IS NOT NULL THEN
      -- No event to project, a vector to place: a projection refresh — no
      -- event, no updated_at (060's named delta).
      PERFORM ob1_refresh_thought_vector(v_id, p_embedding, v_label);
    END IF;
    v_supersedes_now := v_old_sup;
  END IF;

  -- ob1:vector-replaces-chunks — a CONTRACT SENTINEL, not prose (the 014
  -- convention); preflight's `atomic capture` check reads it. 022: the windows
  -- stay while the label vouches for them — the row's vector was labelled
  -- with a model and the vector arriving is labelled with the same one — and
  -- go in every other case: a label unknown on either side, or another model.
  -- No vector arriving keeps vector, label and windows alike; a fresh insert
  -- runs no DELETE (v_existed). The 4-argument form delegates here and then
  -- writes the caller's windows; update_thought does the same for an edit.
  -- 080: under 'keep' only a vector attached to a row that had none comes
  -- here; a row's own vector stays, and so do its windows.
  IF p_embedding IS NOT NULL AND v_existed
     AND (v_old_label = v_label) IS NOT TRUE
     AND NOT (v_keep AND v_old_has_vec) THEN
    DELETE FROM thought_chunks WHERE thought_id = v_id;
    -- 061: the windows' lineage goes with the windows — no artifact, no row.
    DELETE FROM derivations WHERE artifact_kind = 'chunks' AND artifact_id = v_id;
  END IF;

  -- ob1:derivation-recorded-with-its-artifact — a CONTRACT SENTINEL, not prose
  -- (the 014 convention); preflight's `atomic capture` reads it. 061: the
  -- tags' lineage row commits with the tags (SMD-1731) — on a fresh row, or
  -- on a re-capture whose event moved the metadata; a re-capture that wrote
  -- nothing, or refreshed the vector alone, records nothing and moves no
  -- produced_at. The vector's own row is thoughts_record_vector_lineage's.
  IF v_lineage ? 'metadata' AND jsonb_typeof(v_lineage->'metadata') = 'object'
     AND (NOT v_existed OR v_diff ? 'metadata') THEN
    PERFORM ob1_record_derivation('metadata', v_id, ARRAY[v_id], ARRAY[v_fingerprint], 'metadata',
                                  v_lineage->'metadata', ob1_actor_agent_id());
  END IF;

  -- 035: `existed` — the text was already captured; metadata merged, vector
  -- and windows by 021/022, provenance in the envelope not written — and
  -- `supersedes`, the row's pointer as it stands after this write. 080:
  -- under 'keep' the same keys, the row left as it was.
  RETURN jsonb_build_object('id', v_id, 'fingerprint', v_fingerprint, 'existed', v_existed, 'supersedes', v_supersedes_now)
         -- 187 (SMD-2011): whether the window the event stated is the row's. A
         -- re-capture's is not, as its provenance is not (035). And the ends as
         -- the database read them: a region's clock is an instant only here.
         || CASE WHEN COALESCE(v_event ?| ARRAY['valid_from', 'valid_until'], false)
                 THEN jsonb_build_object('window', jsonb_build_object('written', NOT v_existed, 'from', v_event->'valid_from', 'until', v_event->'valid_until')) ELSE '{}'::jsonb END;
END;
$$;

COMMENT ON FUNCTION upsert_thought(text, jsonb, vector) IS
  'Atomic capture: content + metadata + embedding in one call. Reads p_payload.actor (008), p_payload.embedding_model (021), p_payload.derived_from / p_payload.supersedes (025), p_payload.event (046: {stance, cites, valid_from, valid_until, trust, actor_kind, acquisition}, validated by validate_write_event and carried by the append) and p_payload.lineage (061: {metadata: recipe} — the tags'' derivation, recorded in `derivations` with the write; absent, no row) from the envelope. derived_from is validated by validate_derived_from — an array of existing thought UUIDs, or the write is refused (SMD-1253); supersedes'' existence is the self-FK''s, checked where the column is written — a first capture (035). Takes the fingerprint advisory lock before the row read (033), the one update_thought takes, so a capture and an edit of one text are serialised (READ COMMITTED); no supersession lock (035). Since 060 the event is appended first (ob1_append_thought_event) and the row projected from it (ob1_project_thought_event) with the caller''s vector: a fresh text is a capture event; a re-capture is an update event only when the metadata merge, the vector''s presence or a declared event gives it one, a vector onto a row that has one is a refresh with no event and no updated_at, and a re-capture that changes nothing writes nothing. On a re-capture the label follows the vector, the chunk rows stay only while the label vouches for them (022) — and their lineage row with them (061) — and the envelope''s provenance is NOT written (035) — setting, changing or clearing it is update_thought''s p_provenance (032). Returns {id, fingerprint, existed, supersedes}. Since 073 a payload''s metadata.trust is a declaration folded into the event (ob1_declared_trust) and a new text''s metadata carries the trust the append records (ob1_actor_stamp(jsonb, text)); a re-capture keeps the row''s. Since 080 p_payload.recapture = ''keep'' (the server''s, for a key that cannot read; absent or ''merge'' is the merge above, any other value is refused) leaves an existing row as it is — no metadata merge, no event, no updated_at, no vector refresh, no window DELETE, no lineage row — save a vector onto a row without one, attached as an update event carrying its presence alone; a fresh text is captured as before (SMD-2539). Since 187 (SMD-2011) a fresh text''s row takes the window its event states (valid_from; stated_until and valid_until at the stated end), a re-capture''s row keeps its own (update_thought states one there), and an event stating one is answered window: {written, from, until}, the ends as read. Migration 004 / 021 / 022 / 025 / 033 / 035 / 046 / 060 / 061 (SMD-1731) / 073 (SMD-1724) / 080 (SMD-2539) / 187 (SMD-2011). Since 188 (SMD-3895) the event takes acquisition, and one declaring it is a declared event: a re-capture that changes nothing and declares it records an update event.';

-- ---------------------------------------------------------------------------
-- 7. update_thought — 187's, carried whole: so too. Its 11-argument form
--    stands (a prerequisite), so CREATE OR REPLACE keeps its grants.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION update_thought(
  p_id                 uuid,
  p_content            text        DEFAULT NULL,
  p_metadata_patch     jsonb       DEFAULT NULL,
  p_embedding          vector({{EMBEDDING_DIM}}) DEFAULT NULL,
  p_chunks             jsonb       DEFAULT NULL,
  p_if_unchanged_since timestamptz DEFAULT NULL,
  p_actor              jsonb       DEFAULT NULL,
  -- 021: the model that produced p_embedding, as OB1_EMBEDDING_MODEL names it.
  p_embedding_model    text        DEFAULT NULL,
  -- 032: the provenance envelope — {"supersedes": uuid|null, "derived_from":
  -- [uuid…]|null}. An absent key leaves the column, a JSON null clears it, a
  -- value sets it.
  p_provenance         jsonb       DEFAULT NULL,
  -- 046: the write event — {"stance": stated|retrieved|inferred, "cites":
  -- [uuid…], "valid_from", "valid_until", "trust", "actor_kind"} — validated by
  -- validate_write_event and carried by the append; trust and actor_kind are
  -- claims the append checks against the key, never copies.
  p_event              jsonb       DEFAULT NULL,
  -- 061: the lineage envelope — {"chunks": recipe, "metadata": recipe} — what
  -- the caller's producers declare about the windows and the tags this edit
  -- carries (SMD-1731). Absent: the windows' row from the label alone, no
  -- row for the tags.
  p_lineage            jsonb       DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_existing     thoughts%ROWTYPE;
  v_fingerprint  text;
  v_unchanged    boolean;
  -- The row holding v_fingerprint in the unique index, if any, and whether its
  -- text still hashes to it (a raw update around this function can leave a
  -- stale key): the twin, or the stale holder, reported as such below.
  v_other        uuid;
  v_other_same   boolean;
  v_updated      timestamptz;
  -- 032: whether the envelope names each key, and the value to write when it
  -- does (NULL clears). Two flags rather than two nullable values, because
  -- "clear" and "leave alone" are both NULL.
  v_set_supersedes boolean := COALESCE(p_provenance ? 'supersedes', false);
  v_set_derived    boolean := COALESCE(p_provenance ? 'derived_from', false);
  v_supersedes     uuid;
  v_derived        jsonb;
  v_walk           uuid;
  v_steps          int := 0;
  v_event          jsonb;  -- 046
  -- 187 (SMD-2011): whether the event names each end of the window — a JSON
  -- null clears, as an envelope's key does (032) — and the window it leaves.
  v_set_from       boolean := COALESCE(jsonb_typeof(p_event) = 'object' AND p_event ? 'valid_from', false);
  v_set_until      boolean := COALESCE(jsonb_typeof(p_event) = 'object' AND p_event ? 'valid_until', false);
  v_new_from       timestamptz;
  v_new_stated     timestamptz;
  v_new_until      timestamptz;
  v_end            timestamptz;  -- where it would end but for the start
  v_dropped        timestamptz;  -- an end no write stated, that a start past it opened
  -- 060: the after-image, as 046's UPDATE would have left the row.
  v_new_content    text;
  v_new_fp         text;
  v_new_meta       jsonb;
  v_new_sup        uuid;
  v_new_derived    jsonb;
  v_new_has_vec    boolean;
  v_same_text      boolean;
  v_diff           jsonb;
  v_ev             uuid;
  -- 060: a window's vector, assigned through the column's type — the text of
  -- the JSON fed to the type's input function — rather than cast to `vector`
  -- by name, which a session with pgvector off its search_path cannot
  -- resolve inside a body (cold read, second review pass; 046's cast).
  elem             jsonb;
  v_chunk_i        integer := 0;
  v_chunk_vec      thought_chunks.embedding%TYPE;
BEGIN
  -- 032: the envelope's shape, before any lock is taken — 005's guard, for
  -- this parameter: a client that binds a JS string to a jsonb parameter
  -- double-encodes it. Then each key's value: supersedes a UUID string or
  -- null (shape here, existence under the row lock below), derived_from
  -- through the one rule.
  IF p_provenance IS NOT NULL AND jsonb_typeof(p_provenance) <> 'object' THEN
    RAISE EXCEPTION
      'update_thought: p_provenance must be a JSON object, got %. A client that binds a JS string to a jsonb parameter double-encodes it — pass an object, or cast explicitly.',
      jsonb_typeof(p_provenance);
  END IF;
  -- 060: the same guard for the patch — `{} || 'null'` and `{} || '[…]'`
  -- make an ARRAY of the row's metadata, after which every later event has
  -- no source and no mark (run-it, first review pass; 046 accepted it).
  IF p_metadata_patch IS NOT NULL AND jsonb_typeof(p_metadata_patch) <> 'object' THEN
    RAISE EXCEPTION
      'update_thought: p_metadata_patch must be a JSON object, got %. A client that binds a JS string to a jsonb parameter double-encodes it — pass an object, or cast explicitly.',
      jsonb_typeof(p_metadata_patch);
  END IF;
  -- 061: the same guard for the lineage envelope, and for each recipe it
  -- names — an object carrying a boolean deterministic, refused by the
  -- key's name (run-it, first review pass).
  -- A JSON null is no envelope, as p_payload.lineage's is (run-it, second
  -- review pass: the two forms disagreed).
  IF p_lineage IS NOT NULL AND jsonb_typeof(p_lineage) NOT IN ('object', 'null') THEN
    RAISE EXCEPTION
      'update_thought: p_lineage must be a JSON object, got %. A client that binds a JS string to a jsonb parameter double-encodes it — pass an object, or cast explicitly.',
      jsonb_typeof(p_lineage);
  END IF;
  IF p_lineage ? 'metadata' AND (jsonb_typeof(p_lineage->'metadata') <> 'object' OR COALESCE(jsonb_typeof(p_lineage->'metadata'->'deterministic'), '') <> 'boolean') THEN
    RAISE EXCEPTION 'update_thought: p_lineage.metadata must be a JSON object carrying a boolean "deterministic", got %.', p_lineage->'metadata';
  END IF;
  IF p_lineage ? 'chunks' AND (jsonb_typeof(p_lineage->'chunks') <> 'object' OR COALESCE(jsonb_typeof(p_lineage->'chunks'->'deterministic'), '') <> 'boolean') THEN
    RAISE EXCEPTION 'update_thought: p_lineage.chunks must be a JSON object carrying a boolean "deterministic", got %.', p_lineage->'chunks';
  END IF;
  IF v_set_supersedes AND jsonb_typeof(p_provenance->'supersedes') <> 'null' THEN
    IF jsonb_typeof(p_provenance->'supersedes') <> 'string'
       OR (p_provenance->>'supersedes') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
      RAISE EXCEPTION
        'update_thought: supersedes must be a thought UUID string or null, got %.', p_provenance->'supersedes';
    END IF;
    v_supersedes := (p_provenance->>'supersedes')::uuid;
  END IF;
  IF v_set_derived THEN
    v_derived := validate_derived_from(p_provenance->'derived_from');
  END IF;

  -- 008: transaction-local, so it cannot outlive this call on a pooled
  -- connection; set before the write so the append reads it.
  IF p_actor IS NOT NULL THEN
    PERFORM set_config('ob1.actor', p_actor::text, true);
  END IF;
  -- 046: the event's shape, refused here before any lock. 060: the event
  -- rides the append, which runs after every refusal this function can
  -- return (NOT_FOUND, STALE_READ, DUPLICATE_CONTENT, SUPERSEDES_NOT_FOUND,
  -- WOULD_CYCLE) — so a refused call leaves no event, in the log or on the
  -- transaction; the setting a raw write later would read is cleared here.
  -- The ACTOR set above stays, as 008 scoped it.
  v_event := validate_write_event(p_event);
  PERFORM set_config('ob1.event', '', true);

  -- ob1:supersession-review (032/036): a supersedes write is serialised with
  -- every other on 029's lock, taken BEFORE the row lock — see "Lock order"
  -- in 033's header — so the walk below reads committed pointers.
  -- Re-entrant: review_supersession_proposal holds it already when it calls
  -- here.
  -- ob1:pointer-write-takes-review-lock — a CONTRACT SENTINEL, not prose (the
  -- 014 convention). 099 (SMD-3045): whenever the envelope names supersedes,
  -- a clear included, so an unlink waits for an accept as a re-point does —
  -- the accept's lapse reads the tree above the accepted row and then clears
  -- what it found, and an unlink between the two moved a link out from under
  -- it. Whatever the row's pointer: it is read under the row lock, after
  -- this one.
  IF v_set_supersedes THEN
    PERFORM pg_advisory_xact_lock(hashtext('ob1:supersession-review'));
  END IF;

  -- 033: the fingerprint lock BEFORE the row, whenever content arrives — the
  -- order every capture takes, so no writer holds a row while waiting on a
  -- fingerprint lock another writer holds while waiting on a row. 003's
  -- rule, through 016's function: a fingerprint computed differently here
  -- would silently stop matching the ones capture writes.
  IF p_content IS NOT NULL THEN
    v_fingerprint := content_fingerprint_of(p_content);
    PERFORM pg_advisory_xact_lock(hashtextextended(v_fingerprint, 0));
  END IF;

  -- The row lock: what "unchanged" is decided against below is the row as it
  -- is NOW, and stays so until this transaction ends. FOR NO KEY UPDATE, not
  -- 018's FOR UPDATE (032): the supersedes write takes FOR KEY SHARE on the
  -- target row, which FOR UPDATE on that row — another edit of it, waiting
  -- on a fingerprint lock this one holds — would deadlock with. Two edits of
  -- one row still serialise, and delete_thought still waits.
  SELECT * INTO v_existing FROM thoughts WHERE id = p_id FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'NOT_FOUND');
  END IF;

  -- 009: a stale read is told apart from a missing row before the write, so
  -- the caller gets the reason rather than a bare "0 rows". Truncated on both
  -- sides to milliseconds — JavaScript's Date carries no more, and a caller
  -- passing back exactly what it read must pass this. 060: this is THE
  -- guard. 046's second copy in the UPDATE's own WHERE is gone with the
  -- UPDATE: under READ COMMITTED with the row locked FOR NO KEY UPDATE
  -- above, the row this read saw is the row the projector writes.
  IF p_if_unchanged_since IS NOT NULL
     AND date_trunc('milliseconds', COALESCE(v_existing.updated_at, v_existing.created_at))
         > date_trunc('milliseconds', p_if_unchanged_since) THEN
    RETURN jsonb_build_object(
      'ok', false,
      'error', 'STALE_READ',
      'current_updated_at', COALESCE(v_existing.updated_at, v_existing.created_at));
  END IF;

  -- 032: the target exists, and pointing at it closes no loop. The first read
  -- answers both: NOT FOUND is the ghost; its pointer starts the walk. 029's
  -- walk, moved here so a hand edit and an acceptance are refused alike;
  -- bounded, so a chain longer than the bound is refused rather than walked
  -- for ever. A thought cannot supersede itself.
  IF v_supersedes IS NOT NULL THEN
    IF v_supersedes = p_id THEN
      RETURN jsonb_build_object('ok', false, 'error', 'WOULD_CYCLE', 'supersedes', v_supersedes);
    END IF;
    SELECT supersedes INTO v_walk FROM thoughts WHERE id = v_supersedes;
    IF NOT FOUND THEN
      RETURN jsonb_build_object('ok', false, 'error', 'SUPERSEDES_NOT_FOUND', 'supersedes', v_supersedes);
    END IF;
    WHILE v_walk IS NOT NULL LOOP
      IF v_walk = p_id THEN
        RETURN jsonb_build_object('ok', false, 'error', 'WOULD_CYCLE', 'supersedes', v_supersedes);
      END IF;
      v_steps := v_steps + 1;
      IF v_steps > 1000 THEN
        RETURN jsonb_build_object('ok', false, 'error', 'WOULD_CYCLE', 'supersedes', v_supersedes, 'detail', 'chain longer than 1000');
      END IF;
      SELECT supersedes INTO v_walk FROM thoughts WHERE id = v_walk;
    END LOOP;
  END IF;

  -- ob1:edit-states-the-window — a CONTRACT SENTINEL, not prose (the 014
  -- convention); test-schema [169] reads it.
  -- 187 (SMD-2011): the window this edit leaves, by the one rule
  -- (ob1_window_close) over the pointers standing. It reads the thoughts
  -- naming this one and locks none of them (179's header says why): a pointer
  -- not yet committed queues this thought itself, and the pass applies it. An
  -- edit that names neither end leaves the window, a close the pass has not
  -- made yet included.
  v_new_from   := CASE WHEN v_set_from  THEN (v_event->>'valid_from')::timestamptz  ELSE v_existing.valid_from END;
  v_new_stated := CASE WHEN v_set_until THEN (v_event->>'valid_until')::timestamptz ELSE v_existing.stated_until END;
  v_new_until  := v_existing.valid_until;
  IF v_set_from OR v_set_until THEN
    -- An end stated alone before the start the row states: refused, since only
    -- a start moves an end (the maintainer's decision 2).
    IF v_set_until AND NOT v_set_from AND v_new_stated < v_new_from THEN
      RETURN jsonb_build_object('ok', false, 'error', 'WINDOW_ORDER', 'valid_from', v_new_from, 'valid_until', v_new_stated);
    END IF;
    v_new_until := ob1_window_close(p_id, v_new_from, v_existing.created_at, v_new_stated);
    -- Where the window would end but for its start, by the pointers standing
    -- and not by valid_until, which lags them: a start stated past it is what
    -- moved the end (review pass 1).
    v_end := ob1_window_close(p_id, NULL, NULL, v_new_stated);
    -- Nothing closes it by the rule and it stands closed: an end written to the
    -- column by hand, or a pointer cleared since the last pass. An edit that
    -- does not name the end leaves it (the pass reopens the second, which is
    -- queued), unless the start stated is past it: then it opens. Moving it
    -- would keep an end nobody wrote, the one written lost, whatever start is
    -- stated next (review passes 1 and 2).
    IF v_new_until IS NULL AND NOT v_set_until AND v_existing.valid_until >= COALESCE(v_new_from, v_existing.valid_until) THEN
      v_new_until := v_existing.valid_until;
    ELSIF v_new_until IS NULL AND NOT v_set_until THEN
      v_dropped   := v_existing.valid_until;  -- said in the answer (review pass 3)
    END IF;
  END IF;

  IF p_content IS NOT NULL THEN
    IF v_existing.content_fingerprint = v_fingerprint THEN
      -- The row already owns this key, and it is locked: the unique index
      -- says no other row can hold it, so there is nothing to look up. The
      -- common case — every fingerprinted row a re-embed pass visits, every
      -- same-text re-save through the tool.
      v_unchanged := true;
    ELSE
      v_unchanged := v_fingerprint = content_fingerprint_of(v_existing.content);

      -- ob1:unchanged-edit-not-duplicate — a CONTRACT SENTINEL, not prose (the
      -- 014 convention). The one definition of "another row holding this key":
      -- the refusal below and the duplicate_of report both read it. Under the
      -- fingerprint lock taken above, so it sees the other writer's committed
      -- row rather than racing it to the unique index — see "The rule", 2, in
      -- 018's header. The holder's text is hashed again, because a stale key
      -- — a raw update of content around this function — is not the same
      -- text, and must not be reported as a twin.
      SELECT id, content_fingerprint_of(content) = v_fingerprint
        INTO v_other, v_other_same
      FROM thoughts
      WHERE content_fingerprint = v_fingerprint AND id <> p_id
      LIMIT 1;

      IF v_other IS NOT NULL THEN
        -- Editing a thought INTO a key another row holds. The partial unique
        -- index would reject this anyway, but as a constraint violation that
        -- surfaces at the tool boundary as an opaque 23505. An edit whose text
        -- normalises to what the row already holds creates no duplicate that
        -- was not already there, so it is not refused; what was found is
        -- reported instead — the twin, or the row whose stale key blocks the
        -- fingerprint this row should have had.
        IF NOT v_unchanged THEN
          RETURN jsonb_build_object('ok', false, 'error', 'DUPLICATE_CONTENT');
        END IF;
      END IF;
    END IF;
  END IF;

  -- ob1:capture-appends-then-projects — a CONTRACT SENTINEL, not prose (the
  -- 014 convention); preflight's `edit signature` reads it. 060: the
  -- after-image, as 046's UPDATE would have left the row, computed here;
  -- the diff from it; the event appended; the row projected from the event.
  v_new_content := COALESCE(p_content, v_existing.content);
  -- v_other is set only when content arrived: another row holds this key, so
  -- this row must not claim it — NULL, whatever a raw update around this
  -- function may have left here (018).
  v_new_fp      := CASE WHEN p_content IS NULL   THEN v_existing.content_fingerprint
                        WHEN v_other IS NOT NULL THEN NULL
                        ELSE v_fingerprint END;
  -- 050: the actor follows the content — the same text (the same bytes, or
  -- 003's normalised fingerprint) keeps the mark, a new text takes the
  -- envelope's; the two arms 055 lifted out of ob1_stamp_actor.
  v_same_text   := p_content IS NULL OR p_content IS NOT DISTINCT FROM v_existing.content
                   OR content_fingerprint_of(v_existing.content) IS NOT DISTINCT FROM v_fingerprint;
  -- ob1:write-stamps-trust — a CONTRACT SENTINEL, not prose (the 014
  -- convention); preflight's `edit signature` reads it. 073: the patch's
  -- metadata.trust is a declaration — folded into the event, against the
  -- row's own when the text stays (an echo of a read is none) and as given
  -- on a new text, so the stamp and the append weigh one word
  -- (ob1_declared_trust), and a new text is stamped with its trust
  -- (ob1_actor_stamp(jsonb, text)).
  v_event       := ob1_declared_trust(v_event, p_metadata_patch, CASE WHEN v_same_text THEN v_existing.metadata END);
  v_new_meta    := CASE WHEN p_metadata_patch IS NOT NULL THEN v_existing.metadata || p_metadata_patch ELSE v_existing.metadata END;
  v_new_meta    := CASE WHEN v_same_text THEN ob1_actor_stamp_kept(v_new_meta, v_existing.metadata) ELSE ob1_actor_stamp(v_new_meta, v_event->>'trust') END;
  -- 032: each provenance column moves only when the envelope names its key
  -- — to the value given, NULL included.
  v_new_sup     := CASE WHEN v_set_supersedes THEN v_supersedes ELSE v_existing.supersedes END;
  v_new_derived := CASE WHEN v_set_derived THEN v_derived ELSE v_existing.derived_from END;
  -- Only when content arrived does the vector move (021): a metadata-only
  -- edit must not blank the vector and quietly remove the row from every
  -- semantic search.
  v_new_has_vec := CASE WHEN p_content IS NOT NULL THEN p_embedding IS NOT NULL ELSE v_existing.embedding IS NOT NULL END;
  v_diff := ob1_thought_diff('update',
    v_existing.content, v_new_content,
    v_existing.metadata, v_new_meta,
    v_existing.embedding IS NOT NULL, v_new_has_vec,
    v_existing.supersedes, v_new_sup,
    v_existing.derived_from, v_new_derived,
    v_existing.content_fingerprint, v_new_fp);
  -- 187: the window's moves, as 179's trigger derives them from the row.
  IF v_new_from IS DISTINCT FROM v_existing.valid_from THEN
    v_diff := v_diff || jsonb_build_object('valid_from', jsonb_build_object('before', v_existing.valid_from, 'after', v_new_from));
  END IF;
  IF v_new_until IS DISTINCT FROM v_existing.valid_until THEN
    v_diff := v_diff || jsonb_build_object('valid_until', jsonb_build_object('before', v_existing.valid_until, 'after', v_new_until));
  END IF;
  IF v_new_stated IS DISTINCT FROM v_existing.stated_until THEN
    v_diff := v_diff || jsonb_build_object('stated_until', jsonb_build_object('before', v_existing.stated_until, 'after', v_new_stated));
  END IF;

  -- 046's gate, as the trigger applied it: an edit that changes nothing and
  -- declares nothing is not an event.
  IF v_diff <> '{}'::jsonb OR COALESCE(v_event ?| ARRAY['stance', 'cites', 'valid_from', 'valid_until', 'trust', 'actor_kind', 'acquisition'], false) THEN
    v_ev := ob1_append_thought_event(p_id, 'update', v_new_meta->>'source', v_diff, v_event);
  END IF;
  IF v_ev IS NOT NULL THEN
    -- The label follows the vector (021): the caller's with a vector, NULL
    -- with content and no vector, untouched without content — the projector
    -- writes it so from the event and these two.
    PERFORM ob1_project_thought_event(v_ev, CASE WHEN p_content IS NOT NULL THEN p_embedding END, p_embedding_model);
    SELECT updated_at INTO v_updated FROM thoughts WHERE id = p_id;
  ELSIF p_content IS NOT NULL AND p_embedding IS NOT NULL THEN
    -- The same text with a new vector (the re-embed's shape): a projection
    -- refresh — no event, no updated_at (060's named delta).
    PERFORM ob1_refresh_thought_vector(p_id, p_embedding, p_embedding_model);
    v_updated := COALESCE(v_existing.updated_at, v_existing.created_at);
  ELSE
    -- Nothing changed: no event, no write, no updated_at (060's named delta;
    -- 046 bumped the stamp and recorded no audit row).
    v_updated := COALESCE(v_existing.updated_at, v_existing.created_at);
  END IF;

  -- Chunks describe the content, so they follow it: replaced wholesale, as
  -- migration 007's capture path does, carrying 013's context.
  IF p_content IS NOT NULL THEN
    DELETE FROM thought_chunks WHERE thought_id = p_id;
    -- 061: the set is replaced wholesale, so its lineage row goes with it.
    DELETE FROM derivations WHERE artifact_kind = 'chunks' AND artifact_id = p_id;
    IF p_chunks IS NOT NULL AND jsonb_array_length(p_chunks) > 0 THEN
      FOR elem IN SELECT x.e FROM jsonb_array_elements(p_chunks) AS x(e) LOOP
        v_chunk_vec := elem->>'embedding';
        INSERT INTO thought_chunks (thought_id, chunk_index, content, embedding, context)
        VALUES (p_id, v_chunk_i, elem->>'content', v_chunk_vec, elem->>'context');
        v_chunk_i := v_chunk_i + 1;
      END LOOP;
    END IF;
    -- ob1:derivation-recorded-with-its-artifact — a CONTRACT SENTINEL, not prose
    -- (the 014 convention); preflight's `edit signature` reads it. 061: the
    -- windows' lineage row commits with the windows (SMD-1731) — the caller's
    -- recipe from p_lineage.chunks, the label alone when none is declared;
    -- no windows, no row. The row's key as this edit leaves it (018's NULL
    -- under a twin hashed again, so the row always names a fingerprint).
    IF v_chunk_i > 0 THEN
      PERFORM ob1_record_derivation('chunks', p_id, ARRAY[p_id], ARRAY[COALESCE(v_new_fp, v_fingerprint)], 'edit',
        COALESCE(CASE WHEN jsonb_typeof(p_lineage->'chunks') = 'object' THEN p_lineage->'chunks' END,
                 jsonb_build_object('deterministic', true, 'declared', false)
                   || jsonb_strip_nulls(jsonb_build_object('model', p_embedding_model)))
          || jsonb_build_object('count', v_chunk_i),
        ob1_actor_agent_id());
    END IF;
  END IF;
  -- 061: the tags' lineage row, when the caller's extractor wrote the patch
  -- and the event moved the metadata — or the TEXT moved under the
  -- extractor's recipe: the tags were computed again from the new text and
  -- came out the same, so the caller sent no patch, and the row moves to
  -- the text they were computed from (a false stale otherwise; cold read,
  -- third review pass). A patch no extractor produced records nothing
  -- (SMD-1731).
  -- ob1:tags-row-settled-by-its-recipe — a CONTRACT SENTINEL, not prose (the
  -- 014 convention). 148 (SMD-2298): and when the extractor ran on standing
  -- text and came out the same, the row is recorded unless it already says
  -- so — the row this call would leave is not the row standing: none (tags
  -- from before 061, or a writer's own), one rebuild_derived marked stale,
  -- or one at another fingerprint or under another recipe. That is a
  -- re-tag's settling: the mark clears and the row names the text and the
  -- recipe the tags came from, with no event, since nothing of the thought
  -- moved. A re-send of the recipe the row already names, on its text,
  -- still records nothing (no churn), and a row whose metadata is SQL NULL,
  -- which takes no patch, settles nothing (review pass 1).
  IF p_lineage ? 'metadata' AND jsonb_typeof(p_lineage->'metadata') = 'object'
     AND (v_diff ? 'metadata' OR NOT v_same_text
          OR v_new_meta IS NOT NULL AND NOT EXISTS (SELECT 1 FROM derivations d
                          WHERE d.artifact_kind = 'metadata' AND d.artifact_id = p_id AND d.produced_by = 'metadata'
                            AND d.stale_since IS NULL
                            AND d.input_fingerprints = ARRAY[COALESCE(v_new_fp, v_fingerprint, content_fingerprint_of(v_new_content))]
                            AND d.recipe = p_lineage->'metadata')) THEN
    PERFORM ob1_record_derivation('metadata', p_id, ARRAY[p_id],
                                  ARRAY[COALESCE(v_new_fp, v_fingerprint, content_fingerprint_of(v_new_content))], 'metadata',
                                  p_lineage->'metadata', ob1_actor_agent_id());
  END IF;

  -- 088 (SMD-2744): what the write did to the stamp keys and to the
  -- patch, from inside the write — the stamp the row now carries (the
  -- after-image, which the projector wrote and the audit trigger checked),
  -- whether the patch moved anything the server does not set, and whether
  -- the text counts as the same (003's fingerprint). The server's reply
  -- diffs the patch against the stamp, with no read after the write.
  RETURN jsonb_build_object('ok', true, 'id', p_id, 'updated_at', v_updated,
                            'stamp', COALESCE((SELECT jsonb_object_agg(k.key, k.value)
                                                 FROM jsonb_each(CASE WHEN jsonb_typeof(v_new_meta) = 'object' THEN v_new_meta ELSE '{}'::jsonb END) k
                                                WHERE k.key IN ('actor_kind', 'actor_name', 'trust')), '{}'::jsonb),
                            'same_text', v_same_text)
         || CASE WHEN p_metadata_patch IS NULL THEN '{}'::jsonb
                 -- A row whose metadata is SQL NULL (a raw writer's) takes no
                 -- patch — NULL || patch is NULL, as since 009 — and says so,
                 -- rather than merged or held (review pass 5).
                 -- On a change of text the stamp is written over it all the same,
                 -- and a word of trust the patch declared is taken (review pass 6).
                 WHEN v_existing.metadata IS NULL THEN jsonb_build_object(
                   'metadata_merged', COALESCE(NOT v_same_text AND jsonb_typeof(p_metadata_patch->'trust') = 'string'
                                               AND (v_new_meta->>'trust') IS NOT DISTINCT FROM (p_metadata_patch->>'trust'), false),
                   'patch_dropped', EXISTS (SELECT 1 FROM jsonb_object_keys(p_metadata_patch) k WHERE k NOT IN ('actor_kind', 'actor_name', 'trust')))
                 ELSE jsonb_build_object('metadata_merged', COALESCE(
                        -- ob1:patch-merged-beside-the-stamp — a CONTRACT SENTINEL,
                        -- not prose (the 014 convention). Moved: a key the server
                        -- does not set changed, or a change of text took the
                        -- patch's trust as its declaration. The stamp moving on
                        -- its own (a new text's writer) is not the patch's.
                        (CASE WHEN jsonb_typeof(v_existing.metadata) = 'object' THEN v_existing.metadata - 'actor_kind' - 'actor_name' - 'trust' ELSE v_existing.metadata END)
                          IS DISTINCT FROM
                        (CASE WHEN jsonb_typeof(v_new_meta) = 'object' THEN v_new_meta - 'actor_kind' - 'actor_name' - 'trust' ELSE v_new_meta END)
                        -- A trust is taken only as a word: a null or a non-string
                        -- declares nothing (ob1_declared_trust), and matching the
                        -- no-trust stamp of a key with no kind is no taking (review
                        -- pass 5).
                        -- COALESCE: a patch naming no trust makes jsonb_typeof NULL,
                        -- and NULL = 'string' is NULL — the verdict null, which the
                        -- server read as merged (review pass 6).
                        OR (NOT v_same_text AND COALESCE(jsonb_typeof(p_metadata_patch->'trust') = 'string', false)
                            AND (v_new_meta->>'trust') IS NOT DISTINCT FROM (p_metadata_patch->>'trust')), false))
            END
         || CASE WHEN v_other IS NULL   THEN '{}'::jsonb
                 WHEN v_other_same       THEN jsonb_build_object('duplicate_of', v_other)
                 ELSE jsonb_build_object('fingerprint_held_by', v_other) END
         -- 187 (SMD-2011): the window as this edit left it, when it named an
         -- end: as ob1_windows_of reads it, the stated end beside it, and
         -- whether a start stated after the close moved the end with it, and an
         -- end no write stated that such a start opened.
         || CASE WHEN v_set_from OR v_set_until THEN jsonb_build_object('window',
                   (SELECT jsonb_build_object('from', w.valid_from, 'from_stated', v_new_from IS NOT NULL, 'until', w.valid_until,
                                              'stated_until', v_new_stated, 'closed_by', w.closed_by,
                                              'end_moved', COALESCE(v_set_from AND v_new_from > v_end, false),
                                              'end_dropped', v_dropped)
                      FROM ob1_windows_of(ARRAY[p_id]) w)) ELSE '{}'::jsonb END;
END;
$$;

COMMENT ON FUNCTION update_thought(uuid, text, jsonb, vector, jsonb, timestamptz, jsonb, text, jsonb, jsonb, jsonb) IS
  'Edit a thought by id. Recomputes content_fingerprint and replaces chunks — with their context — when content changes; an edit whose text normalises to what the row holds is never DUPLICATE_CONTENT, and reports duplicate_of when another row holds that text (a pair from before migration 003), or fingerprint_held_by when a row holds the key under other text, leaving this row''s fingerprint NULL. Every edit with content takes the fingerprint advisory lock (READ COMMITTED) — the one every capture through upsert_thought takes since 033 — and then locks the row FOR NO KEY UPDATE (032); both locks are held until the caller''s transaction ends, refusals included. Checks if_unchanged_since against the locked row before the write — since 060 the one check, the row it read being the row it writes. Since 060 the edit is an event first: the after-image is computed in the body (050''s stamp arms, 046''s diff rule), appended (ob1_append_thought_event) and projected (ob1_project_thought_event); a same-text edit carrying a vector is a refresh with no event and no updated_at (ob1_refresh_thought_vector); an edit that changes nothing writes nothing. p_embedding_model (021) is written beside the vector — the label follows the vector: untouched without content, NULL with content and no vector. p_provenance (032) is the envelope {"supersedes": uuid|null, "derived_from": [uuid…]|null}: an absent key leaves the column, a JSON null clears it, a value sets it — derived_from validated by validate_derived_from, supersedes an existing thought that closes no loop, the write serialised with review_supersession_proposal''s. p_event (046) is the write event {"stance", "cites", "valid_from", "valid_until", "trust", "actor_kind", "acquisition"}: validated by validate_write_event (a bad shape is refused) and carried by the append, which stamps stance, cites and the window on the row and checks trust and actor_kind against the key rather than copying them. p_lineage (061) is the lineage envelope {"chunks": recipe, "metadata": recipe}: with content, the windows written are recorded in `derivations` (artifact_kind chunks) under the caller''s recipe, or the label alone when none is declared — no windows, no row; the tags are recorded (artifact_kind metadata) when the envelope names their recipe and the event moved the metadata. Returns {ok:true, id, updated_at, stamp, same_text, metadata_merged} — updated_at the row''s stamp after the call, unmoved by a refresh or a no-op; since 088 (SMD-2744) stamp the row''s actor_kind, actor_name and trust after the call, same_text whether the text counts as the one it held (003''s fingerprint), and, when a patch was given, metadata_merged whether it moved anything the server does not set or had its trust (a word) taken by a change of text — never null; on a row whose metadata is SQL NULL, which merges no patch, patch_dropped when the patch named a key the server does not set — or {ok:false, error} for NOT_FOUND | STALE_READ | DUPLICATE_CONTENT | SUPERSEDES_NOT_FOUND | WOULD_CYCLE. Since 073 the patch''s metadata.trust is a declaration folded into the event (ob1_declared_trust), a new text takes the trust the append records (ob1_actor_stamp(jsonb, text)) and an unchanged one keeps the row''s. Since 099 (SMD-3045) every call whose envelope names supersedes — a JSON null, which clears it, included — takes the supersession advisory lock (ob1:supersession-review, held to the end of the transaction) before the fingerprint lock and the row, so an unlink waits for an accept as a re-point does. Since 148 (SMD-2298) the tags are recorded too when the envelope names their recipe and the row it would leave is not the row standing (none, marked stale, or at another fingerprint or recipe), so a re-tag that came out the same settles the row, with no event (not on a row whose metadata is SQL NULL, which takes no patch). Since 187 (SMD-2011) p_event''s valid_from and valid_until are the row''s window as well as the event''s: an absent key leaves, a JSON null clears, a value states (valid_from; stated_until, with valid_until set at once by ob1_window_close); an end stated before the start the row states is WINDOW_ORDER, nothing written; an edit naming either is answered window: {from, from_stated, until, stated_until, closed_by, end_moved, end_dropped}. Migration 009 / 013 / 018 / 021 / 032 / 033 / 046 / 060 / 061 (SMD-1731) / 073 (SMD-1724) / 088 (SMD-2744) / 099 (SMD-3045) / 148 (SMD-2298) / 187 (SMD-2011). Since 188 (SMD-3895) an event declaring acquisition is a declared event: an edit that changes nothing and declares it records an audit event with an empty diff.';

-- ---------------------------------------------------------------------------
-- 8. thoughts_write_audit — 187's, carried whole: an UPDATE with an empty
--    diff declaring acquisition goes on to the append, whose late gate
--    (section 4) records it.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION thoughts_write_audit()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_proj   text := COALESCE(current_setting('ob1.projecting', true), '');
  v_replay boolean := false;
  v_raw    text;
  event    jsonb;
  v_action text;
  v_id     uuid;
  v_source text;
  v_diff   jsonb;
  e        thought_audit%ROWTYPE;
BEGIN
  v_action := CASE TG_OP WHEN 'INSERT' THEN 'capture' WHEN 'UPDATE' THEN 'update' ELSE 'delete' END;
  v_id     := CASE WHEN TG_OP = 'DELETE' THEN OLD.id ELSE NEW.id END;
  v_source := CASE WHEN TG_OP = 'DELETE' THEN OLD.metadata->>'source' ELSE NEW.metadata->>'source' END;

  /**
   * ob1:capture-event-carries-content — the rule is ob1_thought_diff's (046's
   * diff with the three additions of 055: a capture's content and, when the
   * writer set one, its created_at; an update's key move). The row's
   * created_at is carried only when it differs from the transaction's now()
   * — a defaulted column equals it and says nothing a replay could not
   * supply from the event's own clock; a writer's own value (a backdating
   * ingester's) is what a replay could not know otherwise. Computed first,
   * on every path: the check below compares it to the event, the raw path
   * appends it.
   */
  v_diff := ob1_thought_diff(
    v_action,
    OLD.content, NEW.content,
    OLD.metadata, NEW.metadata,
    OLD.embedding IS NOT NULL, NEW.embedding IS NOT NULL,
    OLD.supersedes, NEW.supersedes,
    OLD.derived_from, NEW.derived_from,
    OLD.content_fingerprint, NEW.content_fingerprint,
    CASE WHEN TG_OP = 'INSERT' AND NEW.created_at IS DISTINCT FROM now() THEN NEW.created_at END);
  -- ob1:valid-window-in-the-diff — a CONTRACT SENTINEL, not prose (the 014
  -- convention); preflight's `window pass` row and test-schema [162] read it.
  -- 179 (SMD-2011): the valid window joins the diff as a pointer does — a
  -- capture's value when set, an update's {before, after} when it moved —
  -- so a raw write of it is an event, and the check below holds a
  -- projection to it. Here and not in ob1_thought_diff: the write
  -- functions never move it, and its fourteen-argument signature stays.
  IF TG_OP = 'INSERT' THEN
    IF NEW.valid_from IS NOT NULL THEN
      v_diff := v_diff || jsonb_build_object('valid_from', NEW.valid_from);
    END IF;
    IF NEW.valid_until IS NOT NULL THEN
      v_diff := v_diff || jsonb_build_object('valid_until', NEW.valid_until);
    END IF;
    -- ob1:stated-end-in-the-diff — a CONTRACT SENTINEL, not prose (the 014
    -- convention); test-schema [169] reads it.
    IF NEW.stated_until IS NOT NULL THEN
      v_diff := v_diff || jsonb_build_object('stated_until', NEW.stated_until);
    END IF;
  ELSIF TG_OP = 'UPDATE' THEN
    IF NEW.valid_from IS DISTINCT FROM OLD.valid_from THEN
      v_diff := v_diff || jsonb_build_object('valid_from', jsonb_build_object('before', OLD.valid_from, 'after', NEW.valid_from));
    END IF;
    IF NEW.valid_until IS DISTINCT FROM OLD.valid_until THEN
      v_diff := v_diff || jsonb_build_object('valid_until', jsonb_build_object('before', OLD.valid_until, 'after', NEW.valid_until));
    END IF;
    IF NEW.stated_until IS DISTINCT FROM OLD.stated_until THEN
      v_diff := v_diff || jsonb_build_object('stated_until', jsonb_build_object('before', OLD.stated_until, 'after', NEW.stated_until));
    END IF;
  END IF;

  IF v_proj = 'vector' THEN
    -- ob1:projection-checked-against-its-event — a CONTRACT SENTINEL, not
    -- prose (the 014 convention); preflight's `audit events` and test-schema
    -- read it. A refresh moves the vector and its label and nothing else:
    -- the label is not in the diff, and the vector's PRESENCE must not move
    -- either — a vector arriving on a row without one, or a NULL replacing
    -- one, is an event (046 records the presence), not a refresh, so the
    -- diff must be empty (cold read, first review pass: the prototype
    -- stripped embedding_present before comparing, and a refresh could blank
    -- a vector with no trace in the log).
    IF TG_OP <> 'UPDATE' OR v_diff <> '{}'::jsonb THEN
      RAISE EXCEPTION USING
        ERRCODE = 'OB002',
        MESSAGE = 'thoughts_write_audit: a vector refresh changed more than the vector, or moved its presence — that is an event, not a refresh',
        DETAIL  = v_diff::text;
    END IF;
    RETURN NULL;
  ELSIF v_proj <> '' THEN
    IF v_proj !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
      RAISE EXCEPTION USING ERRCODE = 'OB002',
        MESSAGE = 'thoughts_write_audit: ob1.projecting is neither ''vector'' nor an event id', DETAIL = v_proj;
    END IF;
    SELECT * INTO e FROM thought_audit WHERE id = v_proj::uuid;
    IF NOT FOUND THEN
      RAISE EXCEPTION USING ERRCODE = 'OB002',
        MESSAGE = 'thoughts_write_audit: ob1.projecting names an event that is not in the log', DETAIL = v_proj;
    END IF;
    -- A replay's exemptions — the presence rule, the latest-event rule, the
    -- cascaded pointer not re-appended — are the owner's: a hand-set
    -- ob1.projecting_replay by any other role reads as a live write (run-it,
    -- second review pass). Computed here and not in DECLARE: an uncorrelated
    -- (SELECT … FROM pg_class) is an InitPlan Postgres evaluates before the
    -- AND, on every raw write too (maintainer read, third review pass).
    IF COALESCE(current_setting('ob1.projecting_replay', true), '') = 'on' THEN
      v_replay := pg_has_role(current_user, (SELECT c.relowner FROM pg_class c WHERE c.oid = TG_RELID), 'USAGE');
    END IF;
    IF e.thought_id <> v_id THEN
      -- ANOTHER row moved under this event's projection: a consequence the
      -- schema itself draws, judged on the WHOLE diff (a cascade that also
      -- moved a vector is not a bump). A tombstone's ON DELETE SET NULL
      -- (025) writes every successor's pointer; 042's citation guard bumps a
      -- citing thought's updated_at on a detach.
      IF v_diff = '{}'::jsonb THEN
        RETURN NULL;  -- a bump (updated_at is not in the diff): nothing to record
      END IF;
      IF e.action = 'delete' AND TG_OP = 'UPDATE'
         AND v_diff = jsonb_build_object('supersedes', jsonb_build_object('before', e.thought_id, 'after', NULL)) THEN
        -- The FK's consequence. Live: audited as its own update, as 046 does
        -- (the successor's row says when its pointer went). Replay: the log
        -- already holds that event and will replay it — appending again
        -- would double the log.
        IF NOT v_replay THEN
          PERFORM ob1_append_thought_event(v_id, 'update', NEW.metadata->>'source', v_diff, NULL);
        END IF;
        RETURN NULL;
      END IF;
      RAISE EXCEPTION USING ERRCODE = 'OB002',
        MESSAGE = 'thoughts_write_audit: a row other than the event''s moved under its projection',
        DETAIL  = jsonb_build_object('event', jsonb_build_object('thought_id', e.thought_id, 'action', e.action),
                                     'row', jsonb_build_object('thought_id', v_id, 'action', v_action, 'diff', v_diff))::text;
    END IF;

    -- The event must be the thought's LATEST, live: a row that is an earlier
    -- event's image is a rollback the log does not record — whether the
    -- projector was handed the event or ob1.projecting was set by hand for a
    -- raw write (run-it, second review pass: pass 1 held it in the projector
    -- alone, and a raw UPDATE under a hand-set setting walked round it). A
    -- later event inside this write's own window is a trigger on the LOG
    -- writing the row during a function-borne write — refused too, by name:
    -- the row would end where the log does not say (a stated constraint of
    -- the contract; the row triggers the contract admits are on thoughts).
    -- One index probe on thought_audit(thought_id) a projected write. A
    -- replay walks the log in order and is exempt.
    IF NOT v_replay AND EXISTS (SELECT 1 FROM thought_audit a WHERE a.thought_id = v_id AND a.seq > e.seq) THEN
      RAISE EXCEPTION USING ERRCODE = 'OB002',
        MESSAGE = 'thoughts_write_audit: the event projected is not the thought''s latest — an earlier event re-projected, or a trigger on the log wrote the row during this write',
        DETAIL  = jsonb_build_object('thought_id', v_id, 'event', e.id, 'seq', e.seq)::text;
    END IF;
    -- The vector's PRESENCE: live, the projector writes what the event says
    -- (a flip named, or none), so a vector dropped or conjured under an event
    -- that names no flip is a divergence. On a replay the snapshot may miss,
    -- so presence is not held there.
    IF NOT v_replay
       AND (e.diff->'embedding_present') IS DISTINCT FROM (v_diff->'embedding_present') THEN
      RAISE EXCEPTION USING ERRCODE = 'OB002',
        MESSAGE = 'thoughts_write_audit: the projection moved the vector''s presence in a way its event does not name',
        DETAIL  = jsonb_build_object('event', e.diff->'embedding_present', 'row', v_diff->'embedding_present')::text;
    END IF;
    v_diff := v_diff - 'embedding_present';  -- the vector itself is a projection (SMD-1998), not the event's claim
    IF e.action <> v_action THEN
      RAISE EXCEPTION USING ERRCODE = 'OB002',
        MESSAGE = 'thoughts_write_audit: the projected row''s action is not the event''s',
        DETAIL  = jsonb_build_object('event', e.action, 'row', v_action)::text;
    END IF;
    -- The event's AFTER image against the row, and nothing moved that the
    -- event does not name. Afters rather than before/after pairs: on a replay
    -- a cascade may have applied part of a later event already (the successor
    -- whose pointer a tombstone nulled), so its before differs and its diff
    -- is a subset — the state the event asserts is what must hold.
    IF TG_OP = 'INSERT' THEN
      -- The key is not in a capture event (003's rule lives in the functions
      -- and the projector derives it from the content): derived here the same
      -- way, so a row that claims another key under a capture's projection is
      -- refused (cold read, first review pass).
      -- A NULL key is 018's state (another row holds the text's key) and
      -- claims nothing; any other key must be the content's.
      IF (e.diff->>'content') IS DISTINCT FROM NEW.content
         OR (NEW.content_fingerprint IS NOT NULL AND content_fingerprint_of(e.diff->>'content') IS DISTINCT FROM NEW.content_fingerprint)
         OR (e.diff->'metadata') IS DISTINCT FROM NEW.metadata
         OR (e.diff ? 'created_at' AND (e.diff->>'created_at')::timestamptz IS DISTINCT FROM NEW.created_at)
         OR NULLIF(e.diff->'derived_from', 'null'::jsonb) IS DISTINCT FROM NEW.derived_from
         OR (e.diff->>'supersedes')::uuid IS DISTINCT FROM NEW.supersedes
         -- 179: the window the capture set, or none.
         OR (e.diff->>'valid_from')::timestamptz IS DISTINCT FROM NEW.valid_from
         OR (e.diff->>'valid_until')::timestamptz IS DISTINCT FROM NEW.valid_until
         OR (e.diff->>'stated_until')::timestamptz IS DISTINCT FROM NEW.stated_until THEN
        RAISE EXCEPTION USING ERRCODE = 'OB002',
          MESSAGE = 'thoughts_write_audit: the projected row diverges from its capture event',
          DETAIL  = jsonb_build_object('event', e.diff - 'content', 'row', v_diff - 'content')::text;
      END IF;
    ELSIF TG_OP = 'DELETE' THEN
      -- The row projected away must be the one the tombstone describes (008
      -- keeps it in full): live, delete_thought read it one statement
      -- earlier; on a replay this is the difference between "the log said
      -- what was there" and "it was checked" (cold read, first review pass:
      -- the prototype checked captures and updates alone).
      -- Each key compared when the tombstone carries it — 008's shape has
      -- the content and the metadata alone, 025's the provenance too, and an
      -- absent key asserts nothing (run-it, second review pass). jsonb null
      -- and SQL NULL read as one on both sides: a raw row's NULL metadata is
      -- a JSON null in its tombstone (jsonb_build_object), and the row itself
      -- may hold either.
      IF (e.diff ? 'previous_content' AND (e.diff->>'previous_content') IS DISTINCT FROM OLD.content)
         OR (e.diff ? 'previous_metadata' AND NULLIF(e.diff->'previous_metadata', 'null'::jsonb) IS DISTINCT FROM NULLIF(OLD.metadata, 'null'::jsonb))
         OR (e.diff ? 'previous_derived_from' AND NULLIF(e.diff->'previous_derived_from', 'null'::jsonb) IS DISTINCT FROM NULLIF(OLD.derived_from, 'null'::jsonb))
         OR (e.diff ? 'previous_supersedes' AND (e.diff->>'previous_supersedes')::uuid IS DISTINCT FROM OLD.supersedes) THEN
        RAISE EXCEPTION USING ERRCODE = 'OB002',
          MESSAGE = 'thoughts_write_audit: the row projected away diverges from its tombstone',
          DETAIL  = jsonb_build_object('event', e.diff - 'previous_content', 'row', v_diff - 'previous_content')::text;
      END IF;
    ELSIF TG_OP = 'UPDATE' THEN
      IF NOT (SELECT COALESCE(bool_and(k IN (SELECT jsonb_object_keys(e.diff))), true) FROM jsonb_object_keys(v_diff) k) THEN
        RAISE EXCEPTION USING ERRCODE = 'OB002',
          MESSAGE = 'thoughts_write_audit: the projection moved a column its event does not name',
          DETAIL  = jsonb_build_object('event', e.diff - 'embedding_present', 'row', v_diff)::text;
      END IF;
      IF (e.diff ? 'content' AND (e.diff->'content'->>'after') IS DISTINCT FROM NEW.content)
         OR (e.diff ? 'metadata' AND NULLIF(e.diff->'metadata'->'after', 'null'::jsonb) IS DISTINCT FROM NEW.metadata)
         OR (e.diff ? 'supersedes' AND (e.diff->'supersedes'->>'after')::uuid IS DISTINCT FROM NEW.supersedes)
         OR (e.diff ? 'derived_from' AND NULLIF(e.diff->'derived_from'->'after', 'null'::jsonb) IS DISTINCT FROM NEW.derived_from)
         OR (e.diff ? 'content_fingerprint' AND (e.diff->'content_fingerprint'->>'after') IS DISTINCT FROM NEW.content_fingerprint)
         -- 179: the window's afters.
         OR (e.diff ? 'valid_from' AND (e.diff->'valid_from'->>'after')::timestamptz IS DISTINCT FROM NEW.valid_from)
         OR (e.diff ? 'valid_until' AND (e.diff->'valid_until'->>'after')::timestamptz IS DISTINCT FROM NEW.valid_until)
         OR (e.diff ? 'stated_until' AND (e.diff->'stated_until'->>'after')::timestamptz IS DISTINCT FROM NEW.stated_until) THEN
        RAISE EXCEPTION USING ERRCODE = 'OB002',
          MESSAGE = 'thoughts_write_audit: the projected row diverges from its update event',
          DETAIL  = jsonb_build_object('event', e.diff - 'embedding_present', 'row', v_diff)::text;
      END IF;
    END IF;
    RETURN NULL;
  END IF;

  /**
   * A raw write — 046's path as 055 left it. The event is read ONCE and the
   * setting cleared, so a raw write later in the same transaction cannot
   * inherit a stance, cites or window declared for another row. A tombstone
   * declares nothing: on DELETE the event is not read at all
   * (thoughts_delete_clears_event, 046's BEFORE DELETE statement trigger,
   * clears it before any row work). A value that does not begin as an
   * object is a hand-set thing that is no event; one that begins as an
   * object but is malformed fails the write loudly (046).
   */
  v_raw := current_setting('ob1.event', true);
  IF v_raw IS NOT NULL AND v_raw <> '' THEN
    PERFORM set_config('ob1.event', '', true);
    IF TG_OP <> 'DELETE' AND v_raw ~ '^\s*\{' THEN
      event := v_raw::jsonb;
    END IF;
  END IF;

  /**
   * An update that changed nothing is not an event (008). 046: an unchanged
   * write that DECLARED an event is an event — a restatement with a stance,
   * cites or a window is recorded with an empty diff; one carrying only a
   * trust or an actor_kind goes on to the key's word in the append, where
   * the late gate decides. (`?|` on a NULL event is NULL; NOT NULL is NULL;
   * the IF takes the row — so the NULL case is spelled: no event, no row.)
   */
  IF TG_OP = 'UPDATE' AND v_diff = '{}'::jsonb
     AND NOT COALESCE(event ?| ARRAY['stance', 'cites', 'valid_from', 'valid_until', 'trust', 'actor_kind', 'acquisition'], false) THEN
    RETURN NULL;
  END IF;

  -- ob1:audit-event-from-the-key holds here through ob1_append_thought_event,
  -- which carries the sentinel and the rule: who from the key and the
  -- registry, the ceiling, the door, the claim filed, 046's late gate.
  PERFORM ob1_append_thought_event(v_id, v_action, v_source, v_diff, event);
  RETURN NULL;  -- AFTER trigger; the return value is ignored.
END;
$$;

COMMENT ON FUNCTION thoughts_write_audit() IS
  'AFTER INSERT OR UPDATE OR DELETE on thoughts (thoughts_audit, 008). Since 060 two arms: under ob1.projecting = <event id> it is the CHECK — recomputes the diff from the row through ob1_thought_diff and raises SQLSTATE OB002 unless the row is the event''s AFTER image and moved only columns the event names (the vector''s presence held on a live write, not a replay; a row other than the event''s accepted as a bump or as a tombstone''s nulled successor pointer, which it appends live and skips on a replay); under ob1.projecting = ''vector'' it holds that only the vector moved. Without a setting — a raw write — it appends as 046/055 did: derives the event from OLD and NEW, holds 008''s no-op guard, reads and clears the ob1.event handoff once, and appends through ob1_append_thought_event. Since 179 the diff it derives carries the valid window (a capture''s valid_from / valid_until when set, an update''s {before, after} when moved), and the check holds a projection to it (SMD-2011); since 187 stated_until too. Migration 008 / 025 / 046 / 055 / 060 (SMD-2116) / 179, 187 (SMD-2011). Since 188 (SMD-3895) an event declaring acquisition is a declared event: an UPDATE with an empty diff that declares it goes on to the append.';
