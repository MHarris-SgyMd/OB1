# dashboard — the operator GUI, a client of the REST core

SMD-2282's decision 2 (`docs/operator-surface-tiers.md`) gives the brain one operator
GUI: a SvelteKit server of its own that reads and writes the brain only through the
REST core (`server-portable/api.ts`), the brain's contract. This directory is that GUI
(SMD-2280). Every page is a call on the REST core through
[`../rest-client`](../rest-client/README.md), the client the MCP server uses, under the
signed-in visitor's own key, or the authorization server's token for them (SMD-3307). It
holds no store, no key list and no brain key of its own; its one secret is the AS's `gui`
client's.

It is the brain's one dashboard. It replaced the three under the retired
`dashboards/` category (SMD-2280's plan: read views first, then plugin pages,
then sign-in through the authorization server, then the old dashboards'
retirement). The two Next.js ones retired with SMD-3309, whose record says what
this GUI took from them and what it dropped; the SvelteKit one and the category
retired with SMD-3310.

| File | What it is |
|---|---|
| `serve.ts` | The entry, `bun serve.ts`: the SvelteKit server `bun run build` writes to `build/`, on PORT (8000), with the origin set (below) |
| `src/hooks.server.ts` | Every request: its origin, the session, the sign-in wall, and the headers that keep a page out of caches and frames |
| `src/lib/server/session.ts` | The sessions, held in the server's memory (a key or the authorization server's tokens), and the sign-in answers already taken |
| `src/lib/server/oauth.ts` | Sign-in through the authorization server as its `gui` client: the authorization request, the code's exchange, a refresh, a revocation, a session's renewal |
| `src/lib/server/rest.ts` | The REST core's client: a read or a write under the visitor's credential (a core operation's or a plugin's), and `may`, whether the session's whoami named an operation |
| `src/lib/server/writes.ts` | What the write pages share (SMD-3322): the edit and capture pages' size limit, the capture's source, the flash cookies (the delete's, the capture's, the workers', the proposals', the settled parts' and the approvals'), a refused session's words |
| `src/lib/server/plugins.ts` | The plugin registry (`GET /v1/plugins`), read once a request: the nav's plugin pages, and a plugin page's 404 |
| `src/lib/server/signin.ts` | Whether key sign-in is offered, whoami's answer, and a refused sign-in's words |
| `src/lib/server/listener.ts` | Which listener a request came in by (the origin, or the break-glass port), and the origin an unsafe request may come from |
| `src/lib/server/grants.ts` | The page of grants' calls to the authorization server's admin listener: the live grants, and a revoke |
| `src/routes/` | The pages: the overview, browse, search, the change feed, the proposals, the settled parts, the approvals, the workers, the query log, the status, a thought and its edit and delete pages, capture, the grants, sign-in and sign-out, `/health`, and the plugins' pages under `plugins/` |
| `src/lib/browse.ts`, `src/lib/search.ts`, `src/lib/change-feed.ts`, `src/lib/query-log.ts`, `src/lib/params.ts`, `src/lib/restart.ts` | The views' addresses: what a page's query means, as the core takes it, the links between pages, and (`restart.ts`) the way back the error page offers from a place the core refused: for which views, for which refusals (a 400 alone) and at which address (the view's own first page, its filters kept, read by the view's own reader) |
| `src/lib/tidy.ts` | A GET form's address holding what is set alone |
| `src/lib/parts.ts`, `src/lib/part-decision.ts` | The settled parts page, pure: its address, what it asks of the core and everything it is given (`parts.ts`); and a part's decision (`part-decision.ts`, SMD-4446 PR 3d-2): what a row offers by its status, what a form posts, what a decision that landed says, and each refusal in the page's words |
| `src/lib/approvals.ts` | The approvals page, pure (SMD-5658 PR 2b): its address, what it asks of the core, the ticket's text with each character a reader cannot see marked, everything it renders, what an approve or a withdraw form posts, and what each outcome and refusal says |
| `smoke.ts` | The smoke: drives the GUI as a browser would, through the stack's proxy |
| `smoke-oauth.ts` | The sign-in through the authorization server, driven the same way on a configured stack, and the page of grants |
| `smoke-breakglass.ts` | The break-glass key sign-in on a configured stack with the authorization server down, and the origin refusing it |
| `test-oauth.ts` | `oauth.ts`, the revoker, the session store's revocations, the break-glass listener's rules and the page of grants' calls offline |
| `test-parts-page.ts` | The settled parts page's markup, rendered on the server for each state a part can be in, offline: the page compiled by the GUI's own Svelte, its server load called with the core's reader stood in for, and its two actions run on posted forms with the core's writer stood in for, no stack and no generated file |
| `test-approvals-page.ts` | The approvals page offline (SMD-5658 PR 2b): its address, its marking of hidden characters, the listing and one ticket's page rendered by the GUI's own Svelte, its load, and its approve and withdraw actions on posted forms with the core stood in for; and beside its flash, the four older write pages' flashes (SMD-5420): the delete's, the capture's, the workers' and the proposals', each action and page run to show a flash said to the session that made the write alone, one of another session or with no tag cleared and not said; and the proposals page's pages (SMD-3303): its Next links walked over a stand-in listing of 60, each proposal once in order, a cursor the core refuses said with the first page's link, and a decision's redirect keeping the page's place; and the filter menus of the proposals, search, browse and settled parts pages (SMD-4612): each menu's value on its select and no option `selected`, so the page compiled for the browser sets it by Svelte's `select_option` from the page's data at each navigation, Back included, where an option's attribute was outweighed by the visitor's earlier pick; and on each of the three older pages a filter picked, applied and gone back from, each address read by the page's own load and rendered, each menu choosing what the address holds |
| `test-window-marks.ts` | The marks of a thought's valid window and of the thought that supersedes it, on the overview, browse, search by meaning and by exact text, and a thought's page, offline (SMD-5728): each page's own load over the core stood in for, its data rendered by the GUI's own Svelte |
| `page-harness.ts` | What `test-approvals-page.ts` and `test-window-marks.ts` import a page through: the GUI's own Svelte compile and the stand-ins for the core's readers (`read`, and `readOrRefused`, which a row can answer by what was asked) and writer. Its `compileAsBuilt` compiles a component with the build's options, for the server as a page is loaded or for the browser as `test-approvals-page.ts` reads the filter menus (SMD-4612) |

