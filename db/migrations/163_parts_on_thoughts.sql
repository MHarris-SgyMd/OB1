-- =============================================================================
-- Migration 163: the settled parts that stand on a thought — settled_parts_on,
--                the accepted parts whose statement a thought still says, each
--                with the thought that shows it, and the index it reads
--                (SMD-4446 PR 3c)
-- =============================================================================
--
-- WHY
--   A reviewer's accept of a settled part (151) says a statement in one
--   thought no longer holds, or is done, while the thought stands. Nothing
--   that reads the thought says so: fetch and search give its text as if
--   every statement in it held. The listing (162) is a reviewer's queue, by
--   status and time; no read asks "which parts stand on these thoughts".
--
-- WHAT
--   1. settled_parts_accepted_holder_idx on (holder_id), for accepted rows
--      alone: a read asks by the thoughts it returns, a page of them at a
--      time, and only an accepted part shows. The decided rows only grow, so
--      the index holds the accepted ones and is read by holder. Measured on
--      30,000 parts over 3,000 thoughts of about 1,100 characters, 14,000 of
--      them accepted, four or five standing on each thought (medians of
--      seven): a page of ten thoughts takes 1.8 ms through it and 4.2 ms
--      without, and a page of ten that hold none, which is most pages, 0.13 ms
--      against 2.6 ms, the whole table read each time. Two hundred thoughts
--      take 33 ms, and one, as fetch asks, 0.4 ms. (With the word-edge rule
--      of PR 3a-1's review pass 1, and before this file's own review pass 1
--      reshaped the read, the two points of item 2 that say a holder is read
--      once and the statement planned once a connection: the plain substring
--      it replaced read 1.6 ms, 28 ms and 0.33 ms on the same run.) While
--      the table's statistics predate its accepted rows, the read goes
--      through 162's listing index on the status and filters on the holder
--      instead, so each call reads every accepted row. Review pass 3
--      measured it on PostgreSQL 16 at the shape above, every part pending
--      when the table was last analysed and 2,900 accepted since: 511
--      buffers for one thought, whether it holds parts or none, against 4
--      and 2 through this index once the table is analysed. Autoanalyze
--      ends it, and by default it waits for 50 rows and a tenth of the
--      table to change (3,050 here), so a call can read about a tenth of
--      the table before it does; an ANALYZE of settled_parts ends it at
--      once. (The second code review saw the plan on PostgreSQL 17, and
--      this header said autoanalyze ends it, with no bound.) SMD-4643.
--   2. settled_parts_on(p_ids, p_per) returns, for each thought of p_ids that
--      holds one, the accepted parts that STAND on it, the first p_per of each
--      thought (3 by default, 1 to 50) with how many stand on it in all.
--      * A part stands on its holder while the holder's text says the
--        statement (162's ob1_part_quote_place). A text that has not moved
--        since the part was judged is not judged again: the pass found the
--        statement there by its own rule. One that has moved is asked for
--        whole words, no letter or digit on either side of the statement
--        (ob1_quote_place, by the database's classes). Review pass 3: every
--        holder was asked for whole words, and where the database's classes
--        are not the pass's an accepted part did not show on a thought
--        nobody had edited (PR 3a-1's third review found it in the listing:
--        a Thai statement after a vowel sign, one beside a circled letter).
--        Text and statement are read as a part's
--        identity reads a statement: case, runs of white space and white
--        space at either end folded (016's fold, which 151's one-statement
--        index applies, as 162's listing reads a quote). A statement edited
--        out of its thought is on no read, and so is one an edit ran on into
--        a letter or digit ("The count is 5" in "the count is 52"): the
--        thought no longer says it. (But for an end 162's helper does not
--        ask beside, which it knows by the statement's one character there:
--        an emphasis mark at either end, an opening bracket first, a closing
--        parenthesis last, a link's or not. "the cost (est.)" run on into
--        "(est.)imated" is still said. Review pass 5; SMD-4529.) The part's
--        row stays, and the listing
--        shows it with its text marked as moved. A mark is a boundary: a
--        number or word an edit continued past one ("$5" in "$5.50", "open"
--        in "open-ended") is still said, and the part still shown, with
--        holder_edited true (review pass 2; SMD-4638 is the rule for those).
--      * Standing is read from the words at each read: nothing acts on an
--        accepted part when its text moves. A statement that left the text
--        and is in it again (a ticket's row back at the status it had, or
--        the same words on another line) is shown settled again, by the
--        judgement made before it left. What an edit does to a decided part
--        is 151's open question, for the surface that decides one (PR 3b).
--      * No part is read against another. Where the words that show a part
--        are themselves an accepted settled statement of their own thought
--        (N's words settle O's statement, and a third thought's settle N's
--        words: a fact that changed twice), the first part still shows,
--        every flag clean. shown_by_in_text says the other thought's text
--        holds the words, not that they still hold. A second case of that
--        open question, for the same surface (review pass 3).
--      * A part is one pair's judgement, and the read counts parts: a
--        statement that several later thoughts each show settled is a row
--        for each, in `total` and among the first p_per alike.
--      * What is looked for is the run the pass stored. The pass takes an
--        emphasis mark or a link's bracket at a run's edge in with the run
--        (ownWords), so a run can begin or end on a mark that stands against
--        a letter (`_max is 3` from `x_max is 3`). 162's helper does not ask
--        what stands beside such an end (PR 3a-1's review pass 2), so the
--        part is found. Two runs the pass can take were found by no read,
--        though their thought never moved: one cut where the pass stops
--        reading, at 6,000 characters, and one beside a letter outside the
--        Basic Multilingual Plane (SMD-4623). Both are found now, on a text
--        that has not moved; on one that has, the database's rule still
--        differs from the pass's there. SMD-4529 replaces that search.
--      * Each row is the part's own words (the statement, the words that show
--        it, the writer's word and its group), the OTHER thought of the pair,
--        which holds those words (its id, which of the pair it is, capture
--        time, trust and first 500 characters, the length the reads title a
--        thought from), when the part was judged and accepted, whether the
--        holder's text has moved since the part was judged, and whether the
--        other thought's text still holds the words that show it.
--      * Parts of one thought come in the order its text says them: `place`
--        is where the folded text first says the folded statement, from 1,
--        one scale for every part of a thought. It orders them and is no
--        offset into the text as written, since the fold shortens each run
--        of white space before it; nor one into 016's fold, which trims
--        the text's ends where this read's fold of a whole text does not, so
--        a thought that opens on white space counts from that space (review
--        pass 6: one scale either way, and no surface gives the number).
--        Ties by the part's id. (PR 3c-1's review
--        pass 1: a part found as written was placed by its offset in the
--        text and one found through the fold by its offset in the folded
--        text, so an edit of capitals inside one statement could put it
--        before the statement the text says first.)
--      * `total` is how many accepted parts stand on that thought, so a
--        reader shown p_per knows how many more there are. Nothing lists
--        the rest of one thought's yet: p_per admits 50, the read has no
--        cursor and the listing (162) takes no thought (review pass 3;
--        SMD-4685).
--      * A holder's text is folded for the places and fingerprinted once a
--        read, however many parts it holds, and the other thought's text is
--        read for the rows returned alone (review pass 1: both were
--        done for each part, before the cut). Measured in turn with the body
--        it replaced, on the same machine and hour: a page of ten took 0.8
--        times as long and two hundred 0.7 times, one thought and a page
--        that holds none the same. What the cut does not bound (review pass
--        2, SMD-4643): the fingerprint is 016's function, which folds the
--        holder's text once more; every accepted part of a holder is placed
--        before the first p_per are kept; and an other thought whose text no
--        longer holds the words as written is folded for each row returned,
--        and since review pass 3 fingerprinted too, to tell whether it has
--        moved, rows that quote one thought sharing nothing.
--      * The function sets plan_cache_mode to force_generic_plan for itself:
--        its statement is planned once a connection. Left to the session, a
--        connection whose first calls ask one thought, as fetch does, plans
--        it again at every call for good, the one-id plan's estimate being
--        under the generic one's (review pass 1). On PostgreSQL 16 at
--        the shape above, 2,000 calls in one session, five runs in turn on a
--        busy machine: a thought that holds none cost 0.09 to 0.22 ms a call
--        against 0.014 to 0.020, seven to eleven times, and one that holds
--        parts 0.22 to 0.55 against 0.17 to 0.23, 1.2 to 2.4 times. At ten,
--        fifty, two hundred and a thousand thoughts the two forms run alike
--        (0.99 to 1.05 times in one session), each through the index above.
--        068 sets the other mode on its functions, for statements that are
--        better planned with their keys.
--      * The holders are read by their keys, as an array (review pass 4).
--        Asked as IN (SELECT …), the one plan that setting keeps was a hash
--        semi-join over every thought, wherever the heap was small beside
--        the parts expected. On PostgreSQL 16, 600 thoughts of about 1,100
--        characters, five accepted parts on every other one and both tables
--        analysed: a read of one holder took 122 buffers, against 25 this
--        way; with twenty parts each, 221 against 84. The fourth code review
--        found it on PostgreSQL 17, and put the turn at a brain of about
--        1,000 thoughts with three parts a holder and 5,700 with twenty
--        (its own figures, not run again).
--      * It waits at most 200 ms for a lock, 098's bound and for 098's
--        reason: fetch reads settled_parts through this, a table it never
--        read before. A lock not granted by then fails the call with 55P03,
--        which the servers' reads take as parts not read. Review pass 4, on
--        PostgreSQL 16 with ACCESS EXCLUSIVE held on settled_parts: without
--        the bound a read was still waiting after 3 s, and with it was
--        refused at 201 ms. The claimed, relations and priority labels have
--        no bound yet (SMD-4699).
--      * The fold is written out four times in the body (the holder's text,
--        the statement, the other thought's text and the words that show the
--        part), while 016's content_fingerprint_of says whether a text has
--        moved. The two are one rule. A later file that changes what that
--        function folds redefines this read with it: test-schema [148] reads
--        the function's source and its last definer, and fails until then
--        (review pass 4; [147] holds 162's listing the same way).
--      A pending, stale or rejected part is on no read: until a reviewer
--      accepts it, it is a proposal (docs/subject-anchored-claims.md, row 10).
--      Nothing here ranks, demotes or supersedes a thought (row 8).
--
-- WHO READS
--   No grant changes. The function is SECURITY INVOKER: it reads settled_parts
--   and thoughts as the caller. The server group (db/config.mjs) holds SELECT
--   on settled_parts since 151 and the capture group on thoughts. A role
--   without the first is refused (42501), and the servers' reads then carry no
--   part and say the parts were not read. EXECUTE on a new function is
--   PUBLIC's by default.
--
-- SAFETY
--   One index and one function. The index build reads every row of
--   settled_parts once under a SHARE lock on the table: a
--   record_settled_part that arrives meanwhile waits for it while holding the
--   supersession advisory lock, so a decision, a rebuild, a delete and a
--   forget wait with it for as long as the build takes (162's note; 151's
--   review measured that queue). The table holds tens of rows on the dogfood
--   brains, none of them accepted; a brain holding millions applies this file
--   in a quiet hour. Nothing else runs at apply time, and no row is written.
--   Nothing called the function before this file, so there is no older form
--   to drop. MINOR under MAINTAINING.md's versioning: a new function, and with
--   it a new field on a read. test-schema [148], test-upgrade [20cz].
--
-- Prerequisites
--   016 (content_fingerprint_of), 151 (settled_parts) and 162
--   (ob1_quote_place: where a text says a quote as whole words; and
--   ob1_part_quote_place: where a part's quote stands in its thought's text,
--   which the listing asks too). Applied by `bun db/migrate.ts`.
--   Re-applied, the index is kept and the function replaced as it was.
-- =============================================================================

-- Refused up front, by name, on a schema the ledger records but does not hold
-- (052's shape). plpgsql resolves what a body reads only at its first call, so
-- a missing table or column would otherwise make a read that fails when called
-- rather than a file refused here.
DO $qc$
DECLARE
  v_missing text;
BEGIN
  SELECT string_agg(name, ', ' ORDER BY ord) INTO v_missing FROM (
    SELECT p.name, p.ord FROM (VALUES
        (1, 'content_fingerprint_of(text)', to_regprocedure('content_fingerprint_of(text)') IS NULL),
        (2, 'ob1_quote_place(text, text)', to_regprocedure('ob1_quote_place(text, text)') IS NULL),
        (3, 'ob1_part_quote_place(text, text, boolean)', to_regprocedure('ob1_part_quote_place(text, text, boolean)') IS NULL),
        (4, 'settled_parts', to_regclass('settled_parts') IS NULL)
      ) AS p(ord, name, missing)
     WHERE p.missing
    UNION ALL
    SELECT c.tbl || '.' || c.col, 10 + c.ord
      FROM (VALUES
        (1, 'settled_parts', 'holder'), (2, 'settled_parts', 'holder_id'), (3, 'settled_parts', 'word_group'),
        (4, 'settled_parts', 'older_fingerprint'), (5, 'settled_parts', 'newer_fingerprint'),
        (6, 'settled_parts', 'judged_at'), (7, 'settled_parts', 'reviewed_at'), (8, 'thoughts', 'metadata')
      ) AS c(ord, tbl, col)
     WHERE NOT EXISTS (SELECT 1 FROM information_schema.columns i
                        WHERE i.table_schema = current_schema() AND i.table_name = c.tbl AND i.column_name = c.col)
  ) m;
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION USING
      MESSAGE = 'migration 163 needs 016, 151 and 162; this schema lacks ' || v_missing,
      -- ASCII only: Bun's client hands a HINT holding a non-ASCII character back mis-decoded (030's fourth review pass).
      HINT = 'The ledger records the migrations but the schema is older (adopted with --baseline?). Re-apply every migration in one transaction: cd db && bun migrate.ts --url <url> --reapply',
      ERRCODE = 'invalid_schema_definition';
  END IF;
END
$qc$;

-- ---------------------------------------------------------------------------
-- 1. The read's index: the accepted parts, by the thought that holds the
--    statement
-- ---------------------------------------------------------------------------
-- holder_id is 151's generated column: the older or the newer thought, as the
-- row's holder says. Accepted rows alone: a read shows no other, and a queue
-- of pending parts is no part of what a page of thoughts asks.
CREATE INDEX IF NOT EXISTS settled_parts_accepted_holder_idx
  ON settled_parts (holder_id) WHERE status = 'accepted';

-- ---------------------------------------------------------------------------
-- 2. settled_parts_on — the accepted parts that stand on each of a set of
--    thoughts, in the order each thought's text says them
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION settled_parts_on(
  p_ids uuid[],
  p_per int DEFAULT 3
)
RETURNS TABLE (
  holder_id        uuid,
  id               uuid,
  statement        text,
  shown_by         text,
  word             text,
  word_group       text,
  other_is         text,
  other_id         uuid,
  other_created_at timestamptz,
  other_trust      text,
  other_head       text,
  judged_at        timestamptz,
  accepted_at      timestamptz,
  holder_edited    boolean,
  shown_by_in_text boolean,
  place            int,
  total            int
)
LANGUAGE plpgsql
STABLE
-- Planned once a connection; and a lock held elsewhere costs a read 200 ms
-- and its label, never the hold (098's bound).
SET plan_cache_mode = force_generic_plan
SET lock_timeout = '200ms'
AS $$
-- The OUT columns share names with settled_parts' own (id, statement, word, …):
-- a bare name in the query below is the table's column, never the OUT variable.
#variable_conflict use_column
DECLARE
  v_per int := LEAST(GREATEST(COALESCE(p_per, 3), 1), 50);
BEGIN
  RETURN QUERY
  -- ob1:parts-on-a-thought — a CONTRACT SENTINEL, not prose (the 014
  -- convention), read by db/test-schema.ts. The accepted parts whose holder is
  -- asked for, through this file's index: a read asks by the page of thoughts
  -- it returns, and the decided rows of the table only grow.
  WITH mine AS MATERIALIZED (
    SELECT s.id, s.holder_id, s.holder, s.older_id, s.newer_id, s.statement, s.shown_by, s.word, s.word_group,
           s.older_fingerprint, s.newer_fingerprint, s.judged_at, s.reviewed_at
      FROM settled_parts s
     WHERE s.status = 'accepted' AND s.holder_id = ANY(p_ids)
  ),
  -- ob1:a-holder-is-read-once — a CONTRACT SENTINEL: each thought that holds
  -- an accepted part, once, with its text folded as 016 folds one and its
  -- fingerprint, however many parts it holds. Only those thoughts: most pages
  -- hold none, and fold nothing. MATERIALIZED, so the fold and the hash are
  -- made here and not again at each part that reads them (162 measured that
  -- on its listing: 400 calls for a page of 20). The thought is a foreign key
  -- that cascades, so no part is without its holder. Read by their keys, as
  -- an array: as IN (SELECT …) the one plan kept for every call read each
  -- thought of a small brain to find one (review pass 4; the header's item 2).
  holders AS MATERIALIZED (
    SELECT h.id, lower(regexp_replace(h.content, '\s+', ' ', 'g')) AS folded, content_fingerprint_of(h.content) AS fingerprint
      FROM thoughts h
     WHERE h.id = ANY(ARRAY(SELECT m.holder_id FROM mine m))
  ),
  -- ob1:a-part-shows-while-its-thought-says-it — a CONTRACT SENTINEL: a part
  -- stands on its holder while the holder's text holds the statement, asked
  -- of 162's ob1_part_quote_place with both read as 016's fold reads them.
  -- The rule whole, and what an edit does to a part, is the header's item 2
  -- and the function's comment (review pass 4: it was written out here too).
  -- `place` is its place in the FOLDED text for every part, found as written
  -- or not: one scale, so the order among a thought's parts is its text's
  -- (PR 3c-1's review pass 1). MATERIALIZED: the place is read three times
  -- below, and flattened the helper is asked again at each.
  placed AS MATERIALIZED (
    SELECT m.*, h.fingerprint AS holder_fingerprint,
           ob1_part_quote_place(h.folded, lower(btrim(regexp_replace(m.statement, '\s+', ' ', 'g'))),
                                (CASE m.holder WHEN 'older' THEN m.older_fingerprint ELSE m.newer_fingerprint END) IS DISTINCT FROM h.fingerprint) AS place
      FROM mine m
      JOIN holders h ON h.id = m.holder_id
  ),
  standing AS (
    SELECT p.*,
           row_number() OVER (PARTITION BY p.holder_id ORDER BY p.place, p.id) AS nth,
           count(*) OVER (PARTITION BY p.holder_id) AS total
      FROM placed p
     WHERE p.place > 0
  )
  -- The other thought of each pair is read here, for the rows returned alone:
  -- its text is not carried through the count and the cut above. Whether it
  -- still holds the words that show the part is asked of its text as written
  -- first, and of the fold only where that finds nothing: a CASE, which does
  -- not weigh its second arm when the first holds. The second arm is where
  -- an unmoved text is not judged again (review pass 3), so the other
  -- thought's fingerprint is taken there alone: for a row whose words its
  -- text does not hold as written and whole.
  SELECT g.holder_id, g.id, g.statement, g.shown_by, g.word, g.word_group,
         CASE g.holder WHEN 'older' THEN 'newer' ELSE 'older' END,
         x.id, x.created_at, x.metadata->>'trust', left(x.content, 500),
         g.judged_at, g.reviewed_at,
         (CASE g.holder WHEN 'older' THEN g.older_fingerprint ELSE g.newer_fingerprint END) IS DISTINCT FROM g.holder_fingerprint,
         CASE WHEN ob1_quote_place(x.content, g.shown_by) > 0 THEN true
              ELSE ob1_part_quote_place(lower(regexp_replace(x.content, '\s+', ' ', 'g')), lower(btrim(regexp_replace(g.shown_by, '\s+', ' ', 'g'))),
                                        (CASE g.holder WHEN 'older' THEN g.newer_fingerprint ELSE g.older_fingerprint END) IS DISTINCT FROM content_fingerprint_of(x.content)) > 0 END,
         g.place, g.total::int
    FROM standing g
    JOIN thoughts x ON x.id = CASE g.holder WHEN 'older' THEN g.newer_id ELSE g.older_id END
   WHERE g.nth <= v_per
   ORDER BY g.holder_id, g.place, g.id;
END
$$;

COMMENT ON FUNCTION settled_parts_on(uuid[], int) IS
  'The accepted settled parts that stand on each thought of p_ids, the first p_per of each (3 by default, 1 to 50) in the order its text says them (163, SMD-4446). A part stands on its holder, the thought that holds the statement, while that text holds the statement, read as a part''s identity reads one (case, runs of white space and white space at either end folded): a text that has not moved since the part was judged is not judged again, and one that has moved is asked for whole words (ob1_part_quote_place; ob1_quote_place: no letter or digit on either side); a statement edited out of its thought, or that an edit ran on into a letter or digit, is on no read (one continued past a punctuation mark still stands, and so does one run on from an end of its own that is an emphasis mark, an opening bracket or a closing parenthesis, where the helper asks nothing), one that is in the text again is shown again, and a pending, stale or rejected part never is. Each row: the holder, the part''s id, the statement, the words that show it, the writer''s word and its group; the other thought of the pair, which holds those words (other_is older or newer, its id, capture time, metadata trust and first 500 characters); when the part was judged and when accepted; holder_edited, whether the holder''s text has moved since the part was judged; shown_by_in_text, whether the other thought''s text still holds the words that show it, read the same way; place, where the holder''s folded text first says the folded statement, from 1 (one scale for every part of a thought: an order, not an offset into the text as written); and total, how many accepted parts stand on that thought, a part being one pair''s judgement, so a statement several thoughts show settled counts once for each. Thoughts with none return no row. It ranks, demotes and supersedes nothing. SECURITY INVOKER: it reads settled_parts and thoughts as the caller. Reads only, and waits at most 200 ms for a lock (55P03 then). Migration 163 / SMD-4446.';
