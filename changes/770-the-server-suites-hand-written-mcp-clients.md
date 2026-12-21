# 770. The server suites' hand-written MCP clients folded into test-support.ts's — one unwrap, one request builder, eight suites moved (SMD-4323)

**What changed.** `server-portable/test-support.ts` held one MCP client, `mcpClient`, written so the suites would stop copying it; five suites used it, and eight others still unwrapped the answer themselves, most of them building the request too.
- **The shared pieces.**
  - `mcpLine(text)` is the unwrap: the body when it starts with `{`, else its first SSE `data:` line without the prefix, else "". `mcpMessage(text)` parses it.
  - `replyOf(envelope)` reads a tool call's reply from an answer: its text joined by newlines, whether it is a tool error, and its structured content (`sc`).
  - `mcpClient` gains `result(name, args)`, which returns that reply, a tool error included, and throws on a JSON-RPC error or on an answer that holds no message; `call` is built on it. Each of `rpc`, `result` and `call` takes a last `send` argument: another key (or `""` for none), the key carried in the `x-brain-key` header, as `?key=` or as a Bearer token, a path after the base, and headers of its own, set before the key's header. With the base or the path holding a query already, `?key=` joins it with `&`.
- **The suites moved.**
  - `test-embedding-dimensions` and `test-local-provider`: their `call` was the shared one retyped, and is now `mcpClient(BASE, key).call`.
  - `test-e2e-sql` (10 copies): `call` and `result` are the client's; the tool listings in [1] and [3], `rpcAs` and `asOperator` in [13], `hook` in [13i], `captureRaw` in [20], `captureAs` in [21] and `rawAs` in [24] each send through `client.rpc`, and those that read a tool's reply read it with `replyOf`.
  - `test-rest-sql` (2): `mcp` keeps its own error message and its `sc` of `{}` for none; the listing in [21] is one line.
  - `test-egress` (3): `call` is `client.result` with the key per request; the two child-process helpers are one `mcpClient` each on the entry's `/mcp`.
  - `test-auth` (4): `toolsFor`, [7b], [7c] and [8c] send through one client with no key of its own, the key in the header or the URL per request; [8c]'s second key rides as a header.
  - `test-server` (1): `mcpBody` keeps its batch case and its `null` for a body with no message, and unwraps the rest with `mcpLine`.
  - `mcp-server/test-mcp` (6): its own request builder stays, since it sends the protocol revision's headers and reads statuses. Its `firstMessage` unwraps with `mcpLine`; [1]'s listing through a forwarder and [8e]'s `ask` go through its `rpc`; [8e]'s byte-order-mark read and its listing from the spawned entry, and [10]'s `ask`, go through `firstMessage`. A copy of its `framesOf`, retyped whole in [9b], now calls it.

**Why.** The helper's header says the unwrap is easy to copy wrong. With 28 copies, a fix to the shared one reached only the five suites on it, and a copy that had drifted would pass while reading the wrong thing. The ticket counted 32 copies in 11 files: this change takes 28, leaving the plugin suites' three and `test-server` [17]'s, which reads a frame as a frame (below).

**Held.** No assertion changes. Each suite was run before and after on its own Postgres where it needs one, as ci-parity runs it:

| Suite | Assertions, before and after |
|---|---|
| test-server | 2,194 |
| test-auth | 247 |
| mcp-server/test-mcp | 436 |
| test-embedding-dimensions | 11 |
| test-local-provider | 322 |
| test-egress | 167 |
| test-rest-sql | 758 |
| test-e2e-sql | 797 |
| test-audit, test-update-delete, test-agents, test-chunking, test-chunk-context (on the client already) | 66, 98, 117, 43, 21 |

