# mcp-server — the brain's MCP server as a client of its REST core

SMD-2282's decision 3 (`docs/operator-surface-tiers.md`) makes the REST core the
brain's contract (`server-portable/api.ts`, SMD-2284). MCP calls go through a server of
their own, which calls the REST core like any other client. This directory is that
server (SMD-2287): MCP over streamable HTTP on SDK v2. Every tool is a call to the REST
core through [`../rest-client`](../rest-client/README.md), carrying the caller's key
beside this server's forward-scope key. It holds no store, no key list and no model.

It is built to answer as `server-portable/index.ts` did, from the same pieces; server-portable's suites, which drive this server (below), hold it to that. That file, the MCP server this one replaced, retired in SMD-2287 PR 6b; a comparison below with `index.ts` means it, and this server's own entry is `index.ts` in the table:
- **The endpoint's HTTP edge**, `server-portable/mcp-edge.ts`:
  - the methods served and the CORS headers;
  - the JSON-RPC refusal envelopes, and a refused notification's bare 202 or 503;
  - the public origin's challenge;
  - the bounded read of a refused body;
  - the worker mirrors' words.
- **The words**, `server-portable/render.ts`. A refusal arrives whole through the
  forwarder slot, so it is said as the in-process core's would be.
- **The tool schemas**, `server-portable/core/schemas.ts`, which the SDK validates input
  against.
- **The SSE keepalive**, `server-portable/sse.ts`.

| File | What it is |
|---|---|
| `app.ts` | `createMcpApp`: the MCP endpoint, `/health`, the keyed worker mirrors, the job routes, the method guard and discovery |
| `index.ts` | The entry, `bun index.ts`: OB1_REST_URL, OB1_FORWARDER_KEY, OB1_PLUGINS, PORT, OB1_LISTEN_HOST (one IP address to listen on, as the REST core's: unset, every address; never forwarded by compose; a value that is no IP address, a link-local IPv6 one, or one this host does not have, exits 2), OB1_STOP_GRACE, and for OAuth COMPOSE_PROFILES (naming `auth`), OB1_PUBLIC_ORIGIN and OB1_AUTH_SECRET_MCP |
| `exchange.ts` | The token exchange at the hop (SMD-2286): an OAuth token traded for the REST core's, cached by its digest; with a trade, the grant the token names and when the token lapses, and when a token that names a grant was last traded (SMD-4493) |
| `ended-grants.ts` | The pass's second question (SMD-4493): asks the authorization server's admin listener, as the client this server trades tokens as, which of some grants are on its list of ended grants; what counts as an answer, and how no answer is said |
| `listen-streams.ts` | The 2026-07-28 listen streams (SMD-4347): whether this server holds them, one constant, `true` since that ticket's last pull request (PR 2b-2) and `false` until it; the two bounds; what the entry's stop is given to close them; and, since SMD-4493, the callers whose streams are held and what ends one caller's, or one name's under an operator's order; the grants held streams name, what ends one grant's streams, whether a grant is known as ended, and what ends the streams opened under a token that named no grant. Since SMD-4729 it keeps the streams' whole record: their count, each caller's share, the streams held and the ends not yet said. The app's route takes a place there and holds the stream; the app gives it the handler's close, the stop's word and the closing frame; and the pass gives it what keyed `/health` says of the pass and, where the pass asks the authorization server, which grants are listed |
| `listen-pass.ts` | The pass (SMD-4493): once a minute, while a listen stream is held, the REST core is asked whether each caller that holds one still stands, and the streams of those that do not are ended; the same answer gives each name's latest order of an operator's (`end_listen_streams`), and the streams that name opened before it are ended, once for each order; left without an answer, it asks on until it has one, a stream held or not. Where this server trades OAuth tokens it asks a second question beside the first, of the authorization server (`ended-grants.ts`): a grant listed as ended has its streams ended and is remembered eleven minutes, so that a listen under it is refused; and a stream opened under a token that named no grant is ended once that token has lapsed, where a token that names a grant has been traded since. For each grant it is told is listed it writes a line that names the grant by its digest, the one place this server names one. Its lines go to stderr and, where log records are sent, as `ob1.listen_pass` records |
| `stack.ts` | This server with the REST core behind it in one process, for server-portable's suites |
| `test-mcp.ts` | The suite |
| `test-listen-on.ts` | The suite's preload: starts its spawned entry with the suite's times, and, at the suite's word (`OB1_TEST_LISTEN_OFF`), holding no listen stream, by loading `listen-streams.ts` with its one word changed (until SMD-4347's last pull request it turned the streams on, which its name is from), and with one statement added that stops the entry where the module does not say what the preload read of it; and, where the suite names them, `listen-pass.ts` with its minute and its deadline changed, either file with a reading of the suite's in place of its own (the seconds the second question has had no answer, and the count of streams that name a grant; SMD-5037), and `server-portable/otel-setup.ts` with the metric reader's floor of a second lowered (SMD-4715). Kept out of the image by its name |
| `test-listen-close.ts` | A preload of the suite's for the entry as it ships: at the suite's word (`OB1_TEST_LISTEN_CLOSE`, `hangs` or `throws`), `listen-streams.ts` loaded with the one line that closes the streams made to do that, so the stop has a close that does not finish and writes no frame (SMD-4482). Kept out of the image by its name |

