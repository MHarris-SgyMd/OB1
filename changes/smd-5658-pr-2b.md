---
type: added
bump: minor
tickets: [SMD-5658]
migrations: []
---

## Changelog

The operator GUI has an Approvals page (`/dashboard/approvals`, in the nav): every ticket's open approval for the agent runner, and a ticket's own page with the brain's copy of its title and description, each character a reader cannot see marked, its two times and its history. A session whose key may approve approves the text shown, its hashes pinned so the brain approves that text or refuses; one that may withdraw withdraws. Before it, an approval was a terminal command (`scripts/agent-runner/approve.ts`) or a hand-written request (SMD-5658).

## Record

The operator GUI approves the text it shows — PR 2b of SMD-5658 (SMD-5658)

PR 1 (OB1 PR 1218) made the operator key and approvals from a terminal; the maintainer asked for a GUI page too. PR 2 split at its plan (2026-12-23): PR 2a (OB1 PR 1236) gave one ticket's approvals read the copy's text, over REST alone; this PR is the page.

**What changed.** The page's markup and server file, a pure module of the GUI's library, the write pages' shared words, the nav, and a suite. No migration, no route, no tool.

- **The list** (`/dashboard/approvals`) reads `ticket_approvals`: every ticket's open approvals, newest first, a page at a time by the core's cursor. Each row gives its ticket, linking to the ticket's page, who decided and as what, the policy and reasons on one line, cleaned, and what the brain says of it in words: live; open and not live, with why; live but of a text the copy no longer holds.
- **A ticket's page** (`?ticket=SMD-…`) reads it with `include_text`. The copy's title and description are printed as text, never as markup. Each character the hash covers and a reader cannot see is shown where it stands as `<U+XXXX>`, and the count is said above the text: a control, a carriage return, a bidirectional mark, a zero-width, private-use or unassigned code point, a line separator. A newline and a tab are shown as themselves, and a joiner inside an emoji is left. The page says when board-sync copied the text and the ticket's time in Linear the copy holds, and lists the ticket's history.
- **Approve.** A session whose whoami names `approve_ticket` is offered the form. It carries the sha256 of the title and of the description as the server received them, computed on the server (174's rule: UTF-8, a null description as the empty string), never from a posted field, which a browser rewrites. So the brain approves that text, or refuses with `APPROVAL_TEXT_DIFFERS` when board-sync copied another since; the page then shows the new copy. An answer without the text, or whose text does not hash to the copy's hashes, offers nothing to approve. The policy defaults to `maintainer`. Reasons left blank are "Approved in the operator GUI at" the time to the second, as `approve.ts`'s are, so approving again replaces the approval with a new time, which a ticket the runner has run needs.
- **Withdraw.** A session naming `withdraw_ticket_approval` withdraws while an approval is open: an operator key every open one, any other key its own.
- **After either.** A decision that lands answers a redirect to the ticket's page, which says once, from a flash cookie tagged with the session that made it, what was done. Each refusal is said in the page's words, with what was typed kept: a key that is no decider, with its kind; no copy; untrusted text; the agent decider's rule (SMD-5605); a write the brain did not answer, which may have been made. A session that may do neither is offered no form and has its posts refused, 403. A ticket that is no key is said, and nothing is asked.
- **What the page cannot say.** It reads the brain alone. It does not read Linear, whose text the runner hashes at each tick, so it says the copy's Linear time for the operator to compare. It does not read the runner's run records, by which the runner counts an approval only if made after its last run on the ticket. It says both.
- **Files.** `dashboard/src/lib/approvals.ts` (pure: the address, the marking, the view, the forms, the words); `src/routes/approvals/`; `src/lib/server/writes.ts` (the flash cookie and two verbs); `src/lib/types.ts`; the nav; the GUI's README.

**Bump.** Minor: a new page of the shipped image, a URL a client is given, as a new REST route is minor (the maintainer's reading, 2026-11-26). MAINTAINING.md's list does not name a GUI page, so this is left to the maintainer to read.

**Held.**

- `dashboard/test-approvals-page.ts`, run in CI's portable-server job and ci-parity:
  - the address;
  - the marking of each hidden character;
  - the list rendered by the GUI's own Svelte, a reason's line break and a decider's bidi mark taken out;
  - a ticket's page: the text as text, never markup, a `<script>` in a description printed escaped, the marks and their count, the two times;
  - the approve form's pins, the sha256 of the text as received, its CR LFs kept;
  - no form for a session that may not approve, and none with no copy or a text that does not hash to its hashes;
  - the flash said to its own session alone;
  - the actions: refused before any call for a session that may not or a form without hashes; the core asked with the default policy, timed reasons and the pins; each refusal's words.
- `dashboard/smoke.ts`, on CI's stack:
  - the list or its empty words, and the nav;
  - a ticket with no copy said so, with nothing to approve;
  - a read key offered no form, and its approve refused 403;
  - under `--writes`, an approve that reaches the brain and is refused in the page's words, so nothing is approved.
- Mutants, each killed by a row of the suite:
  - the pins taken from the brain's hashes, not computed from the text;
  - no marking;
  - either action not asking whether the session may;
  - no default reasons;
  - the description printed as markup;
  - the flash said to any session;
  - pins not held to the copy's hashes;
  - a joiner inside an emoji marked.
