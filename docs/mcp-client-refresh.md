# What makes an MCP client fetch the tool list again

Measured 2026-11-14 (the logs' times are UTC, 2026-11-15) for SMD-4344. A record of what was measured on that date: a client's later release may behave differently.

## The question

A key's tool list changes without the client's doing: a plugin is enabled, a key's scope changes, a release adds a tool. A connected client keeps the list it fetched at connect, and the user reconnects by hand.

The MCP revisions offer several ways for a server to prompt a new `tools/list`. Which one works depends on the client. This page records, for each client measured, which revision it offers and which mechanism makes it list again.

## Result

One client is measured so far: Claude Code 2.1.325, headless (`claude -p`), on macOS.

| Server it meets | Revision used | What happens while it is connected | Lists again? |
| --- | --- | --- | --- |
| 2025-era, no session, POST only (the probe's copy of how the brain wires `/mcp` today) | 2025-11-25 | a tool is added; nothing can be sent | No. The new tool never appears, in the same turn or in a new one. |
| 2025-era, with a session and a GET stream | 2025-11-25 | a tool is added; `notifications/tools/list_changed` on the GET stream | Yes, 4 ms after the notification. |
| 2025-era, with a session | 2025-11-25 | the session is forgotten: 404 to its session id (no tool added) | Yes, at its next tool call: it initializes again, repeats the call, then lists. |
| 2026-07-28 | 2026-07-28 | a tool is added; `notifications/tools/list_changed` on its `subscriptions/listen` stream | Yes, 4 ms after the notification. |
| 2026-07-28 | 2026-07-28 | a tool is added; nothing sent; `tools/list` answered `ttlMs` 3000, then 2000 | No. No second `tools/list` in 13 s, nor in 51 s, each with a tool call after the wait; nor at the start of a new turn 10 s after the change. |
| 2026-07-28 | 2026-07-28 | a tool is added; every listen stream cut, nothing sent | Yes. It opens `subscriptions/listen` again 6 s after the cut and lists at once. |

What Claude Code 2.1.325 does at connect:

- It sends `server/discover` first, with the 2026-07-28 envelope. A server that answers it gets 2026-07-28 from then on.
- A 2025-era server answers that probe with an error (400 from the SDK's 2025-era transport). Claude Code then sends `initialize` offering 2025-11-25, and tries a GET for a stream.
- On 2026-07-28 it opens `subscriptions/listen` with `toolsListChanged: true` before its first `tools/list`, without being asked.
- A tool that appears after a re-list is usable in the same session: the model called it in the same turn.

## What this means for the brain

- **Today's `/mcp` leaves Claude Code stale.** (So on 2026-11-14. It serves 2026-07-28 since SMD-4345, and holds listen streams since SMD-4347's PR 2b-2: the last two sections.) It is 2025-era, has no session and offers no stream, so there is no channel and nothing to expire. This is read from the probe's copy of that wiring, on SDK 2.4.0 and again on 2.1.0, the brain's pin, with the same result. The brain's own server was not run.
- **Serving 2026-07-28 does not fix that by itself.** A 2026-07-28 server that sends no notification leaves Claude Code as stale as today's, whatever `ttlMs` it answers, until a listen stream happens to drop. (Run since on the brain's own server, on 2026-12-14: main's by then served 2026-07-28 and declared `tools.listChanged: false`, and a session connected to it sent no list through a plugin's enabling, a scope's edit and an upgrade. The section of 2026-12-14.)
- **`subscriptions/listen` is what works for Claude Code.** It refreshes at once on a notification, and it heals after a restart: the dropped stream is opened again and the list fetched again. (A restart that leaves nothing serving was measured on 2026-11-18, below: behind a proxy it heals only if the server is back within 12 seconds of its stream's closing frame, or 7 of a stream that was dropped.)
- **`ttlMs` alone does nothing for Claude Code 2.1.325.** It was the cheaper design, since it needs no open connection, but this client did not act on it in any of three runs.
- **A 404 to a session id works on the 2025-era wire, at a cost.** The brain would have to issue session ids, the refresh waits for the client's next call, and the client initializes more than once on the way.

So for Claude Code the order is: serve 2026-07-28 (SMD-4345), then `subscriptions/listen` (SMD-4347). A `ttlMs` (SMD-4346) is still required by the revision, but it is not what refreshes this client.

## Not measured

| Client | Why not | What it needs |
| --- | --- | --- |
| Claude Desktop | A custom connector is added by URL and, as far as is known, reached from the vendor's servers, not from this machine. Not confirmed here. | The probe at a public HTTPS URL. |
| claude.ai custom connector | The same. | The same. |
| ChatGPT connector | The same. | The same. |
| Claude Code, interactive | Only headless runs were made, of one turn and of two. | A hand-driven session against the probe. |

The maintainer decided on 2026-11-14 not to put the probe at a public URL, so the three hosted clients stay unmeasured. The order above rests on Claude Code alone.

Also not measured: a `ttlMs` longer than 3 s or a wait longer than 51 s; whether Claude Code lists again on a timer when idle for minutes; the SDK's `listMaxPages` and paged lists.

The brain's request log cannot answer the first question for any client: it records neither the protocol version a request names nor the client's name. The probe's log did. (Since SMD-4363 the line's `rev` records the revision a request names; the client's name is still not recorded.)

## How it was measured

A scratch MCP server on `@modelcontextprotocol/server` 2.4.0, bound to loopback, not the brain's: `evals/mcp-clients/probe.ts`. It served three paths:

- 2026-07-28 and stateless 2025-era traffic, through the SDK's `createMcpHandler`;
- 2025-era only, built per request with no session and POST only, as `mcp-server/app.ts` wires it;
- 2025-era only, with sessions and a GET stream.

It logged every request's HTTP method, MCP headers, JSON-RPC method, the revision named and the client's stated name and capabilities. A control route added or removed one tool, with or without telling anyone, forgot the sessions, or cut the listen streams.

Each run (`evals/mcp-clients/run-claude-code.sh`) was one headless Claude Code session that called a tool, called the control route itself, waited, then said whether the new tool was available and called it. The result in the table is read from the server's log, not from the model's report.

The SDK's own client (2.4.0) proves each path (`evals/mcp-clients/selfcheck.ts`; the first two paths before any Claude Code run, the stateless 2025-era path after its runs): in its default mode it negotiated 2025-11-25, and with `versionNegotiation: { mode: "auto" }` it negotiated 2026-07-28, kept a list inside its `ttlMs` without a request, and listed again on a notification.

A second script (`evals/mcp-clients/run-claude-code-turns.sh`) keeps one session open for two user turns and makes the change from outside between them, to see whether a new turn alone makes the client list again. It did not, on the 2026-07-28 path under a `ttlMs` of 3000 or on the stateless 2025-era path.

Each one-turn case was run once, except the `ttlMs` case, run twice. Each two-turn case was run once.

## A restart, measured 2026-11-18 (SMD-4347)

A dated addition. The table above is as it was written on 2026-11-14.

Its last row cut the listen streams with the server still serving. A restart is harder on a client: for some seconds nothing serves. This section records what Claude Code 2.1.327 on macOS does then, headless but where a row says interactive, and how long the brain's own stack is away when it restarts. The date is UTC: the first nine runs and the first three stack timings were made on the evening of 2026-11-17, local time.

### What the client does

The probe ended every listen stream, changed its tool set without saying so, and then for a number of seconds answered every MCP request as something that is not serving:

- **502**, as the stack's proxy answers while the server behind it is away;
- **busy**, as the brain's edge answers when the registry cannot be asked: HTTP 200, JSON-RPC -32003, `Retry-After: 2`;
- **500**, in plain text, as the brain's route answers when its key check throws;
- **the port closed**, as when the whole stack is down.

It ended each stream as the SDK's handler ends one at `close()`, with its closing frame, but in the row marked "dropped", where every connection was dropped where it stood, as by a server that dies.

Times are seconds from the end of the stream.

| Away for | Answered meanwhile | `subscriptions/listen` after its stream ended | Lists again? |
| --- | --- | --- | --- |
| 3 s | 502 | 6.0: opened | Yes, 3 ms later. |
| 7 s | 502 | 6.0: 502. 8.0: opened | Yes. |
| 11 s | 502 | 6.0, 8.0: 502. 12.0: opened | Yes. |
| 20 s, twice | 502 | 6.0, 8.0, 12.0: 502. None after | No. Its last request in the one run was 34 s after the server returned; in the other it was watched for 160 s, a new turn 130 s in. |
| 7 s, the stream dropped | 502 | 1.0, 3.0: 502. 7.0: opened | Yes. |
| 7 s | busy | 6.0: busy. 8.0: opened | Yes. |
| 20 s | busy | 6.0, 8.0, 12.0: busy. None after | No, in the 70 s after the server returned, a new turn among them. |
| 7 s | 500 | 6.0: 500. 8.0: opened | Yes. Run twice: once with this body, once with a JSON-RPC one. |
| 7 s | the port closed | 8.0: opened | Yes. |
| 20 s | the port closed | 25.8: `server/discover` again, then opened | Yes. |
| 60 s | the port closed | 64.4: `server/discover` again, then opened | Yes. |
| 180 s | the port closed | None in the 35 s after the port opened. At its next tool call, 217 s: `server/discover` again, then opened | Yes, at that call. |
| 60 s, an interactive session | the port closed | None while it sat idle, 52 s after the port opened. At its next tool call, 112 s: `server/discover` again, then opened | Yes, at that call. The turn began with the model saying that the harness reported the server as failed to connect (ECONNREFUSED); the `/mcp` panel after the turn showed the server with both tools. |

And with no stream held, the probe started `LISTEN=off` so that it declares `tools.listChanged: false` as the brain's server does today (it did on 2026-11-18; it declares `true` since SMD-4347's PR 2b-2):

| Away for | Answered meanwhile | What the client sent | Lists again? |
| --- | --- | --- | --- |
| 20 s | 502 | Nothing, through the outage and the 40 s after it. At connect it had sent `server/discover` and `tools/list`, and no listen | No. Its next tool call was served, and no `tools/list` was sent. |
| 60 s | the port closed | Nothing, through the outage and the 40 s after it | No. The same. |
| 60 s, an interactive session | the port closed | Nothing, through the outage and the 50 s after it, until its next tool call | No. Its `/mcp` panel, opened 40 s after the port reopened and again after the turn, showed the server with one tool; the tool call was served, and no `tools/list` was sent. |

What that shows:

- **Three attempts, counted from the end of its stream, not from the server's return.** At 6, 8 and 12 seconds after a stream ended with its closing frame; at about 1, 3 and 7 after one that was dropped.
- **A 502, a busy answer and a 500 each use an attempt up.** Three 502s end it, and so do three busy answers.
- **One success is enough.** It lists at once, and the new tool is usable in the same session.
- **After three refusals it stops.** The server's return, time, its own tool calls and a new turn did not start it again while it was watched. Its tool calls are served, so the session looks healthy and holds an old list. A tool call answered 502 after it had stopped was not seen.
- **A closed port is treated differently.** It connects again from `server/discover`: by itself after 20 and after 60 seconds, headless, and at its next tool call after 180. The interactive session, after 60, did not while idle; its next turn began with the model saying the server had failed to connect, and its tool call reconnected and was served, with nothing done by hand. The harness's own message to the model is in neither log: this is the model's account of it. An attempt that met the closed port leaves nothing in the probe's log.
- **With no stream it notices nothing.** It sends no request through an outage of either kind, and keeps its list. In the interactive run its `/mcp` panel, first opened 40 seconds after the port was back, showed the server as it had been.

Its documentation (`https://code.claude.com/docs/en/mcp`, read 2026-11-18) names limits these runs could not reach: a reopened stream that closes again within 10 seconds is reopened "up to three times"; after "five reopens in an hour" it "waits about six hours"; a remote server that drops is reconnected "up to five times", after which an interactive session marks it failed and a `claude -p` run goes on without its tools, retrying for about half an hour. Every run here had one outage, and all but two were headless.

Two things were seen once and by accident, in runs that were spoiled and are not in the tables:

- **A session started while the server answered 502** sent `server/discover` and then `initialize` four times in 6 seconds, and did not try again in the 24 seconds left of the run.
- **A tool call made while the server was away** failed with the proxy's words ("Bad Gateway"), and was not sent again in the 3 seconds left of that run.

### The stack's own restart

How long is the brain away when its servers are replaced? On a scratch stack built from main 6aad356b (podman, macOS), two requests were sent through the stack's proxy every 100 ms: a keyless `tools/list`, which the MCP server answers by itself, and a keyed one, which needs the REST core's `whoami` as a re-listen does.

| Procedure | The MCP server away until a keyed request was served | Meanwhile |
| --- | --- | --- |
| `up -d --force-recreate --no-deps mcp`, three times (keyless requests only) | 6.62, 5.58, 5.90 s | 502 |
| `deploy/canary.sh`'s order: `api` recreated, then `mcp` at once, twice | 5.55, 5.84 s | 502 |
| A plugin enabled as `plugins/example/README.md` says: `up -d migrate api mcp` | 6.93 s | 502, then 500 for the last 0.3 s. 49 tools before, 52 after |
| An upgrade's shape: `up -d --force-recreate migrate api mcp app coordinator` | 6.60 s | 502, then 500 for the last 0.3 s |
| The same, the migrator made to take 15 s | 25.80 s | 502, then 500 for the last 0.5 s. The migrator ran while the MCP server was away |
| The 15-second migrator run by itself first, then the same `up` | 7.30 s | The servers served through the migrator's run. Then 502, and 500 for the last 0.5 s |
| A key's scope edited in the env file, write to read: `up -d` | Never away: the `mcp` container was not replaced | A keyed request was answered 500 for 7.7 s while the REST core was replaced. 49 tools before, 24 after |
| The same edit with `restart: true` on `mcp`'s `depends_on`, twice | 11.5, 11.3 s | 502, then 500 for the last 0.1 s. Compose stopped `mcp` before it replaced the REST core, so a keyed request failed for the same 11.5 and 11.3 s. 24 tools and 49 by turns |
| The same edit with a label on `mcp` that carries the key list, three times | 6.3, 6.1, 6.1 s | 502, then 500 for the last 0.2 s. The REST core was stopped first, a keyed request refused 500 for the 5 s before: 11.5, 11.3 and 11.5 s in all, where the edit costs 7.7 s as the stack stands. 49 tools and 24 by turns |

So in every procedure that replaces the MCP server but two, an attempt at 6 seconds may still be refused and those at 8 and 12 are served. (With the real client on 2026-12-14 the attempt at 6 seconds was served in each of five such runs, the server back sooner than here: the section of 2026-12-14.) With `restart: true` only the attempt at 12 would be, by half a second. With a migration that takes time, applied by the same `up`, none is: in one `up` compose stopped the REST core, then the MCP server, and started both at the end, the migrator's run between. And a key's scope, edited as the stack stands, changes a tool list without replacing the MCP server at all; with the label it replaces both.

A keyed request failed for longer than the MCP server was away, the REST core being replaced first: 12.6 and 12.3 seconds in the two canary-order runs (one request in the second was served between the two replacements), 14.0 with the plugin, 11.8 in the upgrade's shape. In the plugin's and the upgrade's runs the MCP server went on answering for 7 and 5 seconds after the REST core had stopped, and a keyed request was still refused for 0.3 seconds after its return.

`deploy/canary.sh` itself was not run: its two commands were, on a running stack. No run had a migration of the core's to apply (one has since, with two: the section of 2026-12-14); the plugin run applied the example plugin's own, if its README is right, and the 15-second migrator is the stack's own behind a wait. The slow migrator and the two rows after the scope edit were made with compose override files kept outside the tree: none of the three settings is in `deploy/compose.yaml`. The order compose replaces services in is what was seen on Compose 5.8; its documentation promises the replacing, not the order. Adding the label replaced `mcp` once, 6.1 s.

This is one machine and an idle stack, with no collector running.

### How, and what is thin

- The probe's controls `down/N`, `busy/N`, `fault/N`, `refuse/N` and `cut/N` and its `LISTEN=off` mode (`evals/mcp-clients/probe.ts`). `selfcheck.ts` holds, in each mode: what each of the five answers while it is away (the status or the closed port, and for `down`, `busy` and `fault` whether the body is plain text or a JSON-RPC error); that `down`, `busy` and `fault` last about what they were asked to, checked 1.5 s into two seconds and 0.3 s after; and that each changes the tool set. With a stream it also holds that each of the five ends a held stream as it should. It does not hold that the 2025-era sessions are forgotten. The 3-second run and one of the 20-second 502 runs were one-turn runs (`run-claude-code.sh`); the rest were two-turn runs (`run-claude-code-turns.sh`), the outage begun 30 s into the first turn's idle time and the second turn sent after it. The two interactive runs were driven through a terminal by an `expect` script, which also opened the `/mcp` panel before and after the second turn. In the run with a stream the first panel was not seen: the client had raised a dialog of its own, which took the keys, and one of them confirmed it. That script is not in the tree. Run against a stand-in client, it could still be made to press Enter on a dialog it had not read, and typing into a person's real session is not worth that: an interactive run is three things typed by hand, which the probe's header gives. Two further runs made while it was being mended, an interactive session whose stream was ended with the server still up, each asked again at 6.0 s and listed at once, as a headless one does.
- The probe was extended three times during the day. The 502 runs of 3, 7, 11 and 20 seconds and the closed-port runs of 7 and 20 were made before `busy`, `fault`, `cut` and `LISTEN=off` existed; what `down` and `refuse` do to a client did not change, though the 502's content type and the log's fields did.
- `cut/N` drops a stream with no closing frame. The 2026-11-14 table's row "every listen stream cut" used `drop`, which ends each with its frame: its 6 seconds is the first row's here. As it drops its connections `cut` closes its port and opens it again at once, and a connection made between the two is refused, where a proxy in front of a server that died would answer 502. A test client that connected the moment its stream dropped met that in 5 of 680 tries in one review's runs, and in 21 and 23 of 300 in another's (SMD-4493). The run in the row marked "dropped" has its first attempt, answered 502, 1.0 s after the drop, which is when this client first asks after a reset with the port never closed (the section of 2026-11-24): nothing suggests that it met the closed port, though an attempt the port refused would have left no line in the log.
- A one-turn run cannot wait long: the headless session refuses a long sleep in the foreground. `sleep 110` was not run at all; `sleep 50` the model ran in the background, and waited. A two-turn run waits outside the session.
- Twenty-two sessions in all: the eighteen in the tables, two of them interactive, each case once but the 20-second 502 and the 500; two spoiled; and the two made while the interactive script was being mended. Sixteen timed restarts of the stack. The 7-second busy run's script was edited while it ran and ended with a shell error after its second turn; the probe's log of the run is whole.
- Not measured: an outage between 12 and 20 seconds behind a 502; a closed port for longer than 60 seconds interactive, or 180 headless; what the `/mcp` panel shows while a server is held as failed; a client whose own path to the server drops; more than one outage in a session, and so the five reopens an hour (more than one end in a session was run since, and the five met: the section of 2026-11-24); a stream held through the stack's forwarder and proxy, or one a proxy drops (run since, at the proxy's own stop: the section of 2026-12-14); the edge's 503 for a token while the authorization server is away; any other client; the brain's own server, which holds no stream yet (run since, on scratch stacks whose MCP server was made to hold them: the sections of 2026-12-03 and 2026-12-11, and for a restart the section of 2026-12-14). `docs/mcp-listen-streams.md` is the decision this was measured for.

## The server ending one stream and serving on, measured 2026-11-24 (SMD-4493)

A dated addition, for the gate of SMD-4493's second PR (`docs/mcp-listen-streams.md`, "A stream whose client or key is gone"). Every stream above was ended by the SDK's handler, which ends them all at once, or by a server that then was away. The brain is to end one caller's streams and go on serving, and may then refuse that caller. This records what Claude Code 2.1.331 on macOS does then: headless, each session a new process on the model `haiku`, two turns, on loopback to the probe, which has no keys and no tokens.

The probe holds each listen stream by what can end it alone, and ends it one of three ways, changing its tool set without saying so and going on serving:

- **clean:** the stream's request aborted on the server's side, so the body ends whole with no closing frame;
- **reset:** the stream's body errored, so the connection is reset;
- **frame:** a closing frame written by hand, the same bytes as the SDK's own, and then the body's end.

In each session of the two tables one stream was ended, once, 29 to 30 seconds after it opened, the session idle between its turns. Times are seconds from the probe's log line for the step, which it writes as the streams are ended.

| The stream was ended | Runs | `subscriptions/listen` after | Lists again? |
| --- | --- | --- | --- |
| by the SDK's own close, with its frame (the control) | 4 | 6.0: opened | Yes, in each. |
| clean | 3 | 1.0: opened | Yes, in each. |
| reset | 3 | 1.0: opened | Yes, in each. |
| frame | 3 | 6.0, 6.0 and 6.2: opened | Yes, in each. |

"Lists again" is a `tools/list` sent within 30 ms of the reopening and answered; and the second turn called the tool that only the new list has.

And with a refusal for the 40 seconds after the end, the probe serving again from then, the second turn 20 seconds later, and the session watched 50 seconds after the probe served again. In those 40 seconds the client sent its listens and nothing else, so what was refused, in every row, was a listen:

| The stream was ended | A listen was answered | Runs | `subscriptions/listen` after | Lists again? |
| --- | --- | --- | --- | --- |
| clean | as a revoked caller is: HTTP 200, JSON-RPC -32001 | 3 | 1.0, 3.0, 7.0: refused. None after | No. |
| frame | the same | 3 | 6.0, 8.0, 12.0: refused. None after | No. |
| clean | in the words for a key not known: the same shape | 3 | 1.0, 3.0, 7.0: refused. None after | No. |
| clean | as at a bound: HTTP 200, JSON-RPC -32603 | 3 | 1.0, 3.0, 7.0: refused. None after | No. |
| frame | the same | 3 | 6.0, 8.0, 12.0: refused. None after | No. |

"No" is no `tools/list` after the step. The probe then had a second tool, and the second turn called the first alone; in 15 of the 16 sessions whose listens were refused for 20 or 40 seconds, the model said the second was not available to it, and in the other that it had not checked.

Five further sessions, each once:

- **Five minutes after a refusal.** A listen refused as at a bound for 20 seconds after a clean end, then 280 seconds of serving, then a second turn. After its three refused attempts the client asked for no stream and no list in those 280 seconds or in that turn, whose tool call was served.
- **A call that meets the refusal.** Every request refused as a revoked caller's for 90 seconds after a clean end, the second turn 20 seconds in. The client's three listens were refused, and then its tool call, 21.9 seconds in. It sent nothing more in the 28 seconds watched, the refusal still on. The model was given the refusal's words, and quoted them: the key has been revoked, request a new one.
- **Seven clean ends in one session, 15 seconds apart.** After each of the first five the client opened its stream again 1.0 second on, and listed; each of those streams was open 14 seconds. After the sixth end the client made no attempt in the 75 seconds watched, a second turn among them. The seventh end found no stream.
- **Seven ends by a frame written by hand, 20 seconds apart.** After each of the first five the client opened its stream again 6.0 seconds on, and listed; each of those streams was open 14 seconds. After the sixth end the client made no attempt in the 90 seconds watched, a second turn among them. The seventh found no stream.
- **Seven times, 15 seconds apart, a clean end with a listen refused for 2 seconds after it.** Each of the first five times the attempt 1.0 to 1.2 seconds on was refused and the one 3.0 to 3.3 seconds on was opened, and listed; each of those streams was open 12 seconds. The sixth time the client made no attempt at all, in the 85 seconds watched. So it stopped after its fifth reopening, ten attempts in: the five refused among them did not bring the stop sooner.

What that shows, of this client in these runs:

- **None of the three ways stranded it.** It opened its stream again after each, and listed. Without a closing frame it did so as after a drop, a second on; with one, six seconds on, whether the SDK wrote the frame or the server did by hand.
- **A refused listen is an attempt used up.** A listen answered HTTP 200 with a JSON-RPC error, -32001 in either wording or -32603, ended it after three: the same three attempts a 502 and a busy answer use up, above. That is of these answers: a closed port is treated otherwise, above, and a 401 was not run (it is run since: the next section).
- **Once stopped it stayed stopped,** for the 310 seconds the probe served in the one session watched that long, a new turn among them, and for the 50 seconds of each of the fifteen others. Its calls were served and its list was the old one.
- **A refused call goes to the model, and nothing follows it.** Once, and watched 28 seconds with the refusal still on: no call again, no listen, no list. Whether its calls go on once the refusal ends was not seen.
- **Five reopenings in a session, and no sixth,** three times: by clean ends 15 seconds apart and by frames 20 seconds apart, each stream open 14 seconds, and in the last session, each open 12. After the sixth end it made no attempt. Its documentation, as its page read on 2026-11-24, gives five reopens in an hour for a stream that stays open longer than 10 seconds, and three for one that closes again within 10, which no stream here did. The six ends that met a stream fell within 75 to 100 seconds, so "in an hour" is the documentation's, and the six hours it is said to wait were not watched.
- **A refused attempt did not count toward the five.** Once: the five refused among the ten did not bring the stop sooner. What the client counts, reopenings or ends, these runs do not tell apart.

How, and what is thin:

- The probe's controls `end/WAY`, `revoked/WAY/N`, `unknown/WAY/N` and `nolisten/WAY/N` (`evals/mcp-clients/probe.ts`). `selfcheck.ts` holds: that each way ends two held streams, and one alone, as it says, with nothing announced on the stream it ends, and that the probe then serves on with a request's result, holds none, and holds a listen made after; that the frame written by hand is the SDK's own, byte for byte, once and last, for a number's id and for the two strings this client sends a listen with; what a `server/discover`, a `tools/list`, a `tools/call` and a listen in this client's shape, a bare `tools/list` and a notification, each at three paths, and a bare `tools/call` at the two older ones, are each answered under the two refusals of a caller, each refusal whole and with no `Retry-After`, in the words the probe copies from the brain's; that under the third every other request is answered as with no refusal and a listen refused; that each refusal lasts about what it was asked to, to within some 0.4 of a second, for one second and for two; that one caller's refusal begun while the other's runs replaces it, its time with it, in either order; that a refusal asked for less than 1 second or more than 600 is not begun; that the tool set changes, in what the probe lists and not in its own word alone; each of these after each of the three ways, the five pairs the runs here used among the nine; with no stream held, each refusal once more, after one way each. It also holds that the probe's log, which is the record of these runs, marks as many answers with each refusal as the check met, each with the refusal of the control then running, has a line for each request, and has a `serving-again` within about half a second of each control's end. It does not hold two controls at once, but that one case, nor which answer each mark is on. This client's shape is its user-agent and protocol headers, a number for the id of a `tools/list` and a `tools/call`, and a string for a listen's and a `server/discover`'s. The self-check's header names what it leaves unheld. `reset` is held as an error at the reader, which a body cut short gives too: that it is a reset at TCP was seen by hand, with Bun 1.4.3 on macOS.
- What the probe's refusals copy of the brain is the status and the body of a single request, a listen and a notification, for a caller that presents a key. Nothing holds the copies to the brain's code. The brain's headers are not copied, nor what it answers a batch or a GET, which this client did not send. A caller with a token whose subject the registry has revoked is answered as a revoked key is, which is the shape run here. What the probe cannot stand in for is a 401 with a challenge, which the brain gives at its public origin to a caller with nothing, and to one whose token it refuses, a lapsed token among them: no session here held a credential, so none could be refused that way.
- Thirty-three sessions: thirteen in the first table, of which three controls and the nine ends were one batch and the first control was run alone before it; fifteen in the second; the five after. All headless, all on 2.1.331, one after another, the last three on a probe started afresh two hours after the rest, on loopback with no proxy between: whether a reset at the MCP server reaches a client through the stack's proxy as a reset was not run.
- One control session's first turn failed before its tool call, the headless client answering "Credit balance is too low". Its stream had opened; the end, the reopening 6.0 seconds on, the list and the second turn were as in the other three.
- Each refusal in the second table lasted 40 seconds, longer than the client's three attempts. The last of the five sessions has one shorter than them: an attempt that is refused, and a later one that opens.
- Not measured: an interactive session; what the `/mcp` panel shows of a server whose stream the client has stopped asking for; what starts a stopped client again short of a new session; a stream ended in the middle of a turn, or within 10 seconds of its opening; a refusal that never ends, beyond the 50 seconds one session was watched under a refusal of 90; a new session whose first listen is refused; a 401, which a caller meets when its token is refused, and a sign-in again after a grant is revoked, which need the authorization server (both run since: the next section); and any other client.

## A token refused, and a sign-in again, measured 2026-12-03 (SMD-4493)

A dated addition, for the measurement set before SMD-4493's fourth PR (`docs/mcp-listen-streams.md`, decision 5 of "A stream whose client or key is gone"). The gate above ran on a probe with no credentials, so no session of it could be refused as a token is: a 401 with a challenge. This records what Claude Code 2.1.335 on macOS does when its token is refused after its grant is revoked, and what a sign-in again does for a session that is running. The gate was on 2.1.331.

Eight scenes, each run once, the seventh running past midnight into 2026-12-04 and the eighth on that day, on six bring-ups of a scratch stack: one for the first scene, one ten hours later for the second and third, one half an hour after the third for the fourth, one an hour after that for the fifth and sixth, one seven and a half hours after the sixth for the seventh, and one three hours after the seventh for the eighth. Each stack had the authorization server (the `auth` profile) at main's `58b3e21e`, with one change to its copy of that server, without which this client cannot sign in (below). Each was reached through its proxy on loopback, its MCP server holding streams by the suite's own switch. The client was headless, from a configuration directory of its own, signed in to the stack by OAuth. In the first four scenes and the seventh it was sent no turn, so it called no model and no tool. In the fifth, sixth and eighth it was sent turns, on the model `haiku`, each asking for one call of the brain's `brain_info`, with no other tool allowed it.

Times are UTC. "By" says whose clock and record a row is from: the MCP server's log, the proxy's log, the client's own debug log, or the script that ran the scene. A revocation on the admin listener is by the script, which took its time inside the MCP server's container as the request returned. A token's lapse is reckoned from the proxy's time for its issue, cut to the second, and no token's own expiry was read: such a time is good to about a second. Where the proxy is named, its record was of the token endpoint, and, from the second scene on, of the revocation endpoint under it too.

### The grant revoked, the token lapsed, the stream ended

| When | By | What |
| --- | --- | --- |
| 03:51:50.6 | proxy | The sign-in's token is issued. It is good for 10 minutes. |
| 03:51:51.9 | server | Session A: a `server/discover`, a `subscriptions/listen`, which is held, and a `tools/list`, each answered 200. |
| 03:52:07.0 | script | Its grant is revoked on the authorization server's admin listener, as the operator GUI's page of grants revokes one: 204, and no grant is listed after. |
| to 04:03:12 | server, proxy | The stream stays open. The client sends nothing, at `/mcp` or at the token endpoint. Its token lapses at 04:01:50, reckoned from its issue. |
| 04:03:12.1 | server | An operator's order on the stream's name (`end_listen_streams`). |
| 04:03:43.1 | server | The MCP server's pass ends the stream, `ordered`, 711.3 seconds after it opened. |
| 04:03:43.1 | client | "subscriptions/listen closed gracefully (server shutdown); re-listening after the redeploy grace window". |
| 04:03:49.1 | client | 6.0 seconds on: "Token expires in -119s, attempting proactive refresh". |
| 04:03:49.2 | proxy | Its refresh token at the token endpoint: 400, which the client logs as `invalid_grant`. It clears the tokens it has stored for the server. |
| 04:03:49.3 | server | A `subscriptions/listen`: 401. A request with no method in the server's log follows it, answered 200. |
| 04:03:51.4 | server | A second listen: 401. |
| 04:03:55.4 | server | A third: 401. |
| to 04:09:16 | server, proxy | Nothing more from it, for 5 minutes 21 seconds. |
| 04:09:17.6 | script | A sign-in again, by another process of the same client from the same configuration directory (`claude mcp login`): the code is handed to the client's listener, and the client says it is authenticated. |
| 04:12:24.4 | server | Session B, a new process: a `server/discover`, a `subscriptions/listen`, which is held, and a `tools/list`, each answered 200. Its stream is held until it leaves, 59.6 seconds on. |
| to 04:13:37 | server, client | Session A has sent nothing since the sign-in, in the 4 minutes 20 seconds to its end. |

The three listens were 6.2, 8.3 and 12.3 seconds after the end as the server logged it. The client logged each as "re-open attempt" 1, 2 and 3, "failed: Unauthorized", and with each "HTTP connection dropped". At its end it logged "HTTP connection closed after 1305s (with errors)".

What the stack answers a token it refuses, and a request with no credential. Each is one request made by hand at the start of the second scene, the first under a made-up token:

```text
HTTP/1.1 401 Unauthorized
Www-Authenticate: Bearer resource_metadata="http://127.0.0.1:18493/.well-known/oauth-protected-resource/mcp", error="invalid_token", error_description="the token is not valid here; refresh it or sign in again"

{"jsonrpc":"2.0","error":{"code":-32001,"message":"Unauthorized: the OAuth token is not valid here; refresh it or sign in again."},"id":1}
```

```text
HTTP/1.1 401 Unauthorized
Www-Authenticate: Bearer resource_metadata="http://127.0.0.1:18493/.well-known/oauth-protected-resource/mcp"

{"jsonrpc":"2.0","error":{"code":-32001,"message":"Unauthorized: missing or invalid authentication."},"id":1}
```

By the client's log session A's first listen went under the lapsed token, and its second and third with no token in its store. So by the code the first was answered as a refused token is, and the two after as a request with no credential is. The MCP server's log has each of the three as a 401, `UNAUTHORIZED`, and the headers each was answered with were not kept.

### A sign-in again from another process, completed at once, the session running

| When | By | What |
| --- | --- | --- |
| 13:55:16.6 | proxy | A sign-in's token is issued: the first grant. |
| 13:55:18.5 | server | Session S1: a `server/discover`, a `subscriptions/listen`, which is held, and a `tools/list`, each answered 200. Its log: "Expires in: 598s". |
| 13:59:38.5 | server | The second process, before it signs in: a `server/discover`, a listen and a `tools/list` under the stored token, each answered 200, its stream closed 55 ms on. They are read as its `claude mcp get`, which the script runs before `claude mcp login`: where the login ran alone, in the fourth and fifth scenes, the server saw none of the three. |
| 13:59:39.4 | proxy | Two requests at `/auth/token/revocation`, 13 ms apart: 200, then 400. The sign-in's pages are not yet opened: the script first asks for one at 13:59:39.6. |
| 13:59:39.8 | proxy | A token is issued: the second grant. The list of grants had one grant before, made at 13:55:16, and has one after, another, made at 13:59:39. |
| to 14:00:35 | server, proxy | S1's stream stays open, and S1 sends nothing. |
| 14:00:35.5 | server | An operator's order on the name, 5 minutes 19 seconds after the first token's issue. That token is good for 4 minutes 41 seconds more. |
| 14:00:57.6 | server | The pass ends S1's stream, `ordered`, 339.2 seconds after it opened. The time is reckoned from the stream's opening and how long the server says it was held: the server's line for the end was kept to the second. |
| 14:01:03.8 | client | 6.1 seconds on: "Returning tokens", "Expires in: 516s". That is the second sign-in's token: the first had 252 seconds left. No request at the token endpoint. |
| 14:01:04.0 | server | S1's listen: 200, and held. Its log: "Re-opened subscriptions/listen stream (attempt 1)". A `tools/list` follows, answered 200. |
| to 14:13:44 | server | That stream stays open 760.8 seconds, past its token's lapse at 14:09:39, reckoned from its issue. |
| 14:12:32.6 | client | Session S2, a new process: "Token expires in -173s, attempting proactive refresh". |
| 14:12:32.7 | proxy | Its refresh token at the token endpoint: 200. Its log: "Token refresh successful". Its `server/discover`, its listen, which is held, and its `tools/list` are each answered 200. |
| 14:13:44.0 | proxy | `claude mcp logout`: two requests at `/auth/token/revocation`, 200, then 400. No grant is listed after. |

Two more orders were made, 6 and 10 minutes after the first, to end S1's stream again once each token had lapsed. Both were refused: an order on one name is refused within 20 minutes of the last. So an order ended a stream of S1's once. S1's next stream ended in the second after the sign-out, which is also when the scene stopped S1: which of the two ended it is not told apart.

### The control: a good grant, the token lapsed, the stream ended

The first scene with the grant left good, on another bring-up ten hours later. It met no 401.

| When | By | What |
| --- | --- | --- |
| 14:14:46.9 | proxy | A sign-in's token is issued. |
| 14:14:48.2 | server | Session S3: a `server/discover`, a `subscriptions/listen`, which is held, and a `tools/list`, each answered 200. |
| to 14:26:09 | server, proxy | The stream stays open, and S3 sends nothing. Its token lapses at 14:24:46, reckoned from its issue. |
| 14:26:09.0 | server | An operator's order on the name. |
| 14:26:57.4 | server | The pass ends the stream, `ordered`, 729.2 seconds after it opened. |
| 14:27:03.5 | client | 6.1 seconds on: "Token expires in -137s, attempting proactive refresh". |
| 14:27:03.5 | proxy | Its refresh token at the token endpoint: 200. Its log: "Token refresh successful". |
| 14:27:03.9 | server | Its listen: 200, and held, 6.5 seconds after the end. Its log: "Re-opened subscriptions/listen stream (attempt 1)". A `tools/list` follows, answered 200. |
| 14:28:18.8 | proxy | `claude mcp logout` from another process: two requests at `/auth/token/revocation`, 200, then 400. |
| 14:28:24 | script | S3's stream is still open, and its log has no line since. The scene then stopped S3. |

### A sign-in again that takes a person's time, the session running

The second scene again, but the sign-in's pages were left unopened for 2 minutes 30 seconds after the client printed its address, and the session's stream was ended in that time.

| When | By | What |
| --- | --- | --- |
| 15:02:57.8 | proxy | A sign-in's token is issued: the first grant. |
| 15:02:59.7 | server | Session S4: a `server/discover`, a `subscriptions/listen`, which is held, and a `tools/list`, each answered 200. |
| 15:03:59.9 | proxy | A second process starts `claude mcp login`: two requests at `/auth/token/revocation`, 11 ms apart, 200, then 400. No grant is listed after. |
| 15:04:00 | script | The client has printed its authorization address. Its pages are left unopened. |
| 15:04:08.3 | server | An operator's order on the name. S4's stream was open until then. |
| 15:04:09.6 | server | The pass ends S4's stream, `ordered`, 69.9 seconds after it opened. |
| 15:04:15.6 | client | 6.0 seconds on: "No access token in storage". |
| 15:04:15.6 | server | S4's listen: 401. A request with no method in the server's log follows it, answered 200. |
| 15:04:17.7 | server | A second listen: 401. |
| 15:04:21.7 | server | A third: 401. Its log: "subscriptions/listen re-open attempt 3 failed: Unauthorized". |
| 15:06:30.6 | proxy | The pages are completed, and a token is issued: the second grant. |
| 15:08:35.5 | server | Session S5, a new process: a `server/discover`, a listen, which is held, and a `tools/list`, each answered 200. Its log: "Expires in: 475s", which is the second sign-in's token. |
| to 15:09:46 | server, proxy | S4 has sent nothing since its third listen: 2 minutes 9 seconds to the token's issue, and 3 minutes 16 seconds after it. |
| 15:09:46.6 | proxy | `claude mcp logout`: two requests at `/auth/token/revocation`, 200, then 400. |

S4's three listens were 6.0, 8.1 and 12.2 seconds after the end as the server logged it.

### Tool calls through a sign-in again that takes time

The fourth scene again, with turns. Session C1.

| When | By | What |
| --- | --- | --- |
| 16:05:57.9 | proxy | A sign-in's token is issued: the first grant. |
| 16:06:00.0 | server | Session C1: a `server/discover`, a `subscriptions/listen`, which is held, and a `tools/list`, each answered 200. |
| 16:06:13.7 | server | Turn 1, a control: its `tools/call` is answered 200. |
| 16:06:19.7 | proxy | A second process starts `claude mcp login`: two requests at `/auth/token/revocation`, 200, then 400. No grant is listed after. Its pages are left unopened. |
| 16:06:28.2 | server | An operator's order on the name. |
| 16:06:53.1 | server | The pass ends C1's stream, `ordered`, 53.1 seconds after it opened. |
| 16:06:59.1 | server | C1's listen: 401. Its log before it: "No access token in storage". |
| 16:07:01.2 | server | A second: 401. |
| 16:07:05.2 | server | A third: 401. |
| 16:07:43.8 | server | Turn 2: its `tools/call` is answered 401. The tool's result as the model was given it: `MCP server "scratch" needs you to sign in again (run /mcp to re-authenticate)`. C1's log: "Tool call returned 401 Unauthorized - token may have expired". |
| 16:08:50.6 | proxy | The pages are completed, and a token is issued: the second grant. |
| 16:08:52.9 | server | Turn 3, 2.3 seconds on: its `tools/call` is answered 200. C1's log: "Returning tokens", "Expires in: 597s". |
| 16:09:40.2 | server | Turn 4: its `tools/call` is answered 200. |
| to 16:09:51 | server | C1 has sent no listen since its third: none in the 61 seconds after the second token's issue. |
| 16:09:51.6 | proxy | `claude mcp logout`: two requests at `/auth/token/revocation`, 200, then 400. |

C1's three listens were 6.0, 8.1 and 12.1 seconds after the end as the server logged it.

### Tool calls through a revocation on the page of grants

The first scene again, with turns. Session C2.

| When | By | What |
| --- | --- | --- |
| 16:10:04.5 | proxy | A sign-in's token is issued. |
| 16:10:05.8 | server | Session C2: a `server/discover`, a `subscriptions/listen`, which is held, and a `tools/list`, each answered 200. |
| 16:10:19.9 | server | Turn 1, a control: its `tools/call` is answered 200. |
| 16:10:26.5 | script | Its grant is revoked on the authorization server's admin listener: 204, and no grant is listed after. |
| 16:10:29.6 | server | Turn 2, 3.1 seconds on: its `tools/call` is answered 200, under the revoked grant's token. |
| to 16:26:56 | server, proxy | The stream stays open, and C2 sends nothing. Its token lapses at 16:20:04, reckoned from its issue. |
| 16:26:56.5 | server | An operator's order on the name. |
| 16:27:53.1 | server | The pass ends C2's stream, `ordered`, 1,067.3 seconds after it opened. |
| 16:27:59.1 | client | 6.0 seconds on: "Token expires in -475s, attempting proactive refresh". |
| 16:27:59.1 | proxy | Its refresh token at the token endpoint: 400. It clears the tokens it has stored. |
| 16:27:59.5 | client | "subscriptions/listen re-open attempt 1 failed: Unauthorized". |
| 16:28:01.5 | server | A second listen: 401. |
| 16:28:05.5 | server | A third: 401. |
| 16:28:22.2 | server | Turn 3: its `tools/call` is answered 401, and the model is given the same words to sign in again. |
| 16:28:29.8 | proxy | A sign-in again by another process: a token is issued. |
| 16:28:32.1 | server | Turn 4, 2.3 seconds on: its `tools/call` is answered 401. C2's log: "No access token in storage". |
| 16:29:19.1 | server | Turn 5, 49.3 seconds after the token: its `tools/call` is answered 200. C2's log: "Returning tokens", "Expires in: 550s". |
| to 16:29:30 | server | C2 has sent no listen since its third: none in the 60 seconds after the new token's issue. |
| 16:29:30.2 | proxy | `claude mcp logout`: two requests at `/auth/token/revocation`, 200, then 400. |

The server's line for the first of C2's three refused listens was not kept: the script read the log and moved its mark in two steps, and the line fell between them. The second and third were 8.4 and 12.4 seconds after the end.

### The rule as decided: an end 10 minutes after a sign-in again, and after a plain sign-out

The seventh scene, run on the fifth review, after the maintainer's answers: a signed-out grant's streams are to be ended once its 10 minutes are up. One session, S7, sent no turn, through two ends, an operator's order standing in for the pass each time.

| When | By | What |
| --- | --- | --- |
| 23:58:56.9 | proxy | A sign-in's token is issued: the first grant. |
| 23:58:58.2 | server | Session S7: a `server/discover`, a `subscriptions/listen`, which is held, and a `tools/list`, each answered 200. |
| 23:59:59.1 | proxy | A second process's `claude mcp login`: two requests at `/auth/token/revocation`, 200, then 400. |
| 23:59:59.5 | proxy | The script completes the sign-in's pages at once, and a token is issued: the second grant. One grant is listed after, and not the one listed before. |
| to 00:10:31 | server, proxy | S7's stream stays open, and S7 sends nothing. Both tokens lapse, the first at 00:08:56 and the second at 00:09:59, each reckoned from its issue. |
| 00:10:31.1 | server | An operator's order on the name, 10 minutes 32 seconds after the revocation. |
| 00:11:03.2 | server | The pass ends S7's stream, `ordered`, 725.0 seconds after it opened. |
| 00:11:09.2 | client | 6.0 seconds on: "Token expires in -70s, attempting proactive refresh". That is the second sign-in's token, read from the store. |
| 00:11:09.2 | proxy | S7's refresh at the token endpoint: 200. Its log: "Token refresh successful". |
| 00:11:09.5 | server | S7's listen: 200, and held, 6.3 seconds after the end. Its log: "Re-opened subscriptions/listen stream (attempt 1)". A `tools/list` follows, answered 200. |
| 00:12:14.0 | proxy | `claude mcp logout` from another process: two requests at `/auth/token/revocation`, 200, then 400. No grant is listed after, and no sign-in follows. |
| to 00:31:15 | server, proxy | S7's stream stays open, and S7 sends nothing. |
| 00:31:15.5 | server | A second order on the name. |
| 00:32:03.3 | server | The pass ends S7's stream, `ordered`, 1,253.8 seconds after it opened and 19 minutes 49 seconds after the sign-out. |
| 00:32:09.3 | server | S7's listen: 401. Its log before it: "No token data found". A request with no method in the server's log follows it, answered 200. |
| 00:32:11.4 | server | A second listen: 401. |
| 00:32:15.4 | server | A third: 401. Its log: "subscriptions/listen re-open attempt 3 failed: Authentication required; client registration is deferred until the user authenticates". |
| to 00:32:58 | server, client | Nothing more from S7 in the 43 seconds to its stop by the scene. |

S7's listens after the second end were 6.0, 8.1 and 12.2 seconds after it as the server logged it. Its first end came 11 minutes 4 seconds after the revocation, where the rule gives 10 minutes and the pass's minute; its second came when the order could next be made, 20 minutes after the first, and not at the rule's 10.

### A listen refused under a good token

The eighth scene, run on the sixth review. Nothing yet refuses a listed grant's listen (as it stood when the scene was run: SMD-4493's PR 4c-1 and PR 4c-2 have built it since), but a caller past its 32 streams is refused today in the shape that refusal is to take: HTTP 200 with a JSON-RPC error. So a script signed in as the same client, with a grant of its own, held the name's places. Session C8, with turns.

