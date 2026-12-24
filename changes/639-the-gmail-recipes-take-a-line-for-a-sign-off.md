# 639. The Gmail recipes take a line for a sign-off only when it is one, and cut a wrapped "On … wrote:" with its quote — "Thanks to Bob we shipped…" no longer ends an email (SMD-4838)

**What changed.**

- **`stripSignature`** in `recipes/_shared/gmail.mjs` takes a line in the last seven for a sign-off only when the new `isSignOff` takes it: the whole trimmed line is a `SIGN_OFF_PHRASE`, in any case, with punctuation, symbols, emoji and their marks, or format characters at most after it ("Thanks!!", "Thanks :)", "Thanks ❤️", "Regards ,"). Or when it starts "Sent from", as before.
  - The phrases are Regards; Best, Best regards, Best wishes; Thanks, and Thanks again, all, everyone, team, guys, folks, much, so much, very much, a lot, in advance, and regards, & regards, and best regards; Cheers; Sincerely, Sincerely yours. Each starts with a word of the old rule, so the new rule cuts only where the old one did.
  - The phrase is matched without the `u` flag, so its case folds ASCII alone, as the old rule's did. With it, "ſincerely," (a long s) and "thanKs," (a Kelvin sign) would have ended an email the old rule kept. The marks after it are matched with Unicode classes.
  - A sign-off line is still kept, and the lines after it go. The `--` delimiter, the seven-line window and SMD-4812's footer test are as they were.
- **`stripQuotedReplies`**, folded in at the maintainer's word: an "On …" line that doesn't end a sentence starts a wrapped attribution when it and the lines below it, trimmed and joined, end with an address in angle brackets and "wrote:". The span is at most four lines. The test is the new `wrappedAttribution`.
  - **Why it was folded in.** Before, the line and the three below it were joined, and the whole had to end "wrote:". The quote that follows an attribution comes inside those four lines, so a wrapped attribution was cut only when nothing followed it. The fixture's "wrapped On ... wrote across lines" message got its recorded output only because the old sign-off rule cut at its "Thanks for the quick turnaround on this one." line. With the sign-off fix alone, its body gained the two attribution lines.
  - **The address just before "wrote:" keeps prose whole.** Gmail, Apple Mail, Yahoo and Outlook all end the attribution that way: "Robert Example <bob@example.org> wrote:", the wrap sometimes just after the "<", and Outlook's "<bob@example.org<mailto:bob@example.org>> wrote:". So "On 6 Jan I'll send the deck, as" over "Bob wrote:" stays, and so does a line that mentions "@bob" or "ops@acme.example", or names an address mid-sentence ("On 12/6, Bob <bob@x.org> forwarded the thread and" over "here is what he wrote:").
  - **An "On" line that ends a sentence starts none,** so "On 3 June we ship." stays above "Robert Example <bob@example.org> wrote:" and a quote. A sentence ends in "!", "?", or "." after a word of three letters or more, so a client's wrap after "a.m." or "Jr." still starts one.
  - **A blank, "On " or quote line ends the span,** so "On 3 June we ship" stays above "On Tue, …, Robert Example <bob@example.org> wrote:".
  - **"@" is kept out of the address's first part.** Pass 2's pattern allowed it, so a long run of "@" after a "<" backtracked through every "@": 100,000 of them took 4.4 seconds, quadratic in the run. Now 200,000 take under a millisecond.
- **`recipes/_shared/test-gmail.mjs`** gains cell 10, 13 rows:
  - the ticket's sentences, one ending in "thanks!", two spelled with look-alike letters, and "Thank you," and "Kind regards,", which the old rule never took; 35 sign-offs that end an email;
  - the wrapped attribution with LF and CRLF line ends; over four lines; with no date digit, in Outlook's form, with a second line starting "Onboarding", wrapped after "a.m." or "Jr.", and with a no-break space before "wrote:"; split after its "<"; and, not taken for an attribution, over five lines or across a blank line;
  - ten prose forms; four "On" lines that end a sentence, each with LF, CRLF or a trailing space; an "On" line above an attribution, in either case, or a quote, indented or not; an "On" line at the end of the text; and a 200,000-character run of "@" read in under a second.
  - The suite has 75 rows.

**Why.** The old pattern, `/^(regards|best|thanks|cheers|sincerely|sent from)/i`, tested a prefix of the line. So any line in the last seven starting with those letters ended the email, and the lines after it were dropped. They are where a decision or a next step often sits. Both recipes' copies did this before SMD-4730 shared them. SMD-4812's tidy read found it.

