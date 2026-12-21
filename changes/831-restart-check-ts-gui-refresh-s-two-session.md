# 831. restart-check.ts --gui-refresh's two session checks get a positive control — each passed with no session at all (SMD-5511)

**What changed.**

- **The control.** `--gui-refresh` registers a public client, `session-check`, before its first sign-in. Just before the second sign-in, and again just before the prompt=none request as `gui`, it asks that client's authorization with prompt=none from the browser the sign-ins share. While the authorization server holds a live session there, the answer is `consent_required`: the sign-in passes on the session, and the client holds no grant. With no session, the answer is `login_required`. Any other answer fails the mode, naming the check it came before and the answer: a `login_required` is read as no session, and any answer but those two, such as a 400 for the control's own redirect, as the control's own request gone wrong, not as a reading of the session.
- **`askSilently`** is new: a prompt=none authorization request from a browser's jar, with a PKCE challenge. It returns the status and the redirect back to the request's redirect_uri, or null. The control uses it, and so does the prompt=none check as `gui`, which wrote the request out by hand. The check's failure words are unchanged.
- **`keepCookies`** is new. It keeps each cookie a response sets in the jar, as a browser does. `walkSignIn` and `askSilently` both use it. `walkSignIn` now keeps every cookie of the response that sets its `stopAt` cookie, not only those before it. Only `--session-cookie` stops at a cookie, and it reads the jar no more after that.
- **`registerPublic`'s refusal** names the client and passes on the server's `error` and `error_description`. It used to say only `registration answered 503`. The words matter more now, because `--gui-refresh` registers too: on a store at its cap, it fails with `registration of session-check answered 503 temporarily_unavailable: the authorization server holds as many registered clients as it allows (1); …`. On main it passed there.
- **The first sign-in's cookie check stays.** A sign-in made in a fresh browser fails there first, with its own words.
- **The file's header, and the CI step's comment,** say what the control holds. The comment also counts the step's clients: the control's, `--hold-grant`'s and `--end-grants`', with the six the job's earlier steps registered, make nine of the cap's 10.

**Why.** The authorization server's `gui_password_every_time` check asks a GUI client the password whenever this interaction's own `result.login` is unset. It answers that client's prompt=none with `login_required` by the same rule. Neither answer depends on a session, so both checks passed with none (SMD-5495's review pass 2). Now each runs only once a session is shown live just before it.

**Held.**

- **On a real authorization server.** The runs used SMD-5495's kit. The auth image was built from main's `deploy/auth/` at 649b03275; at this branch's base, 4e5d8e60e, nothing there but `restart-check.ts` differs from it. It ran with the settings `.github/ci/auth-settings.sh` writes. Fresh containers each had a `restart-check.ts` copied in.
  - `--gui-refresh` passes, with the store's cap at 20 and at 1 on an empty store. On a store already at a cap of 1, it fails at the control's registration, in the words above.
  - **Every mode, and 17 failures, match main.** The runs are the ones SMD-5495 compared against main, and the comparison is with the outputs main gave then, which SMD-5495's merged file matched. Stdout, stderr and the exit code were the same for every step, byte for byte once ids, tokens and times were masked. The one exception is `--gui-refresh`'s closing line, which now names the control. The registration cap scenario (`--register`, then `--tokens`, `--hold-grant`, `--end-grants` and `--session-cookie`, on a cap of 1) has main's exit codes. Its three refusals now take the form above, each naming its own client, where main's said `registration answered 503`.
- **The control has teeth.** Six mutants made `--gui-refresh` fail, each at the control just before the check it spoiled, with `error=login_required`. Each did one of these just before one of the two checks:
  - deleted `_session` from the jar;
  - set it to another value;
  - deleted the server's Session rows from its store, which ends the session on the server's side.

  A seventh, the control asked with a redirect its client never registered, fails with the words for the control's own request gone wrong (`400 elsewhere`).

  In review, a control that took any redirect back as a session, whatever its error, passed with `_session` deleted: requiring `consent_required` itself is what catches that.

  With the control taken out, the mode passes with the same store deletion before either check. That is the hole this closes, shown on the real server with the session ended on its side and not only in the jar.
- **Where the first control stands matters.** In review, a copy with the first control moved after the second sign-in passed with `_session` deleted from the jar before it. The second sign-in's password makes a new session, which the moved control then sees. Just before that sign-in, the same deletion fails.
- **Read against oidc-provider 9.12.2.** In review, the library's own code was read. With no session, its login prompt answers `login_required` before consent is looked at; with one, a client that holds no grant is answered `consent_required`. A prompt=none answer saves no interaction and no grant, and gives no code.
- **Checks.** deploy/auth's tsc, its five `--self-check`s (store.ts, provision.ts, limits.ts, target.ts, admin.ts), `scripts/check-copies.ts` (the record unchanged: 1,753 lines in 133 copies), `scripts/check-unused.ts`, actionlint 1.7.7 on the workflow, and `scripts/check-consistency.ts` pass.
- **CI's client count, run.** In review, the job's three auth steps were replayed on one store volume, with their caps of 3, 10 and 10 and this `restart-check.ts`. Every step passed, and the store held 3, 6 and 9 clients after each step. One registration more was answered 201, and the next 503. The per-address registration limit is kept in memory, and starts again with each container. Nothing later in the job reads the control's client, which holds no grant and so is on no page of grants, and its requests add no line to the server's log.
- **CI holds the rest.** deploy-stack-auth runs `--gui-refresh` against the stack's own authorization server, with the store's volume carrying the six clients of the steps before it.

**Measured after.** The file is 723 lines on main and 763 here.

**Review passes.** Three; no finding changed the mechanism, and each pass's findings, with what caught them, are in its commit.

**Not taken.**

- **Reading the session from the store.** The ticket offered it as one way. A row in the store says the server holds a session, not that the browser's cookie names it: with `_session` spoiled in the jar, the row stays and the checks test no session. The server's own answer holds both.
- **A walk to the consent page.** A sign-in of the control client without prompt=login would also tell a session apart, by its first page. But it would leave an interaction cookie in the shared browser, and take more requests than the one prompt=none request.

**Tidied while the files were open.** One of main's comment lines in CI's GUI step, 127 columns wide, is rewrapped to the block's width.
