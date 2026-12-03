---
type: changed
bump: patch
tickets: [SMD-4493]
migrations: []
---

## Changelog

Nothing served changes. Measured before the build that ends the listen streams of an ended grant, once and headless with Claude Code 2.1.335: a client whose stream is ended once its token is refused asks three times, each answered 401, and stops, and its tool calls are refused until someone signs in again. On it the maintainer has a signed-out grant's streams ended only once its last token has lapsed, 10 minutes on (SMD-4493). `docs/mcp-client-refresh.md` has the six scenes and `docs/mcp-listen-streams.md` the answers.

## Record

A token refused is measured with the real client, and the maintainer's answers on an ended grant's streams are on the design page (SMD-4493)

PR 4a of SMD-4493, the first of three for its decision 5. SMD-4493's record has the pull requests through PR 3a, and PR 3b has its own. This one builds nothing: it runs the measurement that decision set before its build, and writes down what the maintainer answered on 2026-12-03.

**What changed in PR 4a.**

- `docs/mcp-client-refresh.md` has a dated section, "A token refused, and a sign-in again": six scenes, each a table of times with whose record each row is from, the two 401s the stack gives, what the scenes show, the sign-in main refuses, and what is thin.
- `docs/mcp-listen-streams.md`, decision 5, has seven new layers. Four are the maintainer's, each of 2026-12-03. Their answers to the three things that decision left to ask: a sign-out's grant is listed and its streams ended; a grant ended for an authorization code used twice is listed too; the measurement is of a token refused; and the fourth PR is started. Their answers on the measurement: the part of the gate's result no scene had run does not count as differing from it; runs on an authorization server with the scratch change meet Verify until the sign-in is fixed; and a ticket is filed for it. And their answers on the second review: a signed-out grant's streams are ended only once its last token has lapsed, 10 minutes after the sign-out; and turns may be sent to measure calls. And their answers on the fourth review: a signed-out grant is listed when its 10 minutes are up, nothing being new until then; and the calls as measured do not differ from the gate. Three are the author's: the measurement with what the author makes of the answers; what the second review found; and what follows from the answers on the second review, with the calls measured. Sixteen bullets are marked †, and the author's layers say what each mark leaves standing. At the decision's head is a digest of it as it stands, the author's, each rule tagged the maintainer's, the author's or open.
- The same page's headline of decision 5, and its paragraph on a stream that outlives its credential, say what is decided now. Five notes on the two pages say what is run since, and four pointers to the measurement page's "last section", one of them in a comment of `evals/mcp-clients/selfcheck.ts`, name the section they mean.

**Why.** The gate of the second pull request ran on a probe with no credentials, so it could not refuse a session as a token is refused. Decision 5 ends the streams of an ended grant, and its client meets that refusal once its token lapses. The maintainer set the measurement before the build, and said the build comes back to them if the client differs from the gate.

**Measured after.** 2026-12-03, six scenes, each once, on four bring-ups of a scratch stack with the authorization server at main's `58b3e21e` and one scratch change to it (below), through its proxy on loopback, its MCP server holding streams by the suite's own switch. Claude Code 2.1.335 on macOS, headless, from a configuration directory of its own. The first four sent no turn; the last two sent nine between them, on `haiku`, each one call of `brain_info`. By scripts outside the tree. An operator's order stood in for the end that decision 5 will give.