**What a user sees.**
- **Emails the old sign-off rule cut keep more of their text.** The two recipes differ on what they already handled, as in SMD-4812's record:
  - **email-history-import** records a message in `sync-log.json` only once it is ingested. An email the old rule left under ten words was never ingested, and a re-run imports it if its window and `--limit` reach it.
  - **gmail-smart-pull** skips every message in `fetched.jsonl`. To recover a dropped one, remove its line and run again.
  - An email the old rule cut but left with ten words or more was ingested, and stays as it was.
- **A wrapped attribution that ends with an address in angle brackets and "wrote:" no longer reaches the body.** A short reply it padded past the ten-word floor is now skipped as too short: "Sounds good, see you then." over a Gmail attribution split after its "<" was ingested with 18 words, and is now `too_short` with 5.

**Held.**

- **The ticket's Verify.**
  - In the five-line email, "Thanks to Bob we shipped the release on time.", "Best of all, the rollback plan works." and "Cheerson is the vendor we picked." keep all five lines. So do "Regardless of the delay, …", "Thanks, Alice", "The rollback plan works, thanks!", "ſincerely," and "thanKs," (a Kelvin sign), and "Thank you," and "Kind regards,".
  - "Thanks,", "Thanks!", "Best regards,", "Cheers", "Sincerely," and "Sent from Outlook for iOS" each end the email, the line kept and the lines after it gone. So do 29 more, among them "sent from Outlook for iOS", "Thanks in advance,", "Thanks & Regards,", "Sincerely yours,", "Thanks team,", "Thanks :)", "Thanks!!", "Best  regards", "Thanks 🙏", "Thanks ❤️" and "Thanks 👍🏽".
  - All 34 fixture messages keep their recorded outputs in both recipes, "closing word kept then cut" and "wrapped On ... wrote across lines" among them. Nothing is re-recorded.
- **A differential run** of main's functions (at `9b8bd1bed`) against the branch's, over 200,000 texts, each a random mix of lines from a fixed set (`diff.mjs`, seed 4838):
  - `stripSignature`: 30,314 differ. Every one has a line in the last seven that starts with one of the six words but isn't a sign-off now, and main's output is a prefix of the branch's.
  - `stripQuotedReplies`: 42,538 differ. Every one has an "On …" line with a line ending "wrote:" in the three below it.
  - In 33,674 main cut more, at text ending in "wrote:" within four lines that the branch doesn't take for an attribution: 16,198 whose "On" line ends a sentence, 11,212 with an "On " or quote line in the span, 4,264 with no address in angle brackets just before "wrote:", 2,000 across a blank line. One was "On Friday I'll send the deck." over "Robert Example" and "wrote:", which main cleaned to nothing.
  - In 8,864 the branch cuts more, at a wrapped attribution: a quote follows it in 552, a blank line in 252, the text ends in 678, and another line follows in 7,382. The mixes are random, so many of these spans cross lines no client writes inside an attribution.
- **End to end.** Each recipe was run dry and live, on main and on the branch, under the stubbed Gmail. The runs are byte-identical: stdout, stderr, the pack, the state and sync logs, and every request.
- **Mutants, 62, each killed** (`mutants.py`, applied from a backup outside the tree, the file checked clean after):
  - the prefix pattern back, the ticket's mutant;
  - the phrase: not anchored at the line's start; case-sensitive; its case folded by Unicode (the `u` flag); one space only inside a phrase, and in "so much"; no two-word Best phrases; no "everyone", "team", "guys", "folks", "much", "very much", "a lot", "in advance", "and/& regards", "and best regards" or "Sincerely yours"; no Thanks phrases at all; "Thank you" and "Kind regards" taken as phrases;
  - the marks after it: not anchored at the line's end; one at most; none; no symbols; symbols narrowed to other symbols (no skin tones); no marks (VS16); no format characters; no space;
  - no "Sent from"; "Sent from" case-sensitive; the sign-off line dropped, not kept;
  - `wrappedAttribution`: the old four-line join back; no wrapped test at all;
  - the "On" line: untrimmed; no sentence test on it; the sentence test on the untrimmed line; any "." ending a sentence ("a.m.", "Jr."); a two-letter word ending one; only a four-letter word; no "!" or "?";
  - the address: any "@" for an address; no address required; the address anywhere, not just before "wrote:"; one ">" only after it; no "<" before it; only spaces before "wrote:"; "@" allowed in its first part (quadratic); spaces allowed in it; an empty name; an empty domain; "wrote:" case-sensitive;
  - the span: a blank, "On " or quote line allowed in it (three mutants); the span-ender case-sensitive; the span-ender tested on the untrimmed line; the span-ender taking "On" with no space after it; one line longer; one shorter; no bound at the text's end; continuation lines untrimmed; joined with a space.
- **Other checks.** `bun scripts/check-consistency.ts` and `bun recipes/_shared/test-atomize-text.mjs` pass.