## In the stack

Compose's `app` service runs it in the server image, `bun ../dashboard/serve.ts`, on
the mesh as `app.ob1.internal`. The proxy routes `/dashboard` and everything under it
there with the path kept, so the GUI serves under that base (`paths.base`), and its
cookie is scoped to it. The image builds it (`server-portable/Dockerfile`'s
`dashboard-build` stage); the build bundles every package, so the image installs
nothing for it. A release's compose overlay runs the release's server image here too.

Open `http://127.0.0.1:8000/dashboard` (the stack's published port), or
`https://<host>/dashboard` through the TLS proxy or tunnel in front of it once
`OB1_PUBLIC_ORIGIN` names that origin, and sign in with an access key — or, on a stack
configured with the authorization server, through it ("Signing in", below). One or the
other: with `OB1_PUBLIC_ORIGIN` set, a sign-in at the loopback address is refused, the
page naming the address that takes it ("The origin", below).

## Signing in

- **A key.** The visitor pastes an access key. The REST core's `GET /v1/whoami` says
  whose it is and which operations it may call. A read or write key opens a session.
  A capture-only key is refused (403): it may add a thought and read nothing, so no
  page could load. A key the core refuses is refused (401), with nothing held.
- **The session is the server's.** The cookie (`ob1_dashboard_session`, `Path=/dashboard`,
  httpOnly, SameSite=Lax, a day, Secure on https) carries a random id and nothing
  else. Where the origin names a port its name carries it (`ob1_dashboard_session_8010`
  at `http://127.0.0.1:8010`): a browser keeps one cookie per host and name whatever
  the port, so two brains reached on one machine would otherwise share it, and signing
  in to one would sign the browser out of the other (SMD-3352). The key and its scope stay in the server's memory, so neither the key nor
  anything sealed from it reaches the browser, and sign-out ends the session on the
  server. A restart signs everyone out.
- **A revoked key** ends its sessions at their next page: the REST core answers 401,
  and the GUI drops the session and sends the visitor to sign in.
- **While the stack is configured with the authorization server** (`COMPOSE_PROFILES`
  names `auth`, ADR decision 16), key sign-in is off on the public origin, whether or
  not the authorization server answers: knocking it over must not open a weaker door.
  The GUI signs the operator in through it instead (SMD-3307), as its confidential
  `gui` client, with `OB1_AUTH_SECRET_GUI` from `deploy/.env` (recreate `app` after
  turning the profile on, as `deploy/README.md`'s "Authorization server" does): the
  sign-in page's button starts a code-and-PKCE request for the REST core
  (`resource=<origin>/api`, `offline_access` with `prompt=login consent`, so the AS
  asks for the password every time and a sign-out of the GUI is one); the AS sends the
  browser back to `/dashboard/auth/callback`, where the code is traded on the mesh for
  an access token (600 s) and a refresh token, held in the session like a key and never
  sent to the browser. A URL can drop `prompt=login`, and the AS's own session (a day,
  which the GUI's sign-out leaves) would then skip the password, so the AS asks the
  `gui` client the password on every authorization whatever its request says, and the
  callback takes the tokens only if the ID token's `auth_time` is no earlier than the
  sign-in's start. Each sign-in is a grant of its own at the AS, so revoking one
  session's refresh token, which ends its grant, ends no other. A
  sign-in in flight holds nothing on the server: its state and PKCE verifier are
  derived from a binding in its cookie that no URL carries, so a callback URL seen
  elsewhere completes no sign-in this browser started (one the operator completed for
  a sign-in someone else started is that person's, OAuth's own residual). Start and
  sign-out refuse a post from another origin. Every page calls the REST core with the access
  token, renewed with the refresh token a minute before it lapses, from the session as
  it is now (one renewal per session at a time); a renewal the AS refuses ends the
  session, and one it does not answer, or an AS its probe finds down, is the page's 503
  — for up to 30 s after the AS is back, while the probe's answer is kept — (should the
  AS have spent the token before its answer was lost, the next try is a reuse it
  refuses, which ends the session). Sign-out revokes the refresh token at the AS, and a
  session that ends any other way while the GUI runs — evicted, replaced, found
  expired, refused by the REST core, a sign-in that failed after its exchange, a
  renewal that landed after its session ended — has its revoked too; one the AS does
  not answer is tried again every 30 s until it does (for the token's 14 days, a
  thousand at most). A restart forgets its sessions, and what is still due, before it
  could. The access token itself stays good at the REST core until it lapses (600 s at
  most), as the core checks it without asking the AS; it never left the GUI. With the
  AS not answering, the page says sign-in is unavailable and names the break-glass
  port; with no secret or no sound origin, it says so too. Either way it signs no one
  in on the origin.
