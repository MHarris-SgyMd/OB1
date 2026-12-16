# Work claims: the reference

CLAUDE.md and AGENTS.md carry the short core of the claim rule, under "Claim your work". It covers the routine path: check, claim, keep the token, renew, stamp, release. This page holds the rest, sorted by what a session meets (SMD-5061). The core's steps keep their numbers here, so a citation of a step still holds. A citation of "CLAUDE.md step 4" for a lapse or a refusal means this page's step 4 and the sections it sends to: "A lapse and its revival", "Reply codes" and "Marker files".

- **A reply code** has a section named by the code: `WORK_CLAIMED`, `CLAIM_UNATTRIBUTED`, `CLAIM_RELEASED` and the rest, under "Reply codes". `scripts/check-consistency.ts` check 62 fails when a claim tool's code has no section here.
- **A marker file** beside a token file has its own section: `<claim id>.ended.json`, `<claim id>.blocked.json`.
- **A renewal that says the claim had lapsed** has "A lapse and its revival".
- **Splitting a ticket, subagents, the agent runner and keys** each have a section of their own.

A session's claim tools are `claim_work`, `renew_claim`, `release_claim`, `list_claims` and `set_claim_waiting`, on a connector named `open-brain`; the operator's are `set_work_claim_cap` and `release_holder_claims`. A refusal's code is the `code` field of its reply's structured content. Its text says the case in words, then names its section here, as `(claim rules: docs/work-claims.md, "WORK_CLAIMED")`. A renewal that revived a lapsed claim, a claim or renewal on a closed ticket, and `already_released` name theirs the same way. A reply's pointers come together at its end, after all its words: a renewal both lapsed and on a closed ticket names two.

## Which brain to claim on

This repo's board syncs into the maintainer's **stable** brain, the one sessions capture on. Claim only through a connector named `open-brain` whose `brain_info` says the stable tier: on the maintainer's machine, or reaching its stable brain through a tunnel. Don't print the connector's config to check, since it holds the key. Any other brain is not this repo's claim domain, whatever its `search` finds: a canary, which syncs the same board, and a contributor's own brain included. With one of those, skip the claim calls and say so, but still find the ticket's work (step 1).

### When `claim_work` isn't there

If `open-brain` has no `claim_work` tool, say why:
- the brain's release predates SMD-3598, so neither `list_claims` nor `claim_work` is there;
- the key lacks write scope, so `list_claims` is there but `claim_work` isn't;
- the key is capture-scoped, so only `capture_thought` is there;
- the connector is down, so none of its tools answer; claim (step 2) once it answers again.

## Step 1: before recommending or starting work

Check the ticket's work, whatever tools you have:
- **Find its work.** Run `git fetch`, then look at `git worktree list`, the branches carrying the ticket's id, and its open PRs (`gh pr list --search <ticket id> --state open`). If you can't read Linear or GitHub, say so and ask the user before starting. Without `list_claims`, an In Progress ticket with no branch or PR you can see is held all the same, perhaps on another machine: ask.
- **Check its claims.** Call `list_claims` with `ticket` and `include_ended: true` for each ticket you consider. Without `include_ended` a lapsed claim isn't listed at all. If the reply says `truncated`, more follow: page to the end by calling again with `after` set to the reply's `cursor` and the same `ticket`, `holder` and `include_ended` (migration 143).
- **A result's `claimed` label** (since SMD-3599, on search, list and fetch) names the unreleased claims on the tickets a result names, a lapsed one marked lapsed. Read it as a prompt, not the check, as the text tools' key says: a claim whose id is in your `.work-claims/`, or that your task names, is yours (a subagent tells its caller rather than renew it); any other live claim holds its work, another session's of your key included; any other lapsed one may be paused, or is free once its PR merged or closed. A result without it says nothing. Make the checks above and below regardless.

