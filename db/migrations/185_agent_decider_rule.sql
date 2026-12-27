-- =============================================================================
-- Migration 185: an agent decider approves only text an operator recorded,
--                none of it recorded by its own agent unless the operator
--                vouched for it (SMD-5605)
-- =============================================================================
--
-- WHY
--   Since 176 an agent decider approves a ticket only when its text is
--   trusted, and an agent's record makes a text trusted when every source it
--   cites is: an operator-trust thought, a ticket whose text is trusted, a
--   commit or a pull request for the runner to check. None of these has to
--   bear on the text. The security review of SMD-5001 PR 2 (OB1 PR 1192,
--   review pass 4) found two ways round 176's goal that no outside text
--   becomes the runner's instructions without the operator in between:
--   * LAUNDERING. An agent key manipulated by outside text files a ticket
--     from it, then records the ticket citing any operator-trust thought or
--     any vouched ticket, which any read key can list. The text is trusted,
--     with nothing left for the runner's GitHub check to check.
--   * SELF-APPROVAL. approve_ticket checked the class alone: an agent decider
--     could approve text whose trust rests on its own agent's records.
--   The maintainer decided (2026-12-22, SMD-5605): an agent decider's
--   approval counts only when an operator-kind key wrote an open record on
--   that exact text, and no counted record of it is by the decider's own
--   agent; refused at the write, and not live at the read once it stops
--   holding. A rule that an operator wrote a cited source would close
--   nothing: an operator-trust thought is an operator key's by definition.
--   Review pass 1 found the same two holes one level down, through a ticket
--   an operator's record cites, which 176 classes by its own records alone;
--   the maintainer decided (2026-12-22) that a cited ticket's text must pass
--   the same rule.
--
-- WHAT
--   1. THE RULE, ob1_agent_decider_rule(p_issue, p_title_sha256,
--      p_description_sha256, p_decider, p_class): for a text 176 classes
--      trusted by its sources, what an agent decider's approval of it breaks,
--      or NULL when nothing does. p_class is ob1_text_class's answer for that
--      text, which both callers read themselves and which the rule trusts.
--      Three words:
--      * `no_operator_record`: no open record of the text was written by a
--        key of operator kind (176's ob1_text_writer_kind, the lower of the
--        kind stored and the kind now) whose agent holds a key not revoked.
--        Its sources trusted, such a record is one the class counts: the
--        operator recorded the text. An agent's records alone, whatever they
--        cite, never make a text an agent decider may approve;
--      * `decider_recorded_text`: the decider's own agent (by agent id,
--        whatever its key) has an open record of the text, or wrote one that
--        176 would class outside and closed it itself, withdrawn or replaced
--        by its own later record (ob1_agent_decider_own_records; review pass
--        3, the maintainer's decision of 2026-12-23: otherwise it could clear
--        its own agent's finding that the text holds outside words, then
--        approve). Outside as 176 reads a record (review pass 4): a writer of
--        neither operator nor agent kind, an agent's record citing nothing,
--        or a source outside, a cited ticket by 176's class of it and by the
--        cited-ticket test below, all read now. The decider's agent holds a key not revoked whenever its
--        approval could count, so its open record is one the class counts.
--        A record of trusted sources it withdrew counts for nothing: it no
--        longer supports the text's trust (the maintainer's decision of
--        2026-12-22), so a decider whose agent withdrew such a record, or
--        never recorded the text, passes this word, and the operator's record
--        is what keeps outside text out; a record another agent's key
--        withdrew (only an operator key may) counts for nothing either;
--      * `cited_ticket_breaks_rule`: a ticket any counted open record of the
--        text cites (a writer holding a key not revoked, whoever it is) fails
--        the cited-ticket test for the same decider
--        (ob1_agent_decider_ticket_passes, one test for this word and for
--        the tickets the second word's closed records cite): no copy, or,
--        unless the operator vouched for it, no open record by an
--        operator-kind key whose agent holds a key not revoked, or one of the
--        decider's agent's that the second word counts, read one level down:
--        there a ticket its closed records cite counts as outside, as 176
--        reads a ticket a cited ticket cites, so a closed record citing even a
--        vouched ticket bars the decider through a ticket that cites its text,
--        though not as the text it approves. The text trusted by its sources,
--        each such ticket's text is trusted already, as 176 reads a cited
--        ticket's, one level down: so the test reads those records alone,
--        with no ticket classed again and no recursion (review pass 2: read
--        again for each cited ticket, the class doubled the cost of an
--        approvals listing an agent's records can make slow).
--      With them `records`, the ids of the decider's agent's records the
--      second word counts, the first 10 in the order written (176 keeps one
--      open record per text and writer; the closed ones may be more), and
--      `tickets`, the first 10 cited tickets that break the rule, in the
--      order their records were written.
--      NULL, the rule not read, when the text is not trusted (176's
--      untrusted_text says that) and when the operator vouched for it (176's
--      by `operator`): a vouch is the maintainer's word that they read the
--      text, and it stands whatever another record says, so no word applies.
--   2. approve_ticket (176's, carried whole with the rule added): a decider
--      not of operator kind whose text is trusted by its sources and breaks
--      the rule is refused AGENT_DECIDER_RULE, with `rules` (the words),
--      `records`, `tickets`, the class as `provenance` and the copy, and a
--      message naming each word. Asked after UNTRUSTED_TEXT, which refuses
--      a text not trusted first. An operator key approves any text, as
--      before, and reads no provenance.
--   3. ob1_approval_read (176's, carried whole with the rule added): an open
--      approval whose decider is not of operator kind (the lower of the kind
--      stored on it and the kind now, as 176 reads it) and whose text is
--      trusted by its sources gains the rule's words in not_live: an
--      operator's record withdrawn after the approval, a record by the
--      decider's agent made after it, or a cited ticket's text changed so it
--      breaks the rule, suspends the approval until the rule holds again.
--      Preflight's approvals row matches each body's call to the rule
--      exactly, so a later file that carries either body keeps that call's
--      text, or updates the row; since review pass 4 the row also fails
--      when either of the rule's two helpers is missing.
--
-- WHAT IT DOES NOT DO
--   It does not tie a source to the text it is cited for, or check that an
--   operator's record read the text: an operator-kind key is the maintainer's
--   by 176's rule, so an operator-kind session's record counts as theirs
--   (SMD-5643 asks for an explicit vouch, SMD-5644 for a thought's trust to
--   follow more than its key's kind). Each ticket an agent decider approves
--   now needs one operator record; SMD-5002 may widen that with a confirmer,
--   judged on measured runs. The runner counts operator approvals alone until
--   SMD-5002, so nothing it takes changes here.
--
-- PRIVILEGES
--   None new: the rule reads what 176's approve_ticket and ob1_approval_read
--   already read, ticket_text_provenance (the claims group's SELECT),
--   ob1_agent_keys (the server group's SELECT), ob1_agents through
--   ob1_registry_kind (the capture group's) and a cited ticket's copy
--   through ob1_approval_copy. PUBLIC's EXECUTE on the three new functions,
--   as on 174's and 176's.
--
-- SAFETY
--   Three new functions; two of 176's replaced, carried whole with the rule
--   added. No row changes, but an open approval a decider not of operator
--   kind gave before this file, on text trusted by its sources, reads not
--   live once it is applied unless the rule holds for it; the operator's own
--   approval of the ticket is live meanwhile. Stable and canary declare no
--   agent decider. A server from before this file reading a brain at it
--   fails the approvals read once an approval carries one of the rule's
--   words, as one before 176 did on untrusted_text: the server and the
--   schema move together, as the documented upgrade moves them (review pass
--   4). MINOR under MAINTAINING.md's versioning. test-schema
--   [168], test-upgrade [20di].
--
-- Prerequisites
--   115 (ob1_work_claim_issue), 174 (ticket_approvals and approve_ticket's
--   helpers), 176 (ticket_text_provenance, ob1_text_class,
--   ob1_text_source_class, ob1_text_writer_kind). Applied by
--   `bun db/migrate.ts`. Re-applied: the functions replaced as they were.
-- =============================================================================

DO $qc$
DECLARE
  v_need text[][] := ARRAY[
    ARRAY['ob1_text_class(text, text, text, integer)', '176 (ob1_text_class)'],
    ARRAY['ob1_text_writer_kind(text, text)', '176 (ob1_text_writer_kind)'],
    ARRAY['ob1_text_source_class(text, text, integer)', '176 (ob1_text_source_class)'],
    ARRAY['ob1_work_claim_issue(text)', '115 (ob1_work_claim_issue)'],
    ARRAY['ob1_approval_actor(jsonb, text)', '174 (ob1_approval_actor)'],
    ARRAY['ob1_approval_copy(text)', '174 (ob1_approval_copy)'],
    ARRAY['ob1_approval_begin(text, text)', '174 (ob1_approval_begin)'],
    ARRAY['ob1_approval_not_live(uuid)', '174 (ob1_approval_not_live)'],
    ARRAY['ob1_approval_json(ticket_approvals)', '174 (ob1_approval_json)']];
  i int;
BEGIN
  IF to_regclass('ticket_text_provenance') IS NULL OR to_regclass('ticket_approvals') IS NULL THEN
    RAISE EXCEPTION USING
      MESSAGE = 'migration 185 needs 176 (ticket_text_provenance) and 174 (ticket_approvals); this schema lacks them',
      HINT = 'The ledger records the migrations but the schema is older. Re-apply every migration in one transaction: cd db && bun migrate.ts --url <url> --reapply',
      ERRCODE = 'invalid_schema_definition';
  END IF;
  FOR i IN 1 .. array_length(v_need, 1) LOOP
    IF to_regprocedure(v_need[i][1]) IS NULL THEN
      RAISE EXCEPTION USING
        MESSAGE = format('migration 185 needs %s; this schema lacks it', v_need[i][2]),
        HINT = 'The ledger records the migrations but the schema is older. Re-apply every migration in one transaction: cd db && bun migrate.ts --url <url> --reapply',
        ERRCODE = 'invalid_schema_definition';
    END IF;
  END LOOP;
END
$qc$;

-- ---------------------------------------------------------------------------
-- The rule
-- ---------------------------------------------------------------------------

-- Whether a ticket a text cites passes the agent decider's rule for this
-- decider, its copied text read: one the operator vouched for (the vouch 176
-- reads: citing nothing, by an operator-kind key whose agent holds a key not
-- revoked) passes; else it needs an open record by such a key, and none of
-- the decider's agent's that ob1_agent_decider_own_records counts, read
-- nested (a ticket its closed records cite counts as outside, as 176 reads a
-- ticket one level down). It reads no class: an open record's ticket is
-- trusted already, the caller's text trusted by its sources; a closed
-- record's ticket is read by this test alone (review pass 4). No copy, or a
-- key 115 does not read, fails: fail closed.
CREATE OR REPLACE FUNCTION ob1_agent_decider_ticket_passes(p_ticket text, p_decider uuid)
RETURNS boolean
LANGUAGE plpgsql
STABLE
AS $$
DECLARE
  v_key  text;
  v_copy record;
BEGIN
  BEGIN
    v_key := ob1_work_claim_issue(p_ticket);
  EXCEPTION WHEN invalid_parameter_value THEN
    RETURN false;
  END;
  SELECT * INTO v_copy FROM ob1_approval_copy(v_key);
  IF NOT v_copy.present THEN
    RETURN false;
  END IF;
  RETURN EXISTS (
           SELECT 1 FROM ticket_text_provenance q
            WHERE q.issue = v_key AND q.title_sha256 = v_copy.title_sha256 AND q.description_sha256 = v_copy.description_sha256
              AND q.closed_at IS NULL AND jsonb_array_length(q.sources) = 0
              AND ob1_text_writer_kind(q.writer_kind, ob1_registry_kind(q.writer_agent_id, NULL)) = 'operator'
              AND EXISTS (SELECT 1 FROM ob1_agent_keys k WHERE k.canonical_agent_id = q.writer_agent_id AND k.revoked_at IS NULL))
      OR (EXISTS (
            SELECT 1 FROM ticket_text_provenance q
             WHERE q.issue = v_key AND q.title_sha256 = v_copy.title_sha256 AND q.description_sha256 = v_copy.description_sha256
               AND q.closed_at IS NULL
               AND ob1_text_writer_kind(q.writer_kind, ob1_registry_kind(q.writer_agent_id, NULL)) = 'operator'
               AND EXISTS (SELECT 1 FROM ob1_agent_keys k WHERE k.canonical_agent_id = q.writer_agent_id AND k.revoked_at IS NULL))
          AND NOT EXISTS (SELECT 1 FROM ob1_agent_decider_own_records(v_key, v_copy.title_sha256, v_copy.description_sha256, p_decider, true)));
END;
$$;
COMMENT ON FUNCTION ob1_agent_decider_ticket_passes(text, uuid) IS
  'Whether a ticket a text cites passes the agent decider''s rule for p_decider (SMD-5605), its copied text read: vouched for by the operator; or an open record by an operator-kind key holding a key not revoked, and none of p_decider''s agent''s that ob1_agent_decider_own_records counts (read nested). No copy, or a malformed key, is false. Migration 185 / SMD-5605.';

-- The decider's agent's records of one text that bar it from approving: its
-- open record, and each record of the text it wrote and closed itself, by
-- withdrawing it or replacing it with another of its own, that 176 would class
-- outside (review pass 3, the maintainer's decision of 2026-12-23: withdrawing
-- its own agent's finding that the text holds outside words, then approving,
-- cleared a taint the decider's agent had found). Outside as a record, as
-- ob1_text_class reads one (review pass 4): its writer's kind, the lower of the
-- kind stored and the kind now, neither operator nor agent; an agent's record
-- citing nothing; or a source outside, a ticket by 176's class of it and by
-- the cited-ticket test (ob1_agent_decider_ticket_passes), read now, or,
-- nested, every ticket (one level down, as 176). A record another agent's key withdrew (only an
-- operator key may) is not the decider's to clear and counts for nothing.
CREATE OR REPLACE FUNCTION ob1_agent_decider_own_records(p_issue text, p_title_sha256 text, p_description_sha256 text, p_decider uuid, p_nested boolean)
RETURNS TABLE (id uuid, seq bigint)
LANGUAGE sql
STABLE
AS $$
  SELECT p.id, p.seq FROM ticket_text_provenance p
   WHERE p.issue = p_issue AND p.title_sha256 = p_title_sha256 AND p.description_sha256 = p_description_sha256
     AND p.writer_agent_id = p_decider
     AND (p.closed_at IS NULL
          OR ((p.close_reason = 'replaced' OR (p.close_reason = 'withdrawn' AND p.withdrawn_by_agent_id = p_decider))
              AND (COALESCE(ob1_text_writer_kind(p.writer_kind, ob1_registry_kind(p.writer_agent_id, NULL)), '') NOT IN ('operator', 'agent')
                   OR (jsonb_array_length(p.sources) = 0 AND ob1_text_writer_kind(p.writer_kind, ob1_registry_kind(p.writer_agent_id, NULL)) = 'agent')
                   OR EXISTS (SELECT 1 FROM jsonb_array_elements(p.sources) AS s
                               WHERE CASE WHEN s->>'kind' = 'ticket'
                                          -- 176's class of the cited ticket, as it reads one an open record cites,
                                          -- and the cited-ticket test beside it (the tidy read: a ticket an operator
                                          -- recorded and a worker's outside record taints passed the test alone)
                                          THEN p_nested OR ob1_text_source_class('ticket', s->>'ref', 1)->>'class' IS DISTINCT FROM 'trusted'
                                               OR NOT ob1_agent_decider_ticket_passes(s->>'ref', p_decider)
                                          ELSE ob1_text_source_class(s->>'kind', s->>'ref', 0)->>'class' = 'outside' END))))
$$;
COMMENT ON FUNCTION ob1_agent_decider_own_records(text, text, text, uuid, boolean) IS
  'The decider''s agent''s records of one text of a ticket that bar it from approving it (SMD-5605): its open record, and each record of the text it wrote and closed itself, withdrawn by its own agent or replaced by its own later record (review pass 3, the maintainer''s decision of 2026-12-23), that 176 would class outside as a record (review pass 4): its writer''s kind, the lower of the kind stored and the kind now, neither operator nor agent; an agent''s record citing nothing; or a source ob1_text_source_class classes outside, a ticket by that class of it (176''s, one level down) and by ob1_agent_decider_ticket_passes, read now, or, with p_nested, every ticket. A record another agent''s key withdrew counts for nothing. Read by ob1_agent_decider_rule for the text, and nested for each ticket it cites. Migration 185 / SMD-5605.';

-- What an agent decider's approval of a text trusted by its sources breaks:
-- {rules, records, tickets}, or NULL when nothing does, the text is not
-- trusted, or the operator vouched for it. The caller passes the text's class
-- as ob1_text_class read it, so the class is read once. A cited ticket is not
-- classed again: the text trusted by its sources, each ticket a counted record
-- cites is trusted at 176's depth already, in the read's one snapshot. In
-- approve_ticket, the class and the rule are two statements; a cited
-- ticket's records changed between them are read again by the approvals' read,
-- which reclasses, so an approval written then reads not live at once.
CREATE OR REPLACE FUNCTION ob1_agent_decider_rule(p_issue text, p_title_sha256 text, p_description_sha256 text, p_decider uuid, p_class jsonb)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
AS $$
DECLARE
  -- ob1:agent-decider-rule
  v_rules   text[] := '{}';
  v_own     jsonb;
  v_tickets jsonb := '[]'::jsonb;
  v_key     text;
BEGIN
  IF p_class->>'class' IS DISTINCT FROM 'trusted' OR p_class->>'by' IS DISTINCT FROM 'sources' THEN
    RETURN NULL;
  END IF;
  IF NOT EXISTS (
      SELECT 1 FROM ticket_text_provenance p
       WHERE p.issue = p_issue AND p.title_sha256 = p_title_sha256 AND p.description_sha256 = p_description_sha256
         AND p.closed_at IS NULL
         AND ob1_text_writer_kind(p.writer_kind, ob1_registry_kind(p.writer_agent_id, NULL)) = 'operator'
         AND EXISTS (SELECT 1 FROM ob1_agent_keys k WHERE k.canonical_agent_id = p.writer_agent_id AND k.revoked_at IS NULL)) THEN
    v_rules := v_rules || 'no_operator_record'::text;
  END IF;
  SELECT COALESCE(jsonb_agg(o.id ORDER BY o.seq), '[]'::jsonb) INTO v_own
    FROM (SELECT * FROM ob1_agent_decider_own_records(p_issue, p_title_sha256, p_description_sha256, p_decider, false) ORDER BY seq LIMIT 10) o;
  IF jsonb_array_length(v_own) > 0 THEN
    v_rules := v_rules || 'decider_recorded_text'::text;
  END IF;
  -- The tickets the counted records cite, each once, in the order first cited:
  -- the records 176's class counts, a writer holding a key not revoked, and
  -- ob1_work_claim_issue's spelling of the key, as ob1_text_source_class's.
  FOR v_key IN
    SELECT t.k FROM (
      SELECT ob1_work_claim_issue(s->>'ref') AS k, min(p.seq) AS first
        FROM ticket_text_provenance p, jsonb_array_elements(p.sources) AS s
       WHERE p.issue = p_issue AND p.title_sha256 = p_title_sha256 AND p.description_sha256 = p_description_sha256
         AND p.closed_at IS NULL AND s->>'kind' = 'ticket'
         AND EXISTS (SELECT 1 FROM ob1_agent_keys k WHERE k.canonical_agent_id = p.writer_agent_id AND k.revoked_at IS NULL)
       GROUP BY 1) t
     ORDER BY t.first, t.k
  LOOP
    -- The cited-ticket test, one helper with the closed records' (fail closed:
    -- no copy breaks the rule).
    IF NOT ob1_agent_decider_ticket_passes(v_key, p_decider) THEN
      v_tickets := v_tickets || to_jsonb(v_key);
      EXIT WHEN jsonb_array_length(v_tickets) >= 10;
    END IF;
  END LOOP;
  IF jsonb_array_length(v_tickets) > 0 THEN
    v_rules := v_rules || 'cited_ticket_breaks_rule'::text;
  END IF;
  IF cardinality(v_rules) = 0 THEN
    RETURN NULL;
  END IF;
  RETURN jsonb_build_object('rules', to_jsonb(v_rules), 'records', v_own, 'tickets', v_tickets);
END;
$$;
COMMENT ON FUNCTION ob1_agent_decider_rule(text, text, text, uuid, jsonb) IS
  'What an agent decider''s approval of one text of a ticket breaks (SMD-5605, the maintainer''s decisions of 2026-12-22), given the text''s class as ob1_text_class read it, which it trusts: for a text trusted by its sources, {rules, records, tickets}, rules holding no_operator_record when no open record of the text was written by a key of operator kind (ob1_text_writer_kind) whose agent holds a key not revoked, decider_recorded_text when the decider''s own agent (p_decider) has an open record of it, or closed one itself that 176 would class outside (ob1_agent_decider_own_records), and cited_ticket_breaks_rule when a ticket any counted open record cites has copied text that breaks this rule for the same decider (no copy; or, not vouched for by the operator, no open record by an operator-kind key holding a key not revoked, or one of the decider''s agent''s that the second word counts), read from those records alone, since the text''s class has read each such ticket trusted; records the ids of the decider''s agent''s records that word counts, the first 10, tickets the first 10 cited tickets breaking it; NULL when it breaks none, when the text is not trusted, and when the operator vouched for it (by operator). A record withdrawn counts for nothing here unless the decider''s agent wrote it, 176 would class it outside, and that agent closed it itself. Migration 185 / SMD-5605.';

-- ---------------------------------------------------------------------------
-- 176's approval, held to the rule (carried whole, the rule added)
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
  v_rule    jsonb;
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
    -- 185: and, unless the operator vouched for it, only text an
    -- operator-kind key recorded, none of it recorded by the decider's own
    -- agent, and citing no ticket whose text breaks either (SMD-5605).
    v_rule := ob1_agent_decider_rule(v_issue, v_copy.title_sha256, v_copy.description_sha256, v_who.agent_id, v_class);
    IF v_rule IS NOT NULL THEN
      RETURN jsonb_build_object('outcome', 'refused', 'code', 'AGENT_DECIDER_RULE', 'rules', v_rule->'rules', 'records', v_rule->'records',
        'tickets', v_rule->'tickets', 'provenance', v_class, 'copy', v_copy_j,
        'message', format('%s: its text is trusted by its sources, but %s. Unless the operator vouched for it, an agent decider approves only text an operator key recorded with its sources, none of it recorded by its own agent, and citing no ticket whose text breaks either', v_issue,
          array_to_string(ARRAY_REMOVE(ARRAY[
            CASE WHEN v_rule->'rules' ? 'no_operator_record' THEN 'no operator key has recorded it' END,
            CASE WHEN v_rule->'rules' ? 'decider_recorded_text' THEN format('your agent recorded it (%s)', (SELECT string_agg(x, ', ') FROM jsonb_array_elements_text(v_rule->'records') AS x)) END,
            CASE WHEN v_rule->'rules' ? 'cited_ticket_breaks_rule' THEN format('a ticket it cites breaks the rule (%s)', (SELECT string_agg(x, ', ') FROM jsonb_array_elements_text(v_rule->'tickets') AS x)) END], NULL), ', and ')));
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
  'A decider approves a ticket for the agent runner: the ticket''s title and description as board-sync copied them, hashed, with the policy and reasons given, stamped with the key from the envelope. Returns {outcome: approved | unchanged | refused, code, message, approval, replaced, copy, provenance: since 176 the text''s class (ob1_text_class''s answer) when the decider is not of operator kind, on an approval, an unchanged one, UNTRUSTED_TEXT and since 185 AGENT_DECIDER_RULE; null for an operator''s}. Refused: a key with no agent id (APPROVAL_UNATTRIBUTED), an envelope not stating the write scope (READ_ONLY_KEY), one neither of operator kind nor a declared decider (NOT_A_DECIDER, with kind and agent_id), one whose agent holds no key not revoked (NO_ACTIVE_KEY), a ticket with no readable copy (NO_BOARD_COPY, with problem: the copy''s problem_code), a pinned hash the copy does not match (TEXT_DIFFERS, with differs), since 176 a key not of operator kind approving text that is not trusted (UNTRUSTED_TEXT, with provenance), and since 185 one approving text trusted by its sources that breaks ob1_agent_decider_rule (AGENT_DECIDER_RULE, with rules, records, tickets and provenance): no open record of the text by an operator-kind key, one by the decider''s own agent, or a cited ticket whose text breaks the rule. The same approval again is unchanged and writes nothing; another closes the decider''s open one as replaced. Raises on a malformed argument (22023), an envelope naming nobody (42501), above READ COMMITTED (0A000). Migration 174 / SMD-5000; 176 / SMD-5001; 185 / SMD-5605.';

-- One approval as the read shows it: the row, whether it is live and why not,
-- whether its hashes match the brain's copy now, and since 176 the class of
-- the text it approved: an open approval whose decider is not of operator kind
-- is not live while that text is not trusted (untrusted_text). The kind
-- is the lower of the one stored on the approval and the one now, as a
-- provenance record's writer's is (review pass 3). Since 185, one whose text
-- is trusted by its sources is not live while it breaks the agent decider's
-- rule (ob1_agent_decider_rule's words). Each subquery is fenced (OFFSET 0):
-- unfenced, the planner pulled them up and copied the class into each use, so
-- 176's body read it 4 times an approval and 185's 6, the rule twice; fenced,
-- the class is read once and the rule once (review pass 2: an approvals
-- listing an agent's records can make slow, past the runner's 20 s a page).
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
                                    || CASE WHEN c.cls->>'class' IS DISTINCT FROM 'trusted' AND c.cls IS NOT NULL THEN 'untrusted_text' END, NULL)
                                  || ARRAY(SELECT jsonb_array_elements_text(ob1_agent_decider_rule(a.issue, a.title_sha256, a.description_sha256, a.decider_agent_id, c.cls)->'rules')), '{}') END AS why,
                 c.cls
            FROM (SELECT CASE WHEN a.closed_at IS NULL
                               AND ob1_text_writer_kind(a.decider_kind, ob1_registry_kind(a.decider_agent_id, NULL)) IS DISTINCT FROM 'operator'
                              THEN ob1_text_class(a.issue, a.title_sha256, a.description_sha256) END AS cls OFFSET 0) c OFFSET 0) n
$$;
COMMENT ON FUNCTION ob1_approval_read(ticket_approvals, text, text) IS
  'One approval as ticket_approvals shows it: ob1_approval_json''s fields, live (open, its agent a decider now and holding a key not revoked, and since 176 its text trusted unless the agent is of operator kind, and since 185, for text trusted by its sources, the agent decider''s rule held), not_live (replaced or withdrawn when closed, else ob1_approval_not_live''s reasons; null when live), matches_copy (both hashes equal the copy''s given; null with no copy), and since 176 text_class and text_unchecked (ob1_text_class''s word for the text approved and the commits and pull requests that class rests on, for the runner to check; both null when the approval is closed or its decider of operator kind), not_live gaining untrusted_text for an open approval whose decider is not of operator kind (here and above, the lower of the kind stored on the approval and the kind now) while that text is not trusted, and since 185 ob1_agent_decider_rule''s words (no_operator_record, decider_recorded_text, cited_ticket_breaks_rule) for one whose text is trusted by its sources and breaks the rule. Migration 174 / SMD-5000; 176 / SMD-5001; 185 / SMD-5605.';
