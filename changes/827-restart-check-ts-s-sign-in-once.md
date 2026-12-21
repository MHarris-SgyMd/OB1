# 827. restart-check.ts's sign-in, once — five of its modes no longer each keep a copy of the loop that walks the authorization server's pages (SMD-5495)

**What changed.**

- **`walkSignIn`** is new in `deploy/auth/restart-check.ts`. It walks the authorization flow as a browser does:
  - the request at /authorize with a PKCE challenge it makes;
  - each redirect followed by hand, the server's origin swapped for its port;
  - every cookie kept in the jar it is given;
  - the password posted at the sign-in page and the Allow at the consent page, and a hook the caller may give run once each consent page is up.

  A page that is not one of the prompts the caller accepts fails the mode, in the words every copy used. The walk ends at the first redirect back to the request's redirect_uri, at a cookie the caller names, or after a number of requests. It returns how it ended, the verifier and the pages shown.
- **`signInForCode`** is the walk four modes make: `--tokens`, `--hold-grant`, and the sign-ins in `--gui-refresh` and `--end-grants`. It must end with a code, within 16 requests. Otherwise the mode fails, saying how the walk ended, in the copies' words. An empty code is no code, as `--tokens`, `--hold-grant` and `--end-grants` read it.
- **`--session-cookie`** walks with the sign-in page alone accepted, within 10 requests, and stops at the `_session` cookie. Its three endings print what they printed: the cookie's Path, a return to the client with no session cookie, and no session cookie in 10 steps.
- **`registerPublic`** registers a public client by DCR, for `--tokens`, `--hold-grant` and `--end-grants`, each with its own name and grant types. It also holds the registration's refusal, in the copies' words. `--register` keeps its own: it prints the registration access token, and the body on a refusal.
- **`--gui-refresh` keeps its sign-ins in one browser.** Its later checks are about the authorization server's session in the one browser both sign-ins share: the second sign-in is asked the password all the same, and prompt=none is answered login_required. A sign-in in a fresh jar, which a copy of the other callers' `jar: new Map()` would make, passed them all the same, on main too. The mode now fails unless the first sign-in left a `_session` cookie with a value in the jar. A deleted cookie keeps its name with no value, so it does not count. A cookie set is not a live session: those two checks pass with no session at all, since the server asks a GUI client the password, and answers its prompt=none, whether or not one is live (SMD-5511).
- **One each of** `fail`, which four modes defined; `pkce`, which `--gui-refresh`'s prompt=none request uses too; `cookieHeader`; `CALLBACK`, the client redirect six places wrote out; and `SESSION_COOKIE`. The non-null assertions, the cast and the `return` a local `fail` needed are gone. The file's header says what `--gui-refresh` checks of the session, and what it does not.
- **The copied-code record** (`scripts/copied-code.json`, SMD-5386) was retaken with `--write`, then merged with main's. The file had 173 code lines inside copies, the most of any file, and now has none. On main as merged (fbbab036d) the tree falls from 1,926 lines inside 141 copies to 1,753 inside 133.

The copies differed in small ways, and each keeps its difference: 10 requests or 16; the pages shown kept, for `--gui-refresh` alone. One does not: `--gui-refresh`'s copy returned an empty code where the other three failed it, and now fails it too. The server never sends one. `--session-cookie` checked that its page held `data-prompt="login"` anywhere, where the others read the first `data-prompt`. `pages.ts` writes one per page, so the two readings agree.

**Why.** The file held 173 code lines inside copies, the most of any file on the copied-code record, and its five walks of the authorization server's pages had already drifted apart. They are walked in one place now, so a change to them is made once.

**Measured after.** The file is 863 lines on main and 723 here.

**Held.**

