-- =============================================================================
-- Migration 186: the sixteenth release — ob1_config.schema_version = 2.5.0
--                (the cut MAINTAINING.md's "Cutting a release" orders, SMD-1804/SMD-1860)
-- =============================================================================
--
-- WHY
--   178 wrote 2.4.0, the fifteenth release, as the last file of the range it
--   froze (169..178). Since then seven migrations landed, 179 to 185:
--   a thought's valid window on its row and on the reads (SMD-2011: 179,
--   183), coordinator runs (SMD-5500: 180), forget_thought's account of
--   support records (SMD-5472: 181), a derived_from source in no support set
--   (SMD-5645: 182), the grounding rule (SMD-1733: 184) and the agent
--   decider's rule (SMD-5605: 185).
--
--   main carries no `bump: major` fragment, so the release rule makes this cut
--   a minor: 2.5.0, the range 179..186 frozen by releases.json, and this file
--   its last member: a brain at 186 is exactly the release, preflight's
--   schema-version row says so beside the ledger's highest migration, and a
--   brain migrated past 186 is "past the range its version names" until the
--   next cut.
--
--   The version is plain MAJOR.MINOR.PATCH (SMD-3317): the frozen upstream pin
--   is kept as data (releases.json's `upstream` key), not as a suffix.
--
--   The literal below is held equal to db/version.mjs's BRAIN_VERSION by
--   check-consistency's 17d (the highest schema_version writer is the current
--   version), and scripts/assemble-release.ts refuses --write until both say
--   the version it is about to record.
--
-- WHAT
--   * Upsert ob1_config.schema_version, as 044, 048, 051, 057, 062, 072, 076,
--     081, 083, 089, 103, 121, 146, 147, 168 and 178 do. A plain constant — not an
--     OB1_* env value — so there is no shell-vs-record disagreement for
--     --reapply to refuse; under --reapply every file re-runs in order and this
--     later write wins.
--
-- SAFETY
--   Idempotent (ON CONFLICT DO UPDATE). No schema change — one config row — so a
--   brain at 185 applies it in milliseconds; the release job's stack proves the
--   range on the published images before the release exists.
-- =============================================================================

INSERT INTO ob1_config (key, value) VALUES
  ('schema_version', '2.5.0')
ON CONFLICT (key) DO UPDATE
  SET value = EXCLUDED.value, updated_at = now();