- **Break-glass** (SMD-3307; ADR decision 15). While the stack is configured, the
  `breakglass` service publishes a second port on `127.0.0.1` alone
  (`BREAKGLASS_PORT`, 8001 unless set; no `_BIND` knob, and no tunnel points at it):
  the forwarder's script on the proxy's `breakglass` entrypoint, which routes
  `/dashboard` alone and marks each request `X-OB1-Listener: breakglass`. The `web`
  entrypoint deletes that header from every request on the origin, so only the proxy
  sets it. On that port the page offers key sign-in whatever the AS's state — the
  operator's way in on the brain's machine when the AS is down, misconfigured or
  locked out — and starts no sign-in through the AS. A session made there opens pages
  there alone, and one made on the origin opens none there; each rides a cookie of its
  own name (`ob1_dashboard_breakglass_<port>` there), so where the two share a host
  (an origin of `http://127.0.0.1:…`), or two brains' break-glass ports share
  127.0.0.1, neither overwrites the other; it is never Secure, the port being plain
  HTTP. What reaches the port is this machine: its browsers, and its containers too,
  through the engine's name for the host (`host.docker.internal`,
  `host.containers.internal`), as they reach any loopback port; the stack's own
  servers reach the GUI on the mesh besides.
- **One key holds at most 20 sessions**, and a sign-in past that ends that key's oldest;
  the server holds 1,000 in all. A sign-in over a live session ends the old one.
- **The origin is shared.** The cookie rides `/dashboard` alone, but any page served
  elsewhere on the same origin (Grafana at `/grafana/` with
  `compose.grafana-public.yaml`, say) can send requests to `/dashboard` that carry it,
  and the GUI's origin check passes them. A script running in such a page reaches
  what the signed-in visitor's key reaches (ADR, "Path-based public routes carry
  obligations").

## The origin

The GUI refuses any request that changes something (POST, PUT, PATCH, DELETE, with a
body or without) posted from another origin — its own check, `hooks.server.ts`, in
place of SvelteKit's, which would refuse the break-glass port's forms — and the cookie
is Secure only on https. So the server must know the origin a browser sees:

