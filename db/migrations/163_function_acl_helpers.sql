-- =============================================================================
-- Migration 163: two helpers carry a function's grants across a change of its
--                signature — ob1_capture_function_acl and
--                ob1_replay_function_acl, with ob1_function_forms recording
--                which migration made each form they carry grants to
--                (SMD-4742)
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
--   1. ob1_function_forms: one row for each function form the replay put
--      grants on — its name and argument types, each by its schema and
--      internal name (`pg_catalog.int4, public.vector`), so the spelling
--      does not move with the search path — and the migration that made it.
--      Only the replay writes it.
--   2. ob1_capture_function_acl(migration, name, signatures): `migration` is
--      the calling file's number, `name` the function's, a plain lower-case
--      identifier, and `signatures` its argument types, the new form's first
--      and then each earlier form's, newest first. It returns a capture, a
--      JSON object as text: {"migration", "form" (the new form as listed),
--      "acl"}. The acl is '' when the new form stands (CREATE OR REPLACE
--      keeps its grants, so there is nothing to carry) or when no function
--      of that name stands (a file applied again after a later one dropped
--      the function, or a capture misplaced after the DROP — the reason it
--      runs before the DROP and the CREATE, which check 64 holds). Otherwise
--      it is the first earlier
--      form's proacl, '' where that is NULL (the default grants, which a new
--      form gets anyway). Where a function of that name stands but no listed
--      form matches, either a signature is mistyped or missing, or a later
--      file changed the signature again and this file is being re-applied
--      on its own (by hand, as preflight's remedies tell an operator, or by
--      a suite's per-file re-apply; a full `--reapply` runs the file that
--      made the first form again first, so the capture finds it listed).
--      ob1_function_forms tells the two apart:
--      where a form that stands was made by a migration numbered after the
--      caller's, the acl is '', as the hand-written ladder gave (the later
--      file drops the form this one makes, and carries the grants itself);
--      otherwise it raises (22023), naming the forms that stand, instead of
--      losing their grants. A name that is not a plain identifier is refused:
--      one qualified, quoted or upper-case would resolve for to_regprocedure
--      and match no pg_proc.proname, so the raise could never fire.
--   3. ob1_replay_function_acl(target, capture): refuses a capture that is
--      missing (the capture never ran, or another setting was read) or not
--      one, and a target that is not the form the capture named as new — a
--      list copied from an earlier file, its new form not put first, would
--      otherwise carry nothing and leave the new form PUBLIC's. It records
--      the target in ob1_function_forms under the capture's migration. With
--      an acl of '' it does nothing more. Otherwise it revokes every grant
--      the target holds, PUBLIC's included, then grants each EXECUTE item to
--      its grantee (PUBLIC for grantee 0), WITH GRANT OPTION where the item
--      held one: the DO block 148 runs.
--   A migration that changes a signature then reads, in its steps:
--     SELECT set_config('ob1.acl_<fn>', ob1_capture_function_acl(<NNN>,
--              '<fn>', ARRAY['<new arg types>', '<older arg types>', ...]),
--              false);
--     DROP FUNCTION IF EXISTS <fn>(<older arg types>); ...
--     CREATE OR REPLACE FUNCTION <fn>(<new args>) ...;
--     SELECT ob1_replay_function_acl('<fn>(<new arg types>)'::regprocedure,
--              current_setting('ob1.acl_<fn>', true));
--   Both helpers are SECURITY INVOKER, so the replay's GRANT and REVOKE run
--   as the migrator, which owns the function, as the DO blocks did. The
--   files through 148 stay as written: they are hashed, and the forms they
--   made have no ob1_function_forms row. A migration after this one replays
--   no captured ACL by hand, sets an `ob1.acl_` setting only from the
--   capture, passes the capture its own number, captures a function before
--   it drops or creates it, and replays only a setting its capture set
--   (check 64).
--
-- WHO READS
--   The migrator alone. EXECUTE on both functions is revoked from PUBLIC and
--   granted to no group, and the table is granted to no role: the migrator
--   owns all three. No ROLE_GRANTS row. test-schema's censuses of functions
--   held from PUBLIC and of tables a group names list them as the
--   migrator's.
--
-- SAFETY
--   One table and two functions added. No other table, column or function
--   is touched, and no row is written but the replay's own. MINOR under
--   MAINTAINING.md's versioning: new objects. test-schema [148].
--
-- Prerequisites
--   None: pg_proc, pg_type, aclexplode and to_regprocedure are Postgres's
--   own. Applied by `bun db/migrate.ts`. Re-applied: the table
--   and its rows are kept, both functions are replaced as they were, and
--   PUBLIC's EXECUTE is revoked again.
-- =============================================================================