| When | By | What |
| --- | --- | --- |
| 03:42:07.4 | server | Session C8, under a token just issued: a `server/discover`, a `subscriptions/listen`, which is held, and a `tools/list`, each answered 200. |
| 03:42:19.9 | server | Turn 1, a control: its `tools/call` is answered 200. |
| 03:42:24.6 | script | The script is signed in as the same client and holds 31 streams: the name holds 32. |
| 03:42:32.7 | server | An operator's order on the name. |
| 03:43:26.8 | server | The pass ends all 32, `ordered`, C8's 79.3 seconds after it opened. |
| 03:43:26.9 | script | The script holds 32 streams again, 85 ms after its first ended. |
| 03:43:32.8 | client | C8, 6.0 seconds on: "Returning tokens", "Expires in: 513s", and "subscriptions/listen re-open attempt 1 failed: Subscription limit reached: this caller holds as many listen streams as one caller may". |
| 03:43:34.8 | server | C8's second listen: 200, refused, `LISTEN_CALLER_FULL`. |
| 03:43:38.8 | server | Its third: the same. |
| 03:44:05.5 | server | Turn 2: C8's `tools/call` is answered 200. Its status for the server as the turn began: `connected`. |
| 03:44:09.7 | server | Session S9, a new process, no turn: its `server/discover` is answered 200, its first listen refused, `LISTEN_CALLER_FULL`, and its `tools/list` answered 200. |
| 03:44:10.7 | server | S9's listen again: refused. And at 03:44:12.7 and 03:44:16.8: refused. Its log has those three as re-open attempts 1, 2 and 3. |
| to 03:44:49 | server, client | Nothing more from S9 in the 32 seconds to its end. |
| 03:44:54.6 | server | The script leaves: its 32 streams end, and the name holds none. |
| 03:45:59.7 | server | Turn 3: C8's `tools/call` is answered 200. |
| to 03:46:06 | server | C8 has sent no listen since its third: none in the 71 seconds the places were free. |

