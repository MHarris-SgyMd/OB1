-- =============================================================================
-- Migration 178: the fifteenth release — ob1_config.schema_version = 2.4.0
--                (the cut MAINTAINING.md's "Cutting a release" orders, SMD-1804/SMD-1860)
-- =============================================================================
--
-- WHY
--   168 wrote 2.3.0, the fourteenth release, as the last file of the range it
--   froze (148..168). Since then nine migrations landed, 169 to 177: a
--   parent's children link (SMD-5218: 169), the entity listing's indexes
--   (SMD-2993: 170), a settled part's decision and a pending proposal set
--   stale on request (SMD-4446: 171, 175), priority override findings
--   (SMD-5390: 172), support records (SMD-3896: 173), ticket approvals
--   (SMD-5000: 174), a ticket text's provenance (SMD-5001: 176) and what
--   correcting a thought touches (SMD-3897: 177).
--
--   main carries no `bump: major` fragment, so the release rule makes this cut
--   a minor: 2.4.0, the range 169..178 frozen by releases.json, and this file
--   its last member: a brain at 178 is exactly the release, preflight's
--   schema-version row says so beside the ledger's highest migration, and a
--   brain migrated past 178 is "past the range its version names" until the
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
--     081, 083, 089, 103, 121, 146, 147 and 168 do. A plain constant — not an
--     OB1_* env value — so there is no shell-vs-record disagreement for
--     --reapply to refuse; under --reapply every file re-runs in order and this
--     later write wins.
--
-- SAFETY
--   Idempotent (ON CONFLICT DO UPDATE). No schema change — one config row — so a
--   brain at 177 applies it in milliseconds; the release job's stack proves the
--   range on the published images before the release exists.
-- =============================================================================

INSERT INTO ob1_config (key, value) VALUES
  ('schema_version', '2.4.0')
ON CONFLICT (key) DO UPDATE
  SET value = EXCLUDED.value, updated_at = now();
