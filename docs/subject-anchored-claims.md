# Subject-anchored claims: a claim is read against its subject's own timeline (SMD-3203), and the pass records the settled part (SMD-3340)

An architecture decision record. **Decided 2026-10-22 by the maintainer**: two thoughts linked only by a subject that neither is about are distinct, and that subject's staleness is shown when either thought is read, from the subject's own timeline, as SMD-2540 does for the tickets a thought names. A pair in which one thought names the other's subject only in passing is related at most. Code artifacts are the next subject to get a timeline, a spike first (SMD-3207). The pass change SMD-3203 proposed, its item 3, waited until this record said what consolidation writes for a mediated pair, and this record now says it. By the rule fixed before a second blind rater ran (10% or more: item 3 is built next), its count, 53 of the 80 evolves and related relations sampled, puts item 3 next. The two raters agreed on which pairs are mediated little better than chance, so this record proposes that item 3 begin by fixing a test of what makes a pair mediated. Amended 2026-10-22 (SMD-3203 item 3, step 1): that test is fixed, and two fresh raters applied it to a new sample with κ 0.97. On it, the maintainer mapped rows 2 and 3:
- the distinct rule above now holds only where both thoughts give the same third subject's state (F-state, pair 16's shape);
- a pair that only shares a third subject's name, or a half pair, is related at most;
- no mediated pair gets a supersession proposal.

Amended 2026-10-22 (SMD-3203 item 3 PR 2a): the test is now version 2, with five rules for the points its raters flagged, and the way the pass could ask it is measured.
- **The writer's link step finds mediated pairs** (κ 0.64 with the raters).
- **No state step meets the bars for F-state.** The best, the tier asked about the subject the writer named, got 4 of its 10 F-state calls right.

So the maintainer chose to build the cap. Decide version 4 will ask the writer's link step of a pair it would store as evolves or propose as outdates. An H or F link is then related at most and gets no supersession, an F-state pair included. Row 2's distinct waits for a state step that meets its bar.

Amended 2026-10-22 (SMD-3203 item 3 PR 2b): decide version 4 is built (pass key `@p4d4`), its link step the one measured, with the test's text embedded in the pass and held equal to this record's.
- **A capped pair's evolves or duplicate** becomes related at H2O's P(related): H2O's own verdict, or the best a capped outdates takes. It is floored on the relation words' mass, as any relation is. A related or unrelated verdict stands, and a capped outdates is written no proposal.
- **Nothing else of H2O's distribution moves onto related.** On a mediated pair, much of it is about the subject that mediates the pair, such as a third subject's later status read as outdates.

Amended 2026-11-19 (SMD-3340): the maintainer decided what the pass records for a settling pair, confirming the ticket's proposal as written (row 8), on a review of every proposal decide version 5 had made on the canary by 2026-11-18. Of those 41, the maintainer marked 2 right as a whole, 32 right about a part (a statement of the thought proposed to fall is outdated, and the thought still stands) and 7 neither. So:
- **the pass records the settled part,** not a typed whole-thought supersession (row 8);
- **the word is kept as data and read by its group** (row 9);
- **a part the writer names is a proposal for review,** until a local check is measured, and a whole-thought supersession stays as the reviewed exception (row 10);
- **the tier's verdict is the screen,** and no tier question is asked per label (row 11);
- **an open item's proposed close reads a part whose group is done-or-settled** (row 12);
- **of the 41, the two wholes were accepted and the seven marked neither rejected, and the 32 marked part stay pending:** a reviewer's reject keeps its pair from being judged again, for good.

SMD-4446 builds rows 8 to 11. Row 12's producer is SMD-3665's PR 4.

The decision table marks which rows the maintainer decided, which follow from them, which this record proposes, and which are built.

## Terms

- **The bars** are the method and decision rule fixed on SMD-3203 (comment 9f10f975) before the blind sample was drawn.
- **A thought's own subject** is its main topic. The bars listed a ticket, a pull request, a release, a deployed brain, a metric, a document or a piece of work; the first rater's labels also found a table, a function and a technique.
- **A third subject** of a pair is a subject that is neither thought's own.
- **The four paths,** as the bars define them:
  - **direct:** the pair shares its own subject, or one thought is about the other's subject;
  - **half:** what relates them is one thought's own subject, and the other only relays it in passing;
  - **full:** what relates them is peripheral to both, and each relays or mentions the same third subject;
  - **none:** they share no specific subject, only words or an area.
- **Mediated** means half or full; under the mediated-pair test, H-state, H-name, F-state or F-name. Only a full pair runs through a third subject.
- **Settling:** a pair whose primary typed label (SMD-3116) is corrects, reverses, revises, withdraws, resolves, implements, updates or prioritizes, so that the later thought outdates part of the earlier.
- **A settled part** (SMD-3340, 2026-11-19) is one statement of a thought that another thought shows is no longer true or no longer open. Row 8 says what is recorded of it.
  - **The word** is one of the eight settling labels.
  - **Its group** is one of two: no longer holds (corrects, reverses, revises, withdraws), or done-or-settled (implements, resolves, updates, prioritizes).
  - **The thought that holds the statement** is usually the earlier capture, and not always: a ticket row keeps its first capture date and may hold later text. So for a part, later and earlier are read from the texts, not from the capture dates.
  - **Whole or part** was drawn by the review's sheet (Measured, below). A thought falls whole when a reader with the other should pass over it, as with a later summary of the same session that leaves nothing in the earlier a reader still needs. A record of past work is not outdated by the work going on.
  - **A ticket row that already shows its work closed is read like any other record.** A statement in its body that the other thought shows settled is a part, whatever the row's own status line says (a rule added after the review: Measured, below).
  - **The maintainer's own two rules,** written while marking: "Compare counts only when they cover the same population." and "A local deletion settles the design choice. Closing work that depends on removal from the shared branch requires evidence that the deletion landed there."
  - **It is not the writer's part rule** (`PART_RULE`), which is about a whole thought: a part of a larger piece of work finishing does not outdate the whole.