C8's three listens were 6.0, 8.0 and 12.0 seconds after the end, the first by its own log, and S9's three after its first 1.0, 3.0 and 7.0 seconds after it. The server's line for C8's first refused listen was not kept: the scene's log took the first 14 of that step's 65 lines.

### What the eight show

Of this client in these runs, each scene once and headless. A bullet names the sessions it is of:

- **A listen refused under a good token, in the shape the decision's refusal is to take, was an attempt used up** (C8). The real client, its token good for 8 minutes more and sent with no refresh, had three listens refused at its caller's bound, 6.0, 8.0 and 12.0 seconds after the end, and sent none after. Its call 27 seconds on was served, and it gave the server as `connected`. With the places free again it asked for no stream in 71 seconds, a served call among them. That is the gate's result, which was of a probe with no credential at 2.1.331.
- **A new session whose first listen was refused asked three times more and stopped** (S9). It listed its tools, and sent no listen after the fourth in the 32 seconds to its end.
- **A 401 is an attempt used up, as the gate's refusals were** (session A; S4; S7; and, with turns, C1 and C2, on the same timing). Three listens, the first begun 6.0 seconds after the client read the end, the timing the gate found after a closing frame. They reached the server 6.2, 8.3 and 12.3 seconds after the end for A, whose refresh before them took 0.2 of a second, and 6.0, 8.1 and 12.2 seconds after it for S4. Then none.
- **It tries its refresh token on its own clock, not in answer to a 401.** Each time a session had a request to send and found its token lapsed, it asked the token endpoint first: refused under a revoked grant (session A, C2), served under a good one (S2 as it started, S3 before it reopened). What it does with a 401 for a token it holds to be good was not seen.
- **With the refresh refused it holds nothing** (session A; C2). Each cleared its stored tokens. After each 401, A, S4, C1 and C2 each built an authorization URL and, headless, opened nothing: "Redirection handling is disabled, skipping redirect".
- **It did not refresh while it was idle** (A, S1, S3, C2). Each had a stream that outlived the token it was opened under, by 113 seconds, by 4 minutes 6 seconds, by 131 seconds and by 7 minutes 49 seconds, and asked for no token until it had a request to send. Between the revocation of its grant and the order, 11 minutes 5 seconds for A and 16 minutes 30 seconds for C2, nothing of the client's ended its stream.
- **A session read the store when it next had a request to send** (S1, S4, S7, and each session as it started). S1 reopened under a token another process had stored 84 seconds before, with no refresh of its own, while the token it had started under was still good. S4 found the store empty, another process having begun a sign-in, and sent its listens with nothing. S7 read from it a token another process had stored and that had since lapsed, and the refresh token to renew it by.
- **`claude mcp login` signs out before it signs in** (the second, fourth, fifth and seventh scenes). Run while signed in, it sent its two requests to the revocation endpoint before its pages were opened, 0.2 of a second before the script asked for the first page in the second scene, 0.3 of a second before in the seventh, and 2 minutes 31 seconds before in the fourth and in the fifth. The earlier grant was gone when the grants were next read. Until the sign-in was completed a session of the install found no token in the store (S4, C1); in the second and seventh scenes nothing read the store in that half-second.
- **A stream ended 10 minutes after another process's sign-in again came back by a refresh under that process's refresh token** (S7). Both tokens had lapsed. S7 read the second sign-in's from the store, found it lapsed, and refreshed, which was served. That the refresh token was the one the other process had stored is inferred, no request's body being kept: the token found lapsed was the second sign-in's by its expiry, and a refresh under the first grant's token is refused, as in the first and sixth scenes. Its stream was open again 6.3 seconds after the end, and it listed. One reopening.
- **After a plain sign-out a session kept its stream, and at the stream's end held no token** (S7). The stream stayed open 19 minutes 49 seconds after another process signed out, until an order's pass ended it. S7 then found no token, sent three listens, each answered 401, and nothing in the 43 seconds after.
- **What a sign-in again costs a running session depended on which came first.** S1's stream was ended 78 seconds after the new token was stored, and it cost S1 one reopening. S4's was ended 10 seconds after the revocation and before the new token: three 401s, and then nothing, with the sign-in completed 2 minutes 9 seconds after its last attempt and S4 watched 3 minutes 16 seconds more.
- **A stopped session made no request, so the sign-in again did not reach it** (A; S4). Session A asked for nothing in the 4 minutes 20 seconds it was watched after the other process signed in, and S4 in its 3 minutes 16 seconds. A new session had its stream at once, each time.
- **A stopped session's tool call was refused, and the model was told to sign in** (C1 turn 2; C2 turn 3). The session held no token, the call was answered 401, and the tool's result to the model was `MCP server "scratch" needs you to sign in again (run /mcp to re-authenticate)`. Headless, nothing more followed.
- **Once another process had signed in again, the stopped session's calls were served** (C1 turns 3 and 4; C2 turn 5). C1's call, 2.3 seconds after the new token, was served. C2's call, 2.3 seconds after its scene's new token, was refused, the session finding no token in the store, and its next, 49.3 seconds after, was served. C2 had cleared the store itself half a minute before the sign-in and had read it 10 seconds before the refused call, where C1 had last read it 69 seconds before: which of those made the difference is not told apart, nor whether the client keeps what it read of the store for some seconds. (Since, in the section below, at 2.1.345 and 2.1.346: this held of each session whose refused call had found the store empty. The question this bullet leaves open, what made the difference, is narrowed there: a call sent 7 to 10 seconds after the session's own last read of the store was refused, and one sent 47 seconds or more after it was served, whatever the time since the new token. It did not hold of three sessions whose call met a refused refresh (the client's request for a new token, refused because its grant has ended) with its token lapsed, an order of events that no scene here had: those answered their own calls from then on, and sent the server nothing.)
- **The stream did not come back with the calls** (C1, C2). Neither sent a listen after its third: C1 in the 61 seconds after the new token, two served calls among them, and C2 in its 60, one served call among them. C1 was not stopped when its scene ended: it sent no listen in the 21 minutes 47 seconds from that token to its end, and no request of any kind in the 20 minutes 58 seconds after its last call, the last 67 seconds of that by its own log alone. Calls served and no stream is what the gate found of a stopped client. The client gives its status for the server as each turn begins, so it shows the call before. It was `connected` at the turn whose call was first refused, for C1 and C2 alike, three refused listens behind it; `needs-auth` at the turn after a refused call, whether that turn's own call was then served (C1 turn 3, C2 turn 5) or refused (C2 turn 4); and `connected` again at C1's last.
- **A call under the token of a revoked grant was served** (C2 turn 2, 3.1 seconds after the revocation). The MCP server had traded that token before the revocation, and keeps a trade until 5 seconds before the token's expiry (`mcp-server/exchange.ts`), so the authorization server was asked nothing. A trade made after a revocation was not run: by the code it is served too, the authorization server checking the token and not its grant. (Run since, and served: the second scene of the section below.)
- **This client's sign-in again is a sign-out of its earlier grant.** `claude mcp login`, while signed in, and `claude mcp logout` each sent two requests to the revocation endpoint, answered 200 and 400: ten times over the first seven scenes, four sign-ins again and six sign-outs; the eighth's record did not cover that endpoint. The grants were read from the admin listener after six of the ten, the four sign-ins again and the second and seventh scenes' sign-outs, and the grant was gone each time. By the library's code (`oidc-provider`, `lib/actions/revocation.js`, `lib/shared/reject_structured_tokens.js`) a refresh token's revocation is served and ends its grant, and the revocation of an access token in this stack's format is refused. Which request carried which was not read.
- **An operator's order ended the real client's stream as the frame written by hand did in the gate** (A, S1, S3, S4, C1, C2, C8, and S7 twice). Each read the end as a graceful close, in the words quoted in the first table, and began 6.0 to 6.1 seconds on. S1, and S3 and S7 once the refresh of each was served, had their streams open again 6.3, 6.5 and 6.3 seconds after the end, and listed. The frame itself was not captured.

