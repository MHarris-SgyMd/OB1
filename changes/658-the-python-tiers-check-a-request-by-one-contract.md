# 658. The Python tiers check a request by one `contract.py`, held answer for answer to `jevRequestProblem` — the copies had drifted in wording, length, blanks, nulls and arrays (SMD-4746)

**What changed.**

- **`jev/contract.py`** is new: `CONTRACT`, `INSUFFICIENT`, the four limits and `problem(body)`. It matches `jevRequestProblem` in what it refuses and in its words, where the two copies differed in five ways:
  - **three messages** were worded otherwise: `id` lacked "when given", and `proposition` and `question` lacked "of at most 20000 characters";
  - **a text's length** was counted in code points, where `.length` counts UTF-16 units: a text past U+FFFF counts each such character twice;
  - **a blank** was what Python's `strip()` strips, where JavaScript's `trim()` keeps U+001C–U+001F and U+0085 and strips U+FEFF. `JS_SPACE` is `trim()`'s set, the same as Bun's over every character up to U+FFFF;
  - **a null `model` or `id`** passed as absent, where `!== undefined` reads a key given as null as given, and refuses it;
  - **an array** for the body or a decision was refused as "not an object", where `typeof` reads it as an object with none of the fields the rule reads, so it is refused for its first missing field.
- **Both tiers load it by path:** beside `serve.py` when the two are copied outside a checkout, else one directory up, where a checkout keeps it. Two that differ, one in each place, stop the tier, as does none. A path, not an import: a tier run as a script has its own directory on `sys.path` but not the one above, and neither under `python -I`, as the H2O LaunchAgent runs it. Each `serve.py` loses its `_text`, its `problem` and its own constants.
- **The decider tier's model** is fetched, pinned, loaded and warmed in a `load()` that `main` runs, which holds its `huggingface_hub` and `decider` imports too, so importing the module loads no model. `load()` sets the model last, once the warm-up call and the info are done; until `load()` has run, `/health`, `/info` and `/decide` answer 503, so a start other than the file's own serves no half-made tier.
- **`jev/contract-cases.json`** holds 105 bodies and `jevRequestProblem`'s answer to each, 22 of them well formed:
  - every message, and each that names a decision or an option at a later one as well as the first, and after a good one;
  - bodies with two problems, each answered with the one `jevRequestProblem` reads first;
  - the batch and option bounds, at and past each;
  - the text bound at and past 20,000 units in ASCII, in two-byte characters and in astral ones, padded with blanks, and ending in a lone surrogate;
  - every character `trim()` strips, together, and each of the six where Python's set differs;
  - null fields and arrays.

  It is ASCII on disk, every other character escaped.
- **The tests:**
  - `jev/test-jev.ts` [1] gains a row holding `jevRequestProblem` to the table.
  - `jev/test_contract.py` is new, with no Python package beyond the standard library. It holds `contract.problem` to the table. It checks that every message `problem` can return is the answer to some case that no other message would give, and that each field of each message, a module constant aside, takes two values among the cases it answers. It checks that both tiers bind `problem` to `contract.problem`, refuse a request on its answer and define none of their own, and that their two `_load_contract` are the same function. It runs the H2O tier's loader in each place it may find `contract.py`. It then runs a differential in Bun, which CI's runner has for that job: each body answered by `jevRequestProblem` and by `problem()`, which must agree on each; and it compares the six constants with `jev-contract.ts`'s. The bodies are of three sets:
    - 3,000 drawn from a seed, most of them a valid body changed in one to three places, one in twenty a bare value;
    - a grid of 417 built ones: each text field given each of 55 edge values in an otherwise valid body, choices of 0 to 26 options, batches about the bound;
    - each character of the Basic Multilingual Plane alone as a context, the lone surrogates among them. The 25 refused must be `JS_SPACE`'s.
  - CI runs it in the step that runs `jev/h2o/test_serve.py`.
- **`jev/README.md`'s** section on the contract names `contract.py` and how it is held.