## How a request is answered

- **The caller.** Each key the request presents (`x-brain-key`, `x-access-key`,
  `?key=`, `Bearer`, in that order) is asked of the REST core's `GET /v1/whoami`. The
  first it knows decides:
  - known, it gives its name and the operations it may call;
  - revoked, the revocation's envelope;
  - the registry busy, `-32003` with `Retry-After`;
  - no key the core knows, `-32001`, or at the public origin of a stack with the
    `auth` profile, the OAuth challenge.

  A refused notification gets a bare 202, or 503 when busy, as server-portable answers
  (SMD-2106). If the REST core refuses this server's own forwarder key, the server is
  misconfigured: the request is a 500, never the caller's refusal.
- **The revision** (SMD-4345). Once the caller is known, the request is told apart by
  the SDK's own rule (`isLegacyRequest`). One carrying the 2026-07-28 envelope in
  `params._meta` is answered by the SDK's `createMcpHandler`: `server/discover`,
  `tools/list` and `tools/call` with no `initialize` before them. A well-formed
  2025-era request is answered by the 2025-era transport, as every request was. A
  request the rule cannot place (one that mixes the two revisions' header and body, or
  a JSON body that is no JSON-RPC message) goes to the handler too, which refuses it in
  its own words. Both get the caller's own server,
  the same tools and replies, an event stream with this server's keepalive, and one
  line. What differs for a 2026-07-28 client:
  - its server declares `tools.listChanged: true`, and a `subscriptions/listen` is
    acknowledged and its stream held open (SMD-4347, `docs/mcp-listen-streams.md`:
    decided in that ticket's PR 1, built in its PR 2a, and turned on in its last,
    PR 2b-2). No notification is sent on it: a stream's end, when this server is
    stopped or replaced, is what has its client list again. At most 256 streams in all
    and 32 for one caller's name; a listen past either is refused, as is one under a
    grant that has ended;
  - list results carry the revision's cache fields, `ttlMs: 0` and
    `cacheScope: "private"` (SMD-4346 chooses a real `ttlMs`);
  - the SDK's handler refuses in its own words a request whose `Mcp-Method` header
    disagrees with its body (400, `-32020`), a revision it does not serve (400,
    `-32022`) and a body not sent as JSON (415).

  A body past the SDK's 4 MiB bound is refused 413 whichever revision it speaks. The
  key's refusals come before any of this, so they are the same for both.
