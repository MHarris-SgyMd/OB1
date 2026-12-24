# 710. The listen streams keep their own record — `createMcpApp` no longer fills in the registry's functions after it is made (SMD-4729)

**What changed.**

- **`mcp-server/listen-streams.ts`** owns the record. `createListenStreams` keeps the count, the per-caller map (`listening`), the streams held (`heldStreams`) and the ends not yet said (`unsaid`) in its own closure. Its functions read them there, so none of them is a stub for the app to replace. The registry gains:
  - `place(caller)`: a place under the server's bound and the caller's share, or which bound refused it. It was `placeFor` in `app.ts`.
  - `holdStream(release, agent, trace, alone)`: a stream held from now, and what its ends call. It was `holdStream` in `app.ts`. It still takes only plain values and the stream's controller, by the retention rule in its JSDoc (SMD-4347).
  - `view()`: what keyed `/health` says of the streams. It was `listenView` in `app.ts`.
  - `attach({ close, drainEnded, closingFrame })`: what the app gives the registry as the app is made: the SDK handler's close, whether the stop's drain has ended, and the closing frame for a stream ended alone.
  - `setPass({ passed, listed })`: what the pass gives the registry as the pass is made.
  - `count` is now read-only.
  - The four functions that end streams alone (`end`, `endOrdered`, `endGrants`, `endUngranted`) share one loop, `endWhere`, so the drain's gate is written once. Each keeps main's comparisons, so a stream is picked exactly as before.
  - Its JSDoc no longer says "the app's" on each member.
- **`mcp-server/app.ts`** keeps the route. It calls `listen.place`, `listen.holdStream` and `listen.view`. Through `attach` it gives the registry the handler's close, its `drainEndedNow` and `closingFrame`. It keeps `tapped` and `closingFrame`, which know the SDK's stream and frame. It is 172 lines shorter (1,411 to 1,239).
- **`mcp-server/listen-pass.ts`** now gives its `passed` through `setPass`, and its `listed` where it asks the authorization server. Before, it assigned the two fields itself.
- **`mcp-server/index.ts`**, **`mcp-server/README.md`** and three comments in `listen-pass.ts` say that the streams keep their own record.
- **`docs/mcp-listen-streams.md`**'s "Where it is made" says that a stream's end is made in `listen-streams.ts` and that the registry, not the app, says how many ends are unsaid. Its account of the stop's last line now says "the count" of the streams, where it said the app's count. SMD-4493's PR 4c-3, not yet merged, also edits this page, in other sections.

**Departures from the ticket.**

- **A factory, not a class.** Suite rows build stub registries by spreading a real one: `{ ...createListenStreams(true), held: …, end: … }`. A spread copies only an object's own properties. A class's methods live on its prototype, so the stubs would lose them, and the pass would find no `setPass`. The ticket asks that the suites pass unchanged, so `createListenStreams` still returns a plain object whose functions close over the record. Those functions read the record and the bounds in that closure. Main's `placeFor` and `listenView` read `count`, `max` and `perCaller` through the object they were given. So a spread copy shares the original's record and bounds, and the copy's own `count` keeps the value it had when copied. A spread copy works as a stub for the pass, and the suite gives one to nothing else. Given to an app, a copy would use the original's bounds and keep a stale count. No suite or entry does that, and the factory's JSDoc says to give an app the registry itself.
- **`holdStream`, not `hold`.** `hold` is already the registry's boolean, read by `index.ts` and the suite.
- **The closing frame is the app's.** Its shape is the SDK's: the server's name and version, and the SDK's meta keys. So `closingFrame` stays in `app.ts`, and the app gives it through `attach`. The registry makes the frame from the listen's id only when it ends a stream alone, as main did.
- **More fields than the ticket counted.** It named six fields set by `app.ts` and one by the pass. By main's head, SMD-4493's later PRs had added `endOrdered`, `grants`, `endGrants`, `ungranted`, `endUngranted` and the pass's `listed`. All of them moved to the registry.
- **The function fields stay writable.** Suite rows replace `listed` and wrap `endGrants` on a real registry. The app and the pass call each function through the object, as before, so a replacement takes effect. One thing changed: a pass made after a row sets `listed` no longer overwrites the one the row set. `setPass` sets the registry's inner function, and the field calls it only until a row replaces the field. No row depends on either order.
- **One registry is one app's.** On main, each app kept its own per-caller map, streams held and ends not yet said; only the count was the registry's. Now the registry keeps all of it, and a later `attach` replaces what an earlier one gave. The entry and each suite give every app its own registry, so nothing changes for them.

**Held.**

- **The ticket's Verify:**
  - `test-mcp.ts` passes unchanged, 436 of 436 assertions, as on main. Its spawned entry runs with `test-listen-on.ts`, also unchanged.
  - The retention row holds. The ticket names a 30-stream, 3 MiB row, but that was SMD-4347's measurement. The suite's row opens twelve streams with 2 MiB bodies. The heap read 47 or 48 MiB before and 48 MiB with them held, as on main.
  - `mcp-server/app.ts` is 172 lines shorter. The ticket expected about 150.
  - Mutants: see below.
