# 694. One reader of a request's key forms, in auth.ts — the REST core and the MCP server no longer each carry the Bearer pattern and the header list (SMD-4736)

**What changed.**

- **`server-portable/auth.ts`** exports three new names:
  - `KEY_HEADERS`: `x-brain-key`, then `x-access-key`.
  - `bearerOf(req)`: the token of an `Authorization: Bearer` header. It is now the one place the pattern `/^Bearer\s+(\S+)\s*$/i` is written.
  - `headerKeys(req)`: the header forms, then the bearer token, never `?key=`. It moved from `rest/app.ts`. It is now written over `KEY_HEADERS` and `bearerOf`, and it reads the same forms as before. Its docblock now also names who reads `?key=`: the MCP server, and the vendored editorial-policy auditor through `authenticateRequest`, both through `presentedKeys`.
- **`presentedKeys`** now reads through the same pieces. Its order is unchanged: the headers, `?key=`, then the bearer token. The ticket says it "becomes `headerKeys` plus `?key=`". But `?key=` added after `headerKeys` would come after the bearer token, and the order decides which key wins. The MCP server tries each key in turn, and the first key the REST core knows decides (`standingOf`). `authenticateRequest`, the vendored auditor's reader, takes the first key that authenticates. So `?key=` stays before the token.
- **`server-portable/rest/app.ts`** imports `bearerOf` and `headerKeys` from `auth.ts` and deletes its own copies. It re-exports `headerKeys`, because `test-rest.ts` imports it from there.
- **`mcp-server/app.ts`** deletes its `bearerOf`. `keysToSend`'s `inForm` check asks whether another key form also carries the bearer token. It now builds that list of forms from `KEY_HEADERS` and `?key=`.
- **`server-portable/oauth-edge.ts`**'s `presentedKind` tests for a key header through `KEY_HEADERS`. It still asks whether each header is present, not whether it holds a value, so a connector pasted with an empty key is still a key client. The ticket counted three copies of the header list; this was a fourth.
- **`RETRY_AFTER_SECONDS`** is defined once, in `core/refusal.ts`, the module that says what a retryable refusal is. Both servers import it from there:
  - the REST core sends it as `Retry-After` with each 503 it marks retryable. That covers a busy registry, an unavailable store, and an operation's or a plugin's retryable refusal. The exception is an unreachable authorization server, which waits 30 s (`UNREACHABLE_RETRY_AFTER_SECONDS`);
  - the MCP server sends it with its busy refusal.

  Before, the REST core and `mcp-edge.ts` each defined it, both as 2. Check 25 limits what the REST core may import from `core/refusal.ts`, and now allows this name too. A change to the value now changes every such wait on both servers.
- **The vendored copies,** `integrations/_shared/auth.ts` and `recipes/editorial-policy/_shared/auth.ts`, are recopied, and all three files are byte-identical. The ticket names a third vendored copy, `integrations/consolidation-workers/_shared/auth.ts`, which no longer exists: SMD-3319 removed it.
- **server-portable's `test-auth.ts` [14]** is new. It holds each shared rule in a row of its own:
  - `KEY_HEADERS`' order;
  - `bearerOf` in eleven cases: the scheme in any case, several spaces or a tab after it, no space after it, no token, one token only, the scheme not at the start, another scheme, and no header. The pattern's trailing `\s*` has no row: a `Request` trims a header's value, so no test made through one can see it;
  - every form at once, in each reader's order;
  - empty values dropped;
  - one key in every form read once.

**Held.**

- **The ticket's Verify:**
  - `git grep -n 'Bearer\\s' server-portable mcp-server` finds only `auth.ts`.
  - The three `auth.ts` files share one md5, and `integrations/test-auth.ts`, which compares them byte for byte, passes (67 rows).
  - `scripts/check-consistency.ts` passes.
  - test-auth (236, 16 of them new in [14]), test-rest (848), test-mcp (394) and test-server (1,899) pass. No existing assertion was edited.
  - `deploy/auth` imports nothing from `server-portable/`. Its typecheck passes, and its CI steps run on this PR.
- **Every CI step of the touched directories:**
  - the typecheck of server-portable, rest-client, mcp-server, db, evals, jev and deploy/auth;
  - `test-client.ts` (230);
  - the integrations' `test-writes.ts` (21), which reads `integrations/_shared/auth.ts`;
  - the operator GUI's `bun run check` (0 errors, 0 warnings) and `test-oauth.ts` (94).
- **Mutants:** all 15 are caught.
  - **`bearerOf`:**
    - without its end anchor: the "Bearer a b" row fails;
    - without its case-blind flag: the "bearer abc" and "BEARER abc" rows fail;
    - with the space after the scheme optional (`\s*`): the "Bearerabc" row fails;
    - with spaces alone after the scheme (` +`): the "Bearer\tabc" row fails.
  - **`KEY_HEADERS`:**
    - with its two headers swapped: [14]'s `KEY_HEADERS`, `headerKeys` and `presentedKeys` rows fail;
    - without `x-access-key`: test-auth fails 8 rows and test-rest 3, among them test-rest's `x-access-key` row.
  - **The key readers:**
    - repeats kept: [14]'s "read once" row fails;
    - empty values kept: [14]'s "no key" row fails;
    - `headerKeys` reading the bearer token first: [14]'s `headerKeys` row fails;
    - `?key=` added to `headerKeys`: [14]'s `headerKeys` row fails, and so do test-rest's "never ?key=" and "a key in the query string is no key" rows;
    - `?key=` moved after the bearer token in `presentedKeys`: test-auth's "every form, in order" row and [14]'s `presentedKeys` row fail.
  - **Their callers:**
    - the header forms dropped from `keysToSend`'s `inForm`: test-mcp's "as x-brain-key and the bearer both" and "as x-access-key and the bearer both" rows fail;
    - `presentedKind` testing a header's value instead of its presence: test-server's "an empty x-brain-key → key" row fails.
  - **The wait:** `RETRY_AFTER_SECONDS` at 3 fails 8 test-rest rows and 3 test-mcp rows.
  - **Check 25:** `rest/app.ts` importing `refuse` from `core/refusal.ts` as well fails check 25, which names it.