Then read each claim you find:
- **A claim whose id is in your worktree's `.work-claims/`** is yours, or your caller's: carry on (step 4).
- **A live claim's work is held.** Leave it alone, and name the claim's label, holder and lease end, and its `worktree` and `branch` where it recorded them.
- **A released claim is history.** Pass it over.
- **A lapsed claim is free only once its work is.** Under this rule a holder lapses after a day without renewing, or a week with its PR open.
  - A lapsed claim that was never released, whose PR hasn't merged or closed, may be work paused on another machine, unpushed. Tell the user before starting.
  - So is an unmerged worktree, branch or open PR for the ticket, with a claim or without one.
  - A lapsed claim whose PR merged or closed is free, even if its branch is still there.
  - Once the user says such work is dead, they release the claim with the operator key and a reason. Or you claim exactly its ticket and piece, which takes the lapsed claim over.
- **A live claim can be stale.** Find its PR from the branch in its label, and from its `branch` where that differs (`gh pr list --head <branch> --state all`). The label names the branch it was claimed for. The field holds the latest branch its holder or the hook recorded, which can be one checked out later in the same worktree. The claim is stale when the PR of the branch it was claimed for merged or closed, or the ticket is Done, Canceled or a Duplicate. A differing `branch` whose PR merged is a lead to check, not a verdict: the holder may have moved to the next piece's branch, or not yet. When it is stale, tell the user, naming its worktree if one is local. Its holder's next session there releases it, or an operator does. On a closed ticket, board-sync releases it at its next pass (SMD-3600).

## Step 2: claiming

Before you create the branch, call `claim_work` with:
- `ticket`;
- `piece` for one PR of several, spelled as the ticket's plan names it (`PR 1b-2`) or as `list_claims` already shows it;
- `lease_seconds: 86400` (a day), so the claim outlasts a night waiting on the user;
- a `label` naming your tool, machine and branch, such as `codex@laptop codex/smd-1234-short-name`;
- the claim's place (SMD-5193, migration 167): `worktree`, the worktree's directory name and not a path (`calm-fox`, at most 200 characters), and `branch` (at most 255), the ones you are about to create; and `session`, your session's id (at most 100). Pass each where you know it.

The place lets a reader tell whose a claim is without parsing its label: `list_claims` returns it, as do `claimed_neighbours`, `review_list` and each claim tool's reply. Pass the fields by name even when your client's tool schema doesn't list them: a client can keep a schema it fetched before the brain had them, and the call still carries them. Each claim or renewal that passes a field sets it, so the latest wins; one left out keeps the claim's last value, and none is ever cleared. A field past its bound is not recorded, and the reply says so (`placeUnrecorded` and `placeFields`) while the claim still lands. One over 4000 characters refuses the whole call, so leave out a field you can't keep short. A brain whose database lacks migration 167 records none of it and says `before_167`. Server code from before SMD-5193 drops the fields unread over MCP, and its reply's claim has no `worktree` key at all. Its REST core refuses them (400, an unknown key), so a REST client sends them only to a brain on 2.3.0 or later, or asks again without them, as the agent runner does. A claim or renewal answered `claim_changed` landed, but the claim ended or changed hands before its place was recorded, and the reply's claim is the claim as it stands now. If it is released, the claim is not yours to work under: on a renewal handle it as `CLAIM_RELEASED`; on a new claim don't keep its token, and read `list_claims` before claiming again. If it still reads live, carry on, and the next renewal records the place.

`session` is the last session that renewed the claim, not proof of who holds it. Claude Code's session hook renews every claim whose token is in its worktree, so a second session working there, against the one-agent-a-worktree rule, records its own id.

Then create the worktree and branch, keep the token (step 3), and move the ticket to In Progress for people reading Linear. A refusal is handled under its code: `WORK_CLAIMED` below, for instance. A claim on a closed ticket is under `ticketClosed`.

## Step 3: the token file

Keep the token `claim_work` returns in `.work-claims/<claim id>.json` at the new worktree's root, as soon as the worktree exists, and nowhere else. Make the directory first (POSIX shell):

```sh
mkdir -p .work-claims && chmod 700 .work-claims && printf '*\n' > .work-claims/.gitignore
```

Then write the file and `chmod 600` it. `lease_seconds` is the lease you claimed with. `server` is the MCP server you claimed through, and the hook renews only on the brain whose connector it names:

```json
{"id": "<claim id>", "token": "wc_…", "ticket": "SMD-1234", "piece": "PR 2", "lease_seconds": 86400, "server": "open-brain"}
```

