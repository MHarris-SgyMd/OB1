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

- **Today's `/mcp` leaves Claude Code stale.** It is 2025-era, has no session and offers no stream, so there is no channel and nothing to expire. This is read from the probe's copy of that wiring, on SDK 2.4.0 and again on 2.1.0, the brain's pin, with the same result. The brain's own server was not run.
- **Serving 2026-07-28 does not fix that by itself.** A 2026-07-28 server that sends no notification leaves Claude Code as stale as today's, whatever `ttlMs` it answers, until a listen stream happens to drop.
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

And with no stream held, the probe started `LISTEN=off` so that it declares `tools.listChanged: false` as the brain's server does today:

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

So in every procedure that replaces the MCP server but two, an attempt at 6 seconds may still be refused and those at 8 and 12 are served. With `restart: true` only the attempt at 12 would be, by half a second. With a migration that takes time, applied by the same `up`, none is: in one `up` compose stopped the REST core, then the MCP server, and started both at the end, the migrator's run between. And a key's scope, edited as the stack stands, changes a tool list without replacing the MCP server at all; with the label it replaces both.

A keyed request failed for longer than the MCP server was away, the REST core being replaced first: 12.6 and 12.3 seconds in the two canary-order runs (one request in the second was served between the two replacements), 14.0 with the plugin, 11.8 in the upgrade's shape. In the plugin's and the upgrade's runs the MCP server went on answering for 7 and 5 seconds after the REST core had stopped, and a keyed request was still refused for 0.3 seconds after its return.

`deploy/canary.sh` itself was not run: its two commands were, on a running stack. No run had a migration of the core's to apply; the plugin run applied the example plugin's own, if its README is right, and the 15-second migrator is the stack's own behind a wait. The slow migrator and the two rows after the scope edit were made with compose override files kept outside the tree: none of the three settings is in `deploy/compose.yaml`. The order compose replaces services in is what was seen on Compose 5.8; its documentation promises the replacing, not the order. Adding the label replaced `mcp` once, 6.1 s.

This is one machine and an idle stack, with no collector running.

### How, and what is thin