- **Every mode does what it did, against a real authorization server.** The auth image was built from main's `deploy/auth/`. It ran with the settings `.github/ci/auth-settings.sh` writes, made in a scratch copy of main's tree, and the cap raised to 20 clients. Fresh containers each had a `restart-check.ts` copied in, main's or this branch's, and ran the same steps on both:
  - every mode: `--register`, `--session-cookie`, `--tokens` three times, `--gui-refresh`, `--admin`, `--hold-grant`, the held client's grant revoked on the admin listener (as CI's dashboard smoke does), `--refused`, `--end-grants`, a restart, `--read`, `--ended` and `--admin-lockout`. All 13 pass on both.
  - 17 failures: a wrong password for each mode that signs in, a missing password or scope, a client the server doesn't know, two scopes it refuses, another origin for each mode that signs in, and a wrong client secret for `--gui-refresh` and `--tokens`.
  - the registration cap filled; and every loop cut to 3 requests.

  Stdout, stderr and the exit code were the same for every step, byte for byte once ids, tokens and times were masked.
- **The rehearsal has teeth.** Each of these mutants of the new functions made the modes that use it fail, and no other:
  - the password not posted, the jar not sent, or the walk cut at 2 requests: `--session-cookie`, all three `--tokens`, `--gui-refresh`, `--hold-grant`, `--end-grants` and `--ended`;
  - the `_session` stop never met: `--session-cookie`;
  - the consent hook not run: `--gui-refresh`;
  - the grant types not passed to the registration: `--hold-grant`, `--end-grants` and `--ended`;
  - the walk's end read at `CALLBACK` and not the request's redirect_uri: `--gui-refresh`; the end not read at all: every mode that asks for a code;
  - the pages shown not kept: `--gui-refresh`; `--end-grants`' four sign-ins in one jar: `--end-grants` and `--ended`;
  - `signInForCode` accepting the sign-in page alone, or a registration with another redirect, each run on `--tokens` alone: `--tokens`;
  - `--gui-refresh`'s sign-ins in a fresh jar, or its session check inverted: `--gui-refresh`. A stand-in server that deletes `_session` at the consent fails it too, where a check for the name alone passed.

  The step limits and the registration's two refusal conditions are held by no run, as on main: the real flows take 4 and 7 requests, and the server answers a refused registration with neither a 201 nor an id.
- **Checks.** deploy/auth's tsc, its five `--self-check`s (store.ts, provision.ts, limits.ts, target.ts, admin.ts), `scripts/check-copies.ts` on the new record, `scripts/check-unused.ts` and `scripts/check-consistency.ts` pass.
- **CI holds the rest.** deploy-stack-auth runs every mode against the stack's own authorization server, with the dashboard's revocation before `--refused`.

**Not taken.** A `fail` that printed and did not exit would turn two of the failures above into exit 0. CI runs no failing mode, so no CI step holds it, as no CI step held each mode's own copy on main.

**Tidied while the files were open.** Three header lines rewrapped to its width, `registerPublic`'s docblock completed, and a non-null assertion, a cast and a `return` that main's local `fail` copies needed dropped from main's own lines; the transpiled file differs by that `return` alone, and the full and failure runs still match main.

**Follow-ups.** SMD-5511: `--gui-refresh`'s two session checks pass with no session, on main too.

**Review passes.** Three passes: a parity reader and a run-it reviewer; a CI walkthrough and a mutation tester; a secrets adversary and a whole-change reader. None found a change a real server could make in any mode's output, or a secret the change lands anywhere new.

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | A redirect back with an empty `code=` went on to the token endpoint in `--tokens`, `--hold-grant` and `--end-grants`, where their copies failed it as no code | cold-read | `signInForCode` fails an empty code with the copies' words |
| 1 | `--gui-refresh`'s sign-ins in a fresh jar passed, its session checks holding nothing (on main too), and the shared `jar` argument made that one copied line away | mutant | The mode fails unless the first sign-in left the server's `_session` cookie in the jar |
| 2 | Pass 1's check took a deleted `_session` cookie (its name kept, no value) for one set | mutant | The check needs a value; that the cookie's session is live is SMD-5511 |