The directory's own `.gitignore` keeps it out of git on any branch. Never write the token anywhere else: not a commit, PR, ticket, comment, thought or log. Under your key, it proves the claim to anyone. While it is there, don't run anything that copies or deletes it:
- `git stash -a`;
- `git clean -x` or `-X`;
- `git worktree remove`, with or without `--force`. Git counts an ignored file as clean.

## Step 4: renewing

Renew with `renew_claim`: the id, the token, and `lease_seconds` from the token file, every time. A renewal without it shortens the lease to four hours. Pass `worktree` and the claim's own `branch` too (step 2), and `session` where you know it: the place stays current when a claim moves to another worktree or session. In a stack of PRs in one worktree, pass each claim's own branch, not the one checked out. A `claim_work` with your token on the same ticket and piece renews too, so pass the file's lease there as well. Pass no token when claiming other work. Such a call that answers "Claimed", not "Renewed", means your claim had ended (a brain from before SMD-3654; or the agent registry away, on a brain from before SMD-3705 or one that could not tell the claim was yours): release the new claim, and handle it as a refusal saying the claim was released (`CLAIM_RELEASED`).

Renew at each commit, before each push, after each long test run, and on each resume. Claude Code's session hook also renews from the token file once it has the key (`recipes/session-capture-hook/`, "Renewing work claims"). It is a backstop, and only for a session whose working directory is inside the worktree. Its renewals pass the place too: the worktree's directory name, the session's id and the branch its git files say is checked out. The hook sends that branch only where the worktree holds one claim alone and the branch names the claim's ticket, and only once it differs from the first branch the hook read while the worktree held that claim alone and it has read it at two renewals in a row. In a stack the branch checked out is one claim's, and a worktree switched to `main` would replace yours: there none is sent, and the branch you passed stands.
- **Before any renewal,** look beside the token file. A `<claim id>.ended.json` or `<claim id>.blocked.json` there means don't renew: handle it under "Marker files".
- **On resume, or after a compaction,** read `.work-claims/`. Release a claim whose PR has merged (step 6), and renew the others; then look beside each token file again, since a renewal can leave a marker. To tell: `gh pr view <branch> --json state`; without `gh`, after `git fetch`, the branch has commits and its head is on `origin/main`.
  - **The restore hook can help.** Where it is pasted (`recipes/session-capture-hook/`, "The Restore After a Compaction", SMD-5217), the window after a compaction opens with what the claims and GitHub record now of the tickets and PRs the session named before it. It lists:
    - another worktree's or holder's live claims on the tickets the session named, and, in groups of their own, those recorded for this session or for a worktree of this one's name with no token here;
    - lapsed claims never released on those tickets, which may be work paused elsewhere;
    - this worktree's claims, and any whose token is here but which the brain no longer lists live;
    - each PR's state.

    It is a record read at the restore, not a decision. A ticket it lists as another worktree's is held work (step 1), whatever the summary offers.
- **If your claim may have lapsed** (`list_claims` shows it `lapsed`, or you were away longer than its lease), list the ticket's claims with `include_ended: true` before renewing. Another claim on its work claimed or renewed (its `claimedAt` or `renewedAt`) after your lease ran out means tell the user first. Claude Code's hook makes this check before it revives a claim it knows lapsed, but your own renewals are yours to check.
- **Read every renewal's reply for a lapse,** expected or not: "A lapse and its revival".

## Step 5: the open PR and the stamp

When you open the PR, or hand over the command that opens it, set `"lease_seconds": 604800` (a week) in the token file, then renew with it. The claim then holds while the PR waits for review.

