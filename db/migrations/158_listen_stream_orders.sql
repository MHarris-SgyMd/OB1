-- =============================================================================
-- Migration 158: an operator's order that ends one caller's listen streams —
--                listen_stream_orders and order_listen_streams_end (SMD-4493 PR 3a)
-- =============================================================================
--
-- WHY
--   A listen stream holds its place until its client closes it, its connection
--   ends, or the server stops; since SMD-4493's second PR it is also ended when
--   its caller is revoked. A stream whose client is gone but whose caller still
--   stands (a frozen client held two places for 680 s, measured) is ended by
--   none of those, and the operator's one lever was restarting `mcp`, which ends
--   every stream of every caller. docs/mcp-listen-streams.md, decision 4, adds a
--   lever short of that: an order, by an operator's key and with a reason, that
--   ends ONE caller's streams. This is the REST core's half of it: the order as
--   a row, and the function that makes one. The MCP server reads each name's
--   latest order on the pass it already makes (`POST /v1/callers/standing`), and
--   ends that name's streams, in the PR after this one.
--
-- WHAT
--   listen_stream_orders: one row per order — the caller's name as the operator
--   gave it, the reason, who ordered it (key name and agent id) and when, by the
--   database's clock. History from the moment it is written: an UPDATE, a DELETE
--   and a TRUNCATE are refused by trigger, for the owner too, and an INSERT must
--   name a key the registry classifies operator by its agent id (140's guard, for
--   this table) and a finite time no more than a minute ahead of the clock: a
--   row dated ahead would be its name's latest order, and refuse every order on
--   the name, until then; one dated at no time at all, `-infinity`, has no age,
--   and failed the read of every name asked beside its own (review pass 2).
--     order_listen_streams_end(p_name, p_reason, p_actor): an operator key, named
--   by its agent id (046's registry kind; a name alone lends none, SMD-2608's
--   rule, as 115's forced release and 145 read it), writes one order. The reply
--   is {ok: true, order: {id, name, reason, ordered_by, ordered_at},
--   least_seconds, again_at}. A key that is no operator, or reaches the brain
--   with no agent id, is refused {ok: false, error: NOT_OPERATOR, …}, before
--   the name, the reason or the name's orders are looked at; an
--   empty name is NO_NAME, one past 512 characters BAD_NAME, a reason blank
--   once cleaned NO_REASON; and an order on a name whose latest order is younger than
--   ob1_listen_order_least_seconds() is TOO_SOON, with that order and when the
--   next may be made. Nothing is written by a refusal.
--
-- DECIDED IN THIS BUILD
--   - The name is taken as given, whole: not trimmed, not folded, not looked up.
--     The REST core does not know who holds streams (the MCP server does), so an
--     order for a name that holds none is taken, and ends nothing. A token
--     caller's name is up to 200 characters and a key's is bounded by the key
--     list's syntax alone. The bound here is 512 characters: at four bytes a
--     character that is 2,048 bytes, which the index on the name can always
--     hold (a btree row is 2,704 at most; at 1,024 characters a name of varied
--     three-byte characters raised 54000 past 889, review pass 1). A caller
--     with a longer name cannot be ordered ended: its key is revoked, or `mcp`
--     restarted.
--   - The least time between two orders on one name is 20 minutes. Each order
--     has every live client of that caller open its stream again, and Claude
--     Code's documentation has a client that reopens five times in an hour wait
--     about six hours. Five orders then span 80 minutes at the least, so no
--     hour holds more than four, with the MCP server's minute between an order
--     and its end to spare (at 15 minutes, orders at 0, 15, 30, 45 and 60 were
--     five in an hour end to end: review pass 1). It is a function, so a later
--     migration can move it. The function alone holds it: a role that writes
--     the table directly is held to the operator's agent id and to the clock,
--     below, and to no least time.
--   - Every order is kept. They are an operator's acts, each with its reason,
--     and a name's are 20 minutes apart at the least; nothing prunes them, and
--     nothing bounds their count: a name is not looked up, so an operator's key
--     can make an order on each name it invents (review pass 3; a cap is the
--     maintainer's to ask for, and none is built).
--   - Two orders made at once on one name are serialized by an advisory lock on
--     the name, taken before the latest is read; READ COMMITTED, as the claim
--     family is, so the read after the lock sees the order that held it.
--
-- WHO READS
--   The REST core, as its own role: order_listen_streams_end from the operation
--   `end_listen_streams`, and the table itself from `POST /v1/callers/standing`,
--   which gives each name asked of its latest order. A role granted the server
--   group gets SELECT and INSERT on the table (db/config.mjs), and this file
--   carries both to every role that already holds the group's mark, SELECT on
--   ob1_agent_keys, with INSERT where that role inserts there.
--
-- SAFETY
--   SECURITY INVOKER, EXECUTE PUBLIC (115's claim functions). Nothing runs at
--   apply time but the DDL and the grant's carry; no row moves; no existing
--   table or function is changed. MINOR under the version rules: a new table, a
--   new function, a new operation. test-schema [143], test-upgrade [20cu],
--   test-rest-sql [30], test-rest [5b2] and test-server [36f-2].
--
-- Prerequisites
--   115 (ob1_work_claim_actor, ob1_work_claim_text and ob1_work_claim_isolation,
--   which the body calls), 046 (ob1_registry_kind, the operator gate) and 010
--   (ob1_agent_keys, whose grants the carry reads). Applied by `bun db/migrate.ts`.
-- =============================================================================

-- Refused up front, by name, on a schema the ledger records but does not hold
-- (052's shape). Every probe names an object that stands on a brain at this file.
DO $qc$
DECLARE
  v_need text[];
BEGIN
  FOREACH v_need SLICE 1 IN ARRAY ARRAY[
    ARRAY['ob1_registry_kind(uuid, text)', '046 (ob1_registry_kind)'],
    ARRAY['ob1_work_claim_actor(jsonb, text)', '115 (ob1_work_claim_actor)'],
    ARRAY['ob1_work_claim_text(text, integer, text)', '115 (ob1_work_claim_text)'],
    ARRAY['ob1_work_claim_isolation(text)', '115 (ob1_work_claim_isolation)']
  ] LOOP
    IF to_regprocedure(v_need[1]) IS NULL THEN
      RAISE EXCEPTION USING
        MESSAGE = format('migration 158 needs %s; this schema lacks it', v_need[2]),
        -- ASCII only: Bun's client hands a HINT holding a non-ASCII character back mis-decoded (030's fourth review pass).
        HINT = 'The ledger records the migrations but the schema is older (adopted with --baseline?). Re-apply every migration in one transaction: cd db && bun migrate.ts --url <url> --reapply',
        ERRCODE = 'invalid_schema_definition';
    END IF;
  END LOOP;
  IF to_regclass('ob1_agent_keys') IS NULL THEN
    RAISE EXCEPTION USING
      MESSAGE = 'migration 158 needs 010 (ob1_agent_keys); this schema lacks it',
      HINT = 'The ledger records the migrations but the schema is older (adopted with --baseline?). Re-apply every migration in one transaction: cd db && bun migrate.ts --url <url> --reapply',
      ERRCODE = 'invalid_schema_definition';
  END IF;
END
$qc$;

-- ---------------------------------------------------------------------------
-- 1. ob1_listen_order_least_seconds — the least time between two orders on one name
-- ---------------------------------------------------------------------------
-- STABLE: a later migration may move the value, so it is no IMMUTABLE fact. The label is the truer one and no more:
-- nothing was seen to differ under either, a replaced function's plans being made again (review pass 4).
CREATE OR REPLACE FUNCTION ob1_listen_order_least_seconds()
RETURNS integer
LANGUAGE sql
STABLE
AS $$ SELECT 1200 $$;
COMMENT ON FUNCTION ob1_listen_order_least_seconds() IS
  'The least time, in seconds, between two orders that end one caller''s listen streams: 1200, so five orders on one name span 80 minutes at the least and no hour holds more than four, under the five reopens in an hour after which a client''s documentation has it wait about six hours. order_listen_streams_end refuses a sooner one (TOO_SOON); a role writing the table directly is not held to it. Migration 158 / SMD-4493.';

-- ---------------------------------------------------------------------------
-- 2. listen_stream_orders — the orders, each a row, history once written
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS listen_stream_orders (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name                text NOT NULL CHECK (name <> '' AND length(name) <= 512),
  reason              text NOT NULL CHECK (btrim(reason) <> '' AND length(reason) <= 500),
  ordered_by          text NOT NULL CHECK (btrim(ordered_by) <> '' AND length(ordered_by) <= 200),
  ordered_by_agent_id uuid NOT NULL,
  ordered_at          timestamptz NOT NULL
);
COMMENT ON TABLE listen_stream_orders IS
  'An operator''s orders that end one caller''s listen streams (docs/mcp-listen-streams.md, decision 4): one row per order, the caller''s whole name as the operator gave it (not looked up: an order for a name that holds no stream is taken, and ends nothing), the reason, the operator key that ordered it by name and agent id, and when, by this database''s clock. The REST core''s POST /v1/callers/standing gives each name''s latest order to the MCP server that asks, which is to end that name''s streams opened before it, once for each order by its id (SMD-4493''s next change: at this migration nothing ends a stream on an order). History once written: a row is never updated or deleted and the table never truncated, each refused by trigger, for the owner too. Written by order_listen_streams_end. Migration 158 / SMD-4493.';

CREATE INDEX IF NOT EXISTS listen_stream_orders_by_name ON listen_stream_orders (name, ordered_at DESC, id);

-- A row is checked when written, and is history after (140's guard, for an
-- order): it names an operator key by its agent id, as order_listen_streams_end
-- admits one, so a role writing the table directly cannot name any other.
CREATE OR REPLACE FUNCTION ob1_listen_stream_orders_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF ob1_registry_kind(NEW.ordered_by_agent_id, NULL) IS DISTINCT FROM 'operator' THEN
      RAISE EXCEPTION USING MESSAGE = format('listen_stream_orders: ordered_by_agent_id %s is no key the registry classifies operator', NEW.ordered_by_agent_id),
        ERRCODE = 'insufficient_privilege';
    END IF;
    -- Not ahead of the clock, a minute's grace for a writer whose clock is not this one's: a row dated ahead is its
    -- name's latest order until then, and order_listen_streams_end refuses every order on the name inside its least
    -- time of it; the row cannot be taken out again (review pass 1: 'infinity' was taken, and every later order raised).
    -- Nor at no time at all: `-infinity` has no age, and the read that gives the MCP server each name's latest order
    -- failed on it, for every name asked beside that one (review pass 2).
    IF NOT isfinite(NEW.ordered_at) OR NEW.ordered_at > clock_timestamp() + interval '1 minute' THEN
      RAISE EXCEPTION USING MESSAGE = format('listen_stream_orders: ordered_at %s is no time an order is made at: one is dated when it is made, a minute ahead of the clock at the most', NEW.ordered_at),
        ERRCODE = 'invalid_parameter_value';
    END IF;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING
    MESSAGE = format('listen_stream_orders is history: %s refused (an order stands as it was made; make another with order_listen_streams_end)', TG_OP),
    ERRCODE = 'restrict_violation';
END;
$$;
COMMENT ON FUNCTION ob1_listen_stream_orders_guard() IS
  'Refuses a listen_stream_orders row whose ordered_by_agent_id the registry does not classify operator (42501) or whose ordered_at is not finite or is more than a minute ahead of the clock (22023), and every change to a row written, its removal, and the table being truncated (23001): an order is history once written. Migration 158 / SMD-4493.';

CREATE OR REPLACE TRIGGER listen_stream_orders_history
  BEFORE INSERT OR UPDATE OR DELETE ON listen_stream_orders
  FOR EACH ROW EXECUTE FUNCTION ob1_listen_stream_orders_guard();
CREATE OR REPLACE TRIGGER listen_stream_orders_no_truncate
  BEFORE TRUNCATE ON listen_stream_orders
  FOR EACH STATEMENT EXECUTE FUNCTION ob1_listen_stream_orders_guard();

-- The server group's grant, carried to the roles that hold it already (140's
-- carry): the REST core reads this table at every pass of every MCP server, so
-- a role granted the group before 158 would have no order read until
-- `migrate.ts --grant` ran again. A role holding SELECT on ob1_agent_keys, the
-- group's mark, gets SELECT here, and one holding INSERT there gets INSERT, as
-- db/config.mjs's group lists them; the owner holds every privilege already. A
-- re-apply grants by that ACL again: nothing changes for a role that holds its
-- grant here, and one whose grant here was revoked by hand has it back.
DO $grant$
DECLARE
  v_item record;
BEGIN
  FOR v_item IN
    SELECT DISTINCT a.grantee, a.privilege_type
      FROM pg_class c, aclexplode(c.relacl) AS a
     WHERE c.oid = 'ob1_agent_keys'::regclass AND a.grantee <> c.relowner AND a.privilege_type IN ('SELECT', 'INSERT')
  LOOP
    EXECUTE format('GRANT %s ON listen_stream_orders TO %s',
                   v_item.privilege_type,
                   CASE WHEN v_item.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(v_item.grantee)) END);
  END LOOP;
END
$grant$;

-- ---------------------------------------------------------------------------
-- 3. order_listen_streams_end — an operator's order on one caller's name
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION order_listen_streams_end(
  p_name   text,
  p_reason text  DEFAULT NULL,
  p_actor  jsonb DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_who    record;
  v_kind   text;
  v_reason text;
  v_least  integer := ob1_listen_order_least_seconds();
  v_now    timestamptz;
  v_last   listen_stream_orders;
  v_new    listen_stream_orders;
BEGIN
  PERFORM ob1_work_claim_isolation('order_listen_streams_end');
  SELECT * INTO v_who FROM ob1_work_claim_actor(p_actor, 'order_listen_streams_end');
  -- The operator's kind by its agent id alone: a name is anyone's to write in an
  -- envelope, so it lends no kind (SMD-2608's rule, as 115's forced release and
  -- 145's release_holder_claims read it).
  v_kind := CASE WHEN v_who.agent_id IS NULL THEN NULL ELSE ob1_registry_kind(v_who.agent_id, NULL) END;
  IF v_who.agent_id IS NULL OR v_kind IS DISTINCT FROM 'operator' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'NOT_OPERATOR', 'key', v_who.name, 'kind', v_kind,
      'message', format('only an operator key, named by its agent id, may order a caller''s listen streams ended; %s is %s', v_who.name,
                        CASE WHEN v_who.agent_id IS NULL THEN 'named by its name alone' ELSE COALESCE(v_kind, 'unclassified') END));
  END IF;
  -- The reason is cleaned here and not where it is declared: a key that is no operator's is told so, whatever it
  -- sent, and a reason too long raises for an operator alone (review pass 2).
  v_reason := ob1_work_claim_text(p_reason, 500, 'a reason');
  -- The name as given, whole: the MCP server matches it against the names its
  -- streams are held under, character for character.
  IF p_name IS NULL OR p_name = '' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'NO_NAME',
      'message', 'name the caller whose listen streams to end: its whole name, as keyed /health shows it under listen');
  END IF;
  IF length(p_name) > 512 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'BAD_NAME',
      'message', format('a caller''s name is at most 512 characters; this one has %s', length(p_name)));
  END IF;
  IF v_reason IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'NO_REASON',
      'message', 'ordering a caller''s listen streams ended needs a reason');
  END IF;

  -- One order at a time on a name: the lock first, then the latest is read, so
  -- the second of two made at once sees the first and is told it is too soon.
  PERFORM pg_advisory_xact_lock(hashtextextended('ob1:listen-order:' || p_name, 0));
  v_now := clock_timestamp();
  SELECT * INTO v_last FROM listen_stream_orders WHERE name = p_name ORDER BY ordered_at DESC, id LIMIT 1;
  IF v_last.id IS NOT NULL AND v_last.ordered_at > v_now - make_interval(secs => v_least) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'TOO_SOON', 'name', p_name, 'least_seconds', v_least,
      'last', jsonb_build_object('id', v_last.id, 'ordered_by', v_last.ordered_by, 'ordered_at', v_last.ordered_at),
      'again_at', v_last.ordered_at + make_interval(secs => v_least),
      'message', format('an order on this name was made %s seconds ago, and the least time between two is %s: each order has every live client of the caller open its stream again',
                        GREATEST(0, floor(extract(epoch FROM v_now - v_last.ordered_at)))::bigint, v_least));
  END IF;
  INSERT INTO listen_stream_orders (name, reason, ordered_by, ordered_by_agent_id, ordered_at)
  VALUES (p_name, v_reason, v_who.name, v_who.agent_id, v_now)
  RETURNING * INTO v_new;
  RETURN jsonb_build_object('ok', true, 'least_seconds', v_least,
    'again_at', v_new.ordered_at + make_interval(secs => v_least),
    'order', jsonb_build_object('id', v_new.id, 'name', v_new.name, 'reason', v_new.reason,
                                'ordered_by', v_new.ordered_by, 'ordered_at', v_new.ordered_at));
END
$$;
COMMENT ON FUNCTION order_listen_streams_end(text, text, jsonb) IS
  'An operator key orders one caller''s listen streams ended (docs/mcp-listen-streams.md, decision 4): one row in listen_stream_orders, p_name the caller''s whole name as given (not looked up; an order for a name that holds no stream is taken and ends nothing), with p_reason. Only a key the registry classifies operator by its agent id in p_actor (a name alone lends no kind, SMD-2608); any other answers {ok: false, error: NOT_OPERATOR, key, kind, message}, nothing written. An empty name answers NO_NAME, one past 512 characters BAD_NAME, a reason blank once cleaned NO_REASON (one past 500 characters once cleaned raises 22023; a call without an actor envelope raises too, 42501), and an order on a name whose latest is younger than ob1_listen_order_least_seconds() TOO_SOON, with {name, least_seconds, last: {id, ordered_by, ordered_at}, again_at}. Otherwise {ok: true, order: {id, name, reason, ordered_by, ordered_at}, least_seconds, again_at}. Orders on one name are serialized by an advisory lock; READ COMMITTED. The answer says the order was made, never what it ended: ending that name''s streams is the MCP server''s, at its next pass (SMD-4493''s next change; at this migration nothing does). Migration 158 / SMD-4493.';