- **The falling thought** of a proposal is the one it says is no longer current, and the standing thought is the other. The falling thought is the later capture in 6 of version 5's 41 proposals: in each, the standing thought is a ticket row whose text moved after the other was captured.
- **SMD-3116's via slot** is part of a pair's label: the third subject the pair relates through, as in `resolves, via SMD-2310's blockers`.
- **The pass:**
  - The consolidation pass judges candidate pairs of near neighbours, and keeps a floor: its minimum confidence. Its candidate rule (`consolidation_candidates`) offers no pair that holds a proposal, unless the proposal is stale, as when a side's text has moved since it was judged.
  - In decide mode (SMD-3115), H2O-Lightning-4B, the tier, gives each verdict. For a pair it calls outdates, a writer drafts a supersession proposal; under version 3, only when P(outdates) clears the floor.
  - A pair it does not propose may get a standing relation facet: related, evolves or duplicate (migration 084), or distinct (migration 102, SMD-3117). A relation is stored only when the verdict clears the floor: for related, evolves or duplicate, the three words' combined probability; for distinct, its own. Below it, the pair's edge closes.
  - The canary ran decide version 1 (pass keys ending `@p4d1`) until 2026-10-21, version 3 (`@p4d3`, SMD-3151) until 2026-10-23, version 4 (`@p4d4`) until 2026-11-15, and version 5 (`@p4d5`, SMD-3306) since. Version 2 was measured and shelved. This version 5 is not the one the link-step rounds below weighed and did not build.
  - Version 6 (`@p4d6`, SMD-4446) builds rows 8 to 11: on the tier's outdates at the floor, after the link step, the writer names the settled parts under the rules SMD-3340 froze, and each part whose two quotes pass, and are read back in their thoughts' own characters, is recorded as a proposal for review. A whole-thought proposal is written only when the writer says a thought falls whole, such a part is in it, and no such part of the other thought stands against it (the maintainer's decision of 2026-11-22, on what review pass 4 of the build found). The question holds no rule about who wrote a thought, as version 5's did (SMD-1726), while the pair's headers say who wrote each side. A sentence saying it stood before the pair from 2026-11-22. Measured on version 5's 41 pairs, none with an operator's side, it cost five of the 24 parts the maintainer had kept, and the maintainer took it out on 2026-11-23. It runs on a brain from the upgrade that carries it.
- **SMD-3203's item 3** is the pass change the ticket proposed: decide mode treating a mediated pair explicitly, which needs a new decide version and a re-judge.
- **The mediated-pair test** labels a pair D, H-state, H-name, F-state, F-name or N, refining the four paths with rules for the cases the first two raters split on. Its text is the section of that name below.

## Why

SMD-3116's 27-pair check (2026-10-21, its pair 16) found two thoughts that relate only through a third subject:
- the earlier one, a session about SMD-2101, says SMD-2101 is blocked by SMD-2310, and that SMD-2310 waits on SMD-2283 and SMD-2284;
- the later one, a session on SMD-1931, ends by reporting that SMD-2310's two blockers are Done.

SMD-2310 and its blockers are neither thought's own subject. For the first thought they are a dependency of its ticket. For the second they are what its last question asked about. Labelled pairwise, as "the later one resolves the earlier", the relation has three faults:
- **It misleads.** It reads as the later thought settling the earlier one's subject, and it doesn't: SMD-2310 stayed open until 2026-10-09, so when the later session ended, on 2026-10-08, SMD-2101 was still blocked by it.
- **It grows as pairs.** Every two thoughts that report one subject's state at different times become a relation: up to N(N−1)/2 for N mentions, where the truth is one timeline.
- **It repeats what the brain holds.** Board-sync's ticket heads have both blockers' statuses.

For tickets the brain already reads it the other way, when a thought is read:
- **SMD-2540's label** (`server-portable/stated-status.ts`, migrations 095 and 098) takes the ticket keys a thought names and the time it was written.
  - It sets each ticket's status type at that time, from the audit history of the rows carrying its key, beside its head now (migration 068).
  - When the type has moved, and the ticket did not already hold its current type an hour after the note, the hit is labelled: `⚠ Moved since written: SMD-2306 In Progress → Done`. The hit's rank is unchanged.
  - A ticket row, a note filed under a ticket and a superseded thought are not checked, nor are keys past the first 50.
- **Migration 077** (SMD-2271) ranks a thought about finished work lower under `prefer_current`, from its tickets' status now, with the reason shown. Nothing is written to the thought: when a ticket completes, the next search reads it.
- **Neither reads the status a thought states.** From the text, each takes only the ticket keys it names, and SMD-2540 the session's end time. SMD-2540's eval measured readings of the stated status, at pooled precision 0.567 and 0.500 (and 0.750 where it only filtered the moved reading), and shipped none: "The text pattern is dead: it reads reported speech" (`evals/README.md`).

The question was how far that shape goes beyond tickets, and what consolidation records meanwhile.

## The decision

| # | Decided | Status | Chosen over |
|---|---|---|---|
| 1 | **A thought's claim about a subject is read against the subject's own timeline, when the thought is read.** The subject's state when the thought was written is set beside its state now, and the hit is labelled. Reading the timeline writes nothing. | proposed here; decided by the maintainer (2026-10-22) for a third subject a pair shares, beside row 2's rule for the pair; for code artifacts, a spike first (row 6); built for tickets (SMD-2540) | relating two thoughts pairwise because each reports the same third subject, as pair 16 was labelled; reading the state a thought states (SMD-2540's eval) |
| 2 | **A pair whose thoughts are about different subjects and both give the same third subject's state (F-state) is distinct; a pair that only shares a third subject's name (F-name), or a half pair (H-state or H-name), is related at most.** The pass's verdict concerns the pair's own subjects. Two thoughts about different tickets that each report a third ticket's state, or its blockers' as in pair 16, are not joined through it. A shared name, or one thought's subject named in passing by the other, is a real link but not a continuation: evolves and the settling labels overstate it, and related or distinct is right. Like any relation, it is stored only when the verdict clears the pass's floor. | decided by the maintainer (2026-10-22), mapped onto the mediated-pair test the same day. The cap is built in decide version 4 (`@p4d4`): related at most, for every H or F link the writer's link step finds. The distinct for F-state waits for a state step that meets its bar, so an F-state pair is capped too. Since decide version 5 (SMD-3306) no evolves is judged, so the cap applies to outdates alone | for a full pair, a relation naming the third subject in a new payload key (a writer change, a new decide version and a re-judge), or recording nothing, not even distinct; for a half pair, always distinct, or leaving it open; for the mapping, every full pair distinct, F-name included, or F-name left to the pass's verdict |
| 3 | **Decide mode proposes no supersession for a mediated pair** (F-state, F-name, H-state or H-name). | decided by the maintainer (2026-10-22), widened from a third subject to every mediated pair; built in decide version 4 (`@p4d4`), on the writer's link step | a proposal whose only evidence is a third subject's state or a passing mention |
| 4 | **SMD-3116's via slot is a labelling device** for review and measurement. No relation stores a third subject. | follows from 2 | a `via` key in the relation payload |
| 5 | **A subject has a timeline when its state at a past time can be read from a record of the subject itself,** not from the thoughts that mention it. For a ticket, that record is its board-sync rows: 068's head, and the audit history of the rows carrying its key (095). | proposed here; built for tickets (068, 095, 098) | a subject's state taken from the thoughts that mention it |
| 6 | **Code artifacts are the next subject to get a timeline**, a spike first. A note that names a code artifact would be read against when the artifact changed; the spike measures that first. Whether that is a file, a function or both, and how one is found in a note, is for the spike to decide. | decided by the maintainer (2026-10-22); the spike is SMD-3207, its bar to be fixed before the run | deployed brains; pull requests through a GitHub sync; tickets alone until SMD-1729's claim log |
| 7 | **Deployed brains, pull requests and other entities wait.** | follows from 6 | building a timeline for each now |
| 8 | **The pass records the settled part, not a typed whole-thought supersession.** A part is the statement quoted from one thought, the words quoted from the other that show it, a reason and the word. A pair may hold several. A part never sets `supersedes` and never demotes a thought. | decided by the maintainer (2026-11-19), on the review of version 5's 41 proposals: the items rows 8 to 12 record were proposed on SMD-3340 and confirmed as written (comments ce7d6774 and 466d17ec); the build is SMD-4446 | a supersession that keeps its label set, or one standing relation per label: the two shapes SMD-3116's item 4 listed |
| 9 | **The word is kept as data and read by its group.** Anything that acts on a part reads only which of the two groups its word is in: no longer holds, or done-or-settled. | decided by the maintainer (2026-11-19): the writer's word was right by group on all 29 parts the maintainer kept, and as given on 24 (Measured, below) | acting on each of the eight words |
| 10 | **A part the writer names is a proposal for review, until a local check for parts is measured (SMD-4441). A whole-thought supersession stays, as the reviewed exception.** | decided by the maintainer (2026-11-19): the maintainer kept 29 of the 49 parts the writer named, and marked 2 of the 41 proposals right as a whole. How the pass comes to propose a whole is the build's to measure | recording the writer's parts unreviewed; dropping the whole-thought supersession |
| 11 | **The tier's verdict is the screen.** P(outdates) at the floor means something in one thought is settled by the other, and sends the pair to the writer. No tier question is asked per label. | decided by the maintainer (2026-11-19). The four per-label tier questions that could be judged missed their bars, against the first labels. The screen is measured only where version 5's writer also proposed: something was settled in 34 of those 41 pairs. What it leaves out is not measured (SMD-4417). The link step still comes before the writer and caps a mediated pair (row 3; Not decided here) | a tier question per settling label |
| 12 | **An open item's proposed close reads a part whose group is done-or-settled, matched to its item by a question of its own.** | decided by the maintainer (2026-11-19). The producer is SMD-3665's PR 4, after SMD-4446. A close counts only when the part's own showing words show the to-do done (the maintainer, 2026-12-20); the looser reading, anything in the later thought, is marked beside it to count what that costs. The matching question is being measured (Measured, the close's matching question); how a close names its part is not designed. A close proposal (migration 117) holds an evidence thought, a label and a reason | a pair's label naming the item (Measured, below) |

Code artifacts are entities by the maintainer's decision of 2026-09-24 (`evals/README.md`, where rubric v2 counts them). Files, scripts, tables, functions, environment variables, branches and CI jobs belong in the brain's graph as tools (or as projects, for a directory of work).

## The mediated-pair test (version 2)

Version 1 was fixed on SMD-3203 before its raters labelled (comment 833bdc3e), and given to them as a file. Below is that file's text, word for word, less its output format. After it come version 2's five rules (comment 77ad01df), one for each point version 1's raters flagged. Rows 2 and 3 act on its labels, and version 1's raters met their bars (Measured).

Each item is a pair of stored thoughts: an earlier thought A and a later thought B. Decide what links them, by the steps below, as written. Nothing else applies: no other rule, convention or example.

### Step 1: each thought's own subject

A thought's own subject is the specific thing it is about:
- **a ticket row:** the ticket it is;
- **a session summary:** the work the session did. That is usually the ticket its header names. If the header names several, take the one or ones its outcome is about;
- **a change record:** the ticket it records;
- **any other note:** its main topic, such as a ticket, a PR, a release, a deployed brain, a metric, a document or a piece of work.

A component, file, function, table, corpus, test suite, check or setting is not a thought's own subject, unless the thought is mainly about that thing. This holds even when the thought's work changes, uses or measures it. Such a thing counts as a third subject under step 2 when both thoughts name it.

### Step 2: the link

Take the first of these that fits.

1. **D, direct.** The two thoughts share their own subject, or one thought is about the other's. That covers continuing, building on, extending, fixing, testing, hardening, measuring, deciding, reviewing, reverting or recording the other's work. Examples:
   - two ids for one defect;
   - a ticket and its build or its record;
   - a session and the ticket it worked;
   - a decision and its application;
   - two sessions of the same work.
2. **H, half.** The own subjects differ. One thought's own subject appears in the other only in passing: as a list entry, a parent or context reference, an aside, a follow-up named but not worked, or a relayed status.
   - **H-state:** the passing mention gives that subject's state, such as a status, done, blocked, merged, or a value.
   - **H-name:** it names the subject without giving its state.
3. **F, full.** The own subjects differ, neither thought is about the other's, and both mention the same third subject. A third subject is a specific ticket, PR, release, deployed brain, metric, document, component, file, function, table, corpus, suite or check that is neither thought's own.
   - **F-state:** both give that third subject's state, such as a status, done, blocked, or a value. Example: two sessions about different tickets that each report a third ticket's blockers as open, then as done.
   - **F-name:** both name it, but not both give its state. Examples: a shared citation, a common parent epic, or a component or file that both thoughts' work touches.
4. **N, none.** No specific shared subject: only an area, a theme or common words.

### The cases that need a rule

| Case | Label |
|---|---|
| Sibling tickets under one epic or one component | F-name if both name the epic or component; N if they share only the area |
| Both cite the same ticket, benchmark, document or corpus | F-name, or F-state if both give its state |
| One builds on, tests, hardens, changes or extends the other's deliverable | D |
| One cites the other's mechanism as the precedent it extends | D |
| One only cites the other's mechanism, without extending it | H-name |
| One names the other's subject once: in a list, as a follow-up, as a parent or as context, without working on it | H-name, or H-state if it gives that subject's state |
| A session whose header names another ticket but whose work is on this one | D |
| A link through the other's own subject, and also a shared third subject | the closer one: H over F |

### Version 2's rules

1. **A state** is either of these:
   - an explicit status of the subject, such as open, in progress, done, closed, merged, shipped, reverted, blocked, waiting on something, failing or passing;
   - a current or measured value of it, such as a count, a score, a latency or the version in use.

   These are names, not states: a fixed specification, a description of what the subject does or how it works, a size that identifies it, and a past-tense mention with no status.
2. **Two sessions of the same work** include two runs of one recurring task, check or question, when each session is about that task: D.
3. **A session header's ticket can be wrong for the session.** When the one ticket it names comes from the branch name, and the session's outcome is about other work, the work is the session's own subject.
4. **A thought is mainly about a component** when its title or opening names the component as its topic, or most of it describes the component. Otherwise the component is something its work touches.
5. **A follow-up that extends, changes or tests the other's deliverable** is D. The half row's "follow-up named but not worked" is a follow-up the thought only names.

## Measured

### Labelled proposals, read again (2026-10-22)

The 156 pairs are SMD-3116's 95 relabelled decide-version-1 proposals and SMD-3151's 61 blind-labelled canary proposals. 138 of them are settling.
- **Reading the headers.** Each thought's own subject was read from its header: a ticket row's key, a session summary's tickets, the ticket a change record cites, or the first ticket key in a note's first 160 characters.
- **Same header.** The 110 settling pairs that share a header ticket count as direct, unread.
- **The other 28 were read by hand.** In 18 of them the headers name different tickets; in 10, a header names none:
  - full: 1 (pair 16);
  - half: 1;
  - direct: 26. By the first rater's reading, not recorded pair by pair, they are of four kinds: a session whose header names another ticket but which worked this one; a different ticket's change fixing this one's problem; an ADR changing a design it names; or a session's own open item resolved later.

So, by the first rater's reading, which the second did not repeat, 2 of the 138 settling pairs (1.4%) are mediated, and 1 (0.7%) runs through a third subject. Both are floors, since the 110 same-header pairs were not read: a header naming several tickets could hide a third subject both share. The 18 non-settling pairs were not classified.

### A new blind sample of standing relations (2026-10-22)

The method and bars were fixed on SMD-3203 before the draw.
- **The draw:** 40 evolves, 40 related and 20 distinct, from the canary's 4,356 standing `@p4d3` facets with those words (1,050 evolves, 923 related, 2,383 distinct). Each set was taken in `md5('smd3203-mediated-2026-10-22:' || facet id)` order, lowest first, skipping pairs read in earlier samples: 6 were skipped, all from SMD-3116's.
- **The blinding:** each rater's scoring script was fixed before that rater's first label, and every pair was labelled before the file holding its stored word was opened.
- **The record:** the texts and labels stay local, as brain text.

#### The first rater

| Stored word | direct | half | full | none |
|---|---|---|---|---|
| evolves (40) | 29 | 2 | 0 | 9 |
| related (40) | 33 | 3 | 0 | 4 |
| distinct (20) | 4 | 1 | 1 | 14 |

- **5 of the 80 evolves and related pairs are mediated:** 6.25%, with a Wilson 95% interval of 2.7–13.8%. All five are half, so none runs through a third subject, under the conventions below.
- **Six pairs turned on conventions set while labelling, not with the bars.**
  - Counted as direct: two pairs of tickets on one component, and two pairs where one thought extends the other's mechanism and cites it as its basis.
  - Counted as none: two pairs that share only a citation of the same ticket.
  - In four of the six, each thought mentions the same third ticket, which the bars' full covers: both component pairs, one of which also relays that ticket's state, and both citation pairs. All four are stored as evolves. Read that way, the share is 9 of 80 (11.25%, interval 6.0–20.0%), over the 10% line.
  - Read as mediated, all six would make it 11 of 80 (13.75%, interval 7.9–23.0%).
  - The labels record no convention field, so other calls may rest on similar readings.
- **The decision rule** fixed with the bars: at 10% or more, item 3 would be built next, beside this record; under 5%, item 3 would wait and this record come first; between, the maintainer decides. The 6.25% fell between, and the interval spans all three bands. The maintainer chose this record first, with item 3 waiting, and kept that choice when four of the six pairs were disclosed.
- **The one pair labelled full** has pair 16's shape: two thoughts about different subjects each relay a third ticket's state at a different time. It is stored as distinct, as row 2 makes the rule.
- **What the 7 mediated pairs relate through** (6 half, 1 full; for a half pair, one thought's own subject): tickets 3, a deployed brain 1, code artifacts 2 (a table and a function) and a technique 1. No pull request, release or metric appears.
- **The 6 half pairs are stored as related (3), evolves (2) and distinct (1).** Under row 2, the two stored as evolves overstate their pairs.

#### The second rater

The maintainer chose a second blind rater on all 80 evolves and related pairs once all six were disclosed. Its method, fixed on SMD-3203 before its first label (comment d6a37789), gave a fresh model instance the bars' wording alone and the same 100 pairs, the 20 distinct mixed in to keep the stored word hidden. The rule applied to its count of the 80: 10% or more, item 3 is built next; under 10%, it stays the maintainer's call. Both raters are model instances.

| Stored word | direct | half | full | none |
|---|---|---|---|---|
| evolves (40) | 8 | 15 | 13 | 4 |
| related (40) | 13 | 15 | 10 | 2 |
| distinct (20) | 0 | 0 | 7 | 13 |

- **53 of the 80 evolves and related pairs are mediated:** 66.25%, with a Wilson 95% interval of 55.4–75.7%; 23 full and 30 half. By the rule, item 3 is built next.
- **The two raters agree little better than chance on which pairs are mediated:** on 32 of the 80 (κ 0.07). On the four paths over all 100, they agree on 46 (κ 0.32). In each of the 48 of the 80 they split on, the first rater said direct or none and the second half or full: 25 half and 23 full. The second counted all five of the first rater's mediated pairs as mediated too.
- **Where they split, by the second rater's own report and its notes:**
  - It read "peripheral to both" as "neither thought's own subject", which is how the Terms here define a third subject. Its 30 full calls, across all 100, relate through a component (15), a shared ticket or pull request (9), or a corpus, suite or check (6). The first rater had counted such pairs direct or none.
  - Of the 25 pairs it called half where the first rater said direct: in 12, one thought names the other's subject once, as a follow-up, a list item, a parent or context; in 8, it changes, tests or hardens the other's deliverable; in 5, it builds on the other or cites it as precedent. The first rater counted all 25 as one thought continuing, or about, the other's subject.
  - The bars' words admit both readings: they fix neither the grain of a piece of work nor where being about the other's subject ends.
- **What its mediated pairs relate through,** across the three words: tickets 30, other 28 (by its notes, mostly components, corpora, suites and checks), a deployed brain 1, a pull request 1.

### The mediated-pair test's agreement (2026-10-22)

The test, the sample, its bars and the scorer were fixed on SMD-3203 before any label (comment 833bdc3e).
- **The sample:** a fresh 40 evolves, 40 related and 20 distinct from the same 4,356 standing `@p4d3` facets.
  - It was taken in `md5('smd3203-item3-2026-10-22:' || facet id)` order.
  - It skipped the 506 pairs read in earlier samples (SMD-3116's 90 and 100 and its 95 proposals, SMD-3151's 60 and 61, and this record's first sample of 100). 12 of the draw fell among them.
- **The raters:** two fresh model instances, each in its own directory with only the test and the first sample's reader script (each side's opening, the identifiers both share in context, and a keyword or span drill-down). Each was blind to the stored word, to the other, to every earlier label, and to what the counts decide.
- **Its bars:**
  - the test qualifies at κ ≥ 0.6 on mediated or not over the 80 evolves and related pairs;
  - a sub-category qualifies for the pass's use at κ ≥ 0.6 against the rest over all 100, with at least 5 pairs that either rater gave it (the Either column below).

**Both bars are met.**
- On mediated or not, the raters agree for 79 of the 80 (κ 0.97), and for 98 of all 100 (κ 0.96).
- On all six labels over 100, they agree for 94 (κ 0.92).
- Of the 80, the one pair split on mediated is direct for one rater and H-state for the other. Of all 100, the second is a stored distinct pair, N for one rater and F-name for the other.
- H-name sits on bar 2's minimum of 5.

| Sub-category | Rater 1 | Rater 2 | Either | Both | κ |
|---|---|---|---|---|---|
| F-state | 13 | 12 | 14 | 11 | 0.86 |
| F-name | 30 | 31 | 32 | 29 | 0.93 |
| H-state | 6 | 7 | 8 | 5 | 0.75 |
| H-name | 4 | 5 | 5 | 4 | 0.88 |

- **Shares of the 80 by mapping** (rater 1 / rater 2):
  - F-state alone, pair 16's shape: 11 / 10 (13.75% / 12.5%);
  - F-state or F-name: 34 / 33 (42.5% / 41.25%);
  - H-state or H-name: 9 / 11 (11.25% / 13.75%);
  - any of the four: 43 / 44 (53.75% / 55%).
- **The mapping.** On these counts, the maintainer chose row 2's and row 3's mapping (2026-10-22).
  - By the raters' labels, 11 and 10 of the 80 are F-state, which row 2 makes distinct.
  - 32 and 34 are F-name or half, capped at related. Of those, 18 and 19 are stored as evolves and would become related; the rest are related already.
  - All of that holds only if the pass labels as the raters did.
- **Five points of wording the raters flagged,** which version 2's rules now settle, in this order:
  - **What counts as a state for a component, model or mechanism.** Both settled on an explicit status or a measured or current value, not a fixed spec or a description of behaviour. Rater 1 got there only after its eighth pair, where it had counted a spec.
  - **Whether "two sessions of the same work" covers a repeated task.**
  - **A session header** whose one ticket comes from the branch, not the work.
  - **When a component is a thought's own subject** (step 1's "unless the thought is mainly about that thing"). It decided the one pair split on mediated (rater 1).
  - **Whether a follow-up that extends the other's deliverable** is direct or the half row's "follow-up named but not worked" (rater 2).

  The reader script also needs fixes. It missed bare ticket numbers (rater 1), and dotted fields, model names and package names (rater 2); both raters found those by search.
- **Caveat.** Both raters are instances of one model family, not the pass's.
  - Their agreement shows that family applies the test alike.
  - It is not human agreement.
  - It doesn't show that the labels are right. Nothing here measures that.
  - Nor does it show that the pass's models can apply the test; the next subsection measures that.

### How the pass could ask the test (2026-10-22)

`evals/eval-mediated-pairs.ts` asks the pass's own models about the same 100 pairs, rendered as prompt 4 renders them, and scores their labels against the raters'. The gold is the pairs both raters agree on: 79 of the 80 on mediated or not, and 95 of the 100 on the action.

Each round's candidates, prompts and bar were fixed on SMD-3203 before any model was asked (comments 56465f32 and 691632d2). A candidate qualifies if all three bars hold, with an unanswered pair counted as wrong:
1. κ ≥ 0.6 on mediated or not over the 80;
2. F-state precision ≥ 0.8, with at least 5 predicted;
3. F-state recall ≥ 0.5.

| Round | Candidate | Mediated or not: agree, κ | Action κ | F-state predicted / both (gold 11) | Median per pair |
|---|---|---|---|---|---|
| version 1, one question | tier (H2O-Lightning-4B), one choice of six | 49.4%, 0.04 | 0.06 | 1 / 0 | 2.0 s |
| | writer (qwen3.8:27b), the test's text | 75.9%, 0.51 | 0.36 | 0 / 0 | 14.1 s |
| version 2, two steps | tier for both steps | 59.5%, 0.21 | 0.10 | 1 / 0 | 2.6 s |
| | writer's link, tier's state | **82.3%, 0.64** | 0.47 | 10 / 4 | 15.2 s |
| | writer for both steps | **82.3%, 0.64** | 0.42 | 5 / 0 | 18.9 s |

- **No candidate qualifies.**
  - The writer's link step, shared by the last two candidates, meets bar 1.
  - No state step meets bar 2 or 3.
    - Round 2's writer, at its own state step, called 10 of the 11 gold F-state pairs F-name, as round 1's had.
    - The tier asked about the writer's subject got 4 of its 10 F-state calls right.
    - The tier alone, link and state in one request, said no to the state for 38 of the 39 pairs it linked F.
  - The tier's four link options are worded from step 2. Version 2's rules reach the tier only through step B's definition of a state.
  - Round 2's link prompt carried round 1's injection guard, whose answer named round 1's key. No answer in either round invoked the guard. The eval's link step now has a guard of its own, which answers F, so a steered pair is capped; decide version 4 adopts it.
  - The gold is version 1's raters', not re-rated under version 2. Only rule 1 is known to match both raters' working definitions, and one gold F-state pair rests on rater 1 counting a fixed spec as a value, which rule 1 calls a name.
- **The maintainer's choice (2026-10-22, comment 0f41de5b): build the cap.**
  - Decide version 4 asks the writer's link step of a pair it would store as evolves or propose as outdates. An H or F link is related at most, with no supersession, an F-state pair included.
  - Row 2's distinct waits for a state step that meets its bar.
- **The cost, measured:** the writer's link step alone takes a median 14.3 s a pair. Decide version 4 adds it to each pair it checks.

### Version 4's cap on the canary (2026-10-24)

PR 3 re-judged the canary under `@p4d4` and sampled the link step's answers for two blind raters, against bars fixed on SMD-3203 before the window opened (comment 0b2520e3, corrected in place before any run).

- **The window:** 2026-10-23 18:27Z to 2026-10-24 02:54Z (8 h 27 min), over the pool's 1,900 thoughts. Sleep wrote every verdict to its dump: 5,232 pairs.
- **The mechanics held.**
  - No capped pair holds a pending proposal or names one.
  - No capped pair holds a standing evolves or duplicate.
  - Every outdates at the floor was asked the link first, and every stored evolves has a D or N link.
- **The link step:** 1,183 calls (104 first, 1,079 after), answering D 417, F 588, H 61 and N 117. It capped 649: 54.9% of the pairs it was asked about, 12.4% of all judged. At its median 14.3 s a call, that is about 4.7 h of the 27B in the window.
- **What stands:** under `@p4d4`, 2,410 distinct, 1,562 related, 461 evolves and 1 duplicate, with 3 proposals pending. Under `@p4d3` it was 2,383, 923, 1,050 and 1, with 94 pending. The candidate rule never re-judges a pair holding a pending proposal, so those 94 stand as `@p4d3` left them; SMD-3284 compares the two keys.
- **The sample:** 40 capped and 40 uncapped pairs, each 10 asked first and 30 after, weighted by their groups' populations (capped: 30 first, 619 after; uncapped: 74 first, 460 after). Two blind raters applied the test's version 2.

| Bar | Measured | |
|---|---|---|
| Q0: the raters agree on mediated or not, κ ≥ 0.6 | κ 0.92, 77 of 80 | met |
| Q1: the cap's precision ≥ 0.7 | 0.686 (first 4 of 10, after 21 of 30) | missed |
| Q2: the miss rate ≤ 0.3 | 0.297 (first 0 of 8, after 10 of 29) | met |

- **The errors have two shapes** (SMD-3299's analysis; the pairs' text stays local).
  - **15 capped pairs both raters call direct.** 12 were linked F: in 9 the shared thing is one thought's own deliverable (a script, a file, a migration, a PR) that the other builds on, changes or retires, the test's first rung; in 3 the other thought's own subject was taken for a third. The other 3 were linked H: a follow-up that changes the other's work, read as a passing mention.
  - **10 uncapped pairs both raters call mediated.** 7 were linked N: in 5 both thoughts name the same ticket, component or endpoint, and the answer called it a general area; in 2, one names the other's subject in passing. The other 3 were linked D on a passing mention.
  - The 3 pairs the raters split on, all linked N, turn on whether running or applying the other's deliverable is D. That is the test's wording, not the link step's.
  - Not truncation: each side is cut to 6,000 characters, and in 6 of the 7 N misses the shared subject lies inside the cut on both sides.
- **The maintainer's choice (2026-10-24): refine the link step** (SMD-3299). Version 4 keeps running on the canary, stable stays on v1.9.0, and a version 5 is re-measured on a fresh sample.

### The link step asked another way (2026-10-24)

Round 3 asks the same test's link step two other ways, the test's text unchanged, and scores the cap alone: an H or F link caps a pair, as does an answer read as none. Candidates, prompts and bars were fixed on SMD-3203 before any pair was asked (comment be3a4672):

- **control:** version 4's own question, asked again;
- **walk:** one call whose answer walks the test in order: each thought's own subject and deliverable, the names both share and whose each is, then D, H and F as yes or no. The link is the first yes;
- **names:** the walk, with up to ten names both texts contain listed by a plain match, each where it first appears.

Two sets. Set 1 is item 3's 79 agreed pairs, held out from the error analysis. Set 2 is PR 3's 77, weighted to the canary's population by version 4's strata; it is the analysis's source, so a pass there is necessary, not sufficient. A candidate qualifies if, on set 1, κ ≥ 0.6 and at least the control's, precision ≥ 0.7 and miss ≤ 0.3; and, on set 2, precision ≥ 0.7 and miss ≤ 0.3.

| Ask | Set 1: κ | precision | miss | Set 2: precision | miss | Median per pair (sets 1, 2) | |
|---|---|---|---|---|---|---|---|
| control | 0.666 | 0.826 | 0.152 | 0.686 | 0.297 | 11.6 s, 11.4 s | the floor |
| walk | 0.523 | 0.712 | 0.050 | **0.720** | **0.000** | 18.7 s, 17.6 s | misses set 1 |
| names | 0.582 | 0.755 | 0.115 | 0.697 | 0.063 | 18.0 s, 18.4 s | misses both |

- **Neither candidate qualifies,** so version 5 is not built (comment 2a0e090a).
- **The link step is deterministic.** Asked again, the control gives the canary's recorded link on all 77 of set 2's pairs, so every difference here is the prompt's.
- **Both candidates trade wrong caps for misses** (post hoc, pair by pair against the control). The misses they fix are mostly N turned F: listing the shared names finds real third subjects. But they call D less often, the opposite of their aim. On set 1 the walk fixed none of the control's 8 wrong caps, and made 9 new ones from pairs the control rightly called D.
- **The walk's own answers show why.** Of the 12 wrong caps it kept on set 2, 6 name the shared file, table or script as one thought's deliverable, or say one thought made it and the other reads or changes it, and still call it a third subject. In 1 more, the reason says the later thought works on the other's deliverable, and the answer is H. Asking D first does not change the answer: the failure is consistency, not reading.
- **The maintainer's choice (2026-10-24): narrower questions,** as round 4 (SMD-3299).
  1. Each thought is asked alone for its own subject and deliverables.
  2. A deterministic check finds whether either thought names the other's.
  3. On a hit, one narrow question: does the thought work on what it names (D), or only name it (H)?
  4. With no hit, F or N.

### The link step as narrower questions (2026-10-24)

Round 4 splits the link step as the maintainer chose. Each question quotes only the test's own lines for its choice. Candidates, prompts and bars were fixed on SMD-3203 before any pair was asked (comment b3eed1b6), on round 3's sets and bars.

| Ask | Set 1: κ | precision | miss | Set 2: precision | miss | Median per pair (sets 1, 2) | |
|---|---|---|---|---|---|---|---|
| control | 0.666 | 0.826 | 0.152 | 0.686 | 0.297 | 14.6 s, 11.4 s | the floor |
| narrow | 0.478 | 0.717 | 0.192 | 0.662 | 0.259 | 23.9 s, 27.8 s | misses both |

- **Narrow does not qualify** (comment a8fd376a). The control, asked again on set 1, gave the same link on all 80 pairs.
- **The hit finds the link; the D or H question undoes it** (post hoc).
  - One thought named the other's own subject or deliverable in 28 of set 1's 36 direct pairs, in 39 of set 2's 42, and in 14 of PR 3's 15 wrong caps.
  - But the D or H question answered "only names it" on 14 of set 1's 28 and 16 of set 2's 39, 13 of PR 3's 15 among them.
  - So the 27B draws D's line stricter than the raters, for whom building on, using or changing the other's deliverable is D. PR 3's 3 split pairs sit on the same line. That is the test's wording, not the asking.
- **The maintainer's choice (2026-10-24): say where D ends,** in the test's version 3.

### The test's version 3 (proposed, 2026-10-24)

Version 3 is version 2 with three edits, in the maintainer's wording (SMD-3299). The pass asks version 2 until a version 5 qualifies.

1. **Step 1's last sentence** becomes: "Such a thing counts as a third subject under step 2 when both thoughts name it and neither one's own work produced it. A thing one thought's own work produced is that thought's deliverable (rule 6)."
2. **F-name's example** becomes: "or a component or file that both thoughts' work touches and neither one's work produced."
3. **A new rule,** under the heading "Version 3's rule":

   6. **The other thought's deliverable.** A thought whose own work changes, extends, fixes, tests, hardens or retires it, or builds new work on top of it, is about it: D. A thought that only runs, applies or cites it, unchanged, while its own work is about something else, names it in passing: H.

On PR 3's errors, the 9 pairs where a deliverable was read as a third subject become D. The 3 split pairs, which run or apply the other's deliverable, become H.

### The link step asked with version 3 (2026-10-24)

Two fresh blind raters per set re-labelled both sets under version 3, against a bar fixed first (comment 2fb7b75e). Both sets met it: κ 0.949 and 0.826 on mediated or not. The gold barely moved: 3 pairs on set 1 and 2 on set 2. Round 5 measured two candidates against that gold, on round 3's bars (comment c8033c53):

- **link3:** version 4's question around version 3's text;
- **narrow3:** round 4's narrow questions over version 3's lines.

| Ask | Set 1: κ | precision | miss | Set 2: precision | miss | Median per pair (sets 1, 2) | |
|---|---|---|---|---|---|---|---|
| control | 0.739 | 0.886 | 0.147 | 0.710 | 0.314 | 11.4 s, 11.3 s | the floor |
| link3 | 0.768 | 0.927 | 0.162 | 0.733 | 0.329 | 15.3 s, 13.6 s | misses set 2's miss |
| narrow3 | 0.415 | 0.720 | 0.286 | 0.674 | 0.337 | 22.2 s, 23.2 s | misses both |

- **No candidate qualifies.**
  - link3 adds no wrong cap and fixes five (post hoc), but fixes almost none of version 4's N misses. Version 3 moves the line between D and F; the misses sit between N and F.
  - Under this gold, version 4 itself meets set 2's precision bar and misses its miss bar: it sits on both lines.
- **What evolves means is a property of each thought** (post hoc, SMD-3299). SMD-3116 defines it as a later segment of the same work, so it turns on each thought's own subject. Asked of one thought alone, the 27B names the ticket blind raters agree on for 98.8% of the thoughts whose own subject is a ticket, about as often as the raters agree with each other (98.1%).
- **The maintainer's decision (2026-10-25): stop, and keep version 4.** Version 4 keeps running as built. Evolves moves to work threads built from each thought's own subject (SMD-3306). There the link step's cap would remain only where a pair is proposed as outdates. Version 3 stays proposed: the pass asks version 2.

### What each subject has today (main, 2026-10-22)

| Subject | Identity | State at a past time | Where |
|---|---|---|---|
| Ticket | its key, as `metadata.issue` on its board-sync rows; 068 keeps one head per key | yes: the head now, and the status history in `thought_audit` | 068; 095 and 098; `server-portable/stated-status.ts` |
| Code artifact | an entity (016), or a path in a thought's text | not from a record of the artifact itself. A session summary lists up to 20 files edited in the span it covers, with that span's window, from the capture hook's edit events; but it is a thought that mentions the files. Daemonic Brain's change records name files in their prose and carry their ingest time. The ingester's commit source, run on neither brain, carries author dates and no file list. Git has both. | 016; `recipes/session-capture-hook/session-capture.mjs`; `db/ingest-records.ts`; SMD-3006 and SMD-3011 |
| Deployed brain | its tier and compose project | `schema_migrations` records when each migration was applied, and `ob1_config.schema_version` holds only the current value. No table records the commit its image was built from; the running server reports it. | `server-portable/brain-info.ts`; `db/brain-compare.ts` |
| Other entity | 016's type and normalized name | none: no status, validity or supersession column | 016 |
| Pull request | none | none | none |

### Version 5's proposals, marked by the maintainer (2026-11-19)

SMD-3340 set out to measure SMD-3116's settling labels on the canary, and then to decide what the pass records. Rows 8 to 12 rest on what follows. A comment cited here is SMD-3340's. One session drew the samples, wrote the guides, the sheets and the writer's rules, and scored the results. Its model readers were blind by instruction: the keys and the marks were on the same disk.

**The first gold set did not carry its readings.** 171 pairs (version 5's 41 proposals, 40 of version 4's, 70 related and 20 distinct relations) were labelled blind by model readers: the first labels, below. The frame was the tier's own stored verdicts, and the labels were scored before a person had checked them. SMD-4417 is to draw the set that replaces it.

**Eight binary tier questions, one per settling label,** were asked over each whole pair and judged against the first labels. The bars, fixed first, were an AUC of 0.75 and, on a held-out half, a precision and a recall of 0.60. Four labels had the ten positives needed to judge a question, and all four missed. Over all 171 pairs, no threshold gives the questions for resolves, implements or updates a precision and a recall of 0.60 together; one does, barely, for revises. Read after the fact, the tier's answers did not tell resolves from implements. A newer tier revision missed the same bars (SMD-4369).

**The maintainer then marked every proposal version 5 had made by 2026-11-18,** on a sheet that showed each with its direction, the writer's reason and its two quotes in context. The sheet's rules were fixed before the first mark (comment bed56daa), and a pilot of eight had a stop rule.

| Mark | Of 41 | 95% interval |
|---|---|---|
| whole: accept as proposed | 2 | 1% to 16% |
| reversed: right as a whole, the other way round | 0 | 0% to 9% |
| part: a statement of the falling thought is outdated, and the thought still stands | 32 | 63% to 88% |
| neither | 7 | 9% to 31% |

- **The line between whole and part is the sheet's.** Its rules for it (Terms, a settled part) were the session's wording, written after the session had raised the part as the unit. The blind readers' guide carried them too, so the readers' agreement below does not test them. Under an earlier guide without them, two model readings called a whole right on 3 to 5 of 20 proposals.
- **The maintainer's own additions.** Three of the 32 part marks are unsure, and beside two of them the maintainer wrote a rule (Terms, a settled part).
- **Two blind model readings, frozen before the marks,** each gave the maintainer's mark on 35 of the 41 (κ 0.68); one of them on 34 by its first answers, having changed one after its last pair. Both found both wholes, and each called two more. Each also read no part on four proposals the maintainer marked part, three of them the same.
- **The first labels agree with the maintainer** on whether something was settled for 38 of the 41 (κ 0.76), read in each proposal's own direction.
- **The label set is not reliably read; its group fares better.** On a re-read of 36 of the 171 pairs, the first labels and a second reading by another model agreed on whether something was settled for 34. For the 20 pairs either called settling, they gave the same set of labels on 12 and the same groups on 18 (the groups counted after the fact).
- **A rule added after the review.** Two blind readers of version 4's 40 pairs gave the same mark on 28. Of the 12 they split on, 8 are among the 14 whose falling thought is a closed ticket row: one reader took the row's own status line as already saying so. The maintainer had marked all four such proposals among the 41 "part". The rule was proposed from those four marks (comment 48f12771): such a row is read like any other record (Terms, a settled part). The maintainer's "proceed" was read as confirming it (comment 424bfb62), and the sheet on which the maintainer then marked the writer's parts, below, stated it.
- **The marks were applied on the canary** (2026-11-19): the two wholes accepted, the seven marked neither rejected, and the 32 marked part left pending until the build can record their parts. A pending proposal can still go stale or be replaced. A reviewer's reject stands, and its pair is not judged again. That was decided for these 41 only (Not decided here).
- **What the review does not show.** The 41 are pairs the tier called outdates at the floor, the link step did not cap, and version 5's writer proposed with quotes that passed. The review saw none of these:
  - a pair at the floor that the link step capped, that the writer declined or whose quotes failed, and so got no proposal;
  - a pair holding an older pass's proposal, which the candidate rule does not offer again (Terms, the pass);
  - a pair the tier did not call outdates at the floor. The 70 related pairs are all of this kind, and by the first labels, which no person has checked on them, 20 hold a settling label. The sample carries no weights, so that is not a rate.
- **Items on the earlier capture.** By the first labels, 78 of the 171 pairs hold a done-or-settled word. The earlier capture had exactly one extracted action item in 4 of the 78, none in 30 and two or more in 44. Of the 52 that hold implements or resolves, it had exactly one in only 2.

**The writer was then asked for parts** (`qwen3.8:27b`; its rules were tuned on version 4's pairs and frozen before the test, their hash in comment bbd80615). It named 49 parts, on 31 of the 41 pairs. The maintainer kept 29, marked 1 as the other thought's and 19 as no part.

| Bar, fixed before the run | Count | 95% interval | Reading |
|---|---|---|---|
| precision at least 60%: kept, of the parts whose quotes pass | 24 of 43 | 41% to 70% | undecided |
| recall at least 50%: proposals marked whole or part where the writer names a kept part | 20 of 34 | 42% to 74% | undecided |
| direction at least 90%: real parts named in the right thought | 29 of 30 | 83% to 99% | undecided |

- **How the bars count.** Precision counts the 43 parts whose quotes pass the pass's check, and direction every part the maintainer found real, 30 of the 49. Counting every kept part, precision is 29 of 49. Recall is as it was registered. Asking also that the kept part's quotes pass, as a recorded part's must, it is 16 of 34 (31% to 63%).
- **Direction is near its base rate.** The writer named 46 of the 49 parts in the earlier capture, and always naming the earlier capture would be right on 26 of the 30. The other 3 parts are on one proposal. On the six proposals whose falling thought is the later capture, it named nothing on four and the other thought on one.
- **No whole, by its rules.** The writer said of no thought that it falls whole. Its first round's rules called a whole on 19 of the 40 development pairs. The rules chosen had to call no more than 2, and they say the answer is almost always no.
- **What the test lent the rules.** One rule repeats the maintainer's rule on counts, which the session had read before writing it. The rule for a closed ticket row came from four of the 41 marks. And 13 of the 41 share a thought with a development pair. Leaving out the proposals each touches, the three bars read 24 of 42, 19 of 32 and 28 of 29; then 23 of 41, 18 of 30 and 27 of 28; then 14 of 26, 14 of 24 and 17 of 18. Each stays undecided.
- **The quote check costs good parts.** Six of the 49 parts failed it, and the maintainer kept five: three failed only because their words are also in the other thought, and two because the showing words were not word for word (SMD-4442).
- **The word** was right as given on 24 of the 29 kept parts, and right by group on all 29. The maintainer saw the writer's word, and wrote that it was right or gave another.
- **A second reading separates good parts from bad.** Two blind model looks at the same 49 parts gave the maintainer's keep-or-not on 46 and 47 of them (κ 0.87 and 0.92). Both readers were models of the session that did the measuring, not the brain's own. The tier, asked one yes/no a part over a short excerpt, did not separate the 45 parts it could be asked (AUC 0.59, one wording, after the fact). SMD-4441 measures a local check.

### The writer's 6,000-character window (2026-12-19)

The pass shows each of its models the first 6,000 characters of a thought (`CONTENT_LIMIT_CHARS`), and checks every quote against that cut text. So every quote the brain holds sits inside the cut, and no proposal, part or mark made on one can show a statement missed past it. SMD-5565 counted what the cut hides on the canary, then put the pairs it touches to the writer with a wider one.

**What the cut hides.** Of the canary's 5,456 thoughts, 591 are longer than the cut (10.8%), and 21.1% of all text lies past it.

| Source | Thoughts | Longer than the cut | Its text past the cut |
|---|---|---|---|
| session summaries (`claude-code`) | 2,804 | 7 | 0.7% |
| ticket rows (`linear`) | 2,240 | 315 | 9.2% |
| the project's change records | 307 | 246 | 53.3% |
| `mcp` | 83 | 3 | 2.8% |
| `research` | 17 | 17 | 92.7% |
| `arxiv` | 3 | 3 | 91.8% |

- **Pairs.** Under `@p4d7` the pass judged 13,084 pairs, 3,521 of them with a cut side (26.9%). The tier's outdates have a cut side as often as its other verdicts do (27.7% and 26.8%). The writer was asked on 308 pairs, 65 with a cut side. It named a part on 23 of the 65 and on 68 of the other 243, and a part was recorded or stood on 16 and on 64. So a pair with a cut side gets a part as often as one without, which counts pairs and cannot show a statement missed.
- **Where recorded statements start.** Of the 132 parts recorded, 129 statements start in the first 3,000 characters of their thought (67, 47 and 15 by the thousand) and 3 after. In a thought that fits the cut, the statement starts in the first quarter of the text 34 times, the second 36, the third 35 and the last 17.
- **The cut is not why 13 of the canary's 32 re-judged pairs hold no part** (SMD-5567). Version 5 proposed only where its stale quote was found in the cut text, so the statement it quoted is inside the cut in every one. The writer was asked on all 13 and named no part on 12.

**The test,** its measures and its rule fixed on the ticket before the run. The 65 pairs with a cut side were put to the writer twice, on one model server the same day: by the pass's code as on main, and by the same code with the cut at 12,000. `qwen3.8:27b`, temperature 0, reasoning off, the pass's own question and checks; 130 calls, none failed, no answer unparsed.

| | Cut at 6,000 | Cut at 12,000 |
|---|---|---|
| parts named | 43 on 23 pairs | 36 on 18 pairs |
| parts that pass every check | 24 on 16 pairs | 26 on 17 pairs |
| passing parts with a quote that starts past 6,000 | 0 | 5 on 5 pairs: the statement in 2, the showing quote alone in 3 |
| of the 24 that pass at 6,000, still passing | 24 | 11 |

- **Reading, by the rule: undecided, and the cut stays.** The rule read "the cut costs parts" at 5 pairs gaining a part past it, with the wide arm keeping at least 90% of the other's parts. Five gained one. The wide arm kept 46%.
- **The arm at 6,000 is the pass.** It named the canary's own 43 parts on these pairs, typed alike on all 65, and kept the same 24. The writer is deterministic here, so every difference is the window's.
- **A wider window is not more of the same.** Shown 12,000 characters, the writer no longer named 13 of its 24 parts and named 15 others, 10 of them inside the first 6,000. Where the older thought alone is long (29 pairs) passing parts fell from 13 to 6; where the newer alone is (31 pairs) they rose from 10 to 18.
- **One reading names about two thirds of what the two name between them** (24 and 26 of 39). That is the writer's reach, and it bears on the parts it does not name (SMD-5567) more than on the cut.
- **What the test does not show.** Whether any of these parts is right: no reader marked them. Nor the tier and the link step, which these pairs had passed at 6,000, nor the pairs the tier never sent to the writer.

### The close's matching question, a probe (2026-12-20)

Row 12's question, one part against the to-dos read from the thought that holds its statement, was probed on the canary before anything proposes a close (SMD-3665 PR 4). The harness is `evals/eval-item-closes.ts`, its rules `evals/item-closes.ts`. Counts only: the texts stayed on the maintainer's machine.

**What the canary holds.**

| | |
|---|---|
| open items | 3,168, every one `proposed`: 1,719 opened by the session hook, 1,449 by the canary's connector key |
| items naming a thought that is gone | 1,449, every one the connector key's (SMD-5573) |
| close proposals | 0 |
| settled parts | 132, every one pending: 104 done-or-settled, 28 no-longer-holds |
| done-or-settled statements held by the older thought | 104 of 104, in 63 thoughts |
| holding thoughts whose metadata lists action items | 44 of the 63 |
| parts whose holding thought is the origin of an item | 20, reaching 61 items in 78 pairs |

A close limited to confirmed items would have no case on the canary, and neither would one limited to accepted parts. `propose_item_close` takes a proposed item. Words alone do not match a part to its to-do: over the 73 parts of the frame below, the best to-do shares six in ten or more of its words with the part's statement on 10, three to six in ten on 13, and fewer on 50.

**The probe.** The frame is every settled part whose holding thought lists action items, each list read as a capture proposes it (`server-portable/action-item-texts.ts`): 86 parts on 47 holding thoughts, 73 of them done-or-settled, with 369 to-dos. A first wording, tuned on nothing, asked `qwen3.8:27b` which of a list's to-dos the part closes, as done or as dropped. Two arms: the part's two quotes alone, and the two thoughts as the pass renders them, then the same. Each list also held up to three foils, to-dos read from another holding thought, where a close is wrong for certain unless two thoughts name one piece of work. 172 calls, on a model server of the run's own; none failed and none was unparsed. The readings were fixed on the ticket before the run.

| the 73 done-or-settled parts | quotes alone | the pair |
|---|---|---|
| own to-dos closed, of 338 listed | 7 | 24 |
| parts closing none / one / two or more | 66 / 7 / 0 | 51 / 20 / 2 |
| foils closed, of 219 listed | 0 | 0 |
| closed as done / as dropped | 7 / 0 | 24 / 0 |
| seconds a call | 4.3 | 8.2 |

- **The arms** give the same closes on 54 of the 73 parts (none in both on 49). The pair arm alone closes on 17, the quotes arm alone on 2.
- **By the part's word,** in the pair arm: resolves closes on 16 of 49 parts, implements on 5 of 9, updates on 1 of 15.
- **By the list's size,** in the pair arm: one to-do listed, 4 of 4 parts close it; two to five, 16 of 52; six or more, 2 of 17.
- **The 13 no-longer-holds parts** close more: 8 of their 31 to-dos in the pair arm, 6 of them as dropped. No foil is closed, of 39. Row 12 reads only the done-or-settled group.

**Read as fixed before the run.** No foil closed in either arm, under the 1 in 20 that would have sent the wording back. The arms agree on 74% of the parts, under the 8 in 10 that would have let the cheaper arm stand for both: both go to the marks. The quotes arm closes nothing on 90% of the parts, over the 9 in 10 that marks a wording as suspect.

**What it does not show.** Whether a close is right: that needs a reader's marks. A foil is off the subject, so none closed says little about a wrong close among a part's own to-dos. The four one-to-do lists all closed in the pair arm are the shape a habit of closing whatever is on the subject would give. And the frame is the pass's own parts: it says nothing of a to-do done in a pair the pass recorded no part for.

**Next.** The marked test: 20 development parts for the wording, and a sheet of 40 from the other 53, every part the probe closed on and the rest weighted back. A reader marks each part right or wrong, and each to-do open, closed by the part's own words, or closed only elsewhere in the later thought. A pilot of 8 development parts, marked by two readers, corrects the rules first; the registration is pinned and the bar fixed after it, before the test's marks are read.

## What this amends

- **SMD-3203's title** proposed superseding a claim about a third subject on that subject's timeline. Row 1 reads the timeline instead, and writes nothing.
- **SMD-3116's via slot** was to mark a pair that relates through a third subject until SMD-3203's model carried it. Row 2 now makes such a pair distinct when both thoughts give the third subject's state (F-state), and related at most when they only share its name (F-name). Decide version 4 builds the cap, for both; the distinct is not built. Row 4 keeps the slot for review. The blind sample also gave half pairs a via subject, which is one thought's own subject.
- **SMD-3203's item 3,** decide mode treating a mediated pair explicitly, waited until this record said what consolidation writes for a mediated pair (the maintainer, 2026-10-22). Row 2 now says it for both shapes, so the wait is over, and the second rater's count puts item 3 next. Its first step, the mediated-pair test, met its bar, and rows 2 and 3 are mapped onto it (amended 2026-10-22).
- **SMD-3116's item 4 and SMD-3340's title** proposed a supersession that keeps its label set. Rows 8 to 10 record the settled part instead, and leave the whole-thought supersession as the reviewed exception (amended 2026-11-19).

## The path

1. This record.
2. **SMD-3203's item 3,** next by the rule; it does not wait on the spike: rows 2 and 3 in decide mode, with a new decide version and a re-judge.
   - **Done:** its first step. Two raters applying the bars' words had agreed little better than chance on which pairs are mediated, so item 3 first fixed the mediated-pair test and measured how well raters agree on it, against a bar fixed before they labelled. The bar was met (κ 0.97), and the maintainer mapped rows 2 and 3 onto the test (amended 2026-10-22).
   - **Done, too:** how the pass could ask the test, measured against the raters' labels in two rounds (amended 2026-10-22, PR 2a). The writer's link step finds mediated pairs; no state step meets the bars for F-state.
   - **Done, then:** decide version 4 builds the cap on the writer's link step, as the maintainer chose (amended 2026-10-22, PR 2b).
   - **Done:** the canary re-judge under `@p4d4`. The cap's precision missed its bar, 0.686 against 0.7, and three rounds of asking the link step another way did not qualify either, the test's version 3 among them (amended 2026-10-25, SMD-3299).
   - **Decided:** version 4 stays (the maintainer, 2026-10-25).
   - **Done, then:** evolves as work threads, built from each thought's own subject (SMD-3306, done 2026-11-16). Decide version 5 folds the tier's evolves into related and asks the link step only on an outdates at the floor, so row 2's cap no longer guards an evolves: a pair whose own subjects differ is never one thread (amended 2026-11-14, SMD-3306 PR 7b). The cap on outdates, row 3, stays.
   - **SMD-3203's last Verify item moved to SMD-3207** (the maintainer, 2026-10-26), reworded in this record's terms: on the canary, a planted thought naming a code artifact reads `Changed since written` once the artifact changes, and no pair whose thoughts share only that artifact is stored as evolves or proposed as a supersession. The build SMD-3207's spike would spawn carries it (steps 3 and 4); if the spike drops the label, the line goes with it. SMD-3203 closed with SMD-3306 (2026-11-16).
3. **SMD-3207, the spike:**
   - read the code artifacts a note names;
   - take each one's change times from git, or from the commit source extended with file lists;
   - ignore a change made within a window after the note. SMD-2540 skips a ticket that already held its current status type an hour after the note: that is the writer's own move reaching the brain late. A session's own commits land beside its summary the same way;
   - label a hit `Changed since written: …`;
   - measure it on the canary, against a bar fixed before the run. The canary holds Daemonic Brain's change records, which SMD-3006 ingested, as canary-only rows; it holds no commits.
4. If the spike passes, the label is built beside SMD-2540's, and applied only when a thought is read.
5. **SMD-4446 builds rows 8 to 11** (amended 2026-11-19). It also records the parts of version 5's 32 proposals marked part: their pairs are put to the writer. The candidate rule does not offer those pairs (Terms, the pass), so how they are reached is the build's to settle (SMD-3285).

   The build's PR 4 settles it with a request, and not with SMD-3285's pairs mode (amended 2026-12-17): `consolidate.ts --rejudge <proposal id>` sets a pending proposal stale (migration 175), and the next pass judges its pair again, as it does for any stale row (migrations 063 and 067). Version 6 then records the pair's parts. The whole-thought row is replaced, pending under version 6's key, where the writer says a thought falls whole; otherwise the pass settles it, rejected with the pass's own note, which a later text move reopens. No rule had to be made for the rows: that is what the pass does with every stale proposal. SMD-3285's pairs mode stays what its ticket says, a dump that stores nothing. The canary's 32 are asked for once it runs the cut; until then they stay pending.

   Beside it, SMD-4441 measures a local check for the parts the writer names, and SMD-4442 the quote check's rule for a part. After it, SMD-3665's PR 4 produces row 12's closes.

## Not decided here

- **How a code artifact is found in a note** (an entity mention, a path in the text, or both), **at what grain** (a file or a function), **and from which source.** SMD-3207 decides these.
- **A state step that tells F-state from F-name,** which row 2's distinct waits on. Neither the tier nor the writer met its bar in two rounds. The raters' reader script still needs its fixes.
- **Whether a moved label ever demotes.** For tickets, that is SMD-3054's measurement.
- **Timelines for deployed brains and pull requests.** Another brain's state is an HTTP read through the edge (SMD-2872).
- **Entities' state in general,** which would come from claims about them in SMD-1729's claim log.
- **What an accepted part does beyond being shown,** and whether a proposed close (row 12) reads a part while it is pending or only once it is accepted. The marked test of the matching question marks each part right or wrong beside its to-dos, to say how often a close on a part a reader rejects is still right.
- **How a close names its part,** and whether it may be proposed for an item still `proposed` (on the canary every item is). An undecided part's id does not last; the pair, the holding side and the statement do (migration 151's `settled_parts_one_statement`).
- **Whether a no-longer-holds part proposes a drop.** Row 12 reads only the done-or-settled group; the probe's 13 such parts closed to-dos more often than the others, mostly as dropped.
- **How the pass comes to propose a whole-thought supersession** under rows 8 to 10. The writer asked for parts called none, by its rules (Measured). SMD-4446 measures it.
- **What a measured local check changes** (row 10): whether a part that passes one is recorded without review.
- **Whether a mediated pair may hold a part.** Row 3 stands for the whole-thought supersession. The writer was measured only on pairs the link step did not cap, and SMD-4446 asks it only of those. Nor is it decided whether a statement about a third subject's state, inside a direct pair, is a part or row 1's to read from that subject's timeline: the review counted any outdated statement of the falling thought.
- **The quote check's rule for a part,** which SMD-4442 measures.
- **Whether the writer is shown more of a long thought.** The cut stays at 6,000 characters: the test of a 12,000 cut read undecided by its rule (Measured, 2026-12-19). A wider window changes which parts the writer names inside the cut too, so it would be a new decide version, measured with a reader's marks.
- **What becomes of a pair marked part where the writer names none.** On the canary that is 13 of version 5's 32 (SMD-5567).
- **What the screen leaves out** (row 11): the pairs the tier does not call outdates at the floor. SMD-4417's gold set is to measure it.
- **The pending whole-thought proposals beyond version 5's 41:** what a reviewer does with one that is right about a part, and what becomes of its row. On the canary they are the 476 under versions 1, 3 and 4 (2026-11-19; SMD-3288 has the 336 under versions 1 and 3) and those version 5 has made since.
- **For SMD-4446 to settle:** whether one pair may hold a whole-thought proposal and parts, whether a rejected part holds its pair as a rejected proposal does, whether a part is shown with its word or only its group, and what becomes of the 32's whole-thought rows once their parts are proposed. The last is settled by the build's PR 4 (The path, step 5): the pass replaces or settles each row, as it does any stale proposal.

## Related

- SMD-3116: the typed labels, and the via slot.
- SMD-3115, SMD-3117 and SMD-3151: decide mode, distinct recorded (migration 102), and decide version 3. Decide version 4 is this record's rows 2 and 3; version 5 (SMD-3306) keeps row 3 and leaves evolves to the work threads.
- SMD-2540 and SMD-3054: a ticket's stated status, labelled and maybe demoted.
- SMD-2271: transitive freshness, migration 077.
- SMD-1729: the claim log; `docs/event-log-as-truth.md` (SMD-1997).
- SMD-3006 and SMD-3011: the brain learns its own codebase, and then any repo's.
- SMD-2872: `docs/one-brain-per-stack.md`, where brains reach each other through the edge.
- SMD-2937: consolidation and genre.
- SMD-3340: the settling labels measured, and rows 8 to 12. SMD-4446 builds rows 8 to 11, and SMD-3665's PR 4 produces row 12's closes; SMD-4441, SMD-4442 and SMD-4417 measure beside them.
- SMD-5565: the 6,000-character window, measured. SMD-5567: the pairs marked part where the writer names none.
- SMD-3665's PR 4: the close's matching question, probed and then marked (`evals/eval-item-closes.ts`). SMD-5573: a deleted thought's items stay proposed.
- SMD-3887: the claim-validity record, proposed 2026-11-19. Its read gives an accepted part a mark beside the thought's state, and reads a thought contested while a whole-thought proposal against it is pending, as version 5's 32 are.
