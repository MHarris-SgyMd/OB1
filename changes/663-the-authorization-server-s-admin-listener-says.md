# 663. The authorization server's admin listener says which grants are listed as ended — to each tier's MCP server, and to no one else (SMD-4493)

PR 4b-3 of SMD-4493, the last of three for the authorization server's side of its decision 5. PR 4b-1 gave an `/mcp` access token a claim that names its grant by a digest, and PR 4b-2 kept the list of ended grants under that digest. This piece is the route the MCP server is to ask. PR 4c is the MCP server's side. On 2026-12-07 the maintainer said to start this piece, after PR 4b-2's merge.

**What changed in PR 4b-3.**

- **The route** is `POST /ended-grants` on the admin listener, port 3001 on the mesh (`deploy/auth/admin.ts`, served by `server.ts`). It only reads, by the list's read of PR 4b-2, `listed()`.
- **The question** is a JSON body, `{"digests": [...]}`: at most 256 digests, an MCP server's bound of streams, each of the shape a token's `ob1_grant` has (`GRANT_DIGEST`, new in `layout.ts`), in at most 16 KiB.
- **The answer** is `{"grants": [{"digest": "…", "listed": true}, …]}`: each digest asked, in the order asked, with a yes or a no. Nothing of how a grant ended, when, or whose it was.
- **A question refused** is 400 for a body of another shape, in words that repeat none of it, and 413 past 16 KiB, the connection closed. Neither counts as a failed authentication. A list that cannot be read is 503, with a line in the log: it must not be taken for "not listed".
- **The path says whose credentials are taken.** The listener checked the GUI client's before it read the path. It now reads the path to choose: `/ended-grants` takes an exchange client's, which is a tier's MCP server (`mcp`, `mcp-canary`, `mcp-working`), and every other path, a route or not, the GUI client's. Neither kind's are taken where the other's are. A caller with none the path takes is answered 401 in one sentence, the same on every path.
- **The count of failures** is as it was: 20 refused credentials from one address in 15 minutes, then 429.
- **The listener's handler** is a function of `admin.ts` now, `adminListener`, which `server.ts` serves and the self-check serves too. `readTokenBody`'s loop is `bodyWithin`, in `target.ts`, which the route's read shares. `isGuiClient` is `isClient`, and each kind's clients come from the layout by `admitted`.
- **The pages.** `deploy/README.md` has the route, who may ask it and what counts toward the listener's limit; its sentence that the listener takes the GUI client's credentials alone is put right, there and in `docs/operator-surface-tiers.md`. `docs/mcp-listen-streams.md` has a layer for this piece under decision 5, with what PR 4c is to make of each answer, and that decision's summary has each line that was this piece's to settle as built.
- **The bump is `minor` and the type `added`,** the author's choice, not put to the maintainer before it was built: a route is new, and the authorization server is inside what a version speaks for (`MAINTAINING.md`).

**Why.** Decision 5 ends the listen streams of a grant that has ended. The MCP server is to learn which grants have ended by asking the authorization server, and until this piece nothing there could be asked: the list was read by the checks alone, on the store's file.

**Held.**

- **The listener's self-check,** which CI's `portable-server` job runs: 33 rows more, 47 in all. The route and its method. Which path takes whose credentials, and each kind's clients from the layout, each with its own secret. An answer for each digest asked, in the order asked, a digest asked twice read once. Every refusal of a question, the list unread. 256 digests taken and 257 refused, one digest 257 times among them. A digest's shape, against the server's own making of one, every last character and every place. A refusal that repeats nothing. A list that cannot be read answered 503.
- **Eleven of those rows serve the handler itself,** on loopback, with a store of its own and a layout of two tiers and a service client:
  - a target that is not a path refused and not counted;
  - the 401 in the same words, with the same challenge and no method named, on every path, by GET, POST, DELETE and HEAD, before the route is read;
  - each kind's credentials refused on the other's paths, and a service client's on both;
  - the GUI's credentials listing and revoking, a route by another method 405 only once its path's credentials are given, and none of those refusals a failed authentication;
  - each tier's exchange client answered, from the list's read alone, the route with a query still the route;
  - a list that cannot be read, with its one line;
  - a body past the bound closed and not counted: by its length, with none declared, or with no end, of which little is read;
  - the credential checked before a byte of the body is read;
  - a client gone part way, with no line, what had come of its question not asked of the list;
  - the 20th refused credential turning the address away from every path;
  - on a clock of the row's own, the seconds the 429 gives, and the address answered again when its 15 minutes are over, however often it asked meanwhile.
