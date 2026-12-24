# 629. The Gmail recipes' signature cut keeps the email above a phone's footer — a short reply from a phone was skipped whole (SMD-4812)

**What changed.**

- **`stripSignature`** in `recipes/_shared/gmail.mjs` ends the text at a line that starts "Sent from my iPhone" or "Sent from my iPad", in any case. The line goes, and every line above it stays. It still looks only at the last seven lines, as before.
  - The footer test runs before the sign-off rule. That rule keeps a line starting "Sent from" and ends the text there, so without the order it would keep the footer.
  - The `--` delimiter and the sign-off rule are as they were. A "Sent from Outlook for iOS" line is still a kept sign-off.
  - **Two widenings, deliberate.** The old test matched the phrase anywhere in the last seven lines, so a mention mid-line ("P.S. sent from my iPad, sorry for typos", "I sent from my iPhone the photos") cut the email as a footer did; now only a line that starts with the footer cuts. And a footer that was exactly the seventh line from the end was kept, as a "Sent from" sign-off, since no earlier line had reached it; now it goes like any other.
- **The fixture's "sent from my iphone" message is re-recorded** for both recipes. Its body is now the email's one long line (24 words), where main skipped it as `empty_after_strip`. The fixture's `about` names the re-recording. The other 33 messages keep their recorded outputs.
- **`recipes/_shared/test-gmail.mjs`** gains cell 9, 8 rows: the ticket's probes, a footer with text after it on its line, a line that only mentions the phone, what follows a footer, a kept sign-off and the `--` delimiter. The suite has 62 rows.

**Why.** The old test asked whether any text from a line down held "sent from my iphone" or "sent from my ipad". So among the last seven lines, the first one with the footer anywhere below it was the cut. An email of seven lines or fewer that ended with the footer cleaned to nothing. gmail-smart-pull logged it `skipped_empty_after_strip`, and email-history-import skipped it silently. A longer email lost up to six lines above the footer. Short replies written on a phone are the commonest case, and among the likeliest to carry a decision. Both recipes' copies did this before SMD-4730 shared them, and that change kept the text byte-identical on purpose.

**What a user sees.** The two recipes differ on emails the old cut dropped:
- **email-history-import** records a message in its `sync-log.json` only once it is ingested. So a dropped email was never recorded, and a re-run imports it if its window and `--limit` reach the message. The list is cut to `--limit` before the sync log is checked, so already-imported messages count toward it; the default window is 24 hours.
- **gmail-smart-pull** records every fetched message in `fetched.jsonl` before cleaning it, and a later run skips those IDs. So a dropped email stays dropped. To recover it, remove its line from `fetched.jsonl` and run again. Its `extracted.jsonl` lists the candidates, as `skipped_empty_after_strip` or `skipped_too_short`.

**Held.**

- **The ticket's Verify.**
  - The short email ("Can we move the review to Thursday afternoon instead?", a blank line, the footer) cleans to its one line. With nine words it is then `too_short`, not `empty_after_strip`, and a ten-word one is kept.
  - Twelve lines, a blank line and the footer keep all twelve, for "Sent from my iPhone", "Sent from my iPad", the footer in capitals, one padded with spaces, and "Sent from my iPhone 15 Pro".
  - Every other fixture message keeps its recorded output in both recipes (cell 1). The ticket's "an email without the footer cleans exactly as before" holds except for the two widenings above: a reviewer's differential run of old against new over 200,000 random line mixes found every difference had the phrase in the last seven lines.
- **End to end.** Each recipe was run dry and live, before (main at `cbffc4281`) and after, under the stubbed Gmail.
  - With the iPhone message left out of the fixture, the two runs are byte-identical: stdout, stderr, the pack, the state and sync logs, and every request.
  - With it in, the one email now arrives. gmail-smart-pull's pack grows from 21 records to 22, and its `empty_after_strip` skips fall from 2 to 1. email-history-import posts 22 thoughts, not 21.
- **Mutants, each killed** (applied from a backup outside the tree, the file checked clean after):
  - the old "anywhere below" check put back, the ticket's mutant: 8 rows fail;
  - the footer test after the sign-off rule;
  - the footer test made case-sensitive;
  - the footer matched anywhere in a line, not at its start;
  - the footer line kept;
  - the footer required to be the whole line;
  - no footer test at all.
- **Other checks.** `bun scripts/check-consistency.ts` and `bun recipes/_shared/test-atomize-text.mjs` pass.

**Review passes.**

| Pass | Finding | Caught | Fix commit |
| -- | -- | -- | -- |
| 1 | Nothing held the "starts with" rule: a footer test anchored to the whole line passed every row, since no footer had text after it on its line | mutant | `d74e2ecdb` |

**Not taken.**

- **Other phones' footers** ("Sent from my Galaxy", "Sent from Yahoo Mail on Android") stay kept sign-off lines, as before. The ticket names the two Apple footers alone, and widening the cut changes more messages' text.
- **Re-fetching gmail-smart-pull's dropped messages** is left to the user, as above. Its `skipped_empty_after_strip` entries can't tell an email the old footer cut emptied from one a quoted-reply or `--` cut emptied, so a script would re-fetch both.
- **A longer email's lost lines** are not recovered. One the old cut left with ten words or more was ingested by email-history-import and fetched by gmail-smart-pull, so both skip it now; email-history-import would need its ID removed from `sync-log.json`, and a second thought would then sit beside the first. One the old cut left under ten words was never ingested by email-history-import, which picks it up as above.