**Review passes.**

| Pass | Finding | Caught | Fix commit |
| -- | -- | -- | -- |
| 1 | Common sign-offs the old rule caught ("Thanks in advance,", "Thanks & Regards,", "Sincerely yours,", "Thanks :)", "Thanks!!") were no longer sign-offs, so their signature blocks reached the body | run-it | `64d91aee3` |
| 1 | Any "@" named an address, so prose mentioning "@bob" or "ops@acme.example" above a "wrote:" line was cut as an attribution | run-it | `64d91aee3` |
| 1 | An email's last line starting "On", directly above a one-line attribution or a quote, was cut as part of a wrapped one | run-it | `64d91aee3` |
| 1 | The record didn't say that a short reply a wrapped attribution padded past the floor is now skipped | run-it | `64d91aee3` |
| 1 | No row held the sign-off's start anchor, its repeated marks or its spaces: three mutants survived | mutant | `64d91aee3` |
| 2 | The address test backtracked through every "@" of a long run after a "<": 100,000 took 4.4 s, quadratic in the run | run-it | `64d91aee3` |
| 2 | An emoji with a variation selector ("Thanks ❤️", "Cheers ✌️") was no sign-off, the selector being a mark; nor were "Thanks team,", "Thanks guys!" or "Thanks much," | run-it | `64d91aee3` |
| 2 | A line starting "On" above an attribution that doesn't start "On" ("Robert Example <bob@example.org> wrote:") was cut with it | run-it | `64d91aee3` |
| 2 | Twelve mutants survived: phrases, spacing and the span's bounds no row held, one throwing at the text's end | mutant | `64d91aee3` |
| 2 | The `u` flag folded "ſ" to "s" and a Kelvin sign to "k", so "ſincerely," ended an email the old rule kept, against the record's "cuts only where the old one did" | run-it | `64d91aee3` |
| 3 | Pass 2's digit test fixed only an undated "On" line: a dated one ("On 3 June we ship.") above "Robert Example <bob@example.org> wrote:" and a quote was still cut, and so was prose naming an address in angle brackets, both kept on main; the record called the first "still cut" | run-it | `64d91aee3` |
| 3 | The digit test kept a wrapped attribution with no date digit ("On Tuesday, Robert Example" over "<bob@x.org> wrote:") from being cut at the end of the text, where main cut it | run-it | `64d91aee3` |
| 3 | No row held a skin-tone modifier after an emoji, an "On"-prefixed second line ("Onboarding Team …"), or empty address parts: four mutants survived | mutant | `64d91aee3` |
| 3 | The timing row's 100,000 "@" left the quadratic mutant 1.4 s against a 1 s bound | mutant | `64d91aee3` |
| 4 | Pass 3's sentence test refused an attribution wrapped after "a.m." or "Jr.": main cut one ending the text, or held in four lines with a quote after it, and the branch didn't | run-it | `64d91aee3` |
| 4 | Six mutants survived: the sentence test and span-ender on untrimmed lines, no "<" before the address, only spaces before "wrote:", "Thank you" or "Kind regards" taken as phrases, "Sent from" case-sensitive | mutant | `64d91aee3` |
| 4 | The record counted eight prose forms where the row then had nine | cold-read | `64d91aee3` |

**Not taken.**

- **Other closing phrases** are not sign-offs: "Thank you", "Kind regards", "Warm regards" and "Many thanks", which the old rule never cut at, so taking them would cut emails it kept; and "Thanks for your help,", "Thanks again for your help,", "Thanks, Alice", "Thanks :D", "Thanks x", "Thanks <3" or "Thanks 1️⃣", which it did. A line like those is now kept with the lines after it, a signature block among them: "Can you send the Q3 numbers?", "Thanks for your help," and three signature lines ("Alice Example", "VP Engineering, Acme Corp", "+1 555 0100") were ingested with 10 words, and are now with 19.
- **A wrapped attribution with no address in angle brackets**, such as Thunderbird's "On 1/6/26 11:15 AM, Robert Example wrote:" wrapped, is not cut. Main cut one only when no quote followed it within four lines.
- **A line starting "On" that doesn't end a sentence, just above a line ending with an address and "wrote:"**, such as "On 12/6, Bob <bob@x.org> forwarded it and" over "<bob@example.org> wrote:", is cut with it, where main kept it when a quote followed. Its shape is a wrapped attribution's.
- **An attribution wrapped after a word of three letters or more and "."**, such as a sender "Acme Inc." with "<billing@acme.example> wrote:" below it, is taken for a sentence and not cut.
- **Attributions in other languages** ("Le mar. 6 janv. 2026 à 11:15, … a écrit :", "Am Di., … schrieb …:") are not cut, on main or here. The quote below them still is, at its ">".