- **`OB1_PUBLIC_ORIGIN`**, when it is a sound public origin (the authorization
  server's rules: https, or http on a loopback host, and an origin alone). Set it when
  a TLS proxy or tunnel serves the stack: the stack's own proxy sees plain HTTP. It is
  then the only origin the GUI takes a form from, as it is the one the authorization
  server and every redirect name: sign in there, not at `127.0.0.1`. The break-glass
  port takes its own origin alone, `http://127.0.0.1:${BREAKGLASS_PORT}` — not
  `localhost`, which another process may answer on `::1` (the port is published on
  127.0.0.1 alone), nor the configured origin, from whose pages a key could otherwise
  be posted there. An unsound one is warned of and passed over.
- Otherwise each request's `Host`, with the scheme the stack's proxy saw (its
  `X-Forwarded-Proto`, which Traefik sets itself): plain HTTP on the loopback or a
  LAN address signs in as it is reached through the stack's port. Reached without
  the proxy (a `bun serve.ts` of your own), no such header arrives and the scheme
  is taken as https, so set `OB1_PUBLIC_ORIGIN` there (Develop, below).

## Settings

| Variable | What it does |
|---|---|
| `OB1_REST_URL` | The REST core; `http://api.ob1.internal.:8000` on the mesh unless set |
| `OB1_PUBLIC_ORIGIN` | The origin behind TLS (above) |
| `COMPOSE_PROFILES` | Key sign-in is off on the origin while it names `auth` |
| `BREAKGLASS_PORT` | The break-glass port on the host, 8001 unless set: `http://127.0.0.1:<it>` is the one origin the GUI takes a form from on that listener, and its session cookie's name carries it. Changed, it needs `app` recreated as well as `breakglass` (a plain `compose up -d` does both) |
| `GRAFANA_LINK` | The nav's link to Grafana: `deploy/compose.grafana-port.yaml` sets it to `/grafana/` on its loopback origin, Grafana's root URL whenever that file is named |
| `GRAFANA_ROUTE` | The link when `GRAFANA_LINK` is unset: `deploy/compose.grafana-public.yaml` sets it to `/grafana/` on this origin, so not on the break-glass port, which routes the GUI alone. With neither, no link |
| `PORT` | 8000 unless set |
| `OB1_STOP_GRACE` | The stop's grace, as the servers read it: the GUI drains within it, less 2 s |

## The pages

A text a key or a model wrote is printed cleaned as the listing's reply cleans it, by `server-portable/one-line.ts`. Most pages print it through `src/lib/format.ts`: a thought's first line, a reason, a note, a logged query, a change's text, and the Settled parts page's one-line texts. The approvals page (`src/lib/approvals.ts`) and the Settled parts page's first words and quote contexts (`src/lib/parts.ts`) call the cleaner directly. The cleaner drops the C0 and C1 controls and the bidirectional controls, and reads NEL and the line and paragraph separators as line breaks, as it does LF. Each break is a space in a one-line text and the end of a first line. So a text that holds U+202E or an escape sequence shows left to right on one line (SMD-4614). `server-portable/test-server.ts` [40b] holds `format.ts` to the cleaner.

| Path | What it reads and writes |
|---|---|
| `/dashboard/` | `thought_stats` (the counts, the date range, the largest types, topics and people) and `list_thoughts` (the ten newest, each saying where a newer thought supersedes it and what its valid window says: expired, valid until or valid from, and when, SMD-5728; their links are not preloaded on hover, since each open is a click-through) |
| `/dashboard/thoughts` | `list_thoughts` a page at a time (SMD-2995's keyset): newest or oldest first, 1–100 a page (the menu offers 10, 25, 50 and 100), filtered by type, topic, person, the writing key's name or kind, a trust floor, the last N days and a key the metadata holds at its top level, whatever its value (`has_metadata`, SMD-5527: `?has_metadata=gmail`). A metadata key is sent as typed, trimmed, so one outside the core's rule (1–64 printable ASCII characters, no space) is a 400 saying so, its way back the same list without the key. A typed filter applies on Enter or Apply, a menu's choice when it is made; focus stays where it was, and (with script on) the address holds what is set alone. The address holds the page's place: Next carries the core's cursor; Previous and First page go back by the cursors of the pages before (the last 20 kept in the address; past them Previous gives way to First page); the browser's Back works too. Clear filters keeps the order and size. A cursor the core refuses is a 400 saying so, with the same list's first page a link away, its filters, order and size kept (SMD-4650). Each thought says superseded and what its valid window says, as the overview's do |
| `/dashboard/search` | By meaning (`search_thoughts`, a fixed top 1–100, identifiers and quoted spans matched exactly; each hit's similarity and, beside it, "exact match" where it holds one, and the tickets it names that moved since it was written, in the tool's words) or by exact text (`search_thoughts_keyword`, the query sent as typed, spaces kept, a page at a time by offset, with how many thoughts hold it). In either mode a hit says superseded and what its valid window says, as the overview's do. With the embedding provider refusing, a search by meaning says its hits are exact matches alone (or that nothing held the query exactly); with it silent, the core waits out its own 120 s, so the page answers 504 at its 30 s, naming the provider, with the same query by exact text a link away (the core's short-circuit is SMD-3205). With no query it reads nothing; a search, as through any client, is the visitor's own, logged where `OB1_QUERY_LOG` is on, its query sent in a POST body |
| `/dashboard/changes` | `thought_changes`: every capture, edit and deletion with who made it, the most recent by default, or forward from a time or a date, Next carrying the page's cursor as `after` (so a new filter starts again), each change once; by the writing key, by kind, leaving out this key's own. The core's fields as they are (an edit's fields moved, its supersession, its sources); the tool's words for an edit's kind (marked, re-captured, reset) are render.ts's. A start the core cannot read is a 400 in words, with the newest changes under the same filters and size a link away (SMD-4650) |
| `/dashboard/proposals` | `list_supersession_proposals`: the pairs the consolidation pass judged, most confident first, by status and lineage — the verdict, confidence and reason (one line), each side's first line, writer (with the ingested notice before an ingested side's text) and what supersedes it, and the review. Where a side is ingested the reason's label says so before the reason, naming that side, or either, in the settled parts page's words: the reason stands above both sides and may repeat that side's text (SMD-4849). For a session that may call `review_supersession_proposal` (SMD-3338), each proposal's own form decides it (SMD-3322 PR 4): Accept — one per side on an undirected verdict — and Reject, or Reject alone on an accepted row as the accept's undo, with an optional note; then the page again under its filters, by a redirect, saying from a flash cookie what the decision wrote or cleared. A refusal the core's `force` waives (a text edited since judged, a lineage pair, a WRITER flag) is said beside the proposal with "Accept anyway", a button of the row's own form (SMD-5414): it posts the note as the row's field holds it when clicked, with `force`, so a reason typed after the refusal is the one recorded; on an undirected verdict its `force` value is the side the refused accept chose, which its words name. A refusal beside a row is also pointed to from the top of the page, with a link to the row: the answer to a refused post opens at its top, and a row far down a list is out of view. That line says the post changed nothing, or, where the brain did not answer in time, lost the connection after the decision was sent, or faulted, that the decision may have been made. A refusal with no row to stand beside is said above the filters, there with a form of its own for "Accept anyway". The flash cookie is cleared once the list has answered, so a page the core did not answer leaves it for the next one, within its minute. A decided row shows who decided it, from the listing's `reviewer` (SMD-3338). The writer flags and the pointers an accept would clear are `--list`'s and the list tool's, which this page does not show. The page reads "How many" rows at a time (SMD-3303): Next carries the core's cursor as `after` with the same status and lineage (so a new filter, which the form sends without it, starts again), saying how many follow; First page goes back; a decision's form and its redirect keep the page's place. A cursor the core refuses (`REFUSED_CURSOR`: one made under another status or lineage, kept while the address's filters were edited, or one it does not read) is said above the list, naming the filters it was made under, with the first page of the address's own filters a link away, not as the error page (`readOrRefused` in `src/lib/server/rest.ts`); `test-approvals-page.ts` walks the pages of a stand-in listing and renders the refusal, and renders a refused decision's line at the top and "Accept anyway" in the row's form, runs the forced accept under a changed note and an undirected verdict's by its side, and keeps the flash past a load whose read failed (SMD-5414) |
| `/dashboard/parts` | `list_settled_parts` (SMD-4446 PR 3d-1): the statements the consolidation pass found settled, oldest judged first, by status. Each part shows its group, the writer's word and the reason (one line), and each thought of its pair with the quote the part takes from it, whole, in that thought's text as the text stands, the quote marked and the thought linked by its first words. A context the listing says was cut from a longer text carries an ellipsis. A quote the text holds only in other capitals or spacing, or no longer holds, is said so, with the part's own words. Every quote's line opens with the page's words for where the listing found it, "In its text:" for one in place, so a thought's text cannot pass for the line of a quote that is gone. Every line that prints a text another wrote (the writer's word, the reason, a quote, a thought's first words, the judge's key and a reviewer's note on the part's line, who decided, the pass's note) is set with a hanging indent: its lines after the first stand a step in from the page's own lines, so a text that puts words on a line of their own starts no line where a page line starts. A thought of outside text carries the ingested notice before its quote, and a side another thought supersedes names it. Where a thought of the pair is outside text the reason's line says so before the reason, naming that side, in the listing's words: the reason stands above both sides and may repeat that thought's text. A text's own guillemets are shown as single ones wherever the page prints a thought's, a judge's or a reviewer's words, but for the writer's word, which is printed as it came (the store keeps it to migration 151's eight labels), and the judge's key, which is printed escaped; so only the part's quote stands between the marks for a row a store of this version holds. Every text is cleaned by the listing's own cleaner (`server-portable/one-line.ts`): one line, with no control and no bidirectional control. A quote's three pieces are one run for the text's direction, so a text all in one direction reads in its own order; the run takes its direction from the first strong letter of the context the listing gives, so a text of two scripts can be drawn in the other direction, its words out of their order (SMD-4835). The judge's key is printed as the listing prints it, a pass key whole. An undecided part that waits for the pass says why, and the page says once, above its list, what the pass does with such a part, as the listing says it once a reply. An accepted part whose text has moved since, who decided a decided one, and a whole-thought proposal on the same pair are each said, one the pass itself settled as the pass's rejection, with that settle's own note, which says why; that proposal is named by its id and linked at its own status, since the proposals page lists a status's 200 most confident and may not have its row. Next carries the core's cursor as `after` (so a new filter starts again), saying how many follow; First page goes back; a cursor the core refuses is a 400 in words, with the same list's first page a link away. **A session whose whoami names `review_settled_part` decides a part here** (SMD-4446 PR 3d-2), by the row's own form: Accept or Reject for a pending or a stale part, the reject alone for an accepted one and the accept alone for a rejected one (the core refuses a decision that repeats the status), with an optional note. The form carries what the page showed of the part, its status and, for a decided part, the time of that decision; the core compares that read with the part as it is, so a decision made from a page left open, or a second tab, after another decision is refused, and the page says so beside the row as it is now, whose form then carries the new read. An accept the core refuses for a text edited since the part was judged, or for who wrote the thought that shows it (a capture-only key's text, or one of lower trust), is said beside the row with "Accept anyway", a button of the row's own form: it posts the read the row shows and the note as the row's field holds it when clicked, with `force`, so a reason typed after the refusal is the one recorded. A refusal beside a row is also pointed to from the top of the page, with a link to the row: the answer to a refused post opens at its top, and a row far down a list is out of view. That line says the post changed nothing, which also holds for a second click's post after the first made the decision, or, where the brain did not answer in time, lost the connection after the decision was sent, or faulted, that the decision may have been made. A refused decision's note comes back into the row's field only where the row still offers that decision, so a note typed for an accept never stands in the form of a row that now offers the reject alone. A decision that lands answers a redirect to the page's own place, its cursor kept, and the page says once, from a flash cookie, what it did: for an accept, that no thought was written and what force waived. The cookie is cleared once the list has answered, so a page the core did not answer leaves it for the next one, within its minute. It carries a tag of the session that made the decision (`flashAs` and `flashOf` in `src/lib/server/writes.ts`, 16 hex digits of the session id's SHA-256, never the id) and is said to no other session, as every write page's flash is (the delete's, the capture's, the workers' and the proposals' since SMD-5420). A refusal with no row to stand beside (a part on another page, or gone) is said above the filter, there with a form of its own for "Accept anyway". A refusal for a part no longer as the page showed it names the status the part is in now, with that status's list a link away: on the default list a part decided since has left the page, so the words that send a reader to the part's row are said only beside a row. A session that may not decide is offered no form, is told so above the list, and has a posted decision refused (403). The page still reads no part by its id (SMD-5317), and shows nothing of what an accept recorded (SMD-5254). Its address read, what it asks and everything it is given are `src/lib/parts.ts`'s, and what a form posts, what a decision says and each refusal's words are `src/lib/part-decision.ts`'s, pure modules; `parts.ts` makes every text a thought, a judge or a reviewer wrote and each sentence about a part's state that the listing says too; three are the markup's own (a side's first line, the thought that supersedes a side, and the sentence around a whole-thought proposal), and a decision adds two more of the markup's own: where to look for a part a refusal names that the page does not list, and the line at the top that points to a refused row. Of the server's it imports the pass key's rule, the listing's line cleaner and the core's notice for outside text; the first two import nothing, and the third (`core/filter.ts`) imports the record guard, `is-record.ts`, which imports nothing: four modules of the server's in all, none naming a package. `server-portable/test-server.ts` [40] holds both by value, against the listing's own code and the core's own decision, and `test-parts-page.ts` renders the page for each state, runs its actions and holds what the markup prints |
| `/dashboard/approvals` | `ticket_approvals` (SMD-5658 PR 2b): every ticket's open approvals, newest first, a page at a time by the core's cursor (Next carries it as `before`), each with its ticket, who decided and as what, the policy and reasons on one line, and what the brain says of it (live; open and not live, with why; live but of a text the copy no longer holds). A ticket's own page (`?ticket=SMD-…`, the form at the top opens one) reads it with `include_text` (PR 2a, REST alone): the brain's copy of its title and description, printed as text and never as markup, each character the hash covers and a reader cannot see shown where it stands as `<U+XXXX>` and counted above (the agent runner's own set, `select.ts` `HIDDEN_TEXT`: a control, a carriage return, a bidirectional mark, a zero-width, default-ignorable such as a variation selector, private-use or unassigned code point, the braille blank; a joiner or presentation selector inside an emoji is left), with when board-sync copied it and the ticket's time in Linear it holds, and the ticket's history, its open approvals and newest closed ones. **A session whose whoami names `approve_ticket` approves the text shown**: the form carries the sha256 of the title and description as the server received them (174's rule: UTF-8, a null description as the empty string), computed on the server and never from a posted field, so the brain approves exactly that text or refuses it (`APPROVAL_TEXT_DIFFERS`, when board-sync copied another since, and the page shows the new copy). The policy defaults to `maintainer`, and reasons left blank are "Approved in the operator GUI at" the time to the second, as `approve.ts`'s are, so approving again replaces the approval with a new time. One naming `withdraw_ticket_approval` withdraws while an approval is open: an operator key every open one, another key its own. A decision that lands answers a redirect to the ticket's page, which says once, from a flash cookie tagged with the session that made it, what was done; each refusal is said in the page's words, with what was typed kept (a key that is no decider, with its kind; no copy; the agent decider's rule; a write the brain did not answer, which may have been made). A ticket that is no key is said, and nothing asked. The page reads the brain alone: not Linear, whose text the runner hashes at each tick, so it says the copy's Linear time for the operator to compare; and not the runner's run records. So it says what the runner counts, as its rule does: an operator key's approval alone until SMD-5002, never its own key's, none while its run's draft PR on the ticket is open, and one made after its last run on the ticket ended, past a margin for the clocks. Its address, its marking, its view, its forms and its words are `src/lib/approvals.ts`'s; `test-approvals-page.ts` renders it and runs its actions |
| `/dashboard/workers` | `worker_status` (a pool appears once anything is queued for it): each background-work pool's counts — not queued, waiting, in flight, stale, done, failed — whether it is the active pool, and its oldest stale lease. For a session whose whoami named them (SMD-3322 PR 3), a pool with failed rows offers Retry (`retry_failed`: its failed rows back to pending) and one with stale leases Release (`release_stale_leases`, for its stale leases alone: a live lease, a running worker's, is the CLI's `include_live`, which names its worker); then the page again, by a redirect (a reload asks the page, not the action again), saying from a flash cookie how many it moved. Each logs an action row for each thought it touches under the visitor's key |
| `/dashboard/query-log` | `list_logged_searches`: the logged searches, most recent first, from a time — each query (one line), its arm, tier, the count it asked for (034's `match_count`, not how many it found) and arguments. The visitor's key's own searches, or every key's to a key the operator classified `operator`, as the tool lists them (SMD-5056), and a line saying which; empty where `OB1_QUERY_LOG` is off. A start the core cannot read is a 400 in words, with the most recent searches at the same size a link away (SMD-4650) |
| `/dashboard/status` | `brain_info`, laid out as the core's own rows (`brainInfoRows` in `server-portable/brain-info.ts`, the brain_info tool's words): the server's version, commit and migrations, and the database's ledger, sizes, counts, vectors, proposals, settled parts, findings and workers' heartbeats |
| `/dashboard/thoughts/<id>` | `fetch`: a thought's text and metadata, with the ingested notice before an ingested thought's text, and before it a link to the newest thought that supersedes it and what its valid window says, where they apply (SMD-5728), rendered on the server with no script (the core logs the open as a click-through, as it does any `fetch`: SMD-3212). Links to its edit and delete pages where the session's whoami named `update_thought` and `delete_thought` at sign-in, and says what a capture from the capture page just did (SMD-3322) |
| `/dashboard/thoughts/<id>/edit` | `update_thought` (SMD-3322): the thought's text in a field, saved under the visitor's credential with the `updated_at` the page read as `if_unchanged_since`, so a change made since — another tab, a connector, a worker — is refused as stale, in words, and never overwritten; the form keeps the stale time, so saving again is refused again until the thought is opened afresh. The form posts as multipart, so its text goes as it is, not percent-encoded; a text that would post past 1,000,000 bytes (its UTF-8, each line break sent as CRLF) is not offered for editing, the page saying so (the GUI takes 1 MB for an edit's or a capture's post, 64 kB for any other, which must declare its length). An edit typed past 1 MB meets the server's bare 413. An empty text, a NUL and an altered time are refused before any call. Line breaks are saved as typed (a browser's CRLF as one break), a text's leading break included. The core writes the audit row, which keeps the text replaced, and re-embeds the new text. A 403 for a session whose whoami named no `update_thought`. Opening it is a `fetch`, logged as a click-through like the thought's own page (SMD-3212) |
| `/dashboard/thoughts/<id>/delete` | `delete_thought` (SMD-3322): the thought's title and first line, and a Delete to confirm; then the list, which says what was deleted, once, from a flash cookie the delete sets (never from its address, which anyone can link to). A thought that statements in other thoughts cite is refused, the page saying how many, with a second confirm to delete it anyway (`detach_citations`: each statement keeps its text and stance and records the thought as its deleted source). The core writes the audit row, which keeps the thought's text. A 403 for a session whose whoami named no `delete_thought` |
| `/dashboard/capture` | `capture_thought` (SMD-3322 PR 2), in the nav for a session whose whoami named it: a new thought's text, saved under the visitor's credential with the source `dashboard`, so a GUI capture is not labelled `mcp` (SMD-3208); posted as the edit page posts (multipart, at most 1,000,000 bytes as posted; an empty text and a NUL refused before any call). Then the thought's page, which says once, from a flash cookie, whether the capture made a new thought or merged into the one already holding the text (relabelling it `dashboard` and merging in the metadata extracted, as any write key's re-capture does), and whether this capture wrote no embedding. A capture typed past 1 MB meets the server's bare 413. A write the REST core does not answer within 90 seconds, or at all, is said beside the form, which keeps the text; one past the time, or whose connection was lost after it was sent, may still have been made, and only one never sent is said not to have been. The core embeds the text, extracts its metadata and writes the audit row. A 403 for a session whose whoami named no `capture_thought` |
| `/dashboard/grants` | On a stack configured with the authorization server (`COMPOSE_PROFILES` naming `auth`), for a session that may write (the operator's, or a write key's on the break-glass port), and named in the nav for it alone (SMD-3307 PR 3): the clients signed in as the operator, each a grant at the AS — the MCP clients connected, and each sign-in to this GUI (one holding no live refresh token marked so: never finished, or idle past the refresh token's 14 days; recreating `app` forgets its sessions, whose grants stay listed until revoked here or lapsed) — newest first, 500 at most, each with its client (a registered one by its id and the name it gave itself, the characters that hide or reorder text taken out, though a look-alike name still looks alike; a metadata-document one by its host), its scopes and resources, when it was signed in, last renewed (its newest refresh token, when later than the sign-in's own) and lapses; and a revoke for each. Read and written through the AS's admin listener on the mesh (`auth.ob1.internal:3001`, no proxy route to it) under the GUI's own `gui` credentials, never the visitor's; so the visitor's own session is checked at the REST core on every load and revoke (`whoami`, which renews a token due and ends a refused one), and a session whose grant was revoked, or whose key was removed, loses the page with it. A revoke refuses the grant's refresh tokens at once; the access token the client holds is refused by the REST core once it lapses, within ten minutes (the maintainer's choice of 2026-10-26), and revoking one of this GUI's own grants ends that session at its next renewal. The AS down is said from the sign-in page's probe of `/healthz`, whose answer is kept 30 s either way: while it says down, without calling the listener (an AS just started again shows within 30 s); while it says up, the listener is called, and one that hangs costs a call's 10 s; its refusing the GUI's credentials is said too, and so is its turning the GUI's address away after 20 refusals in 15 minutes. Each revoke is logged: the AS's log names the grant and its client, the GUI's the session that revoked it. Without the auth profile the page is a 404; configured but without `OB1_AUTH_SECRET_GUI` or a sound origin, a 503 naming them; for a read session a 403 |
| `/dashboard/signin`, `/dashboard/signout` | Sign-in and sign-out |
| `/dashboard/health` | Liveness: `ok`, asking the REST core nothing |
| `/dashboard/plugins/example/notes` | The example plugin's Notes page, while `OB1_PLUGINS` names it: the newest thoughts (`example_recent`), a thought's notes (`example_list_notes`, each with the key that pinned it), and for a key that may, a form pinning one (`example_add_note`; a refusal said beside the form, the note kept) |

