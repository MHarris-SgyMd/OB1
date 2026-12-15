# 643. An `/mcp` access token names its grant by a digest — the claim `ob1_grant`, which nothing reads yet (SMD-4493)

PR 4b-1 of SMD-4493, the first of three for the authorization server's side of its decision 5. SMD-4493's record has the pull requests through PR 3a, and PRs 3b and 4a have their own. On 2026-12-04 the maintainer said to start PR 4b, and the author cut it in three at its plan: the claim (this one), the list of ended grants (PR 4b-2) and the route the MCP server is to ask (PR 4b-3). The cut was not put to them: they were told of it in the report of this piece's build.

**What changed in PR 4b-1.**

- An access token for an MCP server, each tier's, issued under a grant, carries `ob1_grant` (`deploy/auth/layout.ts`: `GRANT_CLAIM`, `grantDigest` and the layout's `grantClaim`). Its value is the SHA-256 of the grant's id as it is written, in base64url with no padding: 43 characters. It is a digest so that neither the client nor the MCP server holds the id, which is what the operator's page of grants revokes by.
- The claim is added where an exchanged token's actor is, in `extraTokenClaims` (`deploy/auth/server.ts`). A token for a REST core carries none: the GUI's, a service's, an exchanged one.
- `deploy/README.md` says that a token names its grant, that no setting governs the claim, and that nothing reads it yet. `docs/mcp-listen-streams.md` has a layer for this piece under decision 5, and that decision's summary at its head names the claim.
- The bump is `patch` and the type `added`. Both are the author's choice, told to the maintainer and not asked. A claim that nothing reads is none of the kinds `MAINTAINING.md` lists as a `minor`. Against that: asked of PR 2b's route, which the MCP server alone calls, the maintainer said `minor`.

**Why.** Decision 5 ends the listen streams of a grant that has ended. The MCP server can do that only if a stream's token says which grant it is of, and a client's id does not: Claude Code's is one address for every install, and each sign-in from another browser is a grant of its own.

**Held.**

- `deploy/auth/restart-check.ts`, in three modes that CI's `deploy-stack-auth` job already runs inside the authorization server's container. `--hold-grant` reads its grant's id from the admin listener and holds its first and its refreshed access token to the digest of that id, and to not carrying the id. `--tokens` holds its exchanged token to no claim. `--gui-refresh` holds the GUI's two tokens to none. The claim's name and the digest's making are written out there, not imported. No command of CI's steps changed.
- `evals/eval-auth.ts`, rows P4 and P5, which CI's `auth-poc` job runs on the deploy's image. P4 holds the shape, that a refresh keeps the value, that another client's sign-in and the canary tier's token each have another, and that an exchanged token has none. P5 holds which sign-ins share a value: a client's later sign-in through the same browser names the first's grant, and one through another browser another, for a native client and for a web one.
- The same file's self-check, which CI's `portable-server` job runs, in four rows: one for the digest's making and the claim's name, on two ids, and three for the rule that says which token carries it.
- **A grant's id is itself 43 characters of base64url,** so a value's shape does not tell the digest from the id. P4 and P5 hold the shape. Only `--hold-grant` holds the value, where the id can be read: it alone fails a claim that is the id, the digest of the id lower-cased, or made of the browser's session.

**Measured after.** 2026-12-04, on one Mac, after the fifth review and the tidy, each run on a copy of the working files made before they were committed. The files of `deploy/auth` and `evals` in each copy, and those of `mcp-server`, `server-portable` and `deploy/compose.yaml` in the copies the stack and the verifier's image were built from, are byte for byte the committed ones, by sums kept and compared after the commit. Main was merged in after that (`5e3c3615`, seven pull requests, none touching a file of this piece's): the verifier was run again on the merged tree, 38 of 38 twice.

