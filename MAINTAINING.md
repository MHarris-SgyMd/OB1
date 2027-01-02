# MAINTAINING.md — how Daemonic Brain is versioned, released, deployed and checked

Daemonic Brain grew out of [Open Brain](https://github.com/NateBJones-Projects/OB1):
it began as a fork of that tree at `9543c29` (2026-08-30), and is a project in
its own right (decided 2026-11-04, SMD-3765). It takes nothing further from
upstream and keeps no parity. [`FORK.md`](FORK.md) is the record of the fork
era: the pin, changes 1–17, the detach and how rebases ran.

This file is for whoever changes the code: the version scheme and what it
covers, cutting a release, the one deployment, CI and its checks, how a review
pass records what it caught, and the issues left open on purpose.
[`README.md`](README.md) is the front door for a reader and
[`SETUP.md`](SETUP.md) for an operator. The record of every change from 18 on is
one file under [`changes/`](changes/README.md), indexed there.

---

## Versioning

Daemonic Brain ships continuously from `main`, so for a long time nothing named
what shipped: one tag (the upstream pin, FORK.md's "The pin"), no releases,
and a brain identified only by the highest migration its ledger recorded. The
version scheme (SMD-1804) gives it a name:

```
MAJOR.MINOR.PATCH
```

Plain SemVer from 2.0.0 (SMD-3317). The releases before it, 1.0.0 to 1.9.0,
carried the upstream pin as build metadata (`1.0.0+upstream.9543c29`). The pin is
frozen now (SMD-1256), so the version no longer spells it: FORK.md's "The pin"
names it once, and each release goes on recording it as data, in
`releases.json`'s `upstream` key and the release notes' "upstream pin" line. The two forms order by
their cores (build metadata takes no part). The bump is chosen by the
contracts the project already enforces — the rules are here, and checked, not
remembered:

- **MAJOR** — a change a client sees. One of these:
  - A migration changes a shipped function's signature or return shape so that
    a positional call resolves to another form or to none, or a reader that
    takes columns by position reads something else (020's `match_thoughts`,
    014's sentinel).
  - A shipped table, column or index a client can see is dropped or renamed.
  - The MCP tool surface changes incompatibly: a tool removed, or an argument's
    meaning changed.
  - A command a shipped image runs loses a flag or a named value, or one changes
    meaning: `ob1-migrate`'s `migrate.ts` flags and its `--groups` names, for
    example (SMD-3325 retires `--baseline` this way).
  - A URL, route, port, transport or setting stops answering, where something
    inside the version contract (below) gives it to a configured client. The
    origin root that the proxy's `/mcp` replaced closed this way with 2.0.0
    (SMD-2306, SMD-2532).

  A client written against `N.x` keeps working on `N.y`. A URL it was given goes
  only after a release has said so on every answer, in a `Deprecation` header,
  and a cut removes it no sooner than two weeks after that release (SMD-3057).
- **MINOR** — an additive migration (a new function; a new column with
  `IF NOT EXISTS`; an index swapped under the same names), a new tool, a new
  REST route (SMD-4493), a new worker, a new preflight check, or a surface
  marked deprecated (SemVer §7;
  the root URL's `Deprecation` header, SMD-2306). A shipped function changed
  only additively is a MINOR too — a trailing parameter with a default, a
  trailing output column, or an older form dropped and created anew — when
  every caller in the tree resolves the new signature and every reader keys
  its columns by name (046, 058, 059, 061 and 070 each argued this before the
  rule said it: SMD-2324). So is a removal outside the version contract, with
  an upgrade line in its fragment.
- **PATCH** — no schema change: server, docs, evals, tests, or a migration that
  only re-comments (028, 043).

**What the version contract covers** (SMD-2687). A version speaks for what a
release ships, and for nothing else:
- **Its two images.** `ob1-server` (`server-portable/Dockerfile`: the MCP server,
  the REST core, the operator GUI and the plugins). `ob1-migrate`
  (`db/Dockerfile`: `migrate.ts` and the migrations).
- **The files it attaches** (`scripts/release-artifacts.ts`, `ASSETS`):
  - `deploy/compose.yaml` with its profiles;
  - the digest-pinned `compose.release.yaml`;
  - the settings `.env.example` names;
  - the four opt-in overlays: `compose.api-public.yaml` (`/api`),
    `compose.hooks-public.yaml`, `compose.grafana-port.yaml` and
    `compose.grafana-public.yaml`.

The authorization server (`deploy/auth/`) is inside through `compose.yaml`'s
`auth` profile. It ships as source, not as an image, so that profile needs a
checkout until SMD-3328 publishes one.

A URL, route, port or setting that any of these gives a client falls under the
MAJOR rule. Outside the contract nothing is a MAJOR: a removal there is a
MINOR, with an upgrade line. Two things sit outside it:
- **Maintainer tooling**, which a release neither attaches nor builds into an
  image: `deploy/compose.host-ports.yaml`, the edge (`deploy/edge/`), the
  federated coordinator (`deploy/federated/`), the scripts under `deploy/`
  (`canary.sh` and its `canary-env.py` and `forwarding.sh`,
  `canary-upgrade.sh`, `tier.sh`, the `lib.sh` those three source,
  `instance.ts`, `smoke.sh`) and the `db/` scripts the migrator does not
  carry.
- **Vendored code**: `integrations/`, `extensions/` and the `recipes/` servers,
  which no image carries.

The cuts decided this before it was written here:
- v1.6.0 stayed a minor though SMD-2294 dropped the tier stack's own ports and
  settings, since `compose.tiers.yaml` was the maintainer's promotion pipeline,
  not a client's setup.
- v1.7.0 stayed a minor though SMD-1931 deleted six vendored integrations.
- SMD-2878's retirement of `compose.tiers.yaml` ships in 2.0.0 as a minor change.

A fragment that removes a URL, port or setting from a shipped file, or deletes
vendored code, says in one sentence which side of this line it falls on
(`changes/README.md`).

**The brain reports its version.** Migration 044 writes `schema_version` into
`ob1_config`; `preflight` prints it beside the ledger's highest migration and
warns, by name, when a brain is past both its version's range and the server's
own tree, or a server is older than the brain it serves; a brain past the range
but within the server's tree, as every brain on main is between cuts, is ok, its
unreleased tail named (SMD-2070). `db/version.mjs` is the one definition of the current version
(`BRAIN_VERSION`), and `migrate.ts --dry-run` names the release each pending
migration belongs to. 044 wrote `0.0.0+upstream.9543c29`, the pre-first-release
baseline; each cut appends the migration that writes its version as the last file
of the range it freezes — 048 writes `1.0.0+upstream.9543c29`, the first release;
051 writes `1.1.0+upstream.9543c29`, the second; from 2.0.0 the stamp is the plain
version (`2.0.0`). The server reports its own at
runtime — the MCP `initialize` reply, the `brain_info` tool and `GET /health` with a
key — from `server-portable/version.ts`, generated from `db/version.mjs`,
`releases.json` and `db/migrations/` by `scripts/gen-version.ts` and round-tripped
by check-consistency's 17e (SMD-2041).

**A release is a tag naming three things**: the migration range it closes
(the first cut, `001..048`; the second, `049..051`), the server commit, and the upstream pin
(recorded as data beside the version, not in it, from 2.0.0). The committed
`releases.json` is the machine-readable mirror CI reads with no network. Migrations
inside a released range are **frozen** — the ledger's sha check already refuses
drift at apply time; `check-consistency` adds the rule that a renumber or
edit of a released migration fails at review time (a released migration is
append-only; add a new file). A migration on `main` that no release has frozen
yet is held too, since a brain that runs `main` has applied it, and so is a
plugin's migration (`plugins/<name>/migrations/`): a step of the
`Repo consistency` job runs `scripts/check-migration-edits.ts`, which refuses a
change that modifies, deletes or renames one, read against `main` (SMD-5347).

**The change counter is retired.** Numbered `### N.` sections were assigned by
hand at PR time, so every merge of `main` while a PR was in review renumbered a
section and its cross-references. A PR ships a fragment, `changes/smd-NNNN.md`
(front matter — `type`, `bump`, `tickets`, `migrations` — and a `## Changelog`
and a `## Record` body, `## FORK` before SMD-3765), with no change number; one
pull request of a ticket that lands as several may ship its own,
`changes/smd-NNNN-<piece>.md` (SMD-4630); the
release step assigns the numbers once, at assembly, writing each fragment as the next
`changes/NNN-<slug>.md` in merge order and regenerating the index in
[`changes/README.md`](changes/README.md) (SMD-1804, SMD-1917). A fragment needs no
edit to the index, which lists numbered changes alone, so adding a fragment
never moves it — a cut does, or a numbered record's retitle (SMD-2084).
Changes 1–103 keep their numbers — the code comments cite them — as FORK.md's
table and the files they are. This file and FORK.md hold no numbered heading
(`### 1.`), a procedure's included: a numbered change is a file under
`changes/`, and a procedure's steps are a plain numbered list (check 15,
SMD-3795).

`CHANGELOG.md` (root, **Keep a Changelog 1.1.0**) is the short page beside the
record in `changes/`: `## [Unreleased]` first, one dated section per release with
entries under the six headings, each entry ending in its ticket and migration
numbers. The release step writes it and the change files from the same
fragments in one commit, and `check-consistency` pairs the two both ways.
Conventional Commits is **not** adopted — the fragment's fields give tooling
what it needs, and the `[core]` prefix (`[fork]` until SMD-3765) and
`(caught: …)` tags stay. (The orphaned `.github/release-drafter.yml`, an
upstream leftover no workflow ran, is removed so there is one release mechanism.)

## Cutting a release

A cut closes a capability, not a date, and carries everything merged to `main`
before it. Its version is the last release's, bumped by the strongest `bump` among
the `changes/` fragments it carries (`scripts/assemble-release.ts`'s `nextVersion`);
once `main` holds a `bump: major` fragment, the next cut is a major. A patch can
ship at any time for an urgent fix, but carries no migration.

**Two commits, on one branch, in this order** (SMD-1804, SMD-1860;
`scripts/assemble-release.ts --write` enforces it):
1. **The version.** Run `bun scripts/assemble-release.ts` (a dry run that touches
   nothing) for the version it proposes. Bump `db/version.mjs`'s `BRAIN_VERSION` to
   it, and add the migration that writes it: a new `NNN_schema_version.sql`
   upserting `ob1_config.schema_version`, the highest migration on disk, so the
   range the cut freezes ends on the migration that names the release (check 17d
   holds the two equal). Its comment names `BRAIN_VERSION` and `check-consistency`;
   the older stamps say `FORK_VERSION` and `check-fork-consistency`, their
   names before SMD-3765. With it, move `db/README.md`'s migration count, its map
   and its sentence naming what each stamp writes, and in `db/version.mjs` the
   doc comment's release list and its "(NNN today)", and the two lines of its
   self-check that name the version; then run `bun scripts/gen-version.ts` to
   regenerate `server-portable/version.ts` (17e).
   The stamp takes the next migration number, so a branch adding a migration
   renumbers past it when it merges `main` after the cut; a stamp the cut's
   branch wrote with the wrong value, not yet on `main`, is changed in place
   (the dry run says which, against `main` as last fetched: fetch first).

   **Read what the section names.** A fragment is written when its PR merges,
   and nothing reads it again at the cut, so a later PR in the same cycle can
   remove what an earlier fragment describes (SMD-4132). Below the CHANGELOG
   section, the dry run lists every setting (`OB1_*`) and flag (`--flag`) the
   section names. Beside each it says where the name stands in
   `deploy/.env.example` (live, removed or absent) and whether an earlier
   release's section names it. It also lists the fragments that name it and
   the ones that remove it, and marks with `!` a name new in this release that
   one fragment adds and another removes. Read the list before `--write`. If a
   fragment describes something the release no longer ships, reword it
   first: on `main`, as OB1 PRs 686 and 689 did for 2.0.0, or in the cut's
   version commit. SMD-2679's entry had promised a 60-minute sleep clock
   (`OB1_SLEEP_BUDGET`) that SMD-3379 removed in the same release. The mark is
   a prompt, not a proof. It sees only a removal worded `removed` or
   `retired`, and no change that names no setting (SMD-3050's entry named a
   folder the same release renamed), so read the section itself too.
2. **The release.** `bun scripts/assemble-release.ts --write`, which refuses a
   tree whose `BRAIN_VERSION` or highest migration does not say the version it is
   about to record, or one that is not clean. It writes each fragment as the next
   numbered `changes/NNN-<slug>.md`, regenerates `changes/README.md`'s index,
   writes the `CHANGELOG.md` section and the `releases.json` entry (its
   `upstream` key the pin, as data), and regenerates `server-portable/version.ts`.

The PR lands the two. If `main` moves under an open cut, rebuild the cut on the
new tip rather than merging, so `releases.json`'s server commit carries what
shipped. The plan refuses a cut whose branch merged `main` in (SMD-4644): every
record that merge brought arrives at it, at one time, and would be numbered by
ticket. It reads `main` as the project remote's as last fetched (a local `main`
only where there is none), and `--write` refuses a repository with no `main` to
read. Records that share an arrival anyway, as two merges in one committer
second do, the dry run names. The maintainer tags the merge commit
`v<MAJOR.MINOR.PATCH>` and pushes the tag, and `.github/workflows/release.yml`
publishes the images and the release from it (`scripts/release-artifacts.ts`).

**A tag whose release failed after its push** (SMD-4130). A tag's run is the
workflow and scripts at the tagged commit, so re-running it fails the same way.
If its images are on GHCR but no release names them (v2.0.0's notes were over
GitHub's 125,000-character limit on a release's body), fix the cause on `main`,
then run `gh workflow run release.yml --ref main -f publish_tag=v<X.Y.Z>`. It
publishes that tag's release with main's release script on the tag's tree,
building and pushing nothing, and refuses a tag that already has a release or
whose images aren't on GHCR. The tag stays where it is.

**The soak.** Before a cut is tagged, the canary runs it as the canary is: an
in-place writer fed stable's inputs (`deploy/canary.sh up`, which keeps its
database since SMD-3155), not a refreshed copy of stable's data (decided
2026-10-25; SMD-2541, SMD-1806). The cutover release, which changes how
clients reach the brain, soaks at least 24 hours. Moving the canary to a newer
commit of main is `deploy/canary-upgrade.sh <commit>` (SMD-4605;
`deploy/README.md`, "Upgrading the canary to a newer commit of main").

## Deploying

The brain deploys one way: the compose stack, `deploy/compose.yaml` — the proxy,
the REST core, the MCP server at `/mcp`, Postgres and the profiles beside them
(SMD-2282's decision 6, SMD-2288). [`SETUP.md`](SETUP.md) brings it up, and
`docs/01-getting-started.md` is the same stack at a beginner's pace. Clients
reach `/mcp` through a TLS proxy or tunnel in front of the stack's proxy, or at
`http://127.0.0.1:8000/mcp` on its own machine (`docs/01-getting-started.md`,
Steps 6 and 7). There is no single-process, lone-container, Workers or
Kubernetes deployment, and no Supabase Edge Function build: `server/` left
with SMD-1800, the Workers target with SMD-3152.

The stack's `migrate` service applies every migration under `db/migrations/`
before `api` starts, and the servers assume the whole set. Nothing degrades
around a missing one: `capture_thought` is one call to `upsert_thought`, with
no two-step fallback (`server-portable/store-sql.ts`), and preflight's
"migration ledger" row warns of a brain behind the tree.

A vendored recipe or integration server under the category
directories is not the brain. It is one HTTP process beside the stack,
`bun <file>`, behind the same TLS proxy, never stdio
(`primitives/deploy-remote-mcp/`). A contribution that adds operations to the
brain is a plugin (`plugins/<name>/`, SMD-2310), which the brain's own servers
serve.

---

## Vendored content: audit once, hold the delta

Everything under `recipes/`, `integrations/`, `extensions/`, `skills/`,
`schemas/` and `primitives/` is upstream's community tree,
vendored wholesale at the pin, so we ship its worst advice with its best under
this repository's name. The rule (SMD-1251, change 51): **audit the tree once
and hold the delta** — a standing check carries each audit so nothing quietly
undoes it. Four rules are held today, each in
`scripts/check-consistency.ts` with counted, reasoned exceptions: shell
safety (check 6, change 51), core ownership (check 7, change 58), credential
compares (check 8, changes 64 and 67 — the exception list has been empty since
67) and writes around the functions that own a thought's content and vector
(check 10, changes 69 and 71). A new hit fails CI, and the choice is the one made
at the pin: fix the vendored file and record the delta in
that change's file, or list the exception with its reason. Each rule's text and
its measurements are in the change file named.

---

## Checking CI

**Running the suites individually cannot catch state leaking between them.**
`db/with-postgres.sh` starts a fresh container per invocation, so anything one
suite leaves behind is invisible; CI reuses one Postgres service across every
step. That difference hid a real failure: `DROP TABLE thoughts CASCADE` removes the
foreign-key constraint on `thought_chunks`, not the table, so a stale chunk table
survived at the previous suite's vector width and the next suite died on a
dimension mismatch. Every suite now drops `thought_chunks` first, and

```bash
./db/ci-parity.sh
```

runs them in CI's order on one shared database, test-live's shards and
test-upgrade/preflight on their own, as CI's jobs run them (SMD-4717).
Beside them it runs the suites and self-checks of CI's jobs
with no database (`DATABASE_URL` unset, as in CI) and every typecheck
(SMD-3638), shared between two workers (`OB1_PARITY_FREE_WORKERS` sets 1 to 9,
SMD-4440). Check 35 holds it to the workflow, both ways: a script a step
runs, from the same directory, with the same flags and environment, or an
excuse with its reason (SMD-2903).

**Let a draft pull request's Brain Checks run the suites; run ci-parity to
reproduce a failure, not before every push (SMD-5058).** A push with no pull
request runs no CI: `brain-checks.yml` runs on a push to `main`, on a pull
request and by hand. On a pull request, Brain Checks runs each row of
ci-parity's unless the change cannot affect it (SMD-2435, below). Each job has
a runner of its own with no other load, and the repo is public, so its minutes
cost nothing. A local run holds a load average of about 14 on the
maintainer's 18 cores, and under that load other sessions' timing rows can
fail (SMD-4712). So:

- **Before a work-in-progress push,** run the suites for the folders the change
  touches, or nothing.
- **Before asking for review or a merge,** push, open the pull request as a
  draft, and read Brain Checks for the commit you pushed.
- **Run `./db/ci-parity.sh` locally** to reproduce or debug a CI failure,
  where a failing row can be rerun without a CI round trip, or before review
  instead of a draft pull request, when you would rather not open one yet.
- **Before a local run,** read the load (`uptime`) and wait until it is low:
  other load slows the timing rows too. A run from a tree that has SMD-4712's
  lock waits for another such run by itself (below), but one from a tree
  older than the lock takes no lock and is waited for by nothing: look for it
  with `pgrep -fl ci-parity.sh` (a waiting run shows there too, and a run as
  many processes).

**One run at a time on a machine (SMD-4712).** A run takes a lock, one per
user, `~/.cache/ob1-ci-parity/lock`, before it starts anything, and gives it
back when it ends, however it ends: a run under another account, or another
`HOME`, has a lock of its own. `OB1_PARITY_LOCK_DIR` puts it elsewhere, as on
a file system with no `flock` (a network home), where the run refuses rather
than wait. A second session's run waits, naming the run
it waits on (its pid, worktree and start), and says so again once a minute;
waiting counts toward no row's limit, and a Ctrl-C while waiting leaves no
lock behind. A holder killed with `kill -9` leaves no lock either (it is the
kernel's), but its run goes on: the next run waits for that run to end, then
says it took the lock over (bar an instant at the run's start, before the
holder has written its run's pid). To stop such a run, `kill` its main pid,
which the waiting line names. A TERM, INT, QUIT or HUP sent to the holder
alone is passed on as a TERM to its run's main process, which stops its lanes
as a Ctrl-C does. `OB1_PARITY_LOCK=off` runs at once, as before,
and its summary says it ran unlocked. A lane run by hand
(`db/with-postgres.sh db/ci-parity.sh --pair`, `--preflight-rest`,
`--schema` or `--live`) takes no lock: run one on a quiet machine. The
summary gives the load average at the start and the end: quote it in a flake
report.
Overlapping runs had pushed the load past 25 on 18 cores, and every such run
failed a timing row that then passed alone.

**Two linters run on every PR (SMD-1808).** `commit-lint` holds each commit to the
house grammar (`[core] … (SMD-NNNN)`, and `(caught: …)` on a review pass's finding
bullets, which, where a bullet carries one, must end it and name one of the five
mechanisms, SMD-2076) — `scripts/commitlint.config.ts`, which shares its tag parser with
`scripts/mechanism-yield.ts` through `scripts/commit-grammar.ts`, so the check
and the yield count cannot disagree. `workflow-lint` runs `actionlint` (pinned by
checksum) with `shellcheck` over `brain-checks.yml`'s `run:` steps; the workflow
now sets `defaults.run.shell: bash`, so every step runs under `-eo pipefail` and a
masked `cmd | grep` failure is surfaced rather than swallowed. Both are opt-in
locally (`bun scripts/install-hooks.ts` for the commit hook), and both are
*required* on `main` (SMD-1856), through "Brain Checks passed" since SMD-3168
(below).

**Unused code fails the build (SMD-5379).** `repo-consistency` runs
`bun scripts/check-unused.ts`: oxlint, pinned in `scripts/package.json`, with
`no-unused-vars` on and every other rule off, over every TS and JS file git
tracks, the vendored ones too. Its config is a constant in the script, and no
file beside it can change it. A leading `_` marks a variable, a parameter or a
caught error as meant; a parameter before one that is used passes as it is
(`args: after-used`); and a rest sibling may drop a key
(`({ d, ...pub }) => pub`). A disable comment marks nothing: oxlint reads a
copy of each file in which every `eslint-disable` and `oxlint-disable` is
defused, so a comment of any form hides no unused name. A file oxlint does not
read is a finding (it skips a name it takes for minified, such as `x.min.js`,
without a word), and so is a file it cannot open or parse. The script first
runs a probe, read the same way as the tree, that must make each finding at its
line, so an upgrade or a pin that reads otherwise fails there, not by passing
the tree. Not checked: a declaration file (`.d.ts`, `.d.mts`; oxlint reads it
and checks nothing in it) and a `.svelte` component (oxlint 1.98.0 reads no
component's script for this rule). Only this rule runs, not a whole linter: on
2026-12-15, oxlint's default rules gave 1,185 warnings over the 596 TS and JS
files (82 of them this rule's) and Biome's recommended set 3,270, and none of
the bug-shaped ones read was a bug.
Dependabot does not move the pin: bump it in `scripts/package.json`, run
`bun install` there, and run the check.

**Copied code changes only on the record (SMD-5386).** `repo-consistency`
runs `bun scripts/check-copies.ts`: jscpd, pinned in `scripts/package.json`,
finds the copies of 70 tokens and 5 lines or more in our own code without
tests, exact but for white space and comments. That is every TS and JS file
git tracks, but not a declaration file, `integrations/`, `extensions/` or
`recipes/`, or a test: `test-*`, `smoke*`, `*.test.*`, the agent runner's
`scripts/agent-runner/*-check.ts` suites and `db/test-schema/` (the script's
`NOT_A_TEST` keeps `.github/ci/test-counts-page.ts` in).
`scripts/copied-code.json` holds, for each file, how many of its code lines
a copy touches and a print of each (its text, white space folded, hashed;
blank and comment lines are not held), and the tree must match it. A file
with code lines the record does not hold fails, naming them and every copy
over them, both places. Each such line is in a new copy (move its code to
one place both import), in a copy edited in one place (does the change
belong in its other places too?), in a copy edited alike in its places or
reformatted, or at a copy's edge that moved. A file that only lost lines
fails too, so freed slack cannot be spent on a later copy. For a meant
change, run `bun scripts/check-copies.ts --write`. It prints the same
comparison against the record it replaces: paste that into the pull
request, since the record's own diff is hashes, and commit the record with
it. So copied code grows only through a record change review reads. The
record is per file, not per pair of files, because jscpd pairs a copy with
whichever earlier place it saw, so pairs move when unrelated code does. A
rename that moves a file ahead of its partners in path order can still move
copies' edges in other files, and moving a function within its file can
make jscpd stop reporting a copy of it. After merging main, run the check:
two PRs can each remove one of a block's last two copies, which leaves it no
partner only in the merge (lines gone: `--write`), or each add one place of
what becomes a copy only there (lines new: read them as any new copy). When
git leaves the record conflicted, the check refuses it rather than let
`--write` record the merge's copies unread: take main's record
(`git checkout <main> -- scripts/copied-code.json`), run the check, read
what it names, then `--write`. jscpd reads copies of the files in which
every `jscpd:ignore` marker is defused and a lone CR reads LF, with a size
limit above the largest file (its default, 1 MB, skips
`check-consistency.ts`). A file in which jscpd would lose copies without
a word is a finding: one oxc does not parse (oxlint, pinned beside it,
parses each), one jscpd does not read at all (not UTF-8), and one holding a
raw U+2028 or U+2029 (write the `\u2028` escape). Before the tree is read, a
probe, read by the same code, must find each copy it plants. Not held: a copy
between a TS and a JS file, `.ts` and `.tsx`, or `.js` and `.jsx`, and a
copy squeezed onto fewer than 5 lines. Dependabot does not move the jscpd
or oxlint pin: bump it in `scripts/package.json`, run `bun install` there,
and run the check; a new version can find copies differently, so record it
with `--write` and read the comparison it prints.

**The runner image and every action are pinned (SMD-2093).** Every job runs on
`ubuntu-24.04`, not `ubuntu-latest`, which GitHub moves to Ubuntu 26 from
2026-10-19. Moving to the next image is a PR of its own, with the stack job's
lines rerun and actionlint's pin moved too (1.7.7 refuses `ubuntu-26.04` as an
unknown label). Every `uses:` is a full commit SHA with its tag in a trailing
comment (`actions/checkout@<sha> # v7.0.1`), because the release job runs its
actions with `packages: write` and a tag's owner can move it.
`.github/dependabot.yml` opens a weekly PR that moves the pins, once a release
is seven days old (a security update does not wait), grouping minor and patch
releases and sending each major on its own. Read a major before it lands:
actionlint looks an action's inputs up by tag, so it cannot check a SHA-pinned
one's, and an input the new major dropped is ignored at run time with a
warning. Dependabot's commits carry the house header, `[core] Bump …`, through
a prefix whose trailing space keeps it from writing `[core]:`. Check 23 refuses
a tag, a SHA with no tag comment, a `docker://` step image by tag, a `-latest`
or expression-picked runner, and a `dependabot.yml` that Dependabot would refuse
or that can open no PR. It holds a pin's shape, not its truth: a comment naming
another tag is what zizmor finds, and zizmor ran once for SMD-2093 and is not in
CI. Two images the release job's actions start by default, QEMU's binfmt and
the BuildKit builder that pushes to GHCR, are pinned by digest through their
inputs in `release-steps.yml`, and nothing moves those but a hand edit; nor
does anything move the database jobs' pgvector image. The rehearsal runs as a
job of its own whose token only reads (SMD-2111).

**`main` carries a ruleset (SMD-1856, SMD-3168).** One required check,
"Brain Checks passed", on a head up to date with `main` and satisfied only by a
run of the Actions app; changes only through a pull request; no deletion, **no
force-push**, and no bypass actors — it applies to admins too. "Brain Checks
passed" is `brain-checks.yml`'s job `brain-checks-passed`, which needs every other
job, runs even when one failed, and fails unless each succeeded (or skipped: by
its own `if:`, or as a job the PR can't affect). So every job is required through
it, and a job added, renamed, split or run as a matrix changes nothing in the
ruleset. The ruleset is a file, `.github/rulesets/main.json`, applied
with `gh api -X PUT repos/MHarris-SgyMd/OB1/rulesets/22189960 --input .github/rulesets/main.json`,
and `check-consistency` check 20 holds the file to that one context and the
job to every other job in the workflow, so a job left out of its `needs:` fails
CI by name. A push straight to `main` is refused, green checks or not: GitHub
answers with one `remote: -` line per rule it applied.

**Two more rulesets fence the agent runner's GitHub App (SMD-4087 decision 13).**
`.github/rulesets/main-merge.json` restricts updating and deleting `main` to
the Repository admin role, which is exempt from it, so the App can't merge
whatever approvals it holds; `.github/rulesets/tags.json` restricts creating,
moving and deleting `v*` tags the same way, so the App can't start
`release.yml`. They stack with `main.json`, which still binds every merge, the
maintainer's included, to its one required check. Each is applied once with
`gh api -X POST repos/MHarris-SgyMd/OB1/rulesets --input <file>` (the runner's
README, "The GitHub App", has the steps and the fallback if a plain merge is
refused). Check 20 reads `main.json` alone, and
`scripts/agent-runner/setup.ts check-github-app` reads the live rulesets and
checks that the two fence the App.

Renaming the aggregate job changes the one context the ruleset requires, so the
file and the ruleset move together: apply the new `main.json` with the command
above just before the PR that renames the job merges, then merge it at once. A
PR whose branch is still on the old workflow reports the old check, which the
ruleset no longer requires, so it waits until it merges `main`, as the strict
rule makes every PR do. The workflow was `fork-checks.yml`, "Fork Checks", its job "Fork
Checks passed", until SMD-3765; `scripts/ci-step-times.ts` reads main's runs
under either name, so a CI shift's window spans the rename.

**"Schema migrations" runs `test-schema.ts` twice at once (SMD-2092).** One
step runs the suite in the background at two widths, the default and 768, each
on a PostgreSQL 16 server of its own the job starts (SMD-5549; PGlite until
then). Each run is a leg with its own log, and the step waits on both. Nothing prints until
both have exited. A passing run's log is folded under its leg's name
(`test-schema-default`, `test-schema-768`). A failing run's log is printed
open, under an error annotation that names the leg. Read the two lines at the
end of the step first: each run's `N assertions: …` line. "No summary line"
means the run died before its report, and its log says where. Exit 124 means it
hung past its 480-second limit. With 137, it ignored the stop and was killed,
or ran out of memory. The self-checks after the schema step run whether
it passes or fails. Portable-server, data-layer and repo-consistency start and
print their background suites the same way, through `.github/ci/legs.sh`
(SMD-4722, SMD-5748), where some suites count as `N passed, M failed`. That
script's header says how a leg runs and what it refuses. A leg shares the runner's cores with the job's other steps, so a suite
moved to one can show a race it hid when it ran alone: read the failure before
calling it load. `db/ci-parity.sh` runs
both widths, one after the other. To reproduce a 768-only failure on its own:

```bash
cd db && OB1_EMBEDDING_DIM=768 OB1_EMBEDDING_MODEL=nomic-embed-text ./with-postgres.sh bun test-schema.ts
```

Every section is in a part (SMD-4732), and a failure in one reproduces on that
part alone, on a database of its own: `cd db && ./with-postgres.sh bun test-schema/part-N.ts`,
for the part the log names above the section: each part prints its file as
it starts.

**Why a job ran that might have skipped (SMD-2435).** The `changes` job,
shown as "What the change can affect", judges some jobs by the list of what
each read on main. Where it does, its log says `changes.sh: <job> runs:
<reason>` for each of them that runs, and its line on the run's summary page
says `no list to go by for: <jobs>` when some lists could be used and theirs
could not. A reason that begins `its list` is about main's list, or its
fetch, and not about the pull request: the job runs to be safe, which costs
time and risks nothing. Unless the list is not here or is cut short, the
reason gives its header as main's run wrote it: `commit=` is the run to
open, and `status=`, `sight=` and, for a job that watches what its containers
open, `watch=` say what stood wrong there. For a `sight=` or a `watch=` that
is not `ok`, a `reads.sh` warning among that run's annotations names the job
by the same id and says why. Main's next green run writes new lists. A watch
lost run after run is a fault to mend, and nothing counts the runs for you.

**A watching job's list that holds every folder (SMD-4627).** Three jobs watch
what their containers open, the ones `changes.sh`'s `WATCHED` names:
deploy-stack-auth, deploy-stack-observability and auth-poc. A folder in a
job's list runs the job on a pull request that is judged by the lists and
adds a path to that folder, deletes one from it or changes one's mode there.
When the list of one of the three holds every tracked folder, `reads.sh` warns
among the run's annotations, `<job>'s list holds every tracked folder (N)`:
such a path anywhere then runs the job. That costs time and risks nothing, and
nothing else says it: the job passes, and its list is used as before. (Beside
a warning that the watch was lost or never began, it says only what the list
holds: no pull request is judged by that list.) A job makes its list whenever
it runs, so the warning shows first on the run of the pull request that caused
it, where the cause is in its diff; once that merges, each run of the job says
it again. With no such change, look at the runner image and its buildx. What
has listed every folder, or could:

- a pattern character in an exception of the root `.dockerignore`, which
  check 57 refuses, or an ignore file named for a Dockerfile
  (`<Dockerfile>.dockerignore`), which BuildKit reads in place of the root's
  and no check reads (check 63 refuses one beside the import runner's
  Dockerfile, and beside no other): a build that copies by wildcard then
  enters every folder of its context. Auth-poc's build names each file it copies, and
  neither reaches its list while it does;
- `BUILDX_GIT_CHECK_DIRTY` set true for a build: buildx then runs
  `git status` over the checkout;
- a step of the job that walks the tree: a `find`, a recursive `grep` or a
  `git status` each lists every folder;
- a runner image whose buildx walks a context by another rule.

It is mended when the job's next run gives no warning, and its list step's
log line says `listed D of N tracked folders` with D short of N. No warning
is not no growth: a list a few folders short of all draws none, nor does one
of a job that does not watch, nor one with every file and few folders.
Compare that line, and `opened F of N tracked files` in it, with an earlier
run's.

**A workflow started by hand: the n8n round trip (SMD-5545).**
`.github/workflows/n8n-round-trip.yml`, "n8n round trip", is a measurement and
not a check. It brings up the compose stack as the full-stack jobs do, starts
the `orchestration` profile's n8n beside it, and times four shapes on the
stack's own network: one and two brain calls through n8n, the caller straight
to the REST core, and the same through a hop (`evals/n8n-round-trip.ts` has
them, `.github/ci/n8n-round-trip.sh` the steps, and `evals/README.md` how to
read a figure). Start it from the Actions page or with
`gh workflow run n8n-round-trip.yml`; `--ref <branch>` times a branch's copy
of the kit. No pull request's checks run it, and "Brain Checks passed" does
not wait on it.

- **What it times is a stand-in for part of the bar's path.** No run is opened
  or closed and nothing is admitted. The built path has more to do, so a
  figure over the 100 ms bar here is taken as over it there; a figure under
  it here does not show that path under it.
- **A red run** is one with a failed call, a warming one too: its summary
  opens by saying how many, and it is counted for neither shape. The job
  fails for that or for a failed step, never for a slow figure. It also
  fails, after the report is written, when n8n's event log could not be
  read for a batch (SMD-5639): that run is not red, though Actions shows
  its job failed, its whole-call figures stand, and the report says which
  batch and why (or, if the kit itself stopped or left no whole answer,
  only that the log was not read: the job's log may say why, just above
  the report). A run of many more calls
  than the defaults ends that way too, n8n keeping only so much of its log
  (`evals/README.md`, "How much of it n8n keeps"). A step that
  failed before the timing leaves no summary: read its log. If n8n's image is
  slow to pull or is refused, say so on SMD-5545, or on a new ticket once it
  is closed, and leave the image as it is.
- **A figure** is on the run's summary page and in its `n8n-round-trip`
  artifact, which keeps every timed call's milliseconds. Each one-at-a-time
  p95 has an interval beside it, which allows only for which 300 calls one
  turn drew. It says nothing of another turn, run or runner, and the two
  turns of a shape in one run have differed by far more than it allows for.
  Read a run by its turns side by side; no figure pools them.
  `bun evals/n8n-round-trip.ts --report` given several runs' `timings.json`
  lays the runs side by side (SMD-5639).
- **Two clocks** (SMD-5639). The caller times the whole call. n8n's event
  log, read after the timing, gives n8n's own time for each workflow run,
  from its start to its end in whole milliseconds, and the report has it
  beside the whole call for each n8n turn. The log is piped to the kit and
  nothing of it is kept but those milliseconds and three counts: its lines,
  the lines not read, and the two workflows' runs (and, in the reason for a
  count that does not match, the stamps of its earliest and latest lines).
  It is n8n's own file and no published contract: after n8n's pin moves,
  read a run's report before trusting the workflow runs' times in it.
- **What a run says of itself:** its address, what started it and on which
  ref, the machine's CPUs and image,
  how long n8n's image took to pull and n8n to be healthy from its start, how
  long after n8n's start and after its being healthy the timing began, and
  the load before each turn. The row that reaches no n8n and no hop is a
  control one way only: when it is slow the machine was, and when it is level
  the machine is not thereby cleared.
- **Before a figure goes into the record,** `evals/README.md` asks for at
  least two runs at the defaults, each a dispatch of its own, and one with
  `settle_seconds` at 1800 only if those disagree with each other. The
  maintainer agreed that on 2026-12-21, for that day's runs. The timing
  step's limit leaves room for that wait. `docs/brain-coordinator.md` has
  the bar, which is read against the one-at-a-time p95, and since
  2026-12-21 its form for SMD-5507's step (answers 7 and 11): the step fails on n8n's own
  run of the one-step workflow, from its start to its end, and reports the
  whole round trip against 100 ms. The figure it fails on is the
  maintainer's to set.

---

## Review passes: what caught a finding is written at the catch

Measured 2026-09-18 with `bun scripts/mechanism-yield.ts` over the commit log
as of `main` at 28e20d7 — before any tagged pass existed, so a re-run at HEAD
adds SMD-1711's own passes to every figure: 221 review-pass commits across
61 tickets, 511 bulleted findings in the 31 tickets whose passes carry bullet
bodies. **None of the 511 says what found it.** Each says what was wrong and
what changed. A keyword search for phrases that name a catcher ("mutant", "the
reviewer", "found by driving it") turns up about twenty, and half of those are
mentions, not catches — so nothing is inferred, and "which review mechanisms
pay" cannot be answered from the record. A proposal to back-fill a corrections
table from it (SMD-1711's origin) was dropped for that reason.

What the record does say, by a keyword classifier whose samples were read
(approximate by design: a defect in a checker that parses comments reads as
record drift):

- About a third of findings are record drift — FORK.md, comments, READMEs.
  A little under a third are code defects. A fifth are test teeth: a vacuous
  assertion, a wrong fixture, a gate with no margin. The rest are confirmations
  of no defect and tickets filed.
- **The defect share does not fall with the pass number**: 44 / 43 / 51 / 51 %
  at passes one to four, higher on the few tickets that went further. Fourteen
  of 31 tickets found their last code or test defect at pass three or later,
  and three of the four that ran five or more passes found one on their final
  pass. Passes stop because the operator stops them. The stop signal — a pass
  whose findings are the previous pass's own fixes — is a per-ticket judgement;
  a pass count is no proxy for it.

**The convention, from SMD-1711 on.** Every finding bullet in a review-pass
commit body ends with a tag the script reads:

```
- <finding>. (caught: <mechanism>)
- <finding>. (caught: <mechanism>; held: test-live [17])
```

`<mechanism>` is one of five: `cold-read` (a reviewer reading the diff or the
record), `run-it` (running the suite, bench or tool and reading what it did —
a purpose-built harness driving the mechanism too: write `run-it`, not
`probe`), `mutant` (a deliberate break the suite should have failed on),
`walkthrough` (following the documented procedure as an operator or deployer),
`automated` (a gate fired on its own — CI, a check, preflight, typecheck; name
it in `held`). A tag names one. Confirmations of no defect and record fixes
carry the tag too: the mix per mechanism is the point. `held` is optional and
names the test section, check or migration that now enforces the finding. An
untagged bullet is counted as `implicit`, and the script says how many there
were; a bullet that contains "(caught" but does not end in a readable tag is
warned on, not counted as untagged. Bullets that only report a green run are
not findings. **The tag ends the bullet, and the lint holds it:** commitlint
fails a review-pass commit whose tag has anything but a period after it, or
names a mechanism outside the five (`caught-tag-last`, `caught-tag-known`,
errors since SMD-2076), where before it landed on `main` as `unparsed` or
`unknown:<name>`; a bullet with no tag at all is still a warning.

**Re-measure when ten tickets carry tags**: `bun scripts/mechanism-yield.ts
--since <first tagged commit>` — that commit and everything committed at or
after it, so a branch begun earlier contributes only what it committed in the
tagged era. That run was to decide SMD-1712, the citations facet that gives
`delete_thought` its `CITED` refusal; the gate was re-decided at three tagged
tickets under the epic's schedule caveat, the numbers are in change 95, and
the ten-ticket run now judges the epic's Phase 3 instead. The script is a
maintainer report, not a CI gate; it
prints its rules and a sample per class so the tallies can be judged before
anything is built on them. `--self-check` runs the parser's fixtures.

**The window and the attribution, corrected (SMD-1728, PR #80).** A
`--since YYYY-MM-DD` handed to the log was read as that day *at the current
time*, and the two paths cut on two clocks — committer time and author date,
which differ on 129 of the log's 1,351 commits — so a dump and a live run of one
window tallied differently. Both are one rule now: every row carries the
committer instant, and a `--since` day is resolved once to the instant it begins
in `--zone` (a Region/City name, default `America/Chicago`) and cut by instant
exactly as a `<sha>` anchor is. `ticketOf` took the first `SMD-nnnn` anywhere in
a subject and credited 13 of the 221 baseline passes to a ticket the subject
only mentioned; it reads the parenthetical the subject ends with first. The
baseline figures above are re-read under both rules from the same dump — 221
passes across **61** tickets, 511 findings in **31** — and the per-pass defect
shares are unchanged. The fixtures, the pass-number reading and the
dropped-bullet report are in that ticket's pass commits.

---

## The recurring defect: a value defined twice

Worth naming, because it has now caused five separate failures and every one
looked different on the surface:

| what was duplicated | how it failed |
| --- | --- |
| embedding prompts (harness vs `config.mjs`) | benchmark measured an instruction the server never sends |
| truncation rule (`index.ts`, `preflight.ts`, `config.mjs`) | container crashlooped on a valid default |
| schema reset across 9 test files | stale `thought_chunks` broke a later suite in CI only |
| compose `${VAR:-fallback}` vs `config.mjs` | a stale fallback would silently override the code default |
| **preflight's own copy of the defaults** | **the gate validated a configuration that was never going to run** |
| `applyPrompt` (server vs `evals/lib.ts`) | introduced *while fixing* this same pattern, one commit earlier |

The last one is the worst of them and survived until a deliberate look for it.
`preflight.ts` exists to refuse to serve when misconfigured, and it held its own
`"openai/text-embedding-3-small"` and `1536`, so after the default moved it checked
`text-embedding-3-small @ 1536` while the server ran `qwen3-embedding:4b @ 1024`.
Invisible in the container, because compose sets every one of those explicitly.

The last row is the instructive one: it was introduced one commit after this
section was written, by the person who wrote it, in a commit whose subject was
removing duplication. Naming a pattern does not stop you repeating it — only a
check does, which is why the row above it is now enforced by
`scripts/check-consistency.ts` rather than by intent.

The pattern is consistent enough to be a rule: **a default that appears in two
files will be wrong in one of them, and the copy that goes stale is the one nobody
runs directly.** Everything provider-facing now resolves through `db/config.mjs`,
and `scripts/check-consistency.ts` fails the build when compose, the
embedding model, the metadata model and the base URL stop agreeing.

The same rule applies to the suites. Three of them read a shipped default instead
of pinning their own, so changing the default broke tests that were testing
something else entirely — `test-e2e-sql` matched a provider by the literal string
`openrouter.ai`, `test-preflight` hardcoded `1536`, `test-embedding-dimensions`
keyed a stub off exact input text. A suite should pin what it does not test.

---

## Known issues we did NOT fix

Deliberate. Recorded so nobody assumes they were missed.

- **The access key still rides in the URL** — but it is now scoped, named and
  hashed (fix 14, FORK.md's table). `?key=` is kept because Claude Desktop
  connectors are URL-only, so a key in a URL still reaches access logs and
  browser history. What changed is what a leak is worth: a read-scoped key
  cannot write, and `capture_thought` is not even registered for it. Upstream
  [issue #216](https://github.com/NateBJones-Projects/OB1/issues/216) and
  [PR #238](https://github.com/NateBJones-Projects/OB1/pull/238) (OAuth 2.1) were
  the upstream answer; Daemonic Brain has its own OAuth path now. The `auth`
  profile runs an authorization server (SMD-2285), and on a stack configured
  with a stable public origin the MCP server advertises it at that origin
  (SMD-2382).
  `mcp-server/`, which serves `/mcp` since SMD-2287 PR 5b, trades the token it
  issues at the hop (SMD-2286), and keys
  keep working beside it (a claude.ai connector at that origin is asked to sign
  in first). Change 42 is adjacent, not a substitute: it makes the claude.ai
  connector *reach* the key path at all (upstream
  [#340](https://github.com/NateBJones-Projects/OB1/issues/340)) by answering
  OAuth discovery with 404 wherever OAuth is not advertised; it does not change
  what the key is. **Still treat a connection URL as a credential**, and give
  URL-embedded clients read scope.
- **Overlapping dashboards: fixed.** The one canonical dashboard is the
  operator GUI at `/dashboard` (`dashboard/README.md`). The other three and the
  `dashboards/` category retired (SMD-3309, SMD-3310).
- **`sensitivity-tiers` does not exist.** The `weekly-digest` recipe and its
  code reference it as a primitive (both Next dashboards did, until SMD-3309).
  [PR #110](https://github.com/NateBJones-Projects/OB1/pull/110) was closed
  pending a consolidation that never landed. Any feature gated on it is inert.
- **The eval sample is small.** Twenty retrieval queries and eight extraction
  captures. Differences under ~0.05 MRR, or one point of a per-field score, are not
  meaningful; the clear separations (the long-document slice, the structural
  failures) are. The test sets also reflect one person's kind of notes.
- **The local path is verified against real Ollama** (0.33.2, `nomic-embed-text` +
  `llama3.2`): `preflight --deep` passes, including `llama3.2 honours JSON mode`,
  and real thoughts capture and retrieve with no external service. Two caveats
  remain: Ollama was installed **natively** (Homebrew), because a Linux container
  on Apple Silicon gets no Metal passthrough and runs inference on CPU — the
  compose `local-models` profile is for Linux hosts and CI. And a container
  reaching a host-native Ollama needs
  `OB1_LLM_BASE_URL=http://host.containers.internal:11434/v1` — and nothing
  more: Ollama's loopback default is reachable through that name on podman
  machine (measured in change 99's fourth review pass; `OLLAMA_HOST=0.0.0.0`,
  which this bullet used to prescribe, put an unauthenticated model API on the
  LAN for nothing).
- **No vendored file runs on the SQL shim any more.** The shim, its codemod
  and its CI job retired with SMD-3216, once the last file it served, the
  editorial-policy auditor, became a REST client (SMD-3320). The hand ports —
  `recipes/thought-enrichment`'s three scripts (SMD-2139),
  `recipes/brain-backup`'s and `recipes/lint-sweep`'s (SMD-2144) — were driven
  as deployed by `db/test-live.ts`, until they moved to `db/`: `db/backup.ts`,
  `db/lint-sweep.ts` and `db/backfill-metadata.ts` (SMD-3318, [50], [26] and
  [51]), and the enrichment retired for the core's re-tag worker,
  `db/retag.ts` (SMD-2298, [29]).
- **No file imports supabase-js at runtime any more.** The six servers that
  used resource embedding and nested `.or()` moved with SMD-1798; the
  dashboard's type-only import went with its Supabase sign-in (SMD-1801). Check
  22 holds the tree there. A file that imports it again becomes a client of
  the brain's REST core through `rest-client/`, or a plugin (SMD-2310); the
  SQL shim and its codemod retired with SMD-3216.
- **`CLAUDE.md` and `AGENTS.md` disagree** — a duplicated worktrees block, then
  divergent content, and `AGENTS.md` mandates updating a private tracker.
  [PR #274](https://github.com/NateBJones-Projects/OB1/pull/274) proposed the
  obvious fix, was endorsed in review, and was closed unmerged.
- **An HNSW walk can miss a live row over near-equidistant vectors**
  (pgvector 0.8.6). Investigated under SMD-1632 and now understood: over the
  test suite's orthogonal unit axes (every pair at cosine distance 1.0)
  pgvector's neighbour-selection heuristic keeps few edges and the graph is not
  connected, so a search walking from the entry point misses a live row its own
  vector matches — the flake behind `test-live.ts` [7] (a section SMD-5600
  removed), reproduced with no vacuum. `db/hnsw-graph.ts` reads it from the
  index and [17] drives it; [4], [11] and [15]'s reads take `match_thoughts`'
  exact branch, which does not walk. A **random, production-shaped corpus is
  fully reachable**, so this is the test corpus's problem (and quantised or
  binary vectors', SMD-1501) rather than a live brain's; no production check or
  capture-path verification is built for it, and `REINDEX` is not a remedy (a
  rebuild of an equidistant graph is no more connected). See change 85
  (SMD-1632) for the measurements and the decision.

## Before this touches anything sensitive

Two constraints that are not engineering problems.

**Data.** A brain is one shared `thoughts` table with no per-user isolation,
reached with keys (scoped and hashed, FORK.md's fix 14; they can ride in a URL)
or the `auth` profile's tokens. Every captured thought's text goes to the model
endpoints — embedding, metadata extraction and the background passes — which are
local Ollama by default. An endpoint not declared local (`OB1_LLM_LOCAL`, and
`OB1_CHAT_LOCAL` for a chat endpoint of its own) gets
only what the egress gate lets through, which by default is nothing until an
`OB1_EGRESS_ALLOW` term names it ([`SETUP.md`](SETUP.md), "What may leave the
box"). That is fine for personal notes. It is not an architecture
to put regulated or patient-adjacent data into.

**Licence.** Daemonic Brain is a derivative of Open Brain under its licence,
FSL-1.1-MIT, © Nate B. Jones ([`LICENSE.md`](LICENSE.md)). "Your internal use and
access" is an explicitly Permitted Purpose, so running it privately for internal
tooling is squarely allowed. A **Competing Use** — making it available to others
in a commercial product with the same or substantially similar functionality —
is not. Each Open Brain version converts to MIT two years after it is published.
Fine as internal tooling; get a legal read before any of it ships in a product.