**Stamp whose move it is** (SMD-4596). A stamp says a claim is in work or waiting on the maintainer: `set_claim_waiting` with the id, the token and a `state`. It is not a renewal: no lease moves, so renew as before.
- **Stamp `maintainer` when you hand back and the next move is the maintainer's:** the PR is open and reported, a review is reported, or you ask for a decision you can't go on without. Give a `note` saying what is asked (`PR 12 green: the word to merge`). For a PR stacked on another, name the work it waits behind: `behind_piece` for a piece of the same ticket, `behind_ticket` (with `behind_piece`, if it is one piece) for another ticket's work. Don't stamp it when your turn ends while your own background run (a test run, CI) is still going: the next move is still yours.
- **`work` is stamped at each prompt** by Claude Code's session hook, where the claims hook is pasted (`recipes/session-capture-hook/`, "Renewing work claims") and the worktree holds one live claim. With several claims in one worktree (a stack of PRs), the hook stamps none, since a prompt does not say which claim it is about: stamp each yourself, `work` on the one you take up, and `maintainer` on each that waits when you hand back. With no such hook, stamp `work` yourself when you resume.
- **Where the connector has no `set_claim_waiting`** (the brain's release predates it), skip the stamp and carry on. Nothing else in this rule changes.
- **A subagent doesn't stamp,** as it doesn't renew or release. `parked` and `lifted` are the operator's.
- **A stamp refused never blocks the work.** `CLAIM_RELEASED` says the claim ended: handle it under `CLAIM_RELEASED`. `CLAIM_NOT_YOURS` says the key or the token is not the claim's: renew, and handle what the renewal answers. On any other refusal, skip the stamp and carry on.

## Step 6: releasing

Release at merge or abandon, before removing the worktree:
- **Before you ask for the merge,** renew. A refusal saying the claim was taken over means someone else may have built the work: tell the user instead of merging.
- **After the merge, or the abandon,** call `release_claim` with the id, the token and a `reason` (the merged PR, or why the work was dropped). Once it lands, delete the token file and any marker beside it, with `rm -f`; on `CLAIM_UNATTRIBUTED`, keep both.
- **If the merge happened after your session ended,** the next session in the worktree releases first (step 4).
- **Board-sync releases** every claim on a ticket once it is Done, Canceled or a Duplicate, at its next pass (SMD-3600). `release_claim` then answers `already_released`, naming board-sync and the reason, and the hook's next renewal leaves an `.ended.json`. Either way, once your work has merged, the release is done: delete the token file and any marker beside it. Before it merged, the ticket closed under you: `CLAIM_RELEASED`. Board-sync sees tickets, not PRs: a piece's claim on a ticket still open is yours to release. If the board closes a multi-PR ticket at its first PR's merge, the other pieces' claims go too: tell the user, who reopens the ticket or files the rest as a ticket of its own.

## Step 7: a lost token

If you lose the token, wait for the lease to lapse and claim the work again: your key takes over its own lapsed claim with a new token. A re-claim of work whose PR is open takes `lease_seconds: 604800`. Or ask the user to release it with an operator key, with a reason.

## Reply codes

### `WORK_CLAIMED`

**On `claim_work` for a new claim,** read whose claim is in the way:
- **its id is in your `.work-claims/`:** it is yours. Work under it, or release it and claim the piece. The reply's advice about a lost token is not for you.
- **your key's, but not in your files:** another session of yours. Stop, and give the user its label from `list_claims`.
- **another key's:** stop, and tell the user who holds it.

**On a renewal,** yours or the hook's, it means your claim lapsed and another claim now covers its work. A `claim_work` with your token on the same ticket and piece is a renewal (step 4), and since SMD-5097 its reply says so as `renew_claim`'s does: "Your claim lapsed before another covered its work." Where the reply says it could not read whether your token names your own claim on exactly this work, it does when your token file's ticket and piece are this call's. It shows as a `<claim id>.blocked.json` (its section is under "Marker files"); with no marker, treat your own refusal the same. Another agent may have built part of the work since. Stop: finish a local commit in progress, but don't push, open a PR or ask for a merge. Tell the user, and renew again only on their decision:
- **carry on:** each other claim must end first, if it is still live: its holder releases it, the user releases it with the operator key and a reason, or it lapses. A release, forced or by its holder, can be refused `CLAIM_UNATTRIBUTED` too: one saying an operator must act leaves only a lapse. List the ticket's claims with `include_ended: true` at each renewal point to see whether it has ended. Then delete the marker and renew with the file's lease. Once yours is renewed, a lapsed claim on its work can't be revived while yours stays live. What follows is under "After the user's carry on".
- **drop it:** call `release_claim` on your claim (a lapsed claim can be released). Once the release lands, delete the token file and the marker; on `CLAIM_UNATTRIBUTED`, keep both.
- **split around it:** follow "Splitting a ticket into pieces".

If the claim in the way has its id in your `.work-claims/`, it is your own piece: release the older claim and, once the release lands, delete its files; on `CLAIM_UNATTRIBUTED`, keep them.

### `CLAIM_UNATTRIBUTED`

The agent registry can't give the server your key's agent id, so the brain can't tell that a claim made under it is yours. `renew_claim` and `release_claim` answer it, and since SMD-3705 so does `claim_work` with your token on its own work. Keep the token and its file.
- **On a forced release, or a park or lift of any claim** (the operator key's acts; the reply opens "Refused: a forced release of claim …" or "Refused: parking claim … or lifting its park"): the key's agent id is what classifies an operator, and the registry can't give it. The bullets below are about renewing and releasing your own claim, and don't apply. As the reply says, retry shortly, or tell the user an operator must act.
- **It says retry shortly:** retry (a lapsed claim: after the check below). A live claim's lease still runs: retry at your next renewal point.
- **It says an operator must act:** tell the user once (again after a compaction or on resume): the claim can't be renewed or released until an operator acts. Don't renew again until they say one has acted. Leave any marker beside the token file in place meanwhile, one naming a claim the user already decided on included: the hook doesn't renew a claim with one. While the claim is unreleased, this holds over every sentence of this rule that says to renew, retry or delete the marker. Instead, at each renewal point, look beside the token file and list the ticket's claims with `include_ended: true`, which needs no agent id. Yours shown `released` is handled as a refusal saying the claim was released (`CLAIM_RELEASED`). Once it shows `lapsed`, the next bullet's "don't push" holds, and another claim on its work claimed or renewed after your claim's `expiresAt`, other than one the user already decided on, is handled as `WORK_CLAIMED`.
- **It says the claim had lapsed:** it stays lapsed until a renewal lands, and a claim on exactly its work can take it over meanwhile. Make the check the reply gives, as in step 4's "If your claim may have lapsed", before you carry on or tell the user. Retry only if it finds no other claim, or only claims the user already decided on, now lapsed or released ("After the user's carry on": the reply's "stop, and tell the user" is not for those); with another, handle it as `WORK_CLAIMED`. While it stays lapsed, don't push, open a PR or ask for a merge: retry at each renewal point, and tell the user once if one of those is waiting on it.
- **On a brain from before SMD-3705,** the reply never says the claim had lapsed: if you were away longer than the lease, make that check anyway.
- **A `release_claim` refused `CLAIM_UNATTRIBUTED`,** anywhere in this rule (a split, your own older piece, step 6, dropping the claim): keep the token file and any marker beside it, and retry the release before your final reply (if an operator must act: once the user says one has acted). If it hasn't landed by then, tell the user the claim's id and that it is dropped, so a later session releases it rather than renewing it: without a marker, the hook renews it there once the registry answers.

### `CLAIM_RELEASED`

A refusal saying the claim was released, or lapsed and was taken over, means stop work on it and tell the user. So does an `.ended.json`, which the hook leaves when it finds the claim ended. One exception: a release because the ticket closed (`ticketClosed`, a reason `<ticket> closed: …`, from board-sync) after your own work merged is step 6 done for you, so delete the token file and the marker with `rm -f` and say so. Before your work merged, it means the ticket closed under you: stop and tell the user. Don't claim the work again without asking, whatever a reply suggests. Since SMD-3654, `claim_work` with that claim's token on the same work is refused the same way. On the user's go-ahead to do the work anyway, delete the ended claim's token file and any marker beside it, with `rm -f`, then claim it without the token (step 2) and keep the new token (step 3).

On `set_claim_waiting`, the same code says the claim ended: handle it as above.

### `ticketClosed`

Not a refusal but a fact on a reply. A ticket that is Done, Canceled or a Duplicate keeps no claim: board-sync releases every claim on it at its next pass (SMD-3600). Work on a closed ticket, such as its Verify or a follow-up, needs the ticket reopened or a ticket of its own. A claim or renewal on one says so (`ticketClosed`): if your work under it merged, that is its end; if not, the ticket closed under you, so tell the user. A refusal carrying it is under `CLAIM_RELEASED`.

### `already_released`

`release_claim`'s answer for a claim that had already ended, naming who ended it and why. When board-sync ended it because its ticket closed after your work merged, the release is done (step 6): delete the token file and any marker beside it. When board-sync ended it before your work merged (the ticket closed under you), or it was taken over or released by someone else, handle it as `CLAIM_RELEASED`.

### `CLAIM_NOT_YOURS`

The key, or the token, is not the claim's.
- **On `set_claim_waiting`:** renew, and handle what the renewal answers (step 4, and its code's section here). A stamp refused never blocks the work.
- **Your own key, another token:** another session of yours holds it, or this session lost its token. Give the user the claim's label from `list_claims`. If this session lost the token, follow step 7.
- **Another key:** the claim is not yours. Leave its work alone, and tell the user who holds it.
- **A forced release:** only an operator key may release another holder's claim. A session holds an agent key ("Keys"): ask the user.

### `CLAIM_NOT_FOUND`

No claim has that id. Check the id against the token file's `id`, or against `list_claims`; a claim id is a uuid, and is not the token.

### `CLAIM_LIMIT`

Your key holds as many live claims as the operator's cap allows (SMD-3606), so the work is not claimed. Release a claim whose work has merged (step 6); `list_claims` with `holder` set to your key's name shows yours. If every one is live work, tell the user, who may raise the cap with `set_work_claim_cap`.

### `REFUSED_CLAIM_INPUT`

An argument is malformed: a ticket key, a piece, a lease out of range, or an id or token of the wrong shape. Fix the call from the reply's words. Never pass a token in another argument; the reply masks one it finds there.

### `REFUSED_CLAIM_KEY`

The key is an ingested (importer's) key, which cannot claim work. Claims are made with a session's own key ("Keys"): tell the user.

### `REFUSED_NOT_OPERATOR`

Parking a claim or lifting a park (`set_claim_waiting`'s `parked` and `lifted`), setting the cap (`set_work_claim_cap`) and releasing every claim of a holder (`release_holder_claims`) are the operator's, made with a key classified `operator` ("Keys"). A session stamps only `work` and `maintainer` (step 5). If the user asked for one of these, tell them it needs their operator key.

### `CLAIM_CAP_UNATTRIBUTED`

`set_work_claim_cap`'s refusal: the operator's key is known by its agent id, which the agent registry can't give the server. As the reply says, retry shortly, or, if an operator must act, tell the user. A session doesn't set the cap.

### `RELEASE_HOLDER_UNATTRIBUTED`

`release_holder_claims`' refusal, read as `CLAIM_CAP_UNATTRIBUTED` is: retry shortly, or tell the user an operator must act. A session doesn't release another holder's claims.

### `REFUSED_CURSOR`

`list_claims` was given an `after` that is not its cursor, or that was made with other filters. Page with the previous reply's `cursor`, as given, and the same `ticket`, `holder` and `include_ended`.

## A lapse and its revival

Since SMD-3654 a renewal that revived a lapsed claim says when it had lapsed, and names any claim made or renewed on its work meanwhile. Your claim is renewed by then.
- **It names a claim made or renewed meanwhile:** another agent may have built part of the work. Handle it as `WORK_CLAIMED` on a renewal. One under your own key may be another session of yours: give the user its label from `list_claims`.
- **It couldn't read them, or couldn't tell whether the claim had lapsed:** make the check it gives. List the ticket's claims with `include_ended: true`; a claim other than yours on its work, claimed or renewed after the time it names, is handled as above, and with none, delete any marker beside the token file and carry on.
- **It says no other claim was made or renewed:** carry on.
- **After any lapse, or time away longer than the lease,** run step 1's "Find its work" again before you push: a branch or PR for the ticket may have appeared meanwhile. The hook's log line says when its own renewal found a lapse.

## Marker files

Claude Code's session hook writes a marker beside a token file when it finds something to stop for. It never renews a claim that has one.

### `<claim id>.ended.json`

The hook leaves it, without the token, when it finds the claim ended. Handle it as `CLAIM_RELEASED`: stop work on it and tell the user, unless board-sync released it because the ticket closed after your work merged (`ticketClosed`). Then the release is done: delete the token file and the marker.

### `<claim id>.blocked.json`

A renewal was refused `WORK_CLAIMED`, or found claims on the work made while yours had lapsed. The hook writes one:
- for its own renewal;
- for yours, when its claims hook was pasted from the session hook's 1.7.3 on (one pasted earlier never sees your refusals);
- with the code `CLAIMED_WHILE_LAPSED`, when a renewal's reply names claims made or renewed while the claim had lapsed (or couldn't read them, or whether it had lapsed), or instead of reviving a claim it finds lapsed with another claim made or renewed on its work since.

A `CLAIMED_WHILE_LAPSED` marker saying something couldn't be read gets the check in "A lapse and its revival" first; stop only if the check finds a claim. A marker saying it was cut, or a reply saying "and N more", names only some claims: list the ticket's claims with `include_ended: true` for the rest, your own pieces among them, before you tell the user. Otherwise handle it as `WORK_CLAIMED` on a renewal: stop, tell the user, and act on their decision.

### After the user's carry on

The renewal you then make names the claim that was in the way again, and the hook may write a marker for it more than once before that renewal lands. Until that renewal lands, a marker showing that claim lapsed or released is the claim they decided on, and so are the reply of the renewal that lands and a marker quoting that reply ("Renewed your claim …"): no new stop. Delete each such marker, and renew with the file's lease if your claim is not renewed yet: a marker from the hook's lapse check says "not renewed". A `WORK_CLAIMED`, or a marker showing that claim live, means its holder revived it: stop, and tell the user. Once that renewal has landed, any other reply or marker naming that claim means its holder may have worked on it since: tell the user. If you can't tell whether the user has decided, after a compaction or on resume, tell the user.

## Splitting a ticket into pieces

When a ticket's work splits into several PRs, release the whole-ticket claim and, once the release lands, delete its token file and any marker beside it, with `rm -f`: the hook may have just made an `.ended.json` of it. On `CLAIM_UNATTRIBUTED`, keep both and work under that claim until the release lands (`CLAIM_UNATTRIBUTED`). Claim the open PR's piece with `lease_seconds: 604800`, and each later piece when you create its worktree.

## Subagents

When you hand work to a subagent in another worktree, name the claim id in the task: `.work-claims/` is not copied to a new worktree. A subagent works under a claim its caller names, or one in its worktree's files. It doesn't renew, release or stamp that claim, and it reports a marker to its caller rather than deleting it.

## The agent runner

The agent runner claims differently (SMD-4087, decision 6). It is the caller of the session it starts, and it holds the claim: it claims over the stable brain's REST core with its own agent-kind key (`POST /v1/claims`, not an `open-brain` connector) once `GET /v1/brain` names the stable tier, passing the branch the run is about to make as the claim's `branch` (step 2), and keeps the token in its own directory (`~/.config/open-brain/agent-runner/claims/<id>.json`), beside its secrets and outside every worktree's `.work-claims/`. A REST core before 2.3.0 refuses the branch as an unknown key, and the runner then claims again without it. A claim answered `claim_changed` that reads live is checked with one renewal before the run goes on. The agent session it starts works under that claim and neither renews nor releases it, as a subagent doesn't ("Subagents"); the brief names the claim's id. The runner stamps the claim too (step 5): `maintainer` when it publishes its draft PR, over `POST /v1/claims/{id}/waiting`, and the session it starts doesn't stamp. The steps are otherwise the runner's too — only the door (REST, not a connector) and the token's home differ.

## Keys

A claim belongs to its key's agent id: the key that claimed it renews it, and no other. The operator key can force-release any claim, and it belongs to the person, so sessions should hold an agent-kind key.

A default install hands its one key to the coding client, and SETUP.md classifies that key `operator`. A claim's reply shows it as `holderKind: "operator"`. `null` means a key never classified. The kind is stamped when the claim is made, so an older claim keeps the kind it was made with. **Don't change keys yourself:** tell the user, and point them here. These are their steps, on the machine that runs the brain, from its main checkout:
1. `bun server-portable/keygen.ts --name <a name no key has had> --scope write`. Add the printed line to `MCP_ACCESS_KEYS`, replacing no other line: a name twice keeps the REST core from starting.
2. Restart the stack, so the server reads the new key.
3. `SELECT set_agent_kind('<that name>', 'agent');`
4. Point the connector at the new key, and copy it into the session hook's `claim_key_file`.

Do this only while the key holds no live claims.