- **`deploy/auth/restart-check.ts`,** which CI's `deploy-stack-auth` job runs inside the authorization server's container. `--admin`, 17 rules more, 26 in all: at the route, no credential, the GUI's own and a wrong secret are 401, each in the words the page of grants' 401 has; the `mcp` client is answered; each refusal of a question, which says back nothing of a body that had something of its own in it; a body of exactly 16 KiB read and one a byte larger 413; and 21 refused questions, one more than the failure limit, leaving the address answered. `--end-grants` asks the route of its four grants before any is ended, and after all are; `--ended` asks it after the restart. Each asks as the `mcp` client and holds the route's answers to the list's. And `--admin-lockout`: nine of its 20 refused credentials are the `mcp` client's wrong secrets at the route, which answered that client before them and answers it 429 after, and two are each route by another method with no credential, 401 and not 405. Each of the 20 names another address in `X-Forwarded-For`, which the listener does not read, and the 429's `Retry-After` is held to the window's 900 seconds at most.
- **A second tier is not on CI's stack.** `--admin` has a rule for another tier's client, which runs only where the stack has that tier: by hand, on the scratch stack. In CI the self-check holds it, on the handler served.
- **Four lines of CI's step** "The operator GUI signs in through the authorization server": the MCP server's own container is answered at the route on the mesh, with its own secret; the REST core, with none, is answered 401; and the proxy routes nothing to the path. After the lockout the step asks from the MCP server's container once more: another address's 20 failures have not turned it away.
- **`--admin` counts eight failures a run now, where it counted five,** against the listener's 20 for its address: three runs on one server reach the limit, where four did. CI runs it once a server. The restart check's header says so.

**Measured after.** For the build, 2026-12-07, on one Mac, each run on a copy of the working files made before they were committed and summed as it was made.

- **A scratch stack with the authorization server,** with no scratch change to that server (the stack's MCP server ran with the suite's preload that holds listen streams), its store new:
  - the restart check's modes in CI's order, `--admin` holding its 25 rules;
  - the list's two modes with their restart: the route answered as the list did before the four ends, after them and after the restart;
  - CI's step as written but for four lines that are the stack's, in 37 seconds: the MCP server's container was answered `200 {"grants":[]}`, the REST core 401, the proxy 404, and `--admin-lockout` passed.
- **With a second tier** given to that stack's authorization server: `--admin` held 26 rules, and `mcp-canary` was answered at the route with its own secret and refused on the page of grants.
- **The route's edges,** inside that server's container: 50 questions of 256 digests each took 0.5 ms at the median and 6.0 at the slowest; a body of 1 MiB was answered 413 in 1 ms, and a chunked one of 64 KiB 413; after a body past the bound the server closed the connection, and a question sent after it on that connection was not answered; two questions on one connection were each answered; a body stalled at 10 of its 100 bytes was held for the 20 seconds watched.
- **Thirty-two mutants built into that stack's server,** each image seen to build: 28 failed at `--admin`, 2 at `--end-grants` (a route that lists nothing, and one that lists an entry before its time) and 2 at `--admin-lockout` (a refused credential at the route not counted, and the route left open to an address turned away). The copy, restored, passed all three, and its files were as they were summed.
- **Fifty-eight mutants against the listener's self-check,** on a copy: 51 failed a row and 7 ended it by a throw. Two had passed a first run, each moving the 256 by one: the row read the bound from the constant, and now writes the number out.
- **A rehearsal of CI's step that failed,** before the one above: the scratch store then held more clients, registered by earlier runs, than the step's cap of ten, which refused the next. No log counted them. CI's stack is new, and this piece registers none more.
- **The proof of concept's verifier** (`evals/eval-auth.ts`, CI's `auth-poc` job), on the image built from these files: 38 of 38 checks, twice.
- **actionlint 1.7.7** on the workflow, with the image's own shellcheck: clean, and a control with one unquoted expansion in the changed step failed.

