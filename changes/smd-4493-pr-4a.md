---
type: changed
bump: patch
tickets: [SMD-4493]
migrations: []
---

## Changelog

Measured, before the build that ends the listen streams of a revoked grant: Claude Code whose token is refused with a 401 tries its refresh token once, asks for its stream three times and stops, and a sign-in again gives a stream to a new session and not to the running one (SMD-4493). `docs/mcp-client-refresh.md` has the run, and `docs/mcp-listen-streams.md` the maintainer's three answers on that build. Nothing served changes.

## Record

A token refused is measured with the real client, and the maintainer's answers on a revoked grant's streams are on the design page (SMD-4493)

PR 4a of SMD-4493, the first of three for its decision 5. SMD-4493's record has the pull requests through PR 3a, and PR 3b has its own. This one builds nothing: it runs the measurement that decision set before its build, and writes down what the maintainer answered on 2026-12-03.

**What changed in PR 4a.**

- `docs/mcp-client-refresh.md` has a dated section, "A token refused, and a sign-in again": the run's timeline, the 401 as the stack gives it, what the run shows, what was seen while it was set up, and what is thin in it.
- `docs/mcp-listen-streams.md`, decision 5, has two new layers. The first is the maintainer's: their answers to the three things that decision left to ask. A sign-out's grant is listed and its streams ended; a grant ended for an authorization code used twice is listed too; the measurement is of a token refused. Four bullets those answers change are marked †. The second is the author's: the measurement's result, its reading against the gate, and what it found besides.
- The same page says in three more places that the 401 is run since, and that an operator's order was seen once with the real client.

**Why.** The gate of the second pull request ran on a probe with no credentials, so it could not refuse a session as a token is refused. Decision 5 ends the streams of a revoked grant, and its client meets that refusal once its token lapses. The maintainer set the measurement before the build, and said the build comes back to them if the client differs from the gate.

**Measured.** 2026-12-03, once, on a scratch stack with the authorization server at main's `58b3e21e`, through its proxy on loopback, its MCP server holding streams by the suite's own switch. Claude Code 2.1.335 on macOS, headless, from a configuration directory of its own, sent no turn. By scripts outside the tree.

- The client's grant was revoked 15 seconds after its stream opened. The stream stayed open, and the client sent nothing, for the 11 minutes to an operator's order. Its token lapsed in that time.
- The order's pass ended the stream, `ordered`, 711.3 seconds after it opened. The client tried its refresh token once, was refused, and cleared the tokens it had stored. Its three listens, 6.2, 8.3 and 12.3 seconds after the end, were each answered 401. It sent nothing in the 5 minutes 21 seconds after.
- A sign-in again from another process gave the running session nothing in the 4 minutes 20 seconds it was watched. A new session had its stream at once.
- That is what the gate found of a refusal: three attempts on that timing, then a stop for as long as it was watched. By the author's reading the build does not go back to the maintainer on that ground.

**Found besides.**

- On main as it is, this client cannot sign in to the authorization server. Its metadata document names loopback redirects without a port and no `application_type`, it sends one with a port, and the library allows that only to a `native` client: 400, `invalid_redirect_uri`. The run was on a scratch copy of `deploy/auth/server.ts` with one change that admits it. That change is not in this pull request.
- This client's sign-in again, and its sign-out, revoke its earlier grant at the revocation endpoint. By the maintainer's answer that grant is listed. So once decision 5 is built, a sign-in again in one session ends the streams of the install's other running sessions at the next pass. The option they picked did not say so.

**Not taken.**

- The scratch change in the repository, or a ticket for the sign-in it works around. Whether the brain should admit this client is a decision of its own.
- The scripts that ran the measurement. They drive the real client and a scratch stack, and hold nothing.
- A sign-in through a browser, which the option named. A script completed it over HTTP on the authorization server's own pages. The client's login, its listener and its token store were its own.
- An interactive session, a tool call under the refused token, a second run of any step, and a second session of the install through a sign-in again. The measurement's section lists them.
- A section in SMD-4493's own record, which stays as main has it (SMD-4630).
