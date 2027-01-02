# server-portable

The Daemonic Brain REST core (`api.ts`) and the core every brain operation runs
in. It began as a runtime-neutral build of the MCP server, so the runtime could
be chosen last, with the same tools and wire behaviour as upstream's Edge
Function build (`server/index.ts`, in this tree until SMD-1800). The runtime
chosen was Bun: the brain runs as the compose stack (`SETUP.md`). That MCP
server, this directory's `index.ts`, retired in SMD-2287 PR 6b, and `/mcp` is
`mcp-server/`, a client of this REST core. The
Cloudflare Workers target and the PostgREST store it needed were retired in
SMD-3152 — no brain ran them.

## Prerequisites

- [Bun](https://bun.sh) 1.4+ (used for tests and the container image)
- A Postgres with pgvector and the core Daemonic Brain schema — `db/migrations/`
  applies it; [`SETUP.md`](../SETUP.md) brings up the whole stack

## What differs from upstream's Edge Function build

Three changes.

1. **No Deno globals.** `Deno.env.get(…)` and `Deno.serve(…)` are gone, and the
   `jsr:@supabase/functions-js/edge-runtime.d.ts` type import is removed.
2. **Env is read lazily.** The import-time env reads and the eager client
   became an `initEnv`/`env()`/`db()` shim. It was written for Cloudflare
   Workers, whose bindings arrived on the request; that target is retired
   (SMD-3152). `env()` now returns `process.env` as `initEnv` read it at its
   first success, at start-up or the first request (SMD-4739); a few knobs are
   still read from `process.env` where they are used.
3. **The data layer is an interface.** Every database call goes through the
   `ThoughtStore` interface in `store.ts`; the SQL store is its implementation.

The second change is what makes the file testable; the third is what let the
SQL store replace the PostgREST one.

## Choosing a model provider

Two calls happen per capture — an embedding, and a metadata extraction. Both go to
OpenAI-compatible endpoints, so switching providers is configuration. By default
one endpoint serves both; `OB1_CHAT_BASE_URL` gives the chat calls (metadata,
chunk blurbs, the supersession judge) an endpoint of their own — local
embeddings with a hosted chat model, or a second local runtime that serves
chat only, beside Ollama:

| Variable | Default | Notes |
| --- | --- | --- |
| `OB1_LLM_BASE_URL` | `https://openrouter.ai/api/v1` | Any OpenAI-compatible `/v1`. Ollama works. Embeddings — and chat, unless the next row says otherwise |
| `OB1_LLM_API_KEY` | falls back to `OPENROUTER_API_KEY` | Omitted entirely for a loopback endpoint |
| `OB1_CHAT_BASE_URL` | the embeddings endpoint | Where `/chat/completions` goes when that is a different provider; `OB1_METADATA_MODEL` then names a model this endpoint serves |
| `OB1_CHAT_API_KEY` | none for a different endpoint; the embeddings key for the same one (a chat base with a user and password of its own is a different endpoint) | A credential belongs to an endpoint: a different chat endpoint never inherits `OB1_LLM_API_KEY` or `OPENROUTER_API_KEY` (both are the embeddings endpoint's), so a local chat model beside a hosted embedder is not handed the hosted key, and local embeddings with OpenRouter for chat means this knob, not `OPENROUTER_API_KEY`. A user and password in a base URL are that endpoint's credential too, sent as Basic unless a key is set (SMD-2885). Preflight fails a hosted chat endpoint with neither of its own and names the fix |
| `OB1_LLM_TIMEOUT` | `120` seconds | Per provider call, both endpoints — embedding, blurb and metadata extraction alike; a call that never returns fails as such instead of hanging |
| `OB1_EMBEDDING_MODEL` / `OB1_EMBEDDING_DIM` | `openai/text-embedding-3-small` / 1536 | Must match the column; permanent once there is data |
| `OB1_METADATA_MODEL` | `openai/gpt-4o-mini` | No schema dependency — safe to change anytime |
| `OB1_JUDGE_MODEL` | the metadata model | The supersession judge's model (`db/consolidate.ts`), for running the judge — the harder task — on a stronger model than every capture's tagging; a model the chat endpoint serves. The pass key carries it, so a change starts a fresh pass (SMD-1901) |
| `OB1_CONSOLIDATE_DECIDER` | unset (the judge decides) | Consolidation's decide mode: the typed-decision tier's model (its own at `OB1_CONSOLIDATE_DECIDER_URL`, else the shared tier at `OB1_JEV_BASE_URL`) gives each pair's verdict, and `OB1_JUDGE_MODEL` only writes the proposals it calls outdates at the pass's floor, both quotes checked in the texts without their markdown (SMD-3151). Since decide version 4 it first answers the mediated-pair test's link step for those pairs, and a pair linked only through a third subject or a passing mention is related at most, with no proposal (SMD-3203); since version 5 the tier's evolves is folded into related before a verdict is chosen, a work thread's edges giving evolves (SMD-3306). Since version 6 `OB1_JUDGE_MODEL` is asked for the settled parts of such a pair, each recorded as a proposal for review where its two quotes check out and are read back in the thoughts' own characters, and since version 8 where its statement stands once in its thought (SMD-5667), and a whole-thought proposal is written only where it says a thought falls whole and such a part shows so (SMD-4446). The pass key names both models, so turning it on, or a new decide version, starts a fresh pass; preflight warns without a tier for it, or on the shared tier with `OB1_JEV_MODEL` naming another model, and `db/consolidate.ts` refuses to start then (SMD-3115) |
| `OB1_CONSOLIDATE_DECIDER_URL` / `OB1_CONSOLIDATE_DECIDER_LOCAL` | unset (decide mode asks the shared tier at `OB1_JEV_BASE_URL`) | Decide mode's own tier (a tier per caller, SMD-3326): H2O-Lightning-4B served on the host by `jev/h2o/serve.py` (port 8022), reached as `http://host.containers.internal:8022` under podman machine, and `1` declaring it on this machine, as `OB1_JEV_LOCAL` declares the shared tier. Held to the decider, so an answer from another model is refused. Preflight's decide tier row dials it on every start and warns when it does not answer: the server starts, and the consolidation pass decides nothing until it does (`jev/h2o/README.md`, "When the tier is down") |
| `OB1_LLM_LOCAL` / `OB1_CHAT_LOCAL` | unset (remote) | `1` declares the embeddings / chat endpoint on this machine or its private network, so the egress gate does not apply to it. Declared, never guessed from the address: a loopback URL with the flag unset is remote to the gate. A chat endpoint at the same base is the same box: either knob declares it (SMD-1903) |
| `OB1_EGRESS_POLICY` | `deny` | What may leave the box for an endpoint not declared local: `deny` (only what an `OB1_EGRESS_ALLOW` term names), `allow` (everything but what an `OB1_EGRESS_DENY` term names), `off`. A knob that does not parse fails preflight and closes the gate |
| `OB1_EGRESS_ALLOW` / `OB1_EGRESS_DENY` | none | Comma-separated `unit:value` terms — `actor` (the access key's name), `source`, `type`, `topic` (a row's metadata), `marker` (a literal in the text), `plugin` (a plugin whose operation asks the model, `ctx.model`) — read under `deny` and `allow` respectively. A `topic` term matches `topics` given as a string, an array of strings, or an array holding arrays of strings one level down, and nothing deeper. Metadata that is present and is no JSON object (a string, a number, a boolean, an array) carries unknown units: for an endpoint not declared local, every deny term refuses it and no allow term releases it, whatever the term's unit, and the reason says the metadata could not be read (rule `unreadable-metadata`); null or absent metadata is no metadata (SMD-4499) |

The two calls fail differently and deliberately. A metadata failure lets the
capture succeed and records why, because the content is the durable part and the
tags are re-derivable: a 4xx, a body that is not JSON or an answer with no
content writes placeholder tags beside `metadata_extraction_failed`; a provider
that did not answer — the connection refused, reset or unroutable, a name that
does not resolve, the deadline passed, a 5xx, 408 or 429 (`embed.ts`
`providerDown`, SMD-2888) — writes the marker alone, no topics and no type, as a
refused call does, so a re-capture during the outage leaves an existing
thought's tags as they were. An embedding failure lets the capture succeed only
when the provider did not answer: the thought lands with its text and
fingerprint and no vector, the reply says the provider was unavailable (where
and why to a key that can read; that it was, to one that cannot), the write's
audit row records the word (`thought_audit.actor_context.vector_failed`:
`provider_unreachable`, `provider_timeout`, `provider_<status>` — that this
write's call failed, which on a re-capture is not that the row has no vector),
and `search_thoughts_keyword` finds it at once. The vector mender gives it its
vector once the provider answers (below); so does the same text captured again,
or a re-embed pass. The provider's
other answers still fail the capture — a 4xx (an input the model refuses, a
credential, a model that is not there), a redirect, a 2xx that is not JSON or
holds no embedding — because those say the brain is misconfigured, and a thought
with no vector is invisible to semantic search: refused `EMBEDDING_PROVIDER_ERROR`
(SMD-2892), final (REST 503, no `Retry-After`). Its values — the REST body, the
MCP `structuredContent` — are the word (`provider_401` …), the provider's
status, `setting` (`OB1_LLM_BASE_URL`) and `check`, the settings to look at for
that status (the key for a 401, 402 or 403, the model for a 404, the model and
its width for a 400, 413 or 422); its MCP text says the same in words, and to a
key that can read names the endpoint and the provider's own words, which the
REST core's log carries too. A vector of the wrong width is still a
fault. An edit (`update_thought`) whose provider fails is refused whole, as
before, coded the same way: retryable while the provider does not answer (REST
503 with `Retry-After`), final otherwise. Nothing is lost, and storing the new
text would clear a vector the thought had.

A search whose query embedding the provider does not answer (the same
`providerDown` outages) is answered by the hybrid's exact-literal arm alone —
the identifiers and quoted spans in the query, through the same function with
no vector — and, those matching nothing, by the whole query matched as one
text, case aside, as `search_thoughts_keyword` matches it — when it is 3 to 64
characters and not only common words, in a scan bounded at its first 1,001
matching rows, newest first among them, a count past that said "more than 1000" (SMD-2891). `search_thoughts` says so first, names the endpoint and
`search_thoughts_keyword`, and carries `vectorFailed`; with nothing found it
says whether the query's literals are absent, too common to match exactly,
held only by thoughts outside the search's filter, `said_by`, `actor` or
`min_trust`. The compat `search` marks each title `[exact match — semantic
search unavailable]` and adds `vectorFailed` and a `note`; with nothing found it
is refused `EMBEDDING_PROVIDER_UNAVAILABLE` (retryable; REST 503), saying the
same of its literals, since an empty list would read as nothing stored. The query log records the
search as arm `literal` (migration 106). The provider's other answers refuse
the search `EMBEDDING_PROVIDER_ERROR`, final, as a capture's do (SMD-2892) —
`search_thoughts`, `search` and `plan_context` alike.

The **run sweep** (`core/run-sweep.ts`, SMD-5501) is the REST core's loop that
closes each run of a plugin workflow that nothing else closed, and deletes
closed runs' rows past retention. It starts with `api.ts` wherever
`DATABASE_URL` is set, on a brain that runs no workflow too, and has no
switch. Every 5 s, counted from the end of the tick before, under an advisory
lock of its own (`ob1:run-sweep`), it closes each open run past its deadline
(so some seconds after it: 7.2 s at the latest in a soak of 2,843): `unavailable` where the run never
fetched its input, `outcome_unknown` where it did, with the code
`DEADLINE_PASSED`. A run with a call still in flight is left until that call
ends. A server that is stopped says at once what the tick in flight has
closed so far and begins no further close and no deletion; the close in hand is given a
tenth of a second to end and be said, and may go unsaid past that. A
deletion in flight at the stop that outlasts that moment runs to its end in the database, unsaid, and
holds the sweep's lock until it does, so the next server's first tick can
find the lock taken and sweep at its second. The runs the stopped tick left
open are closed after the restart. Two seconds after the server starts, and hourly after, it deletes the
rows of runs closed more than `OB1_RUN_RETENTION_DAYS` ago (7 unless set).
The setting is read once, at start: a new value takes effect at the next
restart, whose first tick deletes on it. A value that does not read (`0`,
`off`, `365d`, a number over 3650) deletes nothing until it is set right, and
the server says so at start, as preflight's `run retention` row does.

What it logs, and never a run's id. A tick that closes or deletes says so,
so a stack losing runs steadily has a line a tick; every other line is said
when its state begins or changes, not at each tick:

| Line begins | What it means | What to do |
| --- | --- | --- |
| `run sweep: closed N runs past the deadline that nothing else had closed` | Runs whose request was lost, whose coordinator or n8n went away, or which no request waited on, closed at their deadline. | Nothing. Many of them on a stack that serves workflows means runs are being lost upstream: look at the coordinator and n8n. |
| `run sweep: N runs past the deadline have a call still in flight` | A call begun before the deadline is still running (a slow model call); the run closes at the first tick after it ends. Said when it begins, not again while it lasts. | Nothing, unless it never clears: then find the call (`SELECT pid, state, query_start FROM pg_stat_activity WHERE query LIKE '%coordinator_runs r LEFT JOIN%' AND state = 'idle in transaction'`). |
| `run sweep: N runs past the deadline could not be closed` | A close threw; the line carries the first error. | Read the error. The runs are `SELECT encode(id_sha256, 'hex'), plugin, declaration, deadline FROM coordinator_runs WHERE state = 'open' AND deadline < now()`. |
| `run sweep: deleted N run rows closed more than D days ago` | Retention. | Nothing. |
| `run sweep: the closed runs' rows past retention could not be deleted` | The deletion failed, or was not asked because the role lacks `DELETE` on `coordinator_runs` (the line says which); it is tried again in an hour. | Where the line names the role's missing `DELETE`, grant the `runs` group whole (`db/README.md`, "Grants for a capturing role"). Otherwise read the error in the line. |
| `run sweep: idle — this server's database role lacks what closing a run needs on the runs' tables` | The role was never given the `runs` group, which a plain `--grant` leaves out, or holds part of it (the read alone, say). Not a fault on a server that serves no plugin workflow: it has no run to close. It looks again every 5 minutes. | Nothing, or grant the group if this REST core is to serve workflows (the line gives the command), and restart it: a running server takes up to 5 minutes to see the grant, and sweeps nothing meanwhile. |
| `run sweep: the runs' tables can be swept now` | A server that was idle found the tables, or the grant, at one of its looks. | Nothing. |
| `run sweep: idle — this database lacks one or both of the runs' tables` | Migration 180 is not applied, or one of its two tables is gone. It looks again every 5 minutes. | Run the migrator. |
| `run sweep: the tick failed: …; tried again in N s` | The database did not answer, or refused; the wait doubles to at most 320 s and is 5 s again once a tick runs. | Read the error. |
| `run sweep: the leader lock was not let go` | A pooler in statement or transaction mode sits between the server and Postgres. | Point `DATABASE_URL` at Postgres itself. |

Nothing opens a run outside the suites yet (SMD-5503), so on a brain today
the sweep's silence, or its one idle line, is what to expect. A retention
value that does not read is said once at start, before any of these lines:
`OB1_RUN_RETENTION_DAYS="…" is not a whole number of days from 1 to 3650; no
closed run's row is deleted until it is`. Where two REST cores share a
database, each tick is made by whichever takes the lock, so the lines can be
in either server's log.

A call that never ends keeps its run open. Once the query above has found
it, `SELECT pg_terminate_backend(<pid>)` ends its hold: the call is answered
`RUN_HOLD_LOST`, what it had still to write may yet be written, and the run
closes at the next tick.

Nothing shows counts of runs yet: `brain_info` reads none. Until it does,
`SELECT state, count(*) FROM coordinator_runs GROUP BY state`.

The **vector mender** (`core/mend.ts`, SMD-2889) is what gives a thought with
no vector its vector, by itself — one the provider did not answer for, one the
gate refused, or one an import wrote bare. The REST core runs one (`api.ts`;
`index.ts` did too until SMD-2287 PR 6b), every `OB1_VECTOR_MEND_INTERVAL` seconds (60 unless set, 1 to 86400;
`0` or `off` for none), and a tick acts only while it holds a Postgres advisory
lock (`ob1:vector-mender`) taken on one connection apart from the pool's, which
the run sweep's lock and work share (above),
so one tick acts at a time across replicas. Each server
keeps its own cursor, holds and log; the lock only takes turns, so a brain's
two servers mend up to 8 rows a tick each (16 an interval), and a held row is
tried by each on its own schedule. A session lock needs a session: behind a
pooler in statement or transaction mode it is not let go where it was taken
(the mender says so, once) — point `DATABASE_URL` at Postgres, or set the knob
off on every server but one. The lock's connection is one beyond
`OB1_PG_POOL` per server. A tick reads in id order from where the last stopped,
passing over the rows the gate refuses and the rows held, until it has tried
8 rows (a long row is a call per window and one for the whole, and a blurb call
per window under `OB1_CHUNK_CONTEXT`), read 256 rows, or reached the end; a
policy that refuses every call (deny with no allow term, an endpoint not
declared local) makes it idle, said once. It embeds each by the capture's own
path — windows, blurbs and the head-window fallback included — and writes it
through `update_thought` with the stamp it read: one `update` event per row,
actor `vector-mender` (marked `background` on the audit row, which
`db/sleep.ts` reads past, as it reads past an ingested write), the row's own
stamp (who wrote the text, its trust) kept, the egress decision recorded, and
its `updated_at` moved, as any event moves it — an agent holding the old stamp
for `if_unchanged_since` re-reads. The provider away needs no rule about which
row is to blame: every failure holds its row — an outage-shaped one (refused,
reset, timed out, 5xx, 408, 429, or a body that is not JSON, a proxy's page)
for 1, 2, then up to 4 sweeps — and two outage-shaped failures in a row stop
the tick, so the provider away costs two calls a tick at most. Two ticks
running whose calls met outages and none was answered are the provider away,
said once; the first answer after — a vector, or an HTTP status that is not an
outage's — is its return, said, and lets every outage hold go, so the rows
that waited through it are tried again at once. One such tick alone, or an
outage met beside an answer, lets nothing go: a text the provider fails alone,
a blip or a rate limit waits out its own short hold, and nothing is said; and a
row that has failed three times speaks no more for the provider — a tick whose
outages all met such rows counts toward no outage. An
egress refusal is the row's failure and says nothing either way. A sweep's end
drops the holds of rows no longer waiting (mended by another writer, or
deleted); with no outage hold left, an outage that stood is over, and said so.
The only row waiting through an outage has no other row's answer to show the
provider back, so it waits out its hold: up to 4 sweeps, about 5 intervals. A row whose call
or write fails otherwise (a 4xx other than 408 or 429, the wrong width, a write the database refuses)
is held for 1, 2, 4 … up to 32 sweeps; the holds are the process's, so a
restart tries every row again. A database not there to answer stops the tick, and the loop
waits twice as long each time, up to 32 times the interval. The egress gate is
asked what the row's writer asked: a row a key captured through a server (its
capture's audit `origin` a server's name) as the capture was asked — the key
and the text — and as a pass asks of a row, its metadata too, sent only when
both allow, so a `source:` the caller claimed opens nothing and a `source:`
deny term keeps the row home; any other row — an import's, board-sync's — as
`db/reembed.ts` asks, its metadata and text and no actor, since its
`actor_name` may be a label the tool chose, and again with that `actor_name`,
so a deny term naming it (board-sync's own gate asked with its name) keeps it
home. Blurbs the gate refuses for a row are left off and its windows go in
bare, as a capture's do. The door and actor the mender trusts are the ones the
capture's own session declared (046, 050): a database role in the capture
group can name a server's door and a key, as it can name any actor today, so
such roles are trusted as the servers are. A row edited between the read and the write is left
for the next sweep (`STALE_READ`). `brain_info` (its `Vectors` row) and a keyed
`/health` (`database.vectorless`) count the thoughts that wait. The cost lands
as rows do: an import written bare for a later `db/reembed.ts`, or a backlog
after an outage, is embedded on the configured provider — a hosted one's bill
included — unless the knob is off. `db/reembed.ts` stays the tool for a model
change or a whole brain at once.

Together these are a brain **serving degraded** (`provider-health.ts`,
SMD-2890): its embedding provider away, it still captures, searches by exact
matches and mends after, and it says so. The server keeps the provider's
state, fed by every embedding call — a capture's, an edit's, a search's, a
mender tick's — and by its own probes:

- `answering`, at `at`, `by` a call (it embeds) or by the probe (`GET /models`
  answered: reachable, nothing yet said of the calls). With a `fault`, a call
  the provider answered and refused or answered unusably — a 4xx (a model not
  pulled, a key refused), a body that is not JSON, a vector of the wrong
  width: the provider is there, and a capture, a search or an edit of a
  thought's text is refused (`EMBEDDING_PROVIDER_ERROR`) until it is fixed.
- `unreachable` since `since` (the first outage of the run), `at` the latest,
  the `reason` word and its `detail` for the latest, and `clears`: `probe`
  for an outage a `GET /models` can see (the probe's own, a call's failed
  connection), `call` once a call has failed where `GET /models` is blind (a
  5xx, 408, 429, a timeout — a proxy that answers `/models` while its backend
  is down). Set when the outage opens, escalated by a call, reset by an answer.
  The words say "unreachable" for a connection or a timeout, "failing its
  calls" for the rest.

Each change is said once in the log (`provider: … does not answer …` or `…
fails its calls … serving degraded`; `… answers again`; `… refuses its
embedding calls (…)`). A call that began before the provider was last seen
answering is not counted against it — before a call last answered, for an
outage only a call can see — judged on the monotonic clock. A local endpoint
(the local rule preflight dials by, below) is probed: `GET /models` at start,
so a server started with its provider down says so before any call, then,
while unreachable, every `OB1_PROVIDER_REPROBE_INTERVAL` seconds (15 unless
set, 1 to 3600; `0` or `off` for the start's probe alone): `GET /models`, no
credential, no redirect followed, 2.5 s, a 5xx, 408 or 429 an outage. Its
answer ends an outage whose `clears` is `probe`; for one whose `clears` is
`call` it spends one real call — an embedding of the word `probe`, through the
server's own embedder, as a query (as preflight's `--deep` sends
`preflight`) — and that call's answer ends it. So a silent provider costs the
cheap probe's 2.5 s a round, not a request timeout, and each process ends its
own outage whether or not its mender holds the lock, on a brain with no
traffic too. That call costs a model call an interval, only while calls fail;
it is a `gen_ai` span like any other (the `GET /models` probe makes none), so a
provider failing it counts toward the provider-failures alert as its failing
captures do. The egress gate is asked for it once, at start: refused (a
probeable endpoint not declared local, under deny with terms the word cannot
meet) it is not made, and the `Provider` row says only a call that is
answered ends such an outage, and why. An answering provider is not probed;
probes never overlap. A hosted endpoint is not probed — asking it costs a
credential — and its state moves with real calls alone. A keyed `/health`
(`provider`: the state, with `reprobeS` and `reprobeByCall`) and `brain_info`
(its `Provider` row) report it; the keyless `/health` stays `ok`, liveness
alone, so a container's health check never restarts a brain that is serving
degraded. The state is the process's: each server keeps its own (the `/mcp`
service shows the REST core's), and a restart starts it at `unknown`.

A call the **egress gate** refuses is neither (`egress.ts`, SMD-1903). The
server asks the gate before either call and makes only the ones it allows: a
refused embedding lands the capture with its text and fingerprint and no vector,
the reply says so and names the rule, and the decision is recorded on the
thought's audit row (`thought_audit.actor_context.egress`); a refused tagging
call lands it untagged — no topics, no type — with `metadata_extraction_failed:
egress_denied`, and a re-capture of a tagged thought keeps its tags and vector
(a write key's merges only the marker in, and a capture-only key's nothing —
080, SMD-2539; the marker stays: the merge cannot remove a key, so a
`metadata_extraction_failed` marker on a thought that carries real tags is
informational and may be stale, as for the other failure reasons). An edit is
judged on the row's own metadata; a capture is judged before the write, on
the actor and the text alone. A refused search names `search_thoughts_keyword`, which makes no
model call. Every dialler — `providerCall`, the judge, the entity extractor —
asks the gate itself before the request, so no call Daemonic Brain makes is
ungated; a refusal there is a `ProviderError` of kind `egress`. Deny is the
default and "local" is declared, never guessed: a stack from before the gate that
points at Ollama by address needs `OB1_LLM_LOCAL=1`, and preflight's `embeddings
egress` row says so with the line.

A local endpoint — local by its hostname (loopback, a private address, the
`ollama` service name, the two host aliases), or declared local
(`OB1_LLM_LOCAL`, `OB1_CHAT_LOCAL`) under any name: the credential rule's
sense, the union since SMD-2893 — needs no key and is dialled once on every
start, with or without `--deep`: the
name resolved first, then one `GET /models`, no body, no credential, 2.5 s
each, and any HTTP answer but a 5xx, 408 or 429 passes the
`provider endpoint` row (a `chat endpoint` row for a chat base of its own). A
name that resolves with nothing answering yet — refused, silent, or no route
to it (`EHOSTUNREACH`, `ENETUNREACH`) — warns, and the server starts degraded
(above, SMD-2890): an Ollama on the host started after the stack, or the
profile's container still starting, is a provider not up yet, not a broken
brain, and failing preflight on it restart-looped the container until it came
up. The row says what serving degraded costs (a silent endpoint holds each
capture and search up to `OB1_LLM_TIMEOUT` first, SMD-3205) and the re-probe
interval; the chat row's cost is captures landing untagged. Still failures: a
name that does not resolve — a runtime without it (the `ollama` service
without its profile, a host alias the runtime does not write) will not grow
it; in a container (`/.dockerenv` or `/run/.containerenv`), a loopback host,
which is the container itself, where nothing will start (the maintainer's
call); an endpoint that answers wrongly (a reset, an untrusted certificate) and
anything unclassified;
and any failure through a proxy, the route's before the provider's
(`startsDegraded`, `provider-health.ts`). A port typo outside a container is
now the warning. Either way the
remedy names the name's kind: the service name needs `--profile local-models`; inside a
container `127.0.0.1` is the container; `host.containers.internal` is podman's
alias and `host.docker.internal` Docker's, which Linux Docker gets through the
compose file's `extra_hosts`. A certificate the server would not trust reads
"answers, but", with trust as the remedy; when `HTTP_PROXY` is set the row says
the call went through it unless `NO_PROXY` names the host, since Bun routes
loopback through a proxy too and the server's own calls take the same route;
userinfo in the URL is masked. Until SMD-1875 preflight's credential rule called an
endpoint local by its hostname and connected to nothing, so a container pointed at an address with
nothing behind it started `preflight OK` and failed its first capture in 7 ms.
A hosted endpoint is not dialled without `--deep`.

`preflight.ts --deep` exercises both against the live endpoint, checks the
embedding width matches the schema, and checks the metadata model actually honours
JSON mode — a provider that ignores `response_format` degrades every capture to
`uncategorized` without ever failing — and, when `OB1_JUDGE_MODEL` names a
different model, checks that one too under its own `judge model` row. The
typed-decision tier (`jev.ts`, SMD-2050) is checked only when `OB1_JEV_BASE_URL`
is set, and then on every run, not only under `--deep`: `jev tier` dials its
`/info` (no text sent) and fails on an unreachable URL, an answer outside the
`ob1-jev/1` contract, or a model other than `OB1_JEV_MODEL`; `jev egress` says
what the gate does with its decisions (declared by `OB1_JEV_LOCAL`); `--deep`
adds `jev decision`, one binary decision through the client and its gate. The
server asks it for capture's genre facet, and the spikes and consolidation's
decide mode ask it too, so the rows exist for the operator who set the knob to
learn at start, not at a first call, that the tier is not there. Decide mode's
own tier (`OB1_CONSOLIDATE_DECIDER_URL`) gets rows of its own, `decide tier`,
`decide egress` and `decide decision`, which warn rather than fail.
`chunk window` prints the length a capture
is windowed above, the window size, and where the numbers came from — `OB1_CHUNK_TOKENS`, the model's
measured window (`db/config.mjs`, `KNOWN_MODEL_WINDOW`), or the default for a
model the table does not know — and warns when an explicit limit is over the
window, or over the headroom under it the estimate needs, since a window that
overshoots is cut silently (SMD-1305). With or without `--deep`, over a direct
connection it also reads the claim table: a re-embed pass that has not finished —
rows pending, leased or failed under a `reembed:` key — is a warning with the
counts and the command that finishes it, because `ob1_config` records the new
model from the pass's first moment while the rows say how far it got
(`db/README.md`, "What preflight sees"); the remedy names `--accept-failed` for
a row the provider refuses permanently and `--retire` for a superseded key, the
operator's two acknowledgements. And since migration 021 every vector
carries the model that produced it, so `vector models` reads the corpus by
that label: vectors at another model are a warning with the counts and the
re-embed as the remedy, whether or not any claim row remembers the pass that
left them — a vector the operator accepted, and has not written since, is
detail; the column missing under this server is a failure, as is a database
whose `update_thought` predates 032 or carries an older form beside it (`edit
signature`) — the server sends the model on every capture and every edit, and
the provenance envelope (`p_provenance`, migration 032) on every edit.
Over a direct connection `atomic capture` reads both `upsert_thought` bodies
as well, since a `CREATE OR REPLACE` from outside the migrations — an earlier
migration by hand, the getting-started guide pasted again, a vendored schema
or recipe (SMD-1250) — replaces one with no error: a 3-argument body from
before 022 leaves a re-capture's stale windows behind, one from before 025
drops `derived_from` and `supersedes` silently, one from before 033 takes no
fingerprint lock (a capture racing an edit of the same text raises the unique
violation 018 removed for edits), one from before 035 fills a NULL `supersedes`
on a re-capture without walking for a loop and holds the supersession lock
through every capture that names one, and a 2-argument body from before 005
empties a double-encoded payload silently — or, from before 033, takes no
lock either; each is a warning naming 035, the last definer of both forms. `provenance` reads
`trace_provenance`'s body the same way and warns, naming 026, when the
bounded walk is gone; `stats summary` warns when `thought_stats_summary`'s
body is not 024's; and `worker claims` fails when `release_thought`'s or
`release_claims_for_worker`'s body is not 015's — every worker release would
fail 015's CHECK — and names any overload of the claim names no migration
defines. `write privileges`: a role missing any privilege the capture path's
writers need — SELECT/INSERT/DELETE on `thought_chunks`, INSERT on
`thought_audit`, DML on `thoughts`, each writer running as its caller — is a
failure naming each missing one with its GRANT (`db/grants.mjs`'s
`ROLE_GRANTS`, the same list `migrate.ts --grant` issues).
`fingerprint backfill` (023): a thought without a fingerprint
whose text no row holds is a capture doubled in waiting — a warning naming the
migration, or after it the one statement `SELECT backfill_content_fingerprints();`
as the table's owner; NULL rows that share their text with the row holding the
key (twins, or a stale key) are ok. `query log` (034, SMD-1295): the opt-in query
log — reported, never a refusal, since it is off by default and its write is
best-effort. When `query_log` is present the check names it and whether
`OB1_QUERY_LOG=on` here, says what it stores (personal data at rest) and its
retention, and points at `evals/export-queries.ts` and `evals/eval-utilization.ts`;
absent, it is a skip; present without migration 035 it warns, since a write that
cites a returned id logs no cite row there (SMD-1719). `vector index memory` and
`filter bitmap memory` (SMD-1499): the server sized for the table. The first
is a warning, since a managed platform may not let the operator change the
setting: the valid HNSW indexes over `thoughts` and `thought_chunks` against
`shared_buffers`, with the size to set and the statement that sets it. A
staging index built by hand for 039 to adopt is left out while the body still
orders by the vector column and the vector index (001's, 007's) holds the
shipped name, since the walk uses that until 039 runs; the row says so, and a
warning's remedy has 039 applied before sizing (SMD-2871). The OS
page cache serves a walk too, but measured at ten million rows it gave ten
connections about a third of the throughput. The second is information only:
the bitmap a filter on the GIN route needs (64 bytes a heap page; every page
under 037's gate, at least 1 − 1/e of them for a filter at its boundary above it, more on a heap under ten times v_exact pages)
against `work_mem`, and a generic-plan walk's over the whole heap. A lossy
routing count costs little under its LIMIT, and whether `match_thoughts` takes
a generic plan is SMD-1464's to settle, so it recommends nothing.
`db/plan-config.mjs`'s `memorySizing` holds the arithmetic.

## Choosing a data layer

One store: `store-sql.ts`, Postgres directly through `Bun.sql`. It needs
`DATABASE_URL`, and `OB1_STORE` stays unset (or `sql`). It became the default in
FORK.md change 97 (SMD-1797) and the only store in SMD-3152, which retired the
PostgREST store beside it and the Cloudflare Workers target that store was kept
for: no brain ran either, and stable and canary run the compose stack. An
`OB1_STORE` of `postgrest` is refused at start and by preflight's
`store selection` row, naming the fix (unset it, set `DATABASE_URL`).

### Two behaviours the SQL port had to preserve exactly

- `match_thoughts` compares `> match_threshold` **strictly**, so a row whose
  similarity equals the threshold is excluded. The SQL store calls the stored
  function rather than reimplementing the ranking, which keeps that guaranteed in
  one place.
- jsonb parameters must be bound as **objects**. `Bun.sql` binds a JS string to a
  jsonb parameter as `jsonb_typeof='string'`, and `p_payload->'metadata'` then
  returns NULL — silently storing `{}`. Migration 005 rejects that outright.

### Ranking by recency, opt-in (migration 020)

`search_thoughts` takes `recency_weight` (0–1, default 0). At 0 the ranking is
by meaning alone, exactly as before; at 0.2 a thought's age counts gently
against its similarity (half-life 90 days); at 1 the thoughts above the
threshold come newest first. The threshold still gates the raw similarity, so a
weight reorders relevant thoughts and cannot surface irrelevant recent ones, and
the `% match` shown is always the cosine. The store sends `recency_weight` and
`half_life_days` on every call — the function forms from before 020 no longer
exist, and preflight's `search signatures` check fails a database that still
has them, or has an old form re-created beside 020's. The ChatGPT `search` tool
cannot take a parameter and sends a fixed weight; `db/migrations/020_*.sql` and
`evals/eval-recency.ts` record how it was chosen.

### Current thoughts first, opt-in (migration 059)

`search_thoughts` takes `prefer_current` (default false). Off, the server calls
`search_thoughts_hybrid` exactly as before, so the default ranking is unchanged
and a superseded hit is only labelled (`⚠ Superseded by …`). On, it calls 059's
`search_thoughts_current`: over the hybrid's top min(100, 4 × limit), a thought
whose ticket is settled — completed, canceled or a duplicate, by 058's and
105's `node_state`, so a
note filed under a Done ticket counts — or that a newer thought supersedes has
its score multiplied by 0.25. Under the hybrid's fusion that puts every current
match in the window first, then the demoted ones in their own order (a demoted
exact hit keeps a quarter of its literal bonus, so on a query of literals only,
or holding several of the query's literals, it can still outrank current rows —
the header says when one does). Since migration 077 (SMD-2271) a thought with no
ticket of its own is demoted too when every ticket it is about is finished:
the keys in its topics, action items or session-summary header all Done,
Canceled or Duplicate — or, naming none of those, three or more keys in its text, all
finished — and no open ticket named anywhere in it. Since migration 189 (SMD-5728)
a thought whose valid window has ended is demoted too, and one whose stated start
is still to come; an end still to come moves nothing, and a fact whose every
superseder states a start still to come ranks as current until one starts. Each
demoted hit says `↓ Ranked ×0.25 — completed` (or `canceled`, `duplicate`, `superseded`,
`expired`, `not started yet`, `references settled work (SMD-…)` with the deciding
keys; the structured reply's `demoted` carries the tokens `not_started` and
`references_settled`),
and the header says how many of the window were demoted, how many carry a
lifecycle and the latest sync among them — and, when the window held fewer
current matches than asked for, that one past it may have been missed (raise
`limit` below 25; above, the window is already capped at 100). A blocked or
unknown status does not demote a thought (superseded still does), and ties go
to the current one. An exact identifier hit on a settled thought is demoted
too: to look a finished ticket up by its key, leave the flag off. Since
migration 068 each candidate's lifecycle is a lookup in a table the thoughts
triggers keep current, so the server's role needs the capture group's grants on
`ob1_ticket_head` and `ob1_superseded_by`, and keeps the server group's SELECT
on `thought_sources` (a brain before 068 reads it; since 068 PostgreSQL 16 and
17 skip it, which is observed, not documented — `db/README.md`); without them,
or without 059, that search is refused naming the fix and every other search
runs.
The query log records such a search as arm `current`. It costs about half a
millisecond over an ordinary search at 10,000 thoughts and about one at
100,000, most of that the wider window it reads (`db/bench-hybrid.ts`; at 059
it read the whole brain per call, about 130 ms at 100,000). The ChatGPT `search` tool cannot take the parameter and never
demotes; `evals/eval-supersession.ts` records what the demotion finds higher
(the current version, the live ticket) and lower (the topical answer, a note
under a finished ticket, a finished ticket looked up by its key).

### What matters, opt-in (SMD-3668)

`search_thoughts` takes `priority_weight` (0–1, default 0) and `min_priority`
(0 none to 5 critical). With neither, the search ranks exactly as before, with no
window; its page's one priority read is the label's, below. With either, the
server asks the hybrid (or, under `prefer_current`, `search_thoughts_current`) for
the top min(100, 4 × limit), as `prefer_current`'s window is, and reads the
window's own thoughts' effective priority once (`effective_priority`, migration
122, SMD-3667); the label's read of the kept page's tickets follows, below:

- **A match's priority** is its own effective priority, as `docs/priority.md`
  decision 5 composes it:
  - A ticket's row reads as its ticket.
  - Any other thought takes its own counted level, else the highest counted on
    the open items opened from it (migration 125, SMD-4149), else one inherited
    from the ticket it is about (its metadata `ticket` or `issue`, else its
    standing subject). An inherited level is one less a hop, two hops at most,
    and counts only above unknown's 2. With no due time of its own, such a
    thought takes its open items' soonest, so a note whose open item is due
    tomorrow reads +2.
  - A level counts when a key the operator classified stated it. An
    unclassified or importer's key's statement is inferred, and not counted
    until SMD-3670.
  - A finished ticket's own row keeps its stated level: only its urgency and
    what it unblocks drop. It passes nothing down to a note under it. To rank
    finished work lower, add `prefer_current`.
  - So a note filed under an Urgent ticket reads High, and one under a High
    ticket stays unknown.
  - A ticket its text only mentions doesn't count: inheritance through mentions
    waits for SMD-3662's numbers ("Not decided here").
- **`priority_weight`** orders the window by (1 − weight) × relevance + weight ×
  priority. Relevance is a match's place in the window, (n − i) / n: the first is
  1 and the last 1/n. So the search's own order, ties and all, is what weighs,
  and a text match or a literal-only query's similarity order is kept too. Their
  fusion scores are 0, and a score over the top's would have left those rows to
  priority alone. Priority is the effective priority over the brain's
  `ob1_priority_span()` (migration 128, SMD-4194), the largest the default
  weights allow, 5.8 under them; a ranked search reads it with its window. That is a level (unknown counted as 2), plus up to 0.8 from
  urgency and what it unblocks, which order items of one level and never lift
  one past the next (migration 127, SMD-4177; 9 under 122's weights). Ties keep
  the window's order.
- **`min_priority`** keeps the matches whose priority is known (counted, read
  from their open items, or inherited from what they serve) and whose effective
  priority is at least the level. Since migration 127 the level decides it: a
  High due tomorrow (3.4) passes at high, not at urgent. An unknown priority
  never passes.
- **`weights`** (SMD-4193 PR 1) are this call's own, overriding the brain's
  defaults by name (`docs/priority.md`'s table: `overdue`, `soon`, `unknown` and
  the rest), checked as `effective_priority` checks them. They need
  `priority_weight` above 0 or `min_priority`; alone they are refused 400
  `REFUSED_WEIGHTS`. The window's read, the page's labels and the blend's scale
  take them: the scale is `ob1_priority_span(weights)` (migration 131), 9 under
  122's weights. A weight can make a term cross a level. An unknown name or a
  value out of range is refused 400 `REFUSED_INPUT` naming the weight, and cap
  below `unblocks_many_at` 400 `REFUSED_WEIGHTS`. The header names them and the
  scale.

Like `prefer_current`, it reorders the window and can surface no match past it.
The header says what it read, how many carry a known priority and, with a
floor, how many it kept. Under a weight, its notes on the order (a text
match's newest, a literal-only query's similarity) say priority ordered it. The
structured reply's `priority` carries the same.

A search with either set isn't logged, as one with `min_trust` isn't: the query
log has no column for them, and a replay would run it without. A brain short of
migration 122, or a server role granted before 116, fails a ranked search with a
hint naming the fix.

The ChatGPT `search` tool takes only its query, so it never ranks by priority.
`evals/eval-priority.ts` (SMD-3662) measures the weight before any default
changes. At its pre-registered 0.5 it doesn't clear the bar (2026-11-09,
`evals/README.md`). Its due time and level then sat on its open item, which
`effective_priority` didn't read. Measured again once it does (SMD-4149, the
same day), it still doesn't: top-1 on 2 of 7 and mean tau 0.327, where the bar
asks 5 and 0.502. The default stays 0.

**Each result's priority, a label (SMD-3668 PR 2).** `search`, `search_thoughts`,
`search_thoughts_keyword`, `list_thoughts` and `fetch` give each result its
`priority`: the known priorities of the result itself (a ticket's row as its
ticket, once) and of the tickets it is filed under or names, the first 50 (the
rest counted in `priorityNotRead`, with any past the read's reach). Known is a
counted or inherited level (a thought's from the ticket it is about, a ticket's
from its parent), as
the floor reads it; an unknown is no label. Each item carries its kind and key,
`self`, its effective priority, its `level` or `inheritedFrom`, its due time and
the urgency it adds, `overdue`, `unblocks`, `settled` and `waiting`, and over
REST its `terms`. The result itself comes first, then the rest by effective
priority; ten are named and `priorityMore` counts the rest. A settled item is
ordered by the level it keeps and said settled: whether work is finished is its
own fact, not a lower priority (`prefer_current` ranks by it), so a Done Critical
can come before an open High. Over MCP the three text tools print
`Priority: ticket SMD-2908 at 3.4 (high (3); +0.4 due by the end of …)`, each term
as the agenda says it, and their values keep the fields without the terms (a
term names the stating key). `search` and `fetch` start the title
`[priority: ticket SMD-2908 high (3), due …]` (two named) after any claimed
prefix, and carry the fields only where an item is prioritised, so every other
result keeps ChatGPT's shape. A mention is labelled though it never ranks: the
label shows what the result names, the rank what it is.

It is one read per call: the page's thoughts and tickets, 1000 items at most,
best-effort as the claims read is, and none for an empty page. A ticket's own
row is asked as its thought and by its key: whether 122 reads the thought as
that ticket rests on the raw metadata and the row's source, which the server
can't see, and the label shows the ticket once. A failed read
gives `priority: null`, said once per reply (`[priority not read]` in the compat
titles, beside a `priorityNote`). A ranked search makes two: its window read asks
the window's own thoughts alone, as before, and fails the search as before; its
label read then asks only the tickets of the page it keeps, reusing the window's
answers, best-effort. So a ticket only a dropped row names is never read.

**What it costs.** Every search, list and fetch pays the label read, and every
caller: the dashboard and plugins read the same operations and drop the field.
122 computes each item at read time, and a ticket with no stated level walks
its parents, so the cost follows the board, not the page's own query (about 3 ms
for 100 rows). With no priorities stored: about 3 ms for a 10-hit page, 14 ms
for a 100-row list page. On a seeded board (20,400 thoughts; 400 tickets with
parent and blocking links; 500 stated priorities, review pass 4): 20–30 ms for a
10-hit page, 135–167 ms for a 100-row page, 32–49 ms for a ranked search's two
reads. 122 left "a projection of unblocks and inheritance … only if the timing
asks for one"; this timing asks, and that projection is SMD-4150.

A `list_thoughts` page of 1,000 rows spends the read's reach of 1,000 items on
its rows' own thoughts: each row's own priority is labelled, and the tickets
the rows name are not read, counted in `priorityNotRead`.

Over MCP the structured value is compact: `kind` and `effective` always, `level`
whenever stated (None's 0 too), every other field only where it says something
(no null, false, or zero urgency or unblocks), and no `key` on a result's own
thought, which is its id. Over REST every field is there, with the terms.

**Unreviewed, a mark on a priority (SMD-3671 PR 3).** Each item a priority
label names carries `unreviewed`: sleep's pending stale finding on it (migration
142's `priority_findings`), a statement by the brain's own keys older than the
review's window, with nothing done on the item since, that no operator has
decided. It is `{findingId, statedAt, days, level, maker, windowDays}`: the
newest of the finding's statements — its `asserted_at`, so `days`, whole days
from it to the database's now, never overstates how long a statement has stood,
and its level and maker, as that statement need not be the one setting the
level shown (a source's counted High beside an agent's stale Low). Each is null
when the finding's statements, or any one's time, could not be read (the item is
still marked). `false` is none; `null` is not checked. A level read from an open
item or inherited carries its source's mark on `fromItem.unreviewed` and
`inheritedFrom.unreviewed`: the statement under review is the source's, and the
item itself is not said stale for it. The agenda's items and `plan_context`'s
board tickets carry it too, on their level's sources as well (`inheritedFrom`, a
parent ticket's, and `fromItem`).

Not checked is one of two things, kept apart: a read that failed (a brain before
142, a role without SELECT on the table, one log line naming why), said once a
reply; or a mark past the read's reach of 1000 items, named on its result in
`unreviewedUnchecked` (each `{kind, key}`, distinct items, and after
`plan_context`'s budget cuts a hit's list, those it still shows) and said as not
checked — on an agenda item or a board ticket too, in the same words.
`plan_context` reads its knowledge hits' marks in the knowledge's share of the
deadline and the board's, for the first 15 tickets it shows alone, in what is
left of it; out of time or failed, a note in the reply's `notes`
(`{note: "unreviewed_not_read", section, reason}`) says so, in that section's
words. The compact board value carries a ticket's sources' marks as it does the
ticket's.

Over MCP a marked item reads `…, medium (2) by "codex", stated 75 days ago,
unreviewed` (the maker's name quoted and cut, as a holder's is; `1 day`, `today`,
or no statement and no age when not read) in the
`Priority` line, the title and the agenda's and board's lines, a source's in
brackets after the source; the reply says once what it means. The compact value
carries `unreviewed` (no maker: a key's name rides the text) only where a mark is
present, never a null; a failed read is the value's top-level
`unreviewedRead: false`. `search` and `fetch` carry the meaning, or the failed
read, once in `unreviewedNote`, as `priorityNote`.

The reads a reply makes: `search`, `fetch` and the lists at most two — the first
of the keys the priority read asks, beside it, and a second only for what its
answer names that the first did not ask (a level's source, a ticket a row reads
as), none after a first that failed; the agenda one, its items and their sources
together; `plan_context` at most three — the knowledge's two, then the board's,
for the tickets and sources the knowledge's marks did not cover. By 142's
partial index of the pending, and never failing or nulling the priority.
It is a mark, never a weight: no order, rank or filter reads it, so a ranked
search, the agenda and the board order alike with it or without. It lags the
review, whose scan writes and moots findings at most every six hours, and with
sleep off nothing is marked. An operator's accept or reject
(`review_priority_finding`), or the scan mooting the finding, takes the mark
away.

**Override, a mark beside it (SMD-5390 PR 2).** The same read, in the same
statement, reads each item's pending `override` finding (migration 172: an
agent-tier key's newest statement at another level than the source's, which
wins, that no operator has decided), and every place that carries `unreviewed`
carries `override` beside it, the level's sources included: `{findingId, agents,
agentsUnread, newestUnread, source, foundAt}`, `agents` each differing agent's
`{maker, level}` in the evidence's order (oldest first), `agentsUnread` the
evidence's agent entries this server could not read (counted, never dropped),
`newestUnread` whether the last of them, the newest, was among those, `source`
the source's `{maker, level}` (null when not read). `false` is none; `null` is
not checked, for the same reasons and at the same time as `unreviewed`, so
`unreviewedUnchecked`, `unreviewedRead: false`, `unreviewed_not_read` and the
failed read's note speak for both. Over MCP a marked item reads `…, override
pending: "claude-code" says medium (2), the source's high (3) wins until an
operator decides (review_priority_finding)` (the newest agent, the last `agents`
lists, named and quoted, as the unreviewed mark names its newest statement; the
rest counted; nobody named, the agents counted alone, when the newest was not
read), after an unreviewed mark when both stand and joined to it by a comma, in
a source's brackets too (in an agenda or board line, one more of its bracketed
notes), and the reply says once what it means; the compact value carries
`override` without makers, only where present. A mark, never a weight: it moves
no place. It goes when the finding is accepted, rejected or mooted.

### Tickets that moved since a hit was written (migration 095)

Both searches label, and never rank lower, a hit naming a ticket whose status
type has moved since the hit was written (SMD-2540): `search_thoughts` prints
`⚠ Moved since written: SMD-2306 In Progress → Done; …` after the superseded
and demoted lines, every moved ticket by key, and lists them in each hit's
`moved` (`{ticket, was, now}` in status types; the REST answer carries each
status's name and type); `search` gives that result `moved`, in status types
over REST as well, and over MCP starts its title `[moved since written: …]` —
before the thought's own words, which could forge it at the end. A status prints as its type's word (Triage,
Backlog, Todo, In Progress, Done, Canceled, Duplicate), never the board's name: any write
key can write a ticket row's name, and it would print on other people's hits.
A hit's first 50 keys, in the order it mentions them, are read; the rest are
counted (`movedNotRead`; beside a move, `(+N more named past the first 50, not
checked)`). Written is
the session's end the hook's last line records, else the row's stored time,
and a ticket that already held its current type an hour later is the writer's
own move, not labelled — the reading `evals/eval-stated-status.ts` measured
(`server-portable/stated-status.ts`).
A superseded hit, a ticket row and a note filed under a ticket are not
checked: their `moved` is null, as is every hit naming a ticket on a brain
before 095; an empty one means checked and nothing moved. The inputs are one call to 095's
`ticket_status_inputs`, made only when a hit names a ticket; a brain before
095, or a role without `ob1_config`, labels nothing and searches as before.

There is no switch: the label never moves a rank or refuses a search. A wrong
label is a wrong reading of one ticket. Its status now is the ticket's head
(`SELECT head_id, status, status_type FROM ob1_ticket_head WHERE issue =
'SMD-…'`): a write key's ticket row with a later `linear_updated_at` takes
it (SMD-3047), so `delete_thought` that row, or `update_thought` it with
`metadata_patch: {"issue": null}` — an edit of its text alone leaves it the
head — and board-sync's own row is read again. A list step can read a count as a ticket
(`SMD-2306, 1006 summaries` names SMD-1006), labelled only if that ticket
exists and moved.

### Tickets someone holds (migration 115)

Every read that returns a thought — `search`, `search_thoughts`,
`search_thoughts_keyword`, `list_thoughts` and `fetch` — says who holds a
ticket it names (SMD-3599), so an answer to "what should we work on next"
sees held work before it calls `list_claims`. It is a prompt, not the check:
a released claim, a branch or PR with no claim, and a claim whose PR merged
are still AGENTS.md's to find ("Claim your work", step 1).

A result's `claimed` lists the unreleased work claims — live, and lapsed but
never released, which AGENTS.md reads as work that may be paused — on the
tickets its metadata files it under (a ticket row's `issue`, a note's
`ticket`) and the first 50 others its text mentions (the rest counted in
`claimedNotRead`): each claim's id, ticket, piece, holder, `ownKey` when the
holder is the caller's own key, label, times and `state`, the first ten
(`claimedMore` the rest). A live claim whose state is known also carries
`waiting` (SMD-4596, migration 158): its `state`, `work` (in work), `maintainer`
(waiting on the maintainer) or `parked`, and its `source`, `stamp` or `lease`
(read from the week's lease, not a stamp). The text says it in a few words
after the lease's end, `…, until …, waiting on the maintainer (by a stamp)` or
`(from its lease, not a stamp)`, and a title after `since …`. An unknown state,
a lapsed claim, and a state that could not be read add nothing. The label never
carries a stamp's note. The state is read in the claims' own statement, so the
label costs no read more. Over MCP `search_thoughts`, `search_thoughts_keyword`
and `list_thoughts` print `⚠ Claimed: SMD-3379 piece "PR 1b-2" by codex since
…, until … (claim …, label "…")` — `lapsed at …, never released` for a lapsed
one — the piece and label quoted on one line as the holder's own words, and
once per reply that shows one, the same fixed key to reading it: yours when its
id is in your `.work-claims/` or your task names it (a subagent tells its caller
rather than renew it), any other live claim holds its work, any other lapsed one
may be paused unless its PR merged or closed; their structured values keep ids,
tickets, holders, states and times. `search` and
`fetch` start the title `[claimed: SMD-3379 (a piece) by codex, since …]`
after any moved prefix — the first two, never the piece or the label — and
their JSON, the ChatGPT shape, carries the fields only beside a claimed ticket
(the tickets not read with them, as `movedNotRead` rides beside a move), label
included, and `claimed: null` on every result when the read failed. Unlike
`moved`, a ticket row and a superseded thought are labelled too: who holds a
ticket is a fact about now. The claims are one read of `work_claims`'
unreleased rows (115's partial index) per page, made only when a result names
a ticket; a brain before 115, a server role without the claims grant, or a
read that fails, gives `claimed: null`, which the text tools say in a line and
`search`'s and `fetch`'s titles mark `[claims not read]` beside a
`claimsNote`, and the read goes on.
Like `moved`, it never moves a rank.

### The version a result was read at (SMD-3900 PR 2)

`search_thoughts`, `list_thoughts` and `fetch` give each result its `version`,
the version it was read at, so a client can hold it and give it to `revalidate`
before a consequential step: `fingerprint` (the content fingerprint, the stored
key, else the text's), `seq` (the seq of the newest event in its audit log, null
where the log holds none) and `auditUnread` (true where the server's role may
not read the audit log: then every seq is null, and given whole, `revalidate`
compares the fingerprint alone). It is the version `validity` reads (165), from
one read a page after the page's own, and only for a row whose text and metadata are still
what the page returned: a row whose text or metadata moved between the two reads
carries `version: null`, as does every result when the read fails (the log says
why, once a reason), so a client never holds the version of a text or metadata
it did not read. A row written between them and back carries the newer seq,
still the version of what it shows. A row whose metadata holds a number
JavaScript cannot hold exactly (an integer past 2^53, a decimal past a double's
precision, one past its range), or whose stored key is not 64 hex digits,
carries none at every read; `revalidate` then checks it by id alone. Over MCP
the text says `Version: fingerprint <64 hex digits>, seq <n>` under the id
(after the `By:` line in `list_thoughts`), and the structured value carries the
field. `plan_context`'s hits carry none (SMD-5233), nor do `search` and
`search_thoughts_keyword`'s: the maintainer named these three reads
(2026-12-18). It never moves a rank.

### The valid window on each result (SMD-2011 PR 2a)

`search_thoughts`, `search_thoughts_keyword`, `list_thoughts` and `fetch` give
each result its `window`, migration 183's reading of the valid window 179 put
on the row: `from` (its stated start, else when it was captured; null where none is
stated and it ended before that), `until`
(when it stopped holding, null while open; where a pointer closed it, never
before `from`) and `closedBy` (the thought it closed at: the earliest-starting
thought whose pointer names it, ties by the lower id, where `supersededBy`
names the newest; null while open). A closed window is a label: the thought is
returned all the same, and the default search ranks nothing by it; under
`prefer_current`, and in `plan_context`, one that has ended ranks lower, as does
one whose stated start is still to come (189, SMD-5728). Over MCP a closed window adds
`⚠ Expired <when> — closed by <id>` after the Superseded line (`⚠ Valid until`
where the end is still to come), or `— the end its writer stated` where that is
what closed it (187); a stated start still to come adds `⚠ Valid from <when>`.
`fetch`'s title carries `[expired <when>]`, `[valid until <when>]` or
`[valid from <when>]` (`, until <when>` after it where it also ends) after its
other marks.
All four carry `supersededBy` beside it, the newest thought whose pointer
names it, read from the pointers and so not waiting for the window pass:
`search_thoughts`, `list_thoughts` and `search_thoughts_keyword` give it on
every result (null where none does), with a `⚠ Superseded by a newer thought`
line over MCP; `fetch` only on a superseded thought, its title then saying
`[superseded by <id>]` before the settled mark (SMD-5664). A read of the
pointers that fails gives none, and nothing says so (SMD-4639).
The window closes at sleep's next window pass after a pointer is set, not with
the write, so a thought superseded since reads an open window until then; one
whose pointers were cleared reads a closed window with no `closedBy`, and the
line says no thought names it (where a pointer was cleared, the next pass
reopens it; an end written by hand is never queued, and stays). With sleep off
no pointer closes a window; a stated end (187, below) closes one with the write.
One read a page, after the page's own (`ob1_windows_of`,
whose rule `validity` writes out); where it fails every result carries
`window: null` and the log says why, once a reason (a result whose thought
went between the two reads carries it too), and over MCP the page says
windows were not read (`[window not read]` in `fetch`'s title).
`plan_context`'s hits carry it too, with the same lines over MCP, where the
compact value gives `window` only where it says something: it ended, or an end
or a stated start is still to come (null when not read). `search`, which keeps
ChatGPT's shape, gives a result its `window` in those cases alone and its title
the marks `fetch`'s has, and `supersededBy` with `[superseded by <id>]` where a
newer thought supersedes it (SMD-5728). The operator GUI's lists and its page
for one thought say both. What a window says at an instant is one rule
(`window-words.ts`). `validity` carries the same window beside the validity
state, moving none.

### valid_now and valid_at (SMD-2011 PR 2b)

`search_thoughts` and `list_thoughts` take `valid_at`, a time (ISO-8601
with its zone, or a date read as UTC midnight; a clock with no zone, or a
zone's abbreviation, is refused), and `valid_now` (default false). They read
each result's valid window at that instant, in valid time: a thought holds
then when its window had begun (`from` at or before it; an undated thought is
taken to have begun) and had not ended (`until` after it, or open). A window
of no length holds at no instant. A time is read to the millisecond, and a
bound with microseconds (a capture's `now()` carries them) is read, and
labelled, rounded up to the next millisecond: the first at which the window
holds, or no longer holds. So each instant is judged as the stored row would
judge it.

- `valid_at` alone keeps every result and marks each: `notValidAt` true for
  one that did not hold then (over MCP a `⚠ Not valid at <time>` line), false
  for the rest. The reply's `validAt` gives `{at, read, notValidAt}`: the
  instant, how many results it judged, how many it marked.
- `valid_now` leaves out what did not hold, at `valid_at`'s time or, without
  one, now, and counts it: `validAt` gives `{at, read, hidden}`. On
  `search_thoughts` it reads a window of min(100, 4 × limit) hits, as the
  eligible mode does, so the page it keeps is full where the window holds
  enough, and `validAt.window` gives the window's size; on `list_thoughts`
  each page leaves them out, so a page may hold fewer than `limit`, or none,
  while its cursor walks on. With `eligible` as well, the window is judged
  first and the eligible rule judges what held; `leftOut` counts what that
  rule left out.

Over MCP a marked result says which side of its window the instant fell on,
a result that held says so (its `⚠ Superseded` and `⚠ Expired` lines say what
holds now), and a result whose pointer says superseded while its window is
still open says the window pass has not closed it yet.

A call that asks for either gets it or an error, never a page judged by
nothing: a brain before migration 183, or one whose `ob1_windows_of` is closed
to the server's role, answers an error. The window lags its pointer until
sleep's window pass runs, so a thought superseded since holds until then; and
this is valid time, not what the brain had learned by a time, which is
`db/fold.ts --as-of` (docs/event-log-as-truth.md, "Time").

### The eligible mode (SMD-3900 PR 3)

`search_thoughts` and `list_thoughts` take `eligible` (default false).
Under it each result is judged by the rule `revalidate` applies, over the
validity read (165), taken in calls of at most 100 ids: a result is fit to act on
where its validity reads unchallenged or supported, its freshness current, legacy
or none, and no axis unknown (`docs/claim-validity.md`, "What is fit to act on").

- **`search_thoughts`** reads a window of min(100, 4 × limit) hits, as
  `prefer_current` and the priority ranking do. It leaves out what the rule
  leaves out before the ranking and the cut to `limit`, so the page stays full
  where the window holds enough fit thoughts, and answers `leftOut`: `read`
  (the window), `kept` (the window's fit, of which the page shows the first
  `limit`), `total` (left out) and `reasons`, each reason with how many it held
  for (a thought with two reasons counted under each). The priority ranking
  reads the whole window's priorities and orders the fit, so its `read` and
  `known` are the window's. A search under the mode is not logged, as a ranked
  one is not: a replay would run it without the rule. A literal-only answer, the
  provider away, is judged the same and says it is literal-only.
- **`list_thoughts`** leaves out of each page what the rule leaves out, with the
  page's `leftOut`. The cursor is the page's as read, so a walk goes on past the
  thoughts it left out: a page may hold fewer than `limit`, or none, and still
  give a cursor.
- **`fetch`** takes no mode, nor does `search`: they keep ChatGPT's exact input
  shapes, `{id}` and `{query}` (the maintainer, 2026-12-21).
  `search_thoughts_keyword` takes no mode either. `revalidate` gives any
  thought's verdict.

Over MCP a page says `Eligible mode: only thoughts fit to act on; N of the M read
left out (<reason> <count>, …); a higher limit does not bring those back.` at
its head, and the value carries `leftOut`. A refusal of the validity read is a
fault, never a page filtered by nothing. Without `eligible` none of this runs
and no field of it is given: labels stay the default read. The agent-memory
plugin's recall passes the mode on as `scope.eligible`.

## Steps

### 1. Install

```bash
bun install
```

Every suite that drives an MCP server (all but `test-rest.ts`, `test-thoughts.ts`,
`test-jobs.ts`, `test-store-sql.ts` and `test-preflight.ts`) loads `../mcp-server/` and
`../rest-client/` too, so run `bun install` in each of those as well. This directory's `bunfig.toml` turns Bun's
auto-install off, so without them the import fails, naming the package, rather than
Bun fetching it (SMD-2978).

`hono` and `zod` are pinned to the exact versions `../integrations/package.json`
installs for the vendored servers, and `integrations/test-auth.ts` fails if they
drift. That install has no MCP package, the vendored servers importing none
since SMD-3747; this directory's has the v2 scoped packages. **If you bump a
shared package, bump it in `package.json` here, `../integrations/package.json`
and `../mcp-server/package.json` in the same commit.**

### 2. Run it

The brain deploys as the compose stack (SMD-2282's decision 6): the REST core
is its `api` service, built from `Dockerfile` (the image's default command), and
[`SETUP.md`](../SETUP.md) and [`deploy/README.md`](../deploy/README.md) bring it
up. `bun api.ts` serves it on `PORT` (default 8000).

### 3. Provide configuration

Required in every environment:

```
MCP_ACCESS_KEYS              name:scope:sha256 entries, scope read | write | capture | forward (no caller's; SMD-2284) | run (no caller's: n8n's, one for each plugin whose workflows provisioning loads; SMD-5501) | coordinate (no caller's: the coordinator's, read at its report of a run's end alone, and needed by no stack until the coordinator dispatches runs; SMD-5501) — bun keygen.ts mints one (or the legacy MCP_ACCESS_KEY, one raw key, write scope)
DATABASE_URL                 the brain's postgres:// connection string — the SQL store, the default
OPENROUTER_API_KEY           embeddings, and metadata extraction unless OB1_CHAT_BASE_URL gives chat its own endpoint — then OB1_CHAT_API_KEY (neither needed for a local endpoint)
```

`DATABASE_URL` alone is the connection string. A `postgres://` `SUPABASE_URL`
was read in its place while it was unset, so a box that also ran a vendored
server on the SQL shim could set one name for both; the alias went with the
shim (SMD-3216, SMD-4739 part 2).

Optional: `OPEN_BRAIN_CITATION_BASE_URL`, `PORT`, `OB1_LISTEN_HOST` (compose never forwards it; for a server run outside the stack: the one IP address to listen on, such as `127.0.0.1`; unset, every address — `::` is every address too, `0.0.0.0` every IPv4 address; a value that is no IP address, a link-local IPv6 one (it needs an interface the setting does not take), or one the host's interfaces do not list, stops the server at start with exit 2, in words, without printing the value; SMD-3323), and on Bun `OB1_STOP_GRACE` (the platform's grace period for a stop, in whole seconds with no unit; default 10 — see Caveats), `OB1_VECTOR_MEND_INTERVAL` (seconds between the vector mender's ticks, 1 to 86400; default 60, `0` or `off` for none — see "The vector mender" above), `OB1_RUN_RETENTION_DAYS` (whole days the REST core keeps a closed run's row, 1 to 3650; default 7: its run sweep, `core/run-sweep.ts`, closes each run of a plugin workflow that nothing else closed, at its deadline, and deletes a closed run's row this long after, and a value it cannot read deletes nothing, which the server says at start; SMD-5501, `docs/brain-coordinator.md`) and `OB1_PROVIDER_REPROBE_INTERVAL` (seconds between re-probes of a local embedding provider that does not answer, 1 to 3600; default 15, `0` or `off` for the start's probe alone — see "serving degraded" above).

On a container these are ordinary environment variables.

### 4. Apply the migrations

`../db/migrations/004_upsert_thought_with_embedding.sql` is still required for
the atomic capture path: the store writes content, metadata and vector in one
`upsert_thought` call and has no two-step fallback (that was the retired
PostgREST store's).

The schema is the migrator's. In the compose stack its `migrate` service runs
`db/migrate.ts` on every `up`, before the servers start (`db/README.md`).
Preflight probes `match_thoughts` on every start and warns while a body from
before 014 is in place, one that filters metadata *after* choosing its
candidates and so returns fewer rows than match. A schema applied without the
migrator takes `--reapply` once; a plain run there is refused (`db/README.md`
§4, SMD-3425).

Upgrade every checkout that runs against the brain — this server, `db/*.ts`, a
second workstation — together with the migrations. A signature-changing
migration leaves an older checkout's preflight refusing the newer brain with a
misleading message (it looks for a form the migration dropped) — 032 today, and
the same shape at 020 and 021 — and, for 032, its `reembed.ts` sending you to
`--reapply` and that older `--reapply` re-creating the dropped form beside the
current one, after which every shorter call is `function is not unique` until a
current checkout re-applies. The compose stack is in lockstep by construction; a hand-run server
is not (FORK.md change 60;
SMD-1451 is the migrator refusing it).

## What this brain is: `brain_info` and a keyed `/health`

An agent or an operator can ask a running brain what it is (SMD-2041). The
**`brain_info`** tool (read scope — a read or a write key sees it, a capture-only
key does not) answers a short table:

```
Version:         1.5.0 (release range 073–076; this tree adds 077–079, unreleased)
Commit:          8ba58db5…
Store:           sql · tier stable
Embedding:       qwen3-embedding:4b @ 1024
Postgres:        16.15 (Debian 16.15-1.pgdg12+2) · pgvector 0.8.6 (schema public)
Schema version:  1.5.0
Migrations:      079 applied — this server's tree ends at 079 (current: the ledger's highest is the tree's last)
Brain embedding: qwen3-embedding:4b @ 1024
Rows:            373 thoughts · 1,204 audit events · 90 chunks · 512 entities
Database size:   45.2 MB
Board sync:      2026-10-05T16:57:19.368Z
Relations:       14 standing (9 related, 4 evolves, 1 duplicate; 11 pair two tickets the board does not link)
Proposals:       6 pending (the oldest judged 3 d ago; 4 pair two tickets the board does not link); 2 stale
Settled parts:   3 pending, the oldest judged 2 d ago — the list_settled_parts tool, or cd db && bun consolidate.ts --url $DATABASE_URL --parts, shows each with its two quotes
Threads:         41 (127 thoughts in them), every one linked
Findings:        8 posted in 6 comment(s): 3 accepted, 1 rejected, 1 unanswered after 30 d, 2 open, 1 withdrawn — acceptance 60% (3 of 5: accepted over accepted, rejected and unanswered), median 4 d to an answer
Workers:         board-sync alive (last stamped 2 min ago, every 300 s)
HNSW:            thought_chunks_embedding_idx on thought_chunks (m 16, ef_construction 64); …
```

What the judgements mean. `ledgerStatus` compares one number: the ledger's
highest migration against the last file of the tree this server was built from.
`current` says they are equal — not that every file below it was applied as
written: a skipped, renumbered or edited migration is what `migrate.ts --dry-run`
lists, file by file (SMD-2069 compares the two lists). Between release cuts the
version stays the last cut's; `unreleased` names the migrations this tree adds
past its range. The audit count is the event log's size — every capture, edit and
delete, deleted thoughts' included, and since migration 162 every statement of a
thought's entity mentions by a caller (SMD-3339) — not a count of thoughts. `Database size` is
the whole database's. The server's embedding and the brain's are printed side by
side without a verdict (preflight's embedding rows judge them; SMD-2071).
`Board sync` is the board-sync watermark (SMD-2261): the newest Linear
`updatedAt` any thought carries in `metadata.linear_updated_at`, which
`db/sync-linear.ts` writes, in UTC. It reads `none — no thought carries a usable
Linear watermark` when none counts (a malformed value, or one more than an hour
past the database's clock, is passed over), and `?` when the read did not answer
(named in `Not read`). It is a
high-water mark — the newest board move the brain reflects, not proof it reflects
every one before it — and a quiet board leaves it old on a current brain.
`tier.ts --compare` diffs it between two brains. `Workers` is each long-running
worker's heartbeat (SMD-2261): alive, running a pass, stopped, or stale past
three of its intervals, with the last pass's outcome and a tripped malformed
alarm; preflight's `workers` row warns on the same and names the restart
(`db/README.md`, "Long-running workers report their liveness").
`Threads` (SMD-3306 PR 7a-2c) is the work threads' census: the threads (subject keys two thoughts or more hold), the
thoughts in them (a thought with a set of subjects, migration 130, counted in each of its threads), and whether every
thread's standing edges (migration 120) are the ones its thoughts want, compared edge by edge. A key whose edges differ
is a thread the upgrade to 120 has not linked yet, a gap a delete left, or a raw write's; a key no thought holds that
still carries edges is counted beside it. The row names the run that links either,
`cd db && bun threads.ts --url <the owner's connection string>`. The census is bounded and exact: the first 10,000
standing subjects and thread edges in key order, a key the bound cuts left out; a `phrase:` key sorts before `pr:`,
`ticket:` and `version:`, so on a brain past the bound the phrases are read first. Past the bound its counts are of the
keys before the first cut, and it says so and how many subject keys that was; `threads.ts --status` reads every key,
counts those that differ and names the first ten. It names no key here, since a phrase key is the judge model's words.
`not counted` before migration 120, and past the bound when no key was read (the first key in key order alone passes
it) or no thread was (each key read held by one thought); preflight warns then. Preflight's `threads` row reads the
same census and warns, never fails, on a key that differs.
`Proposals` and `Relations` are what consolidation found (SMD-2680), so a sleep
pass's findings show without a query. `Proposals` is the queue a reviewer works:
how many are pending, how long ago the oldest was judged (a pass that re-judges
a stale proposal restarts it), how many pair two tickets the board does not link
— filed under two different tickets, `metadata.ticket` else `metadata.issue`,
with no active Linear link between them now (079's `child_of`, `blocks`,
`blocked_by`, `relates_to`, 169's `parent_of`, and a `duplicate_of` either way),
so a link made after a verdict takes the pair out; not counted before 079 — and
the stale ones; `none pending` when there is none.
`consolidate.ts --accept`/`--reject` and the `review_supersession_proposal` tool decide
them (SMD-3338); `consolidate.ts --list` and the `list_supersession_proposals` tool list
them — each accepted or rejected row with who decided it (114's columns, read by the
page's ids; on a brain short of 114 a line says it records none, SMD-3338),
one pass's alone with `--key` or `judge_key`, the pass key each proposal names
(109), a page at a time with `--after` (pages of 50) or `after` (up to 200), the
cursor the page before ended with, under the filters it was made with (110) —
and preflight's `proposals` row warns once the oldest has waited past
`OB1_PROPOSALS_WARN_DAYS` (7). `Relations` is the judged relations standing
(084) by word, with their board pairs counted the same way; nothing waits on
one, so nothing warns (`consolidate.ts --list relations` shows them); `none
standing` when there is none, `none — migration 084 is not applied` before 084.
Since 102 the pairs judged distinct follow, `; N pairs judged distinct`: near
neighbours the judge called unrelated, kept apart (SMD-3117) — not in the
relations' count, never a board pair, and not said when there is none.
A board count counts rows — proposals, relation facets — not distinct pairs of
tickets: five proposals between two tickets' thoughts count five, and a pair
can be in both counts; `board pairs ?` says the count was not read. Each reads `?` when its read did not
answer and `no table` before its table's migration.
The **settled parts** a decide-mode pass records (SMD-4446) have a listing of
their own: the `list_settled_parts` tool, `GET /v1/settled-parts`,
`consolidate.ts --parts` and the GUI's Settled parts page (`dashboard/README.md`),
one read (`part-listing.ts`, migration 163). Each part
is shown with its two quotes in their thoughts' texts as they stand, between
`«` and `»`; a side whose text has moved since the part was judged says so (an
edit of capitals or spacing alone moves no text: the listing tells a move by
the thought's fingerprint, which folds both), an ingested side
carries the outside-text notice before its text, a side another thought
supersedes names it, a quote that a text edited since no longer holds as whole
words is said gone (a text that has not moved is not judged again), and the
whole-thought proposal on the same pair is named, one the pass itself settled
as the pass's, with the settle's note. REST's answer carries each quote with its context
and whether the text goes on beyond it; the tool's value
carries ids, words and flags, and its text the rest. Of a decided part the
value also says who decided it and with what note (the maintainer's word of
2026-12-15: it gave the decision's time, which a later decision passes back,
and neither of those): `reviewer.name`, the key's name where it is one with no
space, and `reviewNote`, on one line and cut as the text's `note:` line cuts
it. The note is the one sentence the value of a tool that answers in prose
carries beside the reply's text. Oldest judged first, by
`status` and `judge_key` (the GUI's page filters by status alone), with a cursor
of its own. `review_settled_part` decides one ("Deciding a settled part", below).
An accepted part shows on its thought when it is fetched, and the search and list pages mark it ("Settled parts on a thought", below).
`Settled parts` is their queue, as stored (SMD-4446 PR 3a-3): how many are
pending, how long ago the oldest pending one was judged, the stale ones, and
where each is shown; `none pending` when there is none, `no table — migration
151 makes it; …` where no table stands, whatever the ledger says (the row
names preflight's, which is where the ledger is asked whether 151 is
recorded), and `?` when its read did not answer. A pending
part whose text has moved since it was judged counts as pending here:
`consolidate.ts --status` and preflight's `lineage` row say which parts wait
for the pass, and for what. Preflight's `settled parts` row says the queue in
the same words. It never warns for a queue. It warns for a read that did not
answer, with that read's own remedy: the server group's grant, or for a
timeout the count (`consolidate.ts --status`) and the wait for a lock, a lock
alone where the read's error was a lock's timeout (its SQLSTATE, 55P03, not
the message's words). It skips before 151. And it **fails**, which
stops a start, where `settled_parts` is missing from `public` though the
ledger records 151: every read and write of a settled part faults there. Its
remedy leads with putting the table back: where it still stands under
another name or in another schema, rename it or move it back and run nothing
more, since the migrator's re-run beside it makes a new, empty table. Beside
a renamed table that one lacks the old one's indexes, and every part's write
fails; beside a table in another schema it is whole, this row then reads ok
over it, and the parts stay where they are (review pass 6, run on PostgreSQL
16: the remedy named the rename alone). Where it stands under no name and in
no schema, the re-run. Where the role cannot read the ledger the same state
is a warning whose remedy gives all three: the table put back, else the file
applied, else the re-run (review passes 3 and 4). A question to the catalog that fails is a warning
with its message, and a table made between the run's two reads of it is a
warning to run again (review pass 5).
`Findings` is what became of the findings board-sync posted to the board
(SMD-2681's `board_findings_posted`, SMD-2682), one per ticket pair and word
this brain posted: accepted (its proposal accepted, or the board linking the
pair since — any active Linear link either way, `duplicate_of` included),
rejected (a person rejected one of its proposals, none pending or waiting on a
re-judge — a link since does not undo that no), withdrawn (its proposals gone, or settled by
the consolidation pass's own re-judge, or a relation the judge stopped saying,
within the window), open (a proposal pending, or stale and not settled since it
was last asserted, or a relation standing), or unanswered once open past 30 days
from the post — a finding the judge takes
back after that stays unanswered, and one deleted with its thought, which
leaves no time, is unanswered once its comment is past the window. What the
judge last asserted decides (SMD-2913): the pass's settles are kept across 067's
reopen (migration 091), so a finding taken back within the window stays
withdrawn when a text move reopens it; a re-judge that finds the conflict again,
or a relation said again, makes it open once more — unanswered at once when the
post is past the window. The row reads `? (migration
091 is not applied)` on a brain without it. The rate is
accepted over accepted, rejected and unanswered — an unanswered finding counts
against it; withdrawn and open are left out — and the median is from the post to the first link since or the
review. A link Linear made before the comment but board-sync brought in after
it (a `--full` pass) counts as an answer: the brain cannot tell the two. Rows
another poster's marker settled are counted apart, never in the rate. A stats
read, as `Relations`; `no table — migration 087 is not applied` before 087.
`db/board-findings.ts --report` lists the same rows one by one.

**`GET /health` with a read or write key** (the `x-brain-key` header, a bearer
token or `?key=`) answers the same record as JSON — `version`, `releaseRange`,
`unreleased`, `latestMigration`, `commit`, `store`, `tier`, `embedding`,
`ledgerStatus` (`current` | `behind` | `ahead` | `null`) and `database`, which carries the
database's facts (the ledger as `{ present, readable }`, not its names; the
watermark as `boardSync`, an ISO instant or null; the long-running workers'
heartbeats as `workers`, `{ heartbeats, ignored }`, SMD-2261; the queue as
`proposals`, `{ pending, stale, oldestPendingS, boardPairs }`, and the standing
relations as `relations`, `{ related, evolves, duplicate, distinct, boardPairs }` (`distinct` since SMD-3117: the pairs judged apart, outside the three and the board pairs); what
became of the findings posted as `findings`, `{ posted, comments, found,
accepted, rejected, withdrawn, open, unanswered, windowDays, medianAnswerS }`,
SMD-2682; the settled parts' queue as `settledParts`, `{ pending, stale, oldestPendingS }`, null before 151,
SMD-4446; the work threads' census as `threads`, `{ threads, thoughts, standing, whole, unlinked,
orphaned, keys, complete }` — counts of the keys before the census's first cut, `keys` of them subject keys,
`complete` false when it stopped at its bound, null before 120 — SMD-3306 PR 7a-2c; each null when not read or absent; each `boardPairs` is a read of its own, last,
null with `proposals.boardPairs` or `relations.boardPairs` in `unread` when it
did not answer, null with no entry before 079 (or when its field was not read),
and 0, not read, when there is nothing to count, SMD-2680) or
`{ "error": … }` when it cannot answer. Beside the record, `oauth` is the
server's own view of its public origin (SMD-2382): `{ configured, origin,
advertised }`, which `deploy/smoke.sh` compares with what reaches it. It answers within 2.5 s
(`HEALTH_DEADLINE_MS`) whatever the database does — still a 200, since the
process is serving. A database that refuses at once is `database.error`; one
that never answers (a dropped route) leaves the agent registry unanswered too,
and the body is then the literal `ok`, as for a key the server cannot vouch for
(below); tables locked by a migration cost their lock waits — one per table:
once a read of one table alone is refused its lock (on the table or one of its
indexes), a later read that touches it is named in `unread` as not tried rather
than waiting again. The
read is one transaction whose statements are capped at 800 ms and whose lock
waits at 300 ms (never above a stricter setting the role already has), a read
that does not answer is named in `unread` with its reason (`refused`,
`timeout`, `deadline`, `invisible`, `error`), its message's first line and,
where its own error carried one, its `sqlstate` (a read not tried behind a
refused lock carries that lock's, 55P03), the facts read by the deadline
are kept, and a database whose catalog has not answered by then is
`database.error`. Concurrent probes share one read, and requests of one key share
one agent-registry lookup (at /health and the MCP route alike), so a burst during
a migration holds one connection for the read and one per distinct key. On
the SQL store each of the lookup's lock waits is capped at 250 ms (a ceiling;
a table lock ends the lookup at its first wait), and a lookup that times out
is retried for up to 2 s, 250 ms apart with no connection held — a brief
migration lock is waited out, as before the cap — after which the key is
**busy**: the MCP route refuses it with JSON-RPC error `-32003` ("retry in a
few seconds"), since the registry could still say revoked. More cold keys
than the pool holds queue for it, in rounds of about the cap. A
revocation this process has already read stands through any failure until
the registry answers that the key is not revoked (SMD-2072). Since migration
054 a key used in the last five minutes and presenting its recorded scope
writes nothing, so a transaction holding its row no longer makes it wait,
and a serialization failure (40001, under a REPEATABLE READ or SERIALIZABLE
default) is retried like a lock timeout (SMD-2090). A lock on
`ob1_agents` stalls every write regardless: 046's audit trigger reads a
writer's kind there. Without a key, with a wrong
or capture-only key, with a revoked one or a busy one — or while the agent registry has
not answered by the deadline, since it could still say revoked — the body is
the literal `ok`, so nothing about the deployment reaches an unauthenticated
probe; a `HEAD`, keyed or not, is the bodiless `ok` and reads nothing. Point a
platform's liveness probe at the keyless form. `deploy/smoke.sh`'s check 10
reads the keyed body.

Where each fact comes from: the version, its release range and the tree's last
migration are generated into `version.ts` by `scripts/gen-version.ts` (the
image carries no `db/migrations/` for the server to read; check-consistency's 17e round-trips the file, and in a
checkout preflight's `version module` row compares it with `db/migrations/`, so
rerun the script after adding a migration). The commit is the image's
`OB1_GIT_SHA` build arg (`deploy/README.md`), `unknown` when unset. The database's
half is `brain-info.ts`'s `readDatabaseFacts`, the same read preflight's
`vector extension`, `migration ledger` and `schema version` rows make, so the gate
and the tool cannot disagree (preflight skips the counts and size, which it does
not use). Each read that a role or a lock can refuse has a savepoint of its own:
a role without `SELECT` on, say, `ob1_entities` or `schema_migrations` gets that
field as unread, named on a `Not read:` line, and the rest still answers; a table
that exists where the role cannot resolve it (off its search path, or no USAGE on
its schema) is `invisible`, never "no table". The tool's statements are capped at
5 s and its whole read at 15 s.

## Other read surfaces

Beside `brain_info`, the read scope carries a few keyed, read-only tools a client
discovers through `tools/list` (a capture-only key sees none of them):

- **`list_thought_ids`** (SMD-2244) — the corpus's thought ids, id-only, keyset-paged,
  with a first-page md5 digest, for a cheap cross-brain id-set diff.
- **`list_thoughts`**, a page at a time (SMD-2995) — `sort` newest (the default) or
  oldest, and `after`, the cursor the previous page ended with, keyset on
  `(created_at, id)` in `thoughts_created_at_idx`'s order (undated first, newest
  first). The cursor holds the sort it was made under and Postgres's own text of the
  last `created_at`, so a walk sees each thought there when it began once, to the
  microsecond (newest first, one captured meanwhile is not among them; oldest first,
  it comes at the end); a cursor of the other sort, or none of this tool's, is
  `REFUSED_CURSOR` (an empty one too). The reply's `cursor` is null when no more follow.
- **`list_logged_searches`** (SMD-2245) — the `query_log` search rows (query, arm,
  arguments), most recent first and `since`-windowed, for a log-sourced replay.
  The key's agent id decides whose rows (SMD-5056): a key the registry
  classifies `operator` lists every key's, any other only those logged under its
  own, and the page's `keys` (`every` or `own`) says which. With the registry
  unable to give the agent id, the read is refused `LOGGED_SEARCHES_UNATTRIBUTED`.
- **`worker_status`** (SMD-2131) — the background-work queues over
  `thought_work_claims`, one row per `work_type`: pending / claimed (in flight,
  INCLUDING stale) / succeeded / failed, how many thoughts are unpooled, the corpus
  total, the stale-lease count with its oldest lease's time and holder, and whether the
  pool is the active one (`ob1_config.entity_extraction_key`, the subject pool's
  `subject_pool_key` (113), or `reembed:<model>@<dim>`; `null` for consolidate). For
  the subject pool, once its pooling has finished, unpooled counts the thoughts that
  had a current subject when it was named, which are no backlog. Read-only.
- **`task_status`** (SMD-3476 PR 3; REST `GET /v1/status`) — the status surface
  (docs/brain-coordinator.md row 13): each of the brain's background tasks in one
  word, from the heartbeat rows. The coordinator first, from its own row
  (`heartbeat:coordinator`: the passes `OB1_PASSES` asks for and each child's state),
  then the passes it runs, then any other long-running worker (a re-embed follower
  run by hand), then the import runner (`heartbeat:orchestration-runner`, the
  `orchestration` profile's service, SMD-3476 PR 3b: running the pipelines it
  names or idle, with how its last run ended). Each task's `state` is `running`,
  `idle`, `starting`, `restarting`, `refused`, `failed`, `stale`, `stopped` or
  `missing` — the coordinator started it
  and it has written no heartbeat — with `words` saying the same as preflight and
  `brain_info` do, `coordinated`, and its row's `at`/`ageS`. A live coordinator speaks
  for its children (a guard's hold, a wait for the next try, a stop); a child it runs
  is read from its own row when that row was stamped since the child's start; any
  other row is read alone. `brain-info.ts`'s one function, `taskStates`, builds
  it, and `brain_info` and preflight read the same. Read-only.

`worker_status` also has a keyed **`GET /worker-status`** — the same authentication as
`/health` (a read or write key gets the JSON array, a capture/wrong/no/revoked key or a
`HEAD` gets the bodiless `ok`), so an operator can read the queues with a `curl` the way
they read `/health`. It is a parallel route, deliberately kept out of the `/health`
BrainInfo body: the queue read is SQL-only and stays off the health path's identity
budget and its both-backend contract.

## Work threads (SMD-3306)

A work thread is the thoughts holding one subject (migration 111's `subject` facet): a ticket (`ticket:SMD-3306`), a
pull request (`pr:12`), a version (`version:v2.0.0`) or a phrase (`phrase:<lower-case words>`). They are in the order
they were captured: `created_at`, ties by id, an undated thought last. Migration 120 keeps an `evolves` edge between
each two consecutive members. The reads below find a thread from its standing subjects instead, so a thread reads
whole before `db/threads.ts` has linked it.

- **`thread`** (read scope; REST `GET /v1/thread`) takes exactly one of `key` or `id`.
  - `key` reads that subject's thread from its start, read as the extractor writes keys: `ticket:` and its id in any
    case; a ticket alone (`smd-3306`) when its team is one a text means as a ticket (not `PR-12` or `UTF-8`; a ticket
    filed under such a team is read with `ticket:` before it, `ticket:ES-5`); `pr:` and `version:` in any case, their
    numbers without leading zeros.
  - `id` reads each thread the thought stands in, around it: up to half the page before it, then it and those after,
    its `place` marked.
  - **Paging.** `limit` thoughts a page, 1–100, default 20. A thread with more carries a `cursor`, which is passed back
    as `after` with the same key.
  - **Each member** carries its id, title, `trust`, time and place. The text marks an outside text's title
    (`trust` `ingested`) `[ingested]`, before its quotes, as the `relations` read marks a related thought's (SMD-4151).
    A superseded member carries `supersededBy` and stays in its thread, which keeps its history. A board ticket's own
    row — board-sync's (`metadata.source` `linear`, which no key may write), and the ticket's head row (068's
    `ob1_ticket_head`; board-sync chains a ticket's older rows under it) — carries `ticket`, its status as that row
    records it: the row is rewritten in place, so it keeps its first place.
  - **Linked threads.** A ticket's thread names the threads its ticket's board links reach (`linked`): from 053's
    `linear` links in either direction, `parent`, `child`, `blocks`, `blocked_by` or `relates_to`, each with how many
    thoughts its thread holds. The first 50 are shown, and `linkedMore` says when there are more. No thread runs across
    a link.
  - **Refusals.** Neither or both of `key` and `id`, a key that is no subject key, or `after` with an id is
    `REFUSED_THREAD_INPUT` (its `problem` says which). Another tool's cursor is `REFUSED_CURSOR`. An unknown id is
    `NOT_FOUND`.
  - **MCP's value** carries a ticket's, pull request's or version's key. A phrase key, the judge model's words, rides
    the text alone.
- **`fetch`** carries `threads` where the thought stands in a thread: each one's key, the thought's place and the
  thread's size, and the member it continues (`continues`) and the one that continues it (`continuedBy`), each with its
  title and `trust` and labelled when superseded. Over MCP an outside text's title is marked `[ingested]`, as its
  `relations` titles are (SMD-4151). It is `threads: null` when they couldn't be read, such as for a role without
  `thought_facets`, and the log says why.

The `thread` read reads `thought_facets` and 068's `ob1_ticket_head`, as `prefer_current` does: a role without SELECT on
either faults it, the error naming the table.

A thought stands in no thread until its subject is found. The extraction worker's rules find a ticket's subject, and its
`--subjects` sweep asks the judge model for the rest.

## Judged relations (SMD-2726)

The consolidation pass's judge records its word on a pair of near neighbours as a `relation` facet (migration 084):
`related`, `evolves` (the newer continues the older's work), `duplicate`, or `distinct` (102: look-alikes about
different subjects). The facet sits on the newer thought, names the older, carries the judge's confidence, and has a
lineage row at the two texts judged. The reads below show the judge's relations alone (origin `judged`): a work
thread's edges (origin `thread`, 120) are the thread read's and fetch's `threads`.

- **`relations`** (read scope; REST `GET /v1/relations`) reads one thought's standing judged relations, both sides of
  each pair, strongest first: by confidence (rounded to six places), then the newest recorded (when the relation was
  first written, which a re-judge keeping its word doesn't move), then by id. A walk reads each relation standing
  throughout it once; one closed, replaced or written meanwhile may be missed, or read again under a new id.
  - `relation` keeps one word. `limit` relations a page, 1–100, default 20; more carry a `cursor`, passed back as
    `after` with the same `id` and `relation` (a cursor made for another is refused). `total` counts every one under
    the word.
  - **Each relation** carries its id and word; the other thought's id, title, `trust`, time and `supersededBy`;
    `otherIs`, which says whether the other is the older or the newer (so evolves reads "evolves from" on the newer and
    "evolved into" on the older); the confidence; `judgedAt`, when it was last judged; and `stale`.
  - **`stale`** is the lineage row's fingerprints no longer those of the two texts: a text was edited since it was
    judged, so the word may no longer hold. Such a relation stands, shown, until SMD-2726's `rebuild_derived` arm
    closes it and has the pair judged again: the consolidation pass doesn't judge an edited pair again before then.
    A relation with no lineage row reads not stale, as `consolidate.ts --list relations` reads it. On stable late on
    2026-11-07, 1,295 of 6,524 were stale.
  - **Refusals.** Another tool's cursor, or one made for another id or word, is `REFUSED_CURSOR`. An unknown id is
    `NOT_FOUND`.
- **The reads of a thought** carry its relations: `search_thoughts`, `search_thoughts_keyword` and `list_thoughts`
  the first 5 per result, `fetch` the first 20, with `relationsMore` for the rest. One read per page. A page's labels
  carry no title: MCP's `↔ Relations:` line names another result on the page by its place (`Result 3`, `item 3`) and
  any other thought by its id. Titles are fetch's and the `relations` read's, an outside text's marked `[ingested]`.
  The ChatGPT-shape `search` carries none, and `fetch` carries them only where a thought has some. `relations: null`
  says they couldn't be read, and the log says why; the read goes on.
- **MCP's structured value** leaves the titles out of the pages and the `relations` read; fetch's value is its JSON,
  titles included.

The reads need SELECT on `thought_facets` and `derivations`, which the capture group holds. A role without either
gives `relations: null` on the reads, and faults the `relations` operation, the error naming the table.

## Settled parts on a thought (SMD-4446)

A settled part is a statement in one thought that the other thought of a pair shows no longer holds, or is done
(migration 151; `list_settled_parts` lists them). Once a reviewer accepts one, **the reads of a thought show it on the
thought that holds the statement**: `fetch` whole (PR 3c-1), and `search_thoughts`, `search_thoughts_keyword` and
`list_thoughts` as a mark (PR 3c-2). All of them read migration 164's `settled_parts_on` through one read
(`parts-on.ts`). The `validity` read marks it too (PR 3c-3; Validity, below): migration 165's `thought_validity`
makes the same read in the database. The accept supersedes and demotes nothing, and nothing ranks by a part: a
search gives the same results, in the same order, with the same scores. A thought that another supersedes whole
shows its parts all the same, and each of these reads names what supersedes it beside them (`supersededBy`).

- **On `fetch`, `settled`** rides only where the thought holds one: the first 20 parts in the order its text says
  them, with `settledMore` for the rest. No tool lists the rest of one thought's parts yet (SMD-4685).
  - **Each part** carries its id; its `group` (`no_longer_holds` or `done_or_settled`; null for a group this server
    doesn't know) and the writer's `word`; `statement`, the thought's own words; `shownBy`, the words that show it;
    and `by`, the thought they are from: its id, title, `trust`, time and `supersededBy`. Over MCP an outside text's
    title is marked `[ingested]` and its words stand under the ingested notice, as its own text does when it is
    fetched (review pass 1). REST's answer gives the title and the words as they are, with `by.trust`.
  - **`otherIs`** says whether that thought is the older or the newer of the pair. **`acceptedAt`** is when a
    reviewer accepted the part.
  - **`editedSince`** says the thought's text has moved since the part was judged, with the statement still in it.
    **`shownByInText`** says whether the other thought still holds the words that show it.
- **A part stands on its thought** while the text says the statement, both read as the part's identity reads a
  statement: case and white space folded. A text unmoved since the part was judged is not judged again; one that has
  moved is asked for whole words, with no letter or digit on either side of the statement. A statement
  edited out of its thought, or that an edit ran on into a letter or digit ("5" to "52"), is on no read. One an edit
  continued past a punctuation mark ("$5" to "$5.50") is still said, and still shown, with `editedSince` true
  (SMD-4638); so is one run on from an end of its own that is an emphasis mark, an opening bracket or a closing
  parenthesis, where the database's helper asks nothing ("the cost (est.)" in "(est.)imated"). A pending,
  stale or rejected part never is.
  - **Standing is read from the words at each read**, a fetch's or a page's. A statement that left the text and is
    in it again is shown settled again, by the judgement made before it left. Nothing retires an accepted part when
    its text moves: migration 151's open question, for the surface that decides a part. Nor is a part read against
    another: one whose showing words a later accept settled in their own thought still shows, every flag clean, a
    second case of that question.
  - **What is looked for is the run the pass stored.** A run stored before SMD-4529 with a mark at its edge that
    stands against a letter (`_max is 3` from `x_max is 3`) is found: the store's rule does not ask what stands beside
    such an end (PR 3a-1's review pass 2). Since SMD-4529 the pass takes in only markup its fold dropped, and stores
    `max is 3`. Two runs the pass can take were found by no read, though their thought never moved (SMD-4623), and a
    third kind beside a vowel sign or a circled letter: a thought unmoved since the part was judged is not judged
    again now, so each is found there.
  - **The thought and its parts are two reads.** An edit of the thought between them shows in that one reply.
- **Over MCP the title** starts `[settled in part: N]`, after the other marks, where N counts every part standing. A
  part is one pair's judgement: a statement that several thoughts each show settled counts once for each. The text
  is the thought's own. REST's title is unmarked: `settled` and `settledMore` say it there.
- **`settled: null`** says the parts couldn't be read, and the fetch goes on. The log says why once a reason, until a
  read of the parts succeeds, a page's among them: the line may be an earlier read's, a search's hours before. Over
  MCP the title then starts `[settled parts not read]` and a `settledNote` says so, and that the log has the cause;
  REST's answer carries `settled: null` alone. The read waits at most 200 ms for a lock (migration 164's own bound,
  as 098's): past that it is not read.
  - **Parts or a count this MCP server cannot read,** from a REST core of another build, are said the same way in
    the title, by a note of their own that names no log, and the reply then carries `settled: null` and no count.
    The title, the note and the value are one reading, the pages' with the part whole (PR 3c-3's review pass 5: a
    count that was no count was said not read over a reply that carried the parts whole, and a list holding a null
    threw for the whole reply). Nor does a reply whose parts the core did not read carry a count: one sent beside
    `settled: null`, by a core of another build, is left out (PR 3c-3's review pass 6: it rode as it came).
- **On a page, every result carries `settled`:** the first 3 parts, with `settledMore` for the rest; `[]` with none.
  - **Each part** is as fetch's, less the other thought's words: no `shownBy`, and `by` has no title. By type (a
    mark's type says it has neither, so a whole part is no mark: review pass 2), and by a read that leaves both in the
    database (review pass 1). `statement` is the result's own text. The thought that
    shows it is named by id. A label must not carry outside text into a read filtered to keep it out, as the
    relations label was decided.
  - **MCP prints one line a result, the statements last:** `⚠ Settled in part: 1 no longer holds, shown by Result 3;
    2 is done or settled (edited since judged), shown by ID <id> — fetch this thought for the words that show each
    (its first 20 parts). The statements, in the text's order: «we bill monthly» «the cap is 40 seats»`.
    - Each part names its statement by number, and the statements follow the line's last label, `The statements, in
      the text's order:` (`The statement:` for one), numbered from 1 by their place there. Everything after it is the
      result's own text, so the parts before it, each its group and the thought that shows it, are the brain's words
      alone (SMD-4700: quoted in the middle of the line, a mark that looks like the fence, `》` or `≫`, closed the
      quote and forged a second part). What it does not close: with two statements or more, a number points to a
      quote by its place, so a statement holding a look-alike pair or a copy of the label can shift which words a
      reader counting quotes takes a number to name. Fetch gives each part with its statement as a field.
    - Another result on the page is named by its place, any other thought by `ID` and its id, as the relations line
      names one.
    - A statement is quoted up to 160 characters, on the one line, its own guillemets shown as single ones.
    - A part's marks stand in brackets, each beside the thought it is of. After the statement's number: its thought
      edited since it was judged, which the reply keys once. After the thought that shows it: that thought superseded,
      and its text no longer holding the words that showed it. (Review pass 7: the three stood in one bracket after
      the thought that shows the part, where the first read as that thought's edit.)
    - A slot goes to a part, not to a statement: one that several thoughts each show settled is a part for each,
      under one number, and quoted once (SMD-4619).
    - The line stands after who wrote the text and after the ingested notice, on every page: it quotes the result's
      own text.
  - **MCP's structured value** carries each part's id, group, word and flags and the other thought's id, trust, time
    and superseding thought. It carries no statement.
  - **`settled: null`** on a result says its parts couldn't be read. The page says so once, and goes on. The log
    says why once a reason, until a read succeeds: every page read asks, so a line a read would be a line a search
    (review pass 2). A reason is the error's code and the head of its message, so a second cause under one code
    is said too (review pass 3), and one cause can be said under two; a read the catalog rules out is kept under
    the catalog's word, `no_function` or `ungranted`; the log keeps twenty reasons, and a twenty-first is not
    written until a read succeeds (review pass 6: the note promised a line for each cause).
    The page's note says the log has the cause, in the words fetch's note says it.
  - **A part of another core's shape is not read either.** Over MCP a result's parts are taken whole or not at all:
    each part's statement, both flags, its own id, the showing thought's id and its superseder, each an id in lower
    case, which thought of the pair shows it, the times and the trust as texts or none, and the count of the rest,
    which stands only beside the parts shown (review pass 6: the value's half rode in unasked). One that does not
    fit prints no line, and the page answers and says the parts were sent in a form this server does not read: a
    REST core and an MCP server of different builds, which no log has a line for (review pass 4: a part was taken
    on two fields, and one of another shape printed a mark it does not have or failed the page; review pass 5: one
    reading of a result for its line, the notes and the value, a count of null no count, and that note in place of
    the one that names the log).
- **`plan_context`'s knowledge hits** are `search_thoughts`' hits: they print the same line, held to the reply's
  budget (one part a hit, its statement as one line, cut to 80 characters and an ellipsis where it is longer, the
  rest counted), and its lean value counts the parts on each by the same reading (`settled`, null when not read).
- **The ChatGPT-shape `search` carries none.** `fetch` has them. Nor do a thread and the `relations` read.

The read needs SELECT on `settled_parts`, which the server group holds since 151, and on `thoughts`. A role without
the first, or a brain before 164, gives `settled: null`. The store asks the catalog for both before it reads, and
remembers for a minute that it could read: a read the catalog rules out sends no statement to fail
(PR 3c-1's review pass 4). It asks for the function by its name, so a brain whose later migration widened the read
is still read; a read it rules out is the store's answer, not a fault of the store's operation; and it asks the
catalog again only where a statement's failure may say its answer has changed, a function not there or a privilege
refused (PR 3c-1's review pass 5), and once for the same failure: where the catalog still says the read can be
made, as with EXECUTE revoked on the function or a helper of it gone, that failure does not ask it again within
the minute (PR 3c-1's review pass 6). So a statement can still go out to fail, each with an ERROR line in the
Postgres log: once where the brain changed under a store that remembered it could read; at every fetch and every
page read while the catalog cannot name the cause, with one question a minute; and until the remembered minute ends
where the cause changed under the same failure and the catalog could name it by now, as when a namesake of other
arguments is dropped after the function, or the table's grant is taken after EXECUTE (PR 3c-1's review pass 7: this
paragraph said neither state sends a statement to fail at every fetch and every page read). Each read carries
`settled: null` throughout. The grant it asks after is the table's own `SELECT`; a role granted the read's columns
alone, by hand, is answered as ungranted.

## Worker-queue write actions

Three **write-scoped** tools act on the same queues (SMD-2132, SMD-2272) — the control
plane over the existing claim machinery (migration 015), never a worker or a scheduler,
and never the LLM drain itself (the server does not run the bulk passes; executing a
drain waits on a callable worker core, SMD-2304 — `run_worker` below is its preview half
only). A read or capture key does not see them. The two mutating actions each stamp the
calling key as actor into the action log, one row per affected thought; `run_worker`'s
dry-run preview mutates nothing, so it stamps none:

- **`retry_failed(work_type)`** — requeue one pool's `failed` claim rows to `pending`
  (the `db/*.ts --retry-failed` path), scoped to the one `work_type`; a fresh attempt
  clears the recorded error and the attempt count.
- **`release_stale_leases(work_type?, worker_id?, include_live?)`** — return `claimed`
  rows whose lease has lapsed (a dead worker's, past `ttl_expires_at`) to `pending` — the
  manual form of the lazy reaper. By default a live lease is left for its holder;
  reaching one needs `include_live` **and** a `worker_id`, because releasing a live lease
  risks the holder double-processing (refused as a value otherwise).
- **`run_worker(work_type, dry_run, limit?)`** — the third action SMD-2132 carved out,
  for now a **preview only**: `dry_run: true` reports, without claiming anything, what a
  drain of the pool would process — the same census `worker_status` shows plus a
  `backlog` and a `limit`-bounded `wouldClaim` (exact for an extraction pool, an upper
  bound for reembed/consolidate, whose eligibility is model-aware). A call without
  `dry_run: true` is refused as a value (`RUN_WORKER_DRAIN_NOT_AVAILABLE`) — the executing
  drain waits on the callable core (SMD-2304), so it writes no action-log row.

Each is mirrored by a keyed **`POST`** — `POST /worker-retry-failed`,
`POST /worker-release-leases` and `POST /worker-run` — with the args in the JSON body,
gated by a **write** key (stricter than the read routes; a read/capture/no key gets the
bodiless `ok`). A body that is there and is no JSON object, or that could not be read, is
refused 400 `REFUSED_MIRROR_BODY` and nothing runs; no body, or white space alone, is no
arguments (SMD-4461).

## Forgetting a thought (SMD-1723)

**`forget_thought(id, confirm, detach_citations?)`** is a **write-scoped** tool
(`POST /v1/thoughts/{id}/forget`) that removes a thought and every copy of its text
or id the brain holds, where `delete_thought` keeps the removed text in the audit
trail. It calls migration 139's `forget_thought`, which since 144 runs as its owner:
the server's role needs `EXECUTE` on it (the **server** grant group) and nothing on
the stores it reaches. Forgetting cannot be undone, so `confirm` must be the `id`
again, exactly as sent (an id or a `client_key`), or the call is refused
`REFUSED_CONFIRM` before anything is read. A thought another cites is refused
`REFUSED_CITED` unless `detach_citations` is true, which deletes the citations with
it. The answer is the evidence: what each store gave up (`removed`), the thoughts
derived from it and the pages for a person to review (prose that absorbed the text
can't be removed mechanically), the twins that keep the same text, the hashed
record it was ingested as, and the copies outside the brain. A name takes every
thought here it is: the thought with that id, standing or deleted; the one keeping
it as its `client_key`; and each deleted one whose tombstone kept that key, since
the session hook's copy of a forget names a copy by its key, which a copied delete
may have removed first. The others are listed as `alsoForgotten` (MCP's values:
`alsoForgottenIds`). Any it could not forget beside one it did (refused, or a
fault) is listed as `notForgotten` (MCP's values give each id and code; REST and
the text a fault's SQLSTATE too), and the same call sweeps it when sent again,
with `detach_citations` for one left `CITED`. The reply names the thought's own
`client_key` too, so a copy of the call can reach it on a brain that knows it by
that key alone. Forgotten already, it is `FORGOTTEN`; an id the log never held,
nor a key a thought here keeps, `NOT_FOUND`. It writes no action-log row: the query log is one of the stores it
clears.

A capture or an edit of a forgotten text is refused `FORGOTTEN` before the
embedding call (144's `ob1_text_forgotten_at`), so the model provider never sees
it again; the refusal trigger's `OB005`, raised if a forget lands between that
check and the write, is the same refusal. A capture-only key is told the text was
forgotten, not when. Writing it again is the operator's, in SQL, under
`ob1.reinstate_forgotten`. Preflight's `forget definer` row warns when a re-applied
139 has reset the definer or the server's role lacks `EXECUTE`, and its
`forgotten` row names any forgotten thought a store still holds, a write that
raced the forget, which a second `forget_thought` sweeps.

## The operator's label reset (SMD-2744)

**`reset_capture_stamp(id)`** is a **write-scoped** tool for the operator alone: the key
must be one the registry classifies `operator` (`set_agent_kind`), and the database
decides that, since the server does not hold a key's kind — so every write key sees the
tool, and any write key the operator has not classified `operator` is refused
(`REFUSED_NOT_OPERATOR`, 403 over REST). A read or capture key does not see it.

It undoes migration 085's one move on a capture-only key's label (SMD-2664). There, the
first classified key that can read to re-capture the text either moves the label to
itself or records a decline that settles the row against every other key — and a label
settled or moved by the wrong key, or by a name-only decline written while the registry
lookup failed, had no way back that kept the thought. The reset (migration 086's
`ob1_reset_capture_stamp`) clears the declines and the restamp since the row's last
reset, puts the capture-only key's label back where a restamp moved it — derived from
its capture as the backfill derives it, so a key demoted since comes back down and a
pass after finds nothing to change — names the keys whose move or declines it undid
(the operator's own included), and records one event in the operator's name. The next
re-capture by a key that can read is then weighed again, so the operator re-captures
the text straight after, exactly as stored (`fetch` shows an outside text under a
notice line that is not part of it; REST `GET /v1/thoughts/{id}` gives the content
alone). The reply gives the ways on by the trust the row is left at: plainly, the
label moves to the operator's key at trust operator; with `trust: "ingested"`, a label
at `ingested` or `agent` stays as it is and the row is settled against every other key
(not the operator's own: its later plain re-capture still moves it) — at `ingested`, the
way to keep outside text that another key lifted labelled as outside text — while a
label with no trust moves to the operator's key at `ingested`; a label at `operator` no
re-capture moves, and the reply asks for none. A thought whose label is not
a capture-only key's — another key's capture, or one from before the scope mark — is
refused (`REFUSED_NOT_CAPTURE_STAMP`, 409), and so is one whose text changed since,
once something settled it; one with nothing to reset is left as it is, and the reply
says so. Over MCP, a key that is not the operator's is refused by name and kind — an
unclassified one given the `set_agent_kind` line that would classify it, a classified
one told to use the operator's own key — and a database before 086 is named in the
fault; the REST core answers the code and its status. `thought_changes` reads the event
as "reset by <key>", and a decline's line names the reset as the way out.

## A thought's evidence (SMD-2690 PR 3b)

**`append_thought_evidence(id, source_label, excerpt, source?, extracted_at?)`** is a
**write-scoped** tool (`POST /v1/thoughts/{id}/evidence` over REST): it records that a
source also says what an existing thought says, as one entry in the thought's
`metadata.evidence` list — the source's label, the excerpt that says it, the kind of
source, and when it was read (now, unless given). The smart-ingest plugin (SMD-2690 PR 4)
calls it, through `ctx.call`, when a passage it extracts is close to a thought the brain
already holds.

The append is an edit through `update_thought`: it reads the list, adds the entry, and
writes the list back with the row's stamp as `if_unchanged_since`, so the event log
records it as any metadata edit, under the caller's key. A write between the read and
the edit is a stale read, and it reads again after a short random wait (ten reads at
most, then `THOUGHT_EVIDENCE_BUSY`, 503 and retryable), so appends at once each keep the
others' entries. An entry's identity is the sha256 of its label, its excerpt and the
thought's id, kept as `_identity` — the retired `schemas/smart-ingest` append's rule
and shape — so the same entry is never added twice, and the reply says it already was.
A label and a source are at most 200 characters and an excerpt 2,000; a thought keeps
at most 100 entries, and `REFUSED_THOUGHT_EVIDENCE` (409) names a full list, a
`metadata.evidence` another writer set to something that is no list, metadata that is
no object, or a raw writer's row with neither an `updated_at` nor a `created_at`, which
no edit can be checked against.

## A thought's entity mentions (SMD-3339)

**`record_thought_mentions(id, source, mentions)`** is a **write-scoped** tool
(`POST /v1/thoughts/{id}/mentions` over REST), over migration 162's function of the
same name. A caller states which entities a thought mentions, from one source. The
vendored writers that recorded mentions in SQL (`recipes/atomizer`'s entity resolver,
`recipes/authorship-edges`) are to become its clients (SMD-2140, SMD-2141). `mentions`
is the whole set the source states, at most 200, each a `name`, a `type` (person,
organization, project, tool, topic or place), and optionally a `confidence` (0 to 1,
two decimals; 0.5 when omitted) and a `role` (author, recipient, cc or participant;
an author is a role on the person's mention, not an entity of its own). The source is
one lower-case word, and the set is recorded under the key `source:api:<source>`.

- **A set, not a list of additions.** Naming fewer than last time removes the rest
  under that source, and `[]` clears them. The same set again writes nothing, with
  162's two exceptions: another source holding one of its entities has withdrawn it
  since, so the repeat records the row; or a merge of one commits during the call. An
  extraction never replaces the caller's rows, and a second source's set leaves the
  first's standing. A set is at most 200 mentions: a larger one is refused whole. Two
  calls under one source do not add up (the second withdraws what the first stated
  and it does not), so a source states at most 200 on a thought. One row stands per
  thought and entity, whichever source holds it, with one role.
- **One source, one word.** A caller uses one fixed source word for one kind of
  statement and reuses it in every session (`authorship` for who wrote and received a
  thought): a set is replaced or withdrawn only by naming its source again, and nothing
  lists the sources a thought holds. A call adds and withdraws only under its own
  source: the extraction's rows and another source's stay, and nothing here removes or
  corrects them. A word an importer also uses names a different key: `gmail` here is
  `source:api:gmail`, not the Gmail import's `source:gmail`.
- **Read back by the entity reads.** `thought_entities` and `entity` (SMD-2993) read
  them, each mention with its role and its `source:api:<source>` key. Search, fetch,
  `list_thoughts`' person filter and a result's People line read the capture's metadata,
  not these mentions, and `thought_changes` lists a `mentions` event without its names.
  The reply counts what moved and stands but names none of it (SMD-5197).
- **The extraction's entities.** Names resolve as the extraction worker's do (016's
  `normalize_entity_name`, within a type), so the same name and type is the entity
  extraction found. Names also pass the entity gate as an extraction's: a name it
  refuses is not recorded, and one it retypes is recorded under its type. A source's row
  takes over the extraction's for an entity it names; another source's row on the
  entity stands (`heldElsewhere`). A mention withdrawn sends the thought back for
  re-extraction (`requeued`), since the extraction may have named it too, and an
  entity no thought mentions any longer is removed (`prunedEntities`).
- **On the thought's log.** When the set moved, one `thought_audit` event, action
  `mentions`, records what was added, removed and re-stated under the caller's key;
  `thought_changes` lists it, and the thought's row is untouched. The reply counts
  `added`, `removed`, `changed`, the `mentions` standing, `heldElsewhere`, `tookOver`,
  `newEntities`, the gate's `refused` and `retyped`, `prunedEntities` and `requeued`,
  and names the `event` (null when nothing moved) and the `caller` (over MCP the value
  carries the event as `eventId`, and the caller is REST's alone). The event is a
  write on its thought like any other: the priority review's staleness check (142)
  reads a thought's newest event. So a statement of mentions marks its thought written
  then, and a backfill over many thoughts marks each one.
- **Refusals.** The schema holds 162's rules, so a source, a set or a mention 162
  would refuse is `REFUSED_INPUT` (400) before the brain is asked, aliases included
  (162 takes none). A name holding a control character the extraction worker strips
  from a model's names is refused too: below U+0020 but tab, line feed and carriage
  return (which it keeps, and which the entity's normal form folds to a space), and
  DEL. A name that normalises to nothing (spaces, and the punctuation 016's rule
  ignores, such as `--` or `...`) is the database's to see: `REFUSED_MENTION` (400,
  with the mention's `index` from 0 and `problem` `name_normalises_to_nothing`). The
  thought is named by its id, or by the `client_key` it was captured with. No thought
  is `NOT_FOUND` (404).
- **Busy.** The call waits a second at most for each lock (the supersession lock, the
  thought's row, an entity it names). Past that it writes nothing and answers
  `THOUGHT_MENTIONS_BUSY` (503, retryable). It answers the same when Postgres ends it
  as a deadlock's victim (a merge or an extraction writing the same entities; SMD-5148).
  Statements run one at a time per server. One waits for the one before it, with no
  database connection, a second at most, then answers `THOUGHT_MENTIONS_BUSY` too.
  162's brain-wide lock would serialise them anyway, and each waiter there held a
  connection from the pool every other read shares. A backfill should send one
  statement at a time and retry a busy one.
- **The server's role.** The function runs as the server's database role, which needs
  the capture and extraction groups' grants (`migrate.ts --grant <role> --groups
  capture,extraction`); the compose stack's role holds them. Without the entity tables'
  writes every call faults. Without `SELECT` on `priority_assertions` a prune deletes an
  entity an open priority statement rests on. A withdrawal's re-queue acts only while
  entity extraction is on, and then uses the claims' grants the capture path already
  holds. A role holding `UPDATE` on `thought_work_claims` without `SELECT` faults every
  withdrawal, since 162's guard asks for the UPDATE alone (SMD-5196). Preflight's
  `thought mentions` row names the missing entity writes, the priority read and that
  trap. The claims' grants the capture path needs are its `write privileges` row's.
  On a brain before 162 the call faults: over MCP its words name the migration, and
  over REST the `FAILED` message names the function.

## The entity graph, read (SMD-2993)

Five **read-scoped** tools read migration 016's entity graph (`ob1_entities`,
`thought_entities`, `ob1_entity_edges`, with 162's mention role): what the entity
extraction recorded, and what callers of `record_thought_mentions` stated. Nothing they
return is a table's shape, so a graph store can answer them later (SMD-2758). All need
migration 162: on a brain before it they fault, the error naming the role column. The
listing and the counts (PR 2) read migration 170's two indexes; without them they answer
the same, slower.

- **`thought_entities(id, after?, limit?)`** (REST `GET /v1/thoughts/{id}/entities`)
  reads the entities one thought mentions, the most confident mention first: each
  entity's id, type and name, and the thought's mention of it — its `role` (null for a
  plain mention), `confidence` and `extractionKey`, the pass that recorded it
  (`extract:<model>@p<prompt>` for the extraction, `source:api:<source>` for a caller's
  statement, `source:<system>` for an importer's), and when it was recorded
  (`extractedAt`). The reply gives the thought's `trust`: an ingested thought's entities
  are a model's reading of outside text, and the MCP text says its notice before them.
  `limit` is 1–200 (50 by default);
  `total` counts every entity the thought mentions, and a `cursor` pages on, passed back
  as `after` with the same id. A superseded thought's entities are read, the reply naming
  the thought superseding it (`supersededBy`). No thought is `NOT_FOUND` (404).
- **`entity(id, role?, extraction_key?, after?, limit?, neighbours?)`** (REST `GET
  /v1/entities/{id}`) reads one entity by its id: an Entity ID `list_entities` or
  `thought_entities` lists, or a neighbour's. Finding an entity by a name is the
  listing's (`list_entities` with `name`): the maintainer moved it there on 2026-12-14, so
  a name under two types is listed, one entity per type, rather than guessed. No entity by
  that id is `ENTITY_NOT_FOUND` (404).
  The reply carries:
  - **the entity**: id, type, name (the first form written) and when the brain first and
    last recorded a mention of it (a backfill's day, not the old thoughts' own), beside the `role` and `extractionKey` asked for (null for none). Not its
    aliases: `forget_thought` (139) leaves an entity the aliases a
    forgotten text gave it, so the read does not serve them. Its name can still be a
    forgotten text's form, after a merge its words: SMD-5255;
  - **its thoughts**, newest first, an undated thought first of all (as
    `list_thoughts`' newest): each one's id, title, time, trust, the thought
    superseding it (a superseded thought is listed all the same) and its mention's role,
    confidence and pass. `role` and `extraction_key` keep one role's or one pass's
    mentions alone, and `total` counts the thoughts under them. A thought holds one mention
    of an entity, with one role and one pass: where another pass's row stood when a source
    stated it (`heldElsewhere`), the thought is that pass's, not the source's, so a
    source's count can fall short of what it stated. `limit` is 1–100 (20 by
    default), and the `cursor`, passed back as `after` with the same entity, role and
    extraction key, reads each thought mentioning the entity throughout the walk once: a
    thought captured meanwhile is newer and lands before the walk's place (one backdated
    past it, an importer's, is read in its turn);
  - **its neighbours**: the entities it is related to, per relation and direction
    (`out` from it, `in` to it, `both` for `related_to` and `co_occurs_with`, which 016
    stores once, lower id first), each with its `support` (how many thoughts state the
    relation: today every one, a superseded one's included, read at the call; read from
    SMD-2248's `edge_w` it may count current thoughts alone) and the highest confidence among them; the
    `neighbours` most supported (20 by default, 0 for none), and `neighboursTotal` (null
    when none were asked for). Support
    is the count of 016's edge rows until SMD-2248's `edge_w` exists.
- **`list_entities(name?, type?, role?, extraction_key?, min_mentions?, order?, after?,
  limit?)`** (REST `GET /v1/entities`, SMD-2993 PR 2) lists entities, each with its id,
  type, name, first and last sighting, and `mentions`: how many thoughts mention it under
  `role` and `extraction_key` (the `total` the entity read gives under the same filters).
  - **By name**, every entity the name stands for as the writer resolves it (a name a
    person merged into an entity finds that entity), one a type, in type order, with no
    cursor: a name under two types lists both. `min_mentions` still applies (in either
    order), and `nameMatched` says how many the name stood for before it, so "none by that
    name" and "none at the minimum" read apart. A merged-in name finds its entity even
    where only a since-forgotten thought gave it, so a read key can confirm such a guessed
    name (SMD-5255).
  - **Otherwise** the entities of `type` (all six when omitted) with at least
    `min_mentions` mentions (1 by default; 0 lists the unmentioned too, but only one an
    edge, a merge record or a priority statement, open or closed, holds: an entity nothing
    holds, a deleted thought's residue (016's delete prunes nothing), is never listed nor
    found by name, as forget_thought's rule (139) calls it bare; SMD-5348 prunes it at the
    delete), in `order`: `recent`, the most recently seen first (last_seen_at, ties by
    id), or `mentions`, the most mentioned first (ties by id; there a minimum of 0 reads
    as 1, and the reply's `minMentions` says so). `limit` is 1–100 (20 by default); a
    `cursor` pages on, passed back as `after` with the same selection, and one made under
    another, or given with a name, is refused `REFUSED_CURSOR` (`filters`).
  - **The most recently seen are walked** by migration 170's `(entity_type, last_seen_at
    DESC, id DESC)` index, each type's run merged, a window at a time (`ENTITY_LIST` in
    `store-sql.ts`: four pages or 100 entities first, each window four times the last up
    to 20,000, five a call). An entity is kept once its mentions under the filters reach
    the minimum, counted no further; the page's own are counted whole. A page still short
    after five windows comes back with a cursor and `partial: true` (sparse filters, or a
    high minimum, over many entities): pass it on for the rest. A walk lists each entity
    once while its last sighting holds; one mentioned again meanwhile moves to the front,
    behind the walk's place, and a walk from the start lists it. A writer stamps the time
    its transaction began, so one that began before a page and commits after it can move an
    entity back past the walk's place, and the walk lists it again (SMD-5338). A place in
    the walk is one row comparison, `(last_seen_at, id) <`, which the index reads as its
    condition, so a page deep in a group sharing one sighting starts at its place rather
    than reading the group before it.
  - **Under a source's key** (`source:…`) the key's mentions are counted first, by
    migration 170's partial index on `(extraction_key, mention_role, entity_id)` over
    `source:` keys: the statement names the index's predicate beside the key, so the plan
    a prepared statement reuses for any key still reads it. The most mentioned are counted
    first too, under any filters: every mention under them is read, and an entity whose
    count moves during a walk may be listed twice or missed.
- **`entity_counts(type?, role?, extraction_key?)`** (REST `GET /v1/entity-counts`, a
  path of its own so no entity id is taken for it) counts, for each type (all six, or
  `type` alone), its entities (every one, mentioned or not), those with a mention under
  the role and pass (`mentioned`), and the mentions (`mentions`); the mentions by role
  (`roles`: author, recipient, cc, participant, and null for a plain mention, those
  present); and the whole (`total`), all three read in one statement, so one snapshot.
  Under `source:api:gmail` it is a source's authors, recipients and copies (SMD-2140's
  audit). A source's counts can fall short of what it stated where another structured
  pass's row (another `source:` key) stood first (`heldElsewhere`, given only to the
  writer: no read shows the shortfall), and a person stated in two roles of one thought
  counts once. `entities` counts every row of the type whatever the filters.
- **`entity_path(from, to, max_hops?)`** (REST `GET /v1/entity-path`, SMD-2993 PR 3)
  finds the shortest path between two entities through 016's relations, either way
  round, of `max_hops` or fewer (1–4, default 3). It searches breadth-first from both
  ends. Each step expands the side whose frontier has fewer edge rows: a hub is one
  entity and hundreds of thousands of rows, so choosing by the frontier's size alone
  spent the budget on it. A side's rows are counted from the from- and to-indexes, each
  read no further than one row past the rows left, and its count is kept until it
  expands. The search reads
  at most 20,000 edge rows (`ENTITY_PATH` in `store-sql.ts`), beside counting each
  side's rows to that bound before a step. The whole read is one
  `REPEATABLE READ READ ONLY` snapshot, so a write while it runs is not seen, and each
  hop's link is made from the rows its expanded end's step read. `outcome` is `found`
  (the entities in order, and a link a hop: the relation, with its direction, that the
  most thoughts state between the two, the direction taken from the hop's first entity,
  and its support and highest confidence), `none` (no path within the cap; `capReached`
  false when an end's entities ran out, so none at any length) or `bound` (the next step
  would read past the budget: a path may still exist). By id alone: an id no entity has
  is `ENTITY_NOT_FOUND` (404); one no thought holds any longer (a deleted thought's
  residue) is answered by its id, as the `entity` tool answers it, until SMD-5348. Cost (`changes/smd-2993-pr-3.md`): milliseconds at
  stable's size; at a million thoughts (14.3 million edge rows), a run's p95 of 23 to
  331 ms with a warm cache and seconds on a cold one, and a random pair `bound`
  one time in thirty at three hops and one in seven at four. A* was weighed and
  declined: entities have no coordinates, and a landmark table's bounds are weak in a
  graph around a hub.
- **Names ride the text.** Over MCP the structured value carries ids, types, roles,
  confidences, counts, times and pass keys; an entity's name and a thought's title are
  the text's alone, quoted, as other reads keep outside text out of the value. REST
  answers the whole value.
- **The server's role** needs `SELECT` on the three tables, which the extraction group
  grants (`migrate.ts --grant <role> --groups extraction`); the compose stack's role holds
  it. Without it both reads fault, the error naming the table. On a brain at 162 or
  later, preflight's `thought mentions` row names the group's missing grants.
- **The listing's cost** (PR 2, `changes/smd-2993-pr-2.md`), at a million thoughts
  (4.95 million entities, 15.7 million mentions) with migration 170's indexes: a page of
  the most recently seen, 1 ms; at a minimum of 50, 26 ms; under a source's key, 0.05 to
  0.17 s most recently seen, and most mentioned 7 ms with a role or tens of milliseconds
  without; the most mentioned under no key, 1.1 to 1.4 s. A walk under sparse filters
  costs 0.1 to 2 s a call (a role under no key 0.2 to 0.5 s, an extraction's key with a
  role it never carries up to 2 s) and can take many calls to its end; its short page
  says so and names the reads that answer in one call. At a minimum of 0, a walk past
  many entities nothing holds asks each what holds it: 0.15 to 0.6 s a call past 100,000
  of them, all the newest (SMD-5348 prunes them). The counts: 0.2 to 0.6 s under a
  source's key, 4 to 17 s under none or an extraction's. At stable's size every read is
  tens of milliseconds at most. No read has a time bound yet (SMD-5256).
- **Cost** at stable's size and at a million thoughts is in `changes/smd-2993-pr-1.md`.
  Every read is a few milliseconds at stable's size, and at most a few tens of
  milliseconds at a million thoughts, but two, for an entity on a large share of the
  brain. A page filtered by role counts each of its mentions' rows: about 300 ms for one
  on 414,390 of a million thoughts. Its neighbours group every edge it has: 2 to 4 s there,
  until SMD-2248's `edge_w`; pass `neighbours: 0` to skip them. An entity on few thoughts
  is paged by sorting its mentions. One on at least 5,000, and 1% of the brain, is paged
  by walking the thoughts newest first by their `created_at` index and probing each
  (`ENTITY_WALK` in `store-sql.ts`), where its budget of probes (a fifth of the sort's
  cost) is expected to fill the page; past the budget the sort answers. The answer is the same either way. No read has a time
  bound or a concurrency bound yet (SMD-5256).

## Deciding a supersession proposal (SMD-3338)

**`review_supersession_proposal(id, decision, direction?, note?, force?)`** is a
**write-scoped** tool — `POST /v1/proposals/{id}/review` on the REST core — that accepts
or rejects a proposal `list_supersession_proposals` listed: `db/consolidate.ts
--accept`/`--reject` for a client — an agent over MCP, or a REST caller (the operator
GUI's buttons are SMD-3322's). Any write
key may decide, an agent's included (the maintainer's call, 2026-10-26, amending
029's "the machine proposes, someone confirms"); the proposal's row records the key
that decided (migration 114), so once the operator classifies the keys (`set_agent_kind`) a
person's decision is told from an agent's. A
read or capture key does not see it.

It runs the CLI's own decision (`proposal-review.ts`): in one transaction under 029's
review lock and the proposal row's (so the pass's in-place re-judge of a stale row waits
for it, rather than landing between the guard and the decision), the guard, 029's
`review_supersession_proposal`, the read of the capture-only pointers its accept cleared
(082) and the read of who decided. An accept writes `supersedes` on the side the verdict
names as current, or the one `direction` names (required for an undirected verdict); a
reject records the decision and, on an accepted row, clears the pointer its accept wrote.
An accept is refused by name — 409 over REST — when a text moved since the pair was judged
(`REFUSED_EDITED_SINCE`; a stale proposal's did), when one side's `derived_from` names the
other (`REFUSED_LINEAGE_PAIR`, whose expected decision is a reject), or when the proposal
is flagged WRITER (`REFUSED_WRITER`: the side to stand is a capture-only key's text, or of
a lower trust than the other); `force: true` waives those three, as `--force` does, and
nothing else. 029's own refusals keep their names: `REFUSED_DIRECTION_REQUIRED` (400),
`REFUSED_ALREADY_ACCEPTED`, `REFUSED_ALREADY_SUPERSEDES`, `REFUSED_PROPOSAL_WOULD_CYCLE`
(409), `REFUSED_SUPERSEDED_GONE` (422), and `NOT_FOUND` for no such proposal. A direction
or force on a reject, and a note beginning with the pass's marker (067), are
`REFUSED_REVIEW_ARGUMENT` (400). The reply names what was written or cleared, each pointer
the lapse cleared, and who the row records as deciding it — with the kind the key had
then, or else the registry's kind now, said so.

029's review function runs as the caller (SECURITY INVOKER), so the server's role needs
`UPDATE` on `supersession_proposals`, the server group's since SMD-3338: a role granted
before it is refused the decision — the MCP reply naming the grant, REST answering
`FAILED` with Postgres's "permission denied" — until `migrate.ts
--grant <role> --groups server` is run for it; every other tool runs as before.

## Deciding a settled part (SMD-4446)

**`review_settled_part(id, decision, was, was_at?, note?, force?)`** is a
**write-scoped** tool, `POST /v1/settled-parts/{id}/review` on the REST core. It
accepts or rejects a part `list_settled_parts` listed. Any write key may decide,
the key that recorded the part included (the maintainer's answer of 2026-12-13:
no bar, as a proposal's). A read or capture key does not see it.

It runs migration 171's `review_settled_part` and the read of who decided, in
one transaction (`part-review.ts`). The function is always called with its
seven arguments. `db/consolidate.ts --accept-part` and `--reject-part` make the
same decision at a terminal (`db/README.md`).

- **The caller says what it read.** `was` is the part's status in the listing,
  and is required. With `accepted` or `rejected`, `was_at` is required too: the
  time on the part's `decided at:` line there (`reviewedAt` in the value),
  compared to the millisecond. With `pending` or `stale` it is left out. SQL
  leaves this proof to its caller; the surface requires it.
- **A part no longer as read is refused,** `REFUSED_PART_STALE_READ` (409):
  another reviewer decided it since, even to the same status, or a rebuild set
  it stale. The refusal carries the part's `status` now and `sameStatus`
  (whether that is the status the caller gave). It does not carry the time of
  the part's decision: the caller reads the part again, where the listing gives
  that time beside who decided and with what note. With the time in the
  refusal, the refusal was itself the read, and a caller overrode another
  reviewer on it unseen (review pass 1).
- **A decision another reviewer already made** since the caller's read is
  `REFUSED_PART_ALREADY_DECIDED` (409) with `sinceRead: true`: there is nothing
  to do. `sinceRead` is true only where the caller read another status. A
  caller that read this status and gave another time is repeating the
  decision, and is answered as any repeat, `sinceRead: false` (review pass 2:
  it was told a reviewer had decided since, and the two answers told a guessed
  time from the right one).
- **Reading a part again** is the listing, oldest judged first and a page at a
  time: no read takes a part's id, so a part judged lately can be pages on.
  Each refusal that sends its reader there says so.
- **A decision time written by hand as `infinity`** prints no `decided at:`
  line, and `was_at` takes no such word: that part is decided in SQL, where
  migration 171 steps the next decision past it.
- **An accept** writes no thought, sets no `supersedes` and demotes nothing. It
  is refused, `REFUSED_EDITED_SINCE` (409), when either thought's text was edited
  since the part was judged. The caller then has three choices: `force: true`,
  which waives that and nothing else (the part records that its accept was
  forced, and each text's fingerprint as accepted); a reject, of a part not
  rejected already; or, for an undecided part, leaving it, since a decide-mode
  run of the pass takes a waiting part up where it can (the listing marks it
  `WAITS`). A decided part stands whatever its texts do afterwards.
- **An accept checks who wrote the thought that shows the part settled**
  (SMD-4446 PR 3b-5, the maintainer's word of 2026-12-15): the proposals'
  WRITER rule (SMD-2707) read for a part. A proposal's accept makes one side
  stand, and is refused without force where that side's text is a capture-only
  key's or of lower trust. A part's accept makes nothing stand: it settles a
  statement of one thought on the word of the other, so the other, the showing
  thought, is the one read. The accept is refused, `REFUSED_PART_WRITER` (409),
  where that thought's text is still a capture-only key's alone and another
  captured the statement's thought, or where both thoughts have a trust recorded
  and its ranks below the holder's (ingested below agent below operator). The
  refusal carries `shownBy` (older or newer), `captureOnly`, `lowerTrust`, the
  part's `status` and `edited`, whether a text has moved too. `force: true`
  waives it, with a moved text where there is one. A part no longer as read is
  answered first, so no caller is told to force what its read would refuse. The
  check is the store's (`part-review.ts`), so the CLI makes it too. An accept
  forced over the writer says so in its reply (`writerForced` in the value);
  the part's row does not record it: `accepted_forced` is migration 171's, true
  for a moved text alone.
- **A reject** records that the statement stands, and the pass does not propose
  that statement for the pair again. Of an accepted part, it takes the part off
  its thought and clears what the accept recorded. Either decision can be
  reversed by the other; none returns a part to pending.
- **Other refusals.** A decision that repeats the part's status is
  `REFUSED_PART_ALREADY_DECIDED` (409). Force on a reject, a decided `was` with
  no `was_at`, and a `was_at` with an undecided `was` are each
  `REFUSED_REVIEW_ARGUMENT` (400), by its `problem`. A note that holds a NUL
  character is refused as input (400), for this decision and a proposal's. No
  such part is `NOT_FOUND`
  (404): also the answer for a part the pass judged again at a text that moved,
  which is another part with another id.
- **The reply** says what the decision left and replaced, the read a later
  decision of the part passes (`was` and `was_at`), and who the row records as
  deciding it. The value carries `previousStatus`, `previousReviewedAt`,
  `reviewedAt`, `forced` and the reviewer's agent id and kind.
- **The listing gives the time:** a decided part's block has a `decided at:`
  line with the time whole, and its value `reviewedAt`.

On a brain short of migration 171 the tool faults: the MCP reply names the
file, and REST answers `FAILED` with Postgres's words, as it does for every
operation. The decision's transaction is READ COMMITTED by name, so a role or
database whose default is stricter still decides. Where 151 was applied again
by hand over 171, its six-argument form
stands beside the seven-argument one: this server's decisions are still made,
and preflight's `settled parts` row warns and names the file to apply.

## A write copied to another brain: `client_key` (SMD-3314)

A thought captured on two brains separately gets two ids, while an edit, a delete or a
`supersedes` names a thought by the id the brain that made it gave it. A client that
repeats a write on a second brain (the canary, SMD-2872) passes **`client_key`** on
`capture_thought`: a UUID, by convention the thought's id on the brain where it was
first written. The copy keeps it as `metadata.client_key`, one thought per key
(migration 112's unique index), and every name a write takes resolves to **the thought
with that id, else the one keeping it as its key**: `update_thought`'s,
`delete_thought`'s and `forget_thought`'s `id` (and the REST paths
`PATCH`/`DELETE /v1/thoughts/{id}` and `POST /v1/thoughts/{id}/forget`), and
the `supersedes` and `derived_from` of a capture or an edit; a forget takes every
thought its name is, not one (SMD-1723 PR 3). So the client sends the second brain
the same ids it sent the first. A thought a refresh copied has the same id on both
brains, and a key equal to it names that thought.

- **A key that names a thought already** (as its id or its key) returns that thought
  and writes nothing, with no model call: `Already captured — id …`, `keyed:
  "matched"` beside it (REST and MCP alike). A retried copy, or copies racing under one key, make one
  thought; the loser of a race is answered the same way.
- **A key naming the thought that holds this very text** is a re-capture of it
  (`keyed: "recaptured"`): merged as any write key's re-capture is (080), the key not
  sent again, so the copy takes what the first brain's re-capture merged.
- **A key that names nothing** is kept on the new row (`keyed: "recorded"`), and on
  a re-capture of text already a thought it is merged onto that row, as 080's merge
  takes a write key's metadata. A row already keeping another key keeps it
  (`keyed: "held"`, with `heldKey` when it is a key's shape): the reply says the
  key given was not recorded and names nothing here.
- **Only a key that can read** sends one. A capture-only key is refused
  (`REFUSED_CLIENT_KEY_SCOPE`, 403 over REST), as the match would tell it whether an id
  exists (SMD-1298), and its names stay ids. A key that is not a UUID is
  `REFUSED_CLIENT_KEY_SHAPE` (400).
- **The key is set once.** `metadata.client_key` in a capture's `metadata`, or a
  `metadata_patch` naming it, is `REFUSED_METADATA_SHAPE` (`reserved_key`). A deleted
  thought's key goes with it, and is free again. Keys are kept and compared in lower
  case: a `client_key` a caller's metadata set in upper case before 112 names nothing.
- An edit or a delete that reached its thought by a key says so (`, named by its
  client_key …`, `byClientKey` beside it); one by the thought's own id says nothing.
- **A key is set once**, in the database too: migration 112's trigger refuses a write
  that would give a keyed row another key (two keyed copies of one text racing past the
  servers' read of the row), with the write's event, and the server captures it again
  without the key and answers `held`. A name that is no uuid is `NOT_FOUND` for an edit
  or a delete.
- **What is named:** only a thought that has a name's id, or keeps it as its key.
  Reads (`fetch`, `GET /v1/thoughts/{id}`) take ids alone. A name that is both one
  thought's id and another's key names the one with the id. A thought each brain's own
  writers made (a board-sync row, a worker's output, anything captured before the copying
  began) has an id of its own on each brain, so a copied pointer to it resolves to
  nothing on the second brain and is refused there as an unknown id would be: a client
  copying writes drops such a pointer, or the write, on that brain. A copied edit drops
  the first brain's `if_unchanged_since` too, which the second brain's own `updated_at`
  never matches; and it keeps the first brain's order (a capture before the edit or
  delete of it), or a late capture after a delete would bring the thought back.

## Work claims (SMD-3598)

Every brain records who holds a ticket, or one piece of it, so two agents never
build the same change (migration 115, SMD-3597). Six tools reach it, each over REST
and MCP alike:

- **`claim_work`** (`POST /v1/claims`, write scope): a ticket (`SMD-3379`) and,
  optionally, a piece (`PR 1b-2`), a label, a lease (60 seconds to a week, four
  hours by default) and the caller's token to renew. On success the value carries
  a **token**, `wc_` and 64 hex digits, shown this once. It and `renew_claim` take
  where the holder works, `worktree`, `branch` and `session` (migration 167,
  SMD-5193): each claim or renewal that passes a field sets it (the latest
  wins), so a renewal from the worktree keeps the place current, the session
  included; a field left out is kept, and a field is replaced, never cleared.
  The store calls 167's `fill_work_claim_place` once the claim or renewal
  lands, a second call, so of two calls at once with different places the last
  fill to land wins; the fill writes nothing when nothing would change. Values
  are stored cleaned (white space folded, invisible marks deleted). A place
  field refuses the call only when it is neither a string nor null, holds a NUL
  character (SMD-5563), or is over 4000 UTF-16 code units; otherwise null or blank is none given, and one past
  its bound is not recorded while the claim or renewal lands. A field not given
  or not recorded leaves the claim's last value. Where the place is not all
  recorded, the answer says why, in the MCP reply's text too: `placeUnrecorded`
  is `before_167` (a brain without 167's columns), `fill_missing` (167's
  columns without its fill: an operator applies 167 again), `claim_changed`
  (the claim ended or changed hands between the two calls), or `not_filled`,
  with `placeFields` naming each field past its bound or with nothing left once
  cleaned (the others recorded), or none named where the fill failed. The
  claim stands but for `claim_changed`.
- **`renew_claim`** (`POST /v1/claims/{id}/renew`) and **`release_claim`**
  (`POST /v1/claims/{id}/release`), write scope: the caller's own claim, by its key
  and its token. `release_claim` takes `force` with a `reason` for an operator key,
  classified `operator` by its agent id; to end every live claim one holder holds in one
  call, an operator uses `release_holder_claims` (below).
- **`list_claims`** (`GET /v1/claims`, read scope): the live claims, of one ticket or
  one holder's key, or every claim with `include_ended`, by ticket then piece then
  claim time. `truncated` is true when more follow this page; page to the end with
  `after` set to the reply's `cursor` and the same `ticket`, `holder` and
  `include_ended` (migration 143's keyset cursor), `remaining` counting how many
  follow. A cursor carries the filters it was made under, so one passed with others
  — or any string that is not this listing's cursor — is refused `REFUSED_CURSOR`
  (400). Never a token. Each claim carries `renewals`, how many of its renewals
  landed (migration 152, SMD-4540): null for a claim made before the brain
  counted them. A count, not a sign of activity: how often a holder renews is
  set by its client (a Claude Code agent at each commit and push, and its
  session hook's timer where the claims hook is pasted; the agent runner when it
  publishes), and a live claim is held whatever it reads. Each claim also carries
  `waiting`, whose move it is (migration 158, SMD-4596; below), and its place,
  `worktree`, `branch` and `session` (migration 167), each the last value its
  holder's calls recorded, and null where none was recorded (none given, or not
  recorded) or the brain is before 167.
- **`claimed_neighbours`** (`GET /v1/claims/neighbours?ticket=…`, read scope;
  SMD-5137): the tickets near one ticket that hold an unreleased claim, live or
  lapsed: one Linear link away (parent or child, blocks, relates, duplicate; a child
  read off its own row's `child_of` or its parent's `parent_of`, migration 169
  (SMD-5218), so a child the brain holds no row for is still its parent's neighbour,
  and one both rows name is listed once), as the agenda's `claimedNeighbours` note
  says them for its rows (SMD-4517), or two through a Done, Canceled or Duplicate
  ticket linked to at most 20 Linear keys, over relates or blocks links at each of the
  two hops, which the note leaves out (SMD-5415). It answers `neighbours`, the nearest
  first, each with its `key`, `relation`, `via` and `claims` (a lapsed one first,
  each with its place, `worktree`, `branch` and `session`, as `list_claims` gives
  them, since SMD-5193 PR 3; the agenda's and plan_context's notes leave the
  place out),
  `waitingRead` and `waitingUnread` as `list_claims` says them, and `known`, whether
  the brain holds the ticket's own Linear row (053's source identity; SMD-5137 PR 2):
  false, the brain holds no row of its own for it (for example, not taken in, no
  ticket of this board, or deleted or forgotten), and an empty list then says
  nothing about the board; neighbours other links reach are still listed. A ticket
  counts as known only where its source row's thought still carries its key as
  `metadata.issue`, the key its links are read under. `known` is not freshness: it
  says the brain holds the row, not that board-sync has read the board lately. It
  needs SELECT on `thought_sources`, as the agenda does. The ticket is read as
  `claim_work` reads one (migration 115's rule); a value that is no ticket
  key is refused `REFUSED_CLAIM_INPUT` (400), never answered with none. For a known
  ticket, none is an empty list: what the brain's synced links show. The read runs
  under the agenda's 2-second ceiling, and past it the call fails. A role without
  the claims group is refused `CLAIMS_UNREADABLE` (503). The agent runner is to read
  it before it picks a ticket (SMD-5137 PR 3); a session can before it claims one.
  Never a token.
- **`set_claim_waiting`** (`POST /v1/claims/{id}/waiting`, write scope; SMD-4596,
  migration 158): a stamp saying whose move a claim is. `state` is `work` (in work)
  or `maintainer` (waiting on the maintainer), the holder's, with the claim's
  `token` as a renewal takes it; or `parked` and `lifted`, an operator key's, by
  its agent id, with no token. A `maintainer` stamp may name the work it waits
  behind (`behind_ticket`, `behind_piece`; a piece alone is a piece of the claim's
  own ticket), and any stamp a `note` of at most 500 characters. The answer is
  `{outcome, claim}`: `outcome` is `stamped`, or `unchanged` when the caller's last
  stamp said the same and nothing was written, so a client may stamp at every
  turn; `claim` carries its `waiting` as it reads now. A stamp is not a renewal:
  no lease moves and no renewal is counted. A park stands over the holder's
  stamps until an operator lifts it: a holder's stamp under a park is written,
  the claim still reads `parked`, and the stamp shows as `waiting.under`. A
  lapsed claim not yet released takes a stamp. Never a token in any answer.

**Who stamps** (SMD-4596 PR 4). Three clients, each where it knows the state:

- **A session's hook stamps `work`** when a prompt arrives, where the claims hook
  is pasted (`recipes/session-capture-hook/`, 1.13.0) and the worktree holds one
  live claim: a prompt means work has resumed. With several claims in one
  worktree it stamps none, since a prompt does not say which it is about, and
  the agent stamps each. It stamps nothing at a turn's end, since a turn can end
  while the session waits on its own run.
- **The agent stamps `maintainer`** when it hands back and the next move is the
  maintainer's, with a `note` saying what is asked and, for a pull request
  stacked on another, the work it waits behind (CLAUDE.md and AGENTS.md, "Claim
  your work", step 5). An agent whose client has no such hook stamps `work`
  itself when it resumes.
- **The agent runner stamps `maintainer`** over REST when it publishes its draft
  pull request (`scripts/agent-runner/publish.ts`), best-effort.

A brain whose release predates the stamps has no `set_claim_waiting`. Each
client then skips the stamp and carries on, and starts stamping by itself once
the brain has it. `parked` and `lifted` stay the operator's.

**A claim's `waiting`** is `{state, source, since, by, byKind, note, behind, under}`
on every claim `list_claims` lists and on `set_claim_waiting`'s answer:

- `state`: `work`, `maintainer`, `parked`, or null when unknown.
- `source`: where the state came from. `stamp`: a stamp says it, at `since`, by
  the key `by` (`byKind` its kind). `lease`: no stamp says it, or only a `work`
  stamp more than a day old, and the claim is live under a week's lease, which a
  session sets when its pull request opens; read as `maintainer`, with `since`
  null. A reading, not a stamp. `unknown`: neither.
- `note` and `behind` (`{ticket, piece}`, `piece` null for a whole ticket) are
  the stamper's own words: data. Over MCP the text quotes them on one line.
- `under`: the holder's newest stamp beneath a park, or the `work` stamp a lease
  reading is read over; null otherwise.

`list_claims` says whether the state was read: `waitingRead` is true, or false
with `waitingUnread` saying why, and then every claim's `waiting` is null and
says nothing. `before_158`: the brain has no migration 158. `ungranted`: the
server's role lacks SELECT on `work_claim_waits`, which a role granted the
`claims` group before 158 does; `migrate.ts --grant <role> --groups claims`
gives it, and preflight's `ticket claims` row says so. The listing itself still
answers in both cases. `claim_work`, `renew_claim` and `release_claim` answer a
claim with no `waiting` field: they do not read it. `set_claim_waiting` on a
brain before 158 is a fault naming the migration.

**The review list** (`review_list`, `GET /v1/review-list`, read scope; SMD-4596,
migration 159) answers what the maintainer should review or merge next, of the
work already claimed. Its rows are the live claims. A claim waiting on the
maintainer is ranked, whether a stamp says so or its week's lease is read so; a
claim of unknown state is listed after the ranked rows with `rank` null, the
oldest first; a claim in work and a parked one are left out and counted. The
input is `limit` (1 to 100, 20 by default), `rise_hours` (0 to 8760; absent, the
database's 24) and `weights`, the agenda's own, each a query parameter over REST
(`weights[unknown]=3`). The answer is `{items, total, ranked, unknown, leftOut:
{inWork, parked}, riseHours, weights, now}`, and each item:

- `rank`, and the claim: `id`, `issue`, `piece`, `holder`, `holderKind`, `label`,
  `claimedAt`, `expiresAt`, and its place, `worktree`, `branch` and `session`, as
  `list_claims` gives them (SMD-5193 PR 3; 159 builds none, so the store reads it
  beside the call by the rows' claim ids).
- `waiting`, as `list_claims` gives it. Its `source` says whether a stamp or the
  lease says the claim waits; a state read from the lease is never shown as a
  stamp.
- `level`, the level of the claim's ticket as the agenda counts it, and
  `levelTerm`, the term that gave it (stated, inherited, or unknown); `effective`.
- `risen`: the row has waited at least the rise age by its stamp, and stands at
  the top of its level. `waitedSeconds` is that wait. A row read from its lease
  has neither: its wait is not known.
- `gates`, the item that gave the row its key: `{key, piece, level, dueAt, from}`.
  `from` is `gated`, what the claim's ticket gates along blocks links, as the
  agenda reads it; or `queued`, the ticket of a row that waits behind this one.
- `behind`: `{ticket, piece, front, ring, deep}`, the work the stamp says the claim
  waits behind. `front` is the claim id of the ranked row on exactly that work,
  and the row is placed after it whatever its own level. The row is ranked on
  its own where `front` is null (that work is unclaimed, in work, parked or
  merged), where rows wait behind each other (`ring`), and past 10 links back in
  a chain (`deep`). `queued` counts the ranked rows placed behind a row.
- `size`: null. Nothing states a size yet (SMD-4600).

The order is the database's (docs/priority.md, "As built (SMD-4596)"). Over MCP
the text is a heading with the counts, a line a ranked row with its place, work,
holder, level, state and why it stands there, the rows of unknown state under a
heading of their own, and what was left out. A note, a piece and a holder's
name are their writers' words, quoted on one line. A weight the
database refuses is `REFUSED_WEIGHTS` (400), as the agenda answers it. On a
brain before 159 the read is a fault naming the migration. Under a role that may
not read `work_claims` or `work_claim_waits` it is a fault that names the table
and the fix, never an empty list; preflight's `review list` row says so before a
client meets it.

**The token** is a bearer secret to its key: anyone holding it under that key acts as
the holder. It travels in a JSON body, never a URL, and as a bind parameter, never
in a statement's text. It is in `claim_work`'s `claimed` reply alone: no refusal,
error message, request line or span carries it. A statement log prints bind values
whole unless `log_parameter_max_length` is 0; preflight's `ticket claims` row warns
when it, a failed statement's parameters (`log_parameter_max_length_on_error`),
sampled statements, a verbose or parameter-printing auto_explain, `debug_print_plan` or
pgaudit would. An agent keeps its token where only it reads it (a git-ignored file in
its worktree), and never writes it into a thought, commit, PR, ticket or log. The
session-capture hook blanks one (`[redacted:work-claim token]`) before a summary
leaves (SMD-3615). A plugin's `ctx.call` claims as its caller, as every write it
calls does.

**A refusal is an answer**, not an error:

| Code | Status | When |
| --- | --- | --- |
| `WORK_CLAIMED` | 409 | A live claim covers the work. `heldBy` names each claim: id, holder, kind, times and `ownKey` (the caller's own key holds it: another session of it, or this one without its token), never its label. On `claim_work`, `renewal: true` marks a call whose token names the caller's own unreleased claim on exactly this work, which makes it a renewal: that claim lapsed, and another covers its work, as `renew_claim`'s `WORK_CLAIMED` says. `renewal: "unread"` means the lease read that decides this failed. A token for other work, a token no claim has, or none gives no `renewal` (SMD-5097). |
| `CLAIM_LIMIT` | 409 | The holder already holds its cap of live claims — the operator's per-holder cap, or the built-in 50 — so a new claim is refused until one ends or an operator raises the cap (`set_work_claim_cap`). `cap` and `held` name the cap and the holder's live-claim count; a renewal is never capped (SMD-3606, migration 140). |
| `CLAIM_NOT_YOURS` | 403 | Not this key with this token. `forced: true` means a force refused: the key is no operator by agent id. `ownKey: true`: the caller's own key holds it under a token this call did not give. `set_claim_waiting` answers it for a `work` or `maintainer` stamp from any caller but the holder. |
| `CLAIM_RELEASED` | 409 | A renewal of a claim that ended: released, or `takenOver` after it lapsed (stop work on it). `claim_work` with the caller's own ended claim's token, on that claim's work, answers it too, rather than making a new claim (SMD-3654); on other work the token is ignored and a new claim made. `set_claim_waiting` answers it for any stamp of an ended claim, the holder's or an operator's. |
| `CLAIM_NOT_FOUND` | 404 | No claim with that id. |
| `REFUSED_CLAIM_INPUT` | 400 | An argument migration 115 refuses by its rule; `problem` names which (`ticket`, `piece`, `label`, `reason`, `token`, `lease`; `key_name`, a key named past 200 characters, is the deployment's to fix; `other`, a rule this server does not name). `set_claim_waiting` adds `note` and `behind` (migration 158: something to wait behind on a state other than `maintainer`, a blank piece, a claim waiting behind its own work), and answers `token` for a `work` or `maintainer` stamp sent without one. |
| `REFUSED_CLAIM_KEY` | 403 | An ingested (importer's) key, which cannot claim. |
| `CLAIM_CAP_UNATTRIBUTED` | 503 | `set_work_claim_cap` could not get the key's agent id to tell whether it is an operator: `cause` `registry_away` (retryable, with Retry-After) or the registry set up wrong (no Retry-After: an operator acts). As `PRIORITY_UNATTRIBUTED`, for the cap setter (SMD-3606 PR 1b). |
| `RELEASE_HOLDER_UNATTRIBUTED` | 503 | `release_holder_claims` could not get the key's agent id to tell whether it is an operator: `cause` `registry_away` (retryable, with Retry-After) or the registry set up wrong (no Retry-After: an operator acts). As `CLAIM_CAP_UNATTRIBUTED`, for the holder-release (SMD-3606 PR 3). |
| `LISTEN_ORDER_UNATTRIBUTED` | 503 | `end_listen_streams` could not get the key's agent id to tell whether it is an operator: `cause` `registry_away` (retryable, with Retry-After) or the registry set up wrong (no Retry-After: an operator acts). As `CLAIM_CAP_UNATTRIBUTED`, for an order that ends one caller's listen streams (SMD-4493 PR 3a). |
| `LOGGED_SEARCHES_UNATTRIBUTED` | 503 | `list_logged_searches` could not get the key's agent id, which tells an operator's key (every key's searches) from any other (its own): `cause` `registry_away` (retryable, with Retry-After) or the registry set up wrong (no Retry-After: an operator acts) (SMD-5056). |
| `LISTEN_ORDER_TOO_SOON` | 409 | `end_listen_streams`: the name's latest order is younger than the least time between two orders on one name, 20 minutes. `orderId` is that order and `orderedAt` when it was made, `leastSeconds` the least time, and `againAt` when the next may be made. Not retryable as it stands: wait until then (SMD-4493 PR 3a). |
| `SUBJECT_REPO_UNATTRIBUTED` | 503 | `set_subject_repo` could not get the key's agent id to tell whether it is an operator: `cause` `registry_away` (retryable, with Retry-After) or the registry set up wrong or refusing (`registry_misconfigured`, `registry_refused`: not retryable until an operator acts). |
| `SUBJECT_REPO_TOO_MANY_KEYS` | 409 | `set_subject_repo`'s mapping would move more keys than one mapping takes: `keys`, `targets` (null where the keys alone passed the cap) and `max`. Nothing is set; batching is SMD-4559. |
| `REFUSED_SUBJECT_REPO_INPUT` | 400 | `set_subject_repo`: `problem` `remap_needs_repo`, a remap with no repository to move the keys to. |
| `CLAIM_UNATTRIBUTED` | 503 | The registry cannot give the caller's agent id: `cause` `registry_away` (retryable, with Retry-After) or the registry set up wrong (no Retry-After: an operator acts). `forced: false`: a renew or release of the caller's own claim, made under that id, with that claim's token (checked against its hash), the claim unreleased; or a `claim_work` with that token on exactly that claim's work while it is unreleased, live or lapsed, which 115 would otherwise read as another's: refused WORK_CLAIMED while live, taken over once lapsed (SMD-3705). On a renew and on that `claim_work`, `lapsedAt` when the claim's lease had run out (a release carries none): another claim may cover its work by now, so list the ticket's claims before carrying on. `forced: true`: a forced release, or `set_claim_waiting`'s `parked` or `lifted`, each of which needs the id to classify an operator. A `parked` or `lifted` from a key the registry does not classify operator is `REFUSED_NOT_OPERATOR` (403), as the operator-only tools below answer it. On `set_claim_waiting`'s `work` or `maintainer`, `forced: false` as on a renewal: the token is the claim's, so keep it. |

**Each case points at its handling** (SMD-5061). The claim rule's reference,
`docs/work-claims.md`, has a section for each claim tool's code (check 62 fails
one without). Over MCP, a claim tool's refusal ends by naming its code's
section, as `(claim rules: docs/work-claims.md, "CLAIM_UNATTRIBUTED")`. A
renewal that revived a lapsed claim, a claim or renewal on a closed ticket, and
`already_released` name their sections the same way. A reply's pointers come
together at its end, after all its words: a renewal both lapsed and on a closed
ticket names two. The reply's own words stay as they were, so a reader of the
reply's start reads it as before; the session hook's markers don't count a
trailing pointer toward their cut (1.13.8). Check 62 needs a heading for every
section a pointer names. Over REST the code is the key, since the sections are
named by it.

A whole ticket and any of its pieces are the same work; two different pieces are not.
Each call is one statement, so its own READ COMMITTED transaction holding one ticket's
lock (115's rule). A role without the `claims` grant group has the claim calls fail,
naming `work_claims`, and nothing else. Preflight's `ticket claims` row checks the
functions, the grant and the log setting. The `worker claims` row, named `work
claims` before this ticket, is migration 015's: it keeps two workers off one thought.

**A closed ticket keeps no claim** (migration 118, SMD-3600). After each pass,
board-sync (`db/sync-linear.ts`) releases every unreleased claim, live or lapsed, on a
ticket the brain records as Done, Canceled or a Duplicate, with the reason
`<ticket> closed: <status> (<type>); <run>`.
- `claim_work` on such a ticket still claims, and says the claim will go
  (`ticketClosed`: the status and its type).
- A renewal of a claim board-sync ended answers `CLAIM_RELEASED` with
  `ticketClosed: true`: done if the holder's work merged, else the ticket closed
  under it (tell the user), never a release to ask about claiming again. Only
  118's own reason, by a releaser neither an operator nor an agent, counts.
- `renew_claim` on such a ticket, before the release, says the claim will go, as
  `claim_work` does.
- A release after it answers `already_released`, naming who ended the claim and why.

No tool reaches the release. A row is trusted as the board's only under
`source: "linear"`, which `capture_thought` and `update_thought`'s patch refuse
to every key (`REFUSED_SOURCE_RESERVED`, 400 over REST). A write key can still
edit the board's own rows (a ticket key, a delete, a `supersedes` at a head) and
so end a ticket's claims, as it can already mislabel `moved`.

## Priority assertions (SMD-3664)

A key states how much an item matters, and every statement is kept (migration 116,
SMD-3663; `docs/priority.md`). An item is a thought (its id), a ticket (its key) or an
entity (its id), addressed by its kind and key, or an open item (`item`, its id: migration
117, SMD-3665). These tools reach it, each over REST and MCP alike:

- **`set_priority`** (`POST /v1/priorities/{kind}/{key}`, capture scope): a level, 0
  none to 5 critical, and optionally `due_at`, `not_before`, `due_ref` (another item
  whose due time this one takes), a `reason` and `inferred`. A time is an instant with
  its offset, or a date: a due time by the end of that day (the next day's start in UTC,
  SMD-3778), a not_before from its start. The maker is the key,
  its tier the key's (operator, a declared priority source, agent, inferred), never an
  argument's. The caller's new statement on an item replaces its earlier one there; the
  same statement again is `unchanged`, nothing written. The reply names what it
  replaced and the item's winner, the lowest tier's newest statement. A ticket and
  its own board-sync rows are one item (SMD-4127, migration 133): a statement on
  either replaces the caller's on the other, and the winner is the two's. The reply
  names the item asked (`item`) and every statement it replaced (`closed`, newest
  first, each on its own item; SMD-4238, migration 138); `replaced` is the newest.
  `overrideFinding` (SMD-5390, migration 172) is what the write's override step did:
  where the winner is a declared source's statement and an agent-tier key's newest
  there states another level, the brain opens an override finding at once for an
  operator to decide. `{id, status, step}`, step `found` (opened), `reopened` (the
  item's newest moot override from within its window open again, one row while a
  level flaps), `refreshed` or `unchanged` (pending already), `suppressed` (an
  operator decided it at these same levels — the source's level and each agent's
  level as they were — so a level said again raises nothing: `id` and `status` that
  decision's) or `moot` (this write ended it); null when there is nothing to say, the
  step was skipped (the scan running, or a role without the findings' grants), or
  the key is capture-only, which is never shown it, as the winner. The text says it,
  naming `review_priority_finding`.
- **`clear_priority`** (`DELETE /v1/priorities/{kind}/{key}`, capture scope): closes
  the caller's own statement, never another key's, and names the winner after. On a
  ticket or one of its rows it closes the caller's statements on both, and the reply
  names the item asked (`item`) and every statement closed (`closed`, newest first;
  `assertion` is the newest), and `overrideFinding` as `set_priority`'s does (a clear
  that closed nothing runs no step).
- **`priority_history`** (`GET /v1/priorities/{kind}/{key}`, read scope): the winner
  and its level (null: unknown, not low), and every statement in the order written,
  each with its maker, tier, reason and how its window closed. A ticket's history and
  each of its rows' are one list, each statement naming its own item, and the text says
  where one stands when it is not on the item asked. `exists: false` is an
  item since removed, whose statements are kept, closed since migration 136
  (SMD-3711) with the reason `deleted`.
- **`set_priority_weights`** (`POST /v1/priority-weights`, write scope; SMD-4193 PR 2,
  migration 132): the operator's weights, which every read takes as its defaults (the
  agenda, plan_context's board, search's `priority_weight` and `min_priority`), by
  name over the built-in ones; `{}` clears them. A call's own `weights` still override
  them. Past the scope, the database admits a key the operator classified `operator`,
  by its agent id, alone: any other is refused `REFUSED_NOT_OPERATOR` (403). A name
  or a value out of range is refused `REFUSED_INPUT` (400), cap below
  `unblocks_many_at` `REFUSED_WEIGHTS` (400). The answer is `{changed, weights,
  previous, setAt, setBy, caller}`: `changed` false means the weights given were those
  standing, and nothing was written; a replaced setting stays as history.
  `brain_info`'s `database.priorityWeights` shows the one standing. A stored setting
  the database refuses fails the agenda and a ranked search (500, its message naming
  the setting and the weight) until an operator sets it again or clears it; a search's
  priority labels and `plan_context`'s board say only that they were not read.
- **`set_work_claim_cap`** (`POST /v1/work-claim-cap`, write scope; SMD-3606 PR 1b,
  migration 140): the operator's per-holder cap on how many live work claims one key
  may hold, which `claim_work` enforces — a new claim past it is refused `CLAIM_LIMIT`,
  a renewal of the holder's own never. `null` clears it, so the built-in 50 stands. Past
  the scope, the database admits a key the operator classified `operator`, by its agent
  id, alone: any other is refused `REFUSED_NOT_OPERATOR` (403); a cap out of range (1 to
  100000) is refused `REFUSED_INPUT` (400) by the schema. While the agent registry
  cannot give the key's agent id the call is refused `CLAIM_CAP_UNATTRIBUTED` (503,
  retryable), as `set_priority_weights` answers `PRIORITY_UNATTRIBUTED`. The answer is
  `{changed, cap, previous, setAt, setBy, caller}`: `changed` false means the cap given
  was the one standing, and nothing was written; a replaced setting stays as history.
  `brain_info`'s `database.workClaimCap` shows the standing cap — built in, the
  operator's, or the operator's refused.
- **`release_holder_claims`** (`POST /v1/claims/release-holder`, write scope; SMD-3606 PR 3,
  migration 145): the operator ends every live claim one holder holds in one call — the undo
  of a claim hog, where `release_claim` ends one claim by id. `holder` is a key's name (as
  `list_claims` shows it, surrounding white space ignored) and `reason` is kept on each
  released claim as history; only the holder's live claims (unreleased and unexpired) end,
  its lapsed and released claims and every other holder's standing, and a holder with none
  ends 0. Past the scope, the database admits a key the operator classified `operator`, by
  its agent id, alone: any other is refused `REFUSED_NOT_OPERATOR` (403); while the registry
  cannot give the key's agent id the call is refused `RELEASE_HOLDER_UNATTRIBUTED` (503,
  retryable), as `set_work_claim_cap` answers `CLAIM_CAP_UNATTRIBUTED`. The answer is
  `{holder, released, claims}`: `released` the count ended, `claims` each ended claim's id,
  ticket and piece (bounded by the per-holder cap, since the cap holds how many live claims
  a holder may have).
- **`end_listen_streams`** (`POST /v1/listen-streams/orders`, write scope; SMD-4493 PRs 3a
  and 3b, migration 160): the operator orders one caller's listen streams ended, the lever short
  of restarting `mcp` (`docs/mcp-listen-streams.md`, decision 4). `name` is the caller's
  whole name, 1 to 512 characters, exactly as keyed `/health` shows it under `listen`; it
  is taken as given, white space and case counting, and is not looked up, so an order for
  a name that holds no stream is taken and ends nothing. `reason`, 500 characters
  at most, is kept with the order, its white space collapsed, and may not be blank
  once cleaned of control and zero-width characters; neither may hold a NUL or a
  lone surrogate. The order is a row in `listen_stream_orders`, kept for ever; no
  operation lists the orders, and a reader of the database does. The answer says the
  order was made, never what it ended: `{order: {id, name, reason, orderedBy,
  orderedAt}, leastSeconds, againAt}` over REST; the tool's value carries the order's
  `id` and `orderedAt`, and its `caller` and `orderedBy` where each is a plain name
  (printable ASCII with no space, 200 characters at most) and null otherwise, the text
  giving the name whole, in quotes. Each order has every live client of the caller open
  its stream again, so a second on one name inside 20 minutes is refused
  `LISTEN_ORDER_TOO_SOON` (409) with the order in the way and `againAt`: five orders then
  span 80 minutes at the least, under the five reopens in an hour after which a client
  waits. Past the scope, the database admits a key the operator classified `operator`, by
  its agent id, alone, a token caller so classified among them: any other is refused
  `REFUSED_NOT_OPERATOR` (403), before anything of the name's orders is read; while the registry
  cannot give the key's agent id the call is refused `LISTEN_ORDER_UNATTRIBUTED` (503,
  retryable where the registry is away), and the lever is the restart again. The MCP
  server reads the order on its once-a-minute pass and ends the streams that name
  opened before it, once for each order, each recorded `ordered`
  (`deploy/README.md`, "An operator can order one caller's streams ended"): the
  REST core holds no stream, and an order made while the pass has no answer, or
  cannot read the orders, waits for the pass that reads it. The MCP server
  holds listen streams since SMD-4347's last pull request; until then the tool's
  description and its text said that an order had nothing to end.
- **`set_subject_repo`** (`POST /v1/subject-repo`, write scope; SMD-3887 PR 3b-2,
  migrations 153 and 155): the operator names the repository, `<owner>/<repo>` as
  GitHub names it, that the brain's bare `pr:` and `version:` subject keys stand in, or
  clears it with `null`. Setting one maps every standing bare key to its scoped twin
  (`pr:12` to `pr:<owner>/<repo>#12`) in the same call, a pull request's key to the
  repository its own GitHub link names first; from then on a pass writes scoped keys,
  and `thread` reads a bare key as the repository's. `remap_previous: true` also moves
  the keys scoped to the repository it replaces, to correct a mistaken one; by default
  they stay. The repository is trimmed and lowercased, and one 153's rule refuses is
  refused `REFUSED_INPUT` (400) by the schema; a remap with no repository is refused
  `REFUSED_SUBJECT_REPO_INPUT` (400, `problem` `remap_needs_repo`). Past the scope, the
  database admits a key the operator classified `operator`, by its agent id, alone: any
  other is refused `REFUSED_NOT_OPERATOR` (403); while the registry cannot give the
  key's agent id the call is refused `SUBJECT_REPO_UNATTRIBUTED` (503, retryable as
  `set_work_claim_cap`'s `CLAIM_CAP_UNATTRIBUTED`). A mapping past its cap (2,000 keys,
  their targets counted beside them) is refused `SUBJECT_REPO_TOO_MANY_KEYS` (409:
  `keys`, `targets`, null where the bound on the keys alone refused, and `max`), nothing
  set; batching is SMD-4559. On a database with 153 and not 155 the call faults, nothing
  set: 153's setter would scope a key to the setting's repository where its link names
  another. The answer is `{changed, repo, previous, setAt, setBy, mapped, closedAlone,
  unscopable, remapped, keys, thoughts, caller}`, with `remapSkipped` (`standing`,
  `none_before` or `refused_before`) when `remap_previous` could move no scoped key.
  `brain_info`'s `database.subjectRepo` shows the one standing; a replaced setting stays
  as history.
- **`list_priority_findings`** (`GET /v1/priority-findings`, read scope; SMD-3671 PR 2,
  migration 142): the priority review's findings, which sleep's scan proposes —
  `stale`, `overdue`, `disagree` and `settled` (`db/README.md`, migration 142), and
  `override` (migration 172: the source's level wins and an agent-tier key's newest
  states another, which `set_priority` opens at once too). `status`
  (`pending` by default, `accepted`, `rejected`, `moot` or `all`), `kind` (one of the
  five), `limit` (1 to 200, 20 by default) and `after` (the previous page's
  `cursor`). The answer is `{status, kind, total, before, findings, cursor}`: `total`
  counts every finding matching, `before` those ahead of the page, and `cursor`, while
  more follow (null at the end), is the last listed row's place, made under the status
  and kind asked: one passed with others is refused `REFUSED_CURSOR` (400), `made`
  naming the status and kind it was made under. A place, not an offset, so: every
  finding that stood in the listing's status when paging began, and still does, is
  listed: none is skipped. One that changes status, or one a scan adds, while paging
  can be missing from the pages, and under `all` a decided one can be listed twice. A
  listing with no cursor shows the current state. The pending come oldest found first; the rest most
  recently decided or mooted first, ties by id. Each finding is `{id, kind, item: {kind, key}, status, statements,
  evidence, windowDays, foundAt, refreshedAt, mootAt, decidedAt, decidedBy, note,
  outcome, suppressedUntil}`: `statements` are read out of the evidence (a stale or
  settled finding's statements; a disagreement's operator and source, and an
  override's agents and source, each with its `role`; an overdue finding names a due
  time, so none), and `evidence` keeps the rest
  (a stale finding's `last_activity` and `window_days`, an overdue one's `due_at`,
  `due_from` and `level`); `outcome` is what an accept's writer
  answered, in the shape `review_priority_finding`'s reply gives it (null for a
  reject). A stored answer this server does not read (a later writer's shape) is
  null with `outcomeUnread: true`, the finding still listed; so is one of a kind or a
  status or item kind this server does not know, kept as written with `kindUnread`,
  `statusUnread` or `itemUnread`. A brain before 142 faults (500), the MCP text naming the migration.
- **`review_priority_finding`** (`POST /v1/priority-findings/{id}/review`, write scope;
  SMD-3671 PR 2, migration 142): an operator's decision on a pending finding.
  `decision` is `accept` or `reject`; an accept takes `level` (0 to 5, with `due_at`
  if wanted, a time with its offset or a date) or `clear: true`; `note` up to 2000
  characters. An accept states the operator's own statement on the item through
  `assert_priority` — the level the operator's own statement there already has
  re-confirms it, keeping its start (unless after a due time given), its due
  reference (unless the finding is overdue or a due time is given), its reason with
  no note, and its due time while still ahead (unless one is given) — or closes the
  operator's own statement there through `clear_priority`; a reject writes nothing.
  Either holds the same finding back for its window while its statements are those
  decided on. Past the scope, the database admits a key the operator classified
  `operator`, by its agent id, alone: any other is refused `REFUSED_NOT_OPERATOR`
  (403), and while the registry cannot give the key's agent id `PRIORITY_UNATTRIBUTED`
  (503), as `set_priority_weights` answers. The answer is `{id, kind, item, status,
  outcome, assertion, closed, winner, suppressedUntil, caller}`: `outcome` is
  `asserted`, `unchanged` (re-confirmed) or `cleared`, null for a reject. A decision
  142 recorded whose writer's answer this server does not read (a brain migrated
  ahead of it) is still answered made, `outcome` and `assertion` null with
  `answerUnread: true`, never a failure a retry would meet as `NOT_PENDING`. 142 asks
  who may decide before whether the arguments go together, so a key that may not is
  told so, whatever it sent; the schema refuses
  a level off the scale, a note past 2000 characters (counted as 142 counts them, a
  character past the BMP one) or an id that is no uuid (`REFUSED_INPUT`). A due time
  Postgres cannot read (a year 0000, or past 9999) is `REFUSED_PRIORITY_INPUT` with
  problem `time` (naming `due_at`), as `set_priority` answers it; it is refused binding
  the call, after the server's agent-id check and before 142's operator check, so any
  key with an agent id is told so, and told nothing about the finding.

**A capture-only key** reaches the two writers (decision 10): migrations 116 and 117
let it state a priority on a thought it captured or an open item it opened, while
nobody else has taken it, and refuse it
anything else alike whether the item exists or not. It is never shown the winner
(`winnerShown: false`, and no word of one), and it has no read tool, so no history.
The server states the key's scope in the envelope it passes (`write` or `capture`),
which 116 requires. A plugin's `ctx.call("set_priority", …)` states a priority as its
caller; a hook's principal is capture-scoped.

**A refusal is an answer**, not an error:

| Code | Status | When |
| --- | --- | --- |
| `ITEM_NOT_FOUND` | 404 | The brain holds no such item: `item` names it as 116 keys it (a ticket upper-cased), `which` whether it was the item or the due reference. `priority_history` answers it for an item nobody stated a priority on. |
| `ITEM_NOT_YOURS` | 403 | A capture-only key on anything but a thought it captured or an open item it opened, which nobody else took, or a due reference to one. |
| `REFUSED_PRIORITY_INPUT` | 400 | An argument 116 refuses by its rule; `problem` names which (`kind`, `key`, `level`, `not_before` after `due_at`, `due_ref` naming its own item, half given or malformed, `reason`, `time` — a due time Postgres cannot read, such as a year 0000; `key_name` is the deployment's to fix; `other`). A level off the scale is the schema's 400 first. |
| `PRIORITY_UNATTRIBUTED` | 503 | `set_priority` by a capture-only key whose agent id, which proves its own thoughts, the registry was asked for and did not give: `cause` `registry_away` (retryable, with Retry-After) or the registry set up wrong (an operator acts). Said after 116/117 answer ITEM_NOT_YOURS, so a plugin's call 117 grants goes through (SMD-3665 PR 2). A principal with no agent id by design (a plugin hook's) is answered by 116/117. `clear_priority` runs first, since 116 finds a key's statements by the registry's id for its name too; only a clear that closed nothing while the lookup failed answers this. |
| `READ_ONLY_KEY` | 403 | A read key's principal reaching a writer through a caller of the core's own; the manifest gives a read key neither writer. |
| `REFUSED_FINDING_INPUT` | 400 | `review_priority_finding`'s arguments do not go together: `problem` is 142's error — `ACCEPT_NEEDS_OUTCOME` (an accept with neither a level nor clear, or both), `BAD_OUTCOME` (a level, a due time or clear on a reject, a due time without a level, or a settled finding accepted with a level above 0), `BAD_DECISION` or `BAD_NOTE`. Asked by 142 after who may decide: another key is refused `REFUSED_NOT_OPERATOR` whatever it sent. |
| `REFUSED_FINDING_DECISION` | 409 | The finding's state refuses the decision, which decided nothing: `problem` `NOT_PENDING` (decided or moot already, `status` which), `NOTHING_TO_CLEAR` (the operator holds no statement on the item; state 0 to outrank another maker's), or `WRITER_REFUSED` (the writer refused the outcome, `writerCode` its code, such as `ITEM_NOT_FOUND`); the finding stays pending but for `NOT_PENDING`. |

`review_priority_finding` also answers `NOT_FOUND` (404) for a finding not there, and
`WRITE_SCOPE_REQUIRED` (403) for a key without write scope met through a caller of the
core's own (142's `NOT_WRITE_SCOPE`).

Each writer is one statement, its own READ COMMITTED transaction holding its item's
lock (116's rule); the history reads the winner and the statements in one statement.
A role without the `priority` grant group has the priority calls fail, naming the
table, and nothing else. Preflight's `priority` row checks the functions and the grant.

## Open items (SMD-3665)

An open item is a to-do, a commitment or a plugin's task: an id, its text, an optional
owner and due time, and a status — `proposed`, `open`, `done` or `dropped` — with every
change kept as an event made by a key (migration 117, SMD-3665 PR 1). Seven tools reach
it, each over REST and MCP alike:

| Tool | REST | Group | Answers |
| --- | --- | --- | --- |
| `open_item` | `POST /v1/items` | capture | `{outcome: opened\|unchanged, item, event, note}` |
| `update_item` | `PATCH /v1/items/{id}` | capture | `{outcome: updated\|unchanged, item, event}` |
| `set_item_status` | `POST /v1/items/{id}/status` | capture | `{outcome: changed\|unchanged, item, event, mooted}` |
| `propose_item_close` | `POST /v1/items/{id}/proposals` | capture | `{outcome: proposed\|unchanged, proposal, replaced, item}` |
| `decide_item_close` | `POST /v1/item-proposals/{id}/decision` | capture | `{outcome: accepted\|rejected, proposal, item, event}` |
| `item_history` | `GET /v1/items/{id}` | read | `{item, events, proposals}` |
| `list_items` | `GET /v1/items` | read | `{items, truncated}`, each item with `overdue` and `pendingProposals` |
| `agenda` | `GET /v1/agenda` | read | `{items, total, unknown, leftOut, blockedAbove, boardSync, claimsRead, claimsLive, keyed, order, weights, neighboursUnread, neighboursWaitingUnread, now}`: the read for "what should I work on next?" (SMD-5392: `plan_context` is for planning a request already in hand, and carries this read's first 3 rows); open tickets and open items ranked by effective priority (migrations 123 and 124); among items of one level plus urgency by the sooner due time, then what the item gates (migration 156, SMD-4594: the highest stated level, then the soonest due time, of one open item behind it along blocks links), then the unblocks term, then the more open items it unblocks (migration 137, SMD-4264), then kind and key; each with its terms, claims and blockers, its `gates` (`{key, level, dueAt, hops}`, null for none and from a brain before 156) its `scoreRank` (the place the score alone gave it: the list does not always follow `effective`) and its `movedBy` (what put it above a row whose score's place is better: `gates`, `due`, both or neither; over MCP such a row says which item it blocks, or that its own due time moved it), a ticket with its `status` and `statusType`; `blockedAbove` (migration 157, SMD-4594; null with `include_blocked` and from a brain before 157) names the blocked items whose level is at or above the first listed row's, which the list only counts in `leftOut.blocked`: `{floor, total, items}`, the first 10, the higher level first, each with `counted` (the level compared: its stated `level`, else the one it inherits, `inheritedFrom`, or the unknown weight), its `blockers`, `claimed`, its `startable` (the first 5 rows of this agenda at the end of its chains of blockers: `{key, rank, hops}`), `startableTotal`, `roots` (every such end, a row or not) and `noWayOut` (its own blockers on a blocks ring, or behind one); a started ticket no live claim covers is left out unless `include_started` and counted in `leftOut.started` (a claimed one is `include_claimed`'s, or holder `mine`'s); `claimsLive` is how many live claims this brain records (0: no claim could leave anything out); `unknown` counts the items in `total` with no priority; holder `mine` on a database role without the claims group is refused 503 `CLAIMS_UNREADABLE`; `order=due` (migration 129, SMD-4192) lists the items with a due time first, soonest first, then the undated by priority (a stated None counts as undated), the answer's `order` saying which was applied; on a brain before 129 it is refused 503 `ORDER_UNAVAILABLE`; `weights[name]=value` (SMD-4193) overrides the default weights by name for this call, echoed as `weights` (null without), a bad one refused 400, naming it (`REFUSED_INPUT` for a name or a range, `REFUSED_WEIGHTS` for cap below `unblocks_many_at`); each listed ticket's `claimedNeighbours` (SMD-4517) names the tickets one Linear link away from it holding an unreleased claim, live or lapsed, one holding a lapsed claim first — not those two links away through a settled ticket, which `claimed_neighbours` also lists (SMD-5415) — each `{key, relation, via, claims}`, `via` null, an open item's empty: a note read after the list was decided, under a 2-second ceiling, which moves no row; null when that read did not answer, `neighboursUnread` saying why (`deadline`, `failed`, or `claims_unread` where `claimsRead` is false), and, where the notes hold a live claim, `neighboursWaitingUnread` says why their claims carry no `waiting` state, if they do not |
| `plan_context` | `POST /v1/plan-context` | read | `{request, knowledge, board, specs, procedures, tools, gaps, notes, deadlineMs}` (SMD-2684; `notes` SMD-3671): what the brain holds for a request in one read, for planning a request already in hand; choosing what to work on next is the agenda's question. `knowledge` is search_thoughts' hybrid arm with `prefer_current`, each hit labelled as there; `board.top` the agenda's first 3 rows whatever the request (SMD-5392: in a second agenda call beside the board's, as the agenda answers with no argument, each its place, kind (ticket or open item), key, title cut to 40 characters, score and whether the board lists it too, with how many the agenda ranks and whether claims were read (claimed work may be among the rows where not), or why they were not read; on a board not read too); `board` the tickets those hits name in one agenda call (migration 126's `keys` scope: blocked, claimed and started ones listed and said, the settled and unknown-type ones under `others`, those not yet startable under `waiting`; the first 15 each with the agenda's `claimedNeighbours`, SMD-4517, in what is left of the deadline, a note in `notes` when not read, and one for a waiting state not read where a live claim is still said after the budget); `specs` and `procedures` not available, naming the tickets they wait on; `tools` those this key's scope may call; `gaps` what it could not find, as values, little on this among them (SMD-4212: the best similarity of the first 8 hits under 0.74, the bar measured on qwen3-embedding:4b@1024; on another embedding a `little_not_measured` note says so, a note and not a coverage gap). One deadline bounds the query's embedding (stopped 2 s before it, leaving the board a reserve; then exact matches alone) and the board (past it, or failing, a gap; its agenda rows past it say they were not read). The board reads up to 500 named tickets, lists 100, and counts the rest. The reply is held to a budget (SMD-4191), about 16,400 to 18,100 characters at the default 8 hits and about 62,600 for the largest shape tested (55,700 before SMD-4517 PR 2's claimed neighbours, about 740 less before SMD-5392's agenda rows at their longest; about 3,400 and 8,100 more with settled parts on every hit, each with its marks): each hit's text cut to its share of 1,200 characters, never through a character (`contentChars` the whole); a hit's labels to 2 claims, 2 relations, 3 priorities and 1 settled part with its statement to 80 characters, and its topics, people and action items to 3, 3 and 2 of at most 60 characters; the board to 15 open tickets with 72-character titles, 3 blockers, one holder of each kind and one claimed neighbour with one of its claims kept whole (each line saying how many more), and the rest by key, settled ones past five by key and past 40 counted, 10 not yet startable, 20 missing keys; what is left out, and each text or title cut short, counted in a `trimmed` entry among the gaps, which is a cut and not a coverage gap, while a metadata item or a settled statement cut short ends in an ellipsis and is counted nowhere. A query_log row of its own kind (126), saying why a board was not read |

- **Capture proposes items** (SMD-3665 PR 3a). A capture that writes a thought opens a
  `proposed` item for each distinct non-blank action item the extractor reads from it, at
  most 20, from that thought and by the capturing key; a re-capture proposes none, and the
  capture never fails for it. `db/backfill-open-items.ts` does the same for thoughts
  captured before, and for a capture whose items were not proposed.
- **Plugins keep their rows' items** (SMD-3665 PR 3b). home-maintenance's tasks and
  family-calendar's one-time dates still to come are `proposed` items standing for their
  rows, due at the task's `next_due` or the date's day, kept by the SDK's `keepRowItem`
  through `ctx.call`: a logged one-time task settles its item done, and each plugin's
  `sync_open_items` keeps every row's at once (plugins/README.md).
- **Opening.** An item read from a thought (`origin_thought`) is noted at that thought's
  capture time, so an old to-do reads as old. The same thought and text again is the item
  already there (`unchanged`, nothing written), and so is a plugin's row. `proposed: true`
  marks an item inferred rather than stated (the extractor's, SMD-3665 PR 3), which reads as
  not yet open until a write key confirms it.
- **Closing.** `set_item_status` settles (`done`, `dropped`) or reopens (`open`), and
  settling moots the item's pending proposals. A proposed close (`propose_item_close`, with
  the thought that shows it and a label such as `resolves`) never closes the item: a key
  other than its proposer accepts it (`decide_item_close`), or it is rejected.
- **A capture-only key** reaches the five writers, as it reaches `set_priority`: it opens
  items, from a thought only if it captured that thought, and changes only an item it
  opened that no other key has changed since. It may dismiss its own proposed item but never
  confirm one. It is shown an existing item only if it is its own, and it has no read tool.
- **A plugin** calls the writers through `ctx.call` as its caller. The call stamps the
  plugin's name on the envelope, never an argument, and a plugin row's item is the
  plugin's: its hook (`hook:<plugin>`, capture scope, no agent id) opens, changes and
  settles the items its rows stand for, and states priorities on them; another plugin's may
  not. A write key changes such an item through the plugin's row (the maintainer,
  2026-11-03).
- **Times** are ISO 8601: a time with its offset, or a date (due by the end of that day,
  the next day's start in UTC: SMD-3778), as `set_priority` takes them. An item is not
  overdue on its own due day. `null` in `update_item` clears the owner or the due
  time.

**A refusal is an answer**, not an error. An item is named `{kind: "item", key: <id>}`:

| Code | Status | When |
| --- | --- | --- |
| `ITEM_NOT_FOUND` | 404 | The brain holds no such item. |
| `ITEM_NOT_YOURS` | 403 | A capture-only key on an item it may not change, or with a thought it did not capture as origin or evidence, answered alike for an item that is not there; `item` null for a proposal it may not decide. |
| `CONFIRM_NOT_YOURS` | 403 | A capture-only key confirming a proposed item, directly or by reopening it. |
| `ORIGIN_NOT_FOUND` | 404 | The origin thought is not in the brain. |
| `EVIDENCE_NOT_FOUND` | 404 | The evidence thought is not in the brain. |
| `ITEM_SETTLED` | 409 | A close proposed on an item done or dropped already. |
| `PROPOSAL_NOT_FOUND` | 404 | No such proposed close (told to a write key alone). |
| `PROPOSAL_DECIDED` | 409 | The proposal was decided, or is moot, already. |
| `PROPOSAL_YOURS` | 403 | A proposer accepting its own proposal. |
| `REFUSED_ITEM_INPUT` | 400 | An argument 117 refuses: a malformed id, a due time that is no ISO date, a text past its length, a plugin row with no plugin. |
| `ITEM_UNATTRIBUTED` | 503 | A capture-only key whose agent id, which proves its own items, the registry was asked for and did not give: `registry_away` retryable, with `Retry-After`; `registry_misconfigured` and `registry_refused` wait on an operator; `registry_unknown`, a key the server holds no id for and no word why. Said after 117 answers, so a plugin's call 117 grants is not refused — and, 117 answering alike whether the item is the key's, on another key's item too. |
| `ITEM_UNOWNABLE` | 403 | A caller with no agent id at all (a plugin hook's) opening an item for no plugin row: it could never be shown its own. |
| `READ_ONLY_KEY` | 403 | A read key's principal reaching a writer through a caller of the core's own. |

Each writer is one statement in its own READ COMMITTED transaction holding the item's
lock (117's rule). A role without the `items` grant group has the item calls fail, naming
the table, and nothing else. Preflight's `open items` row checks the functions and the
grant.

### Deliverables (SMD-1715)

A deliverable is a piece of agent output tied to the spec it was meant to meet (a
thought's id), with a checkpoint (a commit hash or a content fingerprint) and a status:
`unverified`, `verified` or `corrected` (migration 134, SMD-1715 PR 1). Three tools reach
it, each over REST and MCP alike:

| Tool | REST | Group | Answers |
| --- | --- | --- | --- |
| `capture_deliverable` | `POST /v1/deliverables` | write | `{outcome: captured\|unchanged, deliverable, event, capture, support}`; `capture` null when nothing was captured; `support` the support record's write (SMD-3896 PR 3) |
| `verify_deliverable` | `POST /v1/deliverables/{id}/verifications` | write | `{outcome: changed, deliverable, event, from, to}` |
| `deliverable_history` | `GET /v1/deliverables/{id}` | read | `{deliverable, events}`; `deliverable` null when its thought was deleted |

- **The capture is a capture_thought.** The output is captured as any thought is (its
  egress, embedding, chunks and tags), its `derived_from` the spec, its text closing
  with a `Checkpoint: …` line. So a new checkpoint is a new thought, and reworked output
  is a new deliverable (the maintainer's definition, 2026-11-12). `capture` says what the
  capture did by capture_thought's safe fields alone (`id`, `existed`, `chunks`,
  `contextFailures`, and `noVector`: `refused` or `provider_down`), or is null when
  nothing was captured.
- **Everything is asked before the capture.** The capture and the record are two
  statements, not one transaction (one transaction is SMD-4248). So the key's scope and
  the spec (an id, or a thought's `client_key`, resolved once for both) are asked first.
  Text that is a thought already, found before the capture or landed on by it, is
  answered by what that thought is:
  - a deliverable: 134's answer, writing nothing (`unchanged` for its own key, spec and
    checkpoint, else `ALREADY_A_DELIVERABLE`);
  - a thought this key captured from this spec that no deliverable names (a record that
    did not land after an earlier call): recorded now;
  - any other thought: `OUTPUT_EXISTS` (the maintainer, 2026-11-12).

  Nothing is deleted. A record refused after a fresh capture leaves the thought; a
  `SPEC_NOT_FOUND` names it (`left`), and a failed record leaves it for the same call to
  record again. A text is matched by the thought's fingerprint, which ignores letter case
  and runs of white space: two checkpoints that differ only there name one deliverable.
- **Its support record** (SMD-3896 PR 3, `docs/support-records.md`). Once the
  deliverable is recorded, its thought's support record is written: the spec, relation
  `derived_from`, in set 1, coverage `unknown` — the spec is what the output was built
  against, not all it rests on. It goes through `capture_thought`'s own path: a short
  write of its own after the deliverable's, as the key, its fingerprint the deliverable's
  text, the spec cited `capture_deliverable/support` in the query log when written.
  `support` in the reply is that write's answer as `capture_thought`'s `support` gives it
  (written, unchanged, a refusal, or `UNAVAILABLE` with its reason), the same value
  through both doors, and MCP's text one line after the deliverable's. The deliverable
  stands whichever it is. A deliverable found recorded already (the same call again)
  gets the record only where none stands, so a record that did not land is written by
  the same call again; a record standing, any writer's — one `update_thought` made fuller,
  say — is left as it is (review pass 1), and `support` is that record read back in the
  unchanged shape with `leftAsItIs: true`, MCP's line "Support record left as it is": its
  state, each source fallen in a set that falls (a superseded one with its successor, as
  record_support names it), and whether the text moved since. Unlike record_support's own
  answer, which refuses a missing source, it can list a source `forgotten` or `gone`
  since the record was written. A read of the standing record that raises writes
  nothing, since the write could replace a fuller record (review pass 2): `support` is
  `UNAVAILABLE` with `readFailed: true`, its words saying the read failed (review pass
  3), the deliverable standing: a store's fault retryable, by the same call again; an
  answer the server does not read `answer_unread`, an operator's to mend, as the write's
  is. Only a write key calls it, so a key that cannot read never meets a record's refusal.
- **What remains for SMD-4248:**
  - another key capturing the same text while this call's model calls run has its row
    merged into by this call's capture, before this call is refused;
  - a thought left as above keeps its capture's side effects (proposed open items, an
    inferred priority).
- **A verification vouches for the output at its checkpoint,** not for the thought's
  text, which stays editable. `verified`: it meets the spec. `corrected`: the check found
  it wanting; corrected → verified is a later check overturning that finding.
- **The finding is `finding`.** 134 stores a verification's finding as `outcome`; the
  server names it `finding`, so no answer holds two `outcome`s.

Their refusals:

| Code | Status | When |
| --- | --- | --- |
| `SPEC_NOT_FOUND` | 422 | The spec names no thought. Nothing is captured, unless the spec was deleted between the capture and the record: `left` then names the thought, which stays. |
| `SPEC_IS_SELF` | 409 | The output's text is the spec's own, and a thought cannot be its own spec. |
| `ALREADY_A_DELIVERABLE` | 409 | The thought is a deliverable recorded by another key, or at another spec or checkpoint; it names the one that stands (`recordedBy`, `spec`, `checkpoint`). |
| `OUTPUT_EXISTS` | 409 | The output's text, with its checkpoint line, is a thought already that is not a deliverable, and not this key's own leftover from this spec. Nothing is recorded. |
| `NOT_A_DELIVERABLE` | 404 | No deliverable was recorded on the thought; `deleted` when its thought was deleted, its events kept. |
| `ILLEGAL_TRANSITION` | 409 | The status does not move `from` → `to`. |
| `VERIFY_NOT_YOURS` | 403 | A move to verified by the key that recorded the deliverable (`as: recorder`), or by a key the brain records as writing its thought (`as: author`). Either may mark it corrected. |
| `WRITE_SCOPE_REQUIRED` | 403 | A principal without write scope reaching a writer through a caller of the core's own. |
| `NOT_FOUND` | 404 | The thought was deleted between the capture and the record. |

capture_thought's own refusals (the embedding provider refusing the call,
`EMBEDDING_PROVIDER_ERROR`, 503, SMD-2892) stand for a capture; a provider that is down,
or an egress policy keeping the text in, lands the output without its vector, as any
capture.
A role without the `deliverables` grant group has the deliverable calls fail, naming the
table, and nothing else. Preflight's `deliverables` row checks the functions and the
grant.
Preflight's `link words` row (SMD-5218) reads the three bodies migration 169 gave the
`parent_of` link: the facet validator, `record_source_links` and the linked-tickets
rule. It names each that is older (169 not applied, an earlier file applied by hand
over it, or an older tree's `--reapply`) and what goes wrong beside the others: a
`parent_of` write refused where the validator alone is older, dropped where the writer
is, a parent and child judged as unlinked where the rule is, and first, where the
validator is from before 134, that it refuses whole facet kinds (the deliverable tools
fail). It warns: a brain holding an older body starts today. Its remedy is 169,
or the migrator's re-run from a tree that holds 169 where the ledger records it.
Before 053, 079 or 134 it skips, naming what is missing.

### Ticket approvals (SMD-5000)

An approval is a decider's word that the agent runner may take a ticket, bound to the
ticket's text and the key that gave it (migration 174, SMD-5000 PR 1a). The brain hashes
the ticket's title and description as board-sync last copied them (sha256 of each as
UTF-8, a null description as the empty string) and stamps the decider from the calling
key, never from an argument. The runner (SMD-5000 PR 2) takes a ticket only with a live
approval whose hashes match the ticket's text in Linear, so an edit voids it. Three tools
reach it, each over REST and MCP alike:

| Tool | REST | Group | Answers |
| --- | --- | --- | --- |
| `approve_ticket` | `POST /v1/approvals/{ticket}` | write | `{outcome: approved\|unchanged, approval, replaced, copy, provenance}` |
| `withdraw_ticket_approval` | `DELETE /v1/approvals/{ticket}` | write | `{outcome: withdrawn\|nothing_to_withdraw, withdrawn}` |
| `ticket_approvals` | `GET /v1/approvals?ticket=…&before_seq=…&include_text=…` | read | with `ticket`: `{ticket, copy, approvals, historyTruncated, closedMore}`, the copy carrying `title` and `description` with `include_text`, over REST alone (an MCP answer leaves both out); without: `{ticket: null, approvals, truncated, nextBeforeSeq}` |

- **Who may approve.** A key with write scope that is of operator kind, or one the
  operator named a decider (`declare_approval_decider`, by psql). The write scope is
  stated in the envelope the server sends (`itemEnvelope`), since the actor's own
  envelope states one for a capture key alone and 174 refuses any but write; a key
  without it is refused before the store, as a key whose agent id the registry cannot
  give is (`APPROVAL_UNATTRIBUTED`, retryable while the registry is away).
- **Pinning.** `title_sha256` and `description_sha256` (either or both, any case) pin the
  text the decider read; the approval is refused if the brain's copy differs. A pin is a
  hash the decider computed: one copied from the brain's own answer always passes. Without
  one, the copy's `linearUpdatedAt` (in `ticket_approvals`' copy, and in each approval as it
  was when approved) against the ticket's `updatedAt` in Linear says whether board-sync has
  copied the latest edit.
- **The same approval again** (the same text, policy and reasons, by the same decider with
  its name, kind and declaration as they were) is `unchanged` and writes nothing; anything
  else replaces the decider's open approval. So the call is not idempotent: made again
  without pins after board-sync copies an edit, it approves the new text.
- **Withdrawing.** An operator key closes every open approval on the ticket, any other key
  its own. A closed approval stays in the ticket's history.
- **Reading.** One ticket's read holds its open approvals and its newest 100 closed ones;
  the listing pages every ticket's open approvals 1000 at a time, the newest first, read on
  with `before_seq` set to `nextBeforeSeq`. Each approval says whether it is `live` (open,
  its agent a decider now and holding a key not revoked, and for a decider not of operator
  kind its text held to the provenance rules below), why not (`notLive`), and whether
  its hashes match the brain's copy now (`matchesCopy`). A withdrawn declaration, or an
  agent's last key revoked, suspends its approvals until it is declared again or holds a
  key again.
- **The copy's text (SMD-5658).** With `ticket` and `include_text`, the copy carries the
  `title` and `description` its hashes are of (`description` null where Linear holds none,
  which hashes as the empty string), so a client with no Linear key, the operator GUI, can
  show the text and pin the hashes it computes from what it showed. The store reads them from
  board-sync's canonical of the issue in `thought_sources` (the server group's SELECT since
  059) in the same statement as `ticket_approvals`, so from the same snapshot, and only where
  174 found a readable copy; the reader holds the text to the copy's hashes, and a text
  another hash is of is a fault, never shown. The text is the ticket's words
  as Linear holds them, of any length: it is served over REST alone, to a client that shows
  it to a person. An MCP answer carries neither field, in its lines or its value
  (`structuredContent`, which some clients hand the model alone), and its lines say REST
  serves them: an agent reads a ticket's words in its board-sync thought, with the trust its
  writer has, or in Linear. A pin computed from this text proves the copy did not change
  between showing and approving, not that Linear still holds it: the runner compares with
  Linear's text at each tick. `include_text` without `ticket` is refused
  (`REFUSED_APPROVAL_INPUT`, `include_text`): the listing would carry every approved ticket's
  whole text.
- **Provenance (migration 176, SMD-5001).** A decider not of operator kind approves only
  text whose provenance is trusted: refused `REFUSED_UNTRUSTED_TEXT` otherwise, and its
  approval's answer carries the class as `provenance`. In the read, such an approval is
  not live (`untrusted_text`) while its text is not trusted, and shows `textClass` and
  `textUnchecked`, the commits and pull requests the class rests on, which the runner
  is to check before it takes the ticket (SMD-5001 PR 3; the runner's dry run checks them;
  nothing gates on them until SMD-5002). An operator's approval reads no provenance.
  Applying 176 leaves every agent approval given before it not live, its text having no
  record, until a record makes the text trusted (`record_ticket_text`, below: the
  operator's vouch, or a record citing trusted sources); the operator's own approval of
  the ticket is live meanwhile. In the read, a decider's kind is the lower of the kind
  stored on the approval and the kind now.
- **The agent decider's rule (migration 185, SMD-5605).** Text trusted by its sources is
  approved by a decider not of operator kind only when an operator key has an open record
  of its sources, the decider's own agent has none, and no ticket any of its counted
  records cites has text that breaks either: refused `REFUSED_AGENT_DECIDER_RULE`
  otherwise. In the read, such an approval is not live (`no_operator_record`,
  `decider_recorded_text`, `cited_ticket_breaks_rule`) while the rule does not hold. An
  agent's records alone, whatever they cite, never make a text an agent decider may
  approve: an agent manipulated by outside text could otherwise cite any trusted thought
  or ticket. A text the operator vouched for is approved as before. The second condition
  counts the decider's agent's open record, and a record that agent wrote that 176 would
  class outside and closed itself (withdrew, or replaced with its own), so the decider
  cannot clear its own agent's finding and then approve. A record of trusted sources that
  agent withdrew counts for nothing, nor one another key withdrew. What the operator does
  for each word: `no_operator_record`, record the text's sources with an operator key,
  vouch for it, or approve the ticket; `decider_recorded_text`, vouch for the text,
  approve the ticket, or, where the decider's record is open, withdraw it; and
  `cited_ticket_breaks_rule`, vouch for each ticket named (an operator's record of a
  ticket mends it only where the decider's own agent has no record of that ticket), vouch
  for this text, or approve the ticket. A decider meant to approve tickets sessions file
  is best an agent of its own: a session's open record made with the decider's agent bars
  it.

Their refusals:

| Code | Status | When |
| --- | --- | --- |
| `WRITE_SCOPE_REQUIRED` | 403 | A key without write scope reaching a writer through a caller of the core's own; a read key is refused `FORBIDDEN` by the manifest before the core. Asked before the store. |
| `APPROVAL_UNATTRIBUTED` | 503 | The key's agent id is not to hand: the registry is away (retryable), misconfigured, or knows no agent for the key (`registry_unknown`). |
| `REFUSED_NOT_A_DECIDER` | 403 | The key is neither of operator kind nor a declared decider; `kind` and `agentId` say what it is. |
| `REFUSED_NO_ACTIVE_KEY` | 403 | The key's agent holds no key that is not revoked, so its approval would not be live. |
| `APPROVAL_NO_BOARD_COPY` | 422 | The brain holds no readable copy of the ticket: `problem` `no_copy` (board-sync has not copied it yet, or never will: a board it does not read), or `media_type`, `not_json` or `shape` for a malformed copy. Not retryable. |
| `APPROVAL_TEXT_DIFFERS` | 409 | A pinned hash the copy does not match: `differs` names which, `copy` gives the copy's hashes and when it was copied. |
| `REFUSED_UNTRUSTED_TEXT` | 403 | Migration 176 (SMD-5001): a decider not of operator kind approving text whose provenance is not trusted. `textClass` is `outside` or `unknown` (no record of where the text came from counts), with `why`, the records and sources found `outside` (each with its `record` id) and the `unchecked` GitHub ones. Over MCP the value keeps each entry's `record` id, `kind`, `writer` and a `ref` in a shape 176 checks (a sha, a pull request, a uuid, a ticket key); any other ref and every reason are nulled there, and the text quotes the first three entries whole. |
| `REFUSED_AGENT_DECIDER_RULE` | 403 | Migration 185 (SMD-5605): a decider not of operator kind approving text trusted by its sources that breaks the agent decider's rule. `rules` names which: `no_operator_record` (no operator key has an open record of the text's sources), `decider_recorded_text` (the decider's own agent has one open, or closed itself one that 176 would class outside; `recordIds` holds their ids, the first 10) and `cited_ticket_breaks_rule` (a ticket any counted record of the text cites has text that breaks the rule itself; `tickets` names the first 10). A text the operator vouched for breaks none. Asked after `REFUSED_UNTRUSTED_TEXT`, which refuses a text not trusted first. |
| `REFUSED_APPROVAL_INPUT` | 400 | A malformed argument, `problem` naming it (`ticket`, `policy`, `reasons`, `pin`, `cursor`, or `other` for words of 174's this server does not name), the database's words in the MCP text; a cursor given with a ticket among them. |

A NUL in the ticket, `policy` or `reasons` is refused `REFUSED_INPUT` (400) by the
operation's schema, naming the field, before the database reads it (as capture's is).

Each writer is one statement in its own READ COMMITTED transaction holding the ticket's
lock (174's rule). A role without the claims group's grants on `ticket_approvals` and
`approval_deciders` has the approval calls fail, naming the table, and nothing else; 174
carries them to every role holding the claims group. Preflight's `approvals` row checks
the functions and the grants.

### Ticket text provenance (SMD-5001)

A provenance record is a key's word on where one text of a ticket came from: the sources
it drew on and a note, bound to the text's two hashes (migration 176's, the same sha256
pair an approval binds) and stamped with the writer from the calling key, never from an
argument (SMD-5001 PR 1). The records decide the text's class, which a decider not of
operator kind needs `trusted` to approve (above). Three tools reach them, each over REST
and MCP alike (SMD-5001 PR 2):

| Tool | REST | Group | Answers |
| --- | --- | --- | --- |
| `record_ticket_text` | `POST /v1/provenance/{ticket}` | write | `{outcome: recorded\|unchanged, record, replaced, text, class}` |
| `withdraw_ticket_text` | `DELETE /v1/provenance/records/{id}` | write | `{outcome: withdrawn\|nothing_to_withdraw, record}` |
| `ticket_text_provenance` | `GET /v1/provenance/{ticket}?title_sha256=…&description_sha256=…` | read | `{ticket, copy, text, class, records, historyTruncated, more}` |

- **Which text.** `title_sha256` and `description_sha256`, both or neither: with both the
  record (or the read) names the text the writer wrote; with neither, the text as
  board-sync last copied it, whose `copiedAt` and `linearUpdatedAt` the answer gives, as
  the copy may lag Linear by a pass. No hashes and no readable copy is
  `PROVENANCE_NO_BOARD_COPY`. A hash is of the text as Linear holds it: Linear rewrites
  the markdown it is sent, so a writer hashes what it reads back, never what it sent, or
  its record names a text no copy holds. The read says of each record whether its hashes
  are the copy's (`matchesCopy`, the server's own comparison; null with no copy). A record
  without hashes is the writer's word on whatever board-sync copied, another's later edit
  included, so a writer records that way only when the last edit in Linear is its own.
- **One exact text.** A class is of one text: after an edit the new text is `unknown`
  until it is recorded, and the operator's vouch for the old text does not carry over. A
  writer's record of the old text stays open against the old hashes.
- **Sources.** At most 50 `{kind, ref}`, each kept once in one spelling (a sha and a uuid
  lower-cased, a ticket key upper-cased, a pull request's bare `#` dropped, so `#12` is
  `12`, and its `owner/repo` lower-cased; a control character in a ref a space). A
  `thought` counts when the thought is at operator trust; a `commit` or `pr` is recorded
  unchecked, for the runner to check (SMD-5001 PR 3; the runner's dry run checks them;
  nothing gates on them until SMD-5002; its check can't say of a short sha or a bare
  number, so cite a full sha and `owner/repo#12`); a `ticket` counts when its own text is
  trusted, one level deep; any other kind is outside. 176 classes a ref of one of these
  four kinds in another shape outside; the server refuses it instead
  (`REFUSED_PROVENANCE_INPUT`, `sources`), naming the shapes, so a pull request given as
  its URL is said rather than tainting the text (a link is kind `url`). It refuses as well
  a kind that is not ASCII letters and underscores (Postgres's `lower()` folds some other
  letters onto ASCII ones where JavaScript's does not), and a ticket citing itself, which
  176 classes outside once the copy holds the text.
- **The class.** `trusted` by the operator when an operator key's open record cites no
  source, whatever any other record says; otherwise `outside` when any open record is (an
  outside source, an agent key's record citing nothing, a writer of neither kind),
  `trusted` when at least one counts and none is outside, `unknown` when none counts. A
  writer's kind is the lower of the kind stored on its record and its kind now, and a
  writer whose keys are all revoked counts only when its record is outside. So a text an
  agent wrote from a conversation cites it as a source of its own kind (`conversation`),
  which is outside: only the operator's vouch makes it trusted. A `note` counts for
  nothing, so a conversation named only there, beside a trusted source, would read
  trusted. An operator key vouches on its person's word, once they have read the exact
  text.
- **Who may write.** A key with write scope; to record, its agent must hold a key not
  revoked (`REFUSED_NO_ACTIVE_KEY`), and a withdrawal asks no such thing. The envelope
  states the write scope as the approvals' does. The same record again is `unchanged`;
  another by the same agent (any of its keys) of the same text replaces its open one. A
  withdrawal closes one record: an operator key any, any other key its own agent's.
- **Reading.** The read takes no actor: any key with the read tool reads every record,
  notes included. It gives the open records of the text read whole and the newest 100 of
  the rest; `thisText` marks a record of the text read, open or closed (the open ones are
  those its class counts). Over MCP the value is the answer's JSON whole, as the
  approvals' is (a filing session and the runner read record ids, sources and hashes
  from it); the text quotes a record's first five sources' refs and its note on one line,
  cut, and prints a key's name cleaned to one line, as the approvals print a decider's.

Their refusals, beside `WRITE_SCOPE_REQUIRED` and `REFUSED_NO_ACTIVE_KEY` above:

| Code | Status | When |
| --- | --- | --- |
| `PROVENANCE_UNATTRIBUTED` | 503 | The key's agent id is not to hand: the registry is away (retryable), misconfigured, or knows no agent for the key (`registry_unknown`). |
| `PROVENANCE_NO_BOARD_COPY` | 422 | No hashes named, and the brain holds no readable copy of the ticket: `problem` as `APPROVAL_NO_BOARD_COPY`'s. Not retryable. |
| `REFUSED_PROVENANCE_INPUT` | 400 | A malformed argument, `problem` naming it (`ticket`, `sources` — a ref of a known kind in another shape, a kind not of ASCII letters and underscores, and a ticket citing itself among them, `note`, `pin` for one hash alone, or `other`), the database's or the server's words in the MCP text. |

A NUL or a lone surrogate in the ticket, a source or the note is refused
`REFUSED_INPUT` (400) by the operation's schema, as are a hash that is not 64
hexadecimal digits and an id that is no uuid. Each writer is one statement in its own
READ COMMITTED transaction holding the ticket's lock (174's). A role without the claims
group's grants on `ticket_text_provenance` has the provenance calls fail, naming the
table, and with SELECT missing an approval by a decider not of operator kind, and
`ticket_approvals` whole wherever such an approval is open; 176 carries them to every
role holding the claims group. Preflight's `text provenance` row (025's lineage row is
`provenance`) checks the functions and the grants.

### Validity (SMD-3887)

A thought's state on three axes, read from the records the brain keeps (migration 149,
`docs/claim-validity.md`): validity (does it still hold), review (did a key decide) and
freshness (have the views derived from its text caught up). One tool reaches it, over
REST and MCP alike:

| Tool | REST | Group | Answers |
| --- | --- | --- | --- |
| `validity` | `GET /v1/validity?ids=…` (`ids` once per id) | read | `{cap, thoughts}`, and `settledUnread` where the partly settled mark was not read: each thought's three states with the records each was read from, the mark and the valid window (`window`, 183) beside its validity state, its version and `unread`; an id that is no thought `found: false`, `forgotten` and `forgottenAt` |
| `revalidate` | `POST /v1/revalidate` | read | `{cap, thoughts}` (SMD-3900 PR 1): the check before acting on what a client read. The body is `{thoughts: [{id, fingerprint?, seq?, auditUnread?}]}`, up to 100, each with the version it was read at (a hit's `version` from `search_thoughts`, `list_thoughts` or `fetch`, given whole as `{id, ...version}`, or validity's; a hit's `auditUnread`, true, says its seq was not read, and it is not compared, SMD-3900 PR 2). Each answers in the order asked, a repeat again: `held` (what was given), `now` (its fingerprint and newest audit seq, null for an id that is no thought), `moved` (a part held differs: an edit, or any later event), `textMoved` (the fingerprint held differs: it folds case and spacing, and is the stored key), `seqMoved` (the seq held differs), each null where nothing of the kind was held or compared (the seq's also where the audit log could not be read, `auditUnread` then true; a seq held as null, a thought read at no event, is compared, so a client gives a hit's `auditUnread` beside it, or no seq, where its version says `auditUnread`, and no seq where validity's `unread` named `audit`), and `eligible` with `reasons` and `othersMoved`. Fit to act on: validity unchallenged or supported, freshness current, legacy or none, and no axis unknown (the maintainer's rule, 2026-12-18, `docs/claim-validity.md`); the review axis alone leaves nothing out, so a pending proposal leaves out the side it would supersede by validity, and neither side by its review; a view stale only through another thought's edit or removal (a proposal's or a relation's row once the other side is edited) is not counted, and `othersMoved` lists those thoughts, so an edit of the side that falls leaves the standing side in, and an edit of the standing side's own text puts it out until the pass judges the pair again; requested counts whoever's text moved, so once an operator's rebuild or re-judge (`db/consolidate.ts --rejudge`), or a forget, marks the shared row, the standing side is out again until the pass judges the pair again (a generated section's row, until an operator writes the section). One read of `thought_validity` for the distinct ids; it labels nothing and moves no rank. Refused (400): an empty list or more than 100, an id that is no uuid, a fingerprint that is not 64 hex digits, a seq that is no whole number from 0, or any seq but null beside `auditUnread` true, and any other key (a `version` object among them: its fields go beside the id) |

- **Up to 100 ids a call**, a repeat counted: the input's rule, so more is `REFUSED_INPUT`
  (400). A list of 100 ids fits the 16 KB request line Bun allows; 1,000 would not.
- **It labels only.** No rank moves and no other read changes.
- **The partly settled mark** (SMD-4446 PR 3c-3, migration 165) rides beside the validity
  state: `validity.settled`, the accepted settled parts standing on the thought ("Settled
  parts on a thought", above), the first 3 in the order its text says them, a page's
  count, and `validity.settledMore` for the rest; `[]` with none.
  - **Each part** is `{id, group, word, otherIs, by: {id}, acceptedAt, editedSince,
    shownByInText}`: a search page's part less its statement, and with less of `by`, the
    thought that shows it. Here `by` is that thought's id alone; a page also gives its
    trust, time and superseder. `editedSince`: this thought's text has moved since the part
    was judged. `shownByInText`: the other thought's text still holds the words that show
    it. `fetch` gives the statement and those words, for a thought's first 20 parts.
  - **It counts parts**, each one pair's judgement: a statement that two thoughts each
    show settled counts twice.
  - **It changes no state.** The state is the one the read gives: a superseded thought
    with a part reads superseded, an unchallenged one unchallenged.
  - **`settled: null`** says the read didn't read the parts. Either the server's role
    holds no SELECT on `settled_parts` (`unread` names `part`), or migration 164's read of
    them couldn't be run (`part` read): its function, or one under it, is away or closed
    to the role, or it waited on a lock past the 200 ms it gives one. The rest of the
    answer stands each time.
  - **`settledUnread`**, beside `thoughts`, says why, each cause that holds: `role`,
    `no_mark`, `missing`, `refused`, `lock`. It is absent where the mark was read, and
    where no thought was found. The brain's read gives the state where it was tried and
    could not be made, and the core says the failure once a reason in its log, as `fetch`
    and the pages say theirs: under the same label, and by the key a page's thrown failure
    is kept by, so a failure Postgres raised that one of them said is not said again by
    another. A read the catalog rules out is kept under the catalog's word, which the
    pages' store alone asks: where 164's function itself is away the pages say
    `no_function` and a validity call Postgres's 42883, a line each (review pass 6: this
    said "by the same key" of every failure). The log keeps twenty reasons until a read of
    the parts succeeds. What was said is forgotten where a found thought carries its mark,
    and a call that found no thought forgets nothing (review pass 5: such a call made
    every lasting failure a line in the log again); since review pass 6 the brain's read
    makes no read of the parts for such a call.
    (Review pass 4: the causes were the answer's shape to tell, an absent key against a
    null one, which only MCP's text decoded; a function away and one closed answered
    alike; and a lock's timeout, which 164's read raises since PR 3c-1's fourth pass,
    would have failed the whole call.)
  - **No `settled` key, beside a `settledMore` of 0,** says the brain's read carries no
    mark: its `thought_validity` is from before 165. Where 165 isn't applied a plain
    `migrate.ts` run applies it. Where an earlier file's read was applied by hand over
    it, `migrate.ts --reapply` runs every file again, with the server and every worker
    stopped: a plain run skips a recorded file.
    A REST core from before the mark sends neither key. MCP's text tells the two apart,
    and names no migrator command for an older core (review pass 3).
  - **MCP's text** puts `, partly settled (N parts)` after the state, gives a line to
    each of the first three parts with its marks in the pages' words, counts the rest,
    keys a part edited since it was judged once a reply, as the pages do, and says once
    what the mark means. Parts that weren't read get a note for each cause that holds,
    each with its own remedy: a re-run for a function that is away, a grant for one that
    is closed, and for a lock that nothing is missing. The first two are read from
    Postgres's error code alone, which another fault under that read can raise too, so
    each says that the server's log has what Postgres said (review pass 5), in a line
    written once for each reason, twenty reasons at most (review pass 6: "once for each
    cause"). A value that names several of the three gets the first one's note, in the
    order `missing`, `refused`, `lock`. A part's line names no superseder for the thought
    that shows it: the mark carries that thought's id alone. A part whose id, or whose
    showing thought's id, is no id in lower case makes the mark a shape this server does
    not read, as on a page (review pass 6: a text was enough, and an empty one printed).
    So does a count of more parts beside none listed, as on a page and on `fetch` (review
    pass 7: it was counted, "2 parts" of which the value lists none). Each mark stands
    beside the thought it is of, as on a page: `(edited since judged)` with the
    statement, before "shown by", and the showing thought's after its id.
  - **`settledNotes`**, in MCP's value alone, carries the notes the text says for a mark
    that wasn't read, in the order said; absent where none is said (review pass 7). Three
    clients hand a model the value and not the text (`render.ts`'s head): the text alone
    had each remedy, and the three causes only the reply tells (a value that names no
    cause, a REST core from before the mark, a mark of a shape this server does not
    read). REST's value has no such key.
- **The records keep the database's keys** (`superseded_by`, `checkpoint_reads`,
  `produced_by`), as the record's shape names them; a judge's number carries
  `calibrated: false`, and a record's `at` is in the API's time form.
- A server role that cannot read `thoughts` faults it. A role that cannot read another of
  its tables reads the axes resting on that table as `unknown`, naming it in `unread`.
  Preflight's `validity` row says which, and fails when the ledger records 149 but the
  function is missing. It warns where the read under the partly settled mark can't run:
  164's function or a helper under it missing, or closed to the server's role. Where a
  table is closed to the role as well, the row says both.

### Support records (SMD-3896)

What a derived thought rests on: each source at the version read, how it bears on the
thought, and which sets of sources suffice (migration 173, `docs/support-records.md`). An
argument writes it and two tools read it, over REST and MCP alike:

| Tool | REST | Group | Answers |
| --- | --- | --- | --- |
| `capture_thought`'s `support` | `POST /v1/thoughts`, in the body | capture (refused a capture-only key) | the capture's value with `support`: record_support's answer, or null when none was sent |
| `update_thought`'s `support` | `PATCH /v1/thoughts/{id}`, in the body | write | the edit's value with `support`; `supportOnly` when it came alone |
| `thought_support` | `GET /v1/thoughts/{id}/support` | read | `{found, thoughtId, origin, state, coverage, thoughtMoved, entries, sets, facetId, writer, recipe, writtenAt, provenance}`; `{found: false}` for no thought, with `forgotten: true` for a forgotten one |
| `thought_dependents` | `GET /v1/thoughts/{id}/dependents?limit=` | read | `{dependents: [{thoughtId, origin, relation, set, facetId}], truncated}` |

- **The argument** is `{entries: [{source_id, source_fingerprint?, relation, set?}],
  coverage, fingerprint?, recipe?}`, the record `record_support` takes. The schema holds
  173's shape, so a malformed record is refused before the thought is written
  (`REFUSED_INPUT`, 400; an error over MCP): 1 to 200 entries, a relation of the five, a
  set 1 to 200 for every relation but `contradicts`, which is in none, a source at most
  once in a set, coverage `complete` or `unknown`, a recipe exactly `{model,
  prompt_version}`, no other key. A source is named by its thought id or by the
  `client_key` it keeps, as `derived_from` is; a name that is neither goes on as given,
  and `record_support` refuses it `SOURCE_NOT_FOUND`. The once-in-a-set rule is asked
  again on the names, before anything is written (review pass 2): one thought named by
  its id and by its `client_key` in one set is refused `REFUSED_INPUT` too, the entry's
  path in `issues`.
- **It is written after the thought, in a write of its own** (the maintainer,
  2026-12-18): the capture stays one statement, and `record_support`'s locks are never
  taken inside it. The store sets `ob1.actor` to the key's envelope with its scope, so the
  record's writer is the key (name, agent id, kind, trust, scope).
- **Its answer is a value beside the write that stands.** Written: `{ok, unchanged:
  false, facetId, replacedFacetId, entries, sets, state, fallen, thoughtMoved}`;
  unchanged (the same record again): `{ok, unchanged: true, facetId, state, fallen,
  thoughtMoved}`. `state` is the record's as `thought_support` reads it at once; `fallen`
  each source in a set that has already fallen, a superseded one with its successor
  (`supersededBy`): a source already superseded is accepted, and said (design record
  row 11). Refused: `{ok: false, error}` with what 173 named — `BAD_RECORD` (`reason`),
  `SELF_REFERENCE`, `THOUGHT_NOT_FOUND`, `FORGOTTEN` (`forgottenAt`), `THOUGHT_MOVED`
  (`fingerprint`, `now`), `SOURCE_NOT_FOUND` (`sources`, each with `forgotten`),
  `SOURCE_MOVED` (`sources`, each with `fingerprint` and `now`) or `CONCURRENT_RECORD`;
  `THOUGHT_NOT_FOUND` and `FORGOTTEN` beside a capture or an edit mean the thought was
  deleted or forgotten between the two writes. A write with no answer the server reads —
  the store down, a brain before 173, a role without the `support` group, an answer the
  server does not read — is the server's own `{ok: false, error: "UNAVAILABLE", retryable,
  reason}`, `reason` one of the server's words (the error itself goes to its log).
  `store_fault` is retryable: the record was not written, and can be sent again with
  `update_thought`'s `support` alone. The other three wait on an operator, `retryable`
  false, and the record sent again meanwhile fails the same way: `no_record_support`
  (migration 173 is not applied), `no_support_grant` (the server's role lacks the
  `support` grant group: `bun migrate.ts --grant <role> --groups support`, preflight's
  `support` row) and `answer_unread` (the server does not read the brain's answer, so the
  two are of different versions; the brain answered, so the record may stand, and
  `thought_support` reads it once the two are of one version). The thought stands either
  way and the tool answers; a record refused can be sent again, mended, with
  `update_thought`'s `support` alone. MCP's value leaves out the fingerprints and 173's
  reason, which its text says.
- **A capture-only key** is refused the argument, `REFUSED_SUPPORT_SCOPE` (403), before
  any model call, nothing written: its answers would say whether a thought exists (the
  maintainer, 2026-12-18). Its `derived_from` stays open to it, trimmed as before.
- **On a capture** it is written on the thought the capture lands on, a new one or one
  that held the text already; not when a `client_key` matches a thought holding other
  text, which writes nothing.
- **`derived_from_versions` has the server write the record** (SMD-5645): a map from
  each `derived_from` source, keyed by the name the capture gives it, to the
  fingerprint the caller read (a hit's `Version:` line), in either case. Any key may
  send it, a capture-only key too. After a capture that makes a new thought, the server
  writes the record: every `derived_from` source in no set (migration 182), relation
  `derived_from`, at the version given or, for a source given none, its version now,
  coverage `unknown`. In no set, a source is listed at its version and not judged, as
  `derived_from` is read (`docs/support-records.md` rows 9 and 17: it means
  consulted), so the record reads state none and `thought_impact` reads the thought
  exact. A source moved since its version refuses the record (`SOURCE_MOVED`), none is
  written, and the thought stays read through its `derived_from`. A re-capture writes
  none, as it writes no `derived_from`; nor does a capture of more than 200 sources. A
  capture-only key's sources are trimmed to those that exist, as its `derived_from`
  is, and it is told nothing of the record (`support` null): the record follows a new
  thought alone, so its outcome would say whether the text was already captured. A
  key that can read sees the write's answer in `support`. Refused before anything is
  written, `REFUSED_DERIVED_VERSIONS` (400): beside `support` (`reason` with_support),
  naming a source `derived_from` does not (`not_in_derived_from`, the name as
  `value`), or two versions of one source (`two_versions`: one name in two cases, or
  for a key that can read two names of one thought).
- **On an edit** it is written after the edit; with a change of text, a `fingerprint`
  given must be the new text's (else `THOUGHT_MOVED`). Alone, it is an update of the
  record and not of the thought: no embedding and no `update_thought` call,
  `if_unchanged_since` read against the thought as it stands, and a thought
  `record_support` does not find, never there or forgotten, `NOT_FOUND`, as an edit's.
  Alone, a write with no answer the server reads fails the call (nothing else was
  written). A record cannot be withdrawn here (SMD-5523); `support: null` is refused.
- **The two writes are two transactions, so a record with no `fingerprint` names the
  version the call wrote or read**, and an edit landing between them is refused
  `THOUGHT_MOVED` rather than recorded over (review pass 1): a capture's or a change
  of text's own text (hashed beside the record's write, `content_fingerprint_of`:
  `update_thought`'s answer carries no fingerprint, and a read there would see the
  other edit), the version read just before an edit that leaves the text, or for
  `support` alone with `if_unchanged_since` the version that check read. Alone without
  it, `record_support` reads the thought as it stands.
- **A record written cites its sources** in the opt-in query log, `<writer>/support`
  (SMD-1719), as a fresh row's `derived_from` does; an unchanged one cites none.
- **The reads are one level deep.** `thought_support` is `support_of`: a record judged
  (supported, unsupported or none), a thought known only through `derived_from` listed and
  not judged (state unknown), each entry's source state. `thought_dependents` is
  `support_dependents`, asked for one row past `limit` (1 to 1999, default 500) so
  `truncated` says whether more stand: the cap is one under 173's own clamp of 2000, so
  that row is always one the brain gives. Neither is a refusal: an id that is no thought
  answers `thought_support` found false and `thought_dependents` no rows.
- **Each source's provenance is read beside it** (SMD-3895 PR 3, migration 191).
  `thought_support`'s `provenance` is `{upstreamsRead, acquisitionRead, moreThoughts, thoughts}`,
  as each source stands now, `thoughts` keyed by each source still in the brain (every
  `sourceState` but forgotten and gone): `acquisition` (`{word, declaredAt,
  textChangedSince}`: `word` observed, reported, copied, inferred or unknown, the one on
  its newest write that declared one; `declaredAt` that write's ISO time;
  `textChangedSince` true when its text now differs from the text it was declared on,
  so the word may describe an earlier text; an edit of white space or letter case alone
  is none, and a text put back reads unchanged; null where none was declared) and
  `upstreams` (its open entries and those marked
  unavailable, as `thought_upstreams` lists them, the first 20, `moreUpstreams` the
  rest). It is read in the statement that reads `support_of`, one snapshot. Nothing counts them as independent, nor folds them into one (SMD-3905). The MCP text
  gives a line a source (its acquisition, its entries counted by kind and by mark; past
  ten, those with nothing on one line), names each upstream two or more of them share,
  and each source whose upstream entry is another of them, and says a source in no such
  line is not thereby independent; a `moved` source's line says it is of its text now;
  the value holds every entry. `upstreamsRead`
  false (a role that cannot read `thought_upstreams`, or either of `thought_sources`
  and `thought_forgotten`): each `upstreams` and `moreUpstreams` null;
  `acquisitionRead` false (a role that cannot read `thought_audit`): each
  `acquisition` null. At most 1000 sources are read, the first distinct ones in the
  entries' order, `moreThoughts` counting the rest. A brain before 191: `provenance`
  null. `thought_impact` carries the same for each thought entry its page lists, its
  text naming for the page the shared upstreams, the copies among them, and each
  listed thought whose upstream entry names the thought being corrected; it walks
  records, so a thought linked to the root by an upstream entry alone is not listed.
- A role without the `support` grant group, holding the capture group, has
  `update_thought` with `support` alone fail, naming the table; a capture or an edit with
  `support` answers, the thought written and its `support` `UNAVAILABLE`
  (`no_support_grant`). `thought_support` and `thought_dependents` still answer: the
  capture group holds every table they read. Nothing else fails. Preflight's `support` row
  checks the functions and the view, and the grant: before 173 a skip, a function or the
  view missing where 173 stands a failure.

### The grounding rule (SMD-1733)

A write that declares its content inferred names the thoughts it was inferred from, or
is refused (migration 184). `capture_thought` and `update_thought` take three arguments
for it, and since 188 a fourth, `acquisition` (SMD-3895), over REST (in the body) and MCP
alike:

| Argument | Takes | What it does |
| --- | --- | --- |
| `stance` | `stated`, `retrieved` or `inferred` | recorded on the write's audit event; `inferred` must rest on something |
| `acquisition` | `observed`, `reported`, `copied`, `inferred` or `unknown` | how the content was obtained, recorded beside the stance (`thought_audit.acquisition`); `inferred` must rest on something, as an inferred stance must |
| `cites` | thought ids, or the client_key a thought keeps, up to 200 | what an inferred write rests on, beside `derived_from` and a support record's sources |
| `allow_ungrounded` | `true` | lets an inferred write with nothing it rests on in the brain land, loudly |

- **What grounds an inferred write:** its `cites`, its `derived_from` (a capture's), or
  its support record's sources but a `contradicts` entry's. The REST core puts every one
  that exists on the write event's cites, which migration 184's `validate_write_event`
  checks: a support record is written after the thought, in a write of its own, so its
  sources ride the event. The write's own thought (an edit's, or the one already holding
  a capture's text) is no ground of its own: a cite or support source naming it is left
  out. Resting on nothing and not let through, the write is refused `UNGROUNDED` (422)
  before any model call, and nothing is written.
- **Refusals:** a `cites` entry that is no id, `REFUSED_CITES_SHAPE` (400); one naming
  no thought, `CITES_MISSING` (422, its `positions`). A capture-only key may declare
  `stated` or `retrieved`, and any acquisition but `inferred`; `inferred` (as a stance
  or an acquisition), `cites` and the override are refused it
  (`REFUSED_GROUNDING_SCOPE`, 403, naming the `argument`): its answer would say whether
  a thought it named exists.
- **The reply** carries `grounding: {stance, acquisition, restsOn, ungrounded}` when the
  write declared a stance, an acquisition or cites (each of `stance` and `acquisition`
  null where it declared none). Over MCP a capture's reply
  says it on a line of its own, the override's starting `Note:`; an edit's says it in
  the parentheses of its `Updated …` line. The audit event keeps the stance and what
  the write rests on, and only it: `thought_impact` and a delete's citation guard
  follow support records, so a write that should be re-checked when a source is
  corrected gives one (`support`); the reply says "citing N thoughts"; an inferred
  event with no cites is one the override let through, which nothing else writes.
- **An edit** with a stance, an acquisition or cites and nothing else to change is
  recorded as a restatement: an audit event with an empty diff (046), the text left as
  it is (migration 188 counts an acquisition a declared event, as 046 counts a stance).
  An empty `cites` declares nothing. An `acquisition` beside a support record alone is
  an edit, as a stance is, the record's sources its cites. A reader's re-capture of a
  text already held, declaring an acquisition, records it the same way; a capture-only
  key's re-capture leaves the row as it is.
- **A support record refused after the thought** (`SOURCE_MOVED`, `THOUGHT_MOVED`)
  leaves the write grounded on the sources it named: the event records what the write
  claimed to rest on, and the reply's `support` says the record was not written.
- **A write declaring no stance** is refused nothing new, and sends no stance.
- Preflight's `grounding rule` row warns where 046 re-applied by hand put a validator
  without the rule back, and fails where 184's validator stands without
  `ob1_write_event_grounded`; 046's remedy names 184, then 187. Its `acquisition` row
  warns where 188's column stands and a by-hand file put back a body without it, naming
  each; every remedy naming a file that holds one of those bodies names 188 after
  everything, 187 included.

### Upstream entries (SMD-3895 PR 2)

Where a thought's content came from (migration 190): its upstream entries, each a kind
(`url`, `document`, `dataset`, `instrument`, `import` or `thought`), a ref, and where
given a version and when it was observed. An argument writes them and two tools read
and close them, over REST and MCP alike:

| Tool | REST | Group | Answers |
| --- | --- | --- | --- |
| `capture_thought`'s `upstreams` | `POST /v1/thoughts`, in the body | capture (a capture-only key: no `thought` or `import` entry) | the capture's value with `upstreams`: record_thought_upstreams's answer or the server's UNAVAILABLE, or null when none was sent or a client_key matched a thought holding other text |
| `update_thought`'s `upstreams` | `PATCH /v1/thoughts/{id}`, in the body | write | the edit's value with `upstreams`; `upstreamsOnly` when it came alone (or beside `support` alone) |
| `thought_upstreams` | `GET /v1/thoughts/{id}/upstreams` | read | `{thoughtId, found, forgottenAt, entries, history, more}` |
| `withdraw_upstream` | `POST /v1/upstreams/{id}/withdraw`, `reason` in the body | write | `{outcome: withdrawn \| nothing_to_withdraw, entry}` |

- **The status is the brain's.** `asserted` for any key's word, an `import` entry
  naming the thought's own source row too; `unknown` for a write naming no key;
  `verified` only for the brain's own import entry, which its importers write. A status
  the caller sends that differs is kept beside it (`askedStatus`).
- **Each key owns its set**, read by its agent id, or by its name where none was
  recorded (a new key given an old key's name takes none of the entries the old key's agent id wrote). Sent again the same in
  every field (kind, ref, version, `observed_at`, the status asked), an entry is kept;
  one the key no longer sends is closed `replaced`; another key's entries are never
  touched; an empty list closes the key's open ones. `withdraw_upstream` closes one
  entry, `withdrawn` (into the history) or `unavailable` (kept among the thought's
  upstreams, marked, and in the key's set: sent again, it stays so; it cannot be
  reopened): an operator key any, any other key its own and never the brain's own
  (`REFUSED_UPSTREAM_NOT_YOURS`,
  403, naming the writer and whether the entry is the brain's own, the reply saying how to record the source in one's own set).
- **A verified import is the brain's own**, one per source and in no key's set: the
  import path (the board sync and the importers) writes it from the thought's source
  row, closes one that no longer matches, on this thought or on one a take left, and
  never re-creates one an operator withdrew or marked unavailable, of that source at that
  hash on that thought (a new hash is a new entry, and so is a take of the source to
  another thought); one it replaced itself is written again when the source comes back
  to that hash (a revert, a take back).
- **Refused before anything is written.** `observed_at` is a day (its UTC midnight) or
  a time with its zone, and a time there is. Anything else, a NUL in a ref, a ref on two
  lines (an import's identity excepted), a `thought` ref that is no id, an `import` ref that is no `<system>:<identity>`,
  and two entries of one kind, ref and version in one list are refused by the schema
  (`REFUSED_INPUT`), nothing written.
- **History keeps a ref whole.** A withdrawn or replaced entry stays readable in
  `thought_upstreams`' history: a ref that holds a secret (a URL with a token) is removed
  by deleting or forgetting its thought, nothing else.
- **Written after the thought**, in a transaction of its own, as a support record is:
  refusals (`BAD_ENTRIES`, `THOUGHT_NOT_FOUND`, `FORGOTTEN`, `UPSTREAM_NOT_FOUND`) and the
  server's `UNAVAILABLE` (a raise, its reason one of the server's words) are values beside
  a write that stands. Alone, an edit of `upstreams` is refused `NOT_FOUND` for no
  thought, whatever the brain would say of its entries, and checks `if_unchanged_since` as `support` alone
  does; such an edit whose entries the brain refuses answers 200 with the refusal in
  its `upstreams`, as `support` alone does.
- **A capture-only key's re-capture** of a text already held writes its entries on that
  thought too; the reply's counts tell it only whether its own earlier entries still
  stand there. It cannot read or withdraw entries: it changes its set by capturing the
  same text again with its new list.
- **A capture-only key** may send a url, a document, a dataset or an instrument, each
  asserted, its scope `capture`; a `thought` entry (whether one exists is a reader's to
  learn) or an `import` entry (the brain's own source row) is refused
  `REFUSED_UPSTREAMS_SCOPE` (403, naming the kind) before anything is written.
- **Marks are read, never stored**: `gone` or `forgotten` for a thought entry whose
  thought is not there, `moved` for a verified import that is no longer its thought's
  source row (the canonical changed, the identity taken by another thought, or the row
  gone), `unavailable`. A thought's entries go with it when it is deleted or forgotten.
  MCP's structured value for a capture or an edit gives each entry's id and words, its `ref` where it is an id
  (a URL or a name is nulled there, as every caller's free text is); the reply's text,
  and the structured value of `thought_upstreams` and of a withdrawal, carry every ref whole.
- **Imports.** The board sync and the importers keep the thought's own import as a
  verified entry after its source row (`ingest-structure.ts`, 190's
  `record_import_upstream`), the run's key the writer of a new one; migration 190
  backfilled one for every source row, its writer named `migration 190`, which the next
  import of a moved source replaces.
- A role without the support group's grants on `thought_upstreams` writes no entries
  beside a capture or an edit (the reply's `upstreams` `UNAVAILABLE`,
  `no_upstreams_grant`), and an edit of `upstreams` alone, `thought_upstreams` and
  `withdraw_upstream` fail. Preflight's `upstreams` row checks the functions, the
  table and the grants: before 190 a skip, a function or the table missing where 190 stands a failure, a grant missing a warning.

### A stated valid window (SMD-2011 PR 3)

`capture_thought` and `update_thought` take `valid_from` and `valid_until`, when what
the thought says began and stopped being true (migration 187), over REST (in the
body) and MCP alike. Each is a time with its zone, a day (its UTC midnight, so a fact
true through 31 May ends at 1 June), or a local time and its IANA region
(`2026-03-01T10:00 Europe/London`), which Postgres resolves (an hour a clock change
skips is read an hour on, one it repeats as the later), kept to the millisecond; a
clock with no zone, or a zone's abbreviation, is refused (`REFUSED_INPUT`, 400).

- **Where the window closes:** at the stated end or the earliest start among the
  thoughts that supersede it, whichever comes first. The stated end is kept
  (`stated_until`) when the other comes first, and the window reopens to it when the
  pointer is cleared. A stated end is applied with the write; a pointer's by sleep's
  window pass.
- **An edit** leaves an end it does not name and clears one given null. A start after
  the window's end moves the end with it. An end before the start the thought states is
  refused, `REFUSED_WINDOW_ORDER` (422, `standing` true), as are two ends out of order.
  The reply's `window` is what the edit left: `from`, `until`, `closedBy`, `fromStated`,
  `untilStated`, `statedUntil`, `endMoved` and `endDropped` (an end written to the row by
  hand, which a start past it drops).
- **A capture's** window is recorded on a new thought; text already held keeps its own,
  as it keeps its provenance. The reply's `window.written` says which to a key that can
  read, and is null (`why`: `not_told`) to one that cannot; its `from` and `until` are the
  ends as the database read them.
- **Any key may state one:** it says nothing of the brain.
- **A passed end** is a label on the default reads. It leaves the validity state and
  `eligible` as they were; `valid_now` and `valid_at` read it, and `prefer_current`
  and `plan_context` rank it lower (189). A fact that ended before its capture, with no start
  stated, has `from` null and is taken to have begun.
- A brain before 187 records the ends on the audit event alone, and the reply says so.

### What correcting a thought touches (SMD-3897)

Everything recorded as resting on a thought, walked down and paged (migration 177,
`thought_impact`; db/README.md says what the walk follows and how it is bounded). One
read, over REST and MCP alike:

| Tool | REST | Group | Answers |
| --- | --- | --- | --- |
| `thought_impact` | `GET /v1/thoughts/{id}/impact?fingerprint=&max_depth=&work_cap=&after=&limit=` | read | `{found, thoughtId, fingerprint, replaced, maxDepth, workCap, complete, cut, reachedDepth, visited, rows, counts, unread, entries, provenance, cursor}`; `{found: false, forgotten}` for no thought |

- **What it walks.** The edges a thought rests on another by are followed: a support
  record's entry, a citation, `derived_from` on a thought with no record, and a lineage
  row whose artifact is a thought. For each thought it reaches it lists the open items
  raised from it, any status, and the lineage rows it fed; the root's judged relations
  and thread edges are listed as context, not as dependents, and never followed: a
  relation's `id` is the other thought, its `restsOn` the one asked about, and its
  `relation` whether the other is the newer or the older. Each entry is `{class,
  depth, id, restsOn, via, relation, set, exact, fingerprint, version, recordId, legacy,
  producedBy}`, `class` one of item, thought, relation and artifact.
- **Action-first.** Open and proposed items, then done and dropped ones, then thoughts,
  relations and artifacts, each by depth, then id. An exact entry's `version` says
  whether it rests on the version given as `fingerprint` (`replaced`, the one a
  correction replaces), the current one, or an earlier one.
- **Bounded, and said.** `max_depth` 1 to 10 (5 by default), `work_cap` 1 to 10,000 rows
  (10,000, the most, by default: past it the walk is cut). `complete` is true when
  neither cut the walk and every record kind was read; `cut` says which did; `unread`
  names the kinds the server's role cannot read, left out. A work cut is spent in the
  walk's order, thoughts before items within a level, so the level it cut loses its open
  items before its thoughts: `list_items` with `origin_thought` reads a thought's items
  whole. `counts` count every row of the walk, not the page's (under a work cut, the rows
  found before the bound).
- **Fingerprints.** `fingerprint` is taken in either case and lowered, as every write of
  the brain stores a key and as `revalidate` reads one; 177 compares it exactly, so a key
  a write outside the brain's functions stored in capitals never reads `replaced`. A
  fingerprint in the answer that is not 64 hex digits (the database checks a stored key
  only as text) reads null, as a lineage row's `producedBy` that is no pass key does.
- **Paged by a cursor bound to its walk.** `limit` entries a page, 1 to 500 (100 by
  default). The `cursor` carries 177's key with the walk it came from — the thought,
  the fingerprint and both bounds — so one passed under another walk is refused
  `REFUSED_CURSOR` (`reason` filters), one of no shape `reason` shape: 177 checks only a
  key's shape, and a key read from another walk is shaped as one. Each page walks
  again: no entry repeats while the records stand still, and one written or changed
  between pages may be missed or listed again (an item whose status changed moves in
  the order).
- **Recorded dependencies only.** A thought that only mentions this one records no
  dependency and is not listed; instruction kinds (SMD-1721) are not built, so none is.
  The reply's text says so on every answer. Nothing is written and no model is called.
- An id that is no thought answers found false, `forgotten` true for a forgotten one. A
  capture-only key is refused, as for every read (403). A brain before 177 faults the
  tool, naming `thought_impact`. Preflight's `impact` row checks both functions and
  which tables the walk reads the server's role may SELECT: before 177 a skip, a
  function missing where the ledger records 177 a failure, thoughts unreadable a warning
  that the tool faults, another table unreadable a warning naming what the answer leaves
  out. A role holding the capture group alone reads every table but `open_items`, which
  the items group grants.

## Where a tool's logic lives (SMD-2283)

A tool is three pieces, so that the REST core (SMD-2284) calls the same logic the
MCP tools do rather than a copy of it:

- **`core/`** — what the tool does, with no MCP types and no prose. `core/schemas.ts`
  holds every tool's title, description, behaviour hints and zod input schema, keyed by
  the manifest's names (`tools.ts`). `core/reads.ts` holds the read operations, each a
  function of the caller's principal and its typed input: the search operation with its
  egress gate and query log, the store reads, `brain_info`'s shared read, the job tools.
  `core/writes.ts` holds `capture_thought`, `update_thought`, `delete_thought`,
  `forget_thought`, `reset_capture_stamp` and `append_thought_evidence`: the shapes, a capture-only key's
  trimmed provenance and owned pointers, the egress gate, the model calls, the write and
  its cites. `core/workers.ts` holds the worker actions (`retry_failed`,
  `release_stale_leases`, `run_worker`'s dry run), which the keyed REST POSTs
  (`/worker-retry-failed`, `/worker-release-leases`, `/worker-run`) call too.
  `core/claims.ts` holds the work-claim tools (`claim_work`, `renew_claim`,
  `release_claim`, `list_claims`, SMD-3598; `set_claim_waiting`, SMD-4596, over
  158's) over migration 115's functions, `core/review.ts` the review list
  (`review_list`, SMD-4596) over 159's, and
  `core/priority.ts` and `core/items.ts` the priority and open-item tools over 116's and
  117's. `core/caller.ts` is what those three share (SMD-3780): a store call that
  returns, rather than throws, the refusal the database raised (an argument, or for
  115 an ingested key), and the registry's failure to give an agent id as each one's
  `…_UNATTRIBUTED` refusal; and, for the priority and item writers, the scope a
  writer states and the read-only refusal. Each operation returns its typed value or a
  typed refusal (`core/refusal.ts`: a `code`, whether it is `retryable`, and the facts
  to say it with), and throws a fault. `core/context.ts` is what they run against: the store,
  the provider settings and the one embedder, the query log, the door a write records.
- **`render.ts`** — the words: each tool's reply rendered from that value, the text the
  tools have always said.
- **`api.ts`** and **`rest/`** — the REST core: the routes, authentication and the
  JSON answer, which the MCP server (`mcp-server/`) renders with `render.ts`. It
  builds no store and makes no egress or embedding call: it hands root.ts's readers to
  the core, says it serves (`serveHere()`) and closes the store at a stop. Until
  SMD-2287 PR 6b, `index.ts` joined the two for MCP the same way: validate (the SDK
  ran the spec's schema), call the operation, render.
- **`mcp-edge.ts`** — what the MCP endpoint answers around the SDK's transport:
  - the methods it serves and its CORS headers;
  - the JSON-RPC refusal envelopes, and a notification's bare 202 or 503 (SMD-2106);
  - the public origin's challenge and its 503 (SMD-2382);
  - the bounded read of a refused body;
  - a request's parts and its calls' record for its line;
  - the stop's cut line;
  - the keyed mirrors' answer to a caller they show nothing.

  It is HTTP alone, with no store, no provider and no environment. It was moved out of
  `index.ts` as it was (SMD-2287 PR 2), so the MCP server as a REST client answers at
  its edge as that one did.
- **`root.ts`** — the process root a serving entry builds on (SMD-2284): `type Env`,
  the one list of what the container's process reads; `initEnv()` and `env()`; the
  store's wiring — `db()` builds it and wires the job sink, `closeStore()` closes it at a
  stop; and the agent registry the keys are looked up through. `sse.ts` keeps an event
  stream alive while a call runs (SMD-1864). Both were moved out of `index.ts` so the
  REST core (SMD-2284) could build on them rather than on a copy.
- **`telemetry.ts`** — the one JSON line written per request, on every route of both
  servers but the keyless liveness probe (SMD-1849), and the line the MCP server
  writes at the end of a listen stream it held (SMD-4459); a request's from one per-request record
  each server's first middleware makes (notFound, for a path that middleware
  never sees): its keys an allow-list, each value held to its rule as the line is written, so no
  URL, key, argument or thought text reaches it (`deploy/README.md`, "What the
  servers log"). The same record is the request's OpenTelemetry span, a point
  on the request-duration histogram and a log record, and each tool call a span
  under it — the request's attributes the line's checked values, a call's its
  own outcome and code, a fault its kind and code — the API's no-ops until
  `OTEL_EXPORTER_OTLP_ENDPOINT` (or a signal's own variable) names a collector
  (`deploy/README.md`, "Traces, metrics and log records").
- **`spans.ts`** — the spans a provider call (`embed.ts`'s `providerCall`,
  preflight's `--deep` probes), a store operation (`createStore`'s store), a
  job's body (`startJob`) and a webhook's deferred work (each of the last two a
  trace of its own, linked to what started it) run under, a provider call's
  and a store operation's point on their histograms and a job's on its own, and
  `faultOf`. It imports nothing — `embed.ts` and `store.ts` are imported by
  `db/`'s workers and `evals/`, which install no package of this directory's —
  so a span there is nothing until `telemetry.ts` installs **`tracing.ts`**, the
  OpenTelemetry API's spans, as a server, or preflight under `--deep`, loads it.
- **`otel-setup.ts`** — the OpenTelemetry SDK for traces, metrics and log
  records, loaded only then: an OTLP/HTTP exporter for each signal with a URL,
  spans and log records batched, the AsyncLocalStorage context manager and the
  W3C propagator.

`scripts/check-consistency.ts` check 25 is a tripwire on `api.ts`, `rest/`, `mcp-edge.ts`
and `root.ts` for what a move would leave behind: an import outside the file's list, a
SQL call or `fetch`, the store named outside `root.ts`'s wiring.

Every tool's reply carries a typed answer as `structuredContent` beside the text.
Claude Code, VS Code and Codex show the model `structuredContent` alone when it is present, so:

- A tool whose text is its value's JSON (`search`, `fetch`, `list_thought_ids`,
  `list_logged_searches`, `worker_status`, `job_status`, `scan_thoughts`, the three
  worker actions) answers the value itself. A value is always an object, so
  `worker_status`'s rows ride under `pools` while its text stays the bare array.
- A tool whose text is prose answers its `text` plus fields that cannot carry a
  word a thought, a key or a judge wrote: ids, timestamps, counts, scores, booleans,
  enum codes (a search hit's id, scores, `supersededBy` and demotion reasons; a
  change's id, action, thought id and pointers; the stats' totals; a capture's id,
  whether it was already a thought — a reader's to know — and whether its embedding
  call was made; an edit's id, `updatedAt` and what moved). Every such word reaches
  the model through the text, cleaned and bounded there as it always was.
  `render.ts`'s `guard` holds each such string to the shape its field's name
  promises — a time, a uuid, or one enum token — and nulls anything else, so a
  field typed as a time but filled from a thought's metadata (prefer_current's
  `window.syncedAt`) cannot carry a sentence.
  `brain_info` answers its whole record beside the table: it holds the
  server's and the database's own facts, and one value read from thoughts'
  metadata — the board-sync watermark, which the read itself holds to one shape
  (a UTC instant to the millisecond, never past an hour from now by the
  database's clock) or leaves null — and the workers' heartbeats, rows any role
  with the worker group can write, which `parseHeartbeats` carries only in full
  (a known worker's key and job of a bounded alphabet, counts, the enums as
  written, the database's own instant) and otherwise counts as ignored.
  `task_status` answers its whole value beside its text the same way: its states
  are built from those rows and the coordinator's, which `parseCoordinator` reads
  as strictly, refused whole when not of the shape.
- A refusal answers `{ code, retryable, text }`. The reads': `NOT_FOUND`,
  `REFUSED_FILTER`, `REFUSED_EGRESS` (with its `rule`), `REFUSED_SINCE`,
  `REFUSED_CURSOR` (list_thoughts' with its `reason`, `shape` or `sort`, and for
  `sort` the one the cursor was made under). Capture's: the pointer and metadata shapes
  (`REFUSED_SUPERSEDES_SHAPE`, `REFUSED_DERIVED_FROM_SHAPE` with the
  `positions` of every entry that is no thought id, told to every key since a
  shape says nothing of what exists, SMD-2470,
  `REFUSED_METADATA_SHAPE` with its `problem`, the `key` unless the key itself
  is malformed, and the `count` or `length` a client trims by; a capture-only key is refused the keys a ticket's lifecycle is read
  from, `issue`, `ticket`, `status`, `status_type` and `linear_updated_at`,
  SMD-2617, SMD-2657; since SMD-4769 a caller's metadata is at most 32 keys,
  each any JSON value nested at most four arrays or objects deep, the whole at
  most 32 KiB as compact UTF-8 JSON, each capture's (`too_many_keys` with its
  `count`, `too_deep`, `too_large` with its `length` in bytes;
  a write key's re-capture merges its keys onto the thought's, as before), no
  string or object key holding a NUL or a lone surrogate (`bad_text`) and no
  number past JSON's range (`bad_number`); the keys the brain reads —
  `sensitivity_tier`, `project`, `priority`, `due_date`, `confidence`,
  `summary_model` and the ticket keys — each one string, number or boolean of at
  most 200 UTF-16 units (`bad_value`, `value_too_long` with its `length`), and
  `kind`, read too, only a word as a key is, 2–40 lower-case letters, digits and
  underscores starting with a letter (`bad_kind`); a key's own value is the
  first of the four levels; `evidence` is append_thought_evidence's (`reserved_key`); a key that is a plugin's
  name with hyphens made underscores, or starts with it and `_`, at any depth (compared as a reader takes it: case,
  camel case and punctuation aside), and another key read as `source` (`source_`, a nested `source`) whose text, or
  a list's, names a plugin, are that plugin's own (the example plugin owns none), refused to any other caller by a
  capture and by an edit's patch alike (`plugin_key` with the `plugin`, SMD-5384); an edit's patch's `source` is
  capture's alphabet once trimmed and lower-cased, and stored so, or null (`bad_source`)), `REFUSED_SOURCE_RESERVED`
  (with the `source`: `linear`, the board's, SMD-3600, or a plugin's name, with the `plugin`, SMD-5384), SMD-1978's pointer
  codes (`DERIVED_FROM_MISSING` with a reader's `positions`, a reader's `REFUSED_SUPERSEDES_UNKNOWN`,
  `SUPERSEDES_UNJUDGED`; a capture-only key's `supersedes` it cannot prove its
  own is dropped, not refused, SMD-2473, and a thought another key or board-sync
  has since taken, or that something already supersedes, is not its own, a
  pointer written before the taking lapsing, migration 082, SMD-2638), the grounding
  rule's (`UNGROUNDED` with `sourcesMissing` where a support source names no thought,
  `CITES_MISSING` with its `positions`, `REFUSED_CITES_SHAPE`, `REFUSED_GROUNDING_SCOPE`
  with the `argument`; an edit's too, SMD-1733). An
  edit's and a delete's: `NOT_FOUND`, `REFUSED_NOTHING_TO_UPDATE`,
  `REFUSED_SUPERSEDES_SHAPE`, `REFUSED_STALE_READ` (with the row's
  `currentUpdatedAt`, to retry from without a re-read), `REFUSED_DUPLICATE_CONTENT`,
  `REFUSED_SUPERSEDES_UNKNOWN`, `REFUSED_WOULD_CYCLE`, `REFUSED_CITED` (with
  `citedBy`), and `REFUSED` for a refusal the store names that this server does not
  know. A search's, a capture's and an edit's: `EMBEDDING_PROVIDER_ERROR` (with its
  `reason`, the provider's `status`, the `setting` and `check`, SMD-2892). A proposal's decision's: `NOT_FOUND`, `REFUSED_EDITED_SINCE`, `REFUSED_LINEAGE_PAIR`,
  `REFUSED_WRITER` (each with the proposal's `id`, the WRITER and lineage ones with the
  `flags` force would also waive), `REFUSED_REVIEW_ARGUMENT` (with its `problem`),
  `REFUSED_DIRECTION_REQUIRED` (with the `verdict`), `REFUSED_ALREADY_ACCEPTED`,
  `REFUSED_ALREADY_SUPERSEDES`, `REFUSED_PROPOSAL_WOULD_CYCLE`, `REFUSED_SUPERSEDED_GONE`
  (with the thoughts' ids; SMD-3338). A settled part's decision's (SMD-4446): `NOT_FOUND`, `REFUSED_PART_STALE_READ`
  (with the part's `status` now and `sameStatus`), `REFUSED_PART_ALREADY_DECIDED` (with its `status` and `sinceRead`),
  `REFUSED_PART_WRITER` (with `shownBy`, `captureOnly`, `lowerTrust`, the `status` and `edited`),
  `REFUSED_EDITED_SINCE` and `REFUSED_REVIEW_ARGUMENT`. The worker actions': `REFUSED_EMPTY_WORK_TYPE`, `REFUSED_LIVE_LEASE_NEEDS_WORKER`,
  `RUN_WORKER_DRAIN_NOT_AVAILABLE` — the codes their REST POSTs answer as a 400. Which
  facts a refusal carries is declared beside its code (`core/refusal.ts`'s `FACTS`),
  so a new code does not compile until they are.
- A fault answers `{ code: "FAILED", text }`, with no `retryable` yet —
  classifying faults is SMD-2461 — except capture's, `STORE_UNAVAILABLE` and
  retryable, which the session hook keys on (SMD-1978).

The core's values are whole, for the REST core.

## The REST core (SMD-2284)

`bun api.ts` serves every operation the tools expose as JSON, over the same core and
the same process root (`root.ts`) as the MCP server. In the stack it is the `api`
service — the server's image with `command: ["api.ts"]` — reached as
`api.ob1.internal` on the mesh, and at `/api` through the proxy only where the
operator names `deploy/compose.api-public.yaml` (`deploy/README.md`, "The REST core
and its opt-in `/api`"); there the links it answers carry the `/api` the proxy
stripped (`X-Forwarded-Prefix`).

- **Routes** come from `rest/routes.ts`, one per tool in the manifest (a tool
  without one does not compile): `GET /v1/thoughts`, `GET`/`PATCH`/`DELETE
  /v1/thoughts/{id}`, `GET /v1/thoughts/{id}/entities`, `GET /v1/entities/{id}`, `POST /v1/thoughts`, `POST
  /v1/thoughts/{id}/reset-capture-stamp`, `/evidence`, `/mentions` and `/forget`, `POST /v1/search` (and
  `/keyword`, `/compat`), `GET /v1/stats`, `/v1/changes`, `/v1/thought-ids`,
  `/v1/logged-searches`, `/v1/proposals`, `/v1/settled-parts` (and `POST /v1/settled-parts/{id}/review`), `/v1/brain`, `/v1/workers`, `POST
  /v1/workers/retry`, `/release-leases`, `/run`, `POST /v1/scans`, `GET
  /v1/jobs/{job_id}` and its `/stream`. A GET or DELETE reads its input from the
  query string, a POST or PATCH from a JSON body, and input sent the other way is
  refused; a search's text always rides a body. The input is the tool's own zod schema
  (`core/schemas.ts`), held strictly: an unknown field is refused. A GET whose headers
  announce a body is refused too (Bun hands a GET's handler no body, so its input would
  vanish). A HEAD answers what the GET would before it looks anything up — the caller's
  standing and the input as the schema holds it — with the GET's content type and no
  body, and never runs the operation, so a HEAD for a thought that is not there, or with
  a `since` or `after` the operation itself would refuse, is still a 200. A method a path
  does not take is a 405 naming those it does.
- **A scan is a job.** `POST /v1/scans` answers 202 with a handle at once, and the scan
  runs on in the REST core; `GET /v1/jobs/{job_id}` and its `/stream` read it, for the
  key that started it alone. A job is given 30 minutes: one still running then is
  failed, code `JOB_TIMEOUT`, message `job exceeded 1800 s`, and its body's signal
  aborted (`jobs.ts`'s `DEFAULT_JOB_MAX_MS`). No setting changes that bound (SMD-2907).
- **`GET /openapi.json`** is built from the same two sources, so it lists every
  operation with the input its route parses. **`GET /v1/whoami`** names the
  calling key, its scope, its digest, its agent id and the operations it may
  call, and — forwarded — its `act`. The digest is what the agent registry
  knows the caller by: a key's SHA-256, or, of a token caller, a digest of its
  issuer, its subject and the client it signed in through, if any, which a new
  token of theirs keeps. It is no credential.
- **`POST /v1/callers/standing`** (SMD-4493) answers, for up to 256 callers each
  named with the digest `whoami` gave for it, whether each `stands`, is
  `revoked` in the agent registry, or is `unknown` to the key list (a key
  caller whose line has gone, or whose key was rotated; never a token caller).
  It is the forwarder's alone (below), made by hand as `whoami` is, and no
  operation of the manifest. It reads the registry once for the callers asked
  of, and writes nothing of them: none is registered, renamed or stamped. (The
  forwarder is looked up as on any request it carries.) Every pair is answered,
  or none: any answer but the 200 answers for no caller. A registry that cannot
  be read is a 503: from the read it is `STORE_UNAVAILABLE`, and a table held
  by a lock ends the read at 250 ms. From the forwarder's own lookup, which
  meets the fault first when the REST core has no cached answer for the
  forwarder, it is `BUSY` with `credential: "forwarder"`, after that lookup's
  retries, some two seconds. Each pair also carries `order` where an operator
  has ordered that name's listen streams ended (`end_listen_streams`,
  migration 160): the name's latest order, as `{id, at, ageSeconds}`, its age
  as its row was read, by the database's clock as `at` is. `ordersRead`
  is true where every order on a name asked of is in the answer, and false
  where the orders could not be read. They are read after the revocations,
  their lock wait capped at 250 ms and the read at a second, and are never
  the answer's failure: where they cannot be read (a database before 160,
  a role without the server group's grant on `listen_stream_orders`, a
  held table) every pair is answered with its standing and no order,
  `ordersRead` is false, and the REST core says so in one line as that
  begins and one as it ends. (Behind a pooler in statement mode the
  revocations' own read fails first, and the answer is the 503.) A name
  that holds a NUL can have no order and is left out of the read; a
  question of such names alone reads nothing and is answered `ordersRead:
  true`, which says nothing of whether the orders can be read. A name has
  no bound but the body's, 1 MiB, so 256
  names of some four thousand characters each are a 413 for all of them. A
  digest read as revoked also loses the REST core's cached answer, so its key's
  next request is looked up and refused then, not up to
  `OB1_AGENT_CACHE_TTL_MS` later. The exceptions are a lookup of that key
  already in flight, which caches its earlier answer again, and a registry that
  cannot be reached at that next request, which serves the key by name. The
  route is what the MCP server asks, once a minute, of the callers whose listen
  streams it holds (`docs/mcp-listen-streams.md`, SMD-4493); a server that
  holds none asks nothing, except while a pass of its has had no answer, when
  it asks of no caller.
- **Authorization** is the key's: `x-brain-key`, `x-access-key` or `Authorization:
  Bearer` — never `?key=`, which only URL-only MCP connectors need. No key or a
  wrong one is a 401 `UNAUTHORIZED`, a revoked one a 401 `REVOKED`, a busy registry
  a 503 `BUSY` with `Retry-After`, a scope that does not reach the operation a 403
  `FORBIDDEN` naming the scope it needs.
- **The authorization server's tokens** (SMD-2286, `oauth-token.ts`): on a stack
  with the `auth` profile and a sound `OB1_PUBLIC_ORIGIN`, an `Authorization:
  Bearer` JWT that no key matched is checked as a token issued for
  `<origin>/api`. Its `brain:` scopes act as a key's scope, and the caller is
  `oauth:<sub>+<client>`, the subject and the client it signed in through (the
  connector an exchanged token nests in its `act`), or a service's
  `oauth:<sub>` alone: a principal per client, with its own registry row
  (SMD-3064). A token this server does not accept is a 401 `UNAUTHORIZED` with
  `credential: "token"`. A valid one whose scopes name no key scope is a 403
  `FORBIDDEN` with `credential: "token"` (`insufficient_scope`). One it has no
  signing keys for is a 503 `BUSY` with `credential: "token"` and `Retry-After:
  30`; one whose principal the registry revoked, a 401 `REVOKED` with
  `credential: "token"`. Elsewhere a token is an unknown key.
- **Forwarded** (SMD-2284, the ADR's decision 7): beside a caller's key, the
  `x-brain-forwarder` header carries the key of whoever forwarded it — the MCP
  server's, a `forward`-scope key, which is no caller's (`keygen.ts --scope
  forward`). The caller's key still decides everything; the forwarder is
  recorded as `act` (`{name, agentId}`) — on every thought write's audit row
  (`thought_audit.actor_context.act`) and in `whoami`; the action log, jobs and
  the query log keep the caller's id alone. Anything but a forward-scope key in
  that header, an empty one or two of them included, is a 401 `UNAUTHORIZED`
  with `credential: "forwarder"`, checked before either key reaches the
  registry; a revoked one a 401 `REVOKED`, a busy registry a 503, each with the
  same — so a client holding two keys cannot stamp one as the other's carrier. A
  request it carries is answered its refusals and its captures whole (SMD-2287), the
  words the MCP server says them in, which the caller's key alone is not told over
  REST: a forwarder key is the MCP server's alone, never an integration's.
  Alone in that header, with no caller's key, it reaches the one route above
  (SMD-4493), where a key or a bearer token in a caller's header is refused
  403, whatever it is. So a holder of a forwarder key can ask of any digest
  whether its key is revoked or still listed, and so try guesses at a key, 256
  a request; and of any caller's name, whether an operator has ordered that
  name's listen streams ended, with the order's id and when. Guessing finds no
  key `keygen.ts` minted; it could find an old
  single key someone chose.
  The public `/api` route deletes the header, so it is read only inside the
  stack (`rest-client/` sends it, and nothing in the stack does until the MCP
  server forwards, SMD-2287). Mint a forwarder under a name never used before —
  the registry reads a known name with a new digest as that agent's rotation.
- **Answers.** A success is the operation's value, for a key that can read (a capture
  is a 201 with its `Location` and `embeddingAttached` — whether this capture wrote its
  vector with the row, false when the egress gate refused the embedding call or the
  provider did not answer it, `vectorFailed` saying why (on a re-capture the row then
  keeps any vector it had); a scan a 202 whose handle points at
  `/v1/jobs`). A capture-only key is told what the MCP tool tells it — the id,
  `embeddingCall`, `chunks`, `contextFailures`, `vectorFailed`'s word — and not the provider's address, the
  egress gate's reasons or the extractor's tags — unless a forwarder carried the
  request, which is answered the whole value for the MCP server to word for that key,
  as a refusal is (SMD-2287). A refusal is its code, `retryable` and the facts its code declares
  (`core/refusal.ts`'s `FACTS`), never the caller's input or the store's words, at
  the status `rest/routes.ts`'s `REFUSAL_STATUS` gives it: 400 a shape to mend, 403 a
  rule, 404 nothing there, 409 a conflict, 422 a reference to nothing, 501 a mode
  not built, 503 retry, or the brain waiting on its operator (with no `Retry-After`:
  a refused key or model, a registry it cannot reach). Carried by a forwarder, a revoked or busy caller's key is
  named (`name`), for the MCP server's line (SMD-2287 PR 4b), and a refusal also holds itself whole
  as `refusal` — its words included, the caller's input quoted back and the
  store's or the egress gate's — so the MCP server says it as it always has
  (SMD-2287). It is the refusal as the operation made it for that caller, the
  existence-oracle rule applied: what `render.ts` has always been handed, and
  bounds into its text. A refused input is a 400 `REFUSED_INPUT`
  naming each field and zod's reason. A fault is a 500 `FAILED` with its message, as the MCP tool's text
  gives it, and no `retryable` until SMD-2461 — but capture's is a 503
  `STORE_UNAVAILABLE`, retryable, the verdict the session hook keys on. Every
  retryable 503 carries `Retry-After`. A core input Postgres would refuse is refused
  before it, through both doors (SMD-2534): `list_thoughts`' limit, `days` and `after` are
  bounded in its schema since SMD-2995; a non-UUID id on update or delete is `NOT_FOUND`;
  `update_thought`'s `if_unchanged_since` is a time with its zone by `core/since.ts`'s rule
  and a NUL in a capture's or an edit's `content` is refused, each by the schema; and text
  jsonb cannot hold in an edit's `metadata_patch` (a NUL, a lone surrogate) is
  `REFUSED_METADATA_SHAPE`, as in a capture's `metadata`.
- **The log** is one JSON line per request (`telemetry.ts`, SMD-1849) — the
  method, the route's template, the operation, the key's name, the status, an
  error answer's code and the time — with no query string, key, id or content
  in it.
- **The idle timeout** is Bun's ceiling, 255 s (`api.ts`'s `IDLE_TIMEOUT_S`): on Bun
  1.4.3 the 10 s default cuts a GET whose handler has not answered — measured, a
  14-second GET reset at about 12 s while a POST ran on — and the MCP server's
  whoami, fetch, stats and job polls are GETs a locked table can hold that long
  (SMD-2287). A dead keep-alive socket on the stack's internal network is held up to
  255 s.
- **`GET /health`** is liveness with no key, for the container's healthcheck, and
  writes no line. With a key it answers as `index.ts`'s `/health` did: the brain's
  record on the health surface (statements capped, within `HEALTH_DEADLINE_MS`) for a
  key that may read `brain_info` and that the registry clears in time, and liveness
  for any other key, never a refusal. The MCP server as a REST client (`mcp-server/`,
  SMD-2287) shows that record at its public `/health`. The tool's record, on the slower
  tool surface, is `GET /v1/brain`. A write through the REST core records its door
  as `open-brain-api` (thought_audit.origin).
- **Jobs** are durable as the MCP server's are (069's `jobs`), and its own: each server
  writes its door on the jobs it starts (`jobs.door`, migration 078) and its start-up
  reconcile marks only those lost, so the REST core and the MCP server on one database
  leave each other's live jobs alone.

`test-rest-sql.ts` runs every operation through both servers on one database, over
data each has something to say about, and holds that the MCP reply to a success is what
`render.ts` makes of the REST answer, text and `structuredContent` both — so every word
MCP shows is in the REST answer, which may carry more — and that a refusal is the same
code and facts through both. A refusal's MCP text reads words its facts leave out (the
caller's input, the store's words), so the suite also sends each refusal through the
forwarder slot and holds that render.ts makes of the `refusal` it carries exactly the MCP
reply, for every code that section reaches. Each renderer reads only the outcome it is
handed, so a refusal whole is all the MCP server as a REST client (SMD-2287) needs to
word any refusal as this one does.
`rest-client/` is the REST core's typed client, generated from its OpenAPI document.

## Expected outcome

Each prints `N assertions: N passed, 0 failed` and `PASS`. Each suite's N, and
each shard's, as main's last run counted them, is on the wiki's
[Test-counts](https://github.com/MHarris-SgyMd/OB1/wiki/Test-counts) page,
which Brain Checks writes on every push to main (SMD-3614).

```bash
bun test-server.ts        # transport, auth, tool surface, OAuth discovery and the public origin's challenge, the method guard, /health, the store default, the tool-call keepalive, the stop on SIGTERM and a tool call past its client waited on by the MCP server's, the replies' fenced text and one-line metadata, the legacy route's marker read no more, a proposal's one-line reason and note, the board-sync watermark's shape, the heartbeats' parsing, the proposal queue's and the relations' counts and rows, what became of the findings posted and its row (SMD-2682), one lock wait per table, a `Host` the URL parser refuses, or none, the request line's allow-list and its one line per request, the spans, the request-duration histogram and the log record, a provider call's and a store operation's spans and points, a job's and a webhook's deferred work's traces, the budget for requests no key was accepted for (SMD-1849), a monitor's keyed HEADs outside it, a tool call one trace, the uptime gauge (SMD-3050), the stop's telemetry flush under a bound of its own and what it cut said by signal, an export past its deadline and a partial success counted (SMD-2902), a list cursor through structuredContent at its own field alone (SMD-2995), the cursor of every tool that takes an `after` in its value, vouched for by its listing's own picker (SMD-4829), preflight's telemetry row judged by each line's kind (SMD-2909), a whole-number setting ignored or held said without its value (SMD-3235), the stop's telemetry mark taken at its signal (SMD-3297), the address OB1_LISTEN_HOST names, every stub and child on 127.0.0.1 (SMD-3323), through the MCP server as a REST client and its own entry (mcp-server/, SMD-2287)
bun test-auth.ts          # scoped, hashed, named keys, through the MCP server as a REST client (mcp-server/, SMD-2287)
bun test-rest.ts          # the REST core's routes, OpenAPI, authorization ladder, its JSON request line and its spans, a forwarder's traceparent continued, over a stub core, `bun api.ts` stopped mid-request, and where it listens (OB1_LISTEN_HOST, SMD-3323)
bun test-plugins.ts       # plugins in the contract: manifests, OB1_PLUGINS, an operation through REST, OpenAPI, whoami and MCP behind the scope gate, ctx.call, the plugin login URL, the GUI's registry at GET /v1/plugins, and webhooks: verifyTimestamped, onceById, ctx.defer and the example's replay refusals, a plugin operation's span, a webhook fault's and its deferred work's, through the MCP server as a REST client (mcp-server/, SMD-2287)
bun test-thoughts.ts      # the pure rules, no database or provider: the type aliases, titles and URLs, the embed and chunk-context prompts, the extraction window and its parsing, the consolidate judge's verdicts and decide mode, chunking, the entity gate and genre, the provider's state and the vector mender, and a thought's own subject: its rules, its key and the question pinned by hash (SMD-3306)
bun test-jobs.ts          # the async job registry in memory: the lifecycle, ownership, the SSE frames, retention, the cap, the durable sink through a fake (SMD-2273, SMD-2318) and a run's bound, JOB_TIMEOUT and its words (SMD-2907)
bun run test:local        # fully local provider, no credential
bun run test:sql          # store conformance, real Postgres in a container
bun run test:e2e          # the whole server over MCP with no Supabase at all, OB1_STORE unset, through the MCP server as a REST client (mcp-server/, SMD-2287)
../db/with-postgres.sh bun test-rest-sql.ts  # the REST core beside the MCP server on one database: every operation through both, each read held to a core of the suite's own in process, value for value, and capture, update and delete its rendering and its whole shape, a forwarded capture's too, every refusal's words from the forwarded answer
../db/with-postgres.sh bun test-plugins-sql.ts  # a plugin's tables: the migrator's plugin ledger and its lock, the plugin role's and the login role's boundary, the example's operations through both servers, its webhook's delivery ids, preflight's row
../db/with-postgres.sh bun test-preflight.ts  # the deploy gate: each misconfiguration a subprocess run of preflight.ts refuses, with its real exit code (fewer assertions with no DATABASE_URL, which skips the database sections)
OB1_PREFLIGHT_SHARD=first ../db/with-postgres.sh bun test-preflight.ts  # one shard, as the data-layer job runs it, beside test-upgrade.ts on one Postgres, the rest in a job of its own (SMD-3691): the sections SHARDS in test-preflight.ts lists (SMD-3468)
OB1_PREFLIGHT_SHARD=rest ../db/with-postgres.sh bun test-preflight.ts  # the other, as the preflight-rest job runs it: every section SHARDS does not list; an assertion outside every section would count in both, which [doc] fails on
```

`test:sql`, `test:e2e`, `test-rest-sql.ts`, `test-plugins-sql.ts` and `test-preflight.ts` (as run above) need podman or docker; they use `../db/with-postgres.sh`
to start and remove a throwaway `pgvector/pgvector:0.8.6-pg16`.

## Testing

`test-server.ts` **imports the real server.** That is the point of this directory.

Upstream's Edge Function build, `server/index.ts` (in this tree until SMD-1800),
could not be imported by a test runner — it read `Deno.env` at module scope and
imported from `jsr:` — so the suites beside it reimplemented the server inline and
asserted against the copy. That is precisely how upstream's auth assertions came
to claim HTTP 401 for three months after the server started returning HTTP 200
([issue #487](https://github.com/NateBJones-Projects/OB1/issues/487)). The copy
kept passing.

Daemonic Brain's first answer over there was a drift guard that grepped
`index.ts` as text, which detected the divergence but did not prevent it. Here
there is nothing to diverge from, so the guards are unnecessary and absent.

`test-e2e-sql.ts` goes further: it boots the real server with `OB1_STORE` unset —
the default store is what it drives — and drives the tools over real JSON-RPC
against real Postgres. Only the model provider is stubbed, so the suite stays
hermetic and free.

`test-egress.ts` holds the egress gate (SMD-1903): the policy's parsing, "local"
as a declaration, every term unit, a second opinion that can only refuse, the
three diallers refusing before any request reaches a counting stub — and the
real server under the default, where a capture from a key no term names lands
without a vector and says why at zero requests while the key a term names
reaches the stub. Every other suite that boots the server against a stub
declares it local (`OB1_LLM_LOCAL=1`), which is the upgrade every stack from
before the gate makes.

The three mirror suites went with the Edge Function build (SMD-1800): what they
asserted is this server's behaviour, tested on the server itself — the auth
envelope (`test-server.ts` [4]–[5]), `thought_stats` aggregated in SQL with no page
to fall off (migration 024, `test-e2e-sql.ts`), and the vector written in the same
statement as the row (`test-store-sql.ts` [2], `test-e2e-sql.ts` "the embedding was
stored in the same write").

## Caveats

- **The SQL store's pool is bounded** at `OB1_PG_POOL` (default 10). PostgREST was
  stateless HTTP, so nothing upstream limits concurrency any more — an unbounded
  pool would let a burst of captures exhaust the server's connection slots. Each
  enabled plugin with tables adds a pool of two of its own, opened at its first
  call (SMD-2310), so what a plugin's SQL leaves on a session never meets a core
  query: a server's budget is `OB1_PG_POOL` plus two per such plugin, and the
  stack runs two servers. The REST core adds a second pool of `OB1_PG_POOL`
  connections, opened at a run's first call (SMD-5501): each call a run makes
  holds the run's row on one of them for as long as the call runs, model calls
  included. So a REST core runs at most `OB1_PG_POOL` run calls at once, and a
  run's call past that waits for one to end. A third pool, of two connections,
  is the one a run's close, a retry's new handle and the coordinator's report
  of an end use, opened at the first of them: each keeps a connection while it
  waits for its run's calls in flight, so two that wait keep the others queued
  for up to their waits. The run sweep works through the one connection its
  leader lock and the vector mender's are on, opened at its first tick a few
  seconds after the server starts: it looks there every 5 s, or every 5
  minutes where it is idle, on a brain that runs no workflow too
  ("The run sweep", above). The REST core's budget is twice
  `OB1_PG_POOL` and two more, plus two per such plugin, beside that one
  connection.
- **Auth is unchanged**, which means it is still a single shared key accepted from
  a header or a `?key=` query parameter. Moving runtimes does not improve that; see
  [issue #216](https://github.com/NateBJones-Projects/OB1/issues/216).
- **A tool call may run longer than the runtime's idle timeout.** Bun closes a
  connection that has been silent for its idle timeout — a streaming response
  included, at the next of its 4-second sweeps, so after 8 to 12 s of silence
  at the 10 s default — and the MCP transport opens a tool call's SSE stream at
  once and writes to it only when the tool returns. A capture whose model calls
  took ten seconds was closed under the client with nothing in the server's log
  (SMD-1864). Every event stream now carries a `: keepalive` comment frame
  every 5 s (`SSE_KEEPALIVE_MS` in `sse.ts`), a line SSE parsers discard by
  specification, for as long as the tool runs — up to ten minutes
  (`SSE_KEEPALIVE_MAX_MS`), past which the frames stop, one line says
  `request still running after N s: …` and, on Bun, the idle timeout reaps the
  stream (not logged again as a client leaving) — the MCP server's stream
  excepted, which its SDK transport's own 15 s frame keeps open until the call
  ends, at the same ten minutes (`REST_TIMEOUT_MS`); on Node it stays open
  until the client or a proxy gives up. A provider call is bounded by
  `OB1_LLM_TIMEOUT`, so a call that long is stuck in the database. The brain's
  servers serve with Bun's ceiling, 255 s, for their GETs (the idle timeout,
  above), and keep the keepalive for the proxy in front and a call past 255 s.
  The two intervals are constants, not knobs: 5 s is inside any proxy read
  timeout worth running (SMD-1846). A
  client that closes the connection before the response is complete is logged
  in words beside the request's JSON line (`telemetry.ts`, SMD-1849) —
  `request abandoned by the client after 9.8 s: tools/call capture_thought …` —
  by the method and tool the body names (each the caller's string, cut to 64
  printable characters), never by the arguments; the MCP SDK client gives up at
  60 s by default, so for a Claude Desktop-class client that is the line a
  stuck call produces, long before the ceiling. The call runs to its end on the
  server, and a retry of the same text is `upsert_thought`'s fingerprint no-op
  rather than a second row.
- **A stop finishes what is in flight, for the grace period less 2 s**
  (SMD-2250). On SIGTERM or SIGINT the server stops accepting, waits for the
  requests in flight (a tool call's stream included) and for the tool calls
  still running (one whose client has gone runs on, and a capture may still
  land), closes the database pool and exits 0: `docker compose stop api`
  returns in about 0.1 s idle, or when the last call ends. The wait is
  `OB1_STOP_GRACE` less 2 s (at least 0.5 s): the platform's grace period in
  whole seconds from 1 to 3600, no unit, 10 unless set (Docker's, so 8 s of
  drain). Compose appends `s` to the same variable for the server's
  `stop_grace_period`, so preflight refuses anything else (`30s` would fail
  compose itself, `1m` would be a 1 ms kill); set it to the platform's
  elsewhere (Kubernetes' and ECS's 30, Fly's `kill_timeout`). A call still
  running at the bound is cut off, the line says how many, an MCP call's own
  line says the stop cut it, and the exit is 1; a second signal cuts the wait
  short. The bounds count from the handler, so the stop inside Docker's 10 s
  grace period is measured (8.4–8.5 s for a cut at the bound; about 9.0 s
  where a telemetry collector that hangs or refuses takes the flush's last
  second, SMD-2902), not guaranteed. A second signal cuts the telemetry's
  flush short too.
  Before, the image ignored SIGTERM — the server is the container's PID 1,
  which has no default action for it — so every stop waited out the grace
  period and was killed (exit 137), cutting off any call in flight. Run with
  an init as PID 1 (`docker run --init`, compose's `init: true`, Fly), under
  systemd or in a terminal, Bun died at the signal at once; it now drains the
  same way, and Ctrl-C exits 0. Only when `api.ts` is Bun's entry: a suite
  that imports the module keeps its own. What the
  container's exit code says:

  | Exit | Meaning |
  | --- | --- |
  | 0 | Stopped once everything in flight had ended (or nothing was) |
  | 1 | The stop cut calls off at the bound or on a second signal — or preflight refused the configuration, or the server failed; the last `SIGTERM: stopped` line tells which |
  | 143 / 130 | Stopped by SIGTERM / SIGINT during preflight, before it served (the Dockerfile's traps) |
  | 137 | Killed: the stop outlasted the grace period, or the signal landed while the entry was still loading |

  Under podman, `podman restart` and `docker compose restart` without `-t`
  kill the server at once (exit 137, measured on podman 6.0.2) rather than
  signal it; `compose stop api` then `compose start api`, or
  `podman restart -t 10`, drains.

## Related

- `../deploy/` — the compose stack this server is the published port of
- `../MAINTAINING.md` — the version scheme, cutting a release, CI and its checks
- `../FORK.md` — the fork era: where Daemonic Brain came from