**Review passes.**

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | `headerKeys`' new docblock said only the MCP server reads `?key=`; the vendored servers read it too, through `presentedKeys` | cold-read | the docblock says who reads it, f65b8b1a6 |
| 1 | Five mutants of the shared rules passed every suite: the Bearer pattern without its end anchor or its case-blind flag, repeats or empty values kept, and `headerKeys` reading the bearer token first; a sixth, the two headers swapped, failed one test-mcp row alone | mutant | test-auth [14], f65b8b1a6 |
| 1 | The REST core imported its retry wait from the MCP server's edge, though the MCP server is its client; and the wait's comment named only the busy case, where the REST core gives it on every retryable 503 | cold-read | the wait moved to `core/refusal.ts`, its docblock naming every use, f65b8b1a6 |
| 1 | `keysToSend` reading the `Authorization` header by hand, not through `bearerOf`, passed test-mcp | mutant | none: a caller that skips the shared reader is for review to see; no row of the reader's can |
| 1 | The record left out two lists of key forms that stay: rest-client's credential headers and `presentedKind`'s own Bearer test | walkthrough | both named under Not taken, f65b8b1a6 |
| 1 | The changelog's "each server kept its own copy" read as the state after the change | cold-read | "Before, each server kept…", f65b8b1a6 |
| 2 | `RETRY_AFTER_SECONDS` went in under `Failure`'s docblock, so `Failure` lost its docblock and the constant read as a fault's; the record placed it "beside the `retryable` flag", which lives elsewhere in the file | cold-read | the constant above that docblock; the record reworded, f65b8b1a6 |
| 2 | The wait's new docblock and the record said the REST core sends it with each 503; it sends it with each 503 marked retryable, and an unreachable authorization server's waits 30 s | cold-read | the docblock, `rest/app.ts`'s comment and the record say which 503s, f65b8b1a6 |
| 2 | The Bearer pattern with the space after the scheme optional, or with spaces alone (a tab not read), passed every suite | mutant | [14]'s "Bearer\tabc" and "Bearerabc" rows, f65b8b1a6 |
| 2 | The record said `headerKeys`' code moved unchanged (its body is written over the shared pieces), left the forwarder's header out of `CREDENTIAL_HEADERS`, and named no reader of the key `slots.ts` sends | walkthrough | the record reworded; the relay's and broker's readers named, f65b8b1a6 |
| 3 | The review table counted six mutants that passed every suite and listed five; the sixth failed one row | cold-read | "Five …; a sixth …", f65b8b1a6 |
| 3 | The record's list of CI steps left out the integrations' `test-writes.ts`, which reads the vendored `auth.ts` | run-it | the step named, 21 rows, f65b8b1a6 |
| 3 | `headerKeys`' docblock said "the vendored servers" read `?key=`; one does, the editorial-policy auditor (the READMEs' samples import `listenOn` alone), and `KEY_HEADERS`' new docblock called `x-access-key` the extensions', which are gone | cold-read | both docblocks reworded, f65b8b1a6 |
| 3 | The record gave `authenticateRequest`, which only the vendored auditor calls, as why `presentedKeys`' order matters, not the MCP server's walk of its keys | cold-read | the MCP server's walk named first, f65b8b1a6 |
| 3 | The record's summary of [14]'s `bearerOf` rows left out two, and did not say the pattern's trailing `\s*` cannot be tested through a `Request` | mutant | both said, f65b8b1a6 |

**Tidied while the files were open.** Two readers, one on the code and one on this record. Three comments now say exactly what they mean: which 503 asks for the 30 s wait instead, what `RETRY_AFTER` is, and who reads `?key=`. This record's long sentences are split, and two of its claims are corrected: `bearerOf`'s cases include several spaces after the scheme, and rest-client drops a caller's header under a credential's name rather than refusing it. No behaviour changed.

**Not taken.**

- **Other places that name the key headers stay as they are:**
  - `slots.ts` sends a key in `x-brain-key`, so it is a client, not a reader. Its key, `OB1_SLOT_RELAY_KEY`, is read by `db/slot-relay.ts`'s `keyOk`, and the slot broker's by `deploy/federated/broker.ts`'s `brainOf`. Each reads its own key from that one header, not a brain key in any of its forms.
  - `rest/openapi.ts` declares one security scheme for each header.
  - `mcp-edge.ts` lists both headers among the CORS headers it allows.
  - `rest-client/index.ts`'s `CREDENTIAL_HEADERS` lists `x-brain-key`, `x-access-key`, `authorization` and the forwarder's header: a caller's extra header under one of these names is dropped as a credential. It must name every form `KEY_HEADERS` does, so a new key header belongs in both. rest-client imports nothing from `server-portable/`, so it keeps its own list.
- **`presentedKind`'s own Bearer test,** `/^Bearer(?:\s+(.*))?$/i`, stays apart from `bearerOf`. It asks whether the Bearer scheme is used at all, with or without a token, so a client whose key variable is unset still counts as a key client. `bearerOf` reads a token.
