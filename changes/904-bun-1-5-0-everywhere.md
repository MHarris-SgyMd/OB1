# 904. Bun 1.5.0 everywhere — CI, the images and the forwarder's digest move from 1.4.3 together, and the tests that held 1.4.3's own behaviour hold either (SMD-5689)

**Why.** Bun 1.5.0 came out on 2026-12-18 and the maintainer's machine runs it, so a local run no longer matched CI: the consistency checker and four suites failed there on a clean main.

**What changed.**
- **The pins,** which check 33 holds to one version: every `bun-version`, every `FROM oven/bun`, the digest of `1.5.0-alpine`'s multi-arch index (`sha256:7e147893…`) in compose.yaml, the federated compose file and the agent runner's suites, and the run lines in docs and eval headers.
- **The capture extension's `sensitivity-patterns.json`,** generated again. `String.raw` keeps a non-ASCII character where 1.4.3 wrote its `\u` escape, so three patterns are spelt otherwise and match the same.
- **The podman forwarding probe** passes a host the kernel says can't be reached (`EHOSTUNREACH`). 1.4.3 called that a refusal, which passes; on 1.5.0 it failed the probe, and `canary.sh up` would have stopped the canary because a provider's machine was off. A network that forwards nothing gives no answer at all.
- **Tests and comments, besides.** No server, worker or migration code changes.

**What 1.5.0 changed under the tests.** Each row below failed on 1.5.0 and passes now. All but the checker's pass on 1.4.3 too.

| Where | What 1.5.0 does | Now |
|---|---|---|
| check 63 | words a missing entry point otherwise | the probe expects the new words |
| test-server, two rows whose client leaves | sends a streamed response's headers at once (1–2 ms, against 602, for a body that starts at 600 ms), so an abort rejects the body's read, not the fetch | both are caught |
| the forwarder's linger row | the first write after the forwarder let go succeeds, and the next fails | the client writes twice; the forwarder lets go at the same time on both |
| start-flags-check | adds a `note:` line when a start asked the registry for a package | compared without it, and a start that asked nothing must have none |
| test-store-sql [20] | prepares a statement again by itself when its result type changed, outside a transaction | the 0A000 control and the store's own read are read inside one, where both versions fail a `*` |
| test-plugins-sql | refuses a template object whose `raw` is enumerable | the test's own is not |
| the capture hook's long-text rows, and test-live [51]'s | finds a key after 48 MB of near-misses, on macOS and Linux; 1.4.3 missed one by 0.5 MB | see below |

**The windowed search stays** (SMD-4714). The hook runs on whatever Bun its user has, and one before 1.5 still loses a key in a long text without a word. The rows used to require that a search of the whole text miss the key, so they could not pass on 1.5.0. Now they ask first whether this Bun has the limit. On every Bun they run the scan, the redaction and the brain's tier with a credential rule that finds nothing in a text longer than one window's read, and hold the window's size to the smallest floor measured on 1.4.3 (352,528 characters, on Linux).

**What else the release notes change, checked against the tree.**
- **Connect errors.** `net.connect` reports the kernel's code (`ENETUNREACH`, `EHOSTUNREACH`) where 1.4.3 said `ECONNREFUSED`. `fetch` gives the same codes on both, measured on macOS and in Linux containers with and without a network, so the provider's outage rule and the hook's are not affected. The podman forwarding probe reads `net.connect`'s: a host that is off gives `EHOSTUNREACH` after 3.1 s, inside the probe's 5, and passes as above. Whether the probe still needs its route table is SMD-4834's.
- **`development: false` no longer turns on `reusePort`.** The n8n runner alone passes it, and one runner listens on its port.
- **`Bun.serve` defaults to production.** Nothing here relied on its development page.
- **A top-level await that cannot finish exits 13.** jev's held state keeps a timer, so it still waits.
- **`sql.array()` needs a type, and `PASSWORD` is not read.** Every call here gives a type, and nothing sets it.

**Under the images:** Alpine 3.24.4, from 3.24.2. The packages the images add move with it: the tier image's Postgres client is 16.16, still the 16 its build requires, and the runner's Python is 3.14.11.

**Held.** On 1.5.0:
- every CI step that needs no Docker stack, on macOS: the checks, the self-checks and the suites, the 31 Postgres runs among them (`test-live`'s six shards, `test-schema` at both widths, `test-upgrade`, `test-preflight`'s two shards), and the typechecks;
- 21 of the suites in `oven/bun:1.5.0` on Linux, 4 CPUs, no network;
- all seven images built, each answering `bun --version` 1.5.0: `db/tier.Dockerfile`'s and jev's, which no CI job builds, among them.

The changed suites pass on 1.4.3 as well. The full-stack job, the authorization proof of concept and the n8n round trip run in CI alone.

**Not taken.**
- **`@types/bun` stays at 1.4.0:** SMD-2900, whose target is now 1.5.0. The typechecks pass as they are.
- **Comments that say what was measured on 1.4.3** are history, and stay.
- **To try again on 1.5.0, each on its own ticket:** the SQL pool that wedges (SMD-3772), prepared statements on a database that is not UTF8 (SMD-3349), the 300 s fetch cut (SMD-1962).

**Review passes.**

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | On 1.5.0, the one Bun CI runs, the hook's suite passed with the scan's windowed search taken out, and test-live [51] had the same gap: the capped rule drove the search function alone | run-it | the scan, the redaction and the tier are run with the rule capped; both mutants fail |
| 1 | A window grown to 1 MiB passed on 1.5.0, too large for the Buns it is for | run-it | its reads are counted against 1.4.3's floor; the mutant fails |
| 1 | The forwarding probe failed for a host that is off, which its README says it passes | cold-read | measured on both versions, and passed; a row and a mutant |
| 1 | test-store-sql [20] passed with a store's read back at `SELECT *` | cold-read | the store's read is made in a transaction; the mutant fails |
| 1 | The record said test-live [51] passes on 1.4.3, and that it was not run there | cold-read | run there |
| 1 | Check 63's failure did not say which Bun's words it wants | cold-read | it names both |
