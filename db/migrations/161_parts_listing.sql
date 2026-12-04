-- =============================================================================
-- Migration 161: the settled parts' listing — list_settled_parts, each part
--                with its two quotes as its thoughts hold them now, the
--                whole-thought proposal on its pair and a keyset cursor; the
--                index the listing reads; ob1_quote_place, where a text says
--                a quote as whole words; and ob1_part_quote_place, where a
--                part's quote stands in its thought's text (SMD-4446 PR 3a)
-- =============================================================================
--
-- WHY
--   Since decide version 6 the consolidation pass records settled parts (151):
--   a statement in one thought that the other thought of a pair settles, as a
--   proposal a reviewer decides. Nothing lists them. A reviewer could read one
--   only from the table, with neither thought beside it, and the dogfood
--   canary held 46 pending on 2026-11-27, twelve hours after its pass began
--   to record them.
--
-- WHAT
--   1. settled_parts_listing_idx on (status, judged_at, id): the listing's
--      selection and its order in one index, so a page of the pending queue
--      does not read the decided rows, which only grow. That is so under a
--      plan made for the call's own arguments. The index holds no judge_key,
--      a listing of every status has no index order to read, and a generic
--      plan, which a pooled caller's repeated statement can come to, cannot
--      use the index for a term of the form `p IS NULL OR column = p`
--      (review pass 2; SMD-4610 decides them with the count of the whole
--      selection, which reads it at every page already). Measured on 30,000
--      parts, 2,000 of them pending, over texts of about 3,400 characters: a
--      page of 20 took 8 ms through it and 12 ms without (medians of seven).
--      Most of a page's time was then its rows' own two texts, each hashed
--      for the edited flag: about 0.3 ms a row, 61 ms for a page of 200.
--      Review pass 1 measured it again on the same rows, with each thought of
--      a page folded and hashed once where each row had done both of its
--      texts for itself: a page of 20 takes 6.0 ms through the index and 7.6
--      without, as it did (5.7 and 7.3); a page of 200 whose rows name nearly
--      all 300 thoughts 30 ms, where it took 50; one whose 200 parts stand
--      twelve to a pair, as one answer of the pass can leave them, 14 ms
--      where it took 55; and twelve parts on two texts of 200,000 characters
--      72 ms where they took 227. About 0.1 ms a thought.
--      Review pass 3 weighed what the index costs a write, which this header
--      had not. status is in an index now, so a decision or a rebuild's
--      stale mark is no longer a heap-only update: it writes an entry in
--      each of the table's four indexes, the identity index's computed key
--      among them. Measured on PostgreSQL 16, ten parts on one page with
--      room: ten of ten status changes were heap-only without this index
--      and none with it (on a page written full, none either way). On the
--      tens of rows a brain holds that is nothing; it is what a page of the
--      queue that reads no decided row costs. The same pass counts a text's
--      length once a thought, where each row counted both whole texts to
--      say whether text follows a context: 12 parts on two texts of 215,000
--      characters take 22.6 ms where they took 26.8, and 200 on them 594 ms
--      where they took 665 (medians of 15, the two forms called in turn);
--      on texts of 1,100 and of 5,000 characters the forms are within 6% of
--      each other. (These twelve parts and review pass 1's twelve are two
--      fixtures: where the quotes stand in a text moves a page's time more
--      than review pass 3's change did, twelve spread through such texts
--      costing between two and three times twelve near their start, as
--      review passes 5 and 6 each measured it.)
--   2. ob1_quote_place(p_text, p_quote): where p_text first says p_quote as
--      whole words, from 1, and 0 where it does not: no letter or digit stands
--      beside either end of it. It is the pass's rule for a quote
--      (consolidate.ts's holdsWords), so "the count is 5" is not found in
--      "the count is 52", nor "compatible" in "incompatible" (review pass 1:
--      the listing read a plain substring, and said such a text still held
--      its statement). An end that is a mark the pass takes into the run it
--      records with no such test is not tested here either (ownWords): an
--      emphasis mark (* _ ~ `) at either end, the bracket that opens a link's
--      text before, the parenthesis that closes a link's target after. The
--      pass records `_count to 5` from `retry_count to 5`, a run that begins
--      on a mark beside a letter, and the helper said that unmoved text did
--      not hold it (review pass 2). The helper knows such an end by its one
--      character: a quote that begins on [ or ends on ) is not asked at
--      that end, a link's or not, so a moved text that runs "the cost
--      (est.)" on into "(est.)imated" still reads as holding it (review
--      pass 5: this file and its README said every other end is asked;
--      SMD-4529). A letter or a digit is what the
--      database's locale calls one ([[:alnum:]]): on the stack's en_US.utf8
--      and on PGlite's C.UTF-8 that covers letters and digits beyond ASCII.
--      It is not the pass's class, /[\p{L}\p{N}]/u. On PostgreSQL 16 under
--      en_US.utf8, 846 code points of the Basic Multilingual Plane are
--      letters or digits here alone (the vowel signs and points of Thai,
--      Devanagari, Hebrew and Arabic; circled letters) and 316 to the pass
--      alone (superscript digits, fractions, circled digits), and a
--      database under another locale draws the line elsewhere. So a part's
--      reader takes this function's word for WHETHER a text holds a quote
--      only of a text that has moved. Of one that has not it asks WHERE,
--      and falls back on the quote's characters (2b).
--      Where the first place stands inside a word, a later one is found by a
--      search anchored at the text's start, which has one match: unanchored,
--      regexp_instr finds every match before it gives the first, 6.2 s for a
--      2,000-character quote that a 2 MB text says a thousand times, and
--      10 ms anchored (review pass 2, PostgreSQL 16).
--   2b. ob1_part_quote_place(p_text, p_quote, p_moved): where a part's quote
--      stands in its thought's text. A text that has not moved since the
--      part was judged (the row's fingerprint is the text's, so 016's fold
--      of it is the fold of the text the pass read) is one where the pass
--      found the quote by its own rule: it is not judged again. Its place
--      is ob1_quote_place's where that finds one, else the first place the
--      text holds the quote's characters. Where it holds them more than
--      once, the place shown need not be the one the pass read: the row
--      keeps the words, not where they stood, and the database's classes
--      choose among the places. A first place the pass took is passed over
--      for a later one where a circled letter or a vowel sign stands
--      before it, and where the database reads none of the places as whole
--      words the first is shown (review pass 4: this named the second case
--      alone, and three sentences said the helper is asked only of a text
--      that has moved). A row that recorded where its run stood would end
--      it: SMD-4529 has the pass read a run's two ends off one fold of the
--      text. A text that has moved is asked
--      for whole words, by ob1_quote_place alone. Review pass 3: every text
--      was asked, and where the two rules differ the listing said "no
--      longer in its text" of a text nobody had edited. The pass records a
--      Thai statement that follows a vowel sign, a Hindi one that stops at
--      one, and "the count is 5" beside a circled letter, and
--      ob1_quote_place finds none of the three in its own text (PostgreSQL
--      16). It was the third seam between the two rules in three passes (a
--      substring, then the marks the pass takes in, then the classes), so
--      the two are no longer asked to agree where the pass has answered.
--   3. list_settled_parts(p_status, p_limit, p_judge_key, p_after_judged_at,
--      p_after_id, p_context) returns the parts in one status (NULL: every
--      status), oldest judged first, at most 200.
--      * Each row is the part as its row holds it (the holder, the statement,
--        the words that show it, the word and its group, the reason, the
--        judge's key and time, the decision and who made it), and both
--        thoughts as they are NOW: each one's id, capture time, first 200
--        characters, whether its text goes on beyond them (the _head_more
--        columns; review pass 4: a reader told that from what was left of
--        the head once cleaned, and a long thought that opens on padding
--        read as a whole short one), and whether its text has moved since
--        the part was judged
--        (the row's fingerprint against the text's, by 016's rule); its
--        trust (`ingested` for outside text, which a listing marks before it
--        prints the text: SMD-1724); and the thought that supersedes it now,
--        if one does: its newest successor by capture time, which every read
--        of a thought names (068's rule). Review pass 2: this named the first,
--        as the proposals' listing does (094; SMD-4624), so after two accepts
--        onto one thought a reviewer was shown another successor than the
--        rest of the brain uses. A part's pair says nothing of a third
--        thought that has replaced one of its sides.
--      * The two quotes in their texts. statement_in_text and shown_by_in_text
--        say whether the holder's text holds the statement, and the other
--        thought's the words that show it (ob1_part_quote_place), read as a
--        part's identity reads a statement: case, runs of white space and
--        white space at either end folded (016's fold, which 151's
--        one-statement index applies). A row stores each quote as its
--        thought's own characters, so both are true while neither text has
--        moved: such a text is not judged again (2b). Until review pass 3 two
--        runs the pass can take read as gone from an unmoved text
--        (SMD-4623), and a third kind was found. A text that has moved is
--        asked whether it still says the quote as whole words, and there the
--        database's rule differs from the pass's at its edges: the classes
--        (2), the pass's cut at 6,000 characters, a letter outside the Basic
--        Multilingual Plane. And a moved text is read as it is written,
--        through 016's fold alone, where the pass reads a quote through
--        its own fold of markup and typography: an edit that only re-marks
--        a statement, such as a word set in bold, reads as having taken it
--        out (review pass 5; SMD-4529). Where the text
--        holds the row's characters at the place the listing shows,
--        the *_before and *_after columns give up to p_context characters
--        either side of that place (120 by default, 500 at most),
--        and *_more_before and *_more_after say whether the text goes on
--        beyond each (a reader that guessed it from a context's length marked
--        one that reached its text's edge as cut: review pass 1); where the
--        text holds them only as the fold reads them, or not at all, the eight
--        are NULL. The place shown is the first the database reads as
--        whole words. Where it reads none so, a text that has not moved is
--        shown at the first place of the characters, and one that has moved
--        is shown nowhere, holding them only inside a longer word or number
--        (2b; review pass 5: this said "at its first place" of both): the
--        row keeps the words, not where they stood.
--      * The pair's whole-thought proposal (029 holds one a pair), if any: its
--        id, status, verdict and the thought an accept made stand, and
--        whole_by_pass: whether it is rejected by the pass's own settle (067's
--        marker on the note), which no person has read, where a reviewer's
--        rejection is a decision; and whole_note, that settle's own note,
--        which says why, NULL for any other proposal (review pass 3: the
--        listing read the note for the marker and dropped it, and its reader
--        was sent to the proposals' listing, where no door reads one
--        proposal). A part beside an accepted whole is a
--        statement in a thought already marked superseded, or in the one that
--        superseded it.
--      * p_judge_key keeps one pass's parts, by its key exactly. The cursor,
--        p_after_judged_at and p_after_id, both set or neither, starts past
--        that row on the listing's order; page_key is each row's two values as
--        text for the next call, and remaining counts the selection's rows
--        from this page's first on (110's shape).
--      Oldest first, since a part has no confidence to order by: the queue is
--      read from its head, and a part recorded during a walk lands past the
--      cursor where its write began after that of the last row the walk has
--      listed. judged_at is the time the write's transaction began, not the
--      order rows commit in (151's comment on the column). So a row that
--      commits after a page was read is passed over by that walk where its
--      judged_at sorts at or before that page's last row, and is listed by
--      the next walk from the top; one whose write began later is listed
--      further on in the same walk (review pass 2 of PR 3a-2: this said every
--      row committed after a page was read was passed over). Under pending,
--      a row decided, set stale or replaced during a walk leaves the
--      selection and is not listed after: a pending queue drains as it is
--      decided. Under another status, a row that joins the selection behind
--      the cursor is not listed by that walk, and one that joins it past the
--      cursor is. In a walk of every status a row decided or set stale stays
--      in the selection, and one the walk has yet to reach is listed as it
--      then stands; only a replaced row, which is deleted, leaves every
--      selection (review pass 7: this said of every walk that such a row
--      leaves the selection and is not listed after, which PR 3a-2's first
--      review had ruled true of the pending selection alone).
--
-- WHO READS
--   No grant changes. The listing is SECURITY INVOKER: it reads settled_parts,
--   thoughts and supersession_proposals, and ob1_agents through
--   ob1_registry_kind for a decided row whose decision named an agent. In
--   db/config.mjs the server group and the worker group each hold SELECT on
--   settled_parts (151) and supersession_proposals (029); thoughts is the
--   capture group's, and ob1_agents the capture group's and the server's. So
--   a role lists with capture and server, or with capture and worker, which is
--   what a role that runs db/consolidate.ts is granted. With worker alone, or
--   server alone, it is refused by thoughts (42501). With settled_parts
--   alone granted by hand it is refused by supersession_proposals, and by
--   thoughts once those are granted (review pass 1: this said the worker
--   group held all it reads; review pass 3: it named thoughts for the hand
--   grant too). 151 carried the parts' SELECT only to a role
--   that reads the proposals, so no role it reached is refused that join.
--   EXECUTE on a new function is PUBLIC's by default, as the proposals'
--   listing's is; ob1_quote_place and ob1_part_quote_place read no table.
--
-- SAFETY
--   One index and three functions. The index build reads every row of
--   settled_parts once under a SHARE lock on the table: a
--   record_settled_part that arrives meanwhile waits for it while holding the
--   supersession advisory lock, so a decision, a rebuild, a delete and a
--   forget wait with it for as long as the build takes (151's review measured
--   that queue behind a SHARE lock held by hand). The table holds tens of rows
--   on the dogfood brains, and the build milliseconds; a brain holding
--   millions applies this file in a quiet hour. Nothing else runs at apply
--   time, and no row is written. Nothing called any of the functions before
--   this file, so there is no older form to drop. MINOR under MAINTAINING.md's
--   versioning: a new function. The REST route and the tool that read it
--   are PR 3a-2's.
--   test-schema [146], test-upgrade [20cx].
--
-- Prerequisites
--   016 (the content fingerprint's rule), 025 (thoughts.supersedes), 029
--   (supersession_proposals), 046 (ob1_registry_kind) and 151
--   (settled_parts). Applied by `bun db/migrate.ts`. Re-applied, the index is
--   kept and each function replaced as it was.
-- =============================================================================

-- Refused up front, by name, on a schema the ledger records but does not hold
-- (052's shape). plpgsql resolves what a body reads only at its first call, so
-- a missing table or column would otherwise make a listing that fails when
-- called rather than a file refused here. content_fingerprint_of stands for
-- 016: nothing here calls it. The listing writes its rule out, and the rows
-- it compares with hold fingerprints the function made (151).
DO $qc$
DECLARE
  v_missing text;
BEGIN
  SELECT string_agg(name, ', ' ORDER BY ord) INTO v_missing FROM (
    SELECT p.name, p.ord FROM (VALUES
        (1, 'content_fingerprint_of(text)', to_regprocedure('content_fingerprint_of(text)') IS NULL),
        (2, 'ob1_registry_kind(uuid, text)', to_regprocedure('ob1_registry_kind(uuid, text)') IS NULL),
        (3, 'supersession_proposals', to_regclass('supersession_proposals') IS NULL),
        (4, 'settled_parts', to_regclass('settled_parts') IS NULL)
      ) AS p(ord, name, missing)
     WHERE p.missing
    UNION ALL
    SELECT c.tbl || '.' || c.col, 10 + c.ord
      FROM (VALUES
        (1, 'supersession_proposals', 'superseding_id'), (2, 'supersession_proposals', 'verdict'),
        (3, 'settled_parts', 'holder'), (4, 'settled_parts', 'word_group'), (5, 'settled_parts', 'older_fingerprint'),
        (6, 'settled_parts', 'newer_fingerprint'), (7, 'settled_parts', 'judged_at'), (8, 'settled_parts', 'reviewed_by_kind'),
        (9, 'supersession_proposals', 'review_note'), (10, 'thoughts', 'supersedes')
      ) AS c(ord, tbl, col)
     WHERE NOT EXISTS (SELECT 1 FROM information_schema.columns i
                        WHERE i.table_schema = current_schema() AND i.table_name = c.tbl AND i.column_name = c.col)
  ) m;
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION USING
      MESSAGE = 'migration 161 needs 016, 025, 029, 046 and 151; this schema lacks ' || v_missing,
      -- ASCII only: Bun's client hands a HINT holding a non-ASCII character back mis-decoded (030's fourth review pass).
      HINT = 'The ledger records the migrations but the schema is older (adopted with --baseline?). Re-apply every migration in one transaction: cd db && bun migrate.ts --url <url> --reapply',
      ERRCODE = 'invalid_schema_definition';
  END IF;
END
$qc$;

-- ---------------------------------------------------------------------------
-- 1. The listing's index: its selection and its order
-- ---------------------------------------------------------------------------
-- One status, oldest judged first, ties by id: the listing reads its page off
-- this index's order, and the cursor's term is a range of it. The status
-- leads because a reviewer's queue is the pending rows, a small part of a
-- table whose decided rows only grow.
CREATE INDEX IF NOT EXISTS settled_parts_listing_idx
  ON settled_parts (status, judged_at, id);

-- ---------------------------------------------------------------------------
-- 2. ob1_quote_place — where a text says a quote, as whole words
-- ---------------------------------------------------------------------------
-- The pass records a quote only where its thought holds it as whole words: no
-- letter or digit on either side (server-portable/consolidate.ts's
-- holdsWords). A reader asks the same of a text that has moved since, by the
-- one character that stands beside each end: a quote an edit ran on into a
-- letter or digit is not found, and one continued past a punctuation mark
-- still is ("$5" in "$5.50": SMD-4638). What a row
-- stores is the run the pass took from the text (ownWords), and that run can
-- begin or end on a mark the pass took in without asking what stands beside
-- it: an emphasis mark at either end, the bracket that opens a link's text,
-- the parenthesis that closes a link's target. Such an end is not asked here
-- either (review pass 2), and is known here by its one character: any quote
-- that begins on [ or ends on ), a link's or not (review pass 5).
CREATE OR REPLACE FUNCTION ob1_quote_place(p_text text, p_quote text)
RETURNS int
LANGUAGE plpgsql
IMMUTABLE
PARALLEL SAFE
AS $$
DECLARE
  v_at   int;
  -- Whether each end of the quote is asked what stands beside it.
  v_head boolean;
  v_tail boolean;
  v_end  int;
BEGIN
  -- ob1:a-quote-stands-as-whole-words — a CONTRACT SENTINEL, not prose (the
  -- 014 convention), read by db/test-schema.ts. The first place is tried by
  -- position(), which most quotes pass; only where that place stands inside a
  -- word is the text searched for a later one, by a pattern built from the
  -- quote with every character that is no letter, digit or white space
  -- escaped, so no character of a quote is read as the pattern's own.
  IF p_text IS NULL OR p_quote IS NULL OR p_quote = '' THEN
    RETURN 0;
  END IF;
  v_at := position(p_quote IN p_text);
  IF v_at = 0 THEN
    RETURN 0;
  END IF;
  -- ob1:an-end-the-pass-took-in-is-not-asked — a CONTRACT SENTINEL. The marks
  -- ownWords takes into a run with no test of what stands beside them: its
  -- EMPHASIS at either end, the bracket that opens a link's text, the
  -- parenthesis that closes a link's target. Read by the quote's first and
  -- last character alone: an opening bracket or a closing parenthesis of no
  -- link is not asked either.
  v_head := left(p_quote, 1) !~ '[*_~`[]';
  v_tail := right(p_quote, 1) !~ '[*_~`)]';
  IF (NOT v_head OR substr(p_text, v_at - 1, 1) !~ '[[:alnum:]]')
     AND (NOT v_tail OR substr(p_text, v_at + char_length(p_quote), 1) !~ '[[:alnum:]]') THEN
    RETURN v_at;
  END IF;
  -- A later place. The pattern is anchored at the text's start, with the
  -- shortest lead before the quote, so it has one match and the search ends
  -- there: asked for a match's start with no anchor, regexp_instr finds every
  -- match in the text before it gives the first (review pass 2). The answer
  -- is where that one match ends, less the quote.
  v_end := regexp_instr(p_text,
    '^.*?' || CASE WHEN v_head THEN '(?<![[:alnum:]])' ELSE '' END
           || regexp_replace(p_quote, '([^[:alnum:][:space:]])', '\\\1', 'g')
           || CASE WHEN v_tail THEN '(?![[:alnum:]])' ELSE '' END,
    1, 1, 1);
  RETURN CASE WHEN v_end = 0 THEN 0 ELSE v_end - char_length(p_quote) END;
END
$$;

COMMENT ON FUNCTION ob1_quote_place(text, text) IS
  'Where p_text first says p_quote as whole words, counted from 1; 0 where it does not, and for a NULL or an empty argument. Whole words: no letter or digit, as the database''s locale classes them, stands beside either end of the quote, which is the consolidation pass''s rule for a quote (holdsWords) under the database''s classes, where the pass has its own: a part''s reader takes its word for whether a text holds a quote only of a text that has moved since the part was judged, and asks it where an unmoved text holds one (ob1_part_quote_place). An end that is an emphasis mark (* _ ~ `), an opening bracket before or a closing parenthesis after is not asked, a link''s or not: the pass takes an emphasis mark, the bracket that opens a link''s text and the parenthesis that closes a link''s target into the run it records with no such test (ownWords). Both arguments are compared as given: a caller that reads through 016''s fold folds both first. Reads no table. Migration 161 / SMD-4446.';

-- ---------------------------------------------------------------------------
-- 2b. ob1_part_quote_place — where a part's quote stands in its thought's
--     text: a text the part was judged at is not judged again
-- ---------------------------------------------------------------------------
-- The pass records a part only where each quote stands in its thought's text
-- by the pass's own rule, and the row keeps that text's fingerprint. While the
-- fingerprint is the text's, the text folds to the one the pass read (016: at
-- most its capitals and white space differ), and this file has nothing to
-- decide about it: ob1_quote_place's place where it finds one, and where it
-- finds none, the first place the text holds the quote's characters. Either
-- is the pass's place where the text holds them once, as the pass read it.
-- It need not be after an edit of capitals alone, which the fingerprint's
-- fold does not see: with the pass's place set in other capitals the text
-- still reads as the one judged, and where it holds the row's characters at
-- one other place, inside a longer word, that place is shown, which the pass
-- never read (review pass 7: this said either is the pass's place wherever
-- the text holds them once; the fallback stays as it is, and what ends the
-- case is SMD-4529's). Where it holds them
-- more than once the row cannot say which the pass read (it keeps the words,
-- not where they stood): ob1_quote_place's is the first the database reads
-- as whole words, which is a later place than the pass took where the two
-- rules' classes differ beside an earlier one (review pass 4), and the
-- fallback's is the first, which can stand inside a longer word.
-- The two rules are not one rule (the classes, in the header; the
-- pass's cut at 6,000 characters; a letter outside the Basic Multilingual
-- Plane), so asked of an unmoved text ob1_quote_place said "no longer in its
-- text" of a run the pass had just recorded there (review pass 3). A text
-- that has moved is asked for whole words: nothing else has read it.
CREATE OR REPLACE FUNCTION ob1_part_quote_place(p_text text, p_quote text, p_moved boolean)
RETURNS int
LANGUAGE plpgsql
IMMUTABLE
PARALLEL SAFE
AS $$
DECLARE
  v_at int := ob1_quote_place(p_text, p_quote);
BEGIN
  -- ob1:a-text-the-part-was-judged-at-is-not-judged-again — a CONTRACT
  -- SENTINEL, not prose (the 014 convention), read by db/test-schema.ts. A
  -- NULL p_moved is read as moved: only a text known to be the one judged is
  -- taken on the pass's word. An empty quote stands nowhere, as the helper
  -- says, though position() finds one at 1.
  IF v_at > 0 OR p_moved IS NOT FALSE THEN
    RETURN v_at;
  END IF;
  RETURN CASE WHEN p_quote <> '' THEN COALESCE(position(p_quote IN p_text), 0) ELSE 0 END;
END
$$;

COMMENT ON FUNCTION ob1_part_quote_place(text, text, boolean) IS
  'Where a settled part''s quote stands in its thought''s text, counted from 1, and 0 where it does not. p_moved false: the text is the one the part was judged at (the row''s fingerprint is the text''s), where the consolidation pass found the quote by its own rule, and it is not judged again: the place ob1_quote_place gives, else the first place the text holds the quote''s characters. Where the text holds them more than once, that place need not be the one the pass read. p_moved true or NULL: ob1_quote_place''s answer alone, whole words by this database''s classes. Both arguments are compared as given: a caller that reads through 016''s fold folds both first. Reads no table. Migration 161 / SMD-4446.';

-- ---------------------------------------------------------------------------
-- 3. list_settled_parts — the review queue for settled parts, each with its
--    two quotes as its thoughts hold them now, the whole-thought proposal on
--    its pair, and where a reader goes on from
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION list_settled_parts(
  p_status          text        DEFAULT 'pending',
  p_limit           int         DEFAULT 20,
  p_judge_key       text        DEFAULT NULL,
  p_after_judged_at timestamptz DEFAULT NULL,
  p_after_id        uuid        DEFAULT NULL,
  p_context         int         DEFAULT 120
)
RETURNS TABLE (
  id                    uuid,
  status                text,
  holder                text,
  statement             text,
  shown_by              text,
  word                  text,
  word_group            text,
  reason                text,
  judge_key             text,
  judged_at             timestamptz,
  reviewed_at           timestamptz,
  review_note           text,
  reviewed_by           text,
  reviewed_by_agent     boolean,
  reviewed_by_kind      text,
  reviewed_by_kind_now  text,
  older_id              uuid,
  older_created_at      timestamptz,
  older_head            text,
  older_head_more       boolean,
  older_edited          boolean,
  older_trust           text,
  older_superseded_by   uuid,
  newer_id              uuid,
  newer_created_at      timestamptz,
  newer_head            text,
  newer_head_more       boolean,
  newer_edited          boolean,
  newer_trust           text,
  newer_superseded_by   uuid,
  statement_in_text     boolean,
  statement_before      text,
  statement_after       text,
  statement_more_before boolean,
  statement_more_after  boolean,
  shown_by_in_text      boolean,
  shown_by_before       text,
  shown_by_after        text,
  shown_by_more_before  boolean,
  shown_by_more_after   boolean,
  whole_id              uuid,
  whole_status          text,
  whole_verdict         text,
  whole_superseding_id  uuid,
  whole_by_pass         boolean,
  whole_note            text,
  page_key              text,
  remaining             bigint
)
LANGUAGE plpgsql
STABLE
AS $$
#variable_conflict use_column
DECLARE
  -- How much of a text is given either side of a quote: none below zero, and no more than 500.
  v_context int := LEAST(GREATEST(COALESCE(p_context, 120), 0), 500);
BEGIN
  -- Both of the cursor's values or neither: a partial cursor read as none
  -- would list from the top without a word (110's rule).
  IF num_nulls(p_after_judged_at, p_after_id) = 1 THEN
    RAISE EXCEPTION USING
      MESSAGE = 'list_settled_parts: the after-cursor is two values, p_after_judged_at and p_after_id, both set or neither',
      ERRCODE = 'invalid_parameter_value';
  END IF;
  RETURN QUERY
  -- ob1:parts-listing — a CONTRACT SENTINEL, not prose (the 014 convention),
  -- read by db/test-schema.ts. The page is chosen from the parts' rows alone,
  -- by id and time: both thoughts are foreign keys that cascade, so no join
  -- drops a part, and the count of what remains and the order need neither
  -- text. Chosen with the texts joined, every row of the selection carried
  -- both whole texts through the sort: 30,000 parts over texts of 3,400
  -- characters took 676 ms to list in every status, and 12 ms chosen first.
  WITH page AS MATERIALIZED (
    SELECT g.id, g.judged_at, count(*) OVER () AS remaining
      FROM settled_parts g
     WHERE (p_status IS NULL OR g.status = p_status)
       AND (p_judge_key IS NULL OR g.judge_key = p_judge_key)
       AND (p_after_id IS NULL OR (g.judged_at, g.id) > (p_after_judged_at, p_after_id))
     ORDER BY g.judged_at, g.id
     LIMIT LEAST(GREATEST(COALESCE(p_limit, 20), 1), 200)
  ),
  -- ob1:a-page-reads-each-thought-once — a CONTRACT SENTINEL. Each thought
  -- the page's parts name, once, as it is now: its text folded as 016 folds
  -- one, its fingerprint from that fold by 016's own rule
  -- (content_fingerprint_of: the sha256 of the trimmed fold), its trust, and
  -- the thought that supersedes it now: its newest successor, as every read
  -- of a thought names one (068's rule; review pass 2). The fingerprint is
  -- the function's rule written out, a measured trade (the header): a later
  -- file that changes what content_fingerprint_of folds redefines this
  -- listing with it, and test-schema [146] holds the two to each other on
  -- texts a fold could read another way. One answer of the pass can record
  -- twelve parts on a pair, and a row that folded and hashed for itself did
  -- that work twelve times (review pass 1; measured in the header). What a
  -- row still does for itself is read its two texts where it places and
  -- cuts each quote: five reads a text, each a whole fetch of a long one
  -- (review pass 5; SMD-4803 has the measure and the one-read form).
  --
  -- The fold is made in the list of the subquery that selects the page's
  -- thoughts, so only for those, whatever order the planner joins in: made
  -- in a lateral subquery beside `thoughts`, a plan was free to fold every
  -- thought of the brain before it kept the page's, and one did. OFFSET 0
  -- keeps that subquery whole: flattened into its two readers, the column
  -- and the fingerprint, the fold was made twice a thought.
  texts AS MATERIALIZED (
    SELECT y.id, y.content, y.created_at, y.trust, y.folded, y.len,
           encode(sha256(convert_to(btrim(y.folded), 'UTF8')), 'hex') AS fingerprint,
           y.superseded_by
      FROM (SELECT t.id, t.content, t.created_at, t.metadata->>'trust' AS trust,
                   lower(regexp_replace(t.content, '\s+', ' ', 'g')) AS folded,
                   -- Its length, once a thought: each row counted both whole texts again to say
                   -- whether text follows a quote's context (review pass 3).
                   char_length(t.content) AS len,
                   (SELECT x.id FROM thoughts x WHERE x.supersedes = t.id ORDER BY x.created_at DESC, x.id DESC LIMIT 1) AS superseded_by
              FROM thoughts t
             WHERE t.id IN (SELECT s.older_id FROM page g JOIN settled_parts s ON s.id = g.id
                             UNION
                            SELECT s.newer_id FROM page g JOIN settled_parts s ON s.id = g.id)
            OFFSET 0) y
  )
  -- The part as its row holds it, and its two thoughts as they are now: a
  -- reviewer decides on the texts as they stand, and review_settled_part
  -- refuses an accept over a text that has moved unless forced, so each side
  -- says whether it has. `t` names the two texts by what the row quotes from
  -- each: the holder's holds the statement, the other thought's the words
  -- that show it, with whether each has moved since the part was judged. `q`
  -- is where the row's own characters stand in each (ob1_part_quote_place),
  -- 0 where they do not.
  SELECT s.id, s.status, s.holder, s.statement, s.shown_by, s.word, s.word_group, s.reason, s.judge_key,
         s.judged_at, s.reviewed_at, s.review_note,
         s.reviewed_by, s.reviewed_by_agent_id IS NOT NULL, s.reviewed_by_kind,
         -- The kind the registry gives the deciding agent now, for a row that
         -- recorded none at the decision: by the agent's id alone. Review
         -- pass 6: the name the row recorded was asked where the id's row
         -- held no kind, and a name is whoever holds it now. A key that
         -- decided unclassified and was then renamed, its old name given to a
         -- new key classified under it, read as that key's kind, "classified
         -- after it decided". 116 ruled the same of a priority source. What
         -- the name alone answered is given up: a key renamed in the env and
         -- classified under its new name before its first call (010's
         -- label_conflict), which reads as not classified, as its own row is.
         -- The registry is asked only for a row that names an agent: asked
         -- for every row, a role that may not read ob1_agents is refused the
         -- undecided parts too. test-upgrade's leg for this file holds that on
         -- PostgreSQL 16: the first form of this change dropped the CASE, and
         -- failed it there and nowhere else.
         CASE WHEN s.reviewed_by_agent_id IS NOT NULL THEN ob1_registry_kind(s.reviewed_by_agent_id, NULL) END,
         o.id, o.created_at, left(o.content, 200), o.len > 200,
         s.older_fingerprint IS DISTINCT FROM o.fingerprint, o.trust, o.superseded_by,
         n.id, n.created_at, left(n.content, 200), n.len > 200,
         s.newer_fingerprint IS DISTINCT FROM n.fingerprint, n.trust, n.superseded_by,
         -- ob1:a-quote-is-read-as-the-identity-reads-it — a CONTRACT SENTINEL:
         -- still in its text when the text holds it as 016's fold reads both,
         -- the fold of the part's identity (settled_parts_one_statement). A
         -- plain position() said a statement had left a text whose capitals
         -- alone had changed (151's review). The fold is asked only where the
         -- row's own characters are not found: a CASE, which does not weigh
         -- its second arm when the first holds. A text that has not moved is
         -- not judged again, through the fold either (review pass 3).
         CASE WHEN q.statement_at > 0 THEN true
              ELSE ob1_part_quote_place(t.holder_folded, lower(btrim(regexp_replace(s.statement, '\s+', ' ', 'g'))), t.holder_moved) > 0 END,
         CASE WHEN q.statement_at > 0 THEN substr(t.holder_text, GREATEST(q.statement_at - v_context, 1), LEAST(v_context, q.statement_at - 1)) END,
         CASE WHEN q.statement_at > 0 THEN substr(t.holder_text, q.statement_at + char_length(s.statement), v_context) END,
         -- Whether the text goes on beyond each context: said here, where the text is.
         CASE WHEN q.statement_at > 0 THEN q.statement_at - 1 > v_context END,
         CASE WHEN q.statement_at > 0 THEN t.holder_len - (q.statement_at + char_length(s.statement) - 1) > v_context END,
         CASE WHEN q.shown_by_at > 0 THEN true
              ELSE ob1_part_quote_place(t.other_folded, lower(btrim(regexp_replace(s.shown_by, '\s+', ' ', 'g'))), t.other_moved) > 0 END,
         CASE WHEN q.shown_by_at > 0 THEN substr(t.other_text, GREATEST(q.shown_by_at - v_context, 1), LEAST(v_context, q.shown_by_at - 1)) END,
         CASE WHEN q.shown_by_at > 0 THEN substr(t.other_text, q.shown_by_at + char_length(s.shown_by), v_context) END,
         CASE WHEN q.shown_by_at > 0 THEN q.shown_by_at - 1 > v_context END,
         CASE WHEN q.shown_by_at > 0 THEN t.other_len - (q.shown_by_at + char_length(s.shown_by) - 1) > v_context END,
         -- 029 holds one proposal a pair: the whole-thought proposal beside this part, if any; whether its
         -- rejection is the pass's own settle (067's marker), which no person made; and that settle's note,
         -- which says why (review pass 3: the listing read the note for the marker and dropped it, and its
         -- reader was sent to the proposals' listing, where no door reads one proposal).
         w.id, w.status, w.verdict, w.superseding_id,
         CASE WHEN w.id IS NOT NULL THEN m.by_pass END,
         CASE WHEN m.by_pass THEN w.review_note END,
         jsonb_build_array(s.judged_at::text, s.id::text)::text,
         g.remaining
    FROM page g
    JOIN settled_parts s ON s.id = g.id
    JOIN texts o ON o.id = s.older_id
    JOIN texts n ON n.id = s.newer_id
    LEFT JOIN supersession_proposals w ON w.older_id = s.older_id AND w.newer_id = s.newer_id
   -- The settle's marker, written once for the row's two columns that rest on it
   -- (the planner inlines it into both, and tests it twice at no cost that shows).
   CROSS JOIN LATERAL (SELECT w.status = 'rejected' AND COALESCE(w.review_note LIKE 'settled by the pass:%', false) AS by_pass) m
   CROSS JOIN LATERAL (SELECT CASE s.holder WHEN 'older' THEN o.content ELSE n.content END AS holder_text,
                              CASE s.holder WHEN 'older' THEN n.content ELSE o.content END AS other_text,
                              CASE s.holder WHEN 'older' THEN o.folded ELSE n.folded END AS holder_folded,
                              CASE s.holder WHEN 'older' THEN n.folded ELSE o.folded END AS other_folded,
                              CASE s.holder WHEN 'older' THEN o.len ELSE n.len END AS holder_len,
                              CASE s.holder WHEN 'older' THEN n.len ELSE o.len END AS other_len,
                              -- Whether each text has moved since the part was judged: the row's fingerprint
                              -- against the text's, as the two edited columns say it of the older and the newer.
                              CASE s.holder WHEN 'older' THEN s.older_fingerprint IS DISTINCT FROM o.fingerprint
                                            ELSE s.newer_fingerprint IS DISTINCT FROM n.fingerprint END AS holder_moved,
                              CASE s.holder WHEN 'older' THEN s.newer_fingerprint IS DISTINCT FROM n.fingerprint
                                            ELSE s.older_fingerprint IS DISTINCT FROM o.fingerprint END AS other_moved) t
   -- ob1:each-place-is-asked-once — a CONTRACT SENTINEL. OFFSET 0 keeps the
   -- planner from flattening this subquery into the ten places above that
   -- read each of its columns: flattened, a page of 20 called the helper 400
   -- times, and took 11.7 ms where it takes 6.0 asked once a row.
   CROSS JOIN LATERAL (SELECT ob1_part_quote_place(t.holder_text, s.statement, t.holder_moved) AS statement_at,
                              ob1_part_quote_place(t.other_text, s.shown_by, t.other_moved) AS shown_by_at
                       OFFSET 0) q
   ORDER BY g.judged_at, g.id;
END
$$;

COMMENT ON FUNCTION list_settled_parts(text, int, text, timestamptz, uuid, int) IS
  'The settled parts in one status (NULL for all), oldest judged first, at most 200 (161, SMD-4446): each part as its row holds it, with who decided it (reviewed_by, whether the decision named an agent, the kind recorded then and the registry''s now), and both thoughts as they are NOW: id, capture time, first 200 characters and whether the text goes on beyond them (_head_more), whether the text has moved since the part was judged, its trust (ingested for outside text), and the thought that supersedes it now, its newest successor by capture time, if one does. statement_in_text and shown_by_in_text say whether the holder''s text holds the statement and the other thought''s the words that show it, read as a part''s identity reads a statement (case, runs of white space and white space at either end folded): a text that has not moved since the part was judged holds what the consolidation pass found in it and is not judged again, and a text that has moved is asked for whole words (ob1_part_quote_place; ob1_quote_place: no letter or digit beside either end, an end that is a mark the pass took in not asked); where a text holds the row''s characters at the place ob1_part_quote_place gives, the _before and _after columns give up to p_context characters (120 by default, 0 to 500) either side of that place, with _more_before and _more_after saying whether the text goes on beyond each, and all are NULL otherwise. whole_id, whole_status, whole_verdict and whole_superseding_id are the whole-thought proposal on the same pair, if one stands (029 holds one a pair), whole_by_pass whether it is rejected by the pass''s own settle (067''s marker), not by a reviewer, and whole_note that settle''s note, which says why, NULL for any other. p_judge_key NULL lists every pass, or the parts of the pass with exactly that judge_key. The after-cursor, p_after_judged_at and p_after_id, both set or neither (a partial one is refused), starts past that row on the listing''s order; each row''s page_key holds a JSON array of its two values as text for the next call, and remaining counts the selection''s rows from this page''s first on, so remaining > the rows returned means more follow. judged_at is when the write''s transaction began, not commit order: a row committed after a page was read is passed over by that walk where its judged_at sorts at or before that page''s last row, and listed by the next walk from the top. SECURITY INVOKER: it reads settled_parts, thoughts and supersession_proposals as the caller, and ob1_agents through ob1_registry_kind. Reads only. Migration 161 / SMD-4446.';