**Why.** The ticket's three wording drifts were the visible part. Read against `jevRequestProblem`, the copies also differed in what they let through, and only the H2O copy could be imported in a test.

**What a user sees.** Nothing through the brain: `jev.ts` checks a request with `jevRequestProblem` before it sends one. A caller of a Python tier directly sees its answers to a malformed request match the TypeScript tier's, for a body the two parse alike:
- three messages reworded;
- `"model": null` or `"id": null` refused;
- an array body answered "`decisions` is a non-empty array", and an array decision answered for its missing `context`, not "is not an object";
- a text over 20,000 UTF-16 units refused even when it is fewer code points;
- a text of U+001C–U+001F or U+0085 alone taken, and one of U+FEFF alone refused.

**Held.**

- **The ticket's Verify:**
  - `python3 jev/h2o/test_serve.py` passes, 104 rows.
  - `python3 jev/test_contract.py` passes, 125 rows, in under two seconds. Every one of its differential's 68,953 bodies gets `jevRequestProblem`'s answer: 2,370 of the 3,000 drawn are refused, with 330 distinct answers; 245 of the grid's 417.
  - A message changed in `jev-contract.ts` alone fails `test-jev.ts`, which holds the TypeScript rule to the table. Changing the table then fails `test_contract.py` until `contract.py` matches.
  - No `def problem` is left in `jev/*/serve.py`; `test_contract.py` checks that each binds `contract.problem` instead.
  - The H2O tier's LaunchAgent restart is the maintainer's, after the merge (below).
- **test-jev** passes 116 rows, 3 skipped: the rows that read the Verdict model's files, which need `JEV_TEST_MODEL_DIR`. `bunx tsc --noEmit` in `jev/` passes too.
- **The decider module imports** in its own venv in 0.25 s with `d` and `INFO` unset, and its `problem` is `contract.problem`. Served before `load()`, its three routes answer 503.
- **`JS_SPACE` against Bun's `trim()`:** every character up to U+FFFF, and a reviewer's run to U+10FFFF; both strip the same 25. `str.strip()` differs from `trim()` at six: U+001C–U+001F, U+0085 and U+FEFF.
- **Mutants:** all 68 are killed, each by a failed row.
  - 59 are in `contract.py`, 4 in the H2O tier and 4 in the decider; the 68th changes a message in `jev-contract.ts` alone. The Python ones include:
    - **blanks:** `strip()` for a blank; U+0085, U+001D, U+00AD, U+0000, U+180E or U+200B taken as one; U+3000, U+1680, U+2029 or U+2005 left out;
    - **lengths:** in code points, for a text, a decision's `id` and an option's; in UTF-8 bytes, or an astral character counted three times; counted after the trim, or a lone surrogate counted as nothing;
    - **the old copies:** a null `model`, and a null `id`, read as absent; an array read as no object; each of the three old messages;
    - **bounds:** the batch bound one high, and the option bound one low; the batch message's count fixed at 65;
    - **what a message names:** `option 0` or `decision 0` written into any message that names one; a field naming the last decision or option, or option 0's id, where the first bad one is meant; a second site returning one message;
    - **order and types:** the checks run in another order, or the decisions read last first; a string or an object taken where a list is meant, or `true` for an id; a question taken for a proposition, or the reverse;
    - **ids and rules:** duplicates let through; ids, kinds or the tier's own id compared without case or spaces; a description's or a model's rule loosened; `MAX_BODY` or `CONTRACT` changed;
    - **the tiers:** either tier's loader looking one directory up first, or taking either of two that differ, and the H2O tier's loader not naming the two copies it refuses; either tier checking no request, or the decider asking and dropping the answer.
  - The harness runs Python with `-B`: under `-I` Python ignores `PYTHONDONTWRITEBYTECODE`, and a stale `.pyc` answered for the next mutant, whose source had the same size and was written in the same second.