**Measured after the first review,** 2026-12-07, each run on a copy of the files as that pass left them, summed as it was made.

- **A new scratch stack:** the restart check's modes in CI's order, the list's two with their restart, `--admin` holding its 26 rules, 27 with a second tier; CI's step as written but for four lines that are the stack's, in 42 seconds.
- **Thirty-six mutants built into that stack's server,** each image seen to build: 31 failed at `--admin`, 2 at `--end-grants` and 3 at `--admin-lockout`, the third a route by another method answered 405 before the credential was checked. Two of them were first written wrong, and passed or failed for a reason not their own: each was written again and run again.
- **113 mutants against the self-check,** on copies: 65 of its rules, 58 failing a row and 7 ending it by a throw, and 48 of the handler served, each failing a row.
- **The verifier:** 38 of 38 checks, twice. **actionlint:** clean, the control failing.

**Measured after the second review,** 2026-12-07, the same way.

- **A new scratch stack:** the same modes and CI's step, with its question from the MCP server's container after the lockout, in 36 seconds.
- **The listener's self-check on Linux,** in that stack's authorization server's container, Bun 1.4.3: 30 runs, each 47 rows holding, in under 2 seconds.
- **38 mutants built into that stack's server,** each image seen to build: 31 failed at `--admin`, 2 at `--end-grants`, 4 at `--admin-lockout`, and 1, one count of failures for every address, at the MCP container's question after it.
- **126 mutants against the self-check,** on copies: 67 of its rules, 60 failing a row and 7 ending it by a throw, and 59 of the handler served, each failing a row. A sixtieth, one count for every address, no row on loopback can see: it is the stack's.
- **The verifier:** 38 of 38 checks, twice. **actionlint:** clean, the control failing.

**Measured after the tidy,** 2026-12-07, the same way, on the files as the commit after it leaves them: the same stack runs, CI's step in 37 seconds, the self-check 30 times on Linux; the 38 stack mutants and the 126 against the self-check each with the verdict it had after the second review, compared by name, and one more against the self-check, for the row the tidy read sharpened, which fails it; the verifier, 38 of 38, twice.

**Tidied while the files were open.** After the second pass, by two readers, one for the sources and the checks and one for the pages: twenty items, none changing what the server does or what a check holds. Nine in `admin.ts` and `restart-check.ts`: a docblock that said twice who serves the handler, the self-check's one type of 560 characters given a name, three of the restart check's header lines brought back inside its wrap, and two of `--admin`'s rule names put right, which printed "a question that is no body". Eleven in the pages: pronouns given their owners, two bullets of this record's Held joined, a paragraph of `deploy/README.md` wrapped again. `admin.ts` transpiles to the same program and its self-check prints the same 47 rows; `restart-check.ts` differs by those two names alone; the pages keep every number, code span, quoted span and table row.