### On main as it is, this client cannot sign in

Claude Code names itself by a client metadata document, `https://claude.ai/oauth/claude-code-client-metadata`, whose redirect addresses are `http://localhost/callback` and `http://127.0.0.1/callback`, with no `application_type`. It sends `http://localhost:<a port>/callback`. The library lets a loopback redirect differ in its port only for a client whose `application_type` is `native` (`lib/models/client.js`), and takes a client that names none as `web`.

Kept, 13:51:00, on the second bring-up, before the scratch change was put in and its authorization server built again: the client's own authorization URL, fetched once, was answered 400, `{"error":"invalid_redirect_uri","error_description":"redirect_uri did not match any of the client's registered redirect_uris"}`.

The scenes ran on a copy of `deploy/auth/server.ts` with one change, in the validator of a client's metadata: a client whose id is an `https://` address and all of whose redirect addresses are `http://` on `localhost`, `127.0.0.1` or `[::1]` is marked `native`. That change is not in the repository, and nothing here decides whether the brain should admit this client. `deploy/README.md` says that claude.ai and Claude Code register themselves with the authorization server. This client, at this version, made no request at the registration endpoint from the second scene on, where the record covered it: it named itself by its document, and is refused as above. SMD-4813 has it.

### How, and what is thin

- **Calls: three sessions, twelve turns, one tool.** The first four scenes sent no turn, by the author's choice, so as to call no model unasked. It was not for want of a credential: run from the configuration directory, the client's own status says it is signed in. The fifth, sixth and eighth sent turns on the maintainer's word, on `haiku`, at a cost of 3.6 cents as the client gives it. The gate's "on its old list" was not tried: no scene changed the brain's tools. What the stopped session's call does in an interactive session, where the client could open a sign-in, was not run.
- **Not comparable with the gate: runs and version.** Each scene once and one session for each role, where the gate ran three sessions a row; 2.1.335 where the gate ran 2.1.331.
- **C1 ran on through the sixth scene.** The script closed each tool-call session's input and did not stop it, and neither C1 nor C2 ended at that: both were stopped by hand 68 seconds after the sixth scene's end. The sessions of the first four scenes that ended when their input closed had been sent no turn. So through the sixth scene a second session of the install was alive, stopped and idle, on the same token store as C2. It sent no request. Whether its being there bears on C2's refused call 2.3 seconds after the new token, where C1's own was served, is not told apart.
- **The first scene's "sign-in" was probably a sign-in again.** A trial session had signed in minutes before, and the scene's own record did not cover the revocation endpoint.
- **Six bring-ups, not one stack.** Each was taken down before the next. The control is the first scene with the grant left good, ten hours later: it says a lapsed token alone does not bring the three 401s, and says nothing of what a 401 does under a good grant.
- **The fourth scene's 2 minutes 30 seconds is a script's wait,** standing for a person at a browser, and the order was made 8 seconds into it. As the rule stood when the scene was run, the pass would end such a stream within its minute. By the maintainer's answer since, a signed-out grant's streams are left for 10 minutes (`docs/mcp-listen-streams.md`, decision 5).
- **Which process sent a request is read from the sessions' own logs.** The server's and the proxy's records name no process, and are kept as the lines the scripts drew from them, not whole.
- The sign-ins were completed by a script over HTTP, which posted the operator's password and the consent to the authorization server's own pages and handed the code to the client's own listener. No browser was used. The client's side was its own: its `claude mcp login`, its listener, its token store.
- Each stream was ended by an operator's order, since nothing yet ends the streams of a revoked grant. The fourth PR's own refusal of a listen, of a listed grant, is not built. (Built since: the refusal in SMD-4493's PR 4c-1, under the code -32001 where the eighth scene's was the bound's -32603, and the ending of an ended grant's streams in its PR 4c-2: `docs/mcp-listen-streams.md`, decision 5. The real client has met both since, at 2.1.345 and 2.1.346: the section below.) Its shape was run in the eighth scene, as the refusal a caller meets at its bound, with a script holding the name's places.
- In the first scene the proxy's record was of the token endpoint and not of the revocation endpoint, so "sends nothing" there is of `/mcp` and the token endpoint. The four requests at `/mcp` as the second sign-in began, a `server/discover` answered 401 and three with no method answered 200, are read as the sign-in process's own: session A's log has no line then. The proxy's line for that sign-in's token was not kept.
- Headless. Not run: an interactive session, what its `/mcp` panel shows or offers after the 401, and a sign-in again from inside the session that was stopped.
- Not run: a session whose stream is ended after its grant is revoked on the page of grants and before any sign-in again, its token still good and in the store, with the decision's own refusal: the eighth scene has the client's side of it, at the bound, and the rest is the MCP server's side's to run; a sign-in again left open past the 10 minutes, with the end coming then (the fourth scene's came 10 seconds in); what starts a stopped session's stream again short of a new session; a tool call after a plain sign-out, with no sign-in begun (S7 was sent no turn, and C1 and C2, which ran on past the fifth and sixth scenes' sign-outs, were sent none after); a tunnel; any other client. (Run since, in the section below, at 2.1.345: the first of these, with the decision's own refusal, and the second, the sign-in left open 13 minutes.)
- The scripts that ran the scenes are not in the repository. To repeat one: a scratch stack with the `auth` profile and the change above; `claude mcp add --transport http` and `claude mcp login --no-browser` under a pseudo-terminal, from a configuration directory of its own (`CLAUDE_CONFIG_DIR`); the sign-in's two pages completed over HTTP; a session started headless with its input held open and no turn sent (for the fifth and sixth, turns written to that input, on `haiku`, with no built-in tool and the one tool of the brain allowed), its debug log kept (`--debug-file`); the grant revoked at the admin listener's `POST /grants/<id>/revoke`; the stream ended with `end_listen_streams`.

## A listed grant's listen refused, and the pass's own ends, measured 2026-12-11 (SMD-4493)

A dated addition, SMD-4493's PR 4c-3: the runs with the real client that decision 5 left to the MCP server's side (`docs/mcp-listen-streams.md`, "A stream whose client or key is gone"). The section above ran before that decision was built: each end there was an operator's order standing for the pass, and the one listen refused under a good token was refused at its caller's bound. Here the decision is built, and nothing stands for it: the MCP server's own pass asks the authorization server which grants are listed, ends their streams, and the server refuses a listen under one, HTTP 200 with the JSON-RPC code -32001. A grant is *listed* once it is on the authorization server's list of ended grants. The *pass* is the MCP server's round, once a minute while it holds a stream, in which it asks that. The client's *store* is where an install keeps its tokens, one store for all its sessions. And *the refused refresh*, in what follows, is the client's request for a new token, refused because its grant has ended. This records what Claude Code on macOS does with the pass's end of a stream and with the refusal of a listen, headless: at 2.1.345, and, in four scenes run on this piece's first two reviews, at 2.1.346, to which the client had updated itself. The section above was at 2.1.335.

Nine scenes and a control, each run once and the fourth twice, on five bring-ups of a scratch stack whose servers' files are those of main's `ea9a5a49`, but for the authorization server that the fourth scene begins with. Each stack had the authorization server (the `auth` profile) and was reached through its proxy on loopback, its MCP server holding streams by the suite's own switch (the way its tests turn streams on: no setting does), but in the eighth scene, where it held none. They are given here by what they are of; they ran in another order, which "How, and what is thin" has. Two changes were made to each stack's copy of `deploy/auth/server.ts`: the one of the section above, without which this client could not sign in at 2.1.335, and one log line at the token exchange, which says what the traded token says of its grant and changes no answer. Podman's time for that line is when the token was traded. The client was headless, from the configuration directory of the section above, signed in to the stack by OAuth, its sign-in's pages completed by a script. Sessions named C were sent turns, on the model `haiku`, each asking for one call of the brain's `brain_info`, with no other tool allowed them. Sessions named S were sent none. The number in a session's name is a label, and not its scene's: the fifth scene's session is C6, and the control's S5.

Times are UTC. "By" says whose clock and record a row is from: "server" is the MCP server's log, its request lines and its pass's lines; "auth" is the authorization server's own lines, each by the time podman gives it; "proxy" is the stack's proxy's record of the token and revocation endpoints; "client" is the session's own debug log; "session" is the session's own output, which has its status for the server as each turn begins and each tool's result as the model was given it; "script" is the script that ran the scene.

### The grant revoked on the page of grants, the token good

The first scene, and the second to run: decision 5's own case. Session C1, with turns.

| When | By | What |
| --- | --- | --- |
| 18:03:45.8 | proxy | The sign-in's token is issued. |
| 18:03:47.8 | auth, server | Session C1: its token is traded, naming its grant. A `server/discover`, a `tools/list`, a `subscriptions/listen` at 18:03:48.8, which is held, and a `tools/list`, each answered 200. |
| 18:04:00.5 | server | Turn 1, a control: its `tools/call` is answered 200. |
| 18:04:48.1 | auth | The operator revokes the grant on the admin listener, as the page of grants does, 62 seconds after the token's issue: "revoked on the operator's page of grants; listed as ended", with the grant's digest. |
| 18:05:11.4 | server | The pass, 23.3 seconds on. Its line names the grant by that digest, "1 listen stream ended for it", and the stream's end is `grant_ended`, 82.6 seconds after it opened. |
| 18:05:11.4 | client | "subscriptions/listen closed gracefully (server shutdown); re-listening after the redeploy grace window". |
| 18:05:17.4 | client, server | C1, 6.0 seconds on: "Returning tokens", "Expires in: 508s". Its listen is answered 200, refused, `LISTEN_GRANT_ENDED`, and it says: "subscriptions/listen re-open attempt 1 failed: Unauthorized: the sign-in this token was issued under has ended, so no listen stream is opened for it. Sign in again." |
| 18:05:19.4 | server | Its second listen: the same. |
| 18:05:23.5 | server | Its third: the same. |
| to 18:06:46 | server | No listen more, in the 83 seconds to its next call. |
| 18:06:46.8 | server, session, client | Turn 2: C1's `tools/call` is answered 200. Its status for the server as the turn began: `connected`. Its token: "Expires in: 418s". |
| 18:06:52.0 | server | Session S1b, a new process, no turn, under the same token: its `server/discover` and its `tools/list` are answered 200. |
| 18:06:53.1 | server | S1b's listen: refused, `LISTEN_GRANT_ENDED`. And at 18:06:55.1 and 18:06:59.1: refused. Its log has the three as re-open attempts 1, 2 and 3. |
| to 18:07:32 | server, client | Nothing more from S1b in the 33 seconds to its end. |
| to 18:14:07 | server | Nothing from C1 in the 7 minutes 21 seconds since its call. Its token lapsed at 18:13:46. |
| 18:14:07.9 | client | Turn 3: "Token expires in -23s, attempting proactive refresh". |
| 18:14:08.0 | proxy | Its request at the token endpoint: 400. The client: "Token refresh failed with invalid_grant: grant request is invalid", "No valid tokens in storage, clearing stored tokens". |
| 18:14:08.2 | server, client, session | Its `tools/call`: 401. The client: "Tool 'brain_info' returned 401; stored sign-in rejected, no refresh token — reconnecting and retrying once". A `server/discover`: 401. "Auth reconnect returned 'needs-auth'; the call is not retried". Twice in that it builds an authorization URL and opens nothing: "Redirection handling is disabled, skipping redirect". The tool's result to the model: `MCP server "scratch" needs you to sign in again (run /mcp to re-authenticate)`. Its status as the turn began: `connected`. |
| 18:14:46.5 | proxy | Another process signs in again: its token is issued. |
| 18:14:48.4 | client, session, server | Turn 4, 1.9 seconds on. C1's status for the server is `needs-auth`, and the client answers the call itself, in 15 ms: `MCP server "scratch" needs authentication`. No request reaches the server. |
| 18:15:56.4 | client, session, server | Turn 5, 69.8 seconds after the new token: the same, and no request. |
| 18:16:00.8 | auth, server | Session S1c, a new process, no turn: its token is traded, naming the new grant, and its listen, at 18:16:01.9, is held to its end. |
| 18:16:48.7 | proxy, auth | `claude mcp logout`: two requests at the revocation endpoint, 200 and 400, and the new grant is "ended by its client's sign-out; listed as ended from 2026-12-11T18:26:48.000Z". |

C1's three listens were 6.0, 8.0 and 12.0 seconds after the end, and S1b's three 1.0, 3.0 and 7.0 seconds after it connected. C1 sent no listen after its third: none in the 11 minutes 23 seconds to its end, at 18:16:46.

### A token traded after its grant was revoked

The second scene, and the first to run. The sixth scene of the section above had a call served under a revoked grant's token from a trade the MCP server had kept from before the revocation. Here the token is first traded after it. Session C2, with turns.

| When | By | What |
| --- | --- | --- |
| 18:01:08.5 | proxy | The sign-in's token is issued. No session is started: the authorization server has traded no token, and the MCP server has had no request under one. |
| 18:01:13.0 | auth | The operator revokes the grant, 4.5 seconds after the token's issue: "listed as ended", with its digest. |
| 18:01:14.2 | auth, server | Session C2 starts. Its token is traded, 1.1 seconds after the revocation: the authorization server's line for the trade has the revoked grant's digest and the token's time of issue. Its `server/discover` and its `tools/list` are answered 200. |
| 18:01:15.2 | server | Its `subscriptions/listen`, 2.2 seconds after the revocation: 200, and held. |
| 18:01:27.3 | server | Turn 1: its `tools/call` is answered 200, 14.3 seconds after the revocation. |
| 18:02:11.4 | server | The pass. Its line names the grant, "1 listen stream ended for it", and the stream's end is `grant_ended`, 56.2 seconds after it opened and 58.4 seconds after the revocation. |
| 18:02:17.4 | server | C2's listen, 6.0 seconds on: refused, `LISTEN_GRANT_ENDED`. And at 18:02:19.5 and 18:02:23.5: refused. Its log has the three as re-open attempts 1, 2 and 3, each failed in the refusal's words. |
| to 18:03:20 | server | No listen more, in the 57 seconds to its next call. |
| 18:03:20.0 | server, session, client | Turn 2: its `tools/call` is answered 200. Its status for the server as the turn began: `connected`. Its token: "Expires in: 468s". |

### A sign-in again left open past the 10 minutes

The third scene. `claude mcp login`, run while signed in, signs out of the earlier grant before its pages are opened, and by decision 5 a signed-out grant is listed when its 10 minutes are up. Here the pages were left unopened 13 minutes. Session C3, with turns.

| When | By | What |
| --- | --- | --- |
| 18:19:04.7 | proxy | The sign-in's token is issued. |
| 18:19:06.5 | auth, server | Session C3: its token is traded, naming its grant, and its `subscriptions/listen`, at 18:19:07.5, is held. |
| 18:19:19.6 | server | Turn 1, a control: its `tools/call` is answered 200. |
| 18:20:07.3 | proxy | Another process's `claude mcp login`, 62.6 seconds after the token's issue: two requests at the revocation endpoint, 200 and 400. |
| 18:20:07.4 | auth | The grant is "ended by its client's sign-out; listed as ended from 2026-12-11T18:30:07.000Z". The page of grants no longer has it. |
| 18:20:08 | script | That process prints its authorization URL. Its pages are left unopened. |
| 18:25:07 | script | That process gives up, five minutes after it started: `Couldn't complete authentication for "scratch": Authentication timeout`. The time is that of the last write to its output. |
| to 18:30:03 | script, server | The stream is open at each of eleven readings, and C3 sends nothing. Its token lapsed at 18:29:05. |
| 18:30:11.5 | server | The pass, 4.5 seconds after the sign-out is due. Its line names the grant, "1 listen stream ended for it", and the stream's end is `grant_ended`, 11 minutes 4 seconds after it opened and 10 minutes 4 seconds after the sign-out. |
| 18:30:11.5 | client | "subscriptions/listen closed gracefully (server shutdown); re-listening after the redeploy grace window". |
| 18:30:17.5 | client, server | C3, 6.0 seconds on: "No access token in storage". Its listen, sent with no token, is answered 401, and it says: "subscriptions/listen re-open attempt 1 failed: Authentication required; client registration is deferred until the user authenticates". |
| 18:30:19.6 | server | Its second listen: 401. |
| 18:30:23.6 | server | Its third: 401. |
| to 18:32:03 | server | Nothing more, in 100 seconds. |
| 18:32:03.8 | server, session | Turn 2: its `tools/call`, sent with no token, is answered 401. Its status for the server as the turn began: `connected`. The tool's result to the model: `MCP server "scratch" needs you to sign in again (run /mcp to re-authenticate)`. |
| 18:33:08.4 | script | The pages left open are completed, 13 minutes 1 second after the sign-out. The authorization server takes the password and the consent, and its redirect to the client's own listener is not reached: connection refused. The grant that consent made stays on the page of grants, its code never taken up. |
| 18:33:11.0 | proxy | A sign-in again, from a new process: its token is issued. |
| 18:33:13.3 | auth, server, client, session | Turn 3, 2.3 seconds on. C3's status for the server is `needs-auth`. It reads the store, "Returning tokens", "Expires in: 597s"; the token is traded, naming the new grant; and its `tools/call` is answered 200. |
| 18:34:21.6 | server, session | Turn 4: 200. Its status: `connected`. |
| 18:38:14.5 | client, proxy | Turn 5: "Token expires in 296s, attempting proactive refresh", and the token endpoint answers 200. Its `tools/call`, at 18:38:14.8, is answered 200. |
| 18:49:14.3 | client, proxy | Turn 6: "Token expires in -60s, attempting proactive refresh", answered 200. Its `tools/call`, at 18:49:14.6, is answered 200. |
| 18:49:19.5 | server | Session S3b, a new process, no turn: its listen, at 18:49:20.5, is held to its end. |
| to 18:50:05 | server | C3 has sent no listen since its third: none in the 19 minutes 41 seconds to its end, four served calls among them. |
| 18:50:07.3 | proxy, auth | `claude mcp logout`: 200 and 400 at the revocation endpoint, and the grant is listed as ended from 19:00:07. |

C3's three listens were 6.0, 8.1 and 12.1 seconds after the end.

### A stream under a token that names no grant, ended once its token had lapsed

The fourth scene, run twice, each run on a stack of its own whose authorization server was built from the tree before the claim (the first parent of the merge of SMD-4493's PR 4b-1), with the same two changes, so that the sign-in's token named no grant. By the maintainer's answer of 2026-12-08 the MCP server itself ends such a stream once its token has lapsed, where the server has traded a token that names a grant since the stream was opened (`docs/mcp-listen-streams.md`, decision 5). SMD-4493's PR 4c-2 ran that with a probe for the client. Session C4, with turns.

The first run, in which the trade was of the session's own token:

| When | By | What |
| --- | --- | --- |
| 19:24:12.1 | proxy | The sign-in's token is issued, by the authorization server built before the claim. |
| 19:24:13.5 | auth, server | Session C4: its token is traded, and names no grant. Its `subscriptions/listen`, at 19:24:14.6, is held. |
| 19:24:26.4 | server | Turn 1, a control: its `tools/call` is answered 200. |
| 19:24:35.8 | server | The pass's line: "1 listen stream held under a token that names no grant", and to rebuild `auth`. |
| 19:24:55 | script | The authorization server is built from the copy and recreated alone, as an upgrade does. The stream is held through it. |
| 19:24:56.5 | auth | Another client signs in there. The sign-in is made by the authorization server's own restart check (`deploy/auth/restart-check.ts --tokens`), run inside that server's container: its token names a grant, and the check trades it itself. |
| 19:24:59.6 | proxy, server | A `tools/list` under that token, from this machine, sent at 19:24:56.5, within 1.5 seconds of the rebuild being done, and answered 3.1 seconds later: 503, `AUTH_UNREACHABLE`, "this server cannot reach the authorization server". The server's own line: "the authorization server did not trade it: it could not be reached". So the MCP server has traded no token that names a grant. |
| to 19:36:21 | script | C4's stream is open at each of 21 readings, twelve of them after its token lapsed, at 19:34:12, and C4 sends nothing. |
| 19:36:22.3 | client, proxy | Turn 2: "Token expires in -131s, attempting proactive refresh", and the token endpoint answers 200. |
| 19:36:22.6 | auth | C4's new token is traded: it names a grant. |
| 19:36:22.8 | server | Its `tools/call` is answered 200. |
| 19:36:35.8 | server | The pass, 13.2 seconds after that trade: the stream's end is `ungranted`, 12 minutes 21 seconds after it opened. |
| 19:36:35.8 | client | "subscriptions/listen closed gracefully (server shutdown); re-listening after the redeploy grace window". |
| 19:36:41.8 | server, client | C4's listen, 6.0 seconds on, under its new token: 200, and held. "Re-opened subscriptions/listen stream (attempt 1)". A `tools/list` follows. |
| to 19:37:39.6 | server | That stream is held to the session's end, 57.8 seconds on. |

The second run, with the session idle. The other client's call was to be tried until it was served, and was served at the first try:

| When | By | What |
| --- | --- | --- |
| 19:39:51.7 | proxy | The sign-in's token is issued, by the authorization server built before the claim. |
| 19:39:55.2 | auth, server | Session C4: its token is traded, and names no grant. Its `subscriptions/listen`, at 19:39:56.3, is held. |
| 19:40:09.0 | server | Turn 1, a control: its `tools/call` is answered 200. |
| 19:40:16.5 | server | The pass's line, as in the first run. |
| 19:40:32 | script | The authorization server is built from the copy and recreated alone. The stream is held through it. |
| 19:40:33.8 | auth, server | Another client signs in there, its token naming a grant. Its `tools/list`, sent within 1.8 seconds of the rebuild being done, is answered 200, and the authorization server has the MCP server's trade of that token, 37.5 seconds after C4's stream opened. |
| to 19:50:15 | script | C4's stream is open at each of twelve readings, and C4 sends nothing. Its token lapsed at 19:49:52. |
| 19:50:16.6 | server | The pass, 24.8 seconds after the lapse: the stream's end is `ungranted`, 10 minutes 20 seconds after it opened. |
| 19:50:16.6 | client | "subscriptions/listen closed gracefully (server shutdown); re-listening after the redeploy grace window". |
| 19:50:22.6 | client, proxy | C4, 6.0 seconds on: "Token expires in -31s, attempting proactive refresh", and the token endpoint answers 200. |
| 19:50:22.8 | auth, server | Its new token is traded, and names a grant. Its listen, 6.3 seconds after the end, is answered 200 and held: "Re-opened subscriptions/listen stream (attempt 1)". A `tools/list` follows. |
| 19:52:02.6 | server | Turn 2: its `tools/call` is answered 200. |
| to 19:53:18.7 | server | That stream is held to the session's end, 2 minutes 56 seconds on, through three passes. |

### After a refresh refused: the session's calls once another process has signed in again

The fifth scene, run for what the first found: its session, whose call had met a refused refresh with its token lapsed, answered its own calls after another process signed in again, 1.9 and 69.8 seconds after the new token. Here the same state is reached and the calls go on for 21 minutes. Session C6, with turns.

| When | By | What |
| --- | --- | --- |
| 18:50:16.7 | proxy | The sign-in's token is issued. |
| 18:50:18.3 | server | Session C6: its `subscriptions/listen`, at 18:50:19.3, is held. |
| 18:50:31.7 | server | Turn 1, a control: its `tools/call` is answered 200. |
| 18:50:37.8 | auth | The operator revokes the grant, 21 seconds after the token's issue. |
| 18:51:11.5 | server | The pass, 33.7 seconds on: its line names the grant, and the stream's end is `grant_ended`, 52.3 seconds after it opened. |
| 18:51:17.6 | server | C6's listen, 6.0 seconds on: refused, `LISTEN_GRANT_ENDED`. And at 18:51:19.6 and 18:51:23.6: refused. |
| to 19:00:38 | server | Nothing more from C6, in 9 minutes 15 seconds. Its token lapsed at 19:00:17. |
| 19:00:38.9 | client, proxy | Turn 2: "Token expires in -23s, attempting proactive refresh", and the token endpoint answers 400. "No valid tokens in storage, clearing stored tokens". |
| 19:00:39.1 | server, client, session | Its `tools/call`: 401. "reconnecting and retrying once": a `server/discover`, 401. "Auth reconnect returned 'needs-auth'; the call is not retried". The tool's result to the model: `MCP server "scratch" needs you to sign in again (run /mcp to re-authenticate)`. Its status as the turn began: `connected`. |
| 19:00:45.2 | proxy | Another process signs in again: its token is issued. |
| 19:00:46.9 | client, session, server | Turn 3, 1.7 seconds on. C6's status for the server is `needs-auth`, and the client answers the call itself, in 13 ms: `MCP server "scratch" needs authentication`. No request reaches the server. |
| 19:01:54.9 | client, session, server | Turn 4, 69.7 seconds after the new token: the same, and no request. |
| 19:05:46.8 | client, session, server | Turn 5, 5 minutes 2 seconds after it: the same. |
| 19:11:47.3 | client, session, server | Turn 6, 11 minutes 2 seconds after it, that token lapsed too: the same. |
| 19:16:47.5 | client, session, server | Turn 7, 16 minutes 2 seconds after it: the same. |
| 19:21:46.5 | client, session, server | Turn 8, 21 minutes 1 second after it: the same. The server has no request but the script's own readings of `/health` from 19:00:44.9, the last of that sign-in's own, to here. |
| 19:21:51.3 | client, proxy | Session S6b, a new process, no turn: "Token expires in -667s, attempting proactive refresh", and the token endpoint answers 200. |
| 19:21:52.7 | server | S6b's listen is held, to its end. |

C6's three listens were 6.0, 8.0 and 12.0 seconds after the end.

### A control: a new session refused at its caller's bound

Run after the first scene, whose new session, refused for a listed grant, sent three listens where the eighth scene's of the section above, refused at its caller's bound at 2.1.335, sent four. As there, a script signed in as the same client, with a grant of its own, held the name's 32 places. Session S5, a new process, no turn, under a good token of its own.

| When | By | What |
| --- | --- | --- |
| 18:18:02.1 | script | The script holds 32 streams: the name's places are full. |
| 18:18:12.7 | server | S5's `server/discover` and its `tools/list` are answered 200. |
| 18:18:13.7 | server | Its listen: 200, refused, `LISTEN_CALLER_FULL`. And at 18:18:15.7 and 18:18:19.7: refused. Its log has the three as re-open attempts 1, 2 and 3. |
| to 18:18:52 | server, client | Nothing more from S5 in the 33 seconds to its end. |

So at 2.1.345 a new session refused its listen sends three, 1.0, 3.0 and 7.0 seconds after it connects, under either code. The four of 2.1.335 were a first listen and three re-open attempts.

### A call with under five minutes left on the token, the grant revoked

The sixth scene, run on the first review, at 2.1.346. The first five had a call served under a revoked grant only with 418 and 468 seconds left on its token, and the third showed this client asking for a new token before a call with 296 seconds left. Session C7, with turns, and a new session C7b, with one.

| When | By | What |
| --- | --- | --- |
| 20:23:54.6 | proxy | The sign-in's token is issued. |
| 20:23:56.5 | auth, server | Session C7: its token is traded, naming its grant, and its `subscriptions/listen`, at 20:23:57.6, is held. |
| 20:24:09.4 | server | Turn 1, a control: its `tools/call` is answered 200. |
| 20:24:14.4 | auth | The operator revokes the grant, 19.8 seconds after the token's issue. |
| 20:24:17.3 | server | The pass, 2.9 seconds on: its line names the grant, and the stream's end is `grant_ended`. |
| 20:24:23.3 | server | C7's listen, 6.0 seconds on: refused, `LISTEN_GRANT_ENDED`. And at 20:24:25.3 and 20:24:29.3: refused. |
| 20:29:36.7 | client, proxy | Turn 2: "Token expires in 257s, attempting proactive refresh", and the token endpoint answers 400. "Token refresh failed with invalid_grant: grant request is invalid", "No valid tokens in storage, clearing stored tokens", and "No newer token (none was stored, or the token refresh failed or could not run), returning current tokens". |
| 20:29:37.0 | server, session | Its `tools/call`, under the token it had in hand: 200. Its status for the server as the turn began: `connected`. |
| 20:31:27.0 | client, server | Turn 3, the token good for 148 seconds more: "No access token in storage". Its `tools/call`, sent with no token: 401. "Redirection handling is disabled, skipping redirect", "Tool call returned 401 Unauthorized - token may have expired". |
| 20:31:27.1 | session | The tool's result to the model: `MCP server "scratch" needs you to sign in again (run /mcp to re-authenticate)`. Its status as the turn began: `connected`. |
| 20:34:16.7 | client, server, session | Turn 4, the token lapsed 22 seconds before: "No access token in storage", and the `tools/call` is answered 401. Its status as the turn began: `needs-auth`. |
| 20:34:23.3 | proxy | Another process signs in again: its token is issued. |
| 20:34:25.2 | client, server | Turn 5, 1.8 seconds on: "No access token in storage", and the `tools/call` is answered 401. |
| 20:35:32.6 | client, auth, server, session | Turn 6, 69.3 seconds after the new token: "Returning tokens", "Expires in: 530s". The token is traded, naming the new grant, and the `tools/call` is answered 200. Its status as the turn began: `needs-auth`. |
| to 20:35:37.7 | server | C7 has sent no listen since its third: none in the 11 minutes 8 seconds to its end. |
| 20:35:41.6 | server | Session C7b, a new process: its `subscriptions/listen`, at 20:35:42.6, is held. |
| 20:35:54.4 | server, session | C7b's turn 1: its `tools/call` is answered 200. |

### The grant revoked once the token had lapsed: the listen meets the refused refresh

The seventh scene, run on the first review, at 2.1.346. It is the order of events that the sixth scene of the section above had at 2.1.335: there the stream was ended after the token had lapsed, so the listen met the refused refresh, and the session's later call found the store empty. In the first and fifth scenes here the stream was ended while the token was good, and it was a call that met the refused refresh. Session C9, with turns.

| When | By | What |
| --- | --- | --- |
| 20:36:04.6 | proxy | The sign-in's token is issued. |
| 20:36:06.0 | auth, server | Session C9: its token is traded, naming its grant, and its `subscriptions/listen`, at 20:36:07.0, is held. |
| 20:36:18.7 | server | Turn 1, a control: its `tools/call` is answered 200. |
| to 20:46:25 | script | The stream is open at each of five readings, and C9 sends nothing. Its token lapsed at 20:46:05. |
| 20:46:25.7 | auth | The operator revokes the grant, 21 seconds after the lapse. |
| 20:47:17.3 | server | The pass, 51.6 seconds on: its line names the grant, and the stream's end is `grant_ended`, 11 minutes 10 seconds after it opened. |
| 20:47:23.3 | client, proxy | C9, 6.0 seconds on: "Token expires in -79s, attempting proactive refresh", and the token endpoint answers 400. "Token refresh failed with invalid_grant: grant request is invalid", "No valid tokens in storage, clearing stored tokens". |
| 20:47:23.5 | server, client | Its listen: 401. "subscriptions/listen re-open attempt 1 failed: Unauthorized". |
| 20:47:25.6 | server | Its second listen: 401. And its third, at 20:47:29.6: 401. |
| 20:48:02.3 | client, server | Turn 2: "No access token in storage", and the `tools/call`, sent with no token, is answered 401. No reconnect is logged. |
| 20:48:02.3 | session | The tool's result to the model: `MCP server "scratch" needs you to sign in again (run /mcp to re-authenticate)`. Its status as the turn began: `connected`. |
| 20:48:07.8 | proxy | Another process signs in again: its token is issued. |
| 20:48:09.3 | client, server, session | Turn 3, 1.6 seconds on: "No access token in storage", and the `tools/call` is answered 401. Its status as the turn began: `needs-auth`. |
| 20:49:17.4 | client, auth, server, session | Turn 4, 69.6 seconds after the new token: "Returning tokens", "Expires in: 530s". The token is traded, naming the new grant, and the `tools/call` is answered 200. |
| 20:53:09.9 | client, proxy, server, session | Turn 5, 5 minutes 2 seconds after it: "Token expires in 297s, attempting proactive refresh", answered 200. Its `tools/call`, at 20:53:10.2, is answered 200. Its status as the turn began: `connected`. |
| to 20:53:15.1 | server | C9 has sent no listen since its third: none in the 5 minutes 46 seconds to its end. |

C9's three listens were 6.2, 8.3 and 12.3 seconds after the end.

### A revoked grant's session with none of this decision in its way

The eighth scene, run on the first review, at 2.1.346, on the stack of the sixth and seventh with its MCP server recreated without the suite's switch: it holds no listen stream, as main's does today (so then; main's holds them since SMD-4347's PR 2b-2), so no stream is ended and no listen is refused. Session C10, with turns, and a new session C10b, with one.

| When | By | What |
| --- | --- | --- |
| 20:53:59.9 | proxy | The sign-in's token is issued. |
| 20:54:01.3 | auth, server | Session C10: its token is traded, naming its grant, and its `server/discover` and `tools/list` are answered 200. It sends no listen, there or after: this server has no line for one. |
| 20:54:14.3 | server | Turn 1, a control: its `tools/call` is answered 200. |
| 20:54:18.5 | auth | The operator revokes the grant, 18.6 seconds after the token's issue. |
| to 21:04:22 | server | Nothing from C10 in the 10 minutes 8 seconds since its call. Its token lapsed at 21:04:00. |
| 21:04:22.1 | client, proxy | Turn 2: "Token expires in -23s, attempting proactive refresh", and the token endpoint answers 400. "No valid tokens in storage, clearing stored tokens". |
| 21:04:22.4 | server, client | Its `tools/call`: 401. "Tool 'brain_info' returned 401; stored sign-in rejected, no refresh token — reconnecting and retrying once". A `server/discover`, at 21:04:22.5: 401. "Auth reconnect returned 'needs-auth'; the call is not retried". |
| 21:04:22.6 | session | The tool's result to the model: `MCP server "scratch" needs you to sign in again (run /mcp to re-authenticate)`. Its status as the turn began: `connected`. |
| 21:04:29.0 | proxy | Another process signs in again: its token is issued. |
| 21:04:30.9 | client, session | Turn 3, 1.9 seconds on. C10's status for the server is `needs-auth`, and the client answers the call itself, in 18 ms: `MCP server "scratch" needs authentication`. |
| 21:05:38.0 | client, session | Turn 4, 69.0 seconds after the new token: the same. |
| 21:09:31.3 | client, session | Turn 5, 5 minutes 2 seconds after it: the same. |
| to 21:09:41 | server | The server has no request but the script's own readings of `/health` from 21:04:28.6, the last of that sign-in's own, to C10b's. |
| 21:09:41.1 | client, proxy | Session C10b, a new process: "Token expires in 287s, attempting proactive refresh", and the token endpoint answers 200. |
| 21:09:54.0 | server, session | C10b's turn 1: its `tools/call` is answered 200. |

### The stream ended with under five minutes left on the token

The ninth scene, run on the second review, at 2.1.346: decision 5's own case in a window no scene had. In the first, second, fifth and sixth the listen after the end was sent with eight minutes or more left on the token, and asked for no new one; in the seventh the token had lapsed. Here the grant is revoked 332 seconds after the token's issue, so the listen after the end is the request that meets the refused refresh, with the token still good. By the client's five minutes and the pass's minute, a session whose grant is revoked from about four to about nine minutes after its last refresh would be in this window: that is reckoned, by the token's age and not by how long the session has been idle, and this one session was run. No running session's listen after its own stream's end was sent with between 298 and 501 seconds left; a new session's three, with between 406 and 413 left, were refused and asked for no new token (S1b). Session C11, with turns.

| When | By | What |
| --- | --- | --- |
| 21:36:19.0 | proxy | The sign-in's token is issued. |
| 21:36:20.7 | auth, server | Session C11: its token is traded, naming its grant, and its `subscriptions/listen`, at 21:36:21.8, is held. |
| 21:36:34.1 | server | Turn 1, a control: its `tools/call` is answered 200. |
| to 21:41:51 | script | The stream is open at each of three readings, and C11 sends nothing. |
| 21:41:51.4 | auth | The operator revokes the grant, 332 seconds after the token's issue. |
| 21:42:44.6 | server, proxy | The pass, 53.2 seconds on: its line names the grant, and the stream's end is `grant_ended`, with 214 seconds left on the token. |
| 21:42:50.7 | client, proxy | C11, 6.0 seconds on: "Token expires in 208s, attempting proactive refresh", and the token endpoint answers 400. "Token refresh failed with invalid_grant: grant request is invalid", "No valid tokens in storage, clearing stored tokens", "returning current tokens". |
| 21:42:51.0 | server, client | Its listen, under the token it had in hand: 200, refused, `LISTEN_GRANT_ENDED`. "subscriptions/listen re-open attempt 1 failed: Unauthorized: the sign-in this token was issued under has ended, so no listen stream is opened for it. Sign in again." |
| 21:42:53.0 | client, server | Its second listen: "No access token in storage", and it is answered 401. "Redirection handling is disabled, skipping redirect". |
| 21:42:57.1 | server | Its third: 401. |
| 21:43:32.9 | client, server, session | Turn 2, the token good for 166 seconds more: "No access token in storage", and the `tools/call`, sent with no token, is answered 401. No reconnect is logged. The tool's result to the model: `MCP server "scratch" needs you to sign in again (run /mcp to re-authenticate)`. Its status as the turn began: `connected`. |
| to 21:44:53 | server | Nothing reaches the server for 80 seconds: the script waits 75 before the sign-in again. |
| 21:44:54.4 | proxy | Another process signs in again: its token is issued. |
| 21:44:56.2 | client, auth, server, session | Turn 3, 1.8 seconds after the new token, and 83 seconds after the session last read the store: "Returning tokens", "Expires in: 598s". The token is traded, naming the new grant, and the `tools/call` is answered 200. Its status as the turn began: `needs-auth`. |
| 21:46:02.8 | server, session | Turn 4, 68.4 seconds after the new token: 200. Its status as the turn began: `connected`. |
| to 21:46:08.1 | server | C11 has sent no listen since its third: none in the 3 minutes 11 seconds to its end. |

C11's three listens were 6.4, 8.4 and 12.5 seconds after the end.

### What the nine show

Of this client in these runs, headless: each scene once and the fourth twice, the first five and the control at 2.1.345 and the last four at 2.1.346. A bullet names the sessions it is of.

Of the refusal:

- **Refused for a listed grant, under a good token, it asked three times and stopped** (C1, C2, C6, C7). Each read the pass's end as a graceful close and sent its listen 6.0 seconds on, under the token it held, which had eight minutes or more left, and with no refresh. Each of its three listens, 6.0, 8.0 and 12.0 seconds after the end (12.1 for C2's third), was answered 200 and refused, and it logged each as a re-open attempt failed, in the refusal's own words. It kept its tokens, built no authorization URL, and sent no listen after: C1 none in the 11 minutes 23 seconds to its end, C6 none in its 31 minutes 13 seconds, C7 none in its 11 minutes 8 seconds, and C2 none in its 62 seconds. That is what it did at its caller's bound at 2.1.335, in the eighth scene of the section above, and what the gate found of a probe. The refusal's code, -32001, is the server's (`JSON_RPC_UNAUTHORIZED_CODE` in `server-portable/mcp-edge.ts`, which `mcp-server/app.ts` answers with): the scenes' records have the refusal's words, which only that answer carries, and its `LISTEN_GRANT_ENDED` line, and not the number.
- **Where under five minutes were left on its token at the end, it did not keep its tokens** (C11). Its listen 6 seconds after the end was the request that met the refused refresh, below. That listen went under the token in hand and was refused for its grant; the second and third went with no token and were answered 401; and its call 42 seconds on, the token good for 166 seconds more, went with no token too.
- **Nothing told the model, or a person, that the sign-in had ended, until a call was refused.** The refusal's words, which end "Sign in again.", are in each session's debug log and nowhere in its output. Its status for the server was `connected` at each turn up to and including the one whose call was first refused (C1, C6, C7, C11).
- **A new session under the same token was refused the same way** (S1b). It listed its tools, had three listens refused, 1.0, 3.0 and 7.0 seconds after it connected, and sent nothing more in the 33 seconds to its end.
- **Three listens from a new session, where 2.1.335 sent four, is the version's and not the code's** (S5, the control). Refused at its caller's bound, under -32603, a new session at 2.1.345 sent three on the same timing.
- **A token first traded after its grant's revocation was good for a call, and for a listen until the pass** (C2). It was traded 1.1 seconds after the revocation, the authorization server checking the token and not its grant; its call, 14.3 seconds after the revocation, was served; and its listen, 2.2 seconds after it, was held. The MCP server learns that a grant is listed from its pass, and only of a grant that a held stream names (`docs/mcp-listen-streams.md`, decision 5): the first pass with that stream held ended it, 56.2 seconds after it opened, and the next listen was refused.
- **The pass's own end read as an operator's order had** (C1, C2, C3, C6, C7, C9, C11, and C4 in both its runs). Each session logged "closed gracefully (server shutdown)" and went to send its next listen 6.0 seconds on. The pass came 23.3, 58.4, 33.7, 2.9, 51.6 and 53.2 seconds after an operator's revocation, and 4.5 seconds after a sign-out fell due. At each of those seven `grant_ended` ends its line named the grant by the digest the authorization server's own line had given.

Of calls under a revoked grant:

- **It asks for a new token as it is about to send a request, once under five minutes are left on its token or the token has lapsed, and not while idle.** "attempting proactive refresh" was logged with 296, 297 and 287 seconds left under a good grant, and served (C3, C9, C10b); with 257 and 208 seconds left under a revoked one (C7, C11); and with the token lapsed (C1, C3, C6, C9, C10, C4, S6b). No request with 406 seconds or more left asked for one, and none was sent with between 298 and 405. An idle session sent nothing as its token lapsed: C1 for 7 minutes 21 seconds, C6 for 9 minutes 15 seconds, C10 for 10 minutes 8 seconds; and a stream outlived its token by 67 seconds (C3), by 73 (C9) and by 2 minutes 24 seconds (C4, in its first run).
- **Under a revoked grant the client is refused that new token, and clears its stored tokens** (C1, C6, C7, C9, C10, C11): 400, "Token refresh failed with invalid_grant", "No valid tokens in storage, clearing stored tokens". This is the refused refresh of the bullets below.
- **Its calls were served while more than five minutes were left on its token** (C1 and C2, with 418 and 468 seconds left). Two calls.
- **The request that met the refused refresh with its token still good went under the token in hand, and the next went with none** (C7, a call; C11, a listen; both at 2.1.346). C7's call with 257 seconds left was served, and its next, the token good for 148 seconds more, was sent with no token and answered 401. C11's listen with 208 seconds left was answered as any listen of the grant, and its later listens and its call were answered 401. Each time the model was told to sign in again.
- **Where a call met the refused refresh with its token lapsed, the session answered its own calls from then on** (C1, C6, C10). The call was answered 401; the client logged "stored sign-in rejected, no refresh token — reconnecting and retrying once", was answered 401 again, and took the server as `needs-auth`. After that it answered each call itself, in 12 to 20 ms, `MCP server "scratch" needs authentication`, and sent the server nothing: eleven calls in the three sessions, C6's over the 21 minutes 1 second after another process had signed in again, that sign-in's own token lapsing meanwhile.
- **Every other session's calls were served once another process had signed in again** (C3, C7, C9, C11): each had found no token in the store at its refused call, was answered 401, and logged no reconnect. Another process's sign-in had emptied C3's store; in C7, C9 and C11 the session's own refresh had been refused: in that order, at a call under a token still good, at a listen with its token lapsed, and at a listen under a token still good.
- **A call soon after its session had read the store empty was refused, whatever the store then held** (C7, C9). Each sent a call 1.8 and 1.6 seconds after the new token was issued, 8 and 7 seconds after the session had last read the store, found "No access token in storage", and was answered 401; its next, 67 and 68 seconds after the read that refused call made, was served. C3 and C11 each sent their first call 2.3 and 1.8 seconds after the new token, 69 and 83 seconds after their last read, and were served. The section above has the same of its two sessions: one was refused 10 seconds after a read, and served at its next call, 47 seconds after the read its refused call made; the other was served 69 seconds after one. So the client seems to keep what it read of the store for some seconds, between 10 and 47: how many is not known, and that it is a kept read, and not something else that passes in those seconds, is not shown.
- **The state in which a session answers its own calls is not this decision's doing** (C10). On a server that holds no stream, with no stream ended and no listen refused, a session whose call met the refused refresh after its token had lapsed did as C1 and C6 did. C10 was at 2.1.346, and C1 and C6 at 2.1.345.
- **Whether that state is new in the client is not known.** No call met a refused refresh in the section above: at 2.1.335 each was met at a listen, the stream having been ended after the token had lapsed. On that order of events 2.1.346 did as 2.1.335 had (C9). The client's lines "reconnecting and retrying once" and "Auth reconnect returned 'needs-auth'" are in the logs of C1, C6 and C10 alone, among all the sessions' logs kept from the two sections. A public report on the client's own tracker quotes those two lines at 2.1.326, which is before 2.1.335 (a comment of 2026-11-27 on https://github.com/anthropics/claude-code/issues/89321): so those two lines, which are the way into that state here, were in the client then. They were reached there by a call under a lapsed token with no refresh token stored, and not by a refused refresh. What a session does after them, once someone has signed in again, that report does not say. Of 45 reports read there on 2026-12-12, each with its comments, three are near to what this section measures. One, open, is of a session that had started while its server needed a sign-in and kept that state after a sign-in made elsewhere; a comment on it of 2026-11-03, of the command-line client at 2.1.314, has the same, and a restart of the session as the way out (https://github.com/anthropics/claude-code/issues/105957). A comment of 2026-08-24 on a closed one, at 2.1.238, says that a session which has cached that state never tries the stored credential again (https://github.com/anthropics/claude-code/issues/85236). And one, open, at 2.1.296, is of a claude.ai connector in an editor's extension, dropped in the middle of a session, on which a sign-in again from another install had no effect (https://github.com/anthropics/claude-code/issues/101509). None names the way into the state that was met here, a call answered 401 after a refused refresh, nor says that the session's calls then send no request. So it was reported of this client before these runs that a running session may not pick up a sign-in made elsewhere, at versions before 2.1.335: those are other people's reports, and nothing of them was run here. What this section measured of that state was reported to the client's maker on 2026-12-13, as a report of its own that names the three near reports given above, the first of them as nearest: https://github.com/anthropics/claude-code/issues/116871 (SMD-5203).
- **The stream did not come back with the calls** (C3, C7, C9, C11). C3 sent no listen in the 19 minutes 41 seconds from its third to its end, 16 minutes 54 seconds of them after the new token, with four served calls; C7 none in the 74 seconds from the new token to its end, with one; C9 none in its 5 minutes 7 seconds, with two; and C11 none in its 74 seconds, with two. As C1 and C2 of the section above.
- **A new session, after a sign-in again, had its stream at once, and its call served.** S1c, S3b and S6b, sent no turn, each listed its tools and had its listen held. C7b had its listen held and its call served. C10b, on the server that holds no stream, had its call served. S6b and C10b each began by a refresh, which was served under the grant the other process's sign-in had made. S1c, S6b and C10b each followed a session that answered its own calls; no new session after such a one was both on a server that holds streams and sent a call.

Of a sign-in, and of a token that names no grant:

- **A sign-in left open past five minutes was not completed at all** (the third scene). `claude mcp login --no-browser` signed out as it started, and gave up 5 minutes 1 second on, "Authentication timeout": once, by the time of the last write to its output. The store stayed empty, and no grant stood for the install. The running session kept its stream through the signed-out grant's ten minutes, sending nothing, and at the pass after the listing had three listens answered 401 and stopped. That is what the fourth scene of the section above found with an order 10 seconds into the sign-in: here the pass came at its own time, 10 minutes 4 seconds after the sign-out. The section above held a sign-in 2 minutes 30 seconds, which completed, so whether the five minutes are new is not known.
- **Pages completed after the client had given up made a grant that no client holds** (the third scene). The authorization server took the password and the consent, and the code went to a listener that was gone. The grant stood on the page of grants until an operator's revocation, 17 minutes on, in the fifth scene.
- **An `ungranted` end cost one reopening, and no request refused** (C4, both runs). In the second run the session was idle. The pass ended its stream 24.8 seconds after its token lapsed. 6.0 seconds on, it found the token lapsed and asked for a new one before it sent anything, which was served, its grant being good; and its stream was open again 6.3 seconds after the end, under a token that names a grant. That stream was kept through the three passes to the session's end, and its call was served. In the first run the MCP server had traded no token that names a grant when the session's token lapsed, and the stream stayed, until the session's own call, 2 minutes 10 seconds after the lapse, refreshed, and its new token was traded. The pass 13.2 seconds after that trade ended the stream, and it was open again 6.0 seconds on, under the token that call had refreshed: only the second run has the client refreshing before a listen.

### How, and what is thin

- **Once each, at two versions of one client.** Each scene once and the fourth twice, headless, on macOS. The first five and the control ran at 2.1.345. While the first review was read the client updated itself, and the sixth to the ninth ran at 2.1.346. The section above was at 2.1.335, and nothing was run at it here. Where this section and that one differ: a new session's three listens for four was put to a control; the calls were put to the seventh scene, which is that section's own order of events; and a sign-in held past its 2 minutes 30 seconds was run once.
- **The account of calls rests on few sessions, and one line of the client's.** What separates a session that answers its own calls from one that does not is, in every session here and above, the client's line "stored sign-in rejected, no refresh token — reconnecting and retrying once" at the call's 401. The version does not separate them, nor an earlier refusal for a listed grant, nor a stream held. The page's wording of the condition, a call that meets the refused refresh with its token lapsed, picks out the same three sessions; so would "a call refused that carried a token", and the runs do not tell those apart. Each of the three made that call 22 seconds after its token's lapse, where the client's own line has -23. The other cases are one or two sessions each: a call under a token still good (C7), a listen under one (C11), a listen with the token lapsed (C9, and C2 of the section above).
- **Five stacks.** The second scene, the first, the control, the third and the fifth ran in that order on one, from 18:01 to 19:23. The fourth's two runs each had one of its own, at 19:24 and 19:39. The sixth and seventh ran on a fourth, from 20:23 to 20:53, and the eighth on that stack, its MCP server recreated without the switch. The ninth had a fifth, at 21:36. The fourth and fifth stacks were built from this piece's own commits, whose servers' files are those of `ea9a5a49`. Each stack was taken down before the next was brought up.
- **Two changes to the authorization server's copy.** The one of the section above, without which this client could not sign in at 2.1.335 (SMD-4813): a sign-in without it was not tried here. And one log line at the token exchange, which says the traded token's client, what the token says of its grant and when it was issued. The line changes no answer. Neither is in the repository.
- **Calls: twelve sessions, 47 turns, one tool.** On `haiku`, which the client took as `claude-haiku-5-5`, at a cost of 15.5 cents in all, as it gives it. Each turn asked for one call of `brain_info`. The maintainer's word for turns, of 2026-12-03, was for the calls of the section above: the author took it to reach these, and they were told.
- **How long a session answers its own calls is not known past 21 minutes,** nor what ends it short of a new session. C6 was stopped then. The client's configuration directory has a file named `mcp-needs-auth-cache.json`, which no scene read.
- **The server's line for a refused listen has no number.** The code -32001 is read from the source, and from a probe on the stack of SMD-4493's PR 4c-2. What the scenes kept is the line's `LISTEN_GRANT_ENDED` and the client's own quoting of the refusal's words.
- **At a refused call, and at a listen answered 401, six sessions built an authorization URL and opened nothing:** "Redirection handling is disabled, skipping redirect", as in the section above (C1, C6, C7, C9, C10, C11). C3, whose store another process's sign-in had emptied, built none: "No client info found; deferring client registration to authentication time". None was built at a listen refused for its grant.
- **The operator's revocation was a script's,** at the admin listener's `POST /grants/<id>/revoke`, which the page of grants uses, for every grant of the client's then on the page: one in each scene that has a revocation but the fifth, and three in the fifth, two of them left by the control and by the third scene, with no stream.
- **The sign-ins were completed by a script over HTTP,** as in the section above, each begun by `claude mcp login --no-browser` under a pseudo-terminal. The third scene's sign-in left open was that script waiting 780 seconds before it asked for the first page. That the client's own login gave up 5 minutes 1 second after it started is by the time of the last write to its output, to the second, and by its words. A sign-in with a browser was not run.
- **Each scene ended with `claude mcp logout`,** a sign-out of the grant then in the store; where an operator had revoked that grant already, it ended none. Each scene began with one too, which found the store empty and sent nothing. A grant so signed out was listed ten minutes on, with no stream that named it, so the pass was never told of one: the pass wrote a line for a listing seven times, once at each `grant_ended` end.
- **A sign-in from another process leaves lines of its own at the MCP server,** under no name, a second or so before its token is issued. Begun with no token in the store, as every sign-in here but one was, they are a `server/discover` answered 401 and three `GET` lines with no `rpc`, answered 200. The one begun while signed in, the third scene's, left two such `GET` lines after its two revocation requests, and no 401. They are that process's, and no session's.
- **Where a row says that no request reached the server,** that is of every request but the script's own readings of keyed `/health`, which are under the stack's key.
- **A call was answered 503, in one run of two.** In the fourth scene's first run the other client's `tools/list` reached the stack within 1.5 seconds of the authorization server's rebuild being done, and was answered 3.1 seconds later: `AUTH_UNREACHABLE`, the MCP server's own line saying "the authorization server did not trade it: it could not be reached". In the second run the same call, within 1.8 seconds of the rebuild, was served in under 30 ms. The rebuild's end is the script's time, to the second. Why was not looked into.
- **The throwaway configuration directory's keychain item** was deleted at each stack's teardown, by its exact name, and made again by the next sign-in. The client's own install was not touched.
- **The clocks.** This machine's and the stack's agreed to within two seconds at each scene's start. A token's lapse is the proxy's time for its issue and 600 seconds, and the client's own "Expires in" agreed with it to within a second where it was checked.
- Headless. Not run:
  - an interactive session, and what its `/mcp` panel does for a session that has stopped asking, or that answers its own calls; and a sign-in from inside such a session;
  - a sign-in again made before a session's first refused call;
  - a sign-in again completed inside a signed-out grant's ten minutes, with the pass's own end ten minutes on (the seventh scene of the section above has it with an order, at 2.1.335);
  - a call that meets a refused refresh, at 2.1.335;
  - a call under a revoked grant with under five minutes left on its token, on a server that holds no stream;
  - a stream kept under a revoked grant, as a server that held streams without this decision would keep it, and a call after the token's lapse;
  - a tool call after `claude mcp logout` itself, with no sign-in begun (C3's second call was after a sign-in begun and given up, which leaves the store as empty);
  - what starts a stopped session's stream again, or the calls of one that answers its own, short of a new session; whether a stopped client calls from its old list;
  - a new session, sent a call, after a session that answers its own calls, on a server that holds streams; that state with this decision in the way at 2.1.346, or with none of it at 2.1.345; and a refused refresh met with the token still good, at 2.1.345;
  - a running session's listen after its own stream's end with between 298 and 501 seconds left on the token (a new session's three had between 406 and 413: S1b);
  - a second running session of the same install, whose store the first's refused refresh has emptied;
  - a sign-in with a browser, and one without the scratch change;
  - a second run of any scene but the fourth; a tunnel; any other client.
- The scripts that ran the scenes are not in the repository. To repeat one: as the section above says, on a stack whose MCP server holds streams and whose authorization server is at or after SMD-4493's PR 4b-3, with the stream's end left to the pass and no order made.

## The real client against a stack that holds streams, measured 2026-12-14 (SMD-4347)

A dated addition, SMD-4347's PR 2b-1. The section of 2026-11-18 put the client to a probe that stood for a restarting server, and timed the stack's own restarts apart from it. Here the two are one run: a session of Claude Code 2.1.347 on macOS, headless, connected to a scratch stack whose MCP server holds its listen stream, through each change in the decision's table (`docs/mcp-listen-streams.md`, "What it buys"), and through three of them again on a server that holds none. No server on main holds a stream yet. The stack's MCP server was started holding streams by the suite's own switch (the way its tests turn streams on: no setting does).

Each session was connected by the stack's scratch key, in a header, through the stack's published port on loopback, and so through its forwarder and proxy. Each was sent turns on the model `haiku`, each turn asking for one call of one tool, with no built-in tool and two of the brain's tools allowed it. The session's output begins each turn with the tools it then holds: "holds" below is that count. The stack ran a collector (the `observability` profile), and each end of a stream is by the collector's record of it. "After the end" is from the client's own line for its stream's end to its own line for the attempt. Each row was run once. The scripts that ran the scenes are called the kit below. The one of them that kept the MCP server's lines across its replacements is called the follower.

### With streams held

| The change | The stream | `subscriptions/listen` after the end | The session's tools |
| --- | --- | --- | --- |
| The MCP server recreated by itself: `up -d --force-recreate --no-deps mcp` | Ended `stop`, with its closing frame, 16.0 s held | 6.03 s: opened | Listed at once. Holds 61, as before |
| A plugin enabled as `plugins/example/README.md` says: its two lines in the env file, `up -d migrate api mcp`, then `up -d --force-recreate --no-deps app` | Ended `stop`, with its closing frame | 6.03 s: opened | Listed at once. Holds 61 before and 64 after. Asked for the plugin's `example_recent` before, it answered that it had no such tool. Asked after, it called the tool and was answered |
| A key's scope edited in the env file, write to read: `up -d`, which recreated the REST core and the coordinator | Not ended. Held 108.1 s in all, the last 90 of them after the server first listed 33 tools for that key | None: no end | Holds 64 at its next turn, whose call came 85 s after the server first listed 33 |
| The same session, and then `up -d --force-recreate --no-deps mcp` | Ended `stop`, with its closing frame | 6.02 s: opened | Listed at once. Holds 33 |
| An upgrade with a migration that takes 20 s, the migrator run first: `build`, `run --rm --no-deps migrate`, then `up -d` | Held through the build and the migrator's 21 s, a call served while it ran. Ended `stop`, with its closing frame, at the `up` | 6.02 s: opened | Listed at once. Holds 64, as before; its next call was answered by the new build |
| The same upgrade as the steps say today, one command: `up -d --build` | Ended `stop`, with its closing frame | 6.06, 8.08 and 12.10 s: each 502. None after | Not listed again in the 130 s from the end to the session's stop. Holds 64, which the server listed before, and a migration that only waits changes no list: only that no list was sent shows it. Two calls, 87 and 124 s after the end, were served, by the new build |
| An upgrade from main as it was a day before (`3f845f5cc`: version 2.2.0, migrations to 166) to main `c5dfec425` (2.3.0, to 168), the migrator run first, the same three commands | Held through the build and the migrator's run, which applied 167 and 168 within 7 s of its start. A call made then was answered by the old server on the new schema. Ended `stop`, with its closing frame, at the `up` | 6.07 s: opened | Listed at once. Holds 59 before and 61 after; its next call was answered by 2.3.0 |
| The stack's proxy recreated by itself: `up -d --force-recreate --no-deps proxy` | Dropped 10.1 to 10.4 s after the command began, with a reset and no closing frame. The server's record of the end is `client`, 25.4 s held | 1.01 s: opened, through the new proxy | Listed at once. Holds 64, as before |

"With its closing frame" is by the client's own line, "closed gracefully (server shutdown)". At the proxy's stop the client's lines were "Connection reset - server may have crashed or restarted", "Terminal connection error 1/3" and "stream dropped (remote)". That session's connection, and the one-command upgrade's, ended "with errors" by the client's last line of it, and the other five sessions' of this table "cleanly".

### With no stream held

The same stack, its MCP server started as main has it, so that it declares `tools.listChanged: false`. The session sent `server/discover` and one `tools/list` at connect, and no listen.

| The change | What the client sent after it | The session's tools |
| --- | --- | --- |
| A plugin enabled, the same two commands | No list | Holds 61 before and after, where the server then listed 64 for its key. Asked for `example_recent` after, it answered that it had no such tool |
| A key's scope edited, write to read, `up -d`, and then `mcp` recreated | No list | Holds 64 after each, where the server then listed 33 |
| An upgrade with a migration that takes 20 s, the migrator run first, the same three commands | No list | Holds 64, which the server listed before, and nothing in that upgrade changes its list: only that no list was sent shows it. Its calls were served, the later ones by the new build |

### What the eleven show

- **Each change that replaces the MCP server and has it back in time was listed with no reconnect.** In all five such rows the client's first attempt, 6.0 to 6.1 s after the end, was served, and the client listed at once. The new plugin's tool was called in the same session, the narrower scope's 33 tools replaced the 64, and the newer build's 61 the 59. Each such list is the client's own doing, by its line "Synthesized tools refetch (no notification received)": the server sends no notification, as decided. The stack's timings of 2026-11-18 had put the MCP server's return to a keyed request at 5.6 to 7.3 s, so that an attempt at 6 s might miss. None missed here, once each.
- **The MCP server was back sooner than on 2026-11-18, and its process is up before it can serve.**
  - By the MCP server's own lines, where the follower kept them, its new process started 0.3 s after the client's line for the end where `mcp` was recreated by itself, 0.5 s in the scope's recreating, 2.2 s in the upgrade with the scratch migration and 2.8 s in the upgrade across the release cut.
  - The kit read keyed `/mcp/health` after each command and at each reading of a watch, a few seconds apart, and at no time while an `up` ran. That reading was answered in full 2.5 s after the client's line for the end in the upgrade with the scratch migration, 3.1 s in the upgrade across the release cut, and 2.1 s in the plugin's row. It was answered 502 at 0.3 s where `mcp` was recreated by itself, at 0.4 s in the scope's recreating and at 1.3 s in the plugin's row. In the first two of those it was next asked, and answered, at 4.6 and 4.8 s.
  - So the server answered a keyed request 2.1 to 3.1 s after the end, where the kit asked soon enough to show it. In those rows the attempt at 6 s came 3.5, 3.0 and 3.9 s after that answer. The timings of 2026-11-18 had the attempt at 8 s as the one that lands, with a second or less.
  - A started process is not yet a serving one. In the plugin's row with no stream held, a reading 0.3 s after the new process's start was answered 200 with an empty record. The MCP server's own line has the REST core refusing its connection then. The next reading, 0.8 s on, was answered in full. Whether a listen meets that moment was not seen.
  - The command that took the MCP server away 5.6 to 6.6 s on 2026-11-18, `up -d --force-recreate --no-deps mcp`, had its process back in half a second in both runs of it here with a stream held. The two days' figures are not one measure. That day's are how long the MCP server was away until a request was served, a keyed one in every row but that command's, on a server that held no stream and a stack with no collector. The figures here run from the client's line for its stream's end. What else differs between the two days was not looked for. When a keyed request could first have been served was not timed.
- **An upgrade in one command, with a migration that takes time, is not listed,** as the section of 2026-11-18 put together from a probe and a timing. Compose stopped the servers, ran the migrator and started them: the MCP server's process started again 23.1 s after its stop began. The client's three attempts fell inside that, and it asked no more. Its calls were served after, so the session looked healthy. That it sent no list is what shows that it kept the list it had: nothing in that upgrade changes the server's list.
- **The migrator, run first, did not disturb the session, and old servers answered reads on a newer schema.** The servers served through the migrator's run, and the `up` after it took the MCP server away for seconds. Each call's answer, the brain's `brain_info`, says what its server is and what the database's ledger of migrations holds.
  - In the upgrade with the scratch migration the run took 21 s. The call made while it ran was answered before that migration was applied: the answer has the ledger's highest migration as 169, where 170 was pending. (Each staged upgrade's copy of the tree has one scratch migration more than the last: 169 came with the aside (an upgrade that replaced no server, told below), 170 with this upgrade. Main ended at 168 at the commit these copies were made from; the migration that main has had as 169 since is another, and was in none of them.)
  - In the upgrade across the release cut, 167 and 168 were applied within 7 s of the migrator's start. The call made then was answered by the old servers: the answer gives its server as 2.2.0 with a tree that ends at 166, the ledger's highest as 168, the schema's version as 2.3.0, and the ledger as "ahead". The old MCP server ran on for 8.8 s after that answer, until the `up` replaced it. The script's time for this migrator, 11 s, is its own wait and not the migrator's run, which was over when the script looked.
  - In the aside, where no server was replaced, the servers answered two calls a minute and more after the scratch migration was applied, each with the ledger "ahead".
  - So one read was answered by an old server on a schema two real migrations ahead of it. No write was tried: the session was allowed `brain_info` and one tool of the plugin's, and the brain was empty. Of the two migrations, 167 adds three columns to one table and makes or replaces functions, and 168 writes the release's version. A migration that an old server cannot serve on was not run.
- **A scope edit by itself ends no stream,** as the timing of 2026-11-18 found that it replaces no MCP server. The session held its old list for as long as it was watched, and listed the new one 6 s after its stream's end, once `mcp` was recreated.
- **With no stream held the client noticed none of the three.** It sent no listen and no list after any of them, and kept the list it had. Its calls went on, and were served.
- **The proxy recreated by itself dropped the held stream with no closing frame, 10.1 to 10.4 s after the command began:** the command began after the kit's last reading before it, and within the second the script's clock gives for it. Two bounds of 10 seconds meet at the drop, and the run does not tell them apart: the proxy's documented grace for requests in flight, and the wait after which compose kills a container that it is stopping. `deploy/compose.yaml` sets no wait of its own for `proxy`. The client asked again 1.0 s after a reset, as the section of 2026-11-24 found. By then the new proxy was serving: the kit's next reading through it was answered 0.6 s after the drop. Nothing was asked of the stopping proxy in those 10 s, so whether it took new requests then is not shown. The client counts such an error, "Terminal connection error 1/3": what a second and a third do was not run.
- **The collector keeps what the replaced container takes with it.** Compose removes the old `mcp` container at each of these commands, and its log with it. The collector had each stream's `stop` end, with the time held. That an end carries the trace of its stream's opening is by the follower's lines, where they were kept. In the upgrade across the release cut the old server's count of open streams read 1 while it held the stream and 0 from its stop, and the new server's, a series of its own, read 1 once the session had its stream again.

### How, and what is thin

- **Once each, one version, one kind of caller.** Eleven rows in ten sessions, the scope's two rows being one session's; with the aside's and the spoiled run's, twelve sessions, each headless, on macOS, at 2.1.347, and connected by a key. A token caller was not run: on main this client cannot sign in to the authorization server (SMD-4813). An interactive session was not run.
- **One scratch stack, brought up twice.** First from main `c5dfec425`, for every row but the upgrade across the release cut; then from `3f845f5cc`, for that row. Each was a copy of the commit made outside any checkout, with no change to a server's file, run with podman 6.2.0 and Docker Compose v5.8.1 on macOS 27.2.1 (the versions read after the runs). The stack's `lgtm` container was its collector. Other stacks ran beside it on the same machine.
- **Three things were scratch.** The MCP server held streams by the suite's preload, given it by a compose override file kept outside the tree; for the rows with no stream held the override was left out. Each upgrade but the one across the release cut went to a copy of the tree with one more migration, a file that runs `pg_sleep(20)` and changes nothing but the ledger of migrations. That file is never in the repository. And each upgrade's build but the aside's was told a name of its own in place of its commit, which is enough by itself to make the server image a new one: `OB1_GIT_SHA`, set to a made-up name and to no commit's id. `deploy/README.md` has an operator set it from the shell on the command that builds, and not in `deploy/.env`, where a value written once is baked into every later build. Here it was written into the scratch env file anew at each upgrade, so that the `build` and the `up -d` after it read the same. How three commands carry the commit is for the steps to settle. The stack was otherwise as the measuring kit makes one, which is the older kit that brings up a scratch stack and not the kit of these scenes: its model endpoint was a local stub, and its metrics were exported every 5 seconds.
- **The aside: an upgrade whose build made no new server image replaced no server.** The first upgrade run added the scratch migration and did not name a commit. The build made a new migrator image and the same server image. `up -d` recreated the migrator and the job that makes the monitor's role, which runs the migrator's image, and no server. The stream was held throughout, and nothing was listed, with nothing new to list. The aside is one run, and it is in no row.
- **"The migrator run first" is three commands tried here, and no document's for a stack yet.** `build`, `run --rm --no-deps migrate`, `up -d`, each with the stack's own files. The steps an operator is given for a stack's upgrade still say one `up -d`. `deploy/canary.sh` has an order of its own for the canary, which was not run here. By its commands, where it migrates in place: it builds, stops the REST core and the coordinator, migrates with the same `run --rm --no-deps migrate`, and then recreates `api`, `mcp` and `app` one at a time with `--no-deps --force-recreate`. It does not stop the MCP server for the migration, so a held stream would run through the migration, with the REST core away, and end at the recreating of `mcp`. That is a third shape, which no run here took. Writing the steps, and whether every migration may be applied under the old servers, is for the change that turns streams on.
- **What the `up` did, and what it was not tried with.** In each of the four upgrades that replaced servers, the one-command one among them, it recreated the migrator, the REST core, the MCP server, the GUI, the coordinator and the job that makes the monitor's role, every one of them before it started any. It took the REST core down before the MCP server, so that for a time the old MCP server was up with no REST core behind it. It ran the migrator, with the servers down, before it started the REST core: where the migrator had been run first, that was a second run with nothing to apply. The plugin's first command did the same with its three services. The brain was empty, and its coordinator ran no pass. Compose gives the coordinator 120 seconds to stop: an `up` with a pass running, or on a brain with rows to migrate, was not run. And `run` builds nothing where the service has an image already: by how compose works, and not by a run here, without the `build` before it, it would run the old migrator's image.
- **The server's own lines were followed, and some were lost.** The follower followed the `mcp` container's log across its replacements, and missed the last lines of some containers and all of one. The stop's two lines ("1 stream held open, not waited on", then "1 held stream closed") were kept for the plugin's row and for the first table's two upgrades with the scratch migration. Every end in the tables is by the collector's record, and every attempt by the client's own debug log. The kit's keyed readings are by the server's lines where they were kept, and by the old proxy's log, which was saved before the proxy's own scene. The first row is the exception: the collector's record of its end, a `stop`, was read once and not kept, and its time held in the table is by the proxy's record of the stream's request.
- **One run was spoiled and made again.** The first run of the plugin's row with no stream held was the plugin's second enabling on that stack, and gave the plugin a new secret. The REST core's preflight then failed with one problem, by its log, which was read once and not kept. Which problem was not read. A call of the session's was answered 500, and the MCP server's kept lines have the REST core refusing its connection. The troubleshooting of `plugins/example/README.md` has such a failure for a changed secret. The plugin's role was given the password of the new secret, as the troubleshooting says to, and the REST core then started. The row is the run made after.
- **Turns: twelve sessions, 41 turns, two tools.** On `haiku`, which the client took as `claude-haiku-5-5`, at a cost of 9.9 cents in all, as it gives it. Each turn asked for one call of `brain_info` or of the plugin's `example_recent`. The maintainer's word for turns, of 2026-12-03, was for SMD-4493's runs: the author took it to reach these, and told them so after the runs, with the cost. They have not spoken to it.
- **Not measured:** when a keyed request is first served after each command; when the REST core stopped and answered again at each, and so how long a call fails; a write by an old server on a migrated schema; a session holding a call in flight at the stop; more than one session, or more than one end of a stream in a session, and so the five reopens an hour; a stack with no collector; a release install's `pull` in place of `build`; a tunnel; any other client.
- The scripts that ran the scenes are not in the repository. To repeat a row: a session started with `--strict-mcp-config` and one HTTP server by key, on a stack whose MCP server holds streams, and the row's commands.

## The real client against the server as it ships, measured 2026-12-16 (SMD-4347)

A dated addition, SMD-4347's PR 2b-2, which has the MCP server hold listen streams. The section of 2026-12-14 ran these changes on a stack whose MCP server was made to hold streams by the suite's switch, and by commands that no document gave. Here three of them are run again on the server as that pull request builds it, which holds streams by its own constant, with no override; and by the documents as that pull request leaves them. A session of Claude Code 2.1.349 on macOS, headless, was connected by the stack's scratch key, in a header, through the stack's published port on loopback, and so through its forwarder and proxy. Its turns were on the model `haiku`, each asking for one call of one tool, as on 2026-12-14. "Holds" is the count of the brain's tools the session's output gives as each turn begins. The stack ran a collector, and each end of a stream is by the collector's record of it. "After the end" is from the client's own line for its stream's end to its own line for the attempt. Each row was run once.

### The three changes of the ticket, by the documents

| The change | The stream | `subscriptions/listen` after the end | The session's tools |
| --- | --- | --- | --- |
| A plugin enabled as `plugins/example/README.md` says: its two lines in the env file, `up -d migrate api mcp`, then `up -d --force-recreate --no-deps app` | Ended `stop`, with its closing frame, 20.4 s held | 6.02 s: opened | Listed at once. Holds 64 before and 67 after. Asked for the plugin's `example_recent` before, it answered that it had no such tool. Asked after, it called the tool and was answered |
| A key's scope edited in the env file, write to read: `up -d`, which recreated the REST core and the coordinator | Not ended. Held 108.2 s in all, the last 90 of them after the server first listed 35 tools for that key | None: no end | Holds 67 at its next turn, whose call came 85 s after the server first listed 35 |
| The same session, and then `up -d --force-recreate --no-deps mcp`, which `deploy/README.md` now gives for a scope edit | Ended `stop`, with its closing frame | 6.02 s: opened | Listed at once. Holds 35 |
| An upgrade with a migration that takes 20 s, by the four commands `deploy/README.md` gives (five were tried on this pull request's fourth review and not kept: "The same upgrade in five commands", below): `build` with the commit named on it, `stop api coordinator`, `run --rm --no-deps migrate`, then `up -d --wait` | Held through the build, the stop of the REST core and the migrator's 21 s. Ended `stop`, with its closing frame, as the `up` began, 41.2 s held | 6.05 s: opened | Listed at once. Holds 67, as before; its next call was answered by the new build |

"With its closing frame" is by the client's own line, "closed gracefully (server shutdown)". Each list is the client's own doing, by its line "Synthesized tools refetch (no notification received)".

### Streams asked by curl, and two stops

No client here: each stream was a `subscriptions/listen` on the 2026-07-28 revision, asked by `curl` under the scratch key through the published port, as CI's dashboard step now asks its own.

| The stop | What each of three clients read | The MCP server's own lines |
| --- | --- | --- |
| The MCP server by itself: `stop mcp` | Its closing frame, and a clean end, 22.3 s after it asked | "3 streams held open, not waited on"; three `listen_end` lines, each `stop`, 22.2 s held; "stopped in 0.0 s; no database pool was opened; telemetry sent; 3 held streams closed; exit 0". One request's line for each stream, `ok`, written as it opened |
| The whole stack: `stop` | No closing frame: the transfer was closed under it (`curl`'s exit 18), 20.2 s after it asked, within a second of the command's start | Three `listen_end` lines, each `client`, 20.2 s held. Then its own stop, with no stream left: "stopped in 5.0 s; no database pool was opened; telemetry not all sent within 5000 ms; exit 0" |

The whole stack's `stop` took 11 s. Compose reported the forwarder stopped before the proxy and both before the MCP server, and the collector before the MCP server too. So at a whole stack's stop a stream is dropped by what stands in front of the MCP server, with no frame, and the server records the client as gone. The MCP server's flush then waits out its 5 s on a collector that is no longer there.

### An upgrade that changes the dashboard

By the same four commands, to a copy of the tree with one word added to one panel's description, which changes `lgtm`'s label. Two streams were held by `curl`, and no client was run. The `up -d --wait` took 38 s. Compose reported the collector and the MCP server recreated 6 ms apart, and started them 1.1 s apart.

- **The old MCP server's stop took 5.0 s, by its own line.** It was signalled as the `up` began, with "2 streams held open, not waited on", and its last line was "stopped in 5.0 s; no database pool was opened; telemetry not all sent within 5000 ms; 2 held streams closed; exit 0". Its flush had no collector to send to. Each client read its closing frame at that stop's end, 34.1 s after it asked.
- **Its count of streams stood for five minutes after it.** Read at the collector by server instance about every 20 s, twenty readings, of which one returned nothing: the old server's series read 2, and the new server's 1 once one new stream was asked of it, 45 s after the `up` began. The old series was last read 296 s after the `up` began, and was gone at 317 s. So the two stood together for a little over four minutes, a sum of 3 where one stream was open. The sum itself was not asked for. The old server's last export, the 0 it sends at its stop, did not arrive.
- **The collector has no record of those two ends.** The old server wrote a `listen_end` line for each as its drain ended, `stop`, 29.0 s held, 5.0 s before the frames went. Their log records were in the export that was lost, and the container's own log went with the container. A script of the scenes that follows the `mcp` container's log across its replacements kept the lines.

### The same upgrade in five commands, the REST core replaced first (2026-12-17)

Run on that pull request's fourth review, whose reader asked why the REST core is not replaced before the MCP server, as `deploy/canary.sh` replaces them. The fifth review's reader then showed that the canary's script waits for neither: it recreates the two one after the other, and has an old MCP server in front of a new REST core for as long as its second command takes to stop the MCP server, which the script does not bound, and compose only from the moment it asks for the stop, at that service's stop grace: a request's width in the one run that showed it (the section of 2026-11-18). The operator's page gives the four commands; this run stands as measured, and what it rests on is in `docs/mcp-listen-streams.md`, "As built in PR 2b-2". The same scratch stack brought up again from the tree as that pull request's third review left it (git's tree `aac0c2394`), with no plugin enabled, where the example plugin was in the four commands' run (64 tools here, 67 there). The same client and key, once: `build` with the commit named on it, `stop api coordinator`, `run --rm --no-deps migrate`, `up -d --wait --no-deps api`, then `up -d --wait`. Podman 6.2.0 and Docker Compose v5.8.1, read at the run.

| The command | The stream | The session |
| --- | --- | --- |
| `stop api coordinator`, then the migrator, 21 s | Held | A call about 7 s into the migrator's run was answered 500, as in the four commands' run |
| `up -d --wait --no-deps api`: the REST core recreated in 0.1 s and started 0.4 s after, healthy 31.6 s after that, the command 33 s in all | Held | A call 4 s after the command's end, through the old MCP server to the new REST core, was served, and its answer gave the new build's name. The two builds were one code, a scratch migration apart: the call shows nothing of two releases |
| `up -d --wait`: the migrator, the GUI, the MCP server, the coordinator and the job that makes the monitor's role recreated, and not the REST core, which kept its container | Ended `stop`, with its closing frame, 97.5 s held, 0.4 s after the command's first line | 6.13 s after the end: opened. Listed at once. Holds 64, as before; its two calls after were answered by the new build |

- **The REST core's start and preflight were over before the stream ended.** In the four commands' run they fell after it, inside the client's 12 seconds. Here the last command left the REST core alone.
- **What was inside the 12 seconds:** by compose's lines, each with the time it was printed, the MCP server's recreating took 1.6 s from its first line, the migrator's second run 0.8 s from its starting to its exit, and the MCP server was started 0.9 s after that. The new MCP process wrote its start line 3.7 s after the client's line for the end, where it was 1.05 s in the four commands' run. This run's own lines account for its 3.7 s: 1.1 s from that line to the MCP server's container recreated, 0.25 s for two other containers', 0.8 s for the migrator's second run, 0.85 s to the container's start, and 0.65 s to the process's line. The two are one run each, and do not rank the two orders.
- **Every stop came before any start** in this command too: the last "Recreated" is printed before the first "Starting".
- **Thirty of the REST core's 33 seconds are podman's.** Its container was started 0.5 s after the command began. Compose reported it healthy 31.6 s later; in the dashboard's upgrade above it was 30.8 s. `deploy/compose.yaml` has why: its checks are probed every second while a service starts, by a start interval that podman drops, so a check that fails its first probe is next made at the REST core's own interval, 30 s. Under Docker the command should return in seconds; that was not run. When the REST core first served a request was not read.
- **Turns:** one session, five turns, 1.6 cents, sent after the maintainer was told that about that many would be.
- **The REST core's start on a brain with rows, read and not run (2026-12-17, the sixth review).** The four commands have the REST core's start, preflight included, inside the client's 12 seconds, and no run here had a brain with rows. The two brains this project runs for itself have them, more than five thousand thoughts each by its own `brain_info`, and a local model server, by its preflight's line. By podman's time for each REST core's container's start and its stamp on that server's start line, one start each: 1.27 s and 2.94 s. The preflight's own last line is 0.15 s before the start line in both. Nothing was run on either brain for this: the times are of starts already made.
- **The last command where the REST core's preflight refuses (2026-12-17, the eighth review).** The operator's page said what the command reports where it does not come healthy, and no run had shown it: every upgrade here came healthy, and each was given `--wait-timeout 300`, which the page's command does not have. So the scratch stack was brought up again from the tree as the seventh review left it (git's tree `3bead84ec8af`), with no session of any client, and `OB1_TIER=nonsense` put in its env file: a setting the REST core's preflight refuses, and one that has compose recreate the REST core and the coordinator and not the MCP server. `up -d --wait` with no `--wait-timeout` ended 11 s after it began, exit 1, its last line `container ob1-4347-api-1 exited (1)`. With `--wait-timeout 60` it ended after 10 s with the same line and exit. Podman restarted the REST core's container all the while, more than thirty times in the first 20 s by its count, and the container's log had the preflight's remedy for the setting each time. The MCP server stayed healthy, and a keyed `/health` through the proxy was answered 200; what record it gave was not read. With the setting out again, `up -d --wait --wait-timeout 300` came healthy in 32 s. Once each, with podman 6.2.0 and Docker Compose v5.8.1. Not run: a container that starts and never comes healthy, where the wait has only its timeout or the health check's own failing to end it; a failing start in an upgrade's last command, which replaces the MCP server too; and Docker's own engine.

### What these show

- **Each of the three changes was listed with no reconnect, on the server as it ships.** The client's first attempt, 6.02 to 6.05 s after the end, was served each time (6.13 s in the five commands' run). The plugin's tool was called in the same session, and the narrower scope's 35 tools replaced the 67. This is the ticket's second Verify line, on a server that holds streams with no switch of the suite's.
- **The four commands held the stream through the migration.** The stream ended only as the last command began. The new MCP process wrote its start line 1.05 s after the client's line for the end. The commit was named on the `build` alone, and the `up` after it, naming none, recreated the servers on the new image: the session's next call gave the build's name.
- **While the REST core was stopped, a call was answered 500.** The session's call, under 7 s into the migrator's run, failed with "Error POSTing to endpoint: Internal Server Error". The MCP server's line for it has status 500 and no caller, and its log says "POST a route failed", with `getaddrinfo ENOTFOUND`: a stopped container's name does not resolve. (The log's other line of that time, "the caller could not be found", 6.7 s before, is of the scene's own keyed reading of `/health`. The section first gave it as the call's, and so did the operator's page.) The client wrote "HTTP connection dropped after 27s uptime" and kept its stream, which the server ended 14 s later, at its stop. Its two calls after the upgrade were served. The old MCP server's pass fell in that time, 0.1 s before its stop, and wrote its line that the REST core was not reached.
- **A scope edit by itself ends no stream,** as on 2026-12-14.
- **A stop of the MCP server sends every stream its frame; a stop of the whole stack does not.**

### How, and what is thin

- **Whose clock.** The migrator's 21 s is by the scene's own clock, in whole seconds, around the command: the migrator's log has no times, and the 20 s is the scratch migration's `pg_sleep`. The new MCP process's 1.05 s is from the client's line for the end to the time podman gives the server's start line: two clocks, which read within about 10 ms of each other wherever both have one event.
- **Once each, one version, one kind of caller.** Four rows in three sessions, each headless, on macOS, at 2.1.349, connected by a key. A token caller and an interactive session were not run.
- **One scratch stack,** built from the pull request's tree as it was staged before these runs, a copy made outside any checkout: git's tree `5d172a531a01`, over main `0d2a4e89b`. Its MCP server's command was the image's own, `../mcp-server/index.ts`, with no preload. No file a server runs was changed after the copy was made. The first review changed three descriptions in the dashboard after it, and so the dashboard's copy in `deploy/compose.yaml` and `lgtm`'s label. Podman and Docker Compose on macOS (6.2.0 and v5.8.1 as read on 2026-12-14 and again on 2026-12-17, and not read on the day), the stack's `lgtm` container its collector, metrics exported every 5 seconds, its model endpoint a local stub, the brain empty. The example plugin stayed enabled after the first row.
- **Three things were scratch,** each in a copy of the tree and never in the repository: a migration that runs `pg_sleep(20)` and changes nothing but the ledger; a made-up name given as `OB1_GIT_SHA` on each upgrade's `build`, which makes the server image a new one; and, for the upgrade that changes the dashboard, one word added to a panel's description.
- **Not run again: the three changes on a server that holds none.** The section of 2026-12-14 has them, at 2.1.347: the session sent no listen and no list. The suite holds that an entry made to hold none declares `tools.listChanged: false`.
- **Turns: three sessions, eleven turns,** on `haiku`, at a cost of 3.4 cents in all, as the client gives it. The maintainer was told before the runs that about that many would be sent, and had not spoken to it when they were made.
- **Not measured:** an upgrade by either set of commands on a brain with rows, with the orchestration, the `jev` or the `auth` profile on, between two releases whose server code differs, or with a pass of the coordinator running at its stop; the REST core's preflight in a run of this kit (it was read from two starts of the project's own brains: above); a release install's `pull` in place of `build`; a migrator that fails, with the REST core stopped; a last command whose container starts and never comes healthy (one whose REST core's preflight refuses was run on the eighth review: above); the one-command upgrade again; a session holding a call in flight at the stop; more than one session; a tunnel; any other client; anything under Docker's own engine, every run here being under podman. Nor, of what the operator's page now says beside these runs: the dump its table gives, or a restore, which it does not describe; a `down` of the whole stack; the authorization server's commands that recreate `mcp`; an upgrade that changes a route, which recreates the proxy in the same `up`; when a keyed request was first served after a stream's end; and either alert rule's state.
- The scripts that ran the scenes are not in the repository. The pull request's record says where they and the kept logs are.
