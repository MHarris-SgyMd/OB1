---
type: added
bump: minor
tickets: [SMD-5658]
migrations: []
---

## Changelog

The operator GUI has an Approvals page (`/dashboard/approvals`, in the nav): every ticket's open approvals for the agent runner, and a ticket's own page with the brain's copy of its title and description, each character a reader cannot see marked, its two times and its history. A session whose key may approve approves the text shown, its hashes pinned so the brain approves that text or refuses; one that may withdraw withdraws. Before it, an approval was a terminal command (`scripts/agent-runner/approve.ts`) or a hand-written request (SMD-5658).

## Record

The operator GUI approves the text it shows — PR 2b of SMD-5658 (SMD-5658)

PR 1 (OB1 PR 1218) made the operator key and approvals from a terminal; the maintainer asked for a GUI page too. PR 2 split at its plan (2026-12-23): PR 2a (OB1 PR 1236) gave one ticket's approvals read the copy's text, over REST alone; this PR is the page.

**What changed.** The page's markup and server file, a pure module of the GUI's library, the write pages' shared words, the nav, and a suite. No migration, no REST route, no tool.

- **The list** (`/dashboard/approvals`) reads `ticket_approvals`: every ticket's open approvals, newest first, a page at a time by the core's cursor. Each row gives its ticket, linking to the ticket's page, who decided and as what, the policy and reasons on one line, cleaned, and what the brain says of it in words: live; open and not live, with why; live but of a text the copy no longer holds.
- **A ticket's page** (`?ticket=SMD-…`) reads it with `include_text`. The copy's title and description are printed as text, never as markup. Each character the hash covers and a reader cannot see is shown where it stands as `<U+XXXX>`, and the count is said above the text. The set is the agent runner's own (`select.ts` `HIDDEN_TEXT`), written in the GUI's library since its build cannot import the runner's file, and held to it over every code point: a control, a carriage return, a bidirectional mark, a zero-width, default-ignorable (a variation selector, a filler, a tag character), private-use or unassigned code point, a line separator, the braille blank. A newline and a tab are shown as themselves, and so are a joiner between two parts of an emoji and a single U+FE0F after a pictograph. The text is marked in one pass. The page says when board-sync copied the text and the ticket's time in Linear the copy holds, and lists the ticket's history.
- **Approve.** A session whose whoami names `approve_ticket` is offered the form. It carries the sha256 of the title and of the description as the server received them, computed on the server (174's rule: UTF-8, a null description as the empty string), never from a posted field, which a browser rewrites. So the brain approves that text, or refuses with `APPROVAL_TEXT_DIFFERS` when board-sync copied another since; the page then shows the new copy. An answer without the text, or whose text does not hash to the copy's hashes, offers nothing to approve. The policy defaults to `maintainer`. Reasons left blank are "Approved in the operator GUI at" the time to the second, as `approve.ts`'s are, so approving again replaces the approval with a new time, which a ticket the runner has run needs.
- **Withdraw.** A session naming `withdraw_ticket_approval` withdraws while an approval is open: an operator key every open one, any other key its own.
- **After either.** A decision that lands answers a redirect to the ticket's page, which says once, from a flash cookie tagged with the session that made it, what was done. Each refusal is said in the page's words, with what was typed kept: a key that is no decider, with its kind; no copy; untrusted text; the agent decider's rule (SMD-5605); a write the brain did not answer, which may have been made. A session that may do neither is offered no form and has its posts refused, 403. A ticket that is no key is said, and nothing is asked.
- **What the page cannot say.** It reads the brain alone. It does not read Linear, whose text the runner hashes at each tick, so it says the copy's Linear time for the operator to compare. It does not read the runner's run records. So it says what the runner counts, as its rule (`select.ts` `approvalVerdict`) does: an operator key's approval alone until SMD-5002, never its own key's, none while its run's draft PR on the ticket is open, and one made after its last run on the ticket ended, past a margin for the clocks. A live row whose decider is not of operator kind says the runner does not count it.
- **Files.** `dashboard/src/lib/approvals.ts` (pure: the address, the marking, the view, the forms, the words); `src/routes/approvals/`; `src/lib/server/writes.ts` (the flash cookie and two verbs); `src/lib/types.ts`; the nav; the GUI's README.

**Bump.** Minor: a new page of the shipped image, a URL a client is given, as a new REST route is minor (the maintainer's reading, 2026-11-26). MAINTAINING.md's list does not name a GUI page, so this is left to the maintainer to read.

**Held.**

- `dashboard/test-approvals-page.ts`, run in CI's portable-server job and ci-parity:
  - the address;
  - the marking of each hidden character, held to the runner's `HIDDEN_TEXT` over every code point, and 40,000 joined emoji marked in well under a second;
  - the list rendered by the GUI's own Svelte, a reason's line break and a decider's bidi mark taken out;
  - a ticket's page: the text as text, never markup, a `<script>` in a description printed escaped, the marks and their count, the two times;
  - the approve form's pins, the sha256 of the text as received, its CR LFs kept;
  - no form for a session that may not approve, and none with no copy or a text that does not hash to its hashes;
  - the flash said to its own session alone;
  - the actions: refused before any call for a session that may not or a form without hashes; a policy counted by code point (100 emoji pass, 101 do not), reasons' line breaks one each; the core asked with the default policy, timed reasons and the pins; each refusal's words;
  - a later page's empty words, a cut list said not whole, an empty description shown as none.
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
  - a joiner inside an emoji marked;
  - the default-ignorable code points left out of the set, and the braille blank;
  - a joiner that copies the text before it, as the first build's did;
  - a skin-tone modifier not taken as a part of an emoji;
  - a live approval by a key not of operator kind said to count;
  - a U+FE0F after a letter left unmarked;
  - a policy counted in UTF-16 units, not code points;
  - reasons' CR LF breaks counted two each;
  - a later, empty page saying no ticket holds an approval;
  - an empty description shown as an empty box;
  - a list the core cut with no cursor said whole.

**Review passes.** Three. Pass 3 ran the suite as CI's runner would, in `oven/bun:1.4.3` on Linux, 4 CPUs, no network, five rounds under four burners, the GUI's packages installed there: 25 of 25 each round, the timing row 19 to 94 ms, and found nothing to fix. Pass 1 also ran the page on a scratch stack built from this branch, through its proxy: signed in with an operator key, a seeded copy holding a CR LF and a bidi override showed both marked, the form's pins were the sha256 of the seeded text, the approve landed and read live, a pin of another text was refused in the page's words, and the withdraw landed (12 checks); the smoke's six approvals rows passed.

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 1 | The marking missed what the runner's rule calls hidden: variation selectors, the combining grapheme joiner, the Hangul fillers and the braille blank showed as nothing, so a payload in variation selectors read as plain text | cold-read | the runner's set, held to `HIDDEN_TEXT` over every code point |
| 1 | Each joiner copied the text before it: 40,000 joined emoji held the GUI's server for 48 seconds | cold-read | one pass, each code point read against its neighbours alone; a timing row |
| 1 | A joiner after a skin-tone modifier was marked, so common emoji said the text held a hidden character | cold-read | a skin-tone modifier and a presentation selector end a part of an emoji |
| 1 | The approve's words said the runner takes the ticket, where it counts an operator key's approval alone, never its own key's, none while its draft PR is open | cold-read | the words say what the rule counts; a live row by a key not of operator kind says it is not counted |
| 1 | The listing's cursor took 16 digits, past 2^53, where `Number()` rounds | cold-read | 15 at most |
| 2 | The policy row counted `✓`, one UTF-16 unit, so a count of UTF-16 units passed it | cold-read | 100 emoji pass, 101 are refused |
| 2 | Reasons typed to the field's limit with line breaks were refused: the browser counts a break as one and posts it as CR LF | cold-read | the breaks are read as one each, as writes.ts's typed() reads a field |
| 2 | A later, empty page said no ticket holds an open approval; a list the core cut with no cursor ended as if whole; an empty description showed an empty box | cold-read | each said in words of its own |

**Not taken.** A marker is plain text, so a description that holds the characters `<U+200B>` looks like a marked one; the count above the text tells them apart, and a look-alike marks nothing hidden. The page's data (`__data.json`) is not held to its fields by the smoke, as the parts page's is: its load returns the lines it shows and the pins, nothing of the raw read. The bad address's line is plain text where it was an alert; the withdraw's sentence is not tied to its button by `aria-describedby`.

**Tidied while the files were open.** A tidy read after the three passes: 20 items in 8 files, none a behaviour change. Comments made true since pass 1 (four shown as themselves, a decider's kind, where the pins are offered, the reasons' two docs), `refusalOf` returning its words, the policy's placeholder from `DEFAULT_POLICY`, a constant moved off `PAGES`'s doc comment, the smoke's count of the read key's views, a row's message that claimed a re-read it no longer holds, the CI note placed after the paragraph it adds to, and three words of the README and the record. The suite's rows were the same but that one message, and all 20 mutants were killed again.
