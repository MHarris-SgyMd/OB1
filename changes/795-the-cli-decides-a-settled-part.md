# 795. The CLI decides a settled part — `--accept-part` and `--reject-part`, on the read the reviewer made, through the one decision the REST core makes (SMD-4446)

PR 3b-3 of SMD-4446, on 3b-2. It ends PR 3b; the GUI's controls are 3d-2. PR 3b does not merge before SMD-4529 has landed.

**What changed.** `db/consolidate.ts`, which holds the flags and their rules, and `db/consolidate-review.ts`, which holds the decision and the page's line since SMD-4313 moved the review there. No migration, no route.

- **`--accept-part <part id>` and `--reject-part <part id>`,** through `server-portable/part-review.ts`, which PR 3b-2's `review_settled_part` calls too. One decision a run, a proposal's or a part's.
- **`--was <status>` is required,** and with `accepted` or `rejected` so is `--was-at <time>`: the read the surface asks of every caller. A part decided since is refused, exit 1, with its status now and the listing that shows who decided it. The line gives no time to pass, so the next decision is made on a read (review pass 1).
- **`--force`** goes with `--accept-part`, for a thought edited since the part was judged. `--note` is recorded with either. The pass's marker (067) is refused in a proposal's note and taken in a part's, where nothing reads it.
- **A decision's lines:** what it left and replaced, who the row records as deciding it, and the flags a later decision takes (`--was`, `--was-at`).
- **A `--parts` page** ends with a line that names the flags, as `--list`'s rows name `--accept` and `--reject`.
- **A part's decision takes the pass's place** and writes: the key resolves, an aborted signal stops it before the write, and `--dry-run` and `--status` are refused beside it, as are the pass's own `--limit`, `--follow`, `--retry-failed` and `--dump`. `--parts` or `--list` beside it reads after it is written.
- **A brain short of migration 171** is told so, with the file's name.

**Why.** PR 3b-2 gave the decision to REST and MCP. An operator at a terminal lists the parts with `--parts`, and had to leave it for a client to decide one.

**Held.**

- **test-engines,** 3 rows, offline: what the rules admit; 26 refusals, each in its own words; a part's decision takes the pass's place.
- **test-live [16d],** 3 rows, on PostgreSQL 16, the CLI run as a process: an accept on a pending read, the time `--parts` then prints, a reject on a read of another time refused and on the listing's made; no read and a decided read with no time (exit 2), no such part and a repeat (exit 1); a moved text refused, forced and recorded so, force on a reject, and a decision beside `--parts` written before the page is listed. Since review pass 1: the three stale reads, each in its own line and none with a time; the moved-text line for a pending and for a rejected part; the keyless run's cause.
- **test-cli,** 3 rows and one updated: the read alone and a part's decision without it are refused before connecting; so is each of the pass's four flags beside a part's decision; and a command with two problems is given the refusal the rules name whole.

**Mutants.** 26 of the cut's own code, and each fails a row. 18 of the rules and of the pass's place, asked of test-engines. 8 of the decision's block and of the page's line (the read, the force and the note not passed, a refusal that exits 0, each line a decision prints), asked of test-live [16] cut out alone on Postgres. Review pass 1's fixes: 17 more, 17 failing a row (8 of the rules on test-engines, 9 of the decision's lines on the cut).

**Review passes.**

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 1 | The stale read's line gave the part's status and its decision's time as flags to pass, so the refusal was the read, and a decision could be overridden unseen | walkthrough | The line gives the status and names the listing that shows who decided; no time |
| 1 | That advice was refused as a repeat where the part already was what the decision would make it, and said `--was` was wrong where only `--was-at` differed | walkthrough | A line for each: nothing to do; the time differs |
| 1 | The moved-text line said "read both with `--parts`", which lists the pending, offered a reject of a rejected part, and said the quotes are of a text that is gone | walkthrough | `--parts <was>`; no reject there; the pass named for a waiting part; what is known said |
| 1 | `--limit`, `--follow`, `--retry-failed` and `--dump` beside a part's decision were dropped without a word | walkthrough | Refused, each by name (a proposal's decision still drops them: SMD-5308) |
| 1 | No such part gave two causes that hold only for a part's id, when the id given was a proposal's or a thought's | walkthrough | It says first where a part's id is |
| 1 | `--force` beside `--reject-part` read four of a proposal's cases first; the usage put `--force` on the reject's line | walkthrough, cold-read | The part's sentence; the usage's line moved |
| 1 | The README's bullet stood between the `--parts` bullet and that bullet's own three, and said the run's name is recorded where a key's is | cold-read | Moved below them; says both |
| 1 | Three comments in `render.ts` said no CLI decides a part, and the CLI's decided-by line gave a keyless run no cause | cold-read | Corrected; the line says the cause, as a proposal's does here |
| 2 | A line sent its reader to `--parts <status>`, whose first page is the 50 oldest judged: with 56 rejected parts the part named was on the second page, and no flag reads a part by id | walkthrough | Each such line says the listing is paged; the read is SMD-5317 |
| 2 | An accept of an accepted part with a wrong `--was-at` was told "a reviewer made that decision since `--parts` showed it" | walkthrough | It is the plain repeat's line, whatever time it gives |
| 2 | The README's bullet, moved in pass 1, had landed under migration 164's heading | cold-read | It follows the `--parts` bullet's own |
| 2 | With two problems in one command the script named another refusal than the run: its early call of the rules lacked `--follow`, `--retry-failed` and `--dump`. Pass 1 took that hand-over out as changing nothing, which holds only for one problem | cold-read, run-it | Handed over; a row with two problems for each flag |
| 2 | A decision time written by hand as `infinity` is a dead end at the terminal | walkthrough | Said in the README: decided in SQL |
| 3 | This record counted two test-cli rows where pass 2 made a third; the README said the refusal's line says no flag reads a part by id, where it says the listing is paged; and after the moved bullet "It is SECURITY INVOKER" read as said of the command | cold-read | The count, the sentence and the subject are corrected |

**Not taken.**

- **The listing's decided-by line still gives a part's keyless decision no cause.** It says what the row holds, and the row does not say which door wrote it; the CLI says the cause on its own lines.
- **A capture-scope worker key decides a part at the CLI,** as it decides a proposal with `--accept`: the CLI's door is the database's, not the surface's write scope. Named for the maintainer, not changed.

- **The CLI does not read the part itself to fill in `--was`.** That would prove what the CLI read a moment before, not what the reviewer read.
- **No per-part decision line under each block,** as `--list` prints under a proposal: one line under the page names the flags, and each decided part's block gives its time.

**Follow-ups.** SMD-5317, filed in review pass 2: no read takes a part's id. SMD-5308, filed in review pass 1 (the pass's numeric flags, `--k` and its like, are dropped beside a part's decision too, and noted there): `--accept` and `--reject` drop the pass's flags without a word. SMD-5254, filed with 3b-2: no read shows what an accept recorded.
