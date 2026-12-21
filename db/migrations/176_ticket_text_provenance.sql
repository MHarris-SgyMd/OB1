-- =============================================================================
-- Migration 176: ticket text provenance — who wrote a ticket's title and
--                description and from what, a class decided by rule, and an
--                agent decider's approval held to trusted text (SMD-5001)
-- =============================================================================
--
-- WHY
--   The agent runner hands a ticket's title and description to a worker as its
--   task. Since 174 an approval for the runner can come from an agent key the
--   operator named a decider, not only from the operator. Once an agent can
--   approve, what matters is whose words the ticket holds: this repo is public,
--   and an agent that files a ticket from a PR body or a comment someone else
--   wrote, and then approves it, turns outside text into the runner's
--   instructions with no person in between. Nothing recorded where a ticket's
--   text came from. Linear's attribution cannot say it: a personal API key, and
--   a session filing through the Linear connector, act as the maintainer.
--
-- WHAT
--   1. A RECORD is one row of ticket_text_provenance: a key's word on one text
--      of a ticket, the text named by 174's two hashes (sha256, hex, of the
--      title and of the description as UTF-8, a null description as the empty
--      string):
--      * the ticket, normalised as a work claim's is (115);
--      * title_sha256 and description_sha256, and text_from: `copy` when they
--        were read from board-sync's copy of the ticket (174's
--        ob1_approval_copy), `writer` when the writer gave them. A session
--        that has just filed a ticket records it before board-sync copies it,
--        so the writer may name the text it wrote;
--      * sources: what the writer drew on, a JSON array of at most 50
--        {kind, ref}, each kind a lower-case word and each ref text of at most
--        200 characters (cleaned as 115 cleans a label), duplicates dropped;
--      * note: free text, at most 500 characters, shown as data;
--      * THE WRITER, stamped from the call's actor envelope as 174 stamps a
--        decider, never from an argument: the key's name, agent id and the
--        registry's kind;
--      * recorded_at, and the window's close: closed_at, close_reason
--        (`replaced` by the same writer's later record of the same text, or
--        `withdrawn`), closed_by, and who withdrew it.
--      Append-only: a row changes only to close its window, once. One open
--      record per text and writer.
--
--   2. THE CLASS of a text, decided by rule (ob1_text_class), the
--      maintainer's decisions of 2026-12-19:
--      * `trusted` BY THE OPERATOR: an open record citing no source, written by
--        a key of operator kind when it wrote and now, whose agent holds a key
--        not revoked. Linear's history never says the text is the maintainer's:
--        only this record does. It stands whatever any other record says: the
--        maintainer read the text;
--      * a writer's kind, here and below, is the lower of the kind stored on
--        its record and the registry's kind now (ob1_text_writer_kind): a key
--        reclassified up leaves its earlier records at the kind they were
--        written under, as 073 leaves its thoughts' trust;
--      * otherwise each open record is classed by its sources, and the text is
--        `outside` if any record is (taint: text drawn from outside text is
--        outside, and a second writer's word does not wash it), `trusted` when
--        at least one record counts and none is outside, `unknown` when none
--        counts. Unknown is treated as outside. A record is outside when its
--        writer is of neither operator nor agent kind (an importer's, or
--        unclassified), when it is an agent's and cites no source, or when any
--        source is outside. A record whose writer's agent holds no key not
--        revoked counts only when it is outside: revoking a key takes away the
--        trust its records gave, not the taint they found;
--      * a source, by kind (ob1_text_source_class):
--          thought  trusted when the thought's trust is operator (073's stamp,
--                   metadata.trust); a thought of agent or ingested trust,
--                   or none found, is outside;
--          commit   a sha of 7 to 40 hex digits: `unchecked`;
--          pr       a number, `#` and a number, or `owner/repo#` and a
--                   number: `unchecked`;
--          ticket   trusted when that ticket's text now, as board-sync copied
--                   it, is trusted by its own records; a ticket that text
--                   cites in turn, no copy, or another class, outside. One
--                   level only: each level reads up to 50 sources a record,
--                   so a deeper read multiplies by 50 a level;
--          any other kind (a comment, an issue elsewhere, a URL, a webhook):
--                   outside.
--        The brain reads no GitHub: a commit or a PR counts toward trusted, and
--        the class lists it under `unchecked`, for the runner to check that the
--        commit is on main and the PR merged and the maintainer's before it
--        takes the ticket. That check is SMD-5001 PR 3's: until it lands,
--        nothing checks them, and a runner reading approvals before then must
--        not take a ticket whose approval lists any.
--      The answer: {class, by (operator | sources | null), why, records (how
--      many counted; null when the operator vouched), outside: the first 10
--      outside sources or records with why, unchecked: the GitHub sources to
--      check, each once}. The read stops at the tenth outside source: on an
--      outside text `records` and `unchecked` then hold what it read before
--      it stopped.
--
--   3. THE APPROVAL HELD TO IT. approve_ticket (174's, carried whole here with
--      one check added) refuses a decider not of operator kind whose ticket's
--      copied text is not trusted (UNTRUSTED_TEXT, with the class); an
--      operator key approves any text, as before, and its approval reads no
--      provenance. A decider not of operator kind gets the text's class as
--      `provenance` on an approval, an unchanged one and UNTRUSTED_TEXT; an
--      operator's is null, as is a refusal made before the class is read.
--      ob1_approval_read (174's, carried) adds `untrusted_text` to an open
--      approval's not_live when its decider is not of operator kind and the
--      text it approved is not trusted now, and shows the class word as
--      text_class and the commits and pull requests that class rests on as
--      text_unchecked, for the runner to check (both null for a closed
--      approval or an operator's): a record withdrawn after an approval, or a
--      source found outside, suspends the approval as a withdrawn declaration
--      does, until a record makes the text trusted again. The decider's kind
--      there is the lower of the kind stored on the approval and the kind
--      now, as a writer's is: a decider reclassified up leaves the approvals
--      it gave before held to provenance.
--
--   4. THE FUNCTIONS (SECURITY INVOKER, PUBLIC's EXECUTE as every core
--      function):
--      * record_ticket_text(p_issue, p_sources, p_note, p_title_sha256,
--        p_description_sha256, p_actor): jsonb {outcome: recorded | unchanged
--        | refused, code, message, record, replaced, text, class}. Both hashes
--        or neither: neither reads board-sync's copy (NO_BOARD_COPY with its
--        problem when there is none). The same writer recording the same text
--        with the same sources and note again, its key's name and kind as they
--        were, is `unchanged`; anything else closes its open record as
--        `replaced`, the new record stamped with the kind the key has now.
--        Refused: a key with no agent id (PROVENANCE_UNATTRIBUTED), an envelope
--        not stating `write` (READ_ONLY_KEY), an agent holding no key not
--        revoked (NO_ACTIVE_KEY). Any kind of key may record, on any ticket:
--        its kind decides the record's class. A record of the copy's text (no
--        hashes) is of the text board-sync last copied, which may lag Linear or
--        hold an edit the writer never read: `text` gives the copy's copied_at
--        and linear_updated_at, and a writer who read the text names it by its
--        hashes, as a decider pins an approval. An operator's vouch is a record
--        like any: of the text its hashes, or the copy, name.
--      * withdraw_ticket_text(p_id, p_actor): jsonb {outcome: withdrawn |
--        nothing_to_withdraw | refused, code, message, record}. An operator
--        key withdraws any open record, any other key its own.
--      * ticket_text_provenance(p_issue, p_title_sha256, p_description_sha256):
--        jsonb {issue, copy, text, class, records, history_truncated, more}:
--        the class of the text named (by the hashes, both or neither; neither,
--        the copy's: null class when there is no copy), `text.from` saying
--        which (`pinned` or `copy`), and the ticket's records: that text's open
--        records whole (one a writer) and the newest 100 of the rest, `more`
--        counting those left out, each with `this_text`, true for a record of
--        that text, open or closed, false otherwise and when no text is named.
--        STABLE.
--      Refusals are outcomes; a malformed argument (22023), an envelope naming
--      nobody (42501) and a transaction above READ COMMITTED (0A000) raise.
--
--   5. CONCURRENCY. record_ticket_text and withdraw_ticket_text take 174's
--      lock on their ticket (ob1_approval_begin), the one approve_ticket
--      takes: an approval and a record or withdrawal of the same ticket are
--      serialised. Nothing else a class reads is locked: a cited ticket's
--      records, a thought's trust, a key's revocation or a registry kind may
--      change under an approval. The approvals' read classes the text again
--      each time, so an approval a later change leaves untrusted reads not
--      live from then on.
--
-- PRIVILEGES
--   The `claims` group (db/config.mjs ROLE_GRANTS): SELECT, INSERT and UPDATE
--   on ticket_text_provenance, UPDATE to close a window, the trigger refusing
--   any other change. Carried to every role holding INSERT on work_claims, as
--   174 carries its grants. A thought's trust is read from thoughts (the
--   server group's SELECT). The rules hold for callers of the functions, as
--   174's do: a role holding the claims group can write the table directly,
--   stamping any writer. The server first calls them in SMD-5001's PR 2.
--
-- SAFETY
--   One new table, its indexes and two refusing triggers; eleven new
--   functions (three calls, the guard, seven helpers); two of 174's functions
--   replaced, carried whole with the check added. No row changes, but every
--   open approval a decider not of operator kind gave before this file reads
--   not live (untrusted_text) once it is applied, its text having no record,
--   until a record makes the text trusted (an operator's vouch, or a record
--   citing trusted sources); the operator's own approval of the ticket is
--   live meanwhile. The approval calls now read ticket_text_provenance and
--   thoughts: the claims group's grant on the table is carried to every role
--   holding it, and preflight's approvals row checks it from SMD-5001 PR 2, the
--   first to serve provenance. MINOR under MAINTAINING.md's versioning. A note
--   or a source is text on a ticket, never on a thought: forget_thought does
--   not reach it. test-schema [160], test-upgrade [20dg].
--
-- Prerequisites
--   008 (ob1_current_actor), 010 (ob1_agent_keys), 046 (ob1_registry_kind),
--   073 (thoughts.metadata trust), 115 (ob1_work_claim_text,
--   ob1_work_claim_issue), 174 (ticket_approvals, approve_ticket and its
--   helpers). Applied by `bun db/migrate.ts`. Re-applied: the table and its
--   rows are kept, the claims group's grants carried again, the functions and
--   triggers replaced as they were.
-- =============================================================================

DO $qc$
DECLARE
  v_need text[][] := ARRAY[
    ARRAY['ob1_work_claim_text(text, integer, text)', '115 (ob1_work_claim_text)'],
    ARRAY['ob1_work_claim_issue(text)', '115 (ob1_work_claim_issue)'],
    ARRAY['ob1_registry_kind(uuid, text)', '046 (ob1_registry_kind)'],
    ARRAY['ob1_approval_actor(jsonb, text)', '174 (ob1_approval_actor)'],
    ARRAY['ob1_approval_copy(text)', '174 (ob1_approval_copy)'],
    ARRAY['ob1_approval_begin(text, text)', '174 (ob1_approval_begin)'],
    ARRAY['ob1_approval_not_live(uuid)', '174 (ob1_approval_not_live)']];
  i int;
BEGIN
  FOR i IN 1 .. array_length(v_need, 1) LOOP
    IF to_regprocedure(v_need[i][1]) IS NULL THEN
      RAISE EXCEPTION USING
        MESSAGE = format('migration 176 needs %s; this schema lacks it', v_need[i][2]),
        HINT = 'The ledger records the migrations but the schema is older. Re-apply every migration in one transaction: cd db && bun migrate.ts --url <url> --reapply',
        ERRCODE = 'invalid_schema_definition';
    END IF;
  END LOOP;
  IF to_regclass('ticket_approvals') IS NULL THEN
    RAISE EXCEPTION USING
      MESSAGE = 'migration 176 needs 174 (ticket_approvals); this schema lacks it',
      HINT = 'The ledger records the migrations but the schema is older. Re-apply every migration in one transaction: cd db && bun migrate.ts --url <url> --reapply',
      ERRCODE = 'invalid_schema_definition';
  END IF;
END
$qc$;

-- ---------------------------------------------------------------------------
-- The table
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS ticket_text_provenance (
  id                    uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  seq                   bigint      GENERATED ALWAYS AS IDENTITY UNIQUE,
  issue                 text        NOT NULL,
  title_sha256          text        NOT NULL,
  description_sha256    text        NOT NULL,
  text_from             text        NOT NULL,
  sources               jsonb       NOT NULL,
  note                  text,
  writer_name           text        NOT NULL,
  writer_agent_id       uuid        NOT NULL,
  writer_kind           text,
  recorded_at           timestamptz NOT NULL,
  closed_at             timestamptz,
  close_reason          text,
  closed_by             uuid,
  withdrawn_by_name     text,
  withdrawn_by_agent_id uuid,
  CONSTRAINT ticket_text_provenance_issue   CHECK (issue ~ '^[A-Z][A-Z0-9]{1,15}-[1-9][0-9]{0,9}$'),
  CONSTRAINT ticket_text_provenance_hashes  CHECK (title_sha256 ~ '^[0-9a-f]{64}$' AND description_sha256 ~ '^[0-9a-f]{64}$'),
  CONSTRAINT ticket_text_provenance_from    CHECK (text_from IN ('copy', 'writer')),
  CONSTRAINT ticket_text_provenance_sources CHECK (jsonb_typeof(sources) = 'array' AND jsonb_array_length(sources) <= 50),
  CONSTRAINT ticket_text_provenance_note    CHECK (note IS NULL OR (note <> '' AND length(note) <= 500 AND note !~ '[[:cntrl:]]')),
  CONSTRAINT ticket_text_provenance_writer  CHECK (writer_name <> '' AND length(writer_name) <= 200),
  CONSTRAINT ticket_text_provenance_kind    CHECK (writer_kind IS NULL OR writer_kind IN ('operator', 'agent', 'ingested')),
  CONSTRAINT ticket_text_provenance_closed  CHECK ((closed_at IS NULL) = (close_reason IS NULL)
                                                   AND (close_reason IS NULL OR close_reason IN ('replaced', 'withdrawn'))
                                                   AND (closed_by IS NULL OR close_reason = 'replaced')
                                                   AND ((withdrawn_by_name IS NULL AND withdrawn_by_agent_id IS NULL) OR close_reason = 'withdrawn')
                                                   AND (close_reason IS DISTINCT FROM 'withdrawn' OR withdrawn_by_name IS NOT NULL))
);
COMMENT ON TABLE ticket_text_provenance IS
  'A key''s word on where one text of a ticket came from: the ticket, sha256 of its title and of its description (174''s hashes), whether they were read from board-sync''s copy or given by the writer, the sources the writer drew on ({kind, ref}), a note, and the writer stamped from the key (name, agent id, registry kind). Append-only: a row changes only to close its window, replaced by the same writer''s later record of the same text or withdrawn. Written through record_ticket_text and withdraw_ticket_text; read through ticket_text_provenance, and by ob1_text_class, which approve_ticket and the approvals'' read apply. Migration 176 / SMD-5001.';
COMMENT ON COLUMN ticket_text_provenance.sources IS
  'What the writer drew on: a JSON array of at most 50 {kind, ref}, kind a lower-case word, ref cleaned text of at most 200 characters, duplicates dropped. ob1_text_source_class classes each: thought (by its trust), commit and pr (unchecked: for the runner to check, from SMD-5001 PR 3), ticket (by that ticket''s text now), any other kind outside. Migration 176 / SMD-5001.';
COMMENT ON COLUMN ticket_text_provenance.writer_agent_id IS
  'The writing key''s agent id: the envelope''s (061), else the registry''s for its name. Never an argument. Once this agent holds no key not revoked, its record can no longer make a text trusted, but an outside one still taints it: withdraw the record (withdraw_ticket_text) to clear a finding, never revoke the key. Migration 176 / SMD-5001.';

-- ob1:text-provenance-one-open
CREATE UNIQUE INDEX IF NOT EXISTS ticket_text_provenance_one_open
  ON ticket_text_provenance (issue, title_sha256, description_sha256, writer_agent_id) WHERE closed_at IS NULL;
COMMENT ON INDEX ticket_text_provenance_one_open IS
  'One open record per text and writer: what record_ticket_text''s replace keeps, held for a write made without its lock. Migration 176 / SMD-5001.';
CREATE INDEX IF NOT EXISTS ticket_text_provenance_issue_seq ON ticket_text_provenance (issue, seq);
COMMENT ON INDEX ticket_text_provenance_issue_seq IS
  'A ticket''s records in the order written: ticket_text_provenance''s history of one ticket. Migration 176 / SMD-5001.';

CREATE OR REPLACE FUNCTION ob1_text_provenance_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  -- Every column but these is held as it was, compared as jsonb, so a column a
  -- later migration adds is held without editing a list here (174's guard).
  v_close text[] := ARRAY['closed_at', 'close_reason', 'closed_by', 'withdrawn_by_name', 'withdrawn_by_agent_id'];
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD.closed_at IS NULL AND NEW.closed_at IS NOT NULL AND to_jsonb(NEW) - v_close = to_jsonb(OLD) - v_close THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION USING
      MESSAGE = 'ticket_text_provenance is append-only: a row changes only to close its window, once',
      ERRCODE = 'restrict_violation';
  END IF;
  RAISE EXCEPTION USING
    MESSAGE = format('ticket_text_provenance is append-only: %s refused (a row stays in the history; withdraw it instead)', TG_OP),
    ERRCODE = 'restrict_violation';
END;
$$;
COMMENT ON FUNCTION ob1_text_provenance_guard() IS
  'Refuses, on ticket_text_provenance, an UPDATE other than an open row closing its window once, every DELETE and TRUNCATE — for the owner too. Migration 176 / SMD-5001.';

CREATE OR REPLACE TRIGGER ticket_text_provenance_append_only
  BEFORE UPDATE OR DELETE ON ticket_text_provenance
  FOR EACH ROW EXECUTE FUNCTION ob1_text_provenance_guard();
CREATE OR REPLACE TRIGGER ticket_text_provenance_no_truncate
  BEFORE TRUNCATE ON ticket_text_provenance
  FOR EACH STATEMENT EXECUTE FUNCTION ob1_text_provenance_guard();

-- The claims group's grants, carried to the roles holding INSERT on
-- work_claims, as 174 carries its own (PUBLIC passed over).
DO $grant$
DECLARE
  v_role text;
BEGIN
  FOR v_role IN
    SELECT DISTINCT quote_ident(pg_get_userbyid(a.grantee))
      FROM pg_class c, aclexplode(c.relacl) AS a
     WHERE c.oid = 'work_claims'::regclass AND a.grantee <> c.relowner AND a.grantee <> 0 AND a.privilege_type = 'INSERT'
  LOOP
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON ticket_text_provenance TO %s', v_role);
  END LOOP;
END
$grant$;

-- ---------------------------------------------------------------------------
-- Helpers
-- ---------------------------------------------------------------------------

-- A writer's sources, cleaned: NULL is none; else an array of at most 50
-- objects, each a kind (a lower-case word, case and white space folded) and a
-- ref (115's cleaning, at most 200 characters); other keys dropped, and a
-- source given twice kept once, where it first came. Raises on anything else.
CREATE OR REPLACE FUNCTION ob1_text_sources(p jsonb)
RETURNS jsonb
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
  v_out  jsonb := '[]'::jsonb;
  v_el   jsonb;
  v_kind text;
  v_ref  text;
  v_item jsonb;
BEGIN
  IF p IS NULL OR p = 'null'::jsonb THEN
    RETURN v_out;
  END IF;
  IF jsonb_typeof(p) <> 'array' THEN
    RAISE EXCEPTION USING MESSAGE = format('sources must be a JSON array of {kind, ref}, not a %s', jsonb_typeof(p)), ERRCODE = 'invalid_parameter_value';
  END IF;
  IF jsonb_array_length(p) > 50 THEN
    RAISE EXCEPTION USING MESSAGE = format('at most 50 sources; these are %s', jsonb_array_length(p)), ERRCODE = 'invalid_parameter_value';
  END IF;
  FOR v_el IN SELECT e FROM jsonb_array_elements(p) AS e LOOP
    IF jsonb_typeof(v_el) <> 'object' OR jsonb_typeof(v_el->'kind') IS DISTINCT FROM 'string' OR jsonb_typeof(v_el->'ref') IS DISTINCT FROM 'string' THEN
      RAISE EXCEPTION USING MESSAGE = 'each source is an object with a string kind and a string ref', ERRCODE = 'invalid_parameter_value';
    END IF;
    v_kind := lower(btrim(v_el->>'kind'));
    IF v_kind !~ '^[a-z][a-z_]{0,29}$' THEN
      RAISE EXCEPTION USING MESSAGE = format('a source''s kind is a word of at most 30 letters and underscores: %L', left(v_el->>'kind', 40)), ERRCODE = 'invalid_parameter_value';
    END IF;
    v_ref := ob1_work_claim_text(v_el->>'ref', 200, 'a source''s ref');
    IF v_ref IS NULL THEN
      RAISE EXCEPTION USING MESSAGE = format('a source of kind %s names no ref', v_kind), ERRCODE = 'invalid_parameter_value';
    END IF;
    -- One spelling per source of a known kind, so a source given two ways is
    -- one: a commit's sha and a thought's id lower-cased, a ticket key upper-
    -- cased, a pull request's bare `#` dropped and its owner/repo lower-cased
    -- (review passes 2 and 3).
    v_ref := CASE
      WHEN v_kind = 'commit' AND v_ref ~* '^[0-9a-f]{7,40}$' THEN lower(v_ref)
      WHEN v_kind = 'thought' AND v_ref ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN lower(v_ref)
      WHEN v_kind = 'ticket' AND v_ref ~ '^[A-Za-z][A-Za-z0-9]{1,15}-[1-9][0-9]{0,9}$' THEN upper(v_ref)
      WHEN v_kind = 'pr' AND v_ref ~ '^#[1-9][0-9]{0,9}$' THEN substr(v_ref, 2)
      WHEN v_kind = 'pr' AND v_ref ~ '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+#[1-9][0-9]{0,9}$' THEN lower(v_ref)
      ELSE v_ref END;
    v_item := jsonb_build_object('kind', v_kind, 'ref', v_ref);
    IF NOT v_out @> jsonb_build_array(v_item) THEN
      v_out := v_out || jsonb_build_array(v_item);
    END IF;
  END LOOP;
  RETURN v_out;
END;
$$;
COMMENT ON FUNCTION ob1_text_sources(jsonb) IS
  'A writer''s sources, cleaned: NULL as none; else a JSON array of at most 50 {kind, ref}, kind lower-cased and trimmed, a word of at most 30 letters and underscores, ref cleaned as 115 cleans a label and at most 200 characters and spelt one way for a known kind (a commit''s sha and a thought''s id lower-cased, a ticket key upper-cased, a pull request''s bare # dropped and its owner/repo lower-cased), other keys dropped, a repeated source kept once where it first came. Raises 22023 on anything else. Migration 176 / SMD-5001.';

-- One source's class: {kind, ref, class: trusted | unchecked | outside, why,
-- unchecked: the GitHub sources a cited ticket's text counts on}.
CREATE OR REPLACE FUNCTION ob1_text_source_class(p_kind text, p_ref text, p_depth int)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
AS $$
DECLARE
  v_trust text;
  v_key   text;
  v_copy  record;
  v_class jsonb;
  v_out   jsonb := jsonb_build_object('kind', p_kind, 'ref', p_ref);
BEGIN
  CASE p_kind
  WHEN 'thought' THEN
    IF p_ref !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
      RETURN v_out || jsonb_build_object('class', 'outside', 'why', 'not a thought id');
    END IF;
    SELECT t.metadata->>'trust' INTO v_trust FROM thoughts t WHERE t.id = p_ref::uuid;
    IF NOT FOUND THEN
      RETURN v_out || jsonb_build_object('class', 'outside', 'why', 'no such thought');
    END IF;
    IF v_trust = 'operator' THEN
      RETURN v_out || jsonb_build_object('class', 'trusted', 'why', 'a thought of operator trust');
    END IF;
    RETURN v_out || jsonb_build_object('class', 'outside', 'why', format('a thought of %s trust', COALESCE(v_trust, 'no')));
  WHEN 'commit' THEN
    IF p_ref ~* '^[0-9a-f]{7,40}$' THEN
      RETURN v_out || jsonb_build_object('class', 'unchecked', 'why', 'a commit: the runner is to check that it is on main (SMD-5001 PR 3)');
    END IF;
    RETURN v_out || jsonb_build_object('class', 'outside', 'why', 'not a commit sha');
  WHEN 'pr' THEN
    -- A number, `#` and a number, or owner/repo, `#` and a number: the `#`
    -- after a repository, so `owner/repo12` is no pull request (review pass 1).
    IF p_ref ~ '^(([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)?#)?[1-9][0-9]{0,9}$' THEN
      RETURN v_out || jsonb_build_object('class', 'unchecked', 'why', 'a pull request: the runner is to check that it merged and that the maintainer wrote it (SMD-5001 PR 3)');
    END IF;
    RETURN v_out || jsonb_build_object('class', 'outside', 'why', 'not a pull request number');
  WHEN 'ticket' THEN
    BEGIN
      v_key := ob1_work_claim_issue(p_ref);
    EXCEPTION WHEN invalid_parameter_value THEN
      RETURN v_out || jsonb_build_object('class', 'outside', 'why', 'not a ticket key');
    END;
    IF p_depth <= 0 THEN
      RETURN v_out || jsonb_build_object('class', 'outside', 'why', 'a ticket a cited ticket cites counts as outside');
    END IF;
    SELECT * INTO v_copy FROM ob1_approval_copy(v_key);
    IF NOT v_copy.present THEN
      RETURN v_out || jsonb_build_object('class', 'outside', 'why', format('ticket %s: %s', v_key, v_copy.problem));
    END IF;
    v_class := ob1_text_class(v_key, v_copy.title_sha256, v_copy.description_sha256, p_depth - 1);
    IF v_class->>'class' = 'trusted' THEN
      RETURN v_out || jsonb_build_object('class', 'trusted', 'why', format('ticket %s''s text is trusted', v_key), 'unchecked', v_class->'unchecked');
    END IF;
    RETURN v_out || jsonb_build_object('class', 'outside', 'why', format('ticket %s''s text is %s', v_key, v_class->>'class'));
  ELSE
    RETURN v_out || jsonb_build_object('class', 'outside', 'why', format('a source of kind %s counts as outside', p_kind));
  END CASE;
END;
$$;
COMMENT ON FUNCTION ob1_text_source_class(text, text, int) IS
  'One source''s class: thought trusted at operator trust, else outside; commit (7 to 40 hex digits) and pr (a number, #number or owner/repo#number) unchecked, for the runner to check; ticket trusted when that ticket''s copied text is (ob1_text_class, read with p_depth one less: at 0 a cited ticket is outside), else outside; any other kind outside. Returns {kind, ref, class, why, unchecked}. Migration 176 / SMD-5001.';

-- A writer's kind as a record counts it: the lower, on 073's ladder (operator
-- above agent above ingested), of the kind the row stored when it was written
-- and the registry's kind now. A key reclassified down counts at its new kind at
-- once; one reclassified up leaves its earlier records where they were, as 073
-- leaves a reclassified key's thoughts' trust (review pass 2). NULL when either
-- is unknown: an unclassified writer's record is outside.
CREATE OR REPLACE FUNCTION ob1_text_writer_kind(p_stored text, p_now text)
RETURNS text
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT CASE WHEN p_stored IS NULL OR p_now IS NULL THEN NULL
              WHEN 'ingested' IN (p_stored, p_now) THEN 'ingested'
              WHEN 'agent' IN (p_stored, p_now) THEN 'agent'
              WHEN p_stored = 'operator' AND p_now = 'operator' THEN 'operator' END
$$;
COMMENT ON FUNCTION ob1_text_writer_kind(text, text) IS
  'A provenance record''s writer''s kind as the class counts it: the lower, operator above agent above ingested, of the kind stored on the row (p_stored) and the registry''s kind now (p_now); NULL when either is NULL or not one of the three. A key reclassified up leaves its earlier records at the kind they were written under, as 073 leaves its thoughts'' trust. Migration 176 / SMD-5001.';

-- The class of one text of a ticket. p_depth is how many cited tickets deep
-- the read goes: 1 from the top, so a cited ticket's text is classed by its
-- own records, and a ticket that text cites in turn counts as outside. Each
-- level reads at most every open record of one text (one a writer) and each
-- record's 50 sources, so a deeper read would multiply that by 50 a level
-- (review pass 1). The read stops at the tenth outside source.
-- ob1:text-class-taint
CREATE OR REPLACE FUNCTION ob1_text_class(p_issue text, p_title_sha256 text, p_description_sha256 text, p_depth int DEFAULT 1)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
AS $$
DECLARE
  r           record;
  v_src       jsonb;
  v_cls       jsonb;
  v_records   int := 0;
  v_outside   jsonb := '[]'::jsonb;
  v_unchecked jsonb := '[]'::jsonb;
  v_rout      jsonb;
  v_runch     jsonb;
  v_kind      text;
  v_active    boolean;
  v_vouch     text;
BEGIN
  -- The operator's own word on the text, by a key of operator kind when it
  -- wrote and now, whose agent holds a key not revoked: it stands whatever
  -- another record says.
  SELECT p.writer_name INTO v_vouch FROM ticket_text_provenance p
   WHERE p.issue = p_issue AND p.title_sha256 = p_title_sha256 AND p.description_sha256 = p_description_sha256
     AND p.closed_at IS NULL AND jsonb_array_length(p.sources) = 0
     AND ob1_text_writer_kind(p.writer_kind, ob1_registry_kind(p.writer_agent_id, NULL)) = 'operator'
     AND EXISTS (SELECT 1 FROM ob1_agent_keys k WHERE k.canonical_agent_id = p.writer_agent_id AND k.revoked_at IS NULL)
   ORDER BY p.seq LIMIT 1;
  IF v_vouch IS NOT NULL THEN
    RETURN jsonb_build_object('class', 'trusted', 'by', 'operator', 'records', NULL,
      'why', format('the operator key %s vouched for this text', v_vouch), 'outside', '[]'::jsonb, 'unchecked', '[]'::jsonb);
  END IF;
  FOR r IN
    SELECT p.* FROM ticket_text_provenance p
     WHERE p.issue = p_issue AND p.title_sha256 = p_title_sha256 AND p.description_sha256 = p_description_sha256
       AND p.closed_at IS NULL
     ORDER BY p.seq
  LOOP
    v_kind := ob1_text_writer_kind(r.writer_kind, ob1_registry_kind(r.writer_agent_id, NULL));
    v_active := EXISTS (SELECT 1 FROM ob1_agent_keys k WHERE k.canonical_agent_id = r.writer_agent_id AND k.revoked_at IS NULL);
    v_rout := '[]'::jsonb;
    v_runch := '[]'::jsonb;
    IF v_kind IS NULL OR v_kind NOT IN ('operator', 'agent') THEN
      v_rout := jsonb_build_array(jsonb_build_object('record', r.id, 'writer', r.writer_name,
        'why', format('written by a key of %s kind', COALESCE(v_kind, 'no'))));
    ELSIF jsonb_array_length(r.sources) = 0 THEN
      -- An operator's record citing nothing reaches here only when its agent
      -- holds no key not revoked: it vouches no more, and taints nothing.
      IF v_kind = 'agent' THEN
        v_rout := jsonb_build_array(jsonb_build_object('record', r.id, 'writer', r.writer_name,
          'why', 'an agent''s text citing no source'));
      END IF;
    ELSE
      FOR v_src IN SELECT e FROM jsonb_array_elements(r.sources) AS e LOOP
        v_cls := ob1_text_source_class(v_src->>'kind', v_src->>'ref', p_depth);
        IF v_cls->>'class' = 'outside' THEN
          v_rout := v_rout || jsonb_build_array(jsonb_build_object('record', r.id, 'writer', r.writer_name,
            'kind', v_cls->'kind', 'ref', v_cls->'ref', 'why', v_cls->'why'));
          EXIT WHEN jsonb_array_length(v_outside) + jsonb_array_length(v_rout) >= 10;
        ELSE
          v_runch := v_runch || CASE WHEN v_cls->>'class' = 'unchecked' THEN jsonb_build_array(jsonb_build_object('kind', v_cls->'kind', 'ref', v_cls->'ref'))
                                     ELSE COALESCE(v_cls->'unchecked', '[]'::jsonb) END;
        END IF;
      END LOOP;
    END IF;
    -- A writer whose agent holds no key not revoked can no longer raise a
    -- text's class, but what it found outside still taints it (review pass 1).
    CONTINUE WHEN jsonb_array_length(v_rout) = 0 AND NOT v_active;
    v_records := v_records + 1;
    v_outside := v_outside || v_rout;
    SELECT v_unchecked || COALESCE(jsonb_agg(x ORDER BY o), '[]'::jsonb) INTO v_unchecked
      FROM (SELECT DISTINCT ON (x) x, o FROM jsonb_array_elements(v_runch) WITH ORDINALITY AS a(x, o) ORDER BY x, o) d
     WHERE NOT v_unchecked @> jsonb_build_array(x);
    EXIT WHEN jsonb_array_length(v_outside) >= 10;
  END LOOP;
  IF v_records = 0 THEN
    RETURN jsonb_build_object('class', 'unknown', 'by', NULL, 'records', 0,
      'why', 'no provenance record for this text', 'outside', '[]'::jsonb, 'unchecked', '[]'::jsonb);
  END IF;
  IF jsonb_array_length(v_outside) > 0 THEN
    RETURN jsonb_build_object('class', 'outside', 'by', 'sources', 'records', v_records,
      'why', format('%s: %s', COALESCE(v_outside->0->>'ref', v_outside->0->>'writer'), v_outside->0->>'why'),
      'outside', (SELECT COALESCE(jsonb_agg(x ORDER BY o), '[]'::jsonb) FROM jsonb_array_elements(v_outside) WITH ORDINALITY AS a(x, o) WHERE o <= 10),
      'unchecked', v_unchecked);
  END IF;
  RETURN jsonb_build_object('class', 'trusted', 'by', 'sources', 'records', v_records,
    'why', CASE WHEN jsonb_array_length(v_unchecked) > 0 THEN 'every source trusted, the GitHub ones for the runner to check'
                ELSE 'every source trusted' END,
    'outside', '[]'::jsonb, 'unchecked', v_unchecked);
END;
$$;
COMMENT ON FUNCTION ob1_text_class(text, text, text, int) IS
  'The class of one text of a ticket (SMD-5001''s rule; a writer''s kind is the lower of the kind its record stored and the kind now, ob1_text_writer_kind): trusted by the operator when an open record citing no source was written by a key of operator kind whose agent holds a key not revoked, whatever any other record says; else outside when any open record is (a writer of neither operator nor agent kind, an agent''s record citing no source, or a source ob1_text_source_class classes outside), trusted when at least one record counts and none is outside, unknown when none counts. A record whose writer''s agent holds no key not revoked counts only when it is outside: revoking a key takes away its trust, not its taint. Returns {class, by (operator | sources | null), records (how many counted; null when the operator vouched), why, outside: the first 10, unchecked: the commits and pull requests the runner is to check, each once}. p_depth is how many cited tickets deep the read goes (1); it stops at the tenth outside source, records and unchecked then holding what it read before. Migration 176 / SMD-5001.';

CREATE OR REPLACE FUNCTION ob1_text_record_json(p ticket_text_provenance)
RETURNS jsonb
LANGUAGE sql
STABLE
AS $$
  SELECT jsonb_build_object(
    'id', p.id, 'seq', p.seq, 'issue', p.issue, 'title_sha256', p.title_sha256, 'description_sha256', p.description_sha256,
    'text_from', p.text_from, 'sources', p.sources, 'note', p.note,
    'writer', jsonb_build_object('name', p.writer_name, 'agent_id', p.writer_agent_id, 'kind', p.writer_kind),
    'recorded_at', p.recorded_at, 'closed_at', p.closed_at, 'close_reason', p.close_reason, 'closed_by', p.closed_by,
    'withdrawn_by', CASE WHEN p.withdrawn_by_name IS NOT NULL THEN jsonb_build_object('name', p.withdrawn_by_name, 'agent_id', p.withdrawn_by_agent_id) END)
$$;
COMMENT ON FUNCTION ob1_text_record_json(ticket_text_provenance) IS
  'One provenance record as jsonb: id, seq, issue, title_sha256, description_sha256, text_from, sources, note, writer {name, agent_id, kind}, recorded_at, closed_at, close_reason, closed_by, withdrawn_by {name, agent_id}. Migration 176 / SMD-5001.';

-- Both hashes or neither, lower-cased; raises on one alone or a malformed one.
CREATE OR REPLACE FUNCTION ob1_text_pins(p_title text, p_description text, p_what text, OUT title_sha256 text, OUT description_sha256 text)
LANGUAGE plpgsql
IMMUTABLE
AS $$
BEGIN
  title_sha256 := lower(NULLIF(btrim(COALESCE(p_title, '')), ''));
  description_sha256 := lower(NULLIF(btrim(COALESCE(p_description, '')), ''));
  IF (title_sha256 IS NULL) <> (description_sha256 IS NULL) THEN
    RAISE EXCEPTION USING MESSAGE = format('%s: name a text by both its hashes or neither', p_what), ERRCODE = 'invalid_parameter_value';
  END IF;
  IF title_sha256 !~ '^[0-9a-f]{64}$' OR description_sha256 !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION USING MESSAGE = format('%s: a hash is sha256 as 64 hexadecimal digits', p_what), ERRCODE = 'invalid_parameter_value';
  END IF;
END;
$$;
COMMENT ON FUNCTION ob1_text_pins(text, text, text) IS
  'Two hashes naming a text, trimmed and lower-cased, both null when neither is given; raises 22023 naming p_what on one alone or one that is not 64 hex digits. Migration 176 / SMD-5001.';

-- Raises, naming p_what, when the envelope a provenance call would stamp names
-- nobody: 174's ob1_approval_actor raises too, but asks for a decider.
CREATE OR REPLACE FUNCTION ob1_text_writer_named(p_actor jsonb, p_what text)
RETURNS void
LANGUAGE plpgsql
STABLE
AS $$
DECLARE
  v_env jsonb := CASE WHEN p_actor IS NULL THEN ob1_current_actor() WHEN jsonb_typeof(p_actor) = 'object' THEN p_actor END;
BEGIN
  IF (p_actor IS NULL OR jsonb_typeof(p_actor) = 'object') AND NULLIF(btrim(COALESCE(v_env->>'name', '')), '') IS NULL THEN
    RAISE EXCEPTION USING
      MESSAGE = format('%s needs a writer: no actor envelope names one', p_what),
      HINT = 'Call it through the server, which passes the key as p_actor, or pass p_actor => ''{"name": "<key name>", "scope": "write"}''.',
      ERRCODE = 'insufficient_privilege';
  END IF;
END;
$$;
COMMENT ON FUNCTION ob1_text_writer_named(jsonb, text) IS
  'Raises 42501 naming p_what when the envelope a provenance call would stamp (p_actor, else the transaction''s) names nobody; a p_actor that is no object is left to ob1_approval_actor, which raises on it. Migration 176 / SMD-5001.';

-- ---------------------------------------------------------------------------
-- The calls
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION record_ticket_text(
  p_issue              text,
  p_sources            jsonb DEFAULT NULL,
  p_note               text DEFAULT NULL,
  p_title_sha256       text DEFAULT NULL,
  p_description_sha256 text DEFAULT NULL,
  p_actor              jsonb DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_issue   text := ob1_work_claim_issue(p_issue);
  v_sources jsonb := ob1_text_sources(p_sources);
  v_note    text := ob1_work_claim_text(p_note, 500, 'a note');
  v_pins    record;
  v_who     record;
  v_copy    record;
  v_t       text;
  v_d       text;
  v_from    text;
  v_open    ticket_text_provenance;
  v_new     ticket_text_provenance;
  v_new_id  uuid;
  v_text    jsonb;
BEGIN
  SELECT * INTO v_pins FROM ob1_text_pins(p_title_sha256, p_description_sha256, 'record_ticket_text');
  PERFORM ob1_approval_begin(v_issue, 'record_ticket_text');
  -- Read on every path, the text named by hashes too: PL/pgSQL types a record's
  -- field when it plans the expression naming it, so v_copy left unassigned
  -- raises 55000 in the reply's CASE even where its branch never runs, on a
  -- session's first call (review pass 3). It always returns a row.
  SELECT * INTO v_copy FROM ob1_approval_copy(v_issue);
  PERFORM ob1_text_writer_named(p_actor, 'record_ticket_text');
  SELECT * INTO v_who FROM ob1_approval_actor(p_actor, 'record_ticket_text');
  IF v_who.agent_id IS NULL THEN
    RETURN jsonb_build_object('outcome', 'refused', 'code', 'PROVENANCE_UNATTRIBUTED',
      'message', format('the key %s has no agent id in the registry: a record names an agent, never a name', v_who.name));
  END IF;
  IF v_who.scope IS DISTINCT FROM 'write' THEN
    RETURN jsonb_build_object('outcome', 'refused', 'code', 'READ_ONLY_KEY',
      'message', format('the key %s states no write scope (a read or capture-only key), so it may not record a ticket''s text', v_who.name));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM ob1_agent_keys k WHERE k.canonical_agent_id = v_who.agent_id AND k.revoked_at IS NULL) THEN
    RETURN jsonb_build_object('outcome', 'refused', 'code', 'NO_ACTIVE_KEY',
      'message', format('the key %s''s agent holds no key that is not revoked, so its record would not count', v_who.name));
  END IF;
  IF v_pins.title_sha256 IS NOT NULL THEN
    v_t := v_pins.title_sha256; v_d := v_pins.description_sha256; v_from := 'writer';
  ELSE
    IF NOT v_copy.present THEN
      RETURN jsonb_build_object('outcome', 'refused', 'code', 'NO_BOARD_COPY', 'problem', v_copy.problem_code,
        'message', format('%s: %s; name the text you wrote by its two hashes', v_issue, v_copy.problem));
    END IF;
    v_t := v_copy.title_sha256; v_d := v_copy.description_sha256; v_from := 'copy';
  END IF;
  -- From the copy, when it was copied and the Linear time it held: a writer
  -- naming no hashes vouches for board-sync's copy, which may lag Linear
  -- (review pass 2).
  v_text := jsonb_build_object('title_sha256', v_t, 'description_sha256', v_d, 'from', v_from,
    'copied_at', CASE WHEN v_from = 'copy' THEN v_copy.copied_at END, 'linear_updated_at', CASE WHEN v_from = 'copy' THEN v_copy.linear_updated_at END);
  SELECT * INTO v_open FROM ticket_text_provenance p
   WHERE p.issue = v_issue AND p.title_sha256 = v_t AND p.description_sha256 = v_d
     AND p.writer_agent_id = v_who.agent_id AND p.closed_at IS NULL
   FOR UPDATE;
  IF v_open.id IS NOT NULL AND v_open.sources = v_sources AND v_open.note IS NOT DISTINCT FROM v_note
     AND v_open.writer_name = v_who.name AND v_open.writer_kind IS NOT DISTINCT FROM v_who.kind THEN
    RETURN jsonb_build_object('outcome', 'unchanged', 'record', ob1_text_record_json(v_open), 'replaced', NULL, 'text', v_text,
      'class', ob1_text_class(v_issue, v_t, v_d));
  END IF;
  v_new_id := gen_random_uuid();
  IF v_open.id IS NOT NULL THEN
    UPDATE ticket_text_provenance SET closed_at = clock_timestamp(), close_reason = 'replaced', closed_by = v_new_id WHERE id = v_open.id;
  END IF;
  INSERT INTO ticket_text_provenance (id, issue, title_sha256, description_sha256, text_from, sources, note,
                                      writer_name, writer_agent_id, writer_kind, recorded_at)
  VALUES (v_new_id, v_issue, v_t, v_d, v_from, v_sources, v_note, v_who.name, v_who.agent_id, v_who.kind, clock_timestamp())
  RETURNING * INTO v_new;
  RETURN jsonb_build_object('outcome', 'recorded', 'record', ob1_text_record_json(v_new),
    'replaced', v_open.id, 'text', v_text, 'class', ob1_text_class(v_issue, v_t, v_d));
END;
$$;
COMMENT ON FUNCTION record_ticket_text(text, jsonb, text, text, text, jsonb) IS
  'A key records where one text of a ticket came from: the sources it drew on and a note, stamped with the key from the envelope, the text named by its two hashes (both, as the writer wrote it) or read from board-sync''s copy (neither). Returns {outcome: recorded | unchanged | refused, code, message, record, replaced, text {title_sha256, description_sha256, from, copied_at, linear_updated_at: the copy''s, null for a text the writer named}, class: ob1_text_class''s}. Refused: a key with no agent id (PROVENANCE_UNATTRIBUTED), an envelope not stating the write scope (READ_ONLY_KEY), an agent holding no key not revoked (NO_ACTIVE_KEY), no hashes and no readable copy (NO_BOARD_COPY, with problem). The same record again is unchanged; another by the same writer of the same text replaces it. Raises on a malformed argument (22023), an envelope naming nobody (42501), above READ COMMITTED (0A000). Migration 176 / SMD-5001.';

CREATE OR REPLACE FUNCTION withdraw_ticket_text(p_id uuid, p_actor jsonb DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_issue text;
  v_who   record;
  v_row   ticket_text_provenance;
BEGIN
  IF p_id IS NULL THEN
    RAISE EXCEPTION USING MESSAGE = 'withdraw_ticket_text: name the record by its id', ERRCODE = 'invalid_parameter_value';
  END IF;
  -- A record's ticket never changes, so it is read before the ticket's lock;
  -- an id naming nothing takes a lock on no ticket, and still the isolation
  -- check.
  v_issue := (SELECT p.issue FROM ticket_text_provenance p WHERE p.id = p_id);
  PERFORM ob1_approval_begin(COALESCE(v_issue, ''), 'withdraw_ticket_text');
  PERFORM ob1_text_writer_named(p_actor, 'withdraw_ticket_text');
  SELECT * INTO v_who FROM ob1_approval_actor(p_actor, 'withdraw_ticket_text');
  IF v_who.agent_id IS NULL THEN
    RETURN jsonb_build_object('outcome', 'refused', 'code', 'PROVENANCE_UNATTRIBUTED',
      'message', format('the key %s has no agent id in the registry: a withdrawal names an agent, never a name', v_who.name));
  END IF;
  IF v_who.scope IS DISTINCT FROM 'write' THEN
    RETURN jsonb_build_object('outcome', 'refused', 'code', 'READ_ONLY_KEY',
      'message', format('the key %s states no write scope (a read or capture-only key), so it may not withdraw a record', v_who.name));
  END IF;
  UPDATE ticket_text_provenance p
     SET closed_at = clock_timestamp(), close_reason = 'withdrawn', withdrawn_by_name = v_who.name, withdrawn_by_agent_id = v_who.agent_id
   WHERE p.id = p_id AND p.closed_at IS NULL AND (v_who.kind = 'operator' OR p.writer_agent_id = v_who.agent_id)
  RETURNING p.* INTO v_row;
  IF v_row.id IS NULL THEN
    RETURN jsonb_build_object('outcome', 'nothing_to_withdraw', 'record', NULL,
      'message', format('no open record %s%s', p_id, CASE WHEN v_who.kind = 'operator' THEN '' ELSE format(' written by the key %s', v_who.name) END));
  END IF;
  RETURN jsonb_build_object('outcome', 'withdrawn', 'record', ob1_text_record_json(v_row));
END;
$$;
COMMENT ON FUNCTION withdraw_ticket_text(uuid, jsonb) IS
  'Withdraws one provenance record by its id: an operator key any open record, any other key its own. It closes as withdrawn, naming the key, and stays in the history. Returns {outcome: withdrawn | nothing_to_withdraw | refused, code, message, record}. Refused: a key with no agent id (PROVENANCE_UNATTRIBUTED), an envelope not stating the write scope (READ_ONLY_KEY). Raises on a null id (22023), an envelope naming nobody (42501), above READ COMMITTED (0A000). Migration 176 / SMD-5001.';

CREATE OR REPLACE FUNCTION ticket_text_provenance(p_issue text, p_title_sha256 text DEFAULT NULL, p_description_sha256 text DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
AS $$
DECLARE
  v_issue  text := ob1_work_claim_issue(p_issue);
  v_pins   record;
  v_copy   record;
  v_t      text;
  v_d      text;
  v_from   text;
  v_rows   jsonb;
  v_more   bigint;
BEGIN
  SELECT * INTO v_pins FROM ob1_text_pins(p_title_sha256, p_description_sha256, 'ticket_text_provenance');
  SELECT * INTO v_copy FROM ob1_approval_copy(v_issue);
  IF v_pins.title_sha256 IS NOT NULL THEN
    v_t := v_pins.title_sha256; v_d := v_pins.description_sha256; v_from := 'pinned';
  ELSIF v_copy.present THEN
    v_t := v_copy.title_sha256; v_d := v_copy.description_sha256; v_from := 'copy';
  END IF;
  -- The open records of the text read, whole: one a writer. The rest of the
  -- ticket's records, closed ones and open ones of other texts, the newest 100:
  -- a writer may name any hashes, so open records of other texts grow without
  -- bound, and all of them in one jsonb would pass the type's size limit and
  -- fail every read of the ticket (174's review pass 4; 176's review pass 1).
  SELECT COALESCE(jsonb_agg(ob1_text_record_json(a) || jsonb_build_object('this_text', COALESCE(a.title_sha256 = v_t AND a.description_sha256 = v_d, false)) ORDER BY a.seq), '[]'::jsonb)
    INTO v_rows
    FROM (SELECT * FROM ticket_text_provenance o
           WHERE o.issue = v_issue AND o.closed_at IS NULL AND o.title_sha256 = v_t AND o.description_sha256 = v_d
          UNION ALL
          (SELECT * FROM ticket_text_provenance c
            WHERE c.issue = v_issue AND (c.closed_at IS NULL AND c.title_sha256 = v_t AND c.description_sha256 = v_d) IS NOT TRUE
            ORDER BY c.seq DESC LIMIT 100)) a;
  v_more := GREATEST((SELECT count(*) FROM ticket_text_provenance c
                       WHERE c.issue = v_issue AND (c.closed_at IS NULL AND c.title_sha256 = v_t AND c.description_sha256 = v_d) IS NOT TRUE) - 100, 0);
  RETURN jsonb_build_object('issue', v_issue,
    'copy', CASE WHEN v_copy.present THEN jsonb_build_object('title_sha256', v_copy.title_sha256, 'description_sha256', v_copy.description_sha256,
                                                          'copied_at', v_copy.copied_at, 'linear_updated_at', v_copy.linear_updated_at)
                 ELSE jsonb_build_object('problem', v_copy.problem, 'problem_code', v_copy.problem_code) END,
    'text', CASE WHEN v_t IS NOT NULL THEN jsonb_build_object('title_sha256', v_t, 'description_sha256', v_d, 'from', v_from) END,
    'class', CASE WHEN v_t IS NOT NULL THEN ob1_text_class(v_issue, v_t, v_d) END,
    'records', v_rows, 'history_truncated', v_more > 0, 'more', v_more);
END;
$$;
COMMENT ON FUNCTION ticket_text_provenance(text, text, text) IS
  'One ticket''s provenance: the class (ob1_text_class) of the text named by its two hashes, or with neither of board-sync''s copy (text and class null when there is none), the copy ({title_sha256, description_sha256, copied_at, linear_updated_at} or {problem, problem_code}), and the ticket''s records in the order written, each with this_text: the open records of that text, whole (one a writer), and the newest 100 of the rest (closed ones, and open ones of other texts), more counting the older ones left out and history_truncated saying there are any. Takes no actor: a role holding the claims group and the server group''s SELECT on thoughts reads every record. Raises on a malformed ticket key or hashes (22023). Migration 176 / SMD-5001.';

-- ---------------------------------------------------------------------------
-- 174's approval, held to the text's class (carried whole, the check added)
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION approve_ticket(
  p_issue              text,
  p_policy             text DEFAULT NULL,
  p_reasons            text DEFAULT NULL,
  p_title_sha256       text DEFAULT NULL,
  p_description_sha256 text DEFAULT NULL,
  p_actor              jsonb DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_issue   text := ob1_work_claim_issue(p_issue);
  v_policy  text := ob1_work_claim_text(p_policy, 100, 'a policy');
  v_reasons text := ob1_work_claim_text(p_reasons, 1000, 'reasons');
  v_pin_t   text := lower(NULLIF(btrim(COALESCE(p_title_sha256, '')), ''));
  v_pin_d   text := lower(NULLIF(btrim(COALESCE(p_description_sha256, '')), ''));
  v_who     record;
  v_copy    record;
  v_open    ticket_approvals;
  v_new     ticket_approvals;
  v_differ  text[];
  v_copy_j  jsonb;
  v_new_id  uuid;
  v_class   jsonb;
BEGIN
  IF v_pin_t !~ '^[0-9a-f]{64}$' OR v_pin_d !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION USING MESSAGE = 'approve_ticket: a pinned hash is sha256 as 64 hexadecimal digits', ERRCODE = 'invalid_parameter_value';
  END IF;
  PERFORM ob1_approval_begin(v_issue, 'approve_ticket');
  SELECT * INTO v_who FROM ob1_approval_actor(p_actor, 'approve_ticket');
  IF v_who.agent_id IS NULL THEN
    RETURN jsonb_build_object('outcome', 'refused', 'code', 'APPROVAL_UNATTRIBUTED',
      'message', format('the key %s has no agent id in the registry: an approval names an agent, never a name', v_who.name));
  END IF;
  -- Fail closed: the envelope states the write scope (116's review pass 1: the
  -- server's envelopes state none for a read key).
  IF v_who.scope IS DISTINCT FROM 'write' THEN
    RETURN jsonb_build_object('outcome', 'refused', 'code', 'READ_ONLY_KEY',
      'message', format('the key %s states no write scope (a read or capture-only key), so it may not approve', v_who.name));
  END IF;
  IF v_who.kind IS DISTINCT FROM 'operator' AND NOT v_who.declared THEN
    RETURN jsonb_build_object('outcome', 'refused', 'code', 'NOT_A_DECIDER', 'kind', v_who.kind, 'agent_id', v_who.agent_id,
      'message', format('the key %s (agent %s, of kind %s) is not a decider: an operator key approves, or a key the operator named a decider (declare_approval_decider)', v_who.name, v_who.agent_id, COALESCE(v_who.kind, 'none')));
  END IF;
  -- The live rule's other half, at the write: an agent holding no key not
  -- revoked would write an approval not live from its first read.
  IF NOT EXISTS (SELECT 1 FROM ob1_agent_keys k WHERE k.canonical_agent_id = v_who.agent_id AND k.revoked_at IS NULL) THEN
    RETURN jsonb_build_object('outcome', 'refused', 'code', 'NO_ACTIVE_KEY',
      'message', format('the key %s''s agent holds no key that is not revoked, so its approval would not be live', v_who.name));
  END IF;
  SELECT * INTO v_copy FROM ob1_approval_copy(v_issue);
  IF NOT v_copy.present THEN
    RETURN jsonb_build_object('outcome', 'refused', 'code', 'NO_BOARD_COPY', 'problem', v_copy.problem_code, 'message', format('%s: %s', v_issue, v_copy.problem));
  END IF;
  v_copy_j := jsonb_build_object('title_sha256', v_copy.title_sha256, 'description_sha256', v_copy.description_sha256,
    'copied_at', v_copy.copied_at, 'linear_updated_at', v_copy.linear_updated_at);
  v_differ := ARRAY_REMOVE(ARRAY[
    CASE WHEN v_pin_t IS NOT NULL AND v_pin_t <> v_copy.title_sha256 THEN 'title' END,
    CASE WHEN v_pin_d IS NOT NULL AND v_pin_d <> v_copy.description_sha256 THEN 'description' END], NULL);
  IF cardinality(v_differ) > 0 THEN
    RETURN jsonb_build_object('outcome', 'refused', 'code', 'TEXT_DIFFERS', 'differs', to_jsonb(v_differ), 'copy', v_copy_j,
      'message', format('%s: the %s you pinned %s not the text board-sync copied at %s', v_issue, array_to_string(v_differ, ' and the '), CASE WHEN cardinality(v_differ) > 1 THEN 'are' ELSE 'is' END, v_copy.copied_at));
  END IF;
  -- 176: a decider not of operator kind approves only trusted text (SMD-5001);
  -- an operator's approval reads no provenance, as 174's never did.
  IF v_who.kind IS DISTINCT FROM 'operator' THEN
    v_class := ob1_text_class(v_issue, v_copy.title_sha256, v_copy.description_sha256);
    IF v_class->>'class' IS DISTINCT FROM 'trusted' THEN
      RETURN jsonb_build_object('outcome', 'refused', 'code', 'UNTRUSTED_TEXT', 'provenance', v_class, 'copy', v_copy_j,
        'message', format('%s: its text is %s (%s): only an operator key approves text that is not trusted', v_issue, v_class->>'class', v_class->>'why'));
    END IF;
  END IF;
  SELECT * INTO v_open FROM ticket_approvals a
   WHERE a.issue = v_issue AND a.decider_agent_id = v_who.agent_id AND a.closed_at IS NULL
   FOR UPDATE;
  IF v_open.id IS NOT NULL
     AND v_open.title_sha256 = v_copy.title_sha256 AND v_open.description_sha256 = v_copy.description_sha256
     AND v_open.policy IS NOT DISTINCT FROM v_policy AND v_open.reasons IS NOT DISTINCT FROM v_reasons
     AND v_open.decider_name = v_who.name AND v_open.decider_kind IS NOT DISTINCT FROM v_who.kind
     AND v_open.decider_declared = v_who.declared THEN
    RETURN jsonb_build_object('outcome', 'unchanged', 'approval', ob1_approval_json(v_open), 'replaced', NULL, 'copy', v_copy_j, 'provenance', v_class);
  END IF;
  -- Closed first, naming the row that replaces it (its id made here, as the
  -- guard admits one closing write): the partial unique index admits one open
  -- row per decider.
  v_new_id := gen_random_uuid();
  IF v_open.id IS NOT NULL THEN
    UPDATE ticket_approvals SET closed_at = clock_timestamp(), close_reason = 'replaced', closed_by = v_new_id WHERE id = v_open.id;
  END IF;
  INSERT INTO ticket_approvals (id, issue, title_sha256, description_sha256, text_copied_at, linear_updated_at, policy, reasons,
                                decider_name, decider_agent_id, decider_kind, decider_declared, approved_at)
  VALUES (v_new_id, v_issue, v_copy.title_sha256, v_copy.description_sha256, v_copy.copied_at, v_copy.linear_updated_at, v_policy, v_reasons,
          v_who.name, v_who.agent_id, v_who.kind, v_who.declared, clock_timestamp())
  RETURNING * INTO v_new;
  RETURN jsonb_build_object('outcome', 'approved', 'approval', ob1_approval_json(v_new),
    'replaced', CASE WHEN v_open.id IS NOT NULL THEN v_open.id END, 'copy', v_copy_j, 'provenance', v_class);
END;
$$;
COMMENT ON FUNCTION approve_ticket(text, text, text, text, text, jsonb) IS
  'A decider approves a ticket for the agent runner: the ticket''s title and description as board-sync copied them, hashed, with the policy and reasons given, stamped with the key from the envelope. Returns {outcome: approved | unchanged | refused, code, message, approval, replaced, copy, provenance: since 176 the text''s class (ob1_text_class''s answer) when the decider is not of operator kind, on an approval, an unchanged one and UNTRUSTED_TEXT; null for an operator''s}. Refused: a key with no agent id (APPROVAL_UNATTRIBUTED), an envelope not stating the write scope (READ_ONLY_KEY), one neither of operator kind nor a declared decider (NOT_A_DECIDER, with kind and agent_id), one whose agent holds no key not revoked (NO_ACTIVE_KEY), a ticket with no readable copy (NO_BOARD_COPY, with problem: the copy''s problem_code), a pinned hash the copy does not match (TEXT_DIFFERS, with differs), and since 176 a key not of operator kind approving text that is not trusted (UNTRUSTED_TEXT, with provenance). The same approval again is unchanged and writes nothing; another closes the decider''s open one as replaced. Raises on a malformed argument (22023), an envelope naming nobody (42501), above READ COMMITTED (0A000). Migration 174 / SMD-5000; 176 / SMD-5001.';

-- One approval as the read shows it: the row, whether it is live and why not,
-- whether its hashes match the brain's copy now, and since 176 the class of
-- the text it approved: an open approval whose decider is not of operator kind
-- is not live while that text is not trusted (untrusted_text). The kind
-- is the lower of the one stored on the approval and the one now, as a
-- provenance record's writer's is (review pass 3).
CREATE OR REPLACE FUNCTION ob1_approval_read(a ticket_approvals, p_title text, p_description text)
RETURNS jsonb
LANGUAGE sql
STABLE
AS $$
  SELECT ob1_approval_json(a) || jsonb_build_object(
    'live', n.why IS NULL,
    'not_live', to_jsonb(n.why),
    'matches_copy', CASE WHEN p_title IS NULL THEN NULL ELSE a.title_sha256 = p_title AND a.description_sha256 = p_description END,
    'text_class', n.cls->>'class',
    'text_unchecked', n.cls->'unchecked')
    FROM (SELECT CASE WHEN a.closed_at IS NOT NULL THEN ARRAY[a.close_reason]
                      ELSE NULLIF(ARRAY_REMOVE(COALESCE(ob1_approval_not_live(a.decider_agent_id), '{}'::text[])
                                    || CASE WHEN c.cls->>'class' IS DISTINCT FROM 'trusted' AND c.cls IS NOT NULL THEN 'untrusted_text' END, NULL), '{}') END AS why,
                 c.cls
            FROM (SELECT CASE WHEN a.closed_at IS NULL
                               AND ob1_text_writer_kind(a.decider_kind, ob1_registry_kind(a.decider_agent_id, NULL)) IS DISTINCT FROM 'operator'
                              THEN ob1_text_class(a.issue, a.title_sha256, a.description_sha256) END AS cls) c) n
$$;
COMMENT ON FUNCTION ob1_approval_read(ticket_approvals, text, text) IS
  'One approval as ticket_approvals shows it: ob1_approval_json''s fields, live (open, its agent a decider now and holding a key not revoked, and since 176 its text trusted unless the agent is of operator kind), not_live (replaced or withdrawn when closed, else ob1_approval_not_live''s reasons; null when live), matches_copy (both hashes equal the copy''s given; null with no copy), and since 176 text_class and text_unchecked (ob1_text_class''s word for the text approved and the commits and pull requests that class rests on, for the runner to check; both null when the approval is closed or its decider of operator kind), not_live gaining untrusted_text for an open approval whose decider is not of operator kind (here and above, the lower of the kind stored on the approval and the kind now) while that text is not trusted. Migration 174 / SMD-5000; 176 / SMD-5001.';
