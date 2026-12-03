---
type: changed
bump: patch
tickets: [SMD-4493]
migrations: []
---

## Changelog

Measured once, headless, with Claude Code 2.1.335, before the build that ends the listen streams of a grant that was revoked or signed out of. A client whose grant is revoked and whose stream is then ended finds its token lapsed, has its refresh token refused, asks for its stream three times, each answered 401, and stops. A sign-in again from another process revokes the earlier grant before its pages are opened: a session whose stream is ended after the sign-in completes reopens under the new token, and one whose stream is ended before it completes gets three 401s and no stream again (SMD-4493). `docs/mcp-client-refresh.md` has the four scenes, and `docs/mcp-listen-streams.md` the maintainer's answers on that build. Nothing served changes.

## Record

A token refused is measured with the real client, and the maintainer's answers on an ended grant's streams are on the design page (SMD-4493)

PR 4a of SMD-4493, the first of three for its decision 5. SMD-4493's record has the pull requests through PR 3a, and PR 3b has its own. This one builds nothing: it runs the measurement that decision set before its build, and writes down what the maintainer answered on 2026-12-03.

**What changed in PR 4a.**

- `docs/mcp-client-refresh.md` has a dated section, "A token refused, and a sign-in again": four scenes, each a table of times with whose record each is from, the two 401s the stack gives, what the scenes show, the sign-in main refuses, and what is thin.
- `docs/mcp-listen-streams.md`, decision 5, has four new layers. Two are the maintainer's. First, their answers to the three things that decision left to ask: a sign-out's grant is listed and its streams ended; a grant ended for an authorization code used twice is listed too; the measurement is of a token refused; and the fourth PR is started. Then, their answers on the measurement: the part of the gate's result no scene ran does not count as differing from it; runs on an authorization server with the scratch change meet Verify until the sign-in is fixed; and a ticket for it. Two are the author's: the measurement with what the author makes of the answers, and what the second review found after them. Nine bullets are marked †, and the author's layer says what each mark leaves standing.
- The same page's headline of decision 5, and its paragraph on a stream that outlives its credential, say what is decided now. Five notes on the two pages say what is run since.

**Why.** The gate of the second pull request ran on a probe with no credentials, so it could not refuse a session as a token is refused. Decision 5 ends the streams of an ended grant, and its client meets that refusal once its token lapses. The maintainer set the measurement before the build, and said the build comes back to them if the client differs from the gate.

**Measured after.** 2026-12-03, four scenes, each once, on three bring-ups of a scratch stack with the authorization server at main's `58b3e21e` and one scratch change to it (below), through its proxy on loopback, its MCP server holding streams by the suite's own switch. Claude Code 2.1.335 on macOS, headless, from a configuration directory of its own, sent no turn. By scripts outside the tree. An operator's order stood in for the end that decision 5 will give.

- **The grant revoked.** The stream stayed open, and the client sent nothing, for the 11 minutes from the revocation to an operator's order, its token lapsing meanwhile. The order's pass ended the stream. The client found its token lapsed, had its refresh token refused, and cleared the tokens it had stored. Its three listens, 6.2, 8.3 and 12.3 seconds after the end, were each answered 401. It sent nothing in the 5 minutes 21 seconds after, nor in the 4 minutes 20 seconds after another process signed in again. A new session had its stream at once.
- **A sign-in again, completed at once, the session running.** The second sign-in revoked the first grant before its pages were opened: two requests at the revocation endpoint, 200 and 400, and the grant gone from the list. The session's stream, ended 78 seconds after the new token was stored, was open again 6.3 seconds after the end under that token, read from the store with no refresh.
- **A sign-in again that takes a person's time.** The pages were left unopened 2 minutes 30 seconds, and the session's stream was ended in that time. It found no token in the store, sent three listens, each answered 401, and stopped. The sign-in completed 2 minutes 9 seconds later, and the session asked for nothing in the 3 minutes 16 seconds after. So the answer that lists a sign-out goes back to the maintainer, and the listing of a sign-out is not built before they answer.
- **The control.** A good grant, the token lapsed, the stream ended by an order: the refresh was served, and the stream was open again 6.5 seconds after the end.
- **For the stream that is what the gate found of a refusal:** three attempts on that timing, then a stop. The gate's other part, calls served after the stop, was not run: no scene sent a turn, and the stopped client held no token. Asked whether that differs from the gate, the maintainer answered no, 2026-12-03. They had been told no turn could be sent, which was wrong: the scratch configuration is signed in, and the author chose to send none.
- **On main as it is, this client cannot sign in to the authorization server.** Its metadata document names loopback redirects without a port and no `application_type`, it sends one with a port, and the library allows that only to a `native` client: 400, `invalid_redirect_uri`, kept from the stack before the change. The scenes ran on a scratch copy of `deploy/auth/server.ts` with one change that admits it. The maintainer, the same day: until it is fixed, the next two pull requests' runs with the real client on such a copy meet Verify.

