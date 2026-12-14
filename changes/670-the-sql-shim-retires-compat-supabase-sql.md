# 670. The SQL shim retires: compat/supabase-sql, its codemod, its CI job and its checker rules are deleted, now that no file imports it (SMD-3216)

PR 1 of SMD-3216's Work 3. PR 2 sweeps the docs and comments that still name the shim.

The shim let a vendored file leave PostgREST by changing one import line (SMD-1480, SMD-1798). The maintainer decided on 2026-10-22 to port or retire each of its importers rather than keep it, under SMD-2282's REST-core decision: a shim user read and wrote the brain's tables outside the REST core's keys, trust labels and audit. The last importer, editorial-policy's auditor, became a REST client in SMD-3320 PR 3.

**What changed** (PR 1).
- **Deleted:** `compat/supabase-sql/` (the shim, its conformance suite `test-compat.ts`, its package and lockfile) and `scripts/migrate-to-sql-shim.ts` (the codemod that rewrote a file's supabase-js import onto it and back).
- **CI:** the `compat-shim` job (its install, typecheck, conformance suite against Postgres, the migrated files' parse and the codemod's round trip) leaves `.github/workflows/brain-checks.yml`, with its names in `publish-test-counts`' needs, the aggregate job's needs and `MAY_SKIP`. `db/ci-parity.sh` drops its install, typecheck and suite. `.github/ci/changes.sh` charges `test-counts-page.ts` to no job, where the codemod's walk charged it to `compat-shim`, and its and `reads.sh`'s comments drop the job. `test-counts-page.ts`'s self-check takes another suite as its sample.
- **The consistency checker:**
  - **Check 11** keeps its rule that no vendored code file reaches `Deno`. Its second half, that a file importing the shim imports no specifier Bun cannot resolve, through the files it imports, retires with the shim, its import reader and probes with it.
  - **Check 18:** `compat/supabase-sql` leaves `TYPECHECKED_DIRS`.
  - **Check 22** keeps its guard, no runtime `@supabase/supabase-js`. Its advice is the REST core through `rest-client/`, or a plugin, where it was the codemod's command.
  - **Check 24** keeps its guard, no PostgREST from a script. A maintenance script's advice is a client of the REST core, where it was the shim.
  - **Check 53** loses the codemod's walk, which charged every code file the job read by content to `compat-shim`.
  - The kept-file entries, the job's always-run reason, and the codemod's parity note go. Probes that imported the shim import `rest-client` or `hono`, and expect what they did.

**Not here.**
- **The docs and comments** that still name the shim, as history or as advice: the READMEs, FORK.md, SETUP.md, MAINTAINING.md, the disposition doc, the template, and comments in `server-portable/store.ts` and `db/`. That sweep is PR 2, and the ticket's first Verify line, a `git grep` that finds only history, waits for it.
- **The `SUPABASE_URL` alias** in `server-portable/root.ts`, which the shim's servers read: SMD-4739's part 2, after this ticket.
