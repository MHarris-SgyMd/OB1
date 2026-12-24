-- =============================================================================
-- Migration 168: the fourteenth release — ob1_config.schema_version = 2.3.0
--                (the cut MAINTAINING.md's "Cutting a release" orders, SMD-1804/SMD-1860)
-- =============================================================================
--
-- WHY
--   147 wrote 2.2.0, the thirteenth release, as the only file of the range it
--   froze (147..147). Since then twenty migrations landed, 148 to 167: the
--   re-tag path (SMD-2298: 148, 150), a thought's validity and the subject
--   repository (SMD-3887: 149, 153, 155), settled parts (SMD-4446: 151, 154,
--   163, 164, 165), a claim's renewal count (SMD-4540: 152), the agenda's gated
--   key (SMD-4594: 156, 157), a claim's waiting state and the review list
--   (SMD-4596: 158, 159; SMD-4716: 161), listen stream orders (SMD-4493: 160),
--   thought mentions (SMD-3339: 162), the function grant helpers (SMD-4742:
--   166) and a claim's place (SMD-5193: 167).
--   main carries no `bump: major` fragment, so the release rule makes this cut
--   a minor: 2.3.0, the range 148..168 frozen by releases.json, and this file
--   its last member: a brain at 168 is exactly the release, preflight's
--   schema-version row says so beside the ledger's highest migration, and a
--   brain migrated past 168 is "past the range its version names" until the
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
--     081, 083, 089, 103, 121, 146 and 147 do. A plain constant — not an OB1_*
--     env value — so there is no shell-vs-record disagreement for --reapply to
--     refuse; under --reapply every file re-runs in order and this later write
--     wins.
--
-- SAFETY
--   Idempotent (ON CONFLICT DO UPDATE). No schema change — one config row — so a
--   brain at 167 applies it in milliseconds; the release job's stack proves the
--   range on the published images before the release exists.
-- =============================================================================

INSERT INTO ob1_config (key, value) VALUES
  ('schema_version', '2.3.0')
ON CONFLICT (key) DO UPDATE
  SET value = EXCLUDED.value, updated_at = now();