- **The grant revoked.** The stream stayed open, and the client sent nothing, for the 11 minutes from the revocation to an operator's order, its token lapsing meanwhile. The order's pass ended the stream. The client found its token lapsed, had its refresh token refused, and cleared the tokens it had stored. Its three listens, 6.2, 8.3 and 12.3 seconds after the end, were each answered 401. It sent nothing in the 5 minutes 21 seconds after, nor in the 4 minutes 20 seconds after another process signed in again. A new session had its stream at once.
- **A sign-in again, completed at once, the session running.** The second sign-in revoked the first grant before its pages were opened: two requests at the revocation endpoint, 200 and 400, and the grant gone from the list of grants. The session's stream, ended 78 seconds after the new token was stored, was open again 6.3 seconds after the end under that token, read from the store with no refresh.
- **A sign-in again that takes a person's time.** The pages were left unopened 2 minutes 30 seconds, and the session's stream was ended in that time. The session found no token in the store, sent three listens, each answered 401, and stopped. The sign-in completed 2 minutes 9 seconds later, and the session asked for nothing in the 3 minutes 16 seconds after. The answer that lists a sign-out went back to the maintainer on this scene, and they changed when such a grant's streams are ended.
- **Calls.** A stopped session's tool call was answered 401, and the model was given the client's words to sign in again. After another process signed in again its calls were served, once 2.3 seconds after the new token and once not until 49.3 seconds after, and neither session asked for its stream in the minute it was watched. A call under a revoked grant's token, 3.1 seconds after the revocation, was served, from a trade the MCP server had made before it.
- **The control.** A good grant, the token lapsed, the stream ended by an order: the refresh was served, and the stream was open again 6.5 seconds after the end.
- **Against the gate.** For the stream it is what the gate found of a refusal: three attempts on that timing, then a stop. For calls, a client stopped by 401s has none served while it holds no token, and once someone signs in again its calls are served and it has no stream, in what was watched, which is what the gate found. The maintainer had answered, before the calls were measured, that the part then unmeasured does not count as differing. With it measured they were asked again, and answered that it does not differ: the build goes on. What a signed-out grant is in its 10 minutes, which the author had told them two ways, they settled too: it is listed when due. They had been told no turn could be sent, which was wrong: the scratch configuration is signed in, and the author had chosen to send none.
- **On main as it is, this client cannot sign in to the authorization server.** Its metadata document names loopback redirects without a port and no `application_type`, it sends one with a port, and the library allows that only to a `native` client: 400, `invalid_redirect_uri`, kept from the stack before the change. The scenes ran on a scratch copy of `deploy/auth/server.ts` with one change that admits it. The maintainer, the same day: until the sign-in is fixed, the next two pull requests' runs with the real client on such a copy meet Verify.

**Tidied while the files were open.** After the fourth pass and the maintainer's answers on it, by two readers, one for the measurement's page and this record and one for the design page: 48 items, each of wording alone. A pronoun is named, a sentence that parsed two ways is made plain, a pointer to "the last" of something names it. A check held them to it: each page's code spans, numbers, dates, ticket ids, quoted spans, marks, digest tags and table rows are the same before and after. What the readers saw that is no tidy-up is in the commit after it.

**Review passes.** Four, each of two independent readers with a copy of the commits and the evidence, neither shown the other's report nor an earlier pass's. What each read and ran is in its commit's body. The fifth and sixth scenes, and the layers of the maintainer's answers on the second review and of what follows from them, were written after the second and first read in the third. The fourth had a reader build the decision as a table of states from the page alone.