- **An OAuth client** (SMD-2286): a bearer of a JWT's shape is never sent to the REST
  core as a key, a key form beside it or not (a dotted value in a key form stays a
  key, since a raw `MCP_ACCESS_KEY` may have dots; on a stack with no public origin
  any bearer is a key; on one with an origin, send a dotted key in a key form). With
  no key beside it, at the public
  resource of a stack with the
  `auth` profile, it is traded (RFC 8693) at the authorization server's token endpoint
  on the mesh, as the `mcp` client (`OB1_AUTH_SECRET_MCP`), for a token whose audience
  is the REST core; that token rides `Authorization: Bearer` on every call, and the
  REST core records the operator and the connector it signed in through
  (`oauth:operator+<client>`, SMD-3064) with this server as `act`
  (`oauth:mcp`). The keyed routes at the origin's `Host` (a scan's job links, the
  worker mirrors) trade it too; `/health`'s record stays a key's.
  - The claims are read first, to refuse: another issuer, any audience but
    exactly `<origin>/mcp`, or an expired or exp-less token is refused with no trade.
    One claim is read to be kept, and believed only once the trade has succeeded
    (SMD-4493): `ob1_grant`, a digest that names the grant the token was issued
    under. A listen stream opened under the token keeps it, so that the grant's
    end can end the stream; it decides nothing of a call.
  - A trade is cached by the incoming token's digest, never by its subject, until 5 s
    before the exchanged token expires: one operator's read and write connectors each
    keep their own scope. The authorization server's exchange checks the token, not
    its grant: a grant revoked there is refused once the client's access token
    expires (at most 600 s); a subject revoked in the registry, at the next call.
  - Refused (`invalid_grant`, or the claims), at `/mcp` and the keyed routes alike:
    401 `invalid_token`, so the client refreshes, or 503 while the authorization
    server is away, so a refresh that cannot finish does not become a sign-in. A
    token not checked within a keyed route's 2.5 s deadline: 503. Scopes with no key's meaning: 403 `insufficient_scope`,
    `scope="brain:read"`. The authorization server away, limiting, stalling or cut
    short: 503, `Retry-After: 30`. A subject revoked in the registry: the revoked
    key's refusal, not a sign-in loop. This server's own client refused, or the REST
    core refusing a token traded for it a moment ago (it checks none, or another
    origin's): a 500 and one line in the log, with its fix. A trade the authorization
    server did not answer is said in the log too, at most once a minute.
  - The token endpoint is the mesh name over plain HTTP (`exchange.ts`
    `AUTH_TOKEN_URL`): this server trades inside the stack's network only.
  - On a stack with an origin, anywhere else (another `Host`, no secret), a token is
    no caller and gets the edge's answer as before; the start warns when a configured
    stack has no secret, and when the secret is set but the stack is not configured
    or its origin is unsound. On a stack with no origin there is no OAuth, and a
    bearer of any shape is sent on as a key, as on main.
- **The tools** are the caller's operations, each validated by the SDK against its
  schema. A call goes to the REST core with the caller's key, and its answer is
  rendered by `render.ts`:
  - a success's value;
  - a refusal from the `refusal` the forwarder slot carries;
  - a fault (`FAILED`, or capture's `STORE_UNAVAILABLE`) in the tool's fault words.

  An input the REST client refuses before sending anything (`sent: false`) is an input
  refusal, not a fault (SMD-5316): `.`, `..` or an empty id in a route's path, or a
  value no URL carries. The reply is `REFUSED_INPUT` naming the argument, and the call's
  line is `refused`. `render.ts` says it. A core tool's value passes through `guard` and
  has the shape of the REST core's own `REFUSED_INPUT`; a plugin tool's carries the facts
  whole, as `renderPlugin` does. Both registrations, the core tools' and the plugin
  tools', answer it this way, so every tool with an id in its route's path does.

  An argument a tool's schema does not name is refused, naming it (SMD-5564), as the
  REST core refuses it in a body or a query. Handed a raw shape, the SDK makes a plain
  object of it, which drops such an argument unread, so a misspelt filter or pin, or an
  argument meant for another tool, answered as if it had not been sent. `app.ts` hands
  the SDK `z.object(shape).strict()` instead (`closedInput`), the expression the REST
  core holds its input to. That happens in the one registration every tool goes
  through, a plugin's included. The reply is the SDK's input refusal
  (`Input validation error: … Unrecognized key: "tpye"`), and the REST core's
  `REFUSED_INPUT` has the same words. Nothing is sent. tools/list's schemas say
  `additionalProperties: false`, as the REST core's OpenAPI document does.

  A forwarded capture is answered the whole value, whatever the key's scope, so a
  capture-only key's capture is said as `index.ts` said it. A reply `render.ts` cannot
  say is the tool's fault, coded, never the SDK's uncoded error. tools/list keeps
  `index.ts`'s order.

  The REST core away mid-call is the tool's fault: for capture that is
  `STORE_UNAVAILABLE`, which the session hook keeps and retries. A re-capture of the
  same text upserts the row (migration 073), so a capture that landed before the
  connection dropped is not duplicated. A scan's job links are put under the endpoint
  the call came to, as `atEndpoint` puts server-portable's.
- **Plugin tools** (SMD-2310). The entry reads `OB1_PLUGINS` as the REST core does, for
  each enabled plugin's operations: their names, schemas and routes. An operation is
  a tool, `<plugin>_<operation>`, after the core's, where whoami names it among the
  caller's operations. The SDK holds its input and answer to the manifest's schemas,
  the input strict as the core tools' is;
  the arguments its client sent go to its route through `rest-client`'s `callPath`, for
  the REST core to parse once as `index.ts`'s SDK did (none is `{}`; two calls of a
  batch under one id are refused, their arguments no one's to pick), and its answer is
  said by `render.ts`'s `renderPlugin`: a value, the refusal the forwarder slot
  carries whole, or a fault. Give this server and the REST core the same
  `OB1_PLUGINS` and the same build of each plugin: a plugin the REST core runs and
  this server was not given is no tool here (said once in the log, by operation, as is
  a core tool of a newer REST core), and
  one whose route or schema differs between the two builds answers a fault. A name
  that is no plugin stops the entry, exit 2 in words, as it stops the REST core.
- **`/health`** is plain `ok` without a key. With a key, the first key the REST core
  knows decides, as `index.ts` authenticated the first, and the route shows the REST
  core's keyed `/health`: the brain's record on the health surface, for a key that may
  read it and that the registry clears within the deadline, with this server's view of
  the public origin beside it as `oauth`. Any other key gets `ok`. A server that
  holds listen streams, as the entry does (SMD-4347), adds `listen` too
  (SMD-4458): how many are `open`, the two bounds (`max`, `perCaller`) and
  `callers`, one `{ name, open }` for each caller that holds a stream, the most
  first; and `pass` (SMD-4493), when the REST core last answered the pass that
  asks which callers stand, and since when it has not, with the same of the
  pass's question to the authorization server under `grants`, where this
  server trades OAuth tokens (SMD-5037). Any key that may read
  the record sees every caller's name. The same total is a metric,
  `ob1.mcp.listen_streams`, where the server sends metrics, and so is how long
  the pass has had no answer, `ob1.mcp.listen_pass.unanswered`, and how long
  its question to the authorization server has had none,
  `ob1.mcp.listen_pass.grants_unanswered`, with how many held streams name a
  grant, `ob1.mcp.listen_streams.granted`, those two only where the server
  trades OAuth tokens;
  `deploy/README.md` says what each reads and when. A stream's end writes a
  line of its own, `listen_end` (SMD-4459): whose it was, how it ended
  (`client`, `stop`, `server` or, since SMD-4493, `revoked`, `ordered`,
  `grant_ended` or `ungranted`) and how
  long it was held; with a log record and a point on `ob1.mcp.listen_stream.duration`
  where telemetry is sent.
- **The keyed mirrors.** `/worker-status`, `/worker-retry-failed`,
  `/worker-release-leases`, `/worker-run`, `/jobs/<id>` and `/jobs/<id>/stream` are the
  REST core's operations, with the same gates, inputs and words as server-portable's
  (`mcp-edge.ts`'s `MIRROR_INPUT` and `MIRROR_WORDS`). A POST mirror's body that is
  there and is no JSON object (JSON cut short, an array, a string), or whose read
  failed, is refused 400 `REFUSED_MIRROR_BODY`, its line `refused`, the REST core not
  asked; no body, or white space alone, is none, as it always was, so
  `/worker-release-leases` with none still reaps every pool. One whose client goes, or
  that the stop cuts, while its body is read asks nothing, its line `abandoned` or
  `cut` (SMD-4461). Their key check, like
  `/health`'s, is held to `HEALTH_DEADLINE_MS` (`server-portable/deadlines.ts`): a
  registry that does not answer by then is shown `ok`, the lookup aborted. On
  `/health` one deadline covers the key's standing and the record, asked together, as
  `index.ts` started both — for the first key presented, and the next once one is found
  unknown, so no key that could not decide is read. A job poll or stream whose read
  faults is a 500; a key the registry turns busy or revoked between its check and the
  call is `ok`, its line `refused` BUSY or REVOKED. A fault finding the caller or the
  record (this server's forwarder refused or revoked, the REST core away, a registry
  that throws, a record that is no object) is shown `ok` there, its line `error`
  FAILED, a 500 `error` at the endpoint, and said in the log at most once a minute;
  this server's forwarder refused during a call is the same misconfiguration, said in
  the same words — a mirror's `error` FAILED, a job poll's or stream's 500. A
  keyed HEAD at `/health` and the mirrors is `ok` at once, asking the REST core
  nothing. The
  registry busy on this server's own key is busy, `-32003` with `Retry-After`, not a
  misconfiguration.
- **CORS.** `/mcp` answers every origin, `Access-Control-Allow-Origin: *`
  (`mcp-edge.ts`'s `corsHeaders`), and reads no allowlist, on purpose (SMD-2113). A
  browser-hosted client, claude.ai or the Claude Desktop connector, calls from an origin
  that is its own, not the operator's, so an allowlist could only refuse clients. CORS is
  not what guards the brain: every MCP call still needs a key or a token, as from any
  other client, and this server reads no cookie, so a page has no ambient credential to
  borrow. The REST core sets no CORS at all (`docs/vendored-disposition.md`,
  `OPTIONS *`): a page reaches it same-origin or through a server of its own, as the
  operator GUI does. `server-portable/test-server.ts`'s `corsOk` and `test-mcp.ts`'s
  preflight case hold the answer, so changing it is a decision, not a drift.

**Known differences from `index.ts` (found by the parity runs SMD-2287 PR 6a retired):**
- **Writes** record the REST core's door, `open-brain-api`, with this server named as
  `act` (the forwarder key's name), where server-portable records `open-brain`.
- **The key on a line.** `index.ts` matched a key's hash before it asked the registry;
  this server knows a key only by the REST core's whoami. So these lines name no key: a
  registry that throws (at a keyed route `error` FAILED, shown `ok`; at the endpoint a
  500 `error` with no JSON-RPC method or tool read yet), one silent past
  `HEALTH_DEADLINE_MS` or a REST core that hangs (`refused`), and a keyed HEAD (`ok`,
  any key, a wrong one included, where `index.ts`'s read `refused`). A revoked or busy
  key is named, the REST core naming it to its forwarder — before its scope is weighed,
  where `index.ts` showed a key out of scope nothing first (a capture key presented first
  at `/health` or a mirror is resolved, so registered and stamped, and waits on a busy
  registry, where `index.ts` answered it at once); one the
  registry turns revoked or busy between whoami and `/health`'s record is `refused`
  with no code, the REST core's keyed `/health` answering liveness. With this
  server's forwarder misconfigured, an unknown key reads `refused`, the REST core
  refusing it before the forwarder.
- **The REST core's lines** for a keyed `GET /health` are two for the key that decides
  (its whoami and its `/health`, asked together), and two for each unknown key before
  it, `refused`.
- **A key turned during a tool call** (revoked or busy after this server's whoami) is
  the tool's fault, FAILED, where `index.ts` refused a key turned before the call.
- **The stop** counts this server's tool calls; a scan's job body runs in the REST core,
  whose own stop marks it lost, where `index.ts` counted it among its tool calls.
- **A throw's kind on a span.** What the REST core throws (its registry, its store) is
  on the REST core's span, under this server's; this server's own span has the kind of
  what it met, a 500, since an answer carries no exception.
- **A keyed HEAD's telemetry.** Knowing no key, it sends no span or log record — its
  line and its point on the request-duration histogram kept, where the keyless probe
  has no record at all — so a monitor's probes spend none of the budget for requests
  no key was accepted for (`telemetry.ts`), where `index.ts` named the key and sent
  both. A wrong key's HEAD sends its point alone, its line `ok`, where `index.ts`'s was
  `refused`, its span and record within the budget. A HEAD at `/mcp` itself is a 405, held to the
  budget as `index.ts`'s was: point a monitor at `/health`.

**Every request's line** is this server's own, `door: "mcp"`, as `index.ts` wrote it
(SMD-1849): the route as a template, the JSON-RPC method and tool, the MCP revision
the request named (`rev`, SMD-4363: `2026-07-28`, a 2025-era revision, `unnamed` for
a request that named none, `other` for any other string; `deploy/README.md`'s table
says where it is read and what a count of it means), the key's
name once known, how it ended — a batch its worst call, a call that never ran `unrun`, a client
gone `abandoned`, a stall `stalled` — and the bytes a stream wrote. The REST core's
lines are its own process's.

**Spans, metrics and log records** (SMD-1849) go where `OTEL_EXPORTER_OTLP_ENDPOINT`
says, as `index.ts`'s did, under the service name `open-brain-mcp` (`OTEL_SERVICE_NAME`
says otherwise): each request a span, each tool call an `execute_tool` span beneath it.
Every call on the REST core carries the current span's `traceparent`, which the REST
core continues for a request its forwarder carried — a forward-scope key in
`x-brain-forwarder` — so a tool call and the operation it ran are one trace. Any other
caller's `traceparent` it links, as before. The REST core's sampling follows this
server's sampled flag for such a request (`parentbased_` samplers), and a span this
server held to its budget leaves the REST core's under it without its parent. There is
no CLIENT span between the two, so Tempo's service graph draws no edge from this server
to the REST core (SMD-3031). With no collector set, a trusted incoming `traceparent` names this
server's line but is not sent on, so the REST core's line names a trace of its own. The
stop sends what is batched.

**The entry** serves with Bun's longest idle timeout, 255 s (`IDLE_TIMEOUT_S`): its job
polls and mirrors are GETs that wait on the REST core, and Bun's 10 s default cuts such
a GET (the REST core's own reason, `server-portable/api.ts`). Its stop (SIGTERM) waits
for its requests in flight and for the tool calls running past their client, within
OB1_STOP_GRACE, then cuts what is left, each line `cut`; with no store, it says no pool
was opened. A listen stream it holds is not waited on: the stop closes each itself,
with its closing frame, after its flush where the drain finished and at the bound
where it cut, and its two lines count the streams it found open and say what became
of them (SMD-4347; `server-portable/shutdown.ts` has the stop in its own words, and
`docs/mcp-listen-streams.md`, "As built in PR 2a", what was measured of it). Nothing
that arrives after the drain's end is served. A base it cannot serve exits 2 in words.

## Run

Compose runs it as the `mcp` service on the server's image, behind the proxy's `/mcp`
(`SETUP.md`); the brain has no other deployment (SMD-2288). By hand, as its tests run it:

```bash
(cd server-portable && bun install) && (cd rest-client && bun install)   # it imports both (SMD-2978)
cd mcp-server && bun install
OB1_REST_URL=http://api.ob1.internal.:8000 OB1_FORWARDER_KEY=<a forward-scope key> OB1_PLUGINS=<the REST core's> bun index.ts
```

The forwarder key is minted with `cd server-portable && bun keygen.ts --name <name> --scope
forward`, and its hash goes in the REST core's `MCP_ACCESS_KEYS`. With no
`OB1_FORWARDER_KEY` the entry exits 2. To trade OAuth tokens it reads what the REST
core reads, `COMPOSE_PROFILES` naming `auth` and a sound `OB1_PUBLIC_ORIGIN`, the
same values, and also needs `OB1_AUTH_SECRET_MCP`, the authorization server's `mcp` client secret from
`deploy/.env`.

The server image (`server-portable/Dockerfile`) carries this directory and
`rest-client/`, each with its own lockfile's packages (PR 5a). There `bun` is the
entrypoint and `../mcp-server/index.ts` the file, without the image's preflight, which
needs a database this server never opens. CI's step "The server image runs the MCP server as a REST client"
starts it from the image alone to hold that; the brain runs it only as compose's service.

`deploy/canary.sh` mints a canary's own forwarder key. On the compose stack it is the
`mcp` service (PR 5b): the proxy routes `/mcp`, `/health` and the protected-resource
document to it as `mcp.ob1.internal`, and compose hands it `OB1_FORWARDER_KEY`
(required: compose refuses the stack without it), `OB1_AUTH_SECRET_MCP`, the origin and
profiles and `OB1_PLUGINS` from `deploy/.env`, on the mesh alone, with
`bun --no-install` as its entrypoint.

## Test

The suites import `../server-portable/` and `../rest-client/`, so they need `bun install`
in both of those as well as here. Auto-install is off in each (their `bunfig.toml`), so
a missing install fails the import, naming the package (SMD-2978). Each suite's
assertion total, as main's last run counted it, is on the wiki's
[Test-counts](https://github.com/MHarris-SgyMd/OB1/wiki/Test-counts) page (SMD-3614).

```bash
bun test-mcp.ts                                                  # [9b]: the 2026-07-28 revision beside the 2025-era ones, each answer held to the other's; the tool list from whoami; each reply what render.ts makes of the core's outcome (a success, a refusal carried whole, a fault, capture's STORE_UNAVAILABLE, the REST core away); an id no URL path carries (`""`, `.`, `..`) an input refusal with nothing sent, on every listed tool with one in its route's path, a plugin's too ([4b], [8e]); a scan's links under the endpoint; the key refusals' envelopes and a notification's bare answer; /health; the mirrors and the job routes; a capture key's capture, a reply that cannot be said, the tools' order, /health's first key, the mirrors' deadline, a job poll's fault; /health's one deadline, a job stream's answers, a misconfigured forwarder said once; the forwarder's busy key, the registry busy mid-call, one line for a route's throw, the entry's idle timeout and its refusal of a base; a route's throw named with the REST core's address, a client gone unsaid, a base's credentials unprinted, the entry imported throwing; a plugin's operation a tool where whoami names it, its value, refusal and fault as renderPlugin says them, the entry's OB1_PLUGINS, an input's steps run once, a call with no arguments, a batch's shared id refused, a body behind byte-order marks; the entry's stop, a tool call waited on and cut; the entry's stop with listen streams held, the entry as it ships and under the suite's preload ([8h]: the entry with no preload holding a stream and closing it at its stop, a stream closed with its closing frame, a call waited on and one cut beside it, a collector that never answers, the streams closed at the bound on a cut and after the flush on a finished drain, a close that hangs or throws (under its own preload) said to have dropped its streams, a signal before the first request, a request made whole after the drain not served, the count of open streams in its metrics, 0 at each stop's flush, each stream's end a line, a log record and a point of its own, the stop's sent by its flush, and an entry made to hold none, by the preload's word, as every entry was before, with no such series and no end said of a listen it answers); a fault's line `error` FAILED, the keyed HEADs at once, `/health`'s record beside the key's check, a key turned mid-call; the entry's spans sent at its stop as open-brain-mcp, the REST core's span the child of its tool call's across two processes, a plugin tool named on its line; the method guard; a listen stream held by an app given streams to hold ([9c]: its line at its open, no stall and no abandonment, the two bounds, places given back, keyed /health's count of them in all and by caller, a line at each stream's end by how it ended, the stop's as its drain ends, a tool call's answer after the stop's cut, nothing served after the drain's end, and one caller's streams ended alone, by name and digest, each with a closing frame that is the SDK's own byte for byte, and the pass that asks which callers stand: each kind of caller ended, each case where nothing is, its lines for an outage, its deadline and its timer, and the entry's own pass over real connections); the token exchange: a token traded once and cached by its digest, the REST core sent the exchanged token alone, a read and a write connector of one subject each their own scope, one trade at a time, the cache's margin and bound, refusals on the claims, the authorization server's answers (invalid_grant, invalid_scope, away, busy, 429, a cut-short 200, its client refused) and the REST core's (403, keyless), a revoked subject, job links and mirrors by token, refused ones answered (503 with the authorization server away), /health not, a token beside a key form never sent as one, a dotted raw key in each form and as a bearer with no OAuth, a REST core that checks no token or another origin's, a trade past a job link's deadline, unavailable trades said in the log, a stalled refusal, echoing error codes (a bare 64-hex value too) and a hex key as a bearer, another Host and no secret, a key client with the authorization server away, a token too brief to keep
cd ../server-portable && bun test-auth.ts   # test-auth's assertions, held to this server with the REST core behind it
cd ../server-portable && ../db/with-postgres.sh bun test-e2e-sql.ts   # the whole server over MCP on real Postgres, held to this server the same way
cd ../server-portable && bun test-server.ts   # the real server's suite whole: its request lines, its spans, one trace per tool call, the entry's telemetry, a keyed HEAD outside the budget, and its stop, a tool call past its client waited on
cd ../server-portable && bun test-plugins.ts   # plugins in the contract, an enabled plugin's operation as this server's tool
cd ../server-portable && ../db/with-postgres.sh bun test-plugins-sql.ts   # the example's operations, pinned over REST and read back through this server
```

Every server-portable suite that drives an MCP server drives this one, through `stack.ts`
(`server-portable/test-support.ts`'s `mcpUnderTest`), and first asserts that it got it
(SMD-2287 PR 6a: until then five of them also ran against `index.ts`). A write through
this server records the REST core's door, `open-brain-api`, with this server as its
carrier (`act`). test-e2e-sql's [18] runs server-portable's own entry: this server holds
no job store. `stack.ts` builds its app as the entry does, with listen streams and the
pass over them, so it declares `tools.listChanged` as the entry does and keyed
`/health` shows its streams: test-server's [7a] holds the first and its [11b] the second
(SMD-5491; from SMD-4347's PR 2b-2 until then the suites drove a server that held none).
What of the entry it lacks, and why, its header says: its idle timeout among them, left
at Bun's 10 s default so that [17] measures the keepalive.
