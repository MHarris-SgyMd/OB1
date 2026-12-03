---
type: changed
bump: patch
tickets: [SMD-4493]
migrations: []
---

## Changelog

Measured, before the build that ends the listen streams of a grant that was revoked or signed out of: Claude Code whose grant is revoked finds its token lapsed, has its refresh token refused, asks for its stream three times, each answered 401, and stops; a sign-in again from another process reaches a session that is still asking, and not one that has stopped (SMD-4493). `docs/mcp-client-refresh.md` has the three scenes, and `docs/mcp-listen-streams.md` the maintainer's three answers on that build. Nothing served changes.

## Record

A token refused is measured with the real client, and the maintainer's answers on an ended grant's streams are on the design page (SMD-4493)

PR 4a of SMD-4493, the first of three for its decision 5. SMD-4493's record has the pull requests through PR 3a, and PR 3b has its own. This one builds nothing: it runs the measurement that decision set before its build, and writes down what the maintainer answered on 2026-12-03.

**What changed in PR 4a.**

- `docs/mcp-client-refresh.md` has a dated section, "A token refused, and a sign-in again": three scenes, each a table of times with whose record each is from, the two 401s the stack gives, what the scenes show, the sign-in main refuses, and what is thin.
- `docs/mcp-listen-streams.md`, decision 5, has three new layers. The first is the maintainer's: a sign-out's grant is listed and its streams ended; a grant ended for an authorization code used twice is listed too; the measurement is of a token refused; and the fourth PR is started. Seven bullets those answers change are marked †, one of them under decision 3. The second is the author's: the four ways a grant gets on the list, the cut, the measurement's result and its reading against the gate, and what is left for the next side to settle. The third is the maintainer's again: what they answered on the measurement, with two bullets of the second marked † for it.
- The same page's headline of decision 5, and its paragraph on a stream that outlives its credential, say what is decided now. Five notes on the two pages say what is run since.

**Why.** The gate of the second pull request ran on a probe with no credentials, so it could not refuse a session as a token is refused. Decision 5 ends the streams of an ended grant, and its client meets that refusal once its token lapses. The maintainer set the measurement before the build, and said the build comes back to them if the client differs from the gate.

**Measured after.** 2026-12-03, three scenes, each once, on a scratch stack with the authorization server at main's `58b3e21e` and one scratch change to it (below), through its proxy on loopback, its MCP server holding streams by the suite's own switch. Claude Code 2.1.335 on macOS, headless, from a configuration directory of its own, sent no turn. By scripts outside the tree.

- **The grant revoked.** The stream stayed open, and the client sent nothing, for the 11 minutes from the revocation to an operator's order, its token lapsing meanwhile. The order's pass ended the stream. The client found its token lapsed, had its refresh token refused, and cleared the tokens it had stored. Its three listens, 6.2, 8.3 and 12.3 seconds after the end, were each answered 401. It sent nothing in the 5 minutes 21 seconds after, nor in the 4 minutes 20 seconds after another process signed in again. A new session had its stream at once.
- **A sign-in again, the session running.** The second sign-in revoked the first grant: two requests at the revocation endpoint, 200 and 400, and the grant gone from the list. The session's stream, ended by an order 78 seconds on, was open again 6.3 seconds after the end under the second sign-in's token, read from the store with no refresh.
- **The control.** A good grant, the token lapsed, the stream ended by an order: the refresh was served, and the stream was open again 6.5 seconds after the end.
- **For the stream that is what the gate found of a refusal:** three attempts on that timing, then a stop. The gate's other part, calls served after the stop, was not run: no scene sent a turn, and the stopped client held no token. Asked whether that differs from the gate, the maintainer answered no, 2026-12-03: the build goes on.
- **On main as it is, this client cannot sign in to the authorization server.** Its metadata document names loopback redirects without a port and no `application_type`, it sends one with a port, and the library allows that only to a `native` client: 400, `invalid_redirect_uri`, kept from the stack before the change. The scenes ran on a scratch copy of `deploy/auth/server.ts` with one change that admits it. The maintainer, the same day: until it is fixed, the next two pull requests' runs with the real client on such a copy meet Verify.

**Review passes.** One, of two independent readers with a copy of the commit and the evidence, neither shown the other's report. What each read and ran is in the commit's body.

| pass | finding | caught | fix |
| -- | -- | -- | -- |
| 1 | "the same as the gate" was said of the whole result, where the run bears it for the stream alone: the gate's stopped client had its calls served, and this one held no token and was sent no turn. The pages say which part is the same, and the rest goes to the maintainer | run-it | 71a0328c |
| 1 | that this client's sign-in again is a sign-out, which the maintainer's answer now lists, was left for a later pull request to measure and rested on nothing kept. Run, with a control, and kept: the running session took up the new token | cold read | 71a0328c |
| 1 | the maintainer's layer held two sentences of the author's, one of them wider than what they picked ("every way a grant ends"). The layer keeps their answers alone, and the four ways are named in the author's | cold read | 71a0328c |
| 1 | the page's headline of decision 5, its paragraph on a stream that outlives its credential, and three bullets still said what the answers had changed. Two are rewritten and three marked | run-it | 71a0328c |
| 1 | the sign-in main refuses, the revocation requests and the 401's shape were stated with nothing kept, and the first scene's filter could not have shown a revocation. Each is kept from a second stack, and the page says what the first scene's record was of | run-it | 71a0328c |

**Not taken.**

- The scratch change in the repository. How the brain should admit this client is SMD-4813's to decide.
- The scripts that ran the scenes. They drive the real client and a scratch stack, and hold nothing. The section says how to repeat one.
- A sign-in through a browser, which the option named. A script completed it over HTTP on the authorization server's own pages. The client's login, its listener and its token store were its own.
- A tool call in any scene: the configuration directory had no model signed in. An interactive session, and a second run of any scene.
- The two bullets of 2026-11-24 that say a 401 was not run. They are in a layer the maintainer settled, and say what the gate had not run then.
- A section in SMD-4493's own record, which stays as main has it (SMD-4630).

**Follow-ups.** SMD-4813: Claude Code cannot sign in to the authorization server.
