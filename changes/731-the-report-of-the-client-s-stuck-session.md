# 731. The report of the client's stuck session is filed, and the design page says where each open thing went and what waits on the maintainer (SMD-5203)

PR 1 of SMD-5203. Prose alone: two pages and this record.

**What changed.**

- `docs/mcp-listen-streams.md`, decision 5:
  - A layer of the maintainer's, the decision's last, has five words of theirs of 2026-12-13, each whole, with what they were asked and told. What the author did on each, and the author's reading, are marked as the author's.
  - The digest's "Open with the maintainer" has their word on SMD-4493's closing, then three things told to them that wait on their word, then the ticket each open thing became: an interactive session's `/mcp` (SMD-5206), the client's behaviour (SMD-5203), the 503 after the authorization server is recreated (SMD-5204) and the grant left by sign-in pages completed late (SMD-5205). Apart from those, it names the ticket for what SMD-4493's Verify left unmeasured through a tunnel (SMD-5202).
  - The paragraph at the digest's head, its list, the layer and the page's summary give the report's address. The summary counts twenty-seven layers, thirteen of them the maintainer's.
  - Three bullets are marked †, each for saying the report is not the author's to file or is still the maintainer's. The register of daggers says what stands of each.
  - Four older sentences that put the tunnel's runs on SMD-4347's list name SMD-5202 too, and two older bullets that say a thing is the maintainer's to say have an author's note with what became of it.
- `docs/mcp-client-refresh.md`: the bullet on whether that state (a session that answers its own tool calls) is new in the client ends with the report's address.

**Why.** SMD-4493's last piece merged with the report still a draft that only the maintainer would file, and with three things on the design page worded as questions to them. On 2026-12-13 they said "file follow ups as needed", of two other questions, and "file the drafted report to Anthropic". The author filed five tickets and the report, and closed SMD-4493. The pages said none of it.

**Put and told to the maintainer.** Each is in the layer.

- Told, and not asked: that SMD-4493 was closed on the author's reading of "file follow ups as needed"; that each open thing was made a ticket on that reading; and that the report went as a new one and not as a comment on the nearest.
- Told in the report of this piece's first review: the reference on the report's page, below.
- Asked in that report: what is done about the reference; whether SMD-4493's closing stands; and whether a comment is added on the nearest report. Their word: "close 4493". The other two wait, with the author's reading on the tickets: the digest lists the three.
- This piece also rewrites the digest's list of what is open, which is beyond what "proceed w/ small pr" was said to.

**Review passes.** One pass, by two independent readers, each with a copy of the commit and the exchange with the maintainer, neither shown the other's report: one checked each claim against the exchange, the tickets and the report as filed; the other read it cold as the maintainer who merges it.

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 1 | The new layer, the digest and the summary said the maintainer had answered the three open things and how the report is filed, and that nothing is open with them. Their word was given to another question, the form of the report was the author's choice, and two things told to them were unanswered | cold-read | The layer has their words, what they were asked and told, and the author's acts marked as such; the digest lists what waits on their word |
| 1 | The description's address of the report put a reference to this repository on the report's public page, where the maintainer had agreed to a report with nothing of this project in it | cold-read | Taken out of the description; told to the maintainer; on the digest's list |
| 1 | Three pointers the piece did not touch landed on the wrong layer once it added one: two "last layer"s, and "five after it" | run-it | Each mended |
| 1 | The record, the commit and the description said the summary gives the report's address, which it did not; "cut to the 256 characters" was 247 under a cap of 256; "names the nearest" was of a report that names three | run-it | The summary has it; each said as it is |
| 1 | Two bullets that say the report is still the maintainer's to file were left unmarked beside the one marked †, and the record pointed to the wrong layer for one | run-it | Marked, with the register; the pointer mended |
| 1 | The sentences that put the tunnel's runs on SMD-4347's list did not name the ticket filed for them | cold-read | SMD-5202 named at each |
| tidy | The record was behind the maintainer's word "close 4493": four words for five, four things waiting for three, a closing listed as waiting that its own last sentence said was answered, and things asked in the review's report under "not asked" | cold-read | The record's paragraphs on the layer, the digest and what was put and told are written again |
| tidy | What SMD-5202 holds was said three ways, a frozen client through a tunnel in one and not in another; the word given to two questions was "another question" in two places; "the digest's head" meant a paragraph in one place and a list in two; and a bullet that still says "still open" pointed to a list that no longer says so | cold-read | Each said one way; the bullet has an author's note |

**Tidied while the files were open.** By one tidy reader, 14 items: pronouns given their nouns, three pointers made exact, and sentences that read two ways. No fact changed: each file's code spans, numbers, dates, ticket ids, quotations and table rows are the same before and after, by count.

**Not taken.**

- The operator's page: what it tells a user to do is unchanged until the client changes, and it names no ticket.
- The first commit of this piece gives the report's address in its message. A merged commit of SMD-4493's that names another report there by its address left no reference on that report's page.

**Checked.** `scripts/check-consistency.ts` passes. No suite and no typecheck was run: no file they read is changed. No reader has read what the review rewrote, the commit of the maintainer's word after it, or the two commits of the tidy.

**Follow-ups.** The five tickets filed on 2026-12-13, before this piece: SMD-5202, SMD-5203, SMD-5204, SMD-5205 and SMD-5206. Left on this ticket: to measure again when a version of the client says the behaviour is mended, and then the operator's page.

**Upstream status.** The report is `https://github.com/anthropics/claude-code/issues/116871`, filed on 2026-12-13 under the maintainer's account, on their word. Its text is the draft as the fifth review of SMD-4493's PR 4c-3 left it, the title put more shortly, 247 characters for 294, under the tracker's 256. The text names nothing of this project. The first description of this pull request gave that address, which put a reference to this repository on the report's public page: the description no longer has it, the reference was still there when read again, and whether it can be taken off is not known.