- **`bunx tsc --noEmit`** passes in `mcp-server/`.
- **Mutants:** `test-mcp.ts`, as it stands on main, catches all 17.
  - **The ticket's three:**
    - the drain's gate dropped: from `endWhere`, four rows fail; from `end` alone, the row "once the stop's drain has ended nothing is ended alone" fails;
    - a release that lowers the count twice: as `count -= 2`, 74 rows fail; with the guard against a second release dropped, 62 fail;
    - `unsaid.delete` replaced by `unsaid.has`: 41 rows fail.
  - **The new seams:**
    - `setPass` dropping `listed` (14 rows) or `passed` (12);
    - `attach` dropping the handler's close (20), the stop's word (5) or the closing frame (26);
    - a stream's own end never read as the stop's: the row "a stream closed once the drain's end is flagged" fails.
  - **The moved code:**
    - no closing frame written for a stream ended alone (26 rows);
    - `view` without the pass (9 rows), or with its callers unsorted (the row on equal shares in name order);
    - `endUngranted` ignoring when the trade was (2 rows), `endOrdered` ignoring when the order was (4), and `endGrants` ending every granted stream (17).

**Review passes.**

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | A held stream kept its closing frame's bytes, made as it was held, where main kept the listen's id. The frame writes the id twice, escaped, so a long string id kept two to twelve times its size for the stream's whole life | run-it | the registry keeps the id and makes the frame as it ends a stream alone, from the `closingFrame` the app gives through `attach`; mutant A3, 12331f4c0 |
| 1 | `place` and `view` read the bounds and the count from the registry's closure, where main read them through the object, so a spread copy given to an app would keep the original's bounds and a stale count. The record said spread stubs keep working | cold-read | the factory's JSDoc says to give an app the registry itself, and the record says what a spread copy shares, 12331f4c0 |
| 1 | The per-caller map, the streams held and the ends unsaid were each app's on main, and are now the registry's, and the record did not say so | cold-read | the record and `attach`'s JSDoc say one registry is one app's, 12331f4c0 |
| 1 | `listed`'s JSDoc said it is given by `setPass` "and by that alone", where a suite row sets the field itself, and a pass made after such a row no longer overwrites it | cold-read | the JSDoc and the record say so, 12331f4c0 |
| 1 | `docs/mcp-listen-streams.md` said the route makes a stream's end and the app says how many ends are unsaid | cold-read | the page names `listen-streams.ts` and the registry, 12331f4c0 |
| 1 | The record said the app and the pass read every field through the object, as before, where `place` and `view` read the closure | cold-read | the sentence says which calls go through the object, 12331f4c0 |
| 2 | The factory's JSDoc said its functions never read the object's fields, where `view` reads `passed` through the object | cold-read | the JSDoc names that exception, 12331f4c0 |
| 2 | `endUngranted`'s condition was rewritten as its opposite, which differs from main's where a time is not a number. No caller passes one: a token's lapse is checked as a number and the times come from `Date.now` | cold-read | main's comparisons, each negated whole; mutant E1 re-pointed, 12331f4c0 |
| 2 | `McpDeps.listen`'s JSDoc said the route keeps the record, and the operator's page said the stop's last line reads the app's count | cold-read | each says the registry's, 12331f4c0 |
| 2 | A bare "review pass 2" in `holdStream`'s JSDoc, beside SMD-4459's review pass 1, now reads as this change's | cold-read | "its review pass 2", 12331f4c0 |
| 2 | The record had no blank line before "Departures from the ticket", so the heading ran into the list above it | cold-read | the blank line, 12331f4c0 |
| boyscout | `setPass`'s JSDoc said each one given replaces the one before, where a `listed` left out keeps the one given before | cold-read | the JSDoc says so |

**Tidied while the files were open.** Two tidy readers, one on the code's comments and one on this record, the operator's page's changed sentence and the README's row, each in its own copy:

- **Comments:** 12 items in `listen-streams.ts`, `app.ts` and `listen-pass.ts`, and one more after them: `attach`'s JSDoc says "as it is made". The file's header names all three things `attach` gives, and the comment at the `attach` call says what each is for. Long lines are rewrapped and short sentences replace long ones. Each file says the same code as before.
- **This record, the page and the README:** 18 items that split long sentences and name the subject where "it" was unclear. Every number, code span, quoted span and table row is as before. The README's row now also says that the app gives the closing frame, and the pass the listed grants.
- **One fix the code reader found:** `setPass`'s JSDoc, the table's boyscout row.
- **Left as they are:** row messages in `test-mcp.ts` that say "the app's", since the ticket keeps the suite unchanged; and older records that say "the app's", which were true when written.