**Review passes.**

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | No accepted long text held a non-ASCII character, so lengths in UTF-8 bytes passed: a context of 10,000 e-acutes would be refused | mutant | 3a6f2febc |
| 1 | No case held most of `trim()`'s set, a blank description, a description's or model's length, the tier's own id with spaces, or a message's later index | mutant | 3a6f2febc |
| 1 | The message check read an f-string of fields alone as met by any answer, and skipped a message it could not read | mutant | 3a6f2febc |
| 1 | The tiers' check looked for `contract.py` in each file's text, so a `problem` of the tier's own passed it | mutant | 3a6f2febc |
| 1 | The decider, started otherwise than by its own main, answered `/health` ok and every decide 500, with no model loaded | run-it | 3a6f2febc |
| 1 | The loader took a `contract.py` beside `serve.py` over a different one a directory up, without a word | cold-read | 3a6f2febc |
| 2 | Four messages had cases at decision 0 alone, so `decision 0` written into them passed | mutant | 3a6f2febc |
| 2 | The decider's own `_load_contract`, and whether either tier called `problem` at all, were held by no row | mutant | 3a6f2febc |
| 2 | `load()` set the model before its warm-up and info, so a route could answer in between | run-it | 3a6f2febc |
| 3 | The two option messages had cases at decision 0 alone, and the batch message's count only at 65, so either could be written in | mutant | 3a6f2febc |
| 3 | The tiers' row passed a tier that asked `problem` and dropped its answer, and the loader's row passed a refusal naming neither copy | mutant | 3a6f2febc |
| 3 | Three passes each found a message whose field the cases gave one value; a row now requires two values of every field, and found the duplicate message's option index at 1 alone | mutant | 3a6f2febc |
| 4 | A field could follow the wrong thing (the last decision, option 0's id), the order of two problems was held by no case, and types, case and the constants went untested; a seeded differential against `jevRequestProblem` now holds them | mutant | 3a6f2febc |
| 4 | The coverage row compared messages by text, so two sites returning one message covered each other | mutant | 3a6f2febc |
| 5 | The draw never made a long text padded with blanks, U+001D to U+001F, a lone surrogate or a long astral option id a body's first problem, so a length counted after the trim and four other changes passed; a built grid of every field and edge value, and a sweep of every BMP character as a context, now hold them | mutant | 3a6f2febc |

**Not taken.**

- **The H2O tier's restart** waits for the merge. The live LaunchAgent runs a lone copy, `~/.local/share/open-brain/h2o-tier/serve.py`, which is `jev/h2o/serve.py` as of `5715b0e0b`. Its plist comment says `0d9ee564`. Bringing it to this change means copying `jev/h2o/serve.py` and `jev/contract.py` into that directory together. That also brings in SMD-4369 PR 2's two later commits to `serve.py`, which move three checks into helpers (`is_probability`, `is_read`, `two_way_revision_check`) and reword one two-way refusal.
- **`jev/h2o/README.md`** is left as it is: SMD-4446's open pull requests edit it, and nothing in it describes the rule's copy.
- **Parsing still differs between the tiers,** as it did before this change. The Python tiers parse with `json.loads` and `serve.ts` with `JSON.parse`, so a body can mean two things:
  - NaN or Infinity;
  - a body in UTF-16 or UTF-32;
  - invalid UTF-8 inside a string;
  - surrogates encoded as CESU-8;
  - an integer of over 4,300 digits;
  - nesting deeper than Python's limit.

  For each, one parser takes what the other refuses. The rule this change shares reads what the parse gives.
- **The decider answers 500 for an option id it cannot encode,** a lone surrogate, which the rule lets through as TypeScript's does. The H2O tier answers 422 and `serve.ts` 200. It was so before this change.
- **SMD-2265's** hardening of `jev/decider/serve.py` is its own; this lands before it, as the ticket asks. It may also take one older difference: the decider asks a choice's `proposition`, when one is sent beside its `question`, where TypeScript reads only the question.
