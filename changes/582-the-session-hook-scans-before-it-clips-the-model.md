# 582. The session hook scans before it clips: the model's input, and the runs the summary's clips cut (SMD-3656, SMD-4502)

**What changed** (`recipes/session-capture-hook/`, 1.11.4).
- **The model's input (SMD-3656).** `assistantExcerpt` joins the episode's assistant messages and scans whole each message the 12,000-character cut reaches, from the first one it reaches: joined, and each on its own. A hit withholds them: it returns `{ withheld }`, naming the rule and the offset, never the match. Otherwise it cuts the messages to their last 12,000 characters and returns `{ text }`.
  - `prepare` leaves a withheld excerpt off the payload and logs `model summary withheld for <chain>: …`. `modelSummary` then sends the derived summary, as for any payload without an excerpt.
  - Main's rule is kept, that a hit keeps the messages from the model. Main read it on the cut excerpt; this reads it on the whole messages that excerpt is cut from. `modelSummary`'s own scan stays as the net under this one, and its comment says so.
- **A run a clip cuts (SMD-4502).** `clipCuts` finds, in a rendered summary, the run that the title's 120-character clip and each listed prompt's 200-character clip cut, only where the clip falls between two of its characters. The rendered text's redaction (`redactEpisode`'s second pass) and the gate's scan (`scanSummary`) leave those runs to the whole prompt's verdict. `scanForSecrets` and `redactSecrets` take a `skip` of `[at, end)` spans: a hit wholly inside one is passed over, and the rule's next match outside it is still found. The rest of each line is read as before.
- **1.11.4**, in `lib/hook.mjs` and `metadata.json`. The README's model section, its redaction paragraph and its Testing list say so.

**Why.**
- **SMD-3656:** SMD-3602's review pass 4 (its secrets adversary) cut a work-claim token at `w|c_` and at `wc|_`. The `wc_` rule needs `wc`, the 64-hex rule refuses a run after `_` or `-`, and the entropy rule skips hex. So the cut excerpt scanned clean, and its POST to the model carried the token's body. Any prefixed key cut the same way went alike. SMD-2127's third review pass had fixed this straddle for the summary's own clips. The excerpt never got it.
- **SMD-4502:** SMD-4292's review pass 2 (secrets adversary) gave a key-like run with a long lowercase tail. The whole prompt's scan cleared it. Cut at 200, the entropy rule blanked it in the line, while the header, read from the whole prompt since 1.10.2, named its ticket-shaped part. The Google key's trailing `\b` matches at a clip's `…` the same way.

**Held.**
- **The suite** passes under Bun: 1,088 assertions, seven new ones among them.
  - **The excerpt cut at `w|c_`, at `wc|_` and inside `sk-ant-`:** each is withheld, the secret found in its whole message.
  - **Which messages are read:** a digest quoted in an early message the cut leaves out withholds nothing, and the excerpt is sent, as it is when the cut falls exactly on the separator after it. A password before the cut, in a message the cut reaches, withholds the excerpt. So does a key ending a message, which the joiner's blank line had hidden from the 64-hex rule.
  - **Withholding:** each of these withholds the excerpt, while clean messages are sent as they are:
    - a key block, and a one-line secret;
    - each of pass 1's blanking residues, found by the scan whole.

    `prepare` writes a payload without the excerpt for a key block, and for a token the cut would have cut at `wc|_`, and logs why.
  - **The adversary's entropy run cut at 200, and the Google key cut at 39 by the prompt's clip and by the title's:** the header names the ticket, the line and the title show it unblanked, and the gate refuses nothing under redact or refuse.
  - **SMD-2127's rule still holds:** a key the clip cuts is blanked whole in the line by the whole prompt's scan.
- **The backstop's cases pass unchanged.** A URL's blanked password exposes a digest, which the rendered text's pass blanks and the gate refuses. They first failed under a broader rule, which treated the last run before any `…` as cut. That is why a run counts as cut only where the clip falls inside it.
- **Ten mutants each fail the suite:**
  - `clipCuts` finding nothing; the redaction skipping nothing; the gate skipping nothing;
  - every last run counted as cut, which fails the three backstop assertions;
  - only the cut excerpt scanned; every message scanned, the ones the cut leaves out too;
  - the message ending at the cut counted as reached; no per-message scan;
  - a hit withholding nothing; `prepare` attaching a withheld excerpt.
- `tsc --checkJs --noUnusedLocals` over the hook's files finds no unknown name or unused import. `scripts/check-consistency.ts` passes.

**Review passes.**

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 1 | The first cut blanked the assistant messages and sent the rest; main withheld them on any hit. The redaction's residues reached the model where nothing had: a quoted passphrase's second line, a password after a second keyword or inside `os.environ.get(…, "…")`, a `> `-quoted key block's short lines | run-it | 292b9a6b |
| 2 | Pass 1's rule read every kept message, so a secret in one the cut leaves out withheld the excerpt where main sent it; the changelog called that "as before" | run-it | 1683610f |
| 2 | `lib/model.mjs`'s comment still called its scan the only gate before the model | cold read | 1683610f |
| 2 | The README's Testing list claimed nothing reached the fake model, which no case asserts; a clause of its redaction paragraph sat after the new sentence | cold read | 1683610f |
| 2 | `clipCuts`' comment said an exposed digest is still blanked; where the clip cut the run it sits in, the gate refuses it instead, so `--dry-run` shows it before its refusal line | run-it | 1683610f |
| 3 | The scan read the reached messages joined, though the docs said each is read whole: the joiner's blank line after a key ending a message read as sha256sum's gap to the 64-hex rule, and the key went out whole, as on main | run-it | 0e27158d |
| 3 | A mutant counting the message that ends at the cut as reached survived the suite | mutant | 0e27158d |
| 3 | The changelog and README said the log names a withheld hit at the hook's run; one only the cut excerpt shows is logged when the payload is sent | cold read | 0e27158d |

**Not taken.**
- **The outcome's 1,500-character clip** is still re-judged by the rendered text's scan, as SMD-4502's second Work item says. No ticket is read from the outcome.
- **What pass 1 found reaching the brain on main,** older than this change and filed:
  - **SMD-4542:** the password rule's three shapes: a second keyword taken as the value, `os.environ.get(…, "<password>")`, and a quoted value whose first word is short.
  - **SMD-4543:** the outcome blanked as written, so a quoted password's second line goes out.
  - **SMD-4544:** a work-claim token glued to a letter or digit before it.
  - **SMD-4546, found by pass 3:** the 64-hex rule's sha256sum exemption reads a blank line as its two-space gap, so a key on its own line before a blank line is never found. This PR closes the case only where the joiner's blank line supplied it.
- **A secret split across two messages,** one half in a message the cut leaves out, sends its other half, as on main. The halves are two messages' text, and the joined scan reads them only where the cut reaches both.
- **A payload queued by 1.11.3 or earlier** still carries its cut excerpt; `modelSummary`'s scan of it is main's.
- **Commit 09635784's message** describes the first cut, blank-and-send, as it was. 292b9a6b replaced that rule, and its message and this record say so; the history is left as it happened.
- **An exposed digest in a run the clip cut** is refused, not blanked, so `--dry-run` shows it above its `would REFUSE` line, where main showed it blanked. Nothing is sent either way.