CREATE TABLE IF NOT EXISTS ob1_function_forms (
  function_name text        NOT NULL,
  arg_types     text        NOT NULL,
  migration     integer     NOT NULL CHECK (migration > 0),
  recorded_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (function_name, arg_types)
);

COMMENT ON TABLE ob1_function_forms IS
  'Which migration made each function form that ob1_replay_function_acl carried grants to: the name, the argument types each by schema and internal name (pg_catalog.int4, public.vector), and the migration''s number. ob1_capture_function_acl reads it to tell a file applied again on its own under a later change of a signature from a list that misses the form that stands. Forms made before migration 163 have no row. Written only by the replay. Migration 163 (SMD-4742).';

CREATE OR REPLACE FUNCTION ob1_capture_function_acl(p_migration integer, p_name text, p_signatures text[])
RETURNS text
LANGUAGE plpgsql
STABLE
AS $$
DECLARE
  v_sig   text;
  v_oid   oid;
  v_forms text;
  v_later boolean;
  v_new   text;
BEGIN
  IF p_migration IS NULL OR p_name IS NULL OR p_signatures IS NULL OR cardinality(p_signatures) = 0 THEN
    RAISE EXCEPTION USING
      MESSAGE = 'ob1_capture_function_acl needs the calling migration''s number, a function name and its signatures, the new form''s first',
      ERRCODE = 'invalid_parameter_value';
  END IF;
  -- Compared with pg_proc.proname below, so a plain identifier only.
  IF p_name !~ '^[a-z_][a-z0-9_]*$' THEN
    RAISE EXCEPTION USING
      MESSAGE = format('ob1_capture_function_acl: %L is not a plain lower-case function name', p_name),
      HINT = 'Name the function unqualified, unquoted and in lower case; the search path finds it.',
      ERRCODE = 'invalid_parameter_value';
  END IF;
  v_new := format('%s(%s)', p_name, p_signatures[1]);
  -- The new form stands: CREATE OR REPLACE keeps its grants.
  IF to_regprocedure(v_new) IS NOT NULL THEN
    RETURN jsonb_build_object('migration', p_migration, 'form', v_new, 'acl', '')::text;
  END IF;
  -- The first earlier form that stands, newest first.
  FOREACH v_sig IN ARRAY p_signatures[2:] LOOP
    v_oid := to_regprocedure(format('%s(%s)', p_name, v_sig));
    IF v_oid IS NOT NULL THEN
      RETURN jsonb_build_object('migration', p_migration, 'form', v_new,
                                'acl', COALESCE((SELECT p.proacl::text FROM pg_proc p WHERE p.oid = v_oid), ''))::text;
    END IF;
  END LOOP;
  -- No listed form stands. Where one of that name does, either the list
  -- misses it, and carrying nothing would lose its grants without a word, or
  -- a later file changed the signature again and this one is re-applied: the
  -- later file made a form that stands, drops the one this file makes, and
  -- carries the grants itself.
  SELECT string_agg(p.oid::regprocedure::text, ', ' ORDER BY p.oid::regprocedure::text),
         COALESCE(bool_or(f.migration > p_migration), false)
    INTO v_forms, v_later
    FROM pg_proc p
    LEFT JOIN ob1_function_forms f ON f.function_name = p.proname
                                  AND f.arg_types = (SELECT COALESCE(string_agg(format('%I.%I', n.nspname, t.typname), ', ' ORDER BY a.ord), '')
                                     FROM unnest(p.proargtypes::oid[]) WITH ORDINALITY AS a(typ, ord)
                                     JOIN pg_type t ON t.oid = a.typ JOIN pg_namespace n ON n.oid = t.typnamespace)
   WHERE p.proname = p_name AND pg_function_is_visible(p.oid);
  IF v_forms IS NOT NULL AND NOT v_later THEN
    RAISE EXCEPTION USING
      MESSAGE = format('ob1_capture_function_acl: no signature listed for %s matches a form that stands (%s)', p_name, v_forms),
      HINT = 'A signature in the list is mistyped or missing. List the new form first, then every earlier form, newest first.',
      ERRCODE = 'invalid_parameter_value';
  END IF;
  RETURN jsonb_build_object('migration', p_migration, 'form', v_new, 'acl', '')::text;
END;
$$;

CREATE OR REPLACE FUNCTION ob1_replay_function_acl(p_target regprocedure, p_capture text)
RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
  v_cap  jsonb;
  v_acl  text;
  v_item record;