Every run passed every row, but one: `test-local-provider`'s timing row "a live genre call at a one-at-a-time tier waits at most the background call in hand" failed once (the live call waited 5 ms where the row wants it held), and passed on the rerun, 322 of 322. That section calls the slot code directly and sends nothing over MCP; SMD-4587 tracks the suite's timing rows. Each suite's rows read the same before and after, bar the ids, ports and timings their labels print. Two mutants of `mcpLine`, one reading an SSE frame one character late and one dropping a JSON body's first character, were each run against all 13 suites. The SSE one stops all 13 suites before their tally; `test-server`'s stop, its log read through, is the JSON parse in `mcpBody`. The JSON one stops `test-auth`, `test-mcp` and `test-agents` the same way and fails 5 of `test-e2e-sql`'s rows: these four read an answer sent as plain JSON. The other nine read none, and pass under it. The server-portable and mcp-server typechecks pass, and so does `scripts/check-consistency.ts`.

What a run can tell apart from before:
- The old helpers in `test-embedding-dimensions`, `test-local-provider` and `test-egress` threw a JSON-RPC error's JSON bare, and the first two a tool error's text bare too. The shared client prefixes them `JSON-RPC error: ` and `tool error: `. The rows that read such a message match it unanchored; `test-local-provider` [6]'s label quotes the message's start, which now begins with the prefix.
- Request ids change, and nothing reads them. They come from the client's counter, where `test-auth` sent fixed ids and `test-e2e-sql` sent 0 for its listings. `test-mcp` [1] and [8e]'s `ask` sent 1 and take the suite's own counter now. `test-e2e-sql` [6f]'s raw request, which sends its body past the client, sends 1 where it took the suite's counter.
- `test-mcp` [1]'s listing read only an SSE frame; it reads an answer sent as plain JSON too.
- An answer with no message, or a reply with no content, no longer throws where it did. `test-mcp` [8e]'s poll of the spawned entry tries again on a 200 with no message, up to its 100 tries, and its row then fails, where the suite stopped; [8e]'s `ask` returns `null` for such an answer, so its rows that read the answer whole (the read key's refused call, the unknown item) fail as rows, and those that read a field of it stop the suite, as it stopped before. `test-e2e-sql`'s `result` reads a reply with no content, and `test-rest-sql`'s `mcp` an answer with neither a result nor an error, as empty text and no tool error, where each threw.
- `test-server`'s `mcpBody` reads a body whose `data:` line holds nothing as no message, where it threw.

**Tidied while the files were open.** A tidy read after the two review passes reworded comments and this record: `test-support.ts`'s header and the docs of `call`, `result`, `rpc` and `mcpClient`, `test-server`'s `mcpBody` and `test-auth`'s client say what they do. No code changed.

**Review passes.**

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | A key sent as `?key=` to a base that held a query already was joined with a second `?`: only the path was looked at | cold-read | joined with `&` when the base or the path holds a `?` |

**Not taken.**
- A row for the client's Bearer carrier, or for pass 1's `&` join: no suite sends a key as a Bearer token through the client, and none gives it a base that holds a query. Both are read, not run.
- The ticket's fourth step, a client that takes a fetch function, so `test-mcp`'s in-process requests use it. `test-mcp` builds requests the shared client has no use for: a 2026-07-28 client's headers and envelope, notifications, abort signals, and statuses read. Its copies now go through its own builder and through `mcpLine`, and no other suite needs the fetch function.
- The three plugin suites (`test-plugins`, `test-plugins-sql`, `test-plugin-ports`) keep their copy each, as the ticket allowed: SMD-3477 may rewrite them.
- Two copies of the unwrap outside the server suites, in `evals/_chunk-e2e-child.ts` and `integrations/test-auth.ts`: SMD-5344.
- `test-mcp`'s own readers of a tool's reply (five) and of a listing's names (four), which are not the unwrap: SMD-5345.
- Two readers of `data:` lines stay, as they are not the unwrap. `test-mcp`'s `framesOf` reads every frame of a stream. `test-server` [17]'s slow-call row reads the SSE frame itself, to hold that the answer came as one.

**Follow-ups.** SMD-4327, the shared setup of the same suites (the stub provider, the environment, the server), is next. SMD-5344 and SMD-5345 (above) are filed.
