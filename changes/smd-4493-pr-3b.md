---
type: changed
bump: patch
tickets: [SMD-4493]
migrations: []
---

## Changelog

The MCP server applies an operator's order to end one caller's listen streams (`end_listen_streams`): on its once-a-minute pass it ends the streams held under the ordered name that were opened before the order, once for each order, each recorded as a fifth kind of end, `ordered` (SMD-4493). An answer that says which callers stand and does not give the orders is one line in the server's log as that begins and one as it ends. No server holds a stream yet, so no stream is ended yet, and the tool's description and its text say so until streams are turned on.

## Record

The MCP server applies an operator's order — a name's listen streams opened before it are ended on the pass, once for each order (SMD-4493)

PR 3b of SMD-4493, the second half of its decision 4. SMD-4493's record has the pull requests before it: the measurements and the decisions, the gate, the route the pass asks, the ending of one caller's streams, the pass, and, in PR 3a, the order as a row, an operation and a part of the pass's answer, which nothing applied. This one has the MCP server apply it.

**What changed in PR 3b.**

- The pass (`mcp-server/listen-pass.ts`) reads each name's latest order from the answer it already asks for, and has the app end the streams held under that name that were opened before the order: by the whole name, whatever digest each was opened under, a stream held under none among them. Each is ended as a revoked caller's is, with its closing frame and its place given back, and recorded `ordered`, a fifth kind of end (`server-portable/telemetry.ts`).
- An order is applied once. The pass keeps the id of the order it last applied to each name, for 1,024 names and in memory alone, and applies an order only where its id is another.
- An order is placed in time by its age as the database read it, counted back from when the pass's request was sent, on the clock of the time of day, by which a stream's opening is now kept (`mcp-server/app.ts`). So it is placed no later than it was made: a stream opened after an order is not ended by it, and one opened in the moment before it can be missed.
- A caller answered `revoked` or `unknown` and ordered too has the streams under its digest ended as `revoked` first, and what is left under its name by the order.
- An answer that gives the standings and not the orders ends nothing under an order, and a revoked caller in it is ended all the same. That is one line as it begins and, where a caller is still asked of when it ends, one as it ends, each a log record (`orders_unread`, `orders_read`). With no caller to ask of, nothing is asked for the orders' sake, and such a time is over with no line.
- The sentences that said nothing applies an order are out of the tool's description, its text, the REST core's page and the OpenAPI document. Each says in their place that no MCP server holds a stream yet, which SMD-4347's last pull request takes out; `docs/mcp-listen-streams.md` lists them for it.
- `deploy/README.md` has the order for an operator: in short with the call to make, then what it ends and when, its cost and reach, that it is applied once, the two lines with their causes, the `ordered` end, the query that reads the orders, and both levers, in place of "The one lever is restarting `mcp`".
- `docs/mcp-listen-streams.md` has a layer for this side under decision 4, whose last bullet lists the choices in it that were not put to the maintainer.

**Why.** PR 3a left an order a row that ended nothing: every write key listed a tool that recorded an order, and the lever short of a restart that decision 4 agreed was not yet one.

**Held.** `mcp-server/test-mcp.ts` [9c], and the entry's row of the pass in [8h], which ends a stream by an order over real connections and keeps one opened after it: 369 rows, 20 of them new. `server-portable/test-server.ts`: the rows of the end's record, of the pass's records, and [36f-2] for the tool's words. `test-rest.ts` [5b2] for the route's document, and `test-rest-sql.ts` [32] for the tool's text on a real Postgres. Mutants, by the author and by the three passes' readers, against the MCP suite: 126 listed, of which 3 are of lines since gone; 110 are caught. Of the 13 that pass, six are what the code now does on purpose, five are ones their reader called of no weight, one is a stream opened at the very millisecond given, which no row can set up, and one is contrived.

**Measured after.** On a scratch stack on one Mac, its MCP server started holding streams by the suite's preload, with probe clients, by scripts outside the tree, each once.

- 2026-12-01, at the build's commit. Two streams held under the stack's one key, classified `operator` there, were ended by an order made with the tool, at the next pass, 52.5 s after the order: each client read its closing frame, and the ends were recorded `ordered`, after 131 s and 128 s held. A third stream, opened 140 ms after the order, was kept at that pass and through the five after it. A second order at once was refused `LISTEN_ORDER_TOO_SOON`. With the orders' table locked for 150 s the pass wrote its line at its next asking and "read again, 120 s after" two passes on, the REST core wrote its own two, and the stream was kept. After the server was started again, a stream under the same name was kept through two answered passes, the order still the name's latest.
- 2026-12-02, at the second review pass's commit: Verify's hour of holding, with this rule in the pass. Three streams opened 12 min 27 s after an order on their name, that order the name's latest throughout, were held 65 min 43 s through the pass at its minute. No stream was ended and the pass wrote no line; keyed `/health`, read 13 times, said each time that a pass had been answered within the minute; each client read 262 keepalive comments. A second order then ended the three at the next pass, 40.5 s on, each with its frame.
- Seen once on the first of those stacks, and not this change's: the restart, by `podman restart`, left no `SIGTERM:` line and the held stream no frame, where the same container sent SIGTERM stopped as the operator's page says, with a frame and a `stop` end. Not looked into.

