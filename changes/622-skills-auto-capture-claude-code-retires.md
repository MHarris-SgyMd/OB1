# 622. `skills/auto-capture-claude-code` retires — its hook captured nothing, and `recipes/session-capture-hook` replaces it (SMD-4734)

**What changed.**

- **Deleted:** `skills/auto-capture-claude-code/`, which held `README.md`, `SKILL.md`, `metadata.json` and the 393-line `session-end-capture.mjs`. It was Alan Shurafa's Claude Code adapter for Jared Irish's `skills/auto-capture`. Nothing imported it, and no index table listed it.
- **Kept:** `skills/auto-capture`, the prompt-only base skill. It never named the adapter, and promises no background capture. Whether it still earns its place beside `skills/session-summary` is SMD-4802.
- **The checker:** check 54's three counted name exceptions for the directory go. `KEPT.UPSTREAM` keeps its other rows.
- **`recipes/session-capture-hook/README.md`:** the section about the adapter is a history line now, headed "Relationship to the retired auto-capture adapter". It names the adapter as the one this recipe replaced, with no link to the deleted directory.
- **`docs/vendored-disposition.md`:** a "retired outside the four directories" line names the adapter, its author, why it captured nothing, and its replacement. The rollup's 87 artifacts count `integrations/`, `recipes/`, `schemas/` and `docs/drafts/` alone, so no count changes.

**Why.** The hook's parser looked for `Human:` and `Assistant:` lines. Claude Code writes its transcript as JSONL, so every run found no user turns, fewer than its floor of three. It logged `skipped:too_short` and exited: it never reached its post or its retry queue. As a Stop hook it did so after every assistant turn, not once at a session's end.

Had it found three user turns, it would have posted the transcript, with a full-access key, to `${SUPABASE_URL}/functions/v1/open-brain-rest/ingest`, upstream's Supabase Edge Function path. Daemonic Brain runs no Supabase: here `SUPABASE_URL` names a Postgres database, which `fetch` refuses, and SMD-1931 retired the `open-brain-rest` integration.

Its README said it "reaches nothing" and left its fate to SMD-1795 and SMD-1802; SMD-1802 closed with it listed under "Not taken", and SMD-1795's children did not name it. `recipes/session-capture-hook` does the job over MCP, with a capture-only key and a secret scan.

**A minor, not a patch.** `skills/` ships in no image (`.dockerignore` excludes it) and in no release asset, so it is outside the version contract (MAINTAINING.md, "Versioning"). A removal there is a minor, with an upgrade line.

**Held.**
- Run against a real Claude Code transcript of 111,000 lines, the deleted script logged `turns=0 disposition=skipped:too_short` and wrote nothing (review pass 1).
- `bun scripts/check-consistency.ts` passes, with no dangling name-exception row and no link to the deleted directory.
- The remaining skills' metadata validates against `.github/metadata.schema.json` (check 1).
- `git grep -n auto-capture-claude-code` outside `changes/` finds the disposition line and the session hook's history line. The ticket's Verify listed `changes/`, `CHANGELOG.md` and the disposition line; its Work also asked for the history line, which names the skill too. `CHANGELOG.md` gains its line at the next cut.