- **The modes, on a scratch stack with no scratch change to its authorization server.** `--tokens`, `--gui-refresh`, `--admin` and `--hold-grant`, in CI's order, each passed. That stack's MCP server was started with the suite's preload, which has it hold streams and which the modes do not touch.
- **Nine mutants, each built into the authorization server's image, each failed a mode.** The hook left out, the id in place of its digest, a digest of something else, the digest of the id lower-cased, every grant given the first one's digest, and a claim made of the browser's session: `--hold-grant`, each. A first token alone: `--hold-grant`, at the refreshed token. Every audience: `--gui-refresh`. An exchanged token given a claim: `--tokens`.
- **The proof of concept's verifier,** on the image built from the same files: 38 of 38 checks, twice. Eleven mutants were built into that image. P4 failed six: the hook left out, a first token alone, the stable tier's tokens alone, an exchanged token given a claim, the digest in hex, and every grant given the first one's digest. P5 failed five: the first, fifth and sixth of those, and two that P4 passes, a consent that makes a grant of its own each time and a web client's later sign-in that does not find the grant its session names. Both passed three, which `--hold-grant` fails: the id in place of its digest, the digest of the id lower-cased, and a claim made of the browser's session.
- **Thirteen mutants of `layout.ts` against the self-check,** on a copy: twelve failed a row, and one ended the self-check by a throw.
- **The real client,** Claude Code 2.1.335, headless, on the modes' stack with two scratch changes built into its authorization server: the one that lets this client sign in (SMD-4813), and a log line at the token exchange that says what each traded token says of its grant, so that no client's store of credentials was opened. The client signed in, its pages completed by a script, and nothing was traded before its session. The session, sent no turn, had its listen answered 200 and its stream held 29.5 seconds, until the session ended. One token of that client was traded in that time, and it named its grant by the digest of the id the admin listener listed for that client's one grant.

**Tidied while the files were open.** After the fifth pass, by two readers, one for the sources and the checks and one for the pages: fifteen items. Ten are of the pages' wording alone: a pronoun given its owner, the seam of two edits mended, one name for one thing. Three are of comments: a docblock put back above its function, a paragraph re-wrapped, a phrase that read two ways. Two take out of the verifier an alias that an earlier version had left, and are shown to leave the program the same. The runs above were made again after it.

**Review passes.** Five, each of two independent readers with a copy of the commits and the evidence, neither shown the other's report nor an earlier pass's. What each read, ran and found is in its commit's body. A row below is a finding that changed a check; findings of the evidence and of the pages' words are in the commits' bodies alone.

| pass | finding | caught | fix |
| -- | -- | -- | -- |
| 1 | P4 read stable tokens alone, on a stack that has a canary tier. P4 holds the token R2 gets for the canary's MCP server | cold read | 18ffcdcc |
| 1 | the self-check's vector, `abc`, passed a digest of the id lower-cased and of the id cut short. The vector is an id's shape | mutant | 18ffcdcc |
| 1 | a failing check printed the claim's value, which in a wrong build could be the grant's id. Each says the value's kind | cold read | 18ffcdcc |
| 2 | the self-check passed a mutant that gave every grant the first one's digest. A second vector | mutant | a8405c7f |
| 3 | no check held which sign-ins share a value, the unit the decision ends streams by: a consent that made a grant of its own each time passed every one. P5 holds it, for a native client and a web one | walkthrough | f013dc4d |
| 4 | no run had P5 fail by its web client's half. A mutant of that half fails it alone | mutant | 08d83575 |
| 5 | a line `--hold-grant` wrote to stderr on a pass had made CI's step lean on stderr staying out of a file it parses, and two passes had built a guard for it. The line is cut and the guard with it: CI's commands are main's again | cold read | 83506888 |
| 5 | `--tokens` held the `/mcp` token's shape, which every mutant that fails it fails at `--hold-grant` too. Cut | mutant | 83506888 |
| 5 | the clause the fourth pass gave P5, to tell a claim of the grant from one of the session, passed a claim made of the session and the client together. Cut: `--hold-grant` holds whose the value is | run-it | 83506888 |
| tidy | `--gui-refresh` said its tokens name no grant, and reads the first sign-in's two of the four it is handed. Its words say two | cold read | f05b515e |

**Not taken.**

- One grant that holds two tiers' MCP servers, and two sign-ins begun before either is consented, on a stack. The reviews saw each in process.
- The restart check's modes on a stack with a tier other than stable. P4 alone reads such a token.
- A refresh by the real client, whose token lapses at 10 minutes. The restart check's client refreshed.
- `--hold-grant`'s words for an address turned away and for a listing cut: no run met either.
- A tagged value, `g1.` before the digest, so that a value's shape tells a digest from an id: the third review proposed it. What it guards against is a later piece using an id where a digest belongs, and a check of the value fails that at once. Told to the maintainer.
- Moving P5 to a later piece, which the fifth review proposed: it holds the consent's rule and the library's, which this piece does not change. Kept, since the claim's meaning rests on that rule and nothing held it. Told to the maintainer.

**Follow-ups.** PR 4b-2, the list. PR 4b-3, the route. PR 4c, the MCP server's side. Each is begun on the maintainer's word. SMD-4813, the sign-in main refuses to Claude Code. SMD-4880, filed from this piece's reviews: a sign-in that joins a grant gets what is left of the grant's 30 days, and its refresh token outlives the grant.
