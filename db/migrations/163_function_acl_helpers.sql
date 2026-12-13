-- =============================================================================
-- Migration 163: two helpers carry a function's grants across a change of its
--                signature — ob1_capture_function_acl and
--                ob1_replay_function_acl (SMD-4742)
-- =============================================================================
--
-- WHY
--   CREATE OR REPLACE cannot change a function's argument list, so a
--   migration that changes one drops the old form and creates the new one,
--   which starts with the default grants. 020 began the hand-written way of
--   keeping what an operator granted on the old form, and 17 more files
--   pasted it (021, 032, 033, 037 to 041, 046, 060, 061, 073 to 075, 088,
--   099, 148):
--   1. before the drop, a CASE ladder over every earlier signature reads
--      the pg_proc.proacl of whichever form stands into a session setting;
--   2. the old forms are dropped and the new one created;
--   3. a DO block revokes the new form's grants and replays the captured
--      EXECUTE items onto it, a grant option kept.
--   A signature mistyped in the ladder fails silently: no rung matches, the
--   capture is empty, the replay returns at once, and the grants are lost
--   with no error. (A mistyped signature in the replay's REVOKE or GRANT
--   raises.) 148's ladder has five rungs, and its replay restates the
--   11-argument signature four times.
--
-- WHAT
--   1. ob1_capture_function_acl(name, signatures): `signatures` are argument
--      lists, the new form's first and then each earlier form's, newest
--      first. It returns '' when the new form stands (CREATE OR REPLACE
--      keeps its grants, so there is nothing to carry) or when no function
--      of that name stands (a fresh brain). Otherwise it returns the first
--      earlier form's proacl as text, '' where that is NULL (the default
--      grants, which a new form gets anyway). Where a function of that name
--      stands but no listed form matches, a signature is mistyped or
--      missing, so it raises (22023) naming the forms that stand, instead
--      of returning '' and losing their grants.
--   2. ob1_replay_function_acl(target, acl): does nothing when `acl` is
--      NULL or ''. Otherwise it revokes every grant the target holds,
--      PUBLIC's included, then grants each EXECUTE item of `acl` to its
--      grantee (PUBLIC for grantee 0), WITH GRANT OPTION where the item
--      held one. That is the DO block 148 runs, with `target` a
--      regprocedure, so a mistyped target fails at the cast.
--   A migration that changes a signature then reads, in its steps:
--     SELECT set_config('ob1.acl_<fn>', ob1_capture_function_acl('<fn>',
--              ARRAY['<new args>', '<older args>', ...]), false);
--     DROP FUNCTION IF EXISTS <fn>(<older args>); ...
--     CREATE OR REPLACE FUNCTION <fn>(<new args>) ...;
--     SELECT ob1_replay_function_acl('<fn>(<new args>)'::regprocedure,
--              current_setting('ob1.acl_<fn>', true));
--   Both helpers are SECURITY INVOKER, so the replay's GRANT and REVOKE run
--   as the migrator, which owns the function, as the DO blocks did. The
--   files through 148 stay as written: they are hashed. A migration after
--   this one writes no `aclexplode(v_acl` of its own (check 64).
--
-- WHO READS
--   The migrator alone. EXECUTE is revoked from PUBLIC and granted to no
--   group: the migrator owns both functions, and an owner keeps EXECUTE.
--   No ROLE_GRANTS row. test-schema's census of functions held from PUBLIC
--   names them as the migrator's.
--
-- SAFETY
--   Two functions added. No table, column or other function is touched,
--   and no row is written. MINOR under MAINTAINING.md's versioning: new
--   functions. test-schema [148].
--
-- Prerequisites
--   None: pg_proc, aclexplode and to_regprocedure are Postgres's own.
--   Applied by `bun db/migrate.ts`. Re-applied: both functions are replaced
--   as they were, and PUBLIC's EXECUTE is revoked again.
-- =============================================================================

CREATE OR REPLACE FUNCTION ob1_capture_function_acl(p_name text, p_signatures text[])
RETURNS text
LANGUAGE plpgsql
STABLE
AS $$
DECLARE
  v_sig   text;
  v_oid   oid;
  v_forms text;
