# 693. Claim replies name their section of the claim rule's reference, where a session finds the handling (SMD-5061)

PR 2 of SMD-5061. PR 1 (OB1 PR 1018) moved the claim rule's full text into `docs/work-claims.md`, with a section for each reply code that check 62 holds there.

**What changed.**
- **`server-portable/render.ts`:**
  - `claimRulesPointer(section)` gives the pointer. `claimRefusal` wraps each claim tool's whole refusal function, so every code it renders names its section, one it doesn't know included. All seven claim tools' refusals are wrapped.
  - A claim's or renewal's pointers for "A lapse and its revival" and `ticketClosed` come together at its end, after all its words (`okPointers`); `release_claim`'s `already_released` names its own. A renewal both lapsed and on a closed ticket names two, in a row.
  - `set_claim_waiting`'s `CLAIM_RELEASED` for board-sync's release of a closed ticket says it as a renewal does: the reason, and done if the work merged.
- **The session hook, 1.13.8** (`recipes/session-capture-hook/lib/claims.mjs`): `markerSaid` measures a reply's own words against its 600-character cut, not its trailing pointers (one or two), and keeps the pointers whole after a cut. A refused stamp's log line is measured the same way, at 600 characters where it was 300, and says so with "…" when it cuts; a dropped stamp's keeps its 300.
- **`scripts/check-consistency.ts`:**
  - Check 62 also needs a heading for each section `render.ts` names by a literal (`claimRulesPointer("…")`), fails an argument it can't read (anything but a double-quoted literal or `r.code`), and holds a section to what the hook keeps whole (1 to 80 characters, no quote), reading the hook's own pattern to hold the two alike. A heading inside a fenced block counts for no section.
  - Check 47 lists `docs/work-claims.md` as named by `render.ts` and by the suites' assertions, and opened by none of them.
- **`docs/work-claims.md`:**
  - `CLAIM_UNATTRIBUTED` gains a bullet for a forced release, or a park of any claim, told apart by the reply's opening.
  - The page, `server-portable/README.md` and the hook's README say how a reply names its section.

**Why.** The ticket's third item: a session should meet a case's handling where it meets the case. PR 1 left the core's pointer line as the only route from a reply to the reference. A session that reads only the reply, such as a client of a brain outside this repository, now finds the section by its code.

**Held.**
- **`server-portable/test-server.ts`** (1901 assertions pass: 1899 before, plus two):
  - **The pointer itself:** every claim tool's refusal of a code its renderer doesn't know must end with that code's pointer, and a plain claim, a live renewal and a plain release must name none.
  - **The pinned words:** the assertions that pin the claim replies' words strip the pointer for the section they expect (`unruled`) before reading them, so a missing or wrong pointer fails them.
  - **The refused stamp:** pinned whole for a closed ticket, in the stamp refusals' existing assertion.
  - **A renewal both lapsed and on a closed ticket** ends with both pointers together, after its words.
  - **Mutants:** seven each fail it — `list_claims` unwrapped; the lapse, closed-ticket and `already_released` pointers each dropped; every refusal pointing at one section; the stamp's closed-ticket branch dropped; a renewal's pointers put back after their own sentences.
- **`server-portable/test-rest-sql.ts`:** the sixteen places that pinned a claim reply's end or whole text read it the same way. 646 assertions pass.
- **The session hook's suite** (1290: its 1286 unchanged, plus four): a reply whose own words fit keeps them whole with its pointer, and one past the cut is cut with the pointer kept; a renewal ending in two pointers keeps both after the cut; a closed ticket's refused stamp is logged with its last sentence and its pointer, and one past the line's cut says so. Mutants of each (the old cut, a one-pointer tail, an unmarked cut, the 300-character line) fail it. Its other patterns read a reply from its start, or match a phrase inside it, so the pointer's tail doesn't reach them.
- **Check 62:** a reference that renames "A lapse and its revival" fails it, and so do a section named by a variable and a hook pattern narrowed to 40 characters.
- **A run-it review** fed the real `render.ts` replies through the real hook, 32 replies over 44 hook runs. Every marker and log line ended with the right pointers, and no expiry was read from a pointer.
- **The agent runner** reads the REST core, whose JSON answers carry no reply text, so nothing it reads changed.

**Review passes.**

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | The pointer pushed the hook's markers past their 600-character cut, losing the reply's last sentence | cold-read, walkthrough | `markerSaid` counts the reply's own words; hook 1.13.8 |
| 1 | `CLAIM_UNATTRIBUTED` on a forced release or a park pointed at a section written for one's own claim | walkthrough | The section gains a bullet for it |
| 1 | A refused stamp after board-sync closed the ticket hid `ticketClosed` and the reason the section branches on | walkthrough | Said as a renewal says it |
| 1 | The literal sections a pointer names were held by nothing | cold-read | Check 62 reads them |
| 2 | A renewal both lapsed and on a closed ticket put its lapse pointer mid-reply, where the hook's cut counted it and cut it away | cold-read, walkthrough | The reply's pointers come together at its end; the hook's tail match bounded to two |
| 2 | A refused stamp's log line, cut at 300 counting the pointer, lost the closed ticket's last sentence and the pointer | cold-read, walkthrough | Measured as a marker is, at 600 |
| 2 | Check 62 read only double-quoted literals, so a section passed another way went unheld | cold-read, walkthrough | It fails an argument it can't read, and a section the hook can't keep |
| 3 | No test held the hook's tail match to two pointers: a one-pointer tail passed | cold-read | A test with two pointers past the cut |
| 3 | The stamp line's cut gave no sign, and lengthened a dropped stamp's line too | run-it, cold-read | "…" on a cut; the dropped line keeps 300 |
| 3 | Check 62's section shape copied the hook's with nothing holding them alike, and counted a heading in a fence | cold-read | It reads the hook's pattern, and skips fences |

**Tidied while the files were open.** `lapseText` folded back into one function, as on main, since pass 2 moved its pointer out; comments and check 62's header entry brought up to what passes 1 to 3 built; "a reply on a closed ticket" narrowed to a claim or renewal, which alone names `ticketClosed`; the hook README's coverage list given pass 3's two tests; a lift named beside a park; a few sentences made plainer.

**Not taken.**
- The pointer goes last, not first. Put first, it would break the hook's patterns, which read a reply from its start.
- A code no renderer knows still names its own section, which the reference would lack. No such code can reach a renderer today: the type unions cover every one, and check 62 holds a heading for each.
- The `⚠ Claimed` key on search and fetch results (`CLAIMED_KEY`) names no section: it is no claim tool's reply.
- An operator's park or lift of a claim board-sync released for a closed ticket is refused in the holder's words ("delete the token file"): the refusal doesn't carry the state asked for, and a renewal's refusal shares its type; an operator reads past it.

**Follow-ups.**
- SMD-5097: a `claim_work` sent with the caller's own token, refused `WORK_CLAIMED`, uses a fresh claim's words where the rule reads it as a renewal.
- SMD-5110: a marker past its cut keeps the reply's first 540 characters, not its last sentence. That predates this PR.
