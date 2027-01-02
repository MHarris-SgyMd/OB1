# changes/ — one file per change

The record of every change from 18 on is one file in this directory, and
[the index](#index) at the end of this file lists them; changes 1–17 are
[`FORK.md`](../FORK.md)'s table, the record of the fork era. How a change is
versioned and released is [`MAINTAINING.md`](../MAINTAINING.md). A change file is
in one of two states:

- **`NNN-<slug>.md` — a numbered change.** The change number is the one code
  comments cite as "FORK.md change N" and `db/README.md`'s migration map cites as
  "NNN change M". The numbers run contiguously from 18 with no gap and no
  duplicate. Only the release step creates one of these (18–103 predate it).
- **`smd-NNNN.md` — a release fragment** (SMD-1804): what a pull request ships.
  It has no change number yet; the release step assigns one when it assembles a
  release, turning the fragment into `NNN-<slug>.md` in merge order. So a merge of
  `main` while a PR is in review renumbers nothing, and two PRs never collide on a
  number. One pull request of a ticket that lands as several may name its own,
  `smd-NNNN-<piece>.md` ([below](#a-ticket-that-lands-as-several-pull-requests)).
  A fragment needs no edit to the index: it lists numbered files
  alone and says, in one fixed sentence, that the `smd-*.md` files here are
  what has landed since the last release — so two PRs that each add a fragment
  never conflict on it. The index is the release step's to move (SMD-2084).

Until SMD-1917 these were `### N.` sections of one 1.2 MB, 17,700-line FORK.md
that no context window could hold whole, numbered by hand at PR time and
renumbered at every merge of `main`.

## A fragment (what a PR adds)

```markdown
---
type: added        # one of: added | changed | deprecated | removed | fixed | security  (Keep a Changelog's six)
bump: minor        # one of: major | minor | patch  (the version rules in MAINTAINING.md; a `patch` that ships a migration is refused)
tickets: [SMD-1804]        # one or more SMD-#### ids
migrations: [044]          # the migration numbers this change adds, or [] for none
---

## Changelog

One to three lines for CHANGELOG.md, no leading bullet, naming every ticket the
front matter lists and no other (the release pairing reads a version's tickets
from this line), and the migration numbers.

## Record

The change's record, to the end of the file. Its FIRST line is the title —
"Thing — consequence (SMD-NNNN)", ending in every ticket the front matter lists
and no other, as "(SMD-1 / 2)" — what will follow `# N. ` once numbered; then a blank line,
then the body in the shape below; `## ` sub-headings of its own are kept. Cite
tickets, migration numbers and existing change numbers; do not give the record
its own number or heading — the release step does.
```

**A removal names its side of the version contract** (SMD-2687). This applies to
a fragment that removes or renames a URL, route, port or setting in a file a
release ships, a flag or named value of a command a shipped image runs, or that
deletes vendored code. One sentence of its record says which side of the
contract the change falls on (MAINTAINING.md, "Versioning"). Inside the contract
it is a `major`. Maintainer tooling and vendored code are outside
it, so there it is a `minor`, and its Changelog body carries an **Upgrading:**
line. SMD-2878's record is the example: the three-brain stack's file was
tooling.

**Name another change by its ticket, not its fragment's path** (SMD-2047). The
cut numbers every fragment and rewrites no mention of one, so a
`changes/smd-NNNN.md` path in a fragment points at nothing after it. Write
"SMD-NNNN's record" instead, or "SMD-NNNN's record of PR 2" for one pull
request's; a path pinned to a commit (`<sha>:changes/smd-NNNN.md`) still
resolves.

`CONTRIBUTING.md` says when a fragment is required. `check-consistency`
validates every fragment (the six types, a bump the migrations allow, both bodies
present and in that order, the changelog line and the title naming the tickets,
no numbered heading in the record, no path to a fragment, its review table's
header and Caught cells, the line cap below)
— the same function the release step runs before it writes. The record's
heading is `## Record`; a fragment written before SMD-3765 carries it as
`## FORK`, which is read the same way, and one carrying both is refused.

### A ticket that lands as several pull requests

**Each pull request may ship a fragment of its own** (SMD-4630):
`smd-NNNN-<piece>.md`. The piece is the pull request's name in the ticket's
plan, in lower-case words joined by dashes, a letter first and no number with
a leading zero: `smd-2435-pr-3c-2.md` for SMD-2435's PR 3c-2. It is a fragment
like any other:

- its own front matter: the type, the bump and the migrations of that pull
  request;
- a changelog line that says what that pull request ships;
- its own title, which no other record has. The index shows the part before
  the title's dash, so that part tells the records apart;
- an opening line that names the piece ("PR 3c-2 of SMD-2435."), which the
  numbered file's name will not;
- the 150-line cap to itself;
- a change number of its own at the cut. Fragments that arrive in one merge
  are numbered by name, a run of digits read as its number: a ticket's
  `smd-NNNN.md`, then `pr-2` before `pr-10`.

A ticket that lands whole uses the plain `smd-NNNN.md`, and so may a ticket's
first pull request. A later pull request may add its section to that file
while it fits under the 150 lines, and brings the file's title and changelog
line up to date.

**A pull request whose section does not fit ships a fragment of its own.** It
leaves the ticket's merged text as it is, the title and the changelog line
too. It does not join lists into paragraphs, drop review rows or reword the
earlier sections to get under the cap: a list stays a list, and the cap counts
lines so that a record stays a size a reader can hold. It cites an earlier
pull request's record as "PR 3c-1's record"; another ticket's record cites it
as "SMD-2435's record of PR 3c-1".

**A merged fragment is not renamed or split.** Its place in the order is the
merge that brought its name, so a file renamed or split out later is numbered
at that later merge, after the records that merged before it; and a split
rewrites merged text. SMD-2435's record was split once, when this rule was
made.

**A pull request open when a release numbered its ticket's record ships a
new pending record for its own slice** (SMD-4656). The release made that
record a numbered file, so it is released, and a released record stays as
the release wrote it. To git the cut was a rename: merging `main` follows it
and puts the lines the pull request added to `smd-NNNN.md` into the
numbered `NNN-<slug>.md`, with no conflict. Where the pull request rewrote
most of the file, git stops on a conflict instead, and keeping the file
brings back a pending record with a released record's title. So the pull
request merges `main`, leaves the numbered file as `main` holds it
(`git checkout origin/main -- changes/NNN-<slug>.md`), and puts its section
in `smd-NNNN-<piece>.md`, with a title of its own.

Check 15 holds the name, the title and the cap, and check 16 that the name's
ticket is one the front matter lists; the landing check refuses a pull
request whose merge changes a numbered record of a released range, a release
cut and a retitle that moves the index aside (SMD-4656); the rest is held by
review.

## The shape of the record

Bold-led paragraphs, in this order, each only if it applies:

- **What changed.** The mechanism, in the file's own terms.
- **Why.** The measured defect — what was observed, on what, before.
- **Held.** The check, the test, the CI line that fails when it comes back.
- **Measured after.** The numbers on the same setup, after.
- **Review passes.** A table, one row per finding that changed the mechanism,
  headed `| Pass | Finding | Caught | Fix |`. Not a paragraph per pass: the
  prose is in the pass's commit body, where `(caught: …)` tags live and
  `scripts/mechanism-yield.ts` reads them. A finding worth more than a row is
  worth a follow-up ticket. Check 16 holds a fragment's table: its header,
  four cells to a row, and the Caught cells (SMD-5025). What a Fix cell says,
  and which findings get a row, are held by review. A table begun before
  SMD-4874, of December 2026, may say `cold read` or `CI`, as this page did
  until then, or head its columns otherwise: it keeps its own words, in a row
  added later too. Check 16 does not read the tables that said otherwise than
  this page when it began to read, four of them begun since SMD-4874:
  `scripts/fragments.ts` names each (`REVIEW_TABLE_ENTRIES`). Every other
  table in a fragment is read, a new one in an older fragment too. In a table
  begun since, the last two columns:
  - **Caught** is what caught the finding, in the word a commit's
    `(caught: …)` tag takes for it: `cold-read`, `run-it`, `mutant`,
    `walkthrough` or `automated`. MAINTAINING.md's "Review passes: what caught
    a finding is written at the catch" says what each is; CI is `automated`.
    A finding that two of them caught names both, each once, with a comma
    and a space between; a commit's tag takes one.
  - **Fix** is what changed, in a few words, or the fix's commit, or both.
- **Not taken.** What was argued and declined, and why.
- **Follow-ups.** The tickets filed.
- **Upstream status.**

A file — fragment or numbered — is at most **150 lines**. The 47 numbered files
that were over it when the split landed (46 from FORK.md, and 103, which reached
`main` as a hand-numbered section while the split was in review) are listed in
check 15's `OVERSIZE_AT_SPLIT` with the line count they had then, rounded up to
ten, and may only shrink: a listed
file that fits under the cap fails until its entry is dropped, and a listed file
that grows past its ceiling fails.
[`102-…`](102-every-knob-the-server-reads-reaches.md) is the first record cut to
the shape (470 lines to 119);
[`108-…`](108-fork-md-is-the-front-door-and-every-change.md), SMD-1917's own
record, is the second.

## At a release

`bun scripts/assemble-release.ts` (dry run; `--write` applies) takes the
fragments in merge order — when each arrived on the branch's first-parent line,
the merge that brought it; those of one merge by ticket number, a ticket's
`smd-NNNN.md` before its pieces — writes each as the next `NNN-<slug>.md` with its
`# N. <title>` heading, removes the fragment, regenerates the index below with
`scripts/changes-index.ts`, writes the `CHANGELOG.md` section and appends to
`releases.json`, which freezes the shas of the migrations in the range and records
the change numbers. It runs check 16's rules first and refuses what CI would.
It refuses a branch that merged `main` in, whose merge every record it brought
would arrive at, numbered by ticket: rebuild the cut on the new `main`. The dry
run names the records that share an arrival (SMD-4644).
`--write` needs the repository (a full clone, not a shallow one), a `main` to
read a merge of by (the project remote's as last fetched, else a local one), a
clean tree, committed fragments, and a tree that already says the version —
`BRAIN_VERSION` bumped and a `NNN_schema_version.sql` writing it as the highest
migration, the cut's first commit (SMD-1860). The PR lands both commits; the tag on the merge
commit runs `.github/workflows/release.yml`, which publishes the images and the
release, the numbered change files attached. MAINTAINING.md's "Versioning" and
"Cutting a release" have the scheme and the cut.

## History

The text of 18–102 is verbatim from FORK.md at the split, the heading level
changed, with two placements moved: the "second vector store beside Postgres"
design (SMD-1038) sat inside change 19's span and is in
[change 79](079-the-store-measured-against-pgvector.md), the measurement it
pre-registered; "The recurring defect in this fork: a value defined twice" is a
house rule and a standing section of FORK.md (MAINTAINING.md's "The recurring
defect: a value defined twice" since SMD-3765). Their history before the split
is FORK.md's: `git log -- FORK.md`, or
`git log -S '<a phrase from the file>' -- FORK.md`. Git does not follow a split
of one file into eighty-five, so `git log --follow` on a change file starts at
the split.

## Held by

`scripts/check-consistency.ts` check 15: file names (numbered, a fragment or a
piece's fragment), no fragment with another record's title,
contiguous numbers, the `# N.` heading matching the name, the line cap and its
ratchet, MAINTAINING.md and FORK.md each under the byte ceiling and carrying
neither a numbered section at any heading level nor the index's markers, the
index between this file's markers equal to what `scripts/changes-index.ts` renders
from this directory's numbered files (a fragment changes nothing there), and
every "FORK.md change N" / "FORK change N" / `changes/NNN` / "NNN change M"
citation in a file git tracks or would track — and every "change N" in the
record itself — naming a number with a file (or a row of the 1–17 table). Check
16 holds the fragment shape; check 17 the changelog, the release pairing and the
frozen migrations. `scripts/check-landing.ts`, on a pull request, holds that it
ships a fragment, and that its merge leaves every numbered record of a
released range as the release wrote it, a release cut and a retitle that moves
the index aside (SMD-1857, SMD-4656).

## Index

Generated by `scripts/changes-index.ts` from this directory's numbered files (in
FORK.md until SMD-3765); check 15 fails the tree when the two differ.

<!-- changes-index:start — generated from changes/ by scripts/changes-index.ts; do not edit by hand -->
**908 numbered changes** since the pin: 1–17 are [FORK.md's table](../FORK.md#what-we-changed); 18–908 are one file each in this directory, newest last. A change's record is its file; the review-pass prose behind it is in the commits (`(caught: …)` tags, read by `scripts/mechanism-yield.ts`).

| # | Change | Ticket |
| --- | --- | --- |
| 18 | [Long captures stay searchable](018-long-captures-stay-searchable.md) | — |
| 19 | [Default embedding model → `qwen3-embedding:4b` at 1024 dimensions](019-default-embedding-model-to-qwen3-embedding-4b.md) | — |
| 20 | [Shared scaffolding, and pure logic lifted out of `index.ts`](020-shared-scaffolding-and-pure-logic-lifted-out.md) | — |
| 21 | [Every mutation is recorded](021-every-mutation-is-recorded.md) | — |
| 22 | [`update_thought` and `delete_thought`](022-update-thought-and-delete-thought.md) | — |
| 23 | [A stable agent identity](023-a-stable-agent-identity.md) | — |
| 24 | [A trigram index on `thoughts.content`](024-a-trigram-index-on-thoughts-content.md) | — |
| 25 | [The benchmark corpus was truncated, and nobody knew](025-the-benchmark-corpus-was-truncated-and-nobody.md) | — |
| 26 | [Keyword search](026-keyword-search.md) | — |
| 27 | [Contextual retrieval, measured](027-contextual-retrieval-measured.md) | — |
| 28 | [A filtered search reaches the index](028-a-filtered-search-reaches-the-index.md) | — |
| 29 | [A lease per thought, and the re-embed that proves it](029-a-lease-per-thought-and-the-re-embed.md) | — |
| 30 | [Entities and relationships](030-entities-and-relationships.md) | — |
| 31 | [GraphRAG, measured](031-graphrag-measured.md) | — |
| 32 | [Hybrid ranking](032-hybrid-ranking.md) | — |
| 33 | [An unchanged edit is never a duplicate](033-an-unchanged-edit-is-never-a-duplicate.md) | — |
| 34 | [The head window is recorded on the row](034-the-head-window-is-recorded-on-the-row.md) | — |
| 35 | [Preflight sees an unfinished re-embed](035-preflight-sees-an-unfinished-re-embed.md) | — |
| 36 | [`match_thoughts` reaches the index at the shipped width](036-match-thoughts-reaches-the-index-at-the-shipped.md) | — |
| 37 | [`match_thoughts` blends recency into its ranking](037-match-thoughts-blends-recency-into-its-ranking.md) | — |
| 38 | [A vector carries its model](038-a-vector-carries-its-model.md) | — |
| 39 | [The operator's way to say "I know"](039-the-operator-s-way-to-say-i-know.md) | — |
| 40 | [A re-capture's windows stay while the label vouches for them](040-a-re-capture-s-windows-stay-while-the-label.md) | — |
| 41 | [003's missing half](041-003-s-missing-half.md) | — |
| 42 | [OAuth discovery is a 404](042-oauth-discovery-is-a-404.md) | SMD-1246 |
| 43 | [pgvector off the search path](043-pgvector-off-the-search-path.md) | SMD-1247 |
| 44 | [The read tools print the thought id, so `update_thought` and `delete_thought` can reach what a search found](044-the-read-tools-print-the-thought-id-so-update.md) | SMD-1248 |
| 45 | [`thought_stats` aggregates in SQL](045-thought-stats-aggregates-in-sql.md) | SMD-1249 |
| 46 | [Derivation and supersession: what a thought was built from, and which it replaces](046-derivation-and-supersession-what-a-thought.md) | SMD-1253 |
| 47 | [`trace_provenance` bounds its work, not only its output](047-trace-provenance-bounds-its-work.md) | SMD-1288 |
| 48 | [`search_thoughts` no longer floors long captures out of the results](048-search-thoughts-no-longer-floors-long-captures.md) | SMD-1300 |
| 49 | [The caveat rule is stated at the table](049-the-caveat-rule-is-stated-at-the-table.md) | SMD-1052 |
| 50 | [The chunk limit follows the model's window, not a constant](050-the-chunk-limit-follows-the-model-s-window.md) | SMD-1305 |
| 51 | [Two vendored recipes stop handing untrusted content a shell](051-two-vendored-recipes-stop-handing-untrusted.md) | SMD-1251 |
| 52 | [The PostgREST store maps every row it returns](052-the-postgrest-store-maps-every-row-it-returns.md) | SMD-1040 |
| 53 | [The post-floor recall levers, measured](053-the-post-floor-recall-levers-measured.md) | SMD-1301, SMD-1302, SMD-1304 |
| 54 | [A pass that proposes which thoughts supersede which](054-a-pass-that-proposes-which-thoughts-supersede.md) | SMD-1294 |
| 55 | [Query decomposition, measured](055-query-decomposition-measured.md) | SMD-1318 |
| 56 | [The migrator owns the re-run](056-the-migrator-owns-the-re-run.md) | SMD-1193 |
| 57 | [A lease outlasts a missed heartbeat, not a batch](057-a-lease-outlasts-a-missed-heartbeat-not-a-batch.md) | SMD-1023 |
| 58 | [Vendored SQL stops replacing what the migrations own](058-vendored-sql-stops-replacing-what.md) | SMD-1250 |
| 59 | [Decompose-then-rerank, measured on two corpora](059-decompose-then-rerank-measured-on-two-corpora.md) | SMD-1420 |
| 60 | [`update_thought` takes provenance](060-update-thought-takes-provenance.md) | SMD-1323 |
| 61 | [021's evidence backfill runs with the operator's acceptances out of its sight](061-021-s-evidence-backfill-runs-with-the-operator.md) | SMD-1421 |
| 62 | [A capturing role's grants are documented and checked for the whole capture path, not `thoughts` alone](062-a-capturing-role-s-grants-are-documented.md) | SMD-1226 |
| 63 | [A capture takes the fingerprint lock too](063-a-capture-takes-the-fingerprint-lock-too.md) | SMD-1043 |
| 64 | [The vendored extensions authenticate the way the core server does](064-the-vendored-extensions-authenticate-the-way.md) | SMD-1252 |
| 65 | [An opt-in query log turns real use into a replayable eval, and a CI gate holds a recall floor against the searches people actually ran](065-an-opt-in-query-log-turns-real-use.md) | SMD-1295 |
| 66 | [A re-capture writes no provenance](066-a-re-capture-writes-no-provenance.md) | SMD-1453 |
| 67 | [The vendored recipes and integrations authenticate the way the extensions do](067-the-vendored-recipes-and-integrations.md) | SMD-1455 |
| 68 | [delete_thought joins the writers' lock order, closing a deadlock between an accept and a delete of the superseded thought](068-delete-thought-joins-the-writers-lock-order.md) | SMD-1462 |
| 69 | [The vendored writers of a thought's content and vector go through the functions that own them](069-the-vendored-writers-of-a-thought-s-content.md) | SMD-1228 |
| 70 | [The routing count is gated by a sample of the heap](070-the-routing-count-is-gated-by-a-sample.md) | SMD-1463 |
| 71 | [The vendored captures that inserted a thought go through the 3-argument `upsert_thought`](071-the-vendored-captures-that-inserted-a-thought.md) | SMD-1524 |
| 72 | [A loaded bench corpus outlives the run](072-a-loaded-bench-corpus-outlives-the-run.md) | SMD-1493 |
| 73 | [The SQL shim takes PostgREST's JSON-path column and hands a timestamp back as a string](073-the-sql-shim-takes-postgrest-s-json-path-column.md) | SMD-1544 |
| 74 | [The servers on the SQL shim run under Bun](074-the-servers-on-the-sql-shim-run-under-bun.md) | SMD-1480 |
| 75 | [The MCP endpoint answers GET with 405 before `authenticate()`](075-the-mcp-endpoint-answers-get-with-405-before.md) | SMD-1259 |
| 76 | [The kept bench corpus answers the exact oracle from its marker](076-the-kept-bench-corpus-answers-the-exact-oracle.md) | SMD-1562 |
| 77 | [The SQL shim reads the catalog](077-the-sql-shim-reads-the-catalog.md) | SMD-1588 |
| 78 | [Every vendored MCP server is built for the request, or the session, it answers](078-every-vendored-mcp-server-is-built.md) | SMD-1497 |
| 79 | [The store measured against pgvector, and the second store not built](079-the-store-measured-against-pgvector.md) | SMD-1037 |
| 80 | [The gate's sample is drawn by TID range](080-the-gate-s-sample-is-drawn-by-tid-range.md) | SMD-1526 |
| 81 | [Quantised vector indexes at the shipped width, measured on real vectors](081-quantised-vector-indexes-at-the-shipped-width.md) | SMD-1501 |
| 82 | [LanceDB, the embedded store, measured too](082-lancedb-the-embedded-store-measured-too.md) | SMD-1662 |
| 83 | [The `@hono/mcp` pin moves from 0.1.1 to 0.1.5](083-the-hono-mcp-pin-moves-from-0-1-1-to-0-1-5.md) | SMD-1607 |
| 84 | [The MCP stack moves together](084-the-mcp-stack-moves-together.md) | SMD-1643, SMD-1616 |
| 85 | [A live row an HNSW walk cannot reach is the geometry, not the vacuum](085-a-live-row-an-hnsw-walk-cannot-reach.md) | SMD-1632 |
| 86 | [The read model, measured](086-the-read-model-measured.md) | SMD-1696 |
| 87 | [The composed match, measured](087-the-composed-match-measured.md) | SMD-1707 |
| 88 | [The knowledge-update slice was already reported and is the best one](088-the-knowledge-update-slice-was-already-reported.md) | SMD-1720 |
| 89 | [GraphRAG as an expansion/rerank stage, measured on the *typed* graph and beyond recall](089-graphrag-as-an-expansion-rerank-stage-measured.md) | SMD-1738 |
| 90 | [A capture that cites a returned id is logged as a use of it, and `eval-utilization.ts` reads the query log for the layer every other number here skips](090-a-capture-that-cites-a-returned-id-is-logged.md) | SMD-1719 |
| 91 | [`match_thoughts` runs with `jit = off`](091-match-thoughts-runs-with-jit-off.md) | SMD-1624 |
| 92 | [A NULL `created_at` is `null`, not the fabricated epoch, and a timestamp with no ISO form renders as its own text](092-a-null-created-at-is-null-not-the-fabricated.md) | SMD-1328 |
| 93 | [The community schemas apply on plain Postgres](093-the-community-schemas-apply-on-plain-postgres.md) | SMD-1796 |
| 94 | [`match_thoughts` pins the two planner paths its statements are built around](094-match-thoughts-pins-the-two-planner-paths.md) | SMD-1677, SMD-1703 |
| 95 | [A thought cited as a source cannot be deleted from under the citation](095-a-thought-cited-as-a-source-cannot-be-deleted.md) | SMD-1712 |
| 96 | [The two `created_at` mappers change 92 scoped out take the same rule](096-the-two-created-at-mappers-change-92-scoped-out.md) | SMD-1803 |
| 97 | [The SQL store is the default](097-the-sql-store-is-the-default.md) | SMD-1797 |
| 98 | [The cite shape is stated at the table](098-the-cite-shape-is-stated-at-the-table.md) | SMD-1749 |
| 99 | [The stack publishes one port, on loopback](099-the-stack-publishes-one-port-on-loopback.md) | SMD-1844 |
| 100 | [Two counted surfaces read one typed source instead of drifting by hand](100-two-counted-surfaces-read-one-typed-source.md) | SMD-1805, SMD-1471 |
| 101 | [The chat calls can have an endpoint of their own](101-the-chat-calls-can-have-an-endpoint-of-their.md) | SMD-1902 |
| 102 | [Every knob the server reads reaches the container](102-every-knob-the-server-reads-reaches.md) | SMD-1843 |
| 103 | [Change 69's five servers name the key on 008's audit row](103-change-69-s-five-servers-name-the-key-on-008.md) | SMD-1541 |
| 104 | [A version for the fork, reported by the brain, with a changelog beside the design record](104-a-version-for-the-fork-reported-by-the-brain.md) | SMD-1804 |
| 105 | [The supersession judge has a model of its own](105-the-supersession-judge-has-a-model-of-its-own.md) | SMD-1901 |
| 106 | [Two fork conventions become checks](106-two-fork-conventions-become-checks.md) | SMD-1808 |
| 107 | [Nothing decided which content may leave the box for a model call](107-nothing-decided-which-content-may-leave-the-box.md) | SMD-1903 |
| 108 | [FORK.md is the front door, and every change is one file](108-fork-md-is-the-front-door-and-every-change.md) | SMD-1917 |
| 109 | [The stable brain is a derived view over the records, rebuilt by one tool](109-the-stable-brain-is-a-derived-view-over.md) | SMD-1806 |
| 110 | [The workers, benches, suites and evals are type-checked](110-the-workers-benches-suites-and-evals-are-type.md) | SMD-1932 |
| 111 | [The query log's column set: a filter that is finally written, the arm that served a query, and the tier that wrote it](111-the-query-log-s-column-set-a-filter.md) | SMD-1490 |
| 112 | [The connector taxonomy](112-the-connector-taxonomy.md) | SMD-1933 |
| 113 | [`thought_audit` becomes the log of record](113-thought-audit-becomes-the-log-of-record.md) | SMD-1730 |
| 114 | [The scripts are TypeScript, type-checked where they run](114-the-scripts-are-typescript-type-checked-where.md) | SMD-1870 |
| 115 | [The entity graph answers "what is central about X" from one command](115-the-entity-graph-answers-what-is-central-about-x.md) | SMD-1938 |
| 116 | [A seekable prune index on the query log, and the awaited write measured and kept](116-a-seekable-prune-index-on-the-query-log.md) | SMD-1492 |
| 117 | [Every thought in the dogfood brain labelled by kind](117-every-thought-in-the-dogfood-brain-labelled.md) | SMD-1951 |
| 118 | [`main`'s ruleset becomes a file the tree holds to the workflow](118-main-s-ruleset-becomes-a-file-the-tree-holds.md) | SMD-1856 |
| 119 | [The SQL-safety guard rail is a check](119-the-sql-safety-guard-rail-is-a-check.md) | SMD-1936 |
| 120 | [A landing that changes the fork records itself, and the merge queue is built but refused](120-a-landing-that-changes-the-fork-records-itself.md) | SMD-1857 |
| 121 | [Three shared modules for the tools beside the server](121-three-shared-modules-for-the-tools-beside.md) | SMD-1985 |
| 122 | [The board reaches the brain by a sweep that runs itself](122-the-board-reaches-the-brain-by-a-sweep-that-runs.md) | SMD-1954 |
| 123 | [A release publishes what it names](123-a-release-publishes-what-it-names.md) | SMD-1860 |
| 124 | [Was the confidence earned](124-was-the-confidence-earned.md) | SMD-1809 |
| 125 | [A key that may only add](125-a-key-that-may-only-add.md) | SMD-1298 |
| 126 | [A session leaves one thought behind](126-a-session-leaves-one-thought-behind.md) | SMD-1989, SMD-1298 |
| 127 | [check-fork compares the grants table both ways, and the commit grammar reads a thirteenth pass](127-check-fork-compares-the-grants-table-both-ways.md) | SMD-1990 |
| 128 | [A wrong `OB1_TIER` is caught at boot instead of silently emptying the query log](128-a-wrong-ob1-tier-is-caught-at-boot-instead.md) | SMD-1953 |
| 129 | [The tool-call stream is kept alive for as long as the tool runs, and a client that leaves is logged](129-the-tool-call-stream-is-kept-alive-for-as-long.md) | SMD-1864 |
| 130 | [Retrieval tells what the operator said from what an agent concluded](130-retrieval-tells-what-the-operator-said-from-what.md) | SMD-1726 |
| 131 | [enhanced-mcp's read tools address a thought by its UUID](131-enhanced-mcp-s-read-tools-address-a-thought.md) | SMD-1525 |
| 132 | [The SQL shim answers what PostgREST answers](132-the-sql-shim-answers-what-postgrest-answers.md) | SMD-1602 |
| 133 | [Shim everywhere](133-shim-everywhere.md) | SMD-1798 |
| 134 | [Entity extraction sent the whole thought in one unbounded call](134-entity-extraction-sent-the-whole-thought-in-one.md) | SMD-1879 |
| 135 | [A resuming agent asks what changed since it was last here](135-a-resuming-agent-asks-what-changed-since.md) | SMD-1296 |
| 136 | [The extractor's hedge, graded blind](136-the-extractor-s-hedge-graded-blind.md) | SMD-1982 |
| 137 | [The third layer measured](137-the-third-layer-measured.md) | SMD-1713 |
| 138 | [The session hook captures at checkpoints](138-the-session-hook-captures-at-checkpoints.md) | SMD-2012 |
| 139 | [Bun-native entrypoints](139-bun-native-entrypoints.md) | SMD-1799 |
| 140 | [Every capture source maps to the same five things, the source form is kept and the text and edges are derived from it](140-every-capture-source-maps-to-the-same-five.md) | SMD-1867 |
| 141 | [One renderer and one merge rule for a Linear ticket, whichever tool writes it](141-one-renderer-and-one-merge-rule-for-a-linear.md) | SMD-1958 |
| 142 | [A runaway extraction call ran to its answer budget before it was known to be one](142-a-runaway-extraction-call-ran-to-its-answer.md) | SMD-1960 |
| 143 | [Preflight passed a local model endpoint it never dialled](143-preflight-passed-a-local-model-endpoint-it-never.md) | SMD-1875 |
| 144 | [A ticket's dated sections are thoughts of their own](144-a-ticket-s-dated-sections-are-thoughts-of-their.md) | SMD-2059 |
| 145 | [enhanced-mcp's search tools stop sending the tier and the dates as containment keys](145-enhanced-mcp-s-search-tools-stop-sending.md) | SMD-1986 |
| 146 | [Retire the Edge Function build](146-retire-the-edge-function-build.md) | SMD-1800 |
| 147 | [The incremental replay measured](147-the-incremental-replay-measured.md) | SMD-1998 |
| 148 | [graph-centrality reads the ticket lifecycle board-sync already stamps](148-graph-centrality-reads-the-ticket-lifecycle.md) | SMD-1994 |
| 149 | [A brain says what it is at runtime](149-a-brain-says-what-it-is-at-runtime.md) | SMD-2041 |
| 150 | [FORK.md's index lists numbered changes alone](150-fork-md-s-index-lists-numbered-changes-alone.md) | SMD-2084 |
| 151 | [Three vendored MCP servers' CORS allow-lists name the two headers a browser client sends after initialize](151-three-vendored-mcp-servers-cors-allow-lists-name.md) | SMD-1668 |
| 152 | [The dashboards off Supabase](152-the-dashboards-off-supabase.md) | SMD-1801 |
| 153 | [rest-api's `POST /search` drops restricted thoughts by the column and reads its date bounds as instants, and `GET /recent` takes the tier filter its siblings had](153-rest-api-s-post-search-drops-restricted-thoughts.md) | SMD-2054 |
| 154 | [A typed-decision tier the Jev spikes share](154-a-typed-decision-tier-the-jev-spikes-share.md) | SMD-2050 |
| 155 | [The registry lookup's lock waits are capped and a timed-out lookup is retried briefly, a key it still cannot confirm is refused with a retry, and a revocation the server has read stands through any failure](155-the-registry-lookup-s-lock-waits-are-capped.md) | SMD-2072 |
| 156 | [The writable projection prototyped](156-the-writable-projection-prototyped.md) | SMD-1999 |
| 157 | [Docs and policy off Supabase](157-docs-and-policy-off-supabase.md) | SMD-1802 |
| 158 | [A session's end steps aside for the checkpoint its child is still posting, and supersedes it](158-a-session-s-end-steps-aside-for-the-checkpoint.md) | SMD-2035 |
| 159 | [The workflows name their runner image and pin every action to a commit; Dependabot moves the pins and check 23 holds them](159-the-workflows-name-their-runner-image-and-pin.md) | SMD-2093 |
| 160 | [rest-api sets the request's CORS headers once, on every response the main handler returns, and answers an unlisted origin with no allow-origin header](160-rest-api-sets-the-request-s-cors-headers-once.md) | SMD-2079 |
| 161 | [The event log is the source of truth](161-the-event-log-is-the-source-of-truth.md) | SMD-1997 |
| 162 | [resolve_agent writes a key's row only when the write says something, and a revocation that commits during its wait is answered REVOKED](162-resolve-agent-writes-a-key-s-row-only-when.md) | SMD-2090 |
| 163 | [The extension and recipe schemas apply on plain Postgres](163-the-extension-and-recipe-schemas-apply-on-plain.md) | SMD-1810 |
| 164 | ["Schema migrations" runs test-schema.ts at both embedding widths at once, not one after the other](164-schema-migrations-runs-test-schema-ts-at-both.md) | SMD-2092 |
| 165 | [One thought per episode of a session, not per session](165-one-thought-per-episode-of-a-session-not-per.md) | SMD-2013 |
| 166 | [rest-api's ingest proxy and smart-ingest's extraction trigger read their upstream from a URL variable of their own, http(s) only](166-rest-api-s-ingest-proxy-and-smart-ingest.md) | SMD-2110 |
| 167 | [`deploy/tier.sh` + `db/tier.Dockerfile` make `tier.ts --refresh` runnable; refresh marks its targets and refuses its source, a brain, or a stranger](167-deploy-tier-sh-db-tier-dockerfile-make-tier-ts.md) | SMD-2036 |
| 168 | [test-schema.ts loads its match_thoughts fixtures without the HNSW index and builds it after](168-test-schema-ts-loads-its-match-thoughts-fixtures.md) | SMD-2097 |
| 169 | [The PostgREST-speaking recipe scripts are decided](169-the-postgrest-speaking-recipe-scripts-are.md) | SMD-2126 |
| 170 | [smart-ingest's write path is the fork's](170-smart-ingest-s-write-path-is-the-fork.md) | SMD-2128 |
| 171 | [A typed-decision gate after the entity extractor, measured on the cases a regex cannot judge](171-a-typed-decision-gate-after-the-entity-extractor.md) | SMD-1937 |
| 172 | [An opt-in model-written session summary](172-an-opt-in-model-written-session-summary.md) | SMD-2014 |
| 173 | [test-live.ts stops waiting on clocks it does not test](173-test-live-ts-stops-waiting-on-clocks-it-does.md) | SMD-2135 |
| 174 | [graph-centrality reads the dependency edges 053 already stores](174-graph-centrality-reads-the-dependency-edges-053.md) | SMD-2061 |
| 175 | [The capture event carries the payload](175-the-capture-event-carries-the-payload.md) | SMD-2115 |
| 176 | [The pipeline takes ingestion-contract items from a file](176-the-pipeline-takes-ingestion-contract-items-from.md) | SMD-2136 |
| 177 | [Tool refusals carry a machine-readable code; the session hook reads the code, not the server's prose](177-tool-refusals-carry-a-machine-readable-code.md) | SMD-1978 |
| 178 | [The orchestration tool is n8n](178-the-orchestration-tool-is-n8n.md) | SMD-1863 |
| 179 | [The entity graph refuses a number or a type word the extractor names and retypes an identifier-shaped person or place, at the writer and over the rows before it; the people facet takes the same rule](179-the-entity-graph-refuses-a-number-or-a-type-word.md) | SMD-1935 |
| 180 | [graph-centrality --decay-blocked sinks a blocked open thought to a pre-registered 0.25 instead of dropping it, and names its blockers](180-graph-centrality-decay-blocked-sinks-a-blocked.md) | SMD-2181 |
| 181 | [The session-capture hook blanks a secret and sends the summary, where one key refused the whole episode](181-the-session-capture-hook-blanks-a-secret.md) | SMD-2127 |
| 182 | [`deploy/canary.sh` stands a canary beside a running stack and takes it down again; a refresh copies the source's database settings](182-deploy-canary-sh-stands-a-canary-beside.md) | SMD-2038, SMD-2037 |
| 183 | [A `source:` egress term gates a row's stored label, not who may capture](183-a-source-egress-term-gates-a-row-s-stored-label.md) | SMD-1941 |
| 184 | [The Obsidian vault import recipe retires](184-the-obsidian-vault-import-recipe-retires.md) | SMD-2137 |
| 185 | [A --grant role can run the entity writer and a structured pass](185-a-grant-role-can-run-the-entity-writer.md) | SMD-2216 |
| 186 | [The session-capture hook records how many secrets it blanked on the thought itself, in `metadata.redactions`, where before the count lived only in the log and the text's markers](186-the-session-capture-hook-records-how-many.md) | SMD-2168 |
| 187 | [graph-centrality's dependency read gates only on a system that states a lifecycle](187-graph-centrality-s-dependency-read-gates.md) | SMD-2218 |
| 188 | [The data-layer job runs test-upgrade and test-preflight side by side](188-the-data-layer-job-runs-test-upgrade-and-test.md) | SMD-2219 |
| 189 | [The local-Ollama embedding recipe retires](189-the-local-ollama-embedding-recipe-retires.md) | SMD-2138 |
| 190 | [The MCP route answers a refused notification per spec: 202/503 with no body, not a dropped 200 envelope](190-the-mcp-route-answers-a-refused-notification-per.md) | SMD-2106 |
| 191 | [`tier.ts --diff` exits 3 on a window it replayed nothing from, and says which side failed to connect](191-tier-ts-diff-exits-3-on-a-window-it-replayed.md) | SMD-2182 |
| 192 | [a cross-brain compare](192-a-cross-brain-compare.md) | SMD-2109 |
| 193 | [Preflight reads a table off the role's path in one row, not the block](193-preflight-reads-a-table-off-the-role-s-path.md) | SMD-2062 |
| 194 | [rest-api holds every paging parameter to a finite integer, and a non-object body to a 400](194-rest-api-holds-every-paging-parameter.md) | SMD-2083 |
| 195 | [test-live.ts sizes \[5d\]'s and \[5f\]'s tables to what their planner decisions need](195-test-live-ts-sizes-5d-s-and-5f-s-tables-to-what.md) | SMD-2135 |
| 196 | [node_state: a thought's lifecycle, blockers and supersession are one SQL read every ranking surface shares, and graph-centrality is its first reader](196-node-state-a-thought-s-lifecycle-blockers.md) | SMD-2074 |
| 197 | [`list_thought_ids`](197-list-thought-ids.md) | SMD-2244 |
| 198 | [A thought over the extraction bound is extracted over its prefix, not failed](198-a-thought-over-the-extraction-bound-is-extracted.md) | SMD-2240 |
| 199 | [n8n as an opt-in `orchestration` profile](199-n8n-as-an-opt-in-orchestration-profile.md) | SMD-2210 |
| 200 | [preflight's ledger row, and `migrate.ts --baseline`, no longer offer to baseline an empty database](200-preflight-s-ledger-row-and-migrate-ts-baseline.md) | SMD-2237 |
| 201 | [`list_logged_searches`](201-list-logged-searches.md) | SMD-2245 |
| 202 | [The two read-only recipe scripts move onto the SQL shim](202-the-two-read-only-recipe-scripts-move-onto.md) | SMD-2144 |
| 203 | [search_thoughts' prefer_current ranks finished and replaced work below live work, opt-in, priced before it was built](203-search-thoughts-prefer-current-ranks-finished.md) | SMD-2255 |
| 204 | [The server and the Kubernetes image stop on SIGTERM, finishing what is in flight](204-the-server-and-the-kubernetes-image-stop.md) | SMD-2250 |
| 205 | [The write functions append then project](205-the-write-functions-append-then-project.md) | SMD-2116 |
| 206 | [`worker_status`](206-worker-status.md) | SMD-2131 |
| 207 | [Preflight's `schema` row prints the exact search-path statement](207-preflight-s-schema-row-prints-the-exact-search.md) | SMD-2242 |
| 208 | [The extractor's precision on long documents is now measured against a real labelled set, not the three-document planted one](208-the-extractor-s-precision-on-long-documents.md) | SMD-1961 |
| 209 | [decider-4b behind the one typed-decision contract, and the tooling to compare Jev-class models on the same client](209-decider-4b-behind-the-one-typed-decision.md) | SMD-2052 |
| 210 | [A runaway extraction call escalates to a larger local model instead of the penalised retry](210-a-runaway-extraction-call-escalates-to-a-larger.md) | SMD-2000 |
| 211 | [A malformed window is left out of a windowed thought, not the thought](211-a-malformed-window-is-left-out-of-a-windowed.md) | SMD-2260 |
| 212 | [`retry_failed` and `release_stale_leases`](212-retry-failed-and-release-stale-leases.md) | SMD-2132 |
| 213 | [The full-stack job builds the three dashboards in the background while the stack comes up, not in series after it](213-the-full-stack-job-builds-the-three-dashboards.md) | SMD-2251 |
| 214 | [The thought-enrichment backfills move onto the SQL shim](214-the-thought-enrichment-backfills-move-onto.md) | SMD-2139 |
| 215 | [Lineage for every derived artifact, with its recipe: the `derivations` table every producer writes in its artifact's transaction](215-lineage-for-every-derived-artifact.md) | SMD-1731 |
| 216 | [Preflight's remedies for a refusal or a hidden column: the `schema` row reads the SQLSTATE, three column checks read `pg_attribute`, the `vector extension` row prints the `schema` row's statement](216-preflight-s-remedies-for-a-refusal-or-a-hidden.md) | SMD-2238 |
| 217 | [`rebuild_derived`](217-rebuild-derived.md) | SMD-1732 |
| 218 | [The first n8n templates](218-the-first-n8n-templates.md) | SMD-2212 |
| 219 | [One flag scanner for every db/ script](219-one-flag-scanner-for-every-db-script.md) | SMD-2134, SMD-2015 |
| 220 | [The page store](220-the-page-store.md) | SMD-1812 |
| 221 | [server-portable moves to the MCP TypeScript SDK v2](221-server-portable-moves-to-the-mcp-typescript-sdk.md) | SMD-2278 |
| 222 | [The entity name gate as a good-shape allowlist: a high-precision identifier shape (migration 065) overrides the model's type for any type, not just a person or place](222-the-entity-name-gate-as-a-good-shape-allowlist.md) | SMD-2300 |
| 223 | [A derivation and its inputs are never paired for judgement](223-a-derivation-and-its-inputs-are-never-paired.md) | SMD-2292 |
| 224 | [The consolidation pass settles a stale proposal it no longer finds in conflict, and a pass-settled row is the pass's to reopen](224-the-consolidation-pass-settles-a-stale-proposal.md) | SMD-2297 |
| 225 | [node_state reads two tables kept current on write, so prefer_current costs its window, not the corpus](225-node-state-reads-two-tables-kept-current.md) | SMD-2256 |
| 226 | [server-portable can return a job handle instead of blocking](226-server-portable-can-return-a-job-handle-instead.md) | SMD-2273 |
| 227 | [The propose→decide spike: a deterministic entity proposer and the three-shape comparison](227-the-propose-to-decide-spike-a-deterministic.md) | SMD-2017 |
| 228 | [the async job registry survives a restart](228-the-async-job-registry-survives-a-restart.md) | SMD-2318 |
| 229 | [Hybrid entity extraction](229-hybrid-entity-extraction.md) | SMD-2321 |
| 230 | [The grading report's proposal dates go through one day renderer, `isoDay`: `2026-09-09`, not `Wed Sep 09`](230-the-grading-report-s-proposal-dates-go-through.md) | SMD-1842 |
| 231 | [One connection module for every db/ script](231-one-connection-module-for-every-db-script.md) | SMD-2302, SMD-2134 |
| 232 | [The migrator and the tier refresh read a search_path with preflight's parser](232-the-migrator-and-the-tier-refresh-read-a-search.md) | SMD-2247 |
| 233 | [A run whose model looks at fault says so and exits 3](233-a-run-whose-model-looks-at-fault-says.md) | SMD-2266 |
| 234 | [Thought genre at capture](234-thought-genre-at-capture.md) | SMD-2323 |
| 235 | [A proposal standing on a lineage pair is visible as such](235-a-proposal-standing-on-a-lineage-pair-is-visible.md) | SMD-2313 |
| 236 | [`run_worker` dry_run](236-run-worker-dry-run.md) | SMD-2272 |
| 237 | [The import runner's hardening](237-the-import-runner-s-hardening.md) | SMD-2289 |
| 238 | [The reset guards ask the connection, not the URL, and the libpq tools never parse it](238-the-reset-guards-ask-the-connection-not-the-url.md) | SMD-2317 |
| 239 | [Reference-list windows: measure the failure shape and the two candidate fixes](239-reference-list-windows-measure-the-failure-shape.md) | SMD-2269 |
| 240 | [migrate.ts and extract-entities.ts are engines: import one and call run()](240-migrate-ts-and-extract-entities-ts-are-engines.md) | SMD-2304, SMD-2134 |
| 241 | [node_state's dependency columns read the ids asked for: the gate stored, the links probed](241-node-state-s-dependency-columns-read-the-ids.md) | SMD-2267 |
| 242 | [The authorization server's proof of concept: oidc-provider on Bun proves criteria 1–5. Its outbound fetches go through a guard of our own, because the library's SSRF protection does not load under Bun, and the library's open defaults are closed](242-the-authorization-server-s-proof-of-concept-oidc.md) | SMD-2285 |
| 243 | [consolidate.ts and reembed.ts are engines: import one and call run(); the workers' numbers held to what the database takes](243-consolidate-ts-and-reembed-ts-are-engines-import.md) | SMD-2304, SMD-2134 |
| 244 | [The weekly-digest sink becomes a `db/` verb behind the egress gate](244-the-weekly-digest-sink-becomes-a-db-verb-behind.md) | SMD-2239 |
| 245 | [The authorization server's proof of concept, second leg: the runner-up, Better Auth 1.7.6, through the same 32 checks as oidc-provider, the winner's pages made unframeable, and the winning server moved to `deploy/auth/` and deployed as the `auth` compose profile with a SQLite store, its registration capped and purged](245-the-authorization-server-s-proof-of-concept.md) | SMD-2285 |
| 246 | [brain-smoke-test retires into deploy/smoke.sh, whose first check now reads the refusal instead of trusting the 200](246-brain-smoke-test-retires-into-deploy-smoke-sh.md) | SMD-2103 |
| 247 | [The content's trust on the row, read back on every thought a tool returns](247-the-content-s-trust-on-the-row-read-back.md) | SMD-1724 |
| 248 | [Every tool runs on a transport-free core and answers a typed result beside its text](248-every-tool-runs-on-a-transport-free-core.md) | SMD-2283 |
| 249 | [The SIGTERM steps judge the stop, not the runner's `docker stop`](249-the-sigterm-steps-judge-the-stop-not-the-runner.md) | SMD-2316 |
| 250 | [One origin for the stack](250-one-origin-for-the-stack.md) | SMD-1846 |
| 251 | [A stop during a provider-error pause returns the thought to the pool, not as a failed row](251-a-stop-during-a-provider-error-pause-returns.md) | SMD-2401 |
| 252 | [Blank options and the hard-stop lapse in extract and consolidate, as reembed since SMD-2304 PR 4](252-blank-options-and-the-hard-stop-lapse-in-extract.md) | SMD-2425 |
| 253 | [The pass's report beside a review is refused](253-the-pass-s-report-beside-a-review-is-refused.md) | SMD-2405 |
| 254 | [A thought's text is fenced in the prose read tools, so it cannot forge a result block](254-a-thought-s-text-is-fenced-in-the-prose-read.md) | SMD-2483 |
| 255 | [A REST core answers every MCP operation as JSON over the same core, authorized by the key, internal unless the operator opens /api](255-a-rest-core-answers-every-mcp-operation-as-json.md) | SMD-2284 |
| 256 | [Abuse limits: the authorization server sets its own, and `/mcp` takes none by design](256-abuse-limits-the-authorization-server-sets.md) | SMD-2309 |
| 257 | [A thought's metadata prints on one line in every reply, so it cannot forge a result block](257-a-thought-s-metadata-prints-on-one-line-in-every.md) | SMD-2510 |
| 258 | [prefer_current reads the tickets a thought is about, not only its own lifecycle](258-prefer-current-reads-the-tickets-a-thought.md) | SMD-2271 |
| 259 | [The root connector URL gets a compatibility window that closes with 2.0.0](259-the-root-connector-url-gets-a-compatibility.md) | SMD-2306 |
| 260 | [A supersession proposal's judge reason and review note print on one line each, so neither can forge an `ID:` line](260-a-supersession-proposal-s-judge-reason.md) | SMD-2533 |
| 261 | [The judge's reason is stored on one line, by the rule the replies print it with](261-the-judge-s-reason-is-stored-on-one-line.md) | SMD-2536 |
| 262 | [The MCP server's half of the public origin](262-the-mcp-server-s-half-of-the-public-origin.md) | SMD-2382 |
| 263 | [Two tickets Linear links are never paired for judgement](263-two-tickets-linear-links-are-never-paired.md) | SMD-2448 |
| 264 | [A capture-only key's supersedes is no existence oracle](264-a-capture-only-key-s-supersedes-is-no-existence.md) | SMD-2473 |
| 265 | [The board-sync watermark reaches the record and the compare, and long-running workers report their liveness](265-the-board-sync-watermark-reaches-the-record.md) | SMD-2261 |
| 266 | [Ollama's repeat limit is a runaway, not a provider outage](266-ollama-s-repeat-limit-is-a-runaway.md) | SMD-2449 |
| 267 | [The tier stack on proxy paths](267-the-tier-stack-on-proxy-paths.md) | SMD-2294 |
| 268 | [A `Host` the URL parser refuses, or none](268-a-host-the-url-parser-refuses-or-none.md) | SMD-2535 |
| 269 | [A capture-only key's re-capture leaves the row it lands on](269-a-capture-only-key-s-re-capture-leaves-the-row.md) | SMD-2539 |
| 270 | [The seven vendored servers that read their URL answer a `Host` the URL parser refuses, or none, as `localhost` gets answered, not with a 500; a hang-up mid-upload no longer leaves a request pending](270-the-seven-vendored-servers-that-read-their-url.md) | SMD-2595 |
| 271 | [Preflight's pass rows read the leases and the heartbeats](271-preflight-s-pass-rows-read-the-leases.md) | SMD-2423 |
| 272 | [A capture-only key cannot state a ticket's lifecycle](272-a-capture-only-key-cannot-state-a-ticket.md) | SMD-2617 |
| 273 | [A `--follow` worker outlasts a database or provider outage](273-a-follow-worker-outlasts-a-database-or-provider.md) | SMD-2599 |
| 274 | [The authorization server answers an absolute-form request target 400 instead of stopping, and a throw in a request is that request's 500](274-the-authorization-server-answers-an-absolute.md) | SMD-2615 |
| 275 | [Extraction and consolidation run as opt-in services](275-extraction-and-consolidation-run-as-opt.md) | SMD-2424 |
| 276 | [A capture-only key's thought stops being its own once another key or board-sync takes it, a pointer it wrote onto it lapses, and its pointer is re-checked at its own write](276-a-capture-only-key-s-thought-stops-being-its-own.md) | SMD-2638 |
| 277 | [A peer's odd status can no longer stop the authorization server, and a throw in a function its own code hands on is logged, not the process's end](277-a-peer-s-odd-status-can-no-longer-stop.md) | SMD-2665 |
| 278 | [The MCP tools and the REST core's operations are two projections of one contract, held by a test that reads both surfaces as a client does, and the REST gateways and three vendored MCP servers retire against it](278-the-mcp-tools-and-the-rest-core-s-operations-are.md) | SMD-1931 |
| 279 | [A capture-only key is refused `metadata.ticket`](279-a-capture-only-key-is-refused-metadata-ticket.md) | SMD-2657 |
| 280 | [A vendored MCP server's slow tool call is answered, not reset](280-a-vendored-mcp-server-s-slow-tool-call.md) | SMD-2001 |
| 281 | [The consolidation judge stops proposing related tickets as supersessions](281-the-consolidation-judge-stops-proposing-related.md) | SMD-1873 |
| 282 | [The proxy's route tables carry no comment and are held byte for byte](282-the-proxy-s-route-tables-carry-no-comment.md) | SMD-2658 |
| 283 | [The sleep scheduler, `db/sleep.ts`: extraction and consolidation while the brain is quiet, yielding on the first live call](283-the-sleep-scheduler-db-sleep-ts-extraction.md) | SMD-1794 |
| 284 | [canary.sh reads a port's bound address from the binding's JSON, which both runtimes spell `HostIp`, so `--runtime podman` stands a path-mode canary](284-canary-sh-reads-a-port-s-bound-address-from.md) | SMD-2677 |
| 285 | [kubernetes-deployment's provider calls end at OB1_LLM_TIMEOUT, and a failed chat call costs a capture its tags, not the capture, as on the core server](285-kubernetes-deployment-s-provider-calls-end.md) | SMD-2692 |
| 286 | [canary.sh names a connector at the root of the canary's own port as on the deprecated root, not as one the canary no longer answers](286-canary-sh-names-a-connector-at-the-root.md) | SMD-2661 |
| 287 | [Each request to either server but the keyless liveness probe leaves one JSON line, from an allow-list, and a span, a metric point and a log record where a collector is named, and no container's log grows without bound](287-each-request-to-either-server-but-the-keyless.md) | SMD-1849 |
| 288 | [The session-capture hook's --check warns while its url is on the deprecated root](288-the-session-capture-hook-s-check-warns-while.md) | SMD-2686 |
| 289 | [Plugins in the REST core](289-plugins-in-the-rest-core.md) | SMD-2310 |
| 290 | [Only the proxy's backends answer it](290-only-the-proxy-s-backends-answer.md) | SMD-2685 |
| 291 | [recipes/ and integrations/ resolve extensions/' pinned install through committed node_modules links, and test-auth starts their servers under --no-install](291-recipes-and-integrations-resolve-extensions.md) | SMD-1991 |
| 292 | [bench-hnsw.ts section F: `match_thoughts` under concurrency](292-bench-hnsw-ts-section-f-match-thoughts-under.md) | SMD-1500 |
| 293 | [The session-capture hook's url: the slash on the path, a ?key= refused unechoed, query values masked when printed](293-the-session-capture-hook-s-url-the-slash.md) | SMD-2743 |
| 294 | [A capture-only key's stamp yields to the first classified key that can read to re-capture the text, at a higher trust](294-a-capture-only-key-s-stamp-yields-to-the-first.md) | SMD-2664 |
| 295 | [A plugin's webhook refuses replays: a timestamped signature, and a delivery's id run once](295-a-plugin-s-webhook-refuses-replays-a-timestamped.md) | SMD-2755 |
| 296 | [The network move](296-the-network-move.md) | SMD-2583 |
| 297 | [The compose stack comes back after a reboot: Postgres and Ollama restart unless-stopped, every policy held, podman's boot unit documented](297-the-compose-stack-comes-back-after-a-reboot.md) | SMD-2760 |
| 298 | [brain_info, keyed /health and preflight report the proposal queue and the standing judged relations, so a sleep pass's findings are seen without a query](298-brain-info-keyed-health-and-preflight-report.md) | SMD-2680 |
| 299 | [The webhook delivery-id memory is the SDK's `onceById`, its lease sized from the core's own model-call deadline](299-the-webhook-delivery-id-memory-is-the-sdk.md) | SMD-2768 |
| 300 | [The server sized for the table](300-the-server-sized-for-the-table.md) | SMD-1499 |
| 301 | [The operator resets a capture-only key's settled or moved label](301-the-operator-resets-a-capture-only-key-s-settled.md) | SMD-2744 |
| 302 | [A plugin webhook answers before its capture finishes: `ctx.defer`, owned by the runtime, and `onceById`'s `defer`](302-a-plugin-webhook-answers-before-its-capture.md) | SMD-2767 |
| 303 | [Consolidation findings between two unlinked tickets are posted as one Linear comment on the newer ticket, opt-in, capped and through the egress gate](303-consolidation-findings-between-two-unlinked.md) | SMD-2681 |
| 304 | [Preflight's resident-memory row leaves out a staging index 039 is about to adopt, and says so](304-preflight-s-resident-memory-row-leaves-out.md) | SMD-2871 |
| 305 | [The sleep scheduler runs as an opt-in compose service, beside which the workers profile may not run, with its own preflight row and an opt-in grant for the query log it wakes on](305-the-sleep-scheduler-runs-as-an-opt-in-compose.md) | SMD-2678 |
| 306 | [Preflight's walk index remedy runs 039 through the migrator, after the steps 039's own decisions call for](306-preflight-s-walk-index-remedy-runs-039-through.md) | SMD-2880 |
| 307 | [The sleep scheduler survives a database restart at any sleep, checks each pass's start once before its first quiet, says each banner once, ends on a start refusal no retry mends, and says on its row a pass waiting for the provider and the refusal that ended it](307-the-sleep-scheduler-survives-a-database-restart.md) | SMD-2752 |
| 308 | [A base URL's user and password are its endpoint's Basic credential, on every Bun](308-a-base-url-s-user-and-password-are-its-endpoint.md) | SMD-2885 |
| 309 | [Bun 1.4.3 everywhere, every pin held to one version; brain-compare and n8n provisioning send a URL's user and password as Basic on every Bun](309-bun-1-4-3-everywhere-every-pin-held-to-one.md) | SMD-2894 |
| 310 | [Every suite is run: the weekly digest's and the job registry's suites in CI, and check 34 holds every `test-*` script to a workflow step or a stated reason](310-every-suite-is-run-the-weekly-digest.md) | SMD-2895 |
| 311 | [ci-parity.sh runs what CI runs, held to the workflow both ways by check 35](311-ci-parity-sh-runs-what-ci-runs-held.md) | SMD-2903 |
| 312 | [The REST core's typed client, and a forwarded refusal that carries its own words](312-the-rest-core-s-typed-client-and-a-forwarded.md) | SMD-2287 |
| 313 | [What became of each finding posted to the board, and the acceptance rate, from the brain alone](313-what-became-of-each-finding-posted-to-the-board.md) | SMD-2682 |
| 314 | [A re-capture says what it did to a capture-only key's label](314-a-re-capture-says-what-it-did-to-a-capture.md) | SMD-2898 |
| 315 | [A board-finding comment says each relation word once, in its best finding's direction, with how many row pairs back it and how many read it the other way](315-a-board-finding-comment-says-each-relation-word.md) | SMD-2930 |
| 316 | [The MCP server as a client of the REST core, and the REST core's keyed /health](316-the-mcp-server-as-a-client-of-the-rest-core.md) | SMD-2287 |
| 317 | [One env file is one brain: the scripts take the instance's project, not `open-brain`](317-one-env-file-is-one-brain-the-scripts-take.md) | SMD-2873 |
| 318 | [The board-findings poster skips pairs of closed tickets and comments on the open side](318-the-board-findings-poster-skips-pairs-of-closed.md) | SMD-2932 |
| 319 | [A settle by the pass survives 067's reopen](319-a-settle-by-the-pass-survives-067-s-reopen.md) | SMD-2913 |
| 320 | [An `observability` compose profile](320-an-observability-compose-profile.md) | SMD-1849 |
| 321 | [A ticket a thought no longer tells right, priced, given its inputs, then labelled on both searches: the eval, its verdict, migration 095 and the label](321-a-ticket-a-thought-no-longer-tells-right-priced.md) | SMD-2540 |
| 322 | [A capture-only key's thought is taken while its supersedes chain reaches another's](322-a-capture-only-key-s-thought-is-taken-while.md) | SMD-2708 |
| 323 | [A capture survives its provider's outage](323-a-capture-survives-its-provider-s-outage.md) | SMD-2888 |
| 324 | [A long thought's answered windows survive a stop](324-a-long-thought-s-answered-windows-survive-a-stop.md) | SMD-2694 |
| 325 | [A proposal's review names who wrote each side, and flags a capture-only key's or lower-trust side proposed to stand](325-a-proposal-s-review-names-who-wrote-each-side.md) | SMD-2707, SMD-2480 |
| 326 | [db/bench-live.ts](326-db-bench-live-ts.md) | SMD-3024 |
| 327 | [Tier tools without joining another brain's networks](327-tier-tools-without-joining-another-brain.md) | SMD-2875 |
| 328 | [The canary is a brain on a port of its own with keys of its own](328-the-canary-is-a-brain-on-a-port-of-its-own.md) | SMD-2874, SMD-3032 |
| 329 | [A capture made during a sleep goes ahead of the stalled thought](329-a-capture-made-during-a-sleep-goes-ahead.md) | SMD-3008 |
| 330 | [The edge proxy, its own project in front of several brains: routed by host, reaching each brain's published port, in one shape per runtime](330-the-edge-proxy-its-own-project-in-front.md) | SMD-2876 |
| 331 | [One definition for 082's lapse: the trigger clears what `ob1_lapse_walk` returns, and the review listing's read returns it](331-one-definition-for-082-s-lapse-the-trigger.md) | SMD-3035 |
| 332 | [Fork Checks' full-stack job split three ways by what each group of steps stands up](332-fork-checks-full-stack-job-split-three-ways.md) | SMD-3051 |
| 333 | [The servers give a thought saved without a vector its vector, by themselves](333-the-servers-give-a-thought-saved-without.md) | SMD-2889 |
| 334 | [Stable's tier routes deprecated before v2.0.0 removes them](334-stable-s-tier-routes-deprecated-before-v2-0-0.md) | SMD-3057 |
| 335 | [Fork Checks' live suite in four shards, one job each: "Schema against real Postgres" was the run's critical path](335-fork-checks-live-suite-in-four-shards-one-job.md) | SMD-3048 |
| 336 | [An unlink takes the review lock: `update_thought` takes `ob1:supersession-review` whenever its envelope names `supersedes`, a clear included](336-an-unlink-takes-the-review-lock-update-thought.md) | SMD-3045 |
| 337 | [The REST core accepts the authorization server's tokens](337-the-rest-core-accepts-the-authorization-server.md) | SMD-2286 |
| 338 | [The consolidation judge keeps every pair](338-the-consolidation-judge-keeps-every-pair.md) | SMD-3058 |
| 339 | [The thoughts with no vector by an index of their own](339-the-thoughts-with-no-vector-by-an-index-of-their.md) | SMD-3056 |
| 340 | [H2O decides supersession and an LLM writes only the proposal](340-h2o-decides-supersession-and-an-llm-writes.md) | SMD-3114 |
| 341 | [The sleep scheduler's own cuts of a stalled thought are counted apart from its stops, so the held word says the wakes and orders by them](341-the-sleep-scheduler-s-own-cuts-of-a-stalled.md) | SMD-3060 |
| 342 | [Consolidation's decide mode: the typed-decision tier gives each pair's verdict and the judge's model writes only the proposals it calls outdates, adopted from SMD-3114's measurement for review on the canary](342-consolidation-s-decide-mode-the-typed-decision.md) | SMD-3115 |
| 343 | [The consolidation judge's distinct is stored: 084's relation vocabulary gains `distinct`, so a pair the judge calls unrelated is a standing relation on the newer thought](343-the-consolidation-judge-s-distinct-is-stored-084.md) | SMD-3117 |
| 344 | [\[38\]'s mid-read stop is named and checked for where its pass is: in its start, before its probe; it no longer holds each probe 4 s](344-38-s-mid-read-stop-is-named-and-checked.md) | SMD-3106 |
| 345 | [A canary brought level in place, its own rows kept](345-a-canary-brought-level-in-place-its-own-rows.md) | SMD-3154 |
| 346 | [The MCP server trades each OAuth token at the hop for the REST core's](346-the-mcp-server-trades-each-oauth-token.md) | SMD-2286 |
| 347 | [The PostgREST store and the Workers target are retired](347-the-postgrest-store-and-the-workers-target-are.md) | SMD-3152 |
| 348 | [Stable routes no tier: its canary and working routes removed at v2.0.0, a release after their deprecation](348-stable-routes-no-tier-its-canary-and-working.md) | SMD-3101 |
| 349 | [A pass waiting mid-pass for its provider says so on its row, the sleep scheduler's and a follower's own, and preflight names the provider](349-a-pass-waiting-mid-pass-for-its-provider-says.md) | SMD-2905 |
| 350 | [Preflight names an index on thoughts that a read is planned around and that is missing, INVALID or of another shape](350-preflight-names-an-index-on-thoughts-that-a-read.md) | SMD-3146 |
| 351 | [The observability profile's Grafana alerts on what its dashboard shows](351-the-observability-profile-s-grafana-alerts.md) | SMD-3050 |
| 352 | [`EMBEDDING_NOT_ATTACHED` and `CaptureResult.embeddingFailed` are removed](352-embedding-not-attached-and-captureresult.md) | SMD-3153 |
| 353 | [The consolidation quote check reads quote and text without their markdown, decide mode asks its writer only at the pass's floor, and decide mode's version moves to 3](353-the-consolidation-quote-check-reads-quote.md) | SMD-3151 |
| 354 | [`/mcp` is the MCP server built on the REST core, as compose's `mcp` service on the mesh alone](354-mcp-is-the-mcp-server-built-on-the-rest-core.md) | SMD-2287 |
| 355 | [The lapse locks its own tree: the walk records the links it went on through, the lapse trigger locks them FOR SHARE from the taken row up and reads each again before it clears above it, and a pointer's lapse locks its target's chain first](355-the-lapse-locks-its-own-tree-the-walk-records.md) | SMD-3046 |
| 356 | [The origin root's window closed: the proxy's legacy route and tier-off removed](356-the-origin-root-s-window-closed-the-proxy.md) | SMD-2532 |
| 357 | [rebuild.ts becomes an engine, each sleep runs under a budget](357-rebuild-ts-becomes-an-engine-each-sleep-runs.md) | SMD-2679 |
| 358 | [One required check that needs every job, so the ruleset names no job but it](358-one-required-check-that-needs-every-job.md) | SMD-3168 |
| 359 | [Linear's `duplicate` status type known and settled](359-linear-s-duplicate-status-type-known-and-settled.md) | SMD-2935 |
| 360 | [The live suite's four shards are one matrix job, not four copies of it](360-the-live-suite-s-four-shards-are-one-matrix-job.md) | SMD-3169 |
| 361 | [The observability profile's Postgres exporter answers one path, on `telemetry` alone](361-the-observability-profile-s-postgres-exporter.md) | SMD-3023 |
| 362 | [The brain deploys as the compose stack alone: the Kubernetes deployment retired, and the guard rail, the bring-up docs and check 22c say so](362-the-brain-deploys-as-the-compose-stack-alone.md) | SMD-2288 |
| 363 | [The observability step gets a job of its own, off the run's critical path](363-the-observability-step-gets-a-job-of-its-own-off.md) | SMD-3170 |
| 364 | [A search the embedding provider does not answer for is answered by its exact matches, said so and logged as arm literal](364-a-search-the-embedding-provider-does-not-answer.md) | SMD-2891 |
| 365 | [The listing caps the walks it runs](365-the-listing-caps-the-walks-it-runs.md) | SMD-3036 |
| 366 | [n8n's brain calls go to the REST core](366-n8n-s-brain-calls-go-to-the-rest-core.md) | SMD-2295 |
| 367 | [The forwarder and the authorization server POC's containers stop on SIGTERM](367-the-forwarder-and-the-authorization-server-poc.md) | SMD-3193 |
| 368 | [The stop's telemetry flush gets a bound of its own and says what it cut by signal, and an export a collector never finishes answering, or rejects in part, is counted](368-the-stop-s-telemetry-flush-gets-a-bound.md) | SMD-2902 |
| 369 | [A keyed rebuild of 071's gate mirror for a status-set change](369-a-keyed-rebuild-of-071-s-gate-mirror.md) | SMD-3160 |
| 370 | [Board-sync's chain never carries a capture-only key's pointer to another row](370-board-sync-s-chain-never-carries-a-capture.md) | SMD-2670 |
| 371 | [The data layer's upgrade and preflight pair runs from the job's start, on a Postgres of its own](371-the-data-layer-s-upgrade-and-preflight-pair-runs.md) | SMD-3195 |
| 372 | [The followers come back after a reboot, and a refusal holds instead of looping](372-the-followers-come-back-after-a-reboot.md) | SMD-3214 |
| 373 | [The import runner's self-check runs its timed cases on shortened bounds, side by side](373-the-import-runner-s-self-check-runs-its-timed.md) | SMD-3198 |
| 374 | [The operator GUI at /dashboard](374-the-operator-gui-at-dashboard.md) | SMD-2280 |
| 375 | [Two standalone MCP servers retire: `recipes/ob-graph` and `recipes/work-operating-model-activation`, the latter with the skill and recipe that depend on it](375-two-standalone-mcp-servers-retire-recipes-ob.md) | SMD-2920 |
| 376 | [`recipes/repo-learning-coach` retires](376-recipes-repo-learning-coach-retires.md) | SMD-2923 |
| 377 | [Can the pass ask the mediated-pair test? Measured in two rounds, then decide version 4 caps a mediated pair, and sleep can write a pass's verdicts](377-can-the-pass-ask-the-mediated-pair-test-measured.md) | SMD-3203 |
| 378 | [Portable server's seven typechecks run side by side, in one step](378-portable-server-s-seven-typechecks-run-side.md) | SMD-3202 |
| 379 | [A provider not up yet starts the server degraded, re-probed until it answers, where preflight failed it into a restart loop](379-a-provider-not-up-yet-starts-the-server-degraded.md) | SMD-2890 |
| 380 | [list_thoughts pages by a keyset cursor, newest or oldest first](380-list-thoughts-pages-by-a-keyset-cursor-newest.md) | SMD-2995 |
| 381 | [Compose healthchecks probe every second until a service is up](381-compose-healthchecks-probe-every-second-until.md) | SMD-3194 |
| 382 | [`compose.tiers.yaml` and check 27 retired](382-compose-tiers-yaml-and-check-27-retired.md) | SMD-2878 |
| 383 | [Preflight's telemetry row judges each line by its kind, never its words](383-preflight-s-telemetry-row-judges-each-line.md) | SMD-2909 |
| 384 | [The four export importers emit ingestion-contract items, so their rows carry a vector, the export's date and their source record](384-the-four-export-importers-emit-ingestion.md) | SMD-2493 |
| 385 | [Suites stop waiting where nothing waits on them](385-suites-stop-waiting-where-nothing-waits-on-them.md) | SMD-3201 |
| 386 | [One pass's proposals, selected by the key each names](386-one-pass-s-proposals-selected-by-the-key-each.md) | SMD-3248 |
| 387 | [test-rest \[12\]'s stop cases run side by side](387-test-rest-12-s-stop-cases-run-side-by-side.md) | SMD-3263 |
| 388 | [A whole-number OTEL setting is said without its value](388-a-whole-number-otel-setting-is-said-without.md) | SMD-3235 |
| 389 | [Server children bind their own ports](389-server-children-bind-their-own-ports.md) | SMD-3296 |
| 390 | [sse.ts's comment says what Bun's idle timeout closes](390-sse-ts-s-comment-says-what-bun-s-idle-timeout.md) | SMD-2931 |
| 391 | [deploy/README.md's path table is held to the proxy's route tables](391-deploy-readme-md-s-path-table-is-held.md) | SMD-2296 |
| 392 | [Two maintainer scripts: a job's step times over a window of runs, a suite's sections by time](392-two-maintainer-scripts-a-job-s-step-times-over.md) | SMD-3305 |
| 393 | [The proposal listing pages](393-the-proposal-listing-pages.md) | SMD-3249 |
| 394 | [The stop's telemetry word counts from its signal](394-the-stop-s-telemetry-word-counts-from-its-signal.md) | SMD-3297 |
| 395 | [The canary runs its own board-sync, on a read-only key of its own](395-the-canary-runs-its-own-board-sync-on-a-read.md) | SMD-3312 |
| 396 | [The mediated-pair link step asked five other ways, the last two under a version 3 of its test: version 4's cap measured on the canary, nothing better found offline, and version 4 kept](396-the-mediated-pair-link-step-asked-five-other.md) | SMD-3299 |
| 397 | [A thought's own subject, recorded and found: migration 111's `subject` facet, its key and its lineage; the rules' subject written with each thought's entities; and `--subjects`, the sweep that asks the judge model for the rest, from migration 113's pool, which the sleep scheduler runs beside consolidation. The thoughts about one subject then stand as one work thread, migration 120's edges linking each to the one before it](397-a-thought-s-own-subject-recorded-and-found.md) | SMD-3306 |
| 398 | [The session-capture hook delivers to every brain it is given](398-the-session-capture-hook-delivers-to-every-brain.md) | SMD-3313 |
| 399 | [test-live \[33\]'s setup without a join, the service Postgres without a health gate, \[38\], \[10\] and \[16\]'s waits on their events or shorter timers, and \[38b\] on a faster clock](399-test-live-33-s-setup-without-a-join-the-service.md) | SMD-3196 |
| 400 | [The operator GUI signs in through the authorization server](400-the-operator-gui-signs-in-through.md) | SMD-3307 |
| 401 | [The version contract named, and the additive clause carried into the rules](401-the-version-contract-named-and-the-additive.md) | SMD-2687, SMD-2324 |
| 402 | [A running server's reads survive a migration that adds a column to the function they read](402-a-running-server-s-reads-survive-a-migration.md) | SMD-3302 |
| 403 | [Your writes reach the canary too: a copied write names its thoughts as the first brain did (`client_key`), and the session hook copies each write](403-your-writes-reach-the-canary-too-a-copied-write.md) | SMD-3314 |
| 404 | [`OB1_LISTEN_HOST`, and every suite's servers on 127.0.0.1](404-ob1-listen-host-and-every-suite-s-servers-on-127.md) | SMD-3323 |
| 405 | [The version drops its +upstream suffix from 2.0.0, and FORK.md's "Cutting a release" section is restored](405-the-version-drops-its-upstream-suffix-from-2-0-0.md) | SMD-3317 |
| 406 | [A search no longer wakes the sleep scheduler, and the `sleep` grant group is retired](406-a-search-no-longer-wakes-the-sleep-scheduler.md) | SMD-3315 |
| 407 | [The compat shim names the columns it reads](407-the-compat-shim-names-the-columns-it-reads.md) | SMD-3329 |
| 408 | [The session capture hook's suite: slow posts held by a gate the cases release, not 2.5 s sleeps](408-the-session-capture-hook-s-suite-slow-posts-held.md) | SMD-3197 |
| 409 | [The observability job: CI's clocks at 10 s from compose's render, the images pulled in the background, no restore](409-the-observability-job-ci-s-clocks-at-10-s-from.md) | SMD-3199 |
| 410 | [`migrate.ts --baseline` and `--force` are retired, refused by name, and a schema with no ledger is re-applied](410-migrate-ts-baseline-and-force-are-retired.md) | SMD-3325 |
| 411 | [Fragments name another change by its ticket, not its fragment's path](411-fragments-name-another-change-by-its-ticket.md) | SMD-2047 |
| 412 | [The authorization server step: the refusal's 30 s sleep in the background](412-the-authorization-server-step-the-refusal-s-30.md) | SMD-3200 |
| 413 | [`canary.sh up` upgrades a canary in place, and a refresh from stable takes `--refresh`](413-canary-sh-up-upgrades-a-canary-in-place.md) | SMD-3155 |
| 414 | [The shim's refusal of a non-postgres URL names its scheme, never the value](414-the-shim-s-refusal-of-a-non-postgres-url-names.md) | SMD-2263 |
| 415 | [The GUI's session cookie carries the origin's port](415-the-gui-s-session-cookie-carries-the-origin.md) | SMD-3352 |
| 416 | [A plain `migrate.ts` run over a schema with no ledger is refused, naming `--reapply`](416-a-plain-migrate-ts-run-over-a-schema.md) | SMD-3425 |
| 417 | [test-live \[38\]'s re-embed cases split out as \[38r\], and the sleep and long cells rebalanced](417-test-live-38-s-re-embed-cases-split-out-as-38r.md) | SMD-3392 |
| 418 | [The core docs stop teaching and framing Supabase](418-the-core-docs-stop-teaching-and-framing-supabase.md) | SMD-3443 |
| 419 | [Bun's auto-install is off in every directory CI runs a script from, and db-live installs server-portable](419-bun-s-auto-install-is-off-in-every-directory-ci.md) | SMD-2978 |
| 420 | [The Next and Pro dashboards retire, and the record says what the operator GUI took from them and what it dropped](420-the-next-and-pro-dashboards-retire.md) | SMD-3309 |
| 421 | [The old SvelteKit dashboard and the dashboards/ category retire, and the operator GUI is the one dashboard](421-the-old-sveltekit-dashboard-and-the-dashboards.md) | SMD-3310 |
| 422 | [Dolphin sleep: PR 1a's migration lock, PR 1b-1's admit gate in the claim workers, PR 1b-2's abort of their calls in hand, PR 1c-1's scheduler restarted on a migration, PR 1c-2's readers of a paused scheduler, PR 1c-3a's live gate, PR 1c-3b's sleep paused, not stopped, by a live write, PR 1c-4a's abort bound, holds and microsecond reads, PR 1c-4b's work period, which replaces the quiet and the clock, PR 1d's whole read brought forward by a vector come, and PR 2a's model-call seam](422-dolphin-sleep-pr-1a-s-migration-lock-pr-1b-1.md) | SMD-3379 |
| 423 | [The import runner's self-check dials its refused port below the kernels' port-0 ranges](423-the-import-runner-s-self-check-dials-its-refused.md) | SMD-3475 |
| 424 | [A token signed in as the operator is a principal per client](424-a-token-signed-in-as-the-operator-is-a-principal.md) | SMD-3064 |
| 425 | [Portable server runs its two timer-bound suites in the background](425-portable-server-runs-its-two-timer-bound-suites.md) | SMD-3470 |
| 426 | [The sleep scheduler runs re-embed only under a key its row carries, and one alphabet for model names serves the writer and every reader](426-the-sleep-scheduler-runs-re-embed-only-under.md) | SMD-3486 |
| 427 | [The operator GUI edits, deletes and captures a thought and acts on a worker pool, each through its REST-core operation under the visitor's credential](427-the-operator-gui-edits-deletes-and-captures.md) | SMD-3322 |
| 428 | [The canary step stops board-sync with the canary's Postgres in its late stamp case](428-the-canary-step-stops-board-sync-with-the-canary.md) | SMD-3465 |
| 429 | [The lock-wait polls in test-live and test-upgrade clear their connection's view of pg_stat_activity before each poll](429-the-lock-wait-polls-in-test-live-and-test.md) | SMD-2742 |
| 430 | [The stack jobs pull beside the build](430-the-stack-jobs-pull-beside-the-build.md) | SMD-3466 |
| 431 | [test-live \[32\]'s two creates of one slug are held, not timed](431-test-live-32-s-two-creates-of-one-slug-are-held.md) | SMD-2475 |
| 432 | [Preflight credits the sleep scheduler with a key that holds a dead worker's expired leases, which it reclaims when it next works the key](432-preflight-credits-the-sleep-scheduler-with-a-key.md) | SMD-3485 |
| 433 | [One coordinator runs the brain's core passes, each as its own user](433-one-coordinator-runs-the-brain-s-core-passes.md) | SMD-3476 |
| 434 | [with-postgres.sh picks its host port below the default port-0 ranges and retries a start that loses it](434-with-postgres-sh-picks-its-host-port-below.md) | SMD-3592 |
| 435 | [A warning when a job or step on main got slower](435-a-warning-when-a-job-or-step-on-main-got-slower.md) | SMD-3467 |
| 436 | [Who decided a proposal, on its row](436-who-decided-a-proposal-on-its-row.md) | SMD-2608 |
| 437 | [The stack jobs' provider stub serves each connection on its own thread](437-the-stack-jobs-provider-stub-serves-each.md) | SMD-3567 |
| 438 | [test-preflight in two shards](438-test-preflight-in-two-shards.md) | SMD-3468 |
| 439 | [Work claims in the core: who holds a ticket, or one piece of it, under a lease](439-work-claims-in-the-core-who-holds-a-ticket.md) | SMD-3597 |
| 440 | [Three test-live rows poll for the state they assert, where they read it once right after a line or a write that comes before it](440-three-test-live-rows-poll-for-the-state-they.md) | SMD-3612, SMD-3627 |
| 441 | [test-preflight's heartbeat ages held to a range](441-test-preflight-s-heartbeat-ages-held-to-a-range.md) | SMD-3569 |
| 442 | [Proposal review over the contract: `review_supersession_proposal`](442-proposal-review-over-the-contract-review.md) | SMD-3338 |
| 443 | [The second brain and the edge proxy move to the auth job](443-the-second-brain-and-the-edge-proxy-move.md) | SMD-3471 |
| 444 | [test-live's cells evened out to long's floor](444-test-live-s-cells-evened-out-to-long-s-floor.md) | SMD-3469 |
| 445 | [Work-claim tools over REST and MCP, and the hook's scan for their token](445-work-claim-tools-over-rest-and-mcp-and-the-hook.md) | SMD-3598, SMD-3615 |
| 446 | [Full stack's static checks and probes run side by side](446-full-stack-s-static-checks-and-probes-run-side.md) | SMD-3472 |
| 447 | [The suites' counts on the wiki, and out of the docs](447-the-suites-counts-on-the-wiki-and-out.md) | SMD-3614 |
| 448 | [The release rehearsal builds both platforms when what can build differently on arm64 changes, or on a release cut](448-the-release-rehearsal-builds-both-platforms-when.md) | SMD-3473 |
| 449 | [The database jobs start pgvector themselves, so its pull overlaps the checkout](449-the-database-jobs-start-pgvector-themselves.md) | SMD-3474 |
| 450 | [Check 45 reads the five count shapes it missed, and prose by paragraph](450-check-45-reads-the-five-count-shapes-it-missed.md) | SMD-3655 |
| 451 | [Brain Checks skips what a change cannot affect, PRs 1, 2 and 3a of 4: a docs-only pull request skips the code jobs, a workflow edit runs only the jobs it edits, and a mapped path only the jobs that read it](451-brain-checks-skips-what-a-change-cannot-affect.md) | SMD-2435 |
| 452 | [Agents claim their work, and the session hook keeps the claims alive](452-agents-claim-their-work-and-the-session-hook.md) | SMD-3602 |
| 453 | [The weekly digest reads a share of each day and writer](453-the-weekly-digest-reads-a-share-of-each-day.md) | SMD-2653 |
| 454 | [Each plugin logs in as a role of its own](454-each-plugin-logs-in-as-a-role-of-its-own.md) | SMD-2756 |
| 455 | [test-live \[2\] edits a copy of the migrations, never the tracked tree](455-test-live-2-edits-a-copy-of-the-migrations-never.md) | SMD-3639 |
| 456 | [CI shift gives a read GitHub fails a late try before a gap fails the run](456-ci-shift-gives-a-read-github-fails-a-late-try.md) | SMD-3690 |
| 457 | [A "what matters now" eval: a seeded brain, a gold order per prompt, today's search as the baseline, and the bar a priority read must clear](457-a-what-matters-now-eval-a-seeded-brain-a-gold.md) | SMD-3662 |
| 458 | [The family calendar, home maintenance, household knowledge, meal planning, the professional CRM and the job hunt become plugins](458-the-family-calendar-home-maintenance-household.md) | SMD-2311 |
| 459 | [test-preflight's rest shard on a runner of its own](459-test-preflight-s-rest-shard-on-a-runner.md) | SMD-3691 |
| 460 | [ci-parity's test-live shards side by side, every lane from the start](460-ci-parity-s-test-live-shards-side-by-side-every.md) | SMD-3688 |
| 461 | [Claim replies that lead an agent right](461-claim-replies-that-lead-an-agent-right.md) | SMD-3654 |
| 462 | [ci-parity's failure excerpt names the failing lines, and keeps the whole output](462-ci-parity-s-failure-excerpt-names-the-failing.md) | SMD-3607 |
| 463 | [Priority assertions in the core](463-priority-assertions-in-the-core.md) | SMD-3663 |
| 464 | [test-live's sleep cell shortened and the other three evened out under it](464-test-live-s-sleep-cell-shortened-and-the-other.md) | SMD-3714 |
| 465 | [Priority operations over REST and MCP: set_priority, clear_priority and priority_history in the shared contract](465-priority-operations-over-rest-and-mcp-set.md) | SMD-3664 |
| 466 | [test-live's \[10h\] ~25 s shorter locally: the budget cases at a 750 ms budget, their holds by it; the hand-back case's order flake fixed](466-test-live-s-10h-25-s-shorter-locally-the-budget.md) | SMD-3713, SMD-3712 |
| 467 | [A result naming a claimed ticket says who holds it](467-a-result-naming-a-claimed-ticket-says-who-holds.md) | SMD-3599 |
| 468 | [test-live \[10h\] holds the end-of-run hand-back to its wait of `RELEASE_WAIT`](468-test-live-10h-holds-the-end-of-run-hand-back.md) | SMD-3737 |
| 469 | [Open items in the core, PRs 1, 2, 3a and 3b: a to-do gets an id, a status and a history, a proposed close waits for another key, and every client reaches them](469-open-items-in-the-core-prs-1-2-3a-and-3b-a-to-do.md) | SMD-3665 |
| 470 | [test-live's \[38\] ~24 s shorter locally: the one-shot runs at 300 ms, the model gone at the first period's start by the stub's probe count, and the N12 run's capture](470-test-live-s-38-24-s-shorter-locally-the-one-shot.md) | SMD-3733 |
| 471 | [The release rehearsal on a read-only token](471-the-release-rehearsal-on-a-read-only-token.md) | SMD-2111 |
| 472 | [A closed ticket keeps no claim](472-a-closed-ticket-keeps-no-claim.md) | SMD-3600 |
| 473 | [ci-parity's test-schema widths in a lane of their own](473-ci-parity-s-test-schema-widths-in-a-lane.md) | SMD-3715 |
| 474 | [test-live's long and rest cells shorter: \[38r\]'s one-shots and mid-switch poll, \[16\]'s pause, outage and timeout, \[9\]'s heartbeat run, \[10g\]'s and \[41\]'s fixed sleeps](474-test-live-s-long-and-rest-cells-shorter-38r.md) | SMD-3734 |
| 475 | [MAINTAINING.md is the maintainer's front door and FORK.md the fork era's record](475-maintaining-md-is-the-maintainer-s-front-door.md) | SMD-3765 |
| 476 | [The claim, priority and item operations share one helper](476-the-claim-priority-and-item-operations-share-one.md) | SMD-3780 |
| 477 | [test-live's \[38\] ~9 s shorter locally: the nine one-shot runs from SMD-3379 PR 1c-4b at `ONE_SHOT`](477-test-live-s-38-9-s-shorter-locally-the-nine-one.md) | SMD-3783 |
| 478 | [test-preflight's \[9\] moved to the rest shard](478-test-preflight-s-9-moved-to-the-rest-shard.md) | SMD-3710 |
| 479 | [The vendored servers' suites and install move to `integrations/`, and the MCP-only leftovers of the extension servers retire](479-the-vendored-servers-suites-and-install-move.md) | SMD-3747 |
| 480 | [Every source states priority through one door, PRs 1 to 3: the one scale's mapping table, the ingestion contract's priority, Linear's priority and due day stated by board-sync, a Markdown note's frontmatter, and home-maintenance's tasks](480-every-source-states-priority-through-one-door.md) | SMD-3666 |
| 481 | [The MCP tools, the REST core, the operator GUI, the sign-in page, Grafana and the operator messages say Daemonic Brain where they said Open Brain](481-the-mcp-tools-the-rest-core-the-operator-gui.md) | SMD-3769 |
| 482 | [claim_work with the registry away refuses the caller's own claim as renew_claim does](482-claim-work-with-the-registry-away-refuses.md) | SMD-3705 |
| 483 | [The contributed skills, recipes, integrations, schemas, extensions, primitives and plugins, the evals and resources READMEs, and the PR and issue templates say Daemonic Brain, under CONTRIBUTING's new naming rule](483-the-contributed-skills-recipes-integrations.md) | SMD-3770 |
| 484 | [The extract and consolidate followers read a provider's errors through `followClassify`'s split](484-the-extract-and-consolidate-followers-read.md) | SMD-3311 |
| 485 | [The session hook reads CLAIM_UNATTRIBUTED's `lapsedAt`](485-the-session-hook-reads-claim-unattributed.md) | SMD-3807 |
| 486 | [A due date alone is the end of that day, for open items and priorities alike](486-a-due-date-alone-is-the-end-of-that-day-for-open.md) | SMD-3778 |
| 487 | [PR 1: the follower's start, database wait and leases moved into worker-bootstrap.ts](487-pr-1-the-follower-s-start-database-wait.md) | SMD-2636 |
| 488 | [The claims hook takes PostToolUseFailure](488-the-claims-hook-takes-posttoolusefailure.md) | SMD-3874 |
| 489 | [Check 54 holds the name: "Open Brain" as the product and "fork" as what the project is fail outside the archive, and every line kept on purpose is counted with its reason](489-check-54-holds-the-name-open-brain.md) | SMD-3773 |
| 490 | [The claim rule has a step for a claim that can't be renewed or released while the agent registry is away](490-the-claim-rule-has-a-step-for-a-claim-that-can-t.md) | SMD-3876 |
| 491 | [readwise-capture becomes the `readwise` plugin, its webhook served by the brain](491-readwise-capture-becomes-the-readwise-plugin.md) | SMD-2690 |
| 492 | [The release notes' title and the compose overlay's header say Daemonic Brain](492-the-release-notes-title-and-the-compose-overlay.md) | SMD-4099 |
| 493 | [The guides and the front door name the product Daemonic Brain, and the dated decision records keep their wording](493-the-guides-and-the-front-door-name-the-product.md) | SMD-3793 |
| 494 | [A release's notes fit GitHub's limit, and a dispatch publishes an existing tag's release](494-a-release-s-notes-fit-github-s-limit.md) | SMD-4130 |
| 495 | [Background model calls held to a share of each model server's slots, on by default for a local one, queued across processes and ordered by pass, every model call measured, and a slot broker for the brains on one host, asked through each brain's coordinator](495-background-model-calls-held-to-a-share-of-each.md) | SMD-3379 |
| 496 | [Effective priority: one read over any item, every term named](496-effective-priority-one-read-over-any-item-every.md) | SMD-3667 |
| 497 | [backfill-open-items.ts passes over action items that aren't a list](497-backfill-open-items-ts-passes-over-action-items.md) | SMD-4141 |
| 498 | [No call follows a redirect: a provider's 3xx is refused where it lands, so a base the egress gate judged cannot bounce brain text to another host](498-no-call-follows-a-redirect-a-provider-s-3xx.md) | SMD-2908 |
| 499 | [A work thread can be read, and an unlinked one is said: the `thread` operation, fetch's continues and continued by, and the threads' census in preflight and `brain_info`; a thought's subjects can be a set](499-a-work-thread-can-be-read-and-an-unlinked-one.md) | SMD-3306 |
| 500 | [PR 2: one outage wait for three followers, on re-embed's rules](500-pr-2-one-outage-wait-for-three-followers-on-re.md) | SMD-2636 |
| 501 | [The agenda: open, startable, unclaimed tickets and open items, ranked by effective priority, each with why; query_log's agenda kind; the agenda measured against plain search; and a day's board replayed from Linear's history](501-the-agenda-open-startable-unclaimed-tickets.md) | SMD-3669 |
| 502 | [`search_thoughts` takes `priority_weight` and `min_priority`, ranking and filtering a window of its matches by effective priority, and every result carries its priority label, PRs 1 and 2 of 3, and PR 3 measures `priority_weight` on SMD-3662's eval](502-search-thoughts-takes-priority-weight-and-min.md) | SMD-3668 |
| 503 | [agent-memory-api becomes the `agent-memory` plugin, and a plugin's 503 is its one retryable refusal](503-agent-memory-api-becomes-the-agent-memory-plugin.md) | SMD-2690 |
| 504 | [A thought's judged relations can be read: the `relations` operation, and relations on search_thoughts, search_thoughts_keyword, list_thoughts and fetch](504-a-thought-s-judged-relations-can-be-read.md) | SMD-2726, SMD-3306 |
| 505 | [H2O's decision tier reads one request at a time and refuses a record it would read in part, and decide mode reads a tier of its own](505-h2o-s-decision-tier-reads-one-request-at-a-time.md) | SMD-3326 |
| 506 | [The agenda leaves started tickets out unless asked, says each ticket's status, and counts the brain's live claims](506-the-agenda-leaves-started-tickets-out-unless.md) | SMD-4162 |
| 507 | [`effective_priority` reads a note's open items, each named as a `from_items` term, so search ranks a note by the level and due time its open items carry](507-effective-priority-reads-a-note-s-open-items.md) | SMD-4149 |
| 508 | [plan_context, PR 1: what the brain holds for a request, in one read](508-plan-context-pr-1-what-the-brain-holds.md) | SMD-2684 |
| 509 | [`effective_priority` orders by level first: the terms after the level are scaled to add at most 0.8, so an overdue note with no stated level no longer outranks an Urgent ticket](509-effective-priority-orders-by-level-first.md) | SMD-4177 |
| 510 | [The priority and due time a captured text states, read by the metadata model and stated inferred, opt-in per brain (PR 1), and the operator-labelled measurement its ranking waits on (PR 2)](510-the-priority-and-due-time-a-captured-text-states.md) | SMD-3670 |
| 511 | [`effective_priority` reads its default weights from `ob1_priority_defaults()`, and search's blend reads its scale from the brain's `ob1_priority_span()`, so a retune is one function and the server keeps no copy](511-effective-priority-reads-its-default-weights.md) | SMD-4194 |
| 512 | [plan_context's reply held to a budget](512-plan-context-s-reply-held-to-a-budget.md) | SMD-4191 |
| 513 | [The agenda takes the question: a `due` order beside `priority`, chosen by the client, and SMD-3662's what-matters eval measures it as `agenda_question`, the first read to clear its pre-registered bar](513-the-agenda-takes-the-question-a-due-order-beside.md) | SMD-4192 |
| 514 | [A call passes its own priority weights, and the operator sets the weights every read takes as its defaults: the agenda over REST and MCP, and `search_thoughts` beside its ranking, whose blend divides by their span; migrations 131 and 132](514-a-call-passes-its-own-priority-weights.md) | SMD-4193 |
| 515 | [Where "the brain has little on this" begins, measured](515-where-the-brain-has-little-on-this-begins.md) | SMD-4212 |
| 516 | [The auditor's Referer is fixed](516-the-auditor-s-referer-is-fixed.md) | SMD-3875 |
| 517 | [board-sync waits out Linear's rate limit, and says how much of the hour each pass spends](517-board-sync-waits-out-linear-s-rate-limit.md) | SMD-4133 |
| 518 | [The weekly digest takes what matters first](518-the-weekly-digest-takes-what-matters-first.md) | SMD-4112 |
| 519 | [PR 1: an outage's suspects retried one at a time, and blamed only on a probe](519-pr-1-an-outage-s-suspects-retried-one-at-a-time.md) | SMD-2641 |
| 520 | [A ticket and its own rows are one item to the priority writers](520-a-ticket-and-its-own-rows-are-one-item.md) | SMD-4127 |
| 521 | [The brain records deliverables](521-the-brain-records-deliverables.md) | SMD-1715 |
| 522 | [A deleted thought's or entity's priority statements close](522-a-deleted-thought-s-or-entity-s-priority.md) | SMD-3711 |
| 523 | [The priority inference's prompt v2 and its guards against cited labels and floors, checked against SMD-3670's frozen labels: PR 1](523-the-priority-inference-s-prompt-v2.md) | SMD-4226 |
| 524 | [Within one level the agenda puts the item that unblocks more first](524-within-one-level-the-agenda-puts-the-item.md) | SMD-4264 |
| 525 | [The evals' run comments name another brain's network too](525-the-evals-run-comments-name-another-brain.md) | SMD-2971 |
| 526 | [An embedding provider's refusal is a coded refusal, not the provider's raw error](526-an-embedding-provider-s-refusal-is-a-coded.md) | SMD-2892 |
| 527 | [A priority write names every statement it closed and the item it was asked about](527-a-priority-write-names-every-statement-it-closed.md) | SMD-4238 |
| 528 | [A per-holder cap on live work claims, operator-settable](528-a-per-holder-cap-on-live-work-claims-operator.md) | SMD-3606 |
| 529 | [An entity's priority statements follow it](529-an-entity-s-priority-statements-follow.md) | SMD-4241 |
| 530 | [Vendored maintenance scripts leave the SQL shim for `db/`](530-vendored-maintenance-scripts-leave-the-sql-shim.md) | SMD-3318 |
| 531 | [One reader for the engines' numeric options](531-one-reader-for-the-engines-numeric-options.md) | SMD-4308 |
| 532 | [A probe for what makes an MCP client fetch the tool list again](532-a-probe-for-what-makes-an-mcp-client-fetch.md) | SMD-4344 |
| 533 | [Priority findings](533-priority-findings.md) | SMD-3671 |
| 534 | [forget_thought](534-forget-thought.md) | SMD-1723 |
| 535 | [The MCP server stack moves to SDK 2.4.0](535-the-mcp-server-stack-moves-to-sdk-2-4-0.md) | SMD-4342 |
| 536 | [`/mcp` serves the 2026-07-28 revision beside the 2025-era ones](536-mcp-serves-the-2026-07-28-revision-beside.md) | SMD-4345 |
| 537 | [Re-embed on the claim loop, and no further: its reading of an embedding call's error and its release stay its own, the ticket's PR 3](537-re-embed-on-the-claim-loop-and-no-further.md) | SMD-4308 |
| 538 | [Thought-enrichment's backfills leave the SQL shim for `db/backfill-metadata.ts`](538-thought-enrichment-s-backfills-leave-the-sql.md) | SMD-3318 |
| 539 | [The MCP request's line says which revision it named](539-the-mcp-request-s-line-says-which-revision.md) | SMD-4363 |
| 540 | [The session-capture hook reads a place's own ticket, not every ticket-shaped word of it](540-the-session-capture-hook-reads-a-place-s-own.md) | SMD-4291 |
| 541 | [Ten rows for the three engines' own lines in the claim workers' loop and error handling, each failed by the mutant that lived, the ticket's PRs 1 to 3](541-ten-rows-for-the-three-engines-own-lines.md) | SMD-4352 |
| 542 | [The decision tier reads H2O-Lightning-4B two-way on this Mac, through its own adapter, checked at start against H2O's recorded answers; the pin stays at v1.2.3 until it is measured on our question](542-the-decision-tier-reads-h2o-lightning-4b-two-way.md) | SMD-4369 |
| 543 | [Priority findings over REST and MCP](543-priority-findings-over-rest-and-mcp.md) | SMD-3671 |
| 544 | [The two-brain measurement and its harness](544-the-two-brain-measurement-and-its-harness.md) | SMD-3379 |
| 545 | [The decision on listen streams, and the measurements under it](545-the-decision-on-listen-streams.md) | SMD-4347 |
| 546 | [Forget fan-out](546-forget-fan-out.md) | SMD-1723 |
| 547 | [Re-embed's afterGate rule kept: its case said in the loop's docblock, and its row driven by the scheduler's own gate, not one that breaks Admit's contract](547-re-embed-s-aftergate-rule-kept-its-case-said.md) | SMD-4401 |
| 548 | [A re-embed follower's "record moved" rule holds with a gate or with none: it is the engine's check before each claim, and the loop's afterGate option is gone](548-a-re-embed-follower-s-record-moved-rule-holds.md) | SMD-4413 |
| 549 | [The agent-memory write-back says when the egress policy kept a memory's text in](549-the-agent-memory-write-back-says-when-the-egress.md) | SMD-3984 |
| 550 | [Re-embed under the sleep scheduler waits out an outage that made the thought in hand a suspect](550-re-embed-under-the-sleep-scheduler-waits-out.md) | SMD-4254 |
| 551 | [Re-embed's first-row stand-in held for each configuration-shaped failure and for the moment's, thirteen rows where one stood](551-re-embed-s-first-row-stand-in-held-for-each.md) | SMD-4143 |
| 552 | [Lint-sweep's Tier 3 reads sampled thoughts through the brain's chat endpoint](552-lint-sweep-s-tier-3-reads-sampled-thoughts.md) | SMD-3318 |
| 553 | [The unreviewed mark](553-the-unreviewed-mark.md) | SMD-3671 |
| 554 | [The session hook's forget reaches every brain's queue, and a missed forget can be copied again](554-the-session-hook-s-forget-reaches-every-brain.md) | SMD-4411 |
| 555 | [test-live \[9\]'s "one SIGINT stops reembed's CLI" row named its first claim: run with the background slots on, it failed whenever the pool's tie put a long thought first, which one stop gives back](555-test-live-9-s-one-sigint-stops-reembed-s-cli-row.md) | SMD-4400 |
| 556 | [test-live's rest shard cut in two, and a stopped ci-parity row says how far it got](556-test-live-s-rest-shard-cut-in-two-and-a-stopped.md) | SMD-4366 |
| 557 | [A server that can hold the listen streams, and does not yet](557-a-server-that-can-hold-the-listen-streams.md) | SMD-4347 |
| 558 | [test-live \[10\]'s "a first stop during a probe after a timeout ends it" stops sooner and is bound at 3 s: the return is milliseconds, and CI once took 2,054 ms against 2 s](558-test-live-10-s-a-first-stop-during-a-probe-after.md) | SMD-4399 |
| 559 | [Re-embed and the claim passes take turns in the sleep scheduler's periods](559-re-embed-and-the-claim-passes-take-turns.md) | SMD-4384 |
| 560 | [A queued write copy that is no copy goes to `writes/dead/`, and a throw on one copy keeps it, so neither stops its brain's queue for good](560-a-queued-write-copy-that-is-no-copy-goes.md) | SMD-4412 |
| 561 | [canary.sh's env_file() program moved, unchanged, out of a `python3 -c` string into deploy/canary-env.py](561-canary-sh-s-env-file-program-moved-unchanged-out.md) | SMD-4332 |
| 562 | [The agent runner's copied helpers have one definition each, and the two that differed take the stricter rule](562-the-agent-runner-s-copied-helpers-have-one.md) | SMD-4325 |
| 563 | [Each gated job records what it read: a marker after its checkout, the list at its end](563-each-gated-job-records-what-it-read-a-marker.md) | SMD-2435 |
| 564 | [The tags get a re-run path](564-the-tags-get-a-re-run-path.md) | SMD-2298, SMD-3318 |
| 565 | [Model residency at the slot broker](565-model-residency-at-the-slot-broker.md) | SMD-3379 |
| 566 | [A thought's validity, review and freshness are read from the records that exist](566-a-thought-s-validity-review-and-freshness-are.md) | SMD-3887 |
| 567 | [A result before any init event ends an agent-runner session as an init failure, and the probes pass on Claude Code 2.1.329](567-a-result-before-any-init-event-ends-an-agent.md) | SMD-4489 |
| 568 | [A count of the listen streams a running MCP server holds, on keyed /health, as a metric and on the dashboard: PRs 1 and 2](568-a-count-of-the-listen-streams-a-running-mcp.md) | SMD-4458 |
| 569 | [An ask's tickets are read with its secrets blanked, so a ticket-shaped secret heads no summary and begins no episode](569-an-ask-s-tickets-are-read-with-its-secrets.md) | SMD-4292 |
| 570 | [setup.ts makes the agent runner's copy of Claude Code and its install, and the stamp's state is said before a run is tried](570-setup-ts-makes-the-agent-runner-s-copy-of-claude.md) | SMD-4491 |
| 571 | [The session hook says its version, by `--version`, on `--check` and `--dry-run`, and on each summary as `metadata.hook_version`](571-the-session-hook-says-its-version-by-version.md) | SMD-4378 |
| 572 | [Consolidation joins once the thoughts captured before the period began are extracted, not extraction's whole pool](572-consolidation-joins-once-the-thoughts-captured.md) | SMD-4468 |
| 573 | [A session finished only if its result is a plain success: an API error, a limit or any other error result ends the run or the step as what it is](573-a-session-finished-only-if-its-result-is-a-plain.md) | SMD-4490 |
| 574 | [The session hook's script splits along its seams, keeping every export](574-the-session-hook-s-script-splits-along-its-seams.md) | SMD-4338 |
| 575 | [Settled parts get a store](575-settled-parts-get-a-store.md) | SMD-4446 |
| 576 | [The hand-back comment says only what the run left, and says when its branch was not reviewed](576-the-hand-back-comment-says-only-what-the-run.md) | SMD-4516 |
| 577 | [bench-brains.ts's summary sees a restart the tallies hide, board-sync's calls, and the extraction rows that failed or were never pooled, before the two remaining two-brain arms are run](577-bench-brains-ts-s-summary-sees-a-restart.md) | SMD-4382 |
| 578 | [The judge model's passes yield to extraction where they share its slot or load another model beside it](578-the-judge-model-s-passes-yield-to-extraction.md) | SMD-4495 |
| 579 | [The end of a listen stream is recorded: a line, a log record and a histogram of the time held, by how it ended](579-the-end-of-a-listen-stream-is-recorded-a-line.md) | SMD-4459 |
| 580 | [\[38y\] moved from the sleep shard to claims](580-38y-moved-from-the-sleep-shard-to-claims.md) | SMD-4538 |
| 581 | [test-live \[38\]'s "in the fixed order" row takes either join line, where a poll between a thought's entities and its claim's finish decided which was printed](581-test-live-38-s-in-the-fixed-order-row-takes.md) | SMD-4515 |
| 582 | [The session hook scans before it clips: the model's input, and the runs the summary's clips cut](582-the-session-hook-scans-before-it-clips-the-model.md) | SMD-3656, SMD-4502 |
| 583 | [A work claim counts its renewals](583-a-work-claim-counts-its-renewals.md) | SMD-4540 |
| 584 | [Eleven places in test-live's \[38\], \[38b\] and \[38s\] take either line consolidation joins on, where they asked for "extraction drained" alone](584-eleven-places-in-test-live-s-38-38b-and-38s-take.md) | SMD-4545 |
| 585 | [The session hook's password rule finds three shapes it let by](585-the-session-hook-s-password-rule-finds-three.md) | SMD-4542 |
| 586 | [A listen stream whose client or key is gone: measured, decided, and the first of it begun](586-a-listen-stream-whose-client-or-key-is-gone.md) | SMD-4493 |
| 587 | [`--reapply` leaves a rule a later migration loosened to the file that decides it last](587-reapply-leaves-a-rule-a-later-migration-loosened.md) | SMD-3149 |
| 588 | [The session hook reads the outcome's soft wraps](588-the-session-hook-reads-the-outcome-s-soft-wraps.md) | SMD-4543 |
| 589 | [The work-claim rule takes a token glued to its neighbours](589-the-work-claim-rule-takes-a-token-glued.md) | SMD-4544 |
| 590 | [`--switch-key` to a key used before returns the rows that key cannot vouch for](590-switch-key-to-a-key-used-before-returns-the-rows.md) | SMD-2607 |
| 591 | [The every-run rule keeps to the other key's claim row](591-the-every-run-rule-keeps-to-the-other-key.md) | SMD-4579 |
| 592 | [The sha256sum exemption's gap is whitespace on its line, not a line break](592-the-sha256sum-exemption-s-gap-is-whitespace.md) | SMD-4546 |
| 593 | [A hex key alone on its line never grows over a capitalised word with no key-shaped run beyond it](593-a-hex-key-alone-on-its-line-never-grows-over.md) | SMD-4588 |
| 594 | [Gate cases beside the "what matters now" eval: four small boards, the operator's order, and main's order recorded](594-gate-cases-beside-the-what-matters-now-eval-four.md) | SMD-4589 |
| 595 | [D12 recorded, and D13 and D14 beside it: a gated near date is urgency in the blocker's score](595-d12-recorded-and-d13-and-d14-beside-it-a-gated.md) | SMD-4599 |
| 596 | [The agent runner's bare repository and its clones hold `main` alone](596-the-agent-runner-s-bare-repository.md) | SMD-4574 |
| 597 | [The agenda orders by what a ticket gates, ahead of counting it: the gated key, read exactly and named on the row](597-the-agenda-orders-by-what-a-ticket-gates-ahead.md) | SMD-4594 |
| 598 | [The canary's upgrade as one script beside `canary.sh`](598-the-canary-s-upgrade-as-one-script-beside-canary.md) | SMD-4605 |
| 599 | [The session hook gains `install.sh`, which installs its fixed copy from a commit, whole, behind the guards the hand-written upgrades had and the ones six review passes found missing](599-the-session-hook-gains-install-sh-which-installs.md) | SMD-4607 |
| 600 | [The agent runner's install holds `main` alone](600-the-agent-runner-s-install-holds-main-alone.md) | SMD-4513 |
| 601 | [The secret scan finds a hex key of 96 or 128 digits and a Nostr secret key, in the session hook and in the brain's copy of its rules; a BIP-39 mnemonic is left to a ticket of its own](601-the-secret-scan-finds-a-hex-key-of-96-or-128.md) | SMD-4592 |
| 602 | [A work claim says whose move it is](602-a-work-claim-says-whose-move.md) | SMD-4596 |
| 603 | [A podman machine's leaked no-forwarding files, read and cleaned by a script in the repo](603-a-podman-machine-s-leaked-no-forwarding-files.md) | SMD-2929 |
| 604 | [The agent runner bounds what it reads of a worker's branch before any diff](604-the-agent-runner-bounds-what-it-reads.md) | SMD-4635 |
| 605 | [The agent runner publishes a run that passed its gate, on the live run](605-the-agent-runner-publishes-a-run-that-passed.md) | SMD-4087 |
| 606 | [The private copies of the sensitivity patterns in smart-ingest, the Chrome extension and gmail-smart-pull give way to the core's](606-the-private-copies-of-the-sensitivity-patterns.md) | SMD-4721 |
| 607 | [The secret scan's `url with a password` and `credential assignment` rules read a long run of words once, and a key after the run is found, in the session hook and in the brain's copy of its rules](607-the-secret-scan-s-url-with-a-password.md) | SMD-4663 |
| 608 | [ci-parity's database-free rows shared between two workers](608-ci-parity-s-database-free-rows-shared-between.md) | SMD-4440 |
| 609 | [The secret scan blanks a key whose name was taken into the value before it](609-the-secret-scan-blanks-a-key-whose-name.md) | SMD-4713 |
| 610 | [The agent runner's bare-repository markers are written never through a symbolic link](610-the-agent-runner-s-bare-repository-markers-are.md) | SMD-4743 |
| 611 | [The agent runner's last link-following writes and its marker reads refuse a symbolic link](611-the-agent-runner-s-last-link-following-writes.md) | SMD-4773 |
| 612 | [ci-parity's pair lane run as CI runs it](612-ci-parity-s-pair-lane-run-as-ci-runs.md) | SMD-4717 |
| 613 | [Six jobs skip by the lists of what they read](613-six-jobs-skip-by-the-lists-of-what-they-read.md) | SMD-2435 |
| 614 | [Three jobs that run containers watch what is opened, for their read lists](614-three-jobs-that-run-containers-watch-what.md) | SMD-2435 |
| 615 | [The three jobs that watch skip by their lists, each held to a watch that ended ok](615-the-three-jobs-that-watch-skip-by-their-lists.md) | SMD-2435 |
| 616 | [`.dockerignore`'s wildcard exceptions are written out and two Dockerfiles copy those files by name](616-dockerignore-s-wildcard-exceptions-are-written.md) | SMD-2435 |
| 617 | [A ticket that lands as several pull requests may give each a record of its own](617-a-ticket-that-lands-as-several-pull-requests-may.md) | SMD-4630 |
| 618 | [gmail-smart-pull and atomizer share one atomizer, one Claude CLI spawn and one address parser, in `recipes/_shared/`](618-gmail-smart-pull-and-atomizer-share-one-atomizer.md) | SMD-4723, SMD-1317 |
| 619 | [The hex-key rules look for a hex digit before they read back](619-the-hex-key-rules-look-for-a-hex-digit-before.md) | SMD-4767 |
| 620 | [The MCP server applies an operator's order](620-the-mcp-server-applies-an-operator-s-order.md) | SMD-4493 |
| 621 | [`integrations/entity-extraction-worker` retires, with wiki-compiler's phase that triggered it](621-integrations-entity-extraction-worker-retires.md) | SMD-3319 |
| 622 | [`skills/auto-capture-claude-code` retires](622-skills-auto-capture-claude-code-retires.md) | SMD-4734 |
| 623 | [`recipes/adaptive-capture-classification` becomes the `adaptive-capture` plugin, its model the brain's and its capture the core's](623-recipes-adaptive-capture-classification-becomes.md) | SMD-3320 |
| 624 | [`recipes/schema-aware-routing` folds into the professional-crm plugin's `route_capture`, its people the CRM's contacts and its to-dos open items](624-recipes-schema-aware-routing-folds.md) | SMD-3320 |
| 625 | [test-broker's \[13\] and \[15\] on the broker's timers at a test's length](625-test-broker-s-13-and-15-on-the-broker-s-timers.md) | SMD-4715 |
| 626 | [gmail-smart-pull and email-history-import share one Gmail reader in `recipes/_shared/gmail.mjs`](626-gmail-smart-pull-and-email-history-import-share.md) | SMD-4730, SMD-3406 |
| 627 | [A probe beside the forwarding check](627-a-probe-beside-the-forwarding-check.md) | SMD-2929 |
| 628 | [The redaction no longer reads the whole text for each key it blanks](628-the-redaction-no-longer-reads-the-whole-text.md) | SMD-4781 |
| 629 | [The Gmail recipes' signature cut keeps the email above a phone's footer](629-the-gmail-recipes-signature-cut-keeps-the-email.md) | SMD-4812 |
| 630 | [test-slot-relay's \[12\] on the api socket's clocks at a test's length](630-test-slot-relay-s-12-on-the-api-socket-s-clocks.md) | SMD-4715 |
| 631 | [A watching job's list that holds every tracked folder is said in a warning](631-a-watching-job-s-list-that-holds-every-tracked.md) | SMD-4627 |
| 632 | [A token refused is measured with the real client, and the maintainer's answers on an ended grant's streams are on the design page](632-a-token-refused-is-measured-with-the-real-client.md) | SMD-4493 |
| 633 | [A password's name with a digit in it, or a number after it, is a name](633-a-password-s-name-with-a-digit-in-it-or-a-number.md) | SMD-4768 |
| 634 | [`integrations/consolidation-workers/bio` becomes `db/bio-profile.ts`, a stopgap port onto the brain's own scripts, off the SQL shim](634-integrations-consolidation-workers-bio-becomes.md) | SMD-3319 |
| 635 | [An owed publish is retried](635-an-owed-publish-is-retried.md) | SMD-4087 |
| 636 | [A stamp's writer folds the case of the piece it waits behind, and says an operator's refusal by kind](636-a-stamp-s-writer-folds-the-case-of-the-piece.md) | SMD-4716 |
| 637 | [The auth POC's image holds what its containers run, and its build resolves their imports](637-the-auth-poc-s-image-holds-what-its-containers.md) | SMD-4628 |
| 638 | [The agent runner's github-check names no path outside its scratch root, and a config git cannot parse is refused as final](638-the-agent-runner-s-github-check-names-no-path.md) | SMD-4750 |
| 639 | [The Gmail recipes take a line for a sign-off only when it is one, and cut a wrapped "On … wrote:" with its quote](639-the-gmail-recipes-take-a-line-for-a-sign-off.md) | SMD-4838 |
| 640 | [Step 0 runs: `live-run.ts --execute` reconciles the runner's open runs before its own, and the live run leaves an owed publish to it](640-step-0-runs-live-run-ts-execute-reconciles.md) | SMD-4087 |
| 641 | [test-thoughts' \[16\] on the re-probe loop's clocks at a test's length](641-test-thoughts-16-on-the-re-probe-loop-s-clocks.md) | SMD-4715 |
| 642 | [A URL's password with no user before it](642-a-url-s-password-with-no-user-before.md) | SMD-4718 |
| 643 | [An `/mcp` access token names its grant by a digest](643-an-mcp-access-token-names-its-grant-by-a-digest.md) | SMD-4493 |
| 644 | [`integrations/consolidation-workers/metadata-norm` becomes `db/metadata-norm.ts`, a stopgap port onto the brain's own scripts, and the consolidation workers' directory goes](644-integrations-consolidation-workers-metadata-norm.md) | SMD-3319 |
| 645 | [The benches share one nearest-rank percentile, in whole percents, and one copy of each statistics helper](645-the-benches-share-one-nearest-rank-percentile.md) | SMD-4748 |
| 646 | [The db scripts name a failure through one `errorReason`](646-the-db-scripts-name-a-failure-through-one.md) | SMD-4749 |
| 647 | [A container's Bun installs nothing at run time](647-a-container-s-bun-installs-nothing-at-run-time.md) | SMD-4872 |
| 648 | [The schedule's gates: the tick lock, the kill switch, the hours, the day's runs and spend, and the outage count](648-the-schedule-s-gates-the-tick-lock-the-kill.md) | SMD-4087 |
| 649 | [root.ts reads its environment as the Bun-only server it is](649-root-ts-reads-its-environment-as-the-bun.md) | SMD-4739 |
| 650 | [The execute path shared: `live-run.ts --execute` as pieces the tick calls, and whose claim was in the way](650-the-execute-path-shared-live-run-ts-execute.md) | SMD-4087 |
| 651 | [test-mcp's \[8h\] on quarter-second metric exports and a grace of 2 s](651-test-mcp-s-8h-on-quarter-second-metric-exports.md) | SMD-4715 |
| 652 | [`changes/README.md` gives a record's review table the shape the records have](652-changes-readme-md-gives-a-record-s-review-table.md) | SMD-4874 |
| 653 | [The authorization server lists each ended grant by the digest its tokens name it by](653-the-authorization-server-lists-each-ended-grant.md) | SMD-4493 |
| 654 | [The auth POC image's resolve step reads a module whose name begins with a dash as a file](654-the-auth-poc-image-s-resolve-step-reads-a-module.md) | SMD-4873 |
| 655 | [A capture's caller metadata takes any JSON within bounds, `kind` names what kind of thought a caller wrote, and the keys the brain reads stay one value, so a REST client records a structured report in one write](655-a-capture-s-caller-metadata-takes-any-json.md) | SMD-4769 |
| 656 | [The schedule's tick: lock, step 0, the gates, the selection and one run, on to the next candidate past another key's claim](656-the-schedule-s-tick-lock-step-0-the-gates.md) | SMD-4087 |
| 657 | [A URL's password with a `/` in it, or ending in punctuation](657-a-url-s-password-with-a-in-it-or-ending.md) | SMD-4864 |
| 658 | [The Python tiers check a request by one `contract.py`, held answer for answer to `jevRequestProblem`](658-the-python-tiers-check-a-request-by-one-contract.md) | SMD-4746 |
| 659 | [canary.sh drops its one-time conversions of canaries from before the coordinator and the data network](659-canary-sh-drops-its-one-time-conversions.md) | SMD-4724 |
| 660 | [The consistency checker names a compose file or a workflow that does not parse, and prints its other findings in the same run](660-the-consistency-checker-names-a-compose-file.md) | SMD-4888 |
| 661 | [test-server's \[13d\] on a 2 s health deadline for its busy child, waiting for its tool calls' ends](661-test-server-s-13d-on-a-2-s-health-deadline.md) | SMD-4715 |
| 662 | [The schedule's launchd job, installed and removed through setup.ts, and the rotation notes under it](662-the-schedule-s-launchd-job-installed-and-removed.md) | SMD-4087 |
| 663 | [The authorization server's admin listener says which grants are listed as ended](663-the-authorization-server-s-admin-listener-says.md) | SMD-4493 |
| 664 | [canary.sh stops printing compose's words about an env file](664-canary-sh-stops-printing-compose-s-words-about.md) | SMD-3033 |
| 665 | [Preflight's credential rule judges an endpoint local by its name or its declaration](665-preflight-s-credential-rule-judges-an-endpoint.md) | SMD-2893 |
| 666 | [test-thoughts' \[16\] holds eight more of the re-probe loop's behaviours, an outage's line and the probe's fallback, each failed by its mutant](666-test-thoughts-16-holds-eight-more-of-the-re.md) | SMD-4867 |
| 667 | [editorial-policy's auditor becomes a client of the brain's REST core: it lists the window and its own key's earlier reports, captures its report of `kind: "audit_report"`, and the SQL shim loses its last importer](667-editorial-policy-s-auditor-becomes-a-client.md) | SMD-3320 |
| 668 | [CI builds jev's image and runs it as far as its model](668-ci-builds-jev-s-image-and-runs-it-as-far.md) | SMD-4886 |
| 669 | [A key after a megabyte of near-miss assignments](669-a-key-after-a-megabyte-of-near-miss-assignments.md) | SMD-4714 |
| 670 | [The SQL shim retires: compat/supabase-sql, its codemod, its CI job and its checker rules are deleted, now that no file imports it](670-the-sql-shim-retires-compat-supabase-sql.md) | SMD-3216 |
| 671 | [The deploy scripts' runtime pick and project read live in one deploy/lib.sh](671-the-deploy-scripts-runtime-pick-and-project-read.md) | SMD-4335 |
| 672 | [A token caller's listen stream keeps the grant its token names](672-a-token-caller-s-listen-stream-keeps-the-grant.md) | SMD-4493 |
| 673 | [test-upgrade \[7\] drops a count guard and a 344-line comment that every migration PR edited and that caught nothing its own assertion does not](673-test-upgrade-7-drops-a-count-guard-and-a-344.md) | SMD-4728 |
| 674 | [The agent runner's per-file cap holds to files the base doesn't already hold over 1 MB](674-the-agent-runner-s-per-file-cap-holds-to-files.md) | SMD-4967 |
| 675 | [The docs and comments sweep after the SQL shim's deletion: no README tells new code to use it, the two capture samples become REST-core clients, and every remaining mention is history](675-the-docs-and-comments-sweep-after-the-sql-shim.md) | SMD-3216 |
| 676 | [canary.sh and canary-upgrade.sh find a project's containers through deploy/lib.sh, each lookup saying whether it takes stopped and one-off containers](676-canary-sh-and-canary-upgrade-sh-find-a-project.md) | SMD-4738 |
| 677 | [Check 60 reads the files git would track, and what it leaves is decided item by item](677-check-60-reads-the-files-git-would-track.md) | SMD-4887 |
| 678 | [The agent runner installs the base's packages before its worker starts, so the worker can run its checks](678-the-agent-runner-installs-the-base-s-packages.md) | SMD-4973 |
| 679 | [The SUPABASE_URL alias goes with the SQL shim: the server's connection string is DATABASE_URL alone](679-the-supabase-url-alias-goes-with-the-sql-shim.md) | SMD-4739 |
| 680 | [ci-parity's time and its rows that catch nothing another does, measured](680-ci-parity-s-time-and-its-rows-that-catch-nothing.md) | SMD-4984 |
| 681 | [Check 61 fails a migration after 161 that names the retired --baseline, and db/README.md keeps the prerequisite guard with a hint naming --reapply alone](681-check-61-fails-a-migration-after-161-that-names.md) | SMD-4737 |
| 682 | [The agent runner's log check tells an Edit Claude Code refused before its hooks from a call that ran past the guard](682-the-agent-runner-s-log-check-tells-an-edit.md) | SMD-5017 |
| 683 | [The Shared MCP Server primitive retires: sharing a brain is a key of the brain's own, and SETUP.md says what each scope gives](683-the-shared-mcp-server-primitive-retires-sharing.md) | SMD-5032 |
| 684 | [test-live's poison case runs with the poison first only](684-test-live-s-poison-case-runs-with-the-poison.md) | SMD-5024 |
| 685 | [MAINTAINING.md says when ci-parity is worth running](685-maintaining-md-says-when-ci-parity-is-worth.md) | SMD-5058 |
| 686 | [Nine db/ suites count through createAssert](686-nine-db-suites-count-through-createassert.md) | SMD-4719 |
| 687 | [test-live's poison rows wait for the follower's wait line before they stop it](687-test-live-s-poison-rows-wait-for-the-follower.md) | SMD-4551 |
| 688 | [The claim rule's core is 872 words in CLAUDE.md and AGENTS.md, and the rest is a reference a session reads when the core sends it there, in PR 1 of two](688-the-claim-rule-s-core-is-872-words-in-claude-md.md) | SMD-5061 |
| 689 | [A record's review table is held to the page's header and its five words](689-a-record-s-review-table-is-held-to-the-page.md) | SMD-5025 |
| 690 | [test-broker counts through createAssert](690-test-broker-counts-through-createassert.md) | SMD-4719 |
| 691 | [Whose logged searches a key reads: the operator's key every key's, any other only its own](691-whose-logged-searches-a-key-reads-the-operator.md) | SMD-5056 |
| 692 | [ci-parity runs one at a time on a machine](692-ci-parity-runs-one-at-a-time-on-a-machine.md) | SMD-4712 |
| 693 | [Claim replies name their section of the claim rule's reference, where a session finds the handling](693-claim-replies-name-their-section-of-the-claim.md) | SMD-5061 |
| 694 | [One reader of a request's key forms, in auth.ts](694-one-reader-of-a-request-s-key-forms-in-auth-ts.md) | SMD-4736 |
| 695 | [test-schema drops its last-definer pins, and its restore checks read the restored body rather than the files re-applied, keeping every term that reads the database](695-test-schema-drops-its-last-definer-pins.md) | SMD-5022 |
| 696 | [The agent runner's guard refuses a write to a path outside plain ASCII](696-the-agent-runner-s-guard-refuses-a-write.md) | SMD-5020 |
| 697 | [The agent runner's guard looks nothing up outside a session's reach, and `setup.ts verify` checks the host maps no `/net`](697-the-agent-runner-s-guard-looks-nothing-up.md) | SMD-5021 |
| 698 | [The agent runner's probes measure whether a sandboxed worker can hard-link a file from outside its clone](698-the-agent-runner-s-probes-measure-whether.md) | SMD-5033 |
| 699 | [The agent runner's guard refuses a file tool's path through a link inside the clone, the worker loses Grep and Glob, and the probes race the file tools against names swapped between a link and a real directory, a real file or nothing](699-the-agent-runner-s-guard-refuses-a-file-tool.md) | SMD-5019, SMD-5114 |
| 700 | [`recipes/provenance-chains` and `schemas/provenance-chains` retire: migration 025 owns derivation](700-recipes-provenance-chains-and-schemas-provenance.md) | SMD-2142 |
| 701 | [The pass asks the authorization server which grants have ended](701-the-pass-asks-the-authorization-server.md) | SMD-4493 |
| 702 | [The store reads the claimed tickets near a page's tickets, from the claims inward, in PR 1 of two](702-the-store-reads-the-claimed-tickets-near-a-page.md) | SMD-4517 |
| 703 | [Check 7's owned sets read the migrations in one left-to-right pass](703-check-7-s-owned-sets-read-the-migrations-in-one.md) | SMD-3330 |
| 704 | [The guard holds `thought`, `item` and `proposal` to a uuid](704-the-guard-holds-thought-item-and-proposal.md) | SMD-3785 |
| 705 | [ci-parity takes each lane's verdict from the status the lane recorded, not from bash's wait](705-ci-parity-takes-each-lane-s-verdict-from.md) | SMD-5095 |
| 706 | [One harness for a job's background suites, `.github/ci/legs.sh`](706-one-harness-for-a-job-s-background-suites-github.md) | SMD-4722 |
| 707 | [Preflight's 046 and 055 remedies name the refusal trigger's last definer, and the audit events check says when the gate refuses every forget](707-preflight-s-046-and-055-remedies-name.md) | SMD-5098 |
| 708 | [with-postgres.sh tries a failed container removal again, three tries at most, so a stop landing in it leaves no container](708-with-postgres-sh-tries-a-failed-container.md) | SMD-4774 |
| 709 | [The agent runner's spending limits are settings in its config](709-the-agent-runner-s-spending-limits-are-settings.md) | SMD-4963 |
| 710 | [The listen streams keep their own record](710-the-listen-streams-keep-their-own-record.md) | SMD-4729 |
| 711 | [The agenda's rows and plan_context's board lines name the claimed tickets near them, in PR 2 of two](711-the-agenda-s-rows-and-plan-context-s-board-lines.md) | SMD-4517 |
| 712 | [The agent runner runs the stub-server suites itself, after the gate, in containers with no network](712-the-agent-runner-runs-the-stub-server-suites.md) | SMD-4998 |
| 713 | [test-live's shards rebalanced off ci-parity's 600 s limit, and a row near its limit named in the run's last lines](713-test-live-s-shards-rebalanced-off-ci-parity.md) | SMD-4882, SMD-4788 |
| 714 | [ci-parity's second pass: two removals filed, about 27 to 30 s, none in the cell that sets Brain Checks' length; \[16\]'s longest rows hold consolidation's own wiring, not copies of \[10\]'s](714-ci-parity-s-second-pass-two-removals-filed-about.md) | SMD-5073, SMD-5163, SMD-5170 |
| 715 | [A thought's entity mentions take a role, and a caller who states them goes on the thought's log: PR 1](715-a-thought-s-entity-mentions-take-a-role.md) | SMD-3339 |
| 716 | [The proposals' listing names the server group on a permission denial, not the migrations](716-the-proposals-listing-names-the-server-group.md) | SMD-4632 |
| 717 | [The agent runner's review answers its first read in a form the runner can tell from prose](717-the-agent-runner-s-review-answers-its-first-read.md) | SMD-5130 |
| 718 | [The import runner image's copy list is held in a checkout](718-the-import-runner-image-s-copy-list-is-held.md) | SMD-5062 |
| 719 | [One ticket's claimed neighbours as a tool and a REST route, in PR 1 of two](719-one-ticket-s-claimed-neighbours-as-a-tool.md) | SMD-5137 |
| 720 | [The runner's move to In Progress keeps the ticket unassigned](720-the-runner-s-move-to-in-progress-keeps.md) | SMD-5173 |
| 721 | [One start for the claim passes' run(), `passRun` in `db/claim-loop.ts`](721-one-start-for-the-claim-passes-run-passrun-in-db.md) | SMD-4727 |
| 722 | [The settled parts are listed](722-the-settled-parts-are-listed.md) | SMD-4446 |
| 723 | [The settled parts are listed over REST and MCP](723-the-settled-parts-are-listed-over-rest-and-mcp.md) | SMD-4446 |
| 724 | [The real client meets a listed grant's refusal, and the ends the pass itself makes](724-the-real-client-meets-a-listed-grant-s-refusal.md) | SMD-4493 |
| 725 | [test-live \[38p\]'s pause-before-a-limit row checks the scheduler's own figures, not wall-clock reads, and says how long the back-off's mark took to read](725-test-live-38p-s-pause-before-a-limit-row-checks.md) | SMD-4508, SMD-4473 |
| 726 | [update_thought's if_unchanged_since and a NUL in a write's text are refused before Postgres, not raised as its fault](726-update-thought-s-if-unchanged-since-and-a-nul.md) | SMD-2534 |
| 727 | [test-live \[16\]'s twins of \[10\]'s 429, deadlock and 403 rows go: about 9 to 18 s off the rest shard's job in CI, Brain Checks' longest by a lead of 7 to 33 s](727-test-live-16-s-twins-of-10-s-429-deadlock.md) | SMD-5170 |
| 728 | [The settled parts' queue is in the brain's record](728-the-settled-parts-queue-is-in-the-brain-s-record.md) | SMD-4446 |
| 729 | [An accepted settled part shows on its thought when it is fetched](729-an-accepted-settled-part-shows-on-its-thought.md) | SMD-4446 |
| 730 | [The search and list pages mark a result that holds an accepted settled part](730-the-search-and-list-pages-mark-a-result.md) | SMD-4446 |
| 731 | [The report of the client's stuck session is filed, and the design page says where each open thing went and what waits on the maintainer](731-the-report-of-the-client-s-stuck-session.md) | SMD-5203 |
| 732 | [A census of real compactions](732-a-census-of-real-compactions.md) | SMD-5185 |
| 733 | [The agent runner's gate names each file the base's checks import](733-the-agent-runner-s-gate-names-each-file-the-base.md) | SMD-5063 |
| 734 | [test-broker \[5\]'s silent-process case goes, and \[10\] holds the two parts of it no other case held: about 8 s off the suite](734-test-broker-5-s-silent-process-case-goes-and-10.md) | SMD-5163 |
| 735 | [A write key states a thought's entity mentions through the REST core and MCP: PR 2](735-a-write-key-states-a-thought-s-entity-mentions.md) | SMD-3339 |
| 736 | [The validity read carries the partly settled mark](736-the-validity-read-carries-the-partly-settled.md) | SMD-4446 |
| 737 | [Two helpers carry a function's grants across a change of its signature](737-two-helpers-carry-a-function-s-grants-across.md) | SMD-4742 |
| 738 | [claimed_neighbours says whether the brain holds the ticket, in PR 2 of three](738-claimed-neighbours-says-whether-the-brain-holds.md) | SMD-5137 |
| 739 | [The GUI lists the settled parts](739-the-gui-lists-the-settled-parts.md) | SMD-4446 |
| 740 | [The maintainer answered the three things that waited on their word, and the design page says so](740-the-maintainer-answered-the-three-things.md) | SMD-5203 |
| 741 | [The runner's PR body and commits hold none of this host's paths](741-the-runner-s-pr-body-and-commits-hold-none.md) | SMD-5179, SMD-5199 |
| 742 | [The agent runner's neighbour check, in PR 3a of four](742-the-agent-runner-s-neighbour-check-in-pr-3a.md) | SMD-5137 |
| 743 | [test-live \[26\]'s in-process lint-sweep row is thirteen rows, one for each case, so a failure names the check that failed](743-test-live-26-s-in-process-lint-sweep-row.md) | SMD-4509 |
| 744 | [One reading of a database error, and one plain-object check, across the server](744-one-reading-of-a-database-error-and-one-plain.md) | SMD-4733 |
| 745 | [A claim says where its holder works, so a reader can tell whose it is without parsing its label: PR 1 of 2, the brain](745-a-claim-says-where-its-holder-works-so-a-reader.md) | SMD-5193 |
| 746 | [The runner's PR body shows the user name as `<user>`](746-the-runner-s-pr-body-shows-the-user-name-as-user.md) | SMD-5247 |
| 747 | [The agent runner's read after its claim, and the work next door in the brief, in PR 3b of four](747-the-agent-runner-s-read-after-its-claim.md) | SMD-5137 |
| 748 | [The release assembler writes a fragment's changelog line as it is, dollar patterns included](748-the-release-assembler-writes-a-fragment.md) | SMD-5294 |
| 749 | [The hour's hold was run again on main, after the streams' registry moved, and the design page has it](749-the-hour-s-hold-was-run-again-on-main-after.md) | SMD-5202 |
| 750 | [The agent runner's report of how its runs fared](750-the-agent-runner-s-report-of-how-its-runs-fared.md) | SMD-4091 |
| 751 | [db/config.mjs's SQL comment strip and statement rules move to db/sql-rules.mjs](751-db-config-mjs-s-sql-comment-strip-and-statement.md) | SMD-4745 |
| 752 | [test-preflight \[5b\]'s slot relay rows read times a second past a half minute](752-test-preflight-5b-s-slot-relay-rows-read-times.md) | SMD-4775 |
| 753 | [claim_work's renewal refused WORK_CLAIMED says a renewal's words](753-claim-work-s-renewal-refused-work-claimed-says.md) | SMD-5097 |
| 754 | [A read key reads the entity graph through the REST core and MCP: PR 1](754-a-read-key-reads-the-entity-graph-through.md) | SMD-2993 |
| 755 | [The agent runner tells GitHub's refusal of a workflow change `main` made since the run's base apart from its other push refusals](755-the-agent-runner-tells-github-s-refusal.md) | SMD-5306 |
| 756 | [db/config.mjs's pass keys and the SQL their readers share move to db/pass-keys.mjs](756-db-config-mjs-s-pass-keys-and-the-sql-their.md) | SMD-4745 |
| 757 | [test-live \[26\]'s model stub answers each call by the mode set when it arrived](757-test-live-26-s-model-stub-answers-each-call.md) | SMD-5269 |
| 758 | [ci-parity's removal test, revised: every conjunct held, every setting broken on every path; of SMD-5170's six removed rows, one check is restored](758-ci-parity-s-removal-test-revised-every-conjunct.md) | SMD-5228 |
| 759 | [The entity read moves to GET /v1/entities/{id}, by id alone: PR 1b](759-the-entity-read-moves-to-get-v1-entities-id.md) | SMD-2993 |
| 760 | [A run for an hour's hold through a quick tunnel](760-a-run-for-an-hour-s-hold-through-a-quick-tunnel.md) | SMD-5202 |
| 761 | [The agent runner puts a run's commits on `main` as GitHub has it, and gates them again, when `main` changed a workflow file after the run's base](761-the-agent-runner-puts-a-run-s-commits-on-main.md) | SMD-5306 |
| 762 | [db/config.mjs's planner settings, search path and core-function signatures move to db/plan-config.mjs](762-db-config-mjs-s-planner-settings-search-path.md) | SMD-4745 |
| 763 | [The agent runner's design takes a review of its own draft PR](763-the-agent-runner-s-design-takes-a-review.md) | SMD-5324 |
| 764 | [The reconcile self-check's repeats folded](764-the-reconcile-self-check-s-repeats-folded.md) | SMD-4819 |
| 765 | [The release assembler checks what a cut would write against its fragments, and refuses a cut that would say something else](765-the-release-assembler-checks-what-a-cut-would.md) | SMD-5296 |
| 766 | [The parent's side of child_of](766-the-parent-s-side-of-child.md) | SMD-5218 |
| 767 | [The bar an agent's PR is held to, written into the runner's brief](767-the-bar-an-agent-s-pr-is-held-to-written.md) | SMD-4091 |
| 768 | [The migrator's plugin phase and --grant's helpers move to modules of their own](768-the-migrator-s-plugin-phase-and-grant-s-helpers.md) | SMD-4747, SMD-4313 |
| 769 | [The real client against a scratch stack that holds listen streams](769-the-real-client-against-a-scratch-stack.md) | SMD-4347 |
| 770 | [The server suites' hand-written MCP clients folded into test-support.ts's](770-the-server-suites-hand-written-mcp-clients.md) | SMD-4323 |
| 771 | [The agent runner's rework rule](771-the-agent-runner-s-rework-rule.md) | SMD-5325 |
| 772 | [The release dry run adds the version stamp after the highest migration, and changes in place only this cut's own stamp that main does not have](772-the-release-dry-run-adds-the-version-stamp-after.md) | SMD-5342 |
| 773 | [The clients pass a claim's place, so a reader can tell whose it is without parsing its label: PR 2 of 2](773-the-clients-pass-a-claim-s-place-so-a-reader-can.md) | SMD-5193 |
| 774 | [Board-sync writes a parent's children](774-board-sync-writes-a-parent-s-children.md) | SMD-5218 |
| 775 | [extract-entities.ts's status half moves to a module of its own](775-extract-entities-ts-s-status-half-moves.md) | SMD-4313 |
| 776 | [The agent runner shows this Mac's host names as `<host>` in its PR body, and its gate refuses a commit that adds one](776-the-agent-runner-shows-this-mac-s-host-names.md) | SMD-5270 |
| 777 | [The agent runner writes each run's report beside its record](777-the-agent-runner-writes-each-run-s-report-beside.md) | SMD-4091 |
| 778 | [The database suites' bootstrap folded into test-support.ts](778-the-database-suites-bootstrap-folded-into-test.md) | SMD-4327 |
| 779 | [The release cut's output check reads the rest of CHANGELOG.md against the file before the cut](779-the-release-cut-s-output-check-reads-the-rest.md) | SMD-5341 |
| 780 | [The entity listing and its counts, with migration 170's two indexes: PR 2](780-the-entity-listing-and-its-counts-with-migration.md) | SMD-2993 |
| 781 | [claimed_neighbours and the review list carry a claim's place, so a reader of either can tell whose a claim is: PR 3 of 3](781-claimed-neighbours-and-the-review-list-carry.md) | SMD-5193 |
| 782 | [A settled part's quote is read back off one fold of its thought's text that keeps where each character came from](782-a-settled-part-s-quote-is-read-back-off-one-fold.md) | SMD-4529 |
| 783 | [reembed.ts's status half and operator verbs move to a module of their own](783-reembed-ts-s-status-half-and-operator-verbs-move.md) | SMD-4313 |
| 784 | [The agent runner asks its worker for the change's record, and its gate fails a branch without one](784-the-agent-runner-asks-its-worker-for-the-change.md) | SMD-5295 |
| 785 | [The agent runner's rework reads](785-the-agent-runner-s-rework-reads.md) | SMD-5325 |
| 786 | [The listen pass's second question has a gauge, a count of the streams it could end, and a field on keyed `/health`](786-the-listen-pass-s-second-question-has-a-gauge.md) | SMD-5037 |
| 787 | [Only an approver makes an agent memory instruction-grade, or keeps one so through an edit: a write key the registry classifies operator, never a request's own word](787-only-an-approver-makes-an-agent-memory.md) | SMD-3982, SMD-3988 |
| 788 | [Unused code fails the build](788-unused-code-fails-the-build.md) | SMD-5379 |
| 789 | [The agent runner's run record says which Claude Code ran each session, and which install and pinned version the run ran on](789-the-agent-runner-s-run-record-says-which-claude.md) | SMD-5250 |
| 790 | [test-schema's query helpers declared once, its last-definer and restore-list pins gone again, and check 65 to keep them out](790-test-schema-s-query-helpers-declared-once.md) | SMD-4309, SMD-5232 |
| 791 | [CI refuses a change to a migration main already has](791-ci-refuses-a-change-to-a-migration-main-already.md) | SMD-5347 |
| 792 | [consolidate.ts's review and status half moves to a module of its own](792-consolidate-ts-s-review-and-status-half-moves.md) | SMD-4313 |
| 793 | [A settled part's decision names its reviewer, proves the decision it read and records what an accept read](793-a-settled-part-s-decision-names-its-reviewer.md) | SMD-4446 |
| 794 | [A settled part is decided over the contract](794-a-settled-part-is-decided-over-the-contract.md) | SMD-4446 |
| 795 | [The CLI decides a settled part](795-the-cli-decides-a-settled-part.md) | SMD-4446 |
| 796 | [The pass's count of parts left at a moved text is the parts that wait](796-the-pass-s-count-of-parts-left-at-a-moved-text.md) | SMD-4446 |
| 797 | [A part's accept checks who wrote the thought that shows it](797-a-part-s-accept-checks-who-wrote-the-thought.md) | SMD-4446 |
| 798 | [After a compaction, the session hook restores whose each named ticket is and where each named PR stands](798-after-a-compaction-the-session-hook-restores.md) | SMD-5217 |
| 799 | [The agent runner refuses to start unless Bun's auto-install is off](799-the-agent-runner-refuses-to-start-unless-bun.md) | SMD-5376 |
| 800 | [The object types written out three or more times outside tests are named](800-the-object-types-written-out-three-or-more-times.md) | SMD-5391 |
| 801 | [The listen pass's second question has two panels and an alert rule that asks for both of its series, measured on a scratch stack](801-the-listen-pass-s-second-question-has-two-panels.md) | SMD-5037 |
| 802 | [The claim engines' number options and the CLI's door, once](802-the-claim-engines-number-options-and-the-cli.md) | SMD-5387 |
| 803 | [The bounded path between two entities, measured first: PR 3](803-the-bounded-path-between-two-entities-measured.md) | SMD-2993 |
| 804 | [Override findings: an agent's priority outvoted by the source's is put to an operator, from set_priority at once and from sleep's scan](804-override-findings-an-agent-s-priority-outvoted.md) | SMD-5390 |
| 805 | [The agent runner's rework round base](805-the-agent-runner-s-rework-round-base.md) | SMD-5327 |
| 806 | [test-schema's first part](806-test-schema-s-first-part.md) | SMD-4732 |
| 807 | [A plugin's name as a source and its key prefix are that plugin's own: the core refuses them to any other caller, by capture and by patch](807-a-plugin-s-name-as-a-source-and-its-key-prefix.md) | SMD-5384 |
| 808 | [The GUI decides a settled part](808-the-gui-decides-a-settled-part.md) | SMD-4446 |
| 809 | [The census reads the restore's output, for the ticket's first Verify item: PR 2](809-the-census-reads-the-restore-s-output.md) | SMD-5217 |
| 810 | [test-schema's second part](810-test-schema-s-second-part.md) | SMD-4732 |
| 811 | [The six store and filter harnesses build their corpora from two shared modules, evals/eval-corpus.ts and evals/synth-corpus.ts, and LanceDB's two stores share one base class, so jscpd finds 5 copies (40 lines) among them where it found 33 (495 lines)](811-the-six-store-and-filter-harnesses-build-their.md) | SMD-5388 |
| 812 | [The override mark](812-the-override-mark.md) | SMD-5390 |
| 813 | [The claim engines' run start, once](813-the-claim-engines-run-start-once.md) | SMD-5387 |
| 814 | [test-schema's third part](814-test-schema-s-third-part.md) | SMD-4732 |
| 815 | [The agent runner's worker is told its limits](815-the-agent-runner-s-worker-is-told-its-limits.md) | SMD-5313 |
| 816 | [plan_context's board carries the agenda's first rows, and each tool says which question it answers](816-plan-context-s-board-carries-the-agenda-s-first.md) | SMD-5392 |
| 817 | [The atomizer's Gmail tools as clients of the REST core](817-the-atomizer-s-gmail-tools-as-clients.md) | SMD-2140 |
| 818 | [The agent runner's install holds its first run-time package](818-the-agent-runner-s-install-holds-its-first-run.md) | SMD-5376 |
| 819 | [Copied code changes only on the record](819-copied-code-changes-only-on-the-record.md) | SMD-5386 |
| 820 | [The agent runner's rework round records, and step 0's reads of them](820-the-agent-runner-s-rework-round-records-and-step.md) | SMD-5327 |
| 821 | [The MCP server holds listen streams](821-the-mcp-server-holds-listen-streams.md) | SMD-4347 |
| 822 | [test-schema's fourth part](822-test-schema-s-fourth-part.md) | SMD-4732 |
| 823 | [The claim engines' stop, once](823-the-claim-engines-stop-once.md) | SMD-5387 |
| 824 | [Support records: what a derived thought rests on, and which sets of its sources suffice](824-support-records-what-a-derived-thought-rests.md) | SMD-3896 |
| 825 | [The agent runner's neighbour rule reaches less far](825-the-agent-runner-s-neighbour-rule-reaches-less.md) | SMD-5415 |
| 826 | [list_thoughts lists the thoughts holding a metadata key, and the atomizer's Gmail tools read their mail alone](826-list-thoughts-lists-the-thoughts-holding.md) | SMD-5432 |
| 827 | [restart-check.ts's sign-in, once](827-restart-check-ts-s-sign-in-once.md) | SMD-5495 |
| 828 | [test-schema's fifth part](828-test-schema-s-fifth-part.md) | SMD-4732 |
| 829 | [The agenda's and plan_context's claimed-neighbour note leaves out a claim two links away through a settled ticket](829-the-agenda-s-and-plan-context-s-claimed.md) | SMD-5415 |
| 830 | [Ticket approvals: a decider's approval of a ticket for the agent runner, bound to the ticket's text as board-sync copied it and to the key that gave it](830-ticket-approvals-a-decider-s-approval.md) | SMD-5000 |
| 831 | [restart-check.ts --gui-refresh's two session checks get a positive control](831-restart-check-ts-gui-refresh-s-two-session.md) | SMD-5511 |
| 832 | [What n8n keeps of a run, where its timeouts bite, what a failed run answers and what the round trip costs](832-what-n8n-keeps-of-a-run-where-its-timeouts-bite.md) | SMD-5496 |
| 833 | [The claim engines' passes, once](833-the-claim-engines-passes-once.md) | SMD-5387 |
| 834 | [A pending supersession proposal is set stale on request, so the pass that names settled parts reaches the pairs version 5's proposals hold](834-a-pending-supersession-proposal-is-set-stale.md) | SMD-4446 |
| 835 | [The rule of what is fit to act on, and the revalidation read: PR 1](835-the-rule-of-what-is-fit-to-act.md) | SMD-3900 |
| 836 | [`setup.ts` and `suites.ts --probe` refuse a start without the runner's three flags](836-setup-ts-and-suites-ts-probe-refuse-a-start.md) | SMD-5376 |
| 837 | [The harnesses' batched embedding call is one function](837-the-harnesses-batched-embedding-call-is-one.md) | SMD-4311 |
| 838 | [test-schema's last part](838-test-schema-s-last-part.md) | SMD-4732 |
| 839 | [Support records over MCP and REST: the write argument and the two reads](839-support-records-over-mcp-and-rest-the-write.md) | SMD-3896 |
| 840 | [Versions on the hits of search_thoughts, list_thoughts and fetch: PR 2](840-versions-on-the-hits-of-search-thoughts-list.md) | SMD-3900 |
| 841 | [Ticket approvals over REST and MCP: approve_ticket, withdraw_ticket_approval and ticket_approvals](841-ticket-approvals-over-rest-and-mcp-approve.md) | SMD-5000 |
| 842 | [The recipes' claude-cli atomizer provider is removed](842-the-recipes-claude-cli-atomizer-provider.md) | SMD-5449 |
| 843 | [How much of a brain's text lies past the 6,000 characters the pass shows its models, and what the writer does with 12,000](843-how-much-of-a-brain-s-text-lies-past-the-6-000.md) | SMD-5565 |
| 844 | [test-upgrade's repeated helpers, once](844-test-upgrade-s-repeated-helpers-once.md) | SMD-4305 |
| 845 | [The agent runner's run has a machine and a list of events](845-the-agent-runner-s-run-has-a-machine-and-a-list.md) | SMD-5374 |
| 846 | [consolidate.ts's processRow, in named arms](846-consolidate-ts-s-processrow-in-named-arms.md) | SMD-4731 |
| 847 | [reading-check's run fixture starts at a fixed instant, not the real clock](847-reading-check-s-run-fixture-starts-at-a-fixed.md) | SMD-5576 |
| 848 | [The schema suite and the replay gate run on PostgreSQL 16 beside PGlite](848-the-schema-suite-and-the-replay-gate-run.md) | SMD-5549 |
| 849 | [Support records' writers: the profile, the dated sections, deliverables and the session summary record what they rest on](849-support-records-writers-the-profile-the-dated.md) | SMD-3896 |
| 850 | [The agent runner takes a ticket on an approval in the brain, not on Linear's label history: PR 2a](850-the-agent-runner-takes-a-ticket-on-an-approval.md) | SMD-5000 |
| 851 | [test-upgrade's section opener](851-test-upgrade-s-section-opener.md) | SMD-4305 |
| 852 | [The n8n round trip's timing kit and its workflow](852-the-n8n-round-trip-s-timing-kit-and-its-workflow.md) | SMD-5545 |
| 853 | [A `@path` in a runner session's prompt: measured on the pinned Claude Code, none read outside the clone; seven probes hold it](853-a-path-in-a-runner-session-s-prompt-measured.md) | SMD-5561 |
| 854 | [PGlite is gone](854-pglite-is-gone.md) | SMD-5549 |
| 855 | [Ticket text provenance: who wrote a ticket's title and description and from what, a class decided by rule, and an agent decider's approval held to trusted text](855-ticket-text-provenance-who-wrote-a-ticket.md) | SMD-5001 |
| 856 | [preflight.ts's configuration checks move to server-portable/preflight/, one module per section, over one context; the report is unchanged](856-preflight-ts-s-configuration-checks-move.md) | SMD-4720 |
| 857 | [The agent runner mirrors approvals onto agent-ready: PR 2b](857-the-agent-runner-mirrors-approvals-onto-agent.md) | SMD-5000 |
| 858 | [The eligible mode on search_thoughts and list_thoughts: PR 3](858-the-eligible-mode-on-search-thoughts-and-list.md) | SMD-3900 |
| 859 | [The agent runner's step 0 folds each record beside `classify` and says a difference in the tick's log, and `live-run.ts --states` lists every run on disk by both readings](859-the-agent-runner-s-step-0-folds-each-record.md) | SMD-5374 |
| 860 | [test-schema drives the 4-argument upsert_thought and the edit with windows where it read their source on PGlite, takes the MERGE back from test-live, and reads its own connection's locks, PR 3](860-test-schema-drives-the-4-argument-upsert-thought.md) | SMD-5549 |
| 861 | [The `run` and `coordinate` scopes](861-the-run-and-coordinate-scopes.md) | SMD-5499 |
| 862 | [What a runner session reads and writes beyond its clone, measured on the pinned Claude Code; imports and config folders refused, the rest held by seven probes](862-what-a-runner-session-reads-and-writes-beyond.md) | SMD-5562 |
| 863 | [A rework round's parts, built offline](863-a-rework-round-s-parts-built-offline.md) | SMD-5327 |
| 864 | [preflight's direct-connection block moves to preflight/schema/, ten areas run in order over one connection; the report is unchanged](864-preflight-s-direct-connection-block-moves.md) | SMD-4720 |
| 865 | [The write-path eval's paired arm, the eligible mode against the labelled default: PR 4](865-the-write-path-eval-s-paired-arm-the-eligible.md) | SMD-3900 |
| 866 | [What correcting a thought touches: one bounded walk of its recorded dependents](866-what-correcting-a-thought-touches-one-bounded.md) | SMD-3897 |
| 867 | [test-live drops \[7\] and \[13\]'s 4-argument row, which repeat what test-schema runs on PostgreSQL 16 since SMD-5549](867-test-live-drops-7-and-13-s-4-argument-row.md) | SMD-5600 |
| 868 | [Ticket text provenance over REST and MCP: record_ticket_text, withdraw_ticket_text and ticket_text_provenance](868-ticket-text-provenance-over-rest-and-mcp-record.md) | SMD-5001 |
| 869 | [The coordinator's record drawn to a run's input by reference](869-the-coordinator-s-record-drawn-to-a-run-s-input.md) | SMD-5535 |
| 870 | [db/config.mjs's role grants move to db/grants.mjs](870-db-config-mjs-s-role-grants-move-to-db-grants.md) | SMD-4745 |
| 871 | [The n8n round trip on GitHub-hosted runners](871-the-n8n-round-trip-on-github-hosted-runners.md) | SMD-5545 |
| 872 | [What correcting a thought touches, served over MCP and REST](872-what-correcting-a-thought-touches-served-over.md) | SMD-3897 |
| 873 | [The runner's report waits for its output before it exits](873-the-runner-s-report-waits-for-its-output-before.md) | SMD-5579 |
| 874 | [A thought's valid window on its row, closed by a supersession through a queue and a sleep pass](874-a-thought-s-valid-window-on-its-row-closed.md) | SMD-2011 |
| 875 | [Whose words a ticket holds: the runner checks a text's GitHub sources, the dry run shows each ticket's provenance, and sessions record it when they file](875-whose-words-a-ticket-holds-the-runner-checks.md) | SMD-5001 |
| 876 | [db/config.mjs's extraction settings, pass remedies and plugin logins move to three modules of their own](876-db-config-mjs-s-extraction-settings-pass.md) | SMD-4745 |
| 877 | [Coordinator runs: the table every run's row lives in, and its input beside it](877-coordinator-runs-the-table-every-run-s-row-lives.md) | SMD-5500 |
| 878 | [forget_thought and support records](878-forget-thought-and-support-records.md) | SMD-5472 |
| 879 | [The setup guide says which tools each key sees, not how many](879-the-setup-guide-says-which-tools-each-key-sees.md) | SMD-4779 |
| 880 | [A pull request's merge leaves a released record as the release wrote it](880-a-pull-request-s-merge-leaves-a-released-record.md) | SMD-4656 |
| 881 | [The release step reads a stopped cut by its files' number and their titles, and the self-check stops a cut after each step](881-the-release-step-reads-a-stopped-cut.md) | SMD-4655 |
| 882 | [check-consistency counts a released ticket's changelog entries against its records](882-check-consistency-counts-a-released-ticket.md) | SMD-4645 |
| 883 | [The round-trip kit reads the workflow run's own time from n8n's event log, beside the whole call it already timed](883-the-round-trip-kit-reads-the-workflow-run-s-own.md) | SMD-5639 |
| 884 | [The versions a capture read, recorded by the server](884-the-versions-a-capture-read-recorded.md) | SMD-5645 |
| 885 | [The model's text of review feedback built from GitHub's `bodyHTML` by a whitelist walk](885-the-model-s-text-of-review-feedback-built-from.md) | SMD-5327 |
| 886 | [`ctx.call` held to the operation's bound, PR 1: declared calls, the operation's scope](886-ctx-call-held-to-the-operation-s-bound-pr-1.md) | SMD-5498 |
| 887 | [preflight.ts's last sections (the data layer, the --deep probes, the tier, the report) move to preflight/ modules, and preflight.ts is the entry alone; the report is unchanged](887-preflight-ts-s-last-sections-the-data-layer.md) | SMD-4720 |
| 888 | [The contribution credential trackers list what each contribution reads, grouped by where it comes from](888-the-contribution-credential-trackers-list-what.md) | SMD-3877 |
| 889 | [A db/ module's `.d.mts` is held to the module's exports by name, and version.d.mts stops claiming the typecheck does it](889-a-db-module-s-d-mts-is-held-to-the-module.md) | SMD-5303 |
| 890 | [An operator key a maintainer can make, and approvals from a terminal](890-an-operator-key-a-maintainer-can-make.md) | SMD-5658 |
| 891 | [The valid window on the reads](891-the-valid-window-on-the-reads.md) | SMD-2011 |
| 892 | [The session hook sends the versions a session read](892-the-session-hook-sends-the-versions-a-session.md) | SMD-5645 |
| 893 | [The grounding rule](893-the-grounding-rule.md) | SMD-1733 |
| 894 | [A run's id and its input's fetch stay inside the stack](894-a-run-s-id-and-its-input-s-fetch-stay-inside.md) | SMD-5497 |
| 895 | [Check 31 reads a plugin's n8n workflows against the record's eleven rules, from one module provisioning is to read too: the first of two PRs](895-check-31-reads-a-plugin-s-n8n-workflows-against.md) | SMD-5502 |
| 896 | [The recipes' shared email parser reads a group as its members and a comment as a name](896-the-recipes-shared-email-parser-reads-a-group.md) | SMD-5440 |
| 897 | [A backfill of support records for derived thoughts](897-a-backfill-of-support-records-for-derived.md) | SMD-5645 |
| 898 | [valid_now and valid_at on the reads](898-valid-now-and-valid-at-on-the-reads.md) | SMD-2011 |
| 899 | [Who is inside the stack: n8n alone, by a network of its own, PR 1, the decision recorded](899-who-is-inside-the-stack-n8n-alone-by-a-network.md) | SMD-5670 |
| 900 | [Who is inside the stack: n8n alone, by a network of its own, PR 2, the network and the run listener built](900-who-is-inside-the-stack-n8n-alone-by-a-network.md) | SMD-5670 |
| 901 | [The copy's text on one ticket's approvals read](901-the-copy-s-text-on-one-ticket-s-approvals-read.md) | SMD-5658 |
| 902 | [The agent decider's rule: an operator's record of the text, none by the decider's own agent, and every cited ticket held to the same](902-the-agent-decider-s-rule-an-operator-s-record.md) | SMD-5605 |
| 903 | [A rework round run through `run()`'s steps 4 to 7, its push left to PR 2c-3](903-a-rework-round-run-through-run-s-steps-4-to-7.md) | SMD-5327 |
| 904 | [Bun 1.5.0 everywhere](904-bun-1-5-0-everywhere.md) | SMD-5689 |
| 905 | [The REST core resolves a run's pair to its bounded caller](905-the-rest-core-resolves-a-run-s-pair.md) | SMD-5501 |
| 906 | [The operator GUI approves the text it shows](906-the-operator-gui-approves-the-text-it-shows.md) | SMD-5658 |
| 907 | [A grant row's `since` is held to the migration that can hold its object](907-a-grant-row-s-since-is-held-to-the-migration.md) | SMD-2378 |
| 908 | [The session hook's suite runs the rows that replace `RegExp.prototype.exec` in a process of their own, so its later timing rows are read at the regex engine's full speed](908-the-session-hook-s-suite-runs-the-rows.md) | SMD-5695 |

Changes landed since the last release, if any, are the `smd-*.md` files in this directory, numbered at the next cut (SMD-1804).
<!-- changes-index:end -->