BEGIN
  IF p_name IS NULL OR p_name = '' OR p_signatures IS NULL OR cardinality(p_signatures) = 0 THEN
    RAISE EXCEPTION USING
      MESSAGE = 'ob1_capture_function_acl needs a function name and its signatures, the new form''s first',
      ERRCODE = 'invalid_parameter_value';
  END IF;
  -- The new form stands: CREATE OR REPLACE keeps its grants.
  IF to_regprocedure(format('%s(%s)', p_name, p_signatures[1])) IS NOT NULL THEN
    RETURN '';
  END IF;
  -- The first earlier form that stands, newest first.
  FOREACH v_sig IN ARRAY p_signatures[2:] LOOP
    v_oid := to_regprocedure(format('%s(%s)', p_name, v_sig));
    IF v_oid IS NOT NULL THEN
      RETURN COALESCE((SELECT p.proacl::text FROM pg_proc p WHERE p.oid = v_oid), '');
    END IF;
  END LOOP;
  -- No listed form stands. Where one of that name does, the list misses it:
  -- returning '' would lose its grants without a word.
  SELECT string_agg(p.oid::regprocedure::text, ', ' ORDER BY p.oid::regprocedure::text) INTO v_forms
    FROM pg_proc p WHERE p.proname = p_name AND pg_function_is_visible(p.oid);
  IF v_forms IS NOT NULL THEN
    RAISE EXCEPTION USING
      MESSAGE = format('ob1_capture_function_acl: no signature listed for %s matches a form that stands (%s)', p_name, v_forms),
      HINT = 'A signature in the list is mistyped or missing. List the new form first, then every earlier form, newest first.',
      ERRCODE = 'invalid_parameter_value';
  END IF;
  RETURN '';
END;
$$;

CREATE OR REPLACE FUNCTION ob1_replay_function_acl(p_target regprocedure, p_acl text)
RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
  v_item record;
BEGIN
  IF p_target IS NULL THEN
    RAISE EXCEPTION USING
      MESSAGE = 'ob1_replay_function_acl needs the function to replay onto',
      ERRCODE = 'invalid_parameter_value';
  END IF;
  -- Nothing captured, or the old form had the default grants, which a new
  -- form has already.
  IF p_acl IS NULL OR p_acl = '' THEN
    RETURN;
  END IF;
  EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', p_target);
  FOR v_item IN
    SELECT DISTINCT a.grantee FROM pg_proc p, aclexplode(p.proacl) AS a
     WHERE p.oid = p_target AND a.grantee <> 0
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %s', p_target, quote_ident(pg_get_userbyid(v_item.grantee)));
  END LOOP;
  FOR v_item IN SELECT a.grantee, a.privilege_type, a.is_grantable FROM aclexplode(p_acl::aclitem[]) AS a LOOP
    IF v_item.privilege_type = 'EXECUTE' THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %s%s', p_target,
                     CASE WHEN v_item.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(v_item.grantee)) END,
                     CASE WHEN v_item.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END);
    END IF;
  END LOOP;
END;
$$;

REVOKE ALL ON FUNCTION ob1_capture_function_acl(text, text[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION ob1_replay_function_acl(regprocedure, text) FROM PUBLIC;

COMMENT ON FUNCTION ob1_capture_function_acl(text, text[]) IS
  'Before a migration drops a function''s old form to change its signature: the grants to carry, as text. p_signatures are argument lists, the new form''s first, then each earlier form''s, newest first. Returns '''' when the new form stands (CREATE OR REPLACE keeps its grants) or no function of that name stands; else the first earlier form''s proacl, '''' where it holds the default grants. Raises (22023) where a function of that name stands but no listed form matches, so a mistyped or missing signature cannot lose the grants unsaid. The migrator''s: EXECUTE is not PUBLIC''s. Migration 163 (SMD-4742).';

COMMENT ON FUNCTION ob1_replay_function_acl(regprocedure, text) IS
  'After a migration creates a function''s new form: replays what ob1_capture_function_acl returned onto it. Nothing on NULL or ''''. Otherwise revokes every grant the target holds, PUBLIC''s included, then grants each EXECUTE item to its grantee (PUBLIC for grantee 0), WITH GRANT OPTION where the item held one. Runs as its caller, the migrator, which owns the target. EXECUTE is not PUBLIC''s. Migration 163 (SMD-4742).';