No list's links are preloaded on hover: a thought's page is a logged `fetch`, and a search page a logged search.

The way back from a refused place in browse, the change feed, the query log or the settled parts is that list from its start, its filters kept and the refused part dropped, and the error page offers it on a 400 alone (`src/lib/restart.ts`, SMD-4650). Browse's leaves out a metadata key outside the core's rule, which kept would be refused again (SMD-5527). A 403 is the core's refusal of the key's scope, which the same list from its start answers again, so it offers none.

**Plugin pages** (SMD-2310's GUI half). A plugin's directory holds no Svelte (check 31), so
its pages are routes here, `src/routes/plugins/<name><path>/`: a `+page.svelte` and a
`+page.server.ts`. The nav names a page where `GET /v1/plugins` lists it to that key — an
enabled plugin of which the key may call an operation, so never to a capture-only key — and
this build has its route. The load and any action start with `pluginAccess` (in
`src/lib/server/plugins.ts`): the page's 404 unless the registry lists it to the key, a
disabled plugin's included, and then the plugin's own operations under the visitor's key,
which is the only way the page reaches them. Check 31 holds the routes here to the
manifests and to that rule ([plugins/README.md](../plugins/README.md), "The rules a plugin is
held to"). The nav reads the registry again at every
navigation — one read a page, waiting 2 s at most before it renders without the plugins'
pages — so a plugin turned on or off with the GUI left running shows at the next page;
recreating `app`, as the example's README does, signs everyone out instead.

Every page is rendered on the server: the browser calls no API, so there is no proxy
in the GUI to the REST core, and a page reads only the operations its own load names.
Pages are `no-store`, refuse framing, send `Referrer-Policy: same-origin` (not
`no-referrer`, under which a browser posts a form with `Origin: null` and the GUI's
origin check refuses it), and carry a Content-Security-Policy that admits no script but
SvelteKit's own, by a nonce per response. Times are written in UTC.

## Develop

```bash
(cd rest-client && bun install) && (cd server-portable && bun install)   # what the GUI imports and its types read
cd dashboard && bun install
bun run check                        # svelte-check: src/, and the scripts beside it (serve.ts, the smokes, the suites)
bun run build && PORT=5174 OB1_REST_URL=http://127.0.0.1:8000/api OB1_PUBLIC_ORIGIN=http://127.0.0.1:5174 bun serve.ts
```

Then open `http://127.0.0.1:5174/dashboard`. `OB1_REST_URL` there is a REST core you
can reach: the stack's `/api` with `deploy/compose.api-public.yaml`, as above, or one
run from a checkout. Not port 8000, the stack's own: on macOS a listener on every
address beside the stack's loopback one starts without an error, and the browser keeps
reaching the stack. A plugin page reads the registry of the REST core it is pointed at, so a
page new in the checkout needs a REST core built from the same tree, with `OB1_PLUGINS`
naming its plugin: the stack's lists only its own build's pages, and the new one is a 404.

## Smoke

```bash
bun smoke.ts --url http://127.0.0.1:8000/dashboard --key <write> --read-key <read> --capture-key <capture>
```

It drives the GUI through the stack's proxy as a browser would: the sign-in wall, a
wrong and a capture-only key refused, a cookie the server never issued refused, a
sign-in posted from another origin or with `Origin: null` refused, a wrong key from a
signed-in tab refused in words, the cookie's and the pages' headers, each page rendered
from the REST core, browse walked a page of one at a time in each order (each thought
once, Previous and First page going back, a trust filter, a metadata key walked by Next with
each page keeping it, a key no thought holds listing none and a refused key in words, a refused cursor in words, and
a refused cursor on a filtered list whose way back is the same filters and size, read whole),
search finding the driven thought by meaning and by exact text and paging the latter,
the change feed walked a change at a time from a start, a bad start refused in words, and
a bad start on a filtered feed whose way back is the newest changes under the same filters and size,
the proposals and workers rendering, the proposals walked a page of one by Next to the end (each
once, in the order of the list read whole, how many follow, First page, no Next past the last; SMD-3303)
with a cursor kept past a changed status, and a made-up one, each refused in words on the page with
the first page's link, the settled parts (each part read alone: one thought holding
its statement and one showing it; no form on the page but its filter and each part's own decision
form, which names its part and the status its row shows; a page of one walked by Next;
a refused cursor's way back to the same list; and under `--require-rows`, for the two parts CI plants:
each quote in its thought's text, the ingested thought's notice before its quote and the reason's line
saying that thought is outside text, the wait on the part CI set stale and on no other, what the pass
does with one said once, the whole-thought proposal on their pair with its link followed at its own
status, and an empty status), the query
log holding the smoke's own search, a bad start refused in words, and a bad start's way back
at the size asked for,
each list's data holding only the fields it shows, no page, header, script or cookie
holding the key, sign-out and a
second sign-in each ending a session on the server, and one key's 21st sign-in ending
its own oldest session. `--require-thought` fails rather than skips the thought page
when the overview lists none, and `--require-ingested` unless the overview's newest
thought — the one it drives — is an ingested one, so its notice is driven, and
`--require-pages` unless the brain holds three thoughts, so browse walks three pages and
search pages, and the trust filter leaves the untrusted ones out; `--require-rows` unless
the proposals, settled parts and workers pages render rows. That flag is CI's: of the settled parts it
holds exactly the two CI plants and no other, so a brain that holds parts of its own fails it
(review pass 3: this said the first half alone). `--notes on` drives the example plugin's Notes page
(in the write and read keys' navs, a note pinned by the write key and refused to the read
key): it writes one 2,000-character note a run, which the plugin has no operation to delete,
so point it at a scratch brain. `--notes off` holds the page absent and its route the GUI's
404 (pinning to a held thought, which the gate refuses); unset, a Notes page the nav names
is read and never written to. `--notes-only` runs that arm alone. `--writes` (SMD-3322)
captures a thought of its own on the capture page (its source `dashboard`, a second capture of
its text leading to it), edits it as the
page's multipart form posts (a 160 kB text saved; an empty text, an altered time and a stale
read refused in words, the stale time kept in the form) and deletes it on its pages, the list
saying so once and never for a link. On the workers page it retries a pool's failed rows and
releases its stale leases by the pool's own forms. On the proposals page it rejects, accepts
through "Accept anyway" and rejects again the proposal CI plants. On the settled parts page
(SMD-4446 PR 3d-2) it decides the two parts CI plants, known by their judge's key, and no part of
a brain's own: it rejects the pending one, has an accept posted from the form the page showed
before that reject refused, edits the older thought of the stale one on that thought's edit page,
has its accept refused for the moved text, accepts it through "Accept anyway" and rejects it
again, each by its row's own form. It checks that a read key sees no links, no
Capture, no worker form and no decision's form, gets 403 from the three pages and has its posts refused, and it prints the thought's
id. On the approvals page (SMD-5658 PR 2b) it reads, under the write key, the list and a ticket the
brain holds no copy of, said in the page's words with nothing to approve; a read key is offered no form there and has its
approve refused, 403; and `--writes` posts an approve on that ticket under the write key, which the brain refuses,
the key no decider or, for an operator key, no copy, so nothing is approved. Leave `--writes` off against a brain you would not write to. Each key may come
from the environment instead of its flag (`OB1_SMOKE_KEY`, `OB1_SMOKE_READ_KEY`,
`OB1_SMOKE_CAPTURE_KEY`), off the process list. CI captures three just before the smoke (two
with no trust, then an ingested one), records a proposal and queues a pool through their
producers, records two settled parts on the second untrusted capture and the ingested one
(`record_settled_part`), sets one of them stale and records a second proposal, on their pair, and
runs it in the full-stack job (the parts and that second proposal are removed again once it has
run),
before that job configures the authorization server, with `--notes off --writes`, then reads
the write arm's thought's audit rows: its capture, then one edit and one delete, each a direct
call to the REST core labelled `dashboard`, under the smoke key's name; and the worker actions'
rows, one retry and one release by the smoke key (CI plants a failed row and a stale lease in
its queued pool, through migration 015's claim functions); and, before the parts are removed, the
two planted parts, each rejected and recording the smoke key as who decided, with the one edit the
arm made to their older thought. The next step turns
the example plugin on and runs `--notes on --notes-only`, then turns it off. After them,
the job holds key sign-in off.