BEGIN
  IF p_target IS NULL THEN
    RAISE EXCEPTION USING
      MESSAGE = 'ob1_replay_function_acl needs the function to replay onto',
      ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_capture IS NULL OR p_capture = '' THEN
    RAISE EXCEPTION USING
      MESSAGE = format('ob1_replay_function_acl: nothing was captured for %s', p_target),
      HINT = 'Call ob1_capture_function_acl before the drop, and read the setting it was put in.',
      ERRCODE = 'invalid_parameter_value';
  END IF;
  BEGIN
    v_cap := p_capture::jsonb;
  EXCEPTION WHEN invalid_text_representation THEN
    v_cap := NULL;
  END;
  IF jsonb_typeof(v_cap) IS DISTINCT FROM 'object' OR jsonb_typeof(v_cap->'migration') IS DISTINCT FROM 'number'
     OR jsonb_typeof(v_cap->'form') IS DISTINCT FROM 'string' OR jsonb_typeof(v_cap->'acl') IS DISTINCT FROM 'string' THEN
    RAISE EXCEPTION USING
      MESSAGE = format('ob1_replay_function_acl: %L is not what ob1_capture_function_acl returns', left(p_capture, 200)),
      ERRCODE = 'invalid_parameter_value';
  END IF;
  -- The capture's new form, as its list named it, must be the target: a list
  -- copied from an earlier file names a form the migration has just dropped.
  IF to_regprocedure(v_cap->>'form') IS DISTINCT FROM p_target THEN
    RAISE EXCEPTION USING
      MESSAGE = format('ob1_replay_function_acl: the capture named %s as the new form, not %s', v_cap->>'form', p_target),
      HINT = 'The capture''s list names the new form first.',
      ERRCODE = 'invalid_parameter_value';
  END IF;
  INSERT INTO ob1_function_forms (function_name, arg_types, migration)
  SELECT p.proname, (SELECT COALESCE(string_agg(format('%I.%I', n.nspname, t.typname), ', ' ORDER BY a.ord), '')
                       FROM unnest(p.proargtypes::oid[]) WITH ORDINALITY AS a(typ, ord)
                       JOIN pg_type t ON t.oid = a.typ JOIN pg_namespace n ON n.oid = t.typnamespace),
         (v_cap->>'migration')::integer
    FROM pg_proc p WHERE p.oid = p_target
  ON CONFLICT (function_name, arg_types) DO UPDATE SET migration = EXCLUDED.migration, recorded_at = now();
  -- Nothing to carry, or the old form had the default grants, which a new
  -- form has already.
  v_acl := v_cap->>'acl';
  IF v_acl = '' THEN
    RETURN;
  END IF;
  EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', p_target);
  FOR v_item IN
    SELECT DISTINCT a.grantee FROM pg_proc p, aclexplode(p.proacl) AS a
     WHERE p.oid = p_target AND a.grantee <> 0
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %s', p_target, quote_ident(pg_get_userbyid(v_item.grantee)));
  END LOOP;
  FOR v_item IN SELECT a.grantee, a.privilege_type, a.is_grantable FROM aclexplode(v_acl::aclitem[]) AS a LOOP
    IF v_item.privilege_type = 'EXECUTE' THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %s%s', p_target,
                     CASE WHEN v_item.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(v_item.grantee)) END,
                     CASE WHEN v_item.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END);
    END IF;
  END LOOP;
END;
$$;

REVOKE ALL ON FUNCTION ob1_capture_function_acl(integer, text, text[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION ob1_replay_function_acl(regprocedure, text) FROM PUBLIC;

COMMENT ON FUNCTION ob1_capture_function_acl(integer, text, text[]) IS
  'Before a migration drops a function''s old form to change its signature: what to carry, as text — {"migration", "form", "acl"}, for ob1_replay_function_acl. p_migration is the calling file''s number, p_name a plain lower-case function name, p_signatures argument types, the new form''s first, then each earlier form''s, newest first. The acl is '''' when the new form stands (CREATE OR REPLACE keeps its grants) or no function of that name stands; else the first earlier form''s proacl, '''' where it holds the default grants. Where a function of that name stands in no listed form: the acl is '''' when ob1_function_forms says a form that stands was made by a later migration (a file applied again on its own under a later change of the signature); otherwise it raises (22023), so a mistyped or missing signature cannot lose the grants unsaid. The migrator''s: EXECUTE is not PUBLIC''s. Migration 163 (SMD-4742).';

COMMENT ON FUNCTION ob1_replay_function_acl(regprocedure, text) IS
  'After a migration creates a function''s new form: replays what ob1_capture_function_acl returned onto it. Refuses (22023) a capture missing or malformed, and a target that is not the form the capture named as new. Records the target in ob1_function_forms under the capture''s migration; with an acl of '''' does nothing more. Otherwise revokes every grant the target holds, PUBLIC''s included, then grants each EXECUTE item to its grantee (PUBLIC for grantee 0), WITH GRANT OPTION where the item held one. Runs as its caller, the migrator, which owns the target. EXECUTE is not PUBLIC''s. Migration 163 (SMD-4742).';