**Review passes.** Two, each of two independent readers with a copy of the commits and the evidence, neither shown the other's report nor an earlier pass's. What each read and ran is in its commit's body.

| pass | finding | caught | fix |
| -- | -- | -- | -- |
| 1 | "the same as the gate" was said of the whole result, where the run bears it for the stream alone: the gate's stopped client had its calls served, and this one held no token and was sent no turn. The pages say which part is the same, and the rest goes to the maintainer | run-it | 71a0328c |
| 1 | that this client's sign-in again is a sign-out, which the maintainer's answer now lists, was left for a later pull request to measure and rested on nothing kept. Run, with a control, and kept: the running session took up the new token | cold read | 71a0328c |
| 1 | the maintainer's layer held two sentences of the author's, one of them wider than what they picked ("every way a grant ends"). The layer keeps their answers alone, and the four ways are named in the author's | cold read | 71a0328c |
| 1 | the page's headline of decision 5, its paragraph on a stream that outlives its credential, and three bullets still said what the answers had changed. Two are rewritten and three marked | run-it | 71a0328c |
| 1 | the sign-in main refuses, the revocation requests and the 401's shape were stated with nothing kept, and the first scene's filter could not have shown a revocation. Each is kept from a second stack, and the page says what the first scene's record was of | run-it | 71a0328c |
| 2 | the cost of a sign-in again, "one reopening", was a script's, which completed the sign-in 0.4 of a second after the client had revoked its grant. Run with the pages held 2 minutes 30 seconds: the session's stream, ended in that time, did not come back. The answer on a sign-out goes back to the maintainer | cold read | pass 2's commit |
| 2 | "no turn could be sent" was never checked, and is wrong: the scratch configuration is signed in. The pages say the author chose to send none, and the maintainer is told | run-it | pass 2's commit |
| 2 | "the build goes on" stood as the maintainer's, where they had answered one question of three with "no". The inference is marked the author's | cold read | pass 2's commit |
| 2 | a † on a whole bullet retired text the build still needs, the refusal's shape was open though the reading against the gate rests on it, and nothing said which open line is which side's. The author's layer says what each mark leaves, binds the shape, and gives each side its lines | cold read | pass 2's commit |

**Not taken.**

- The scratch change in the repository. How the brain should admit this client is SMD-4813's to decide.
- The scripts that ran the scenes. They drive the real client and a scratch stack, and hold nothing. The section says how to repeat one.
- A sign-in through a browser, which the option named. A script completed it over HTTP on the authorization server's own pages. The client's login, its listener and its token store were its own.
- A tool call in any scene: none sent a turn, by the author's choice, so as to call no model on the maintainer's account unasked. An interactive session, and a second run of any scene.
- The two bullets of 2026-11-24 that say a 401 was not run. They are in a layer the maintainer settled, and say what the gate had not run then.
- A section in SMD-4493's own record, which stays as main has it (SMD-4630).

**Follow-ups.** SMD-4813: Claude Code cannot sign in to the authorization server.