**Review passes.** Two, each of two independent readers with a copy of the commits and their evidence, none shown another's report or an earlier pass's. None found a fault in what the route does. Each pass's commit has every finding, and these changed the mechanism, its checks or what PR 4c is told:

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | No check held `server.ts`'s half of the route: eight wrong builds passed everything, a list that cannot be read answered as "not listed" and a body read before the credential among them | mutant | The handler is `adminListener`, in `admin.ts`; the self-check serves it, ten rows |
| 1 | A route by another method answered 405 before the credential is checked passed every check: a caller with nothing would learn the routes | mutant | The served rows; two of `--admin-lockout`'s 20 |
| 1 | That every tier's exchange client is admitted ran on no stack of CI's, which has one tier, and no mutant narrowed it | cold-read | `admitted`, in `admin.ts`, with a row; the served rows ask as `mcp-canary` |
| 1 | A digest's shape and the 256 were held at fewer places than their rows said: five mutants passed | mutant | Every last character, every place, one digest 257 times |
| 1 | Four of `--admin`'s seven refusals could show no echo, and two of the route's three 401s were held by status alone | cold-read | Each body has something of its own; each 401's words compared |
| 1 | The summary still left open for PR 4c what the route's layer settles | walkthrough | The open line narrowed |
| 1 | The self-check hung, where it should fail, on a handler that threw; a 401 that named a route's method passed | mutant | The harness answers a failure; the 401 held to naming none |
| 2 | Nothing held that a body past the bound stops being read: a build that read one to its end passed everything, and the token endpoint reads by the same function | mutant | A served row sends a body that never ends |
| 2 | The served rows had run on macOS alone, and CI's would have been their first run on Linux | cold-read | Run 30 times in a Linux container, each passing |
| 2 | Nothing held that failures are counted by the socket's address: one count for every address passed, and so did an address read from a header | mutant | CI's step asks from the MCP server's container after the lockout; the lockout's requests each name another address |
| 2 | A 429 that itself counted as a failure passed, and so did a `Retry-After` in milliseconds, and a refusal with right credentials counted | mutant | A served row on a clock of its own; 21 of each such refusal |
| 2 | A request that failed outright ended the self-check with no row printed | run-it | The row fails, said with why, and the others run |
| tidy | The served row of credentials on the wrong paths compared its 401s with one another, each sent with a credential: a 401 in other words wherever a credential was presented passed the self-check | cold-read | The row's first request has none |

**Not taken.**

- **`mcp` alone admitted.** The list is not of a tier, and one grant can be for two tiers' MCP servers: a tier that could not ask would never end such a grant's streams.
- **The GUI's credentials taken at the route too.** Nothing of the GUI asks it, and the listener's rule stays one kind a path.
- **A path under `/grants`.** The route's path is what says whose credentials are taken, so it stands apart from the GUI's.
- **A third word for a sign-out not yet due.** The maintainer's rule is that the route and the MCP server learn nothing of sign-outs: its answer for one is the answer a grant never ended has.
- **A bound on a stalled body.** The credential is checked before the body is read, and the runtime's own timeout ends it (SMD-4958).
- **A check that holds the 256 to the MCP server's bound of streams.** PR 4c writes the asking side, and holds the two together or asks in parts.
- **A row that holds the length of this listener's window as `server.ts` hands it over,** and its log: a window of a minute for 15 would pass, as before this piece. The served rows hold the window they are given (SMD-4957).
- **Two older gaps the second review saw, left as they are:** `target.ts`'s walk does not read `return void` of a promise (SMD-4956), and nothing holds the token endpoint's own 56 KiB bound but the function it now shares (SMD-4957).

**Not run.** A list that cannot be read, on a stack: the self-check runs it. A tier other than stable asking from a server of its own: no such server can reach the listener today. An address turned away by an MCP server's own failures. The runtime's timeout ending a stalled body, on a stack, where it was watched for 20 seconds: the first review ran it in process, 408 at 300 seconds. The real client, which nothing of this piece reaches. CI's step on CI's own runner, with the GUI's smoke in it.

**Follow-ups.** PR 4c, the MCP server's side, begun on the maintainer's word: what this piece's readers saw that is its to do is in a comment on SMD-4493. Filed by this piece, 2026-12-08: SMD-4956, the walk for unguarded callbacks does not read `return void` of a promise; SMD-4957, nothing holds what `server.ts` hands the admin listener, or the token endpoint's 56 KiB bound; SMD-4958, a request body that stalls holds its connection for the runtime's 300 seconds. This piece's mutants are listed in a comment on SMD-2481.