**Tidied while the files were open.** After the third pass, by three readers, one each for the sources, the rows and the pages, with 24 items between them and three of the author's from their notes. In the code: comments made to say what stands under them and re-wrapped where an edit had left them ragged, a doc comment put back on its function, two labels, and a variable of one row that nothing read. The source files transpile to the same characters, the suite's rows differ in those two labels and that variable, and each of the 126 mutants has the verdict it had. In the pages: lines past the operator's page's wrap, pronouns given their nouns, references to a list's place that had moved, and a bullet that an edit had run into the one before it given its own line. No number, name, date or quoted word changed.

**Review passes.** Three, each of two independent readers with a copy of the commits, neither shown an earlier pass's reports. What each read and ran is in its commit's body.

| pass | finding | caught | fix |
| -- | -- | -- | -- |
| 1 | the pass asked on with no stream held while the orders were unread, of the pair that names no caller: a second departure from the agreed "only while a stream is held", where the option the maintainer picked on 2026-11-29 departs from it for an outage alone. Against a REST core that never gives the orders it was a request a minute for as long as `mcp` runs, and an outage could begin with nothing held. Taken out | cold read | 4299c1c9 |
| 1 | the answer for the pair that names no caller, asked of through an outage, was read for the orders, and could begin a time of orders unread with nothing held. It is not read for them | run-it | 4299c1c9 |
| 1 | with the sentence that nothing applies an order gone, the tool's words promised a pass that no merged server makes: none holds a stream until SMD-4347 turns them on. The description and the text say so before what an order does | cold read | 4299c1c9 |
| 1 | an ordered end's frame was held to "a closing frame with the id", where a revoked end's is held to the SDK's own bytes: one with no `_meta`, or with a comment before it, passed. It is held to the same bytes | mutant | 4299c1c9 |
| 1 | in the entry's row no stream of the ordered name was opened after the order, where the design page said one is kept in each row: one is opened, and kept to the stop | cold read | 4299c1c9 |
| 1 | "the order's id is kept whichever ended them" was read with nothing held under the name: a stream the name opens next is now kept, the same order read as made that moment | mutant | 4299c1c9 |
| 1 | across a pass of several requests, nothing held how many gave no orders, the first's cause, or that a time of orders unread does not end while one request still gives none. A row of three requests holds each | mutant | 4299c1c9 |
| 1 | no row held a revoked caller under names that hold a NUL, the seconds of "read again", a clock set back among them, or what a throw from the app leaves. A row for each | mutant | 4299c1c9 |
| 2 | the first pass's fix left a time of orders unread standing through a time with no stream held: a failure to read the orders after it wrote no line, and "read again" counted the whole gap, nine days in a reader's walk. It is over, with no line, at a pass that has no caller to ask of, and is said again if a caller is asked of again and the orders are still not given | cold read | 093ad487 |
| 2 | an ordered end's place was read only once its client had read the stream's end: one given back as the stream closes, or its caller left listed, passed. It is read at once | mutant | 093ad487 |
| 2 | the entry's row made its order on a tick of the entry's pass, and in half the runs the stream was ended before the one opened after the order was held, which then showed nothing | run-it | 093ad487 |
| 2 | orders unread as "no outage" was read at the instant of the pass, where the gauge had not moved; nothing held an order given by a request that a later one of its pass follows with no answer, or one name held under a digest and under none. A row for each | mutant | 093ad487 |
| 3 | Verify's hour of holding had been run before the order was read in the pass. Run with it, above | cold read | 21815f54 |
| 3 | the entry's row could still pass having shown nothing, its margin some 45 ms: the order is made just after a pass has asked, and the row holds that the stream opened after it was held before the order ended the other | cold read | 21815f54 |
| 3 | the second pass's own change had left unheld that a pass with no answer leaves a time of orders unread as it is; and nothing held a cause that changes. A row holds both | mutant | 21815f54 |
| 3 | "a pass that finds no stream held" was in the code a pass with no caller to ask of: streams under no digest alone end a time of orders unread too. The comments and the pages say so, and a row holds such a stream beside a caller and alone | run-it | 21815f54 |
| 3 | no row held an order that comes only beside a pair that no longer stands, an order's id through a pass that finds no stream held or has no answer, or two names ordered in the two requests of one pass. A row for each | mutant | 21815f54 |

**Not taken.**

- A run with a host asleep, or the clock set, between an order and its pass: the design page reasons each, and the second and third passes' readers ran the clock's cases with the clock in their hands, on no stack.
- The real client against an `ordered` end, which is the frame decision 3's gate measured it on. It is on the design page's list of what SMD-4347's last pull request measures.
- An order made while the orders cannot be read, on a stack: a lock that keeps the read out keeps the order's own write out. A row holds it.
- A row for a stream opened at the very time given, which is kept: no row can set a stream's opening.
- A ticket for the `podman restart` above.
- What the design page lists, at the end of this side, as the maintainer's to say.
- A section in SMD-4493's own record. This record was first written there, and thirteen of that record's older rows were folded into six to hold it in its lines, where the maintainer's word of 2026-11-29 was to trim. SMD-4630, merged while this was in review, gave a pull request whose section does not fit a record of its own: SMD-4493's record is as main has it, and the folding is undone.