- The probe's controls `down/N`, `busy/N`, `fault/N`, `refuse/N` and `cut/N` and its `LISTEN=off` mode (`evals/mcp-clients/probe.ts`). `selfcheck.ts` holds, in each mode: what each of the five answers while it is away (the status or the closed port, and for `down`, `busy` and `fault` whether the body is plain text or a JSON-RPC error); that `down`, `busy` and `fault` last about what they were asked to, checked 1.5 s into two seconds and 0.3 s after; and that each changes the tool set. With a stream it also holds that each of the five ends a held stream as it should. It does not hold that the 2025-era sessions are forgotten. The 3-second run and one of the 20-second 502 runs were one-turn runs (`run-claude-code.sh`); the rest were two-turn runs (`run-claude-code-turns.sh`), the outage begun 30 s into the first turn's idle time and the second turn sent after it. The two interactive runs were driven through a terminal by an `expect` script, which also opened the `/mcp` panel before and after the second turn. In the run with a stream the first panel was not seen: the client had raised a dialog of its own, which took the keys, and one of them confirmed it. That script is not in the tree. Run against a stand-in client, it could still be made to press Enter on a dialog it had not read, and typing into a person's real session is not worth that: an interactive run is three things typed by hand, which the probe's header gives. Two further runs made while it was being mended, an interactive session whose stream was ended with the server still up, each asked again at 6.0 s and listed at once, as a headless one does.
- The probe was extended three times during the day. The 502 runs of 3, 7, 11 and 20 seconds and the closed-port runs of 7 and 20 were made before `busy`, `fault`, `cut` and `LISTEN=off` existed; what `down` and `refuse` do to a client did not change, though the 502's content type and the log's fields did.
- `cut/N` drops a stream with no closing frame. The 2026-11-14 table's row "every listen stream cut" used `drop`, which ends each with its frame: its 6 seconds is the first row's here. As it drops its connections `cut` closes its port and opens it again at once, and a connection made between the two is refused, where a proxy in front of a server that died would answer 502. A test client that connected the moment its stream dropped met that in 5 of 680 tries in one review's runs, and in 21 and 23 of 300 in another's (SMD-4493). The run in the row marked "dropped" has its first attempt, answered 502, 1.0 s after the drop, which is when this client first asks after a reset with the port never closed (the section of 2026-11-24): nothing suggests that it met the closed port, though an attempt the port refused would have left no line in the log.
- A one-turn run cannot wait long: the headless session refuses a long sleep in the foreground. `sleep 110` was not run at all; `sleep 50` the model ran in the background, and waited. A two-turn run waits outside the session.
- Twenty-two sessions in all: the eighteen in the tables, two of them interactive, each case once but the 20-second 502 and the 500; two spoiled; and the two made while the interactive script was being mended. Sixteen timed restarts of the stack. The 7-second busy run's script was edited while it ran and ended with a shell error after its second turn; the probe's log of the run is whole.
- Not measured: an outage between 12 and 20 seconds behind a 502; a closed port for longer than 60 seconds interactive, or 180 headless; what the `/mcp` panel shows while a server is held as failed; a client whose own path to the server drops; more than one outage in a session, and so the five reopens an hour (more than one end in a session was run since, and the five met: the section of 2026-11-24); a stream held through the stack's forwarder and proxy, or one a proxy drops; the edge's 503 for a token while the authorization server is away; any other client; the brain's own server, which holds no stream yet. `docs/mcp-listen-streams.md` is the decision this was measured for.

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
- **Once another process had signed in again, the stopped session's calls were served** (C1 turns 3 and 4; C2 turn 5). C1's call, 2.3 seconds after the new token, was served. C2's call, 2.3 seconds after its scene's new token, was refused, the session finding no token in the store, and its next, 49.3 seconds after, was served. C2 had cleared the store itself half a minute before the sign-in and had read it 10 seconds before the refused call, where C1 had last read it 69 seconds before: which of those made the difference is not told apart, nor whether the client keeps what it read of the store for some seconds.
- **The stream did not come back with the calls** (C1, C2). Neither sent a listen after its third: C1 in the 61 seconds after the new token, two served calls among them, and C2 in its 60, one served call among them. C1 was not stopped when its scene ended: it sent no listen in the 21 minutes 47 seconds from that token to its end, and no request of any kind in the 20 minutes 58 seconds after its last call, the last 67 seconds of that by its own log alone. Calls served and no stream is what the gate found of a stopped client. The client gives its status for the server as each turn begins, so it shows the call before. It was `connected` at the turn whose call was first refused, for C1 and C2 alike, three refused listens behind it; `needs-auth` at the turn after a refused call, whether that turn's own call was then served (C1 turn 3, C2 turn 5) or refused (C2 turn 4); and `connected` again at C1's last.
- **A call under the token of a revoked grant was served** (C2 turn 2, 3.1 seconds after the revocation). The MCP server had traded that token before the revocation, and keeps a trade until 5 seconds before the token's expiry (`mcp-server/exchange.ts`), so the authorization server was asked nothing. A trade made after a revocation was not run: by the code it is served too, the authorization server checking the token and not its grant.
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
- Each stream was ended by an operator's order, since nothing yet ends the streams of a revoked grant. The fourth PR's own refusal of a listen, of a listed grant, is not built. (Built since: the refusal in SMD-4493's PR 4c-1, under the code -32001 where the eighth scene's was the bound's -32603, and the ending of an ended grant's streams in its PR 4c-2: `docs/mcp-listen-streams.md`, decision 5. The real client has met neither.) Its shape was run in the eighth scene, as the refusal a caller meets at its bound, with a script holding the name's places.
- In the first scene the proxy's record was of the token endpoint and not of the revocation endpoint, so "sends nothing" there is of `/mcp` and the token endpoint. The four requests at `/mcp` as the second sign-in began, a `server/discover` answered 401 and three with no method answered 200, are read as the sign-in process's own: session A's log has no line then. The proxy's line for that sign-in's token was not kept.
- Headless. Not run: an interactive session, what its `/mcp` panel shows or offers after the 401, and a sign-in again from inside the session that was stopped.
- Not run: a session whose stream is ended after its grant is revoked on the page of grants and before any sign-in again, its token still good and in the store, with the decision's own refusal: the eighth scene has the client's side of it, at the bound, and the rest is the MCP server's side's to run; a sign-in again left open past the 10 minutes, with the end coming then (the fourth scene's came 10 seconds in); what starts a stopped session's stream again short of a new session; a tool call after a plain sign-out, with no sign-in begun (S7 was sent no turn, and C1 and C2, which ran on past the fifth and sixth scenes' sign-outs, were sent none after); a tunnel; any other client.
- The scripts that ran the scenes are not in the repository. To repeat one: a scratch stack with the `auth` profile and the change above; `claude mcp add --transport http` and `claude mcp login --no-browser` under a pseudo-terminal, from a configuration directory of its own (`CLAUDE_CONFIG_DIR`); the sign-in's two pages completed over HTTP; a session started headless with its input held open and no turn sent (for the fifth and sixth, turns written to that input, on `haiku`, with no built-in tool and the one tool of the brain allowed), its debug log kept (`--debug-file`); the grant revoked at the admin listener's `POST /grants/<id>/revoke`; the stream ended with `end_listen_streams`.