| pass | finding | caught | fix |
| -- | -- | -- | -- |
| 1 | "the same as the gate" was said of the whole result, where the run bears it for the stream alone: the gate's stopped client had its calls served, and this one held no token and was sent no turn. The pages say which part is the same, and the rest goes to the maintainer | run-it | 71a0328c |
| 1 | that this client's sign-in again is a sign-out, which the maintainer's answer now lists, was left for a later pull request to measure and rested on nothing kept. Run, with a control, and kept: the running session took up the new token | cold read | 71a0328c |
| 1 | the maintainer's layer held two sentences of the author's, one of them wider than what they picked ("every way a grant ends"). The layer keeps their answers alone, and the four ways are named in the author's | cold read | 71a0328c |
| 1 | the page's headline of decision 5, its paragraph on a stream that outlives its credential, and three bullets still said what the answers had changed. Two are rewritten and three marked | run-it | 71a0328c |
| 1 | the sign-in main refuses, the revocation requests and the 401's shape were stated with nothing kept, and the first scene's filter could not have shown a revocation. Each is kept from a second stack, and the page says what the first scene's record was of | run-it | 71a0328c |
| 2 | the cost of a sign-in again, "one reopening", was a script's, which completed the sign-in 0.4 of a second after the client had revoked its grant. Run with the pages held 2 minutes 30 seconds: the session's stream, ended in that time, did not come back. The answer on a sign-out goes back to the maintainer | cold read | 90eaed1a |
| 2 | "no turn could be sent" was never checked, and is wrong: the scratch configuration is signed in. The pages say the author chose to send none, and the maintainer is told | run-it | 90eaed1a |
| 2 | "the build goes on" stood as the maintainer's, where they had answered one question of three with "no". The inference is marked the author's | cold read | 90eaed1a |
| 2 | a † on a whole bullet retired text the build still needs. The author's layers say what each mark leaves standing | cold read | 90eaed1a |
| 2 | the reading against the gate rests on decision 5's refusal having the gate's shape, which the page left open. It is bound: another shape goes back to the maintainer | cold read | 90eaed1a |
| 2 | nothing said which open line is which side's, or what passes between the two. Each side has its lines | cold read | 90eaed1a |
| 3 | the author read the maintainer's answer on a sign-out as putting off the refusal of a new listen too, for the other sessions' sake. Those sessions send no token then, so it served only a holder of the old one. Withdrawn: the agreed refusal stands, and what is put off is the streams' end | cold read | 0fe7c194 |
| 3 | with the calls measured, "nothing here goes against" the maintainer's answer was the author ruling on their condition. It is put to them, and the next pull request waits | cold read | 0fe7c194 |
| 3 | the answer on a sign-out changed five more bullets than were marked, and one sentence on the measurement's page still had the pass end such a stream within its minute | run-it | 0fe7c194 |
| 3 | "calls are untouched, seen" was a trade the MCP server had kept from before the revocation | run-it | 0fe7c194 |
| 3 | the grant was read as gone after three of five revocations, not five | run-it | 0fe7c194 |
| 3 | the first tool-call session ran on, unsaid, through the next scene | run-it | 0fe7c194 |
| 4 | nine layers and sixteen marks no longer read as one rule: when a listen is refused was said two ways, and a layer's rank no longer said whether a bullet binds. A digest of the decision as it stands heads it, each rule tagged | walkthrough | 398e1dac |
| 4 | "refused at once" is not what the agreed mechanism gives: the MCP server learns of a listing from a pass, and only for a grant a held stream names. And refusing a signed-out grant's listens in its 10 minutes ruled out the plainest build, unasked. The two builds are set out, and the choice is the maintainer's | walkthrough | 398e1dac |
| 4 | the first tool-call session was said to have sent nothing for 21 minutes 47 seconds, with two served calls in that time. It sent no listen in them, and nothing in the last 20 minutes 58 seconds | run-it | 398e1dac |
| 4 | that a session holds no token after a plain sign-out was given as measured, and no scene left a session running through one. It is marked inferred, and given to the MCP server's side to run | run-it | 398e1dac |

**Not taken.**

- The scratch change in the repository. How the brain should admit this client is SMD-4813's to decide.
- The scripts that ran the scenes. They drive the real client and a scratch stack, and hold nothing. The section says how to repeat one.
- A sign-in through a browser, which the option named. A script completed it over HTTP on the authorization server's own pages. The client's login, its listener and its token store were its own.
- An interactive session, where the client could open a sign-in at a refused call; a change of the brain's tools, to see which list a stopped client calls from; a second run of any scene, the sixth with the first tool-call session stopped among them.
- The runs decision 5's own case needs, a client holding a good token when its listen is refused: nothing refuses one yet. They are given to the MCP server's side.
- The two bullets of 2026-11-24 that say a 401 was not run. They are in a layer the maintainer settled, and say what the gate had not run then.
- A section in SMD-4493's own record, which stays as main has it (SMD-4630).

**Follow-ups.** SMD-4813: Claude Code cannot sign in to the authorization server.
