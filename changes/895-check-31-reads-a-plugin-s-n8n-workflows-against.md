# 895. Check 31 reads a plugin's n8n workflows against the record's eleven rules, from one module provisioning is to read too: the first of two PRs (SMD-5502)

**Why.** Under the run path (`docs/brain-coordinator.md`, SMD-3477) a plugin's operation may be an n8n workflow the brain's coordinator runs. The network does not bound such a workflow: n8n shares `egress` with the model servers. The record bounds it by rules read from its JSON, eleven of them ("What n8n runs with"), which the checker and provisioning are both to apply. Check 31 refused any file in a plugin's directory but TypeScript, migrations, a README and metadata, so no workflow could be added and no rule was written down as code.

**What it adds.**

- **`deploy/orchestration/workflow-rules.ts`,** the rules as one pure module that imports nothing:
  - `workflowProblems(workflow, facts)` gives each problem with its rule's number, where it is and what it is. `facts` is what the manifest says: the plugin, whether the declaration is idempotent, its deadline, and the outside credentials declared with the host each is pinned to.
  - `workflowSetProblems` refuses two files that take one trigger path or one name.
  - `problemText` and `leastFacts` give the checker, and provisioning once it reads the rules, one wording and one reading of a file no manifest names.
  - `PASSING_TEXT` is a passing workflow written out, and `LISTED` the twelve lists the README's table tells.
- **Check 31** admits `plugins/<name>/workflows/<name>.json` as a regular file, reads each against the rules, runs the module's planted cases, and holds the README's table of lists to the module's, entry for entry.
- **The planted cases,** 330 of them: 50 that must pass and 280 that must break. A breaking case must break exactly the rules it names and draw one problem for each, or the number it gives (6 do); in 272 of them one problem must hold words the case gives. Every rule has a case that breaks it alone. The ticket's named cases are among them.
- **The pages:** `plugins/README.md` gains "A plugin's workflows", with a table of what a file may hold, two commands (one prints a passing file, one reads a file against the rules) and what a reviewer must still read by hand. `docs/brain-coordinator.md`, `CONTRIBUTING.md` and `CLAUDE.md` say check 31 reads workflows, and the first gains what was measured of n8n's event log.

**Decided by the maintainer, 2026-12-23.** In each of three review passes an expression got past rule 4, the last time a bare `valueOf()`, which hands an expression n8n's whole data object. Asked how the rule should hold expressions, with three ways put (each part one data reference and no JavaScript, which the author recommended; the text read kept as best effort with the hole written down; a lexer that holds every free name to a list, so JavaScript stays allowed), the maintainer chose the lexer.

**How a rule is read where the record leaves it open.** Each is the author's reading, not put to the maintainer, but for the choice of a lexer above:

- **Names in a workflow file.** A credential is named by its entry's `id`: `ob1trigger` for the trigger key's and `ob1run:<plugin>` for a plugin's `run` key's, both header credentials. No declared credential's id begins `ob1`. The handle is the trigger's body field `handle`, and the fetch's one body field.
- **The fetch's route** is `/v1/run-input`, the REST core's `RUN_INPUT_PATH` (SMD-5497, merged into main while this branch was open, and into the branch with main). Check 31 fails if the rules' copy is another route than `server-portable/rest/app.ts` holds, or if that file holds the name in a line the check cannot read.
- **A workflow's name and its trigger's path** are under its plugin's (`<plugin>: …`, `<plugin>/…`), since provisioning replaces a workflow by name and n8n serves a path from one. The path's form is from SMD-3477's comment of 2026-12-21.
- **Rule 9's allowlist** is ten node types: the Webhook trigger, the HTTP Request node, and Edit Fields, If, Switch, Filter, No Operation, Split Out, Aggregate and Limit. A search of each one's source in n8n 2.40.6 found none of the last eight that runs code of the workflow's or makes a file.
- **Versions.** The rules read the Webhook trigger at version 2 and the HTTP Request node at 4.2 alone, the versions the round-trip kit runs. n8n 2.40.6's default for a new node is 2.1 and 4.5, so a file from its editor is refused until the rules read those.
- **An outside host** (rules 8, 10) is one name with a dot, whose last part is two or more letters or begins `xn--`, reached over https on port 443.
- **Rule 4,** as a lexer. A part's code is read as tokens: strings whole, and a template literal, a comment (`<!--` and `-->` among them: n8n read the first, and the second at a line's start, as one's start), a pattern between slashes, a line separator anywhere, a `#`, a backslash or a character that is not printable ASCII outside a string each refused, since telling them from code takes more than tokens. A backslash before a part's `{{` is refused too: n8n reads that `{{` as text and begins the part at the next one. A name that stands neither after a dot nor as an object's key is on one of three lists (eleven `$` names, eight words and eighteen globals, thirteen parameter names) or is the `$` of `$('A node's name')` for a node that is not the trigger. An arrow function's parameters are a fixed list, each measured to be nothing on n8n's data object, so no reading of which arrow a name belongs to is needed.
- **Rule 5** takes in the HTTP Request node's `neverError`, so a workflow cannot read a refusal and go on.
- **Rule 10** has every HTTP Request node write `sendCredentialsOnCrossOriginRedirect` as false, since at 4.2 n8n sends a credential with a redirect to another origin unless it does (n8n's source).

**What it holds beside the eleven.** The author's additions:

- **Only the keys the rules read, at the places they read.** The file, a workflow's settings, a node, the trigger's parameters and an HTTP Request node's parameters, options and response options each hold a listed set of keys. That refuses pinned and static data, an error workflow, `availableInMCP`, a proxy, pagination, batching and unchecked certificates. What sits under an allowed key is not read unless a rule reads it.
- **In the file:** no disabled node, nodes of distinct names, connections on `main` alone, and a credential type that is written out and that the HTTP Request node knows.
- **What the manifest says** is read as the file is: a plugin's name that is one, a deadline that is a length of time, an `idempotent` that is `true`, and credentials that are a list with no id twice.

**Where this stops short of the ticket.**

- **Provisioning is PR 2:** the ticket's Work items 3 to 5 and its Verify line "Provisioning refuses each of the same four".
- **A real file is read as the declaration that says least.** No manifest can name a workflow's declaration until the `workflow` kind exists (SMD-5503). Until then a file may not retry or call an outside service, and its execution timeout is held to be set, not to a deadline: `executionTimeout` of a thousand million seconds passes.

**Held.**

- **The planted cases:** 330 run, 0 failures, with the written-out file, four texts that are no workflow, five facts that are none, three readings under the least facts, nineteen file names, and nine sets of files.
- **Mutants, in copies outside the repo,** each run in a process of its own and killed when the cases report a failure:
  - 73 of 73 `say(` calls silenced in turn;
  - of 277 operators swapped in turn between `outsideHostProblem` and the planted cases (`!==` and `===` for each other, `&&` and `||` for each other, `>` to `>=`, `>=` to `>`, `<=` to `<`, `<` to `<=`, `??` to `&&`), 268 killed by the cases' report and 3 by a run that never ended (the lexer's loops); the 6 that stand change no verdict (four read one place past a text's end, one tests for a space that an earlier line has already skipped, one is said by the check beside it);
  - 189 of 189 picked ones: 51 constants misspelled, patterns loosened and checks removed, and each of the 138 entries of the module's lists dropped (the 134 the README's table tells and the four of `OPERATOR_WORDS`). The 51 are a list kept with the reviewers' files, not in the repository;
  - 28 of 28 one-edit ones: nine that take out or blunt a check added after the third pass (six by the commit after the first tidy, one by the fourth pass, two by the fifth), the ten the first tidy's reader found standing, and nine from the second tidy's reader, eight of which stood until that tidy's cases. Of the first ten, the last, a number's point left out of the number, stood until the fifth pass gave it a case: with the point gone, `1. valueOf()` passed.
- **The README's table against the lists:** with an entry taken from one row, one added to another and a row of its own added, the checker failed three times, naming each. Its reader is probed with twelve pages, eleven of which must fail.
- **n8n's own source,** read in the 2.40.6 image: the settings the rules read are spelled as its node definitions and engine spell them, and the `$` names are n8n's own: seven its data proxy gives, three its extended functions (`$ifEmpty`, `$max`, `$min`), and `$if` its extension syntax.
- **Runs in n8n 2.40.6,** on a scratch stack:
  - The passing workflow with no outside call was loaded through `provision()` and published. Its trigger answered 403 with no key and with a wrong one, 404 to a GET, and 500 "Error in workflow" with the key and a handle, the fetch being refused by a REST core that serves no such route. Calls in the first second after the publish were answered 404, "not registered". Loaded without a `webhookId`, it was served at its path all the same.
  - Expressions in a node two hops after the trigger, the trigger's request holding a marker. Of 19 spellings the lexer passes, 17 gave no marker and two failed their node. `$('Run')`, `$node` in three spellings, `$items`, `$item(0)`, `($)('R' + 'un')` and `valueOf()['\x24node']` each read the marker; the rules refuse all of them. The trigger's item holds its headers, the trigger key's among them.
  - Whole expression values, the tidy readers' finds. A backslash before a part's `{{`, in the first part and in a later one, `<!--` with U+2028 or U+2029 in the string after it, and `-->` at a line's start with a dot after it each read the marker, and the rules now refuse each. `<!--` with a dot and a plain new line failed its node. A backslash before `{{` inside a part's string, and `<`, `!` and `-` set apart by spaces, gave no marker and pass.
  - The fourth pass's candidates, none of which read the marker: the trigger's name with a space after it, in lower case and with a no-break space (each failed its node); eight shapes through n8n's extension stage, which splits, rewrites and joins an expression before the split that evaluation uses; a part that begins `#!`; and a spread or a name written straight on to a number (each failed its node).
  - Each of the thirteen parameter names read as `undefined` where no arrow gave it a value.
- **A reviewer's two oracles,** by its own count: n8n's two split functions written out again from their source and run on 16.1 million values, 3.9 million of which the rules pass, with no part read otherwise than n8n splits it; and the names the language really looks up, for 11.1 million codes the rules pass, with no name off the lists. Each oracle caught every mutant of the module it was given.
- **Check 31 on real files, by hand,** with files written into `plugins/` and removed after:
  - the passing workflow with no outside call: the checker passed;
  - with its outside call: refused once, under rule 8;
  - a planted Code node, a second file on the first's path and name, and `Bad_Name.json`: each refused;
  - a file made for another plugin and given the example's name and path: refused under the file's shape and rule 11, and by the set rule;
  - a link named as a workflow, and five files a plugin may not hold (a nested workflow, a `.json` beside the manifest and one under `migrations/`, a `.txt` and a `.JSON` under `workflows/`): each refused.
- `bun scripts/check-consistency.ts` passes, `tsc` over `scripts/` type-checks the module through the checker's import, and the planted cases pass in a Linux container as on the Mac.

**Not closed, and not the lint's to close.**

- **A node that fails on content can put it in n8n's event log file.** Measured: an Edit Fields number field given text, and an If comparing text strictly as a number, each failed with the text in `errorMessage`, what was read of the trigger's request included.
- **Redirects** (SMD-4142). At 4.2 the HTTP Request node follows them by default. Measured on 2.40.6: a redirect to another host of the stack was followed and its answer handed to the workflow, so an outside host could point a request inward; with the credential pinned to its host in n8n, n8n refused the redirect ("Domain not allowed"). The lint cannot see that pin, which is provisioning's to make (PR 2); until then nothing but an HTTP Request node's own `redirect` option stops a redirect.
- **What a brain call does.** Its route, method, body and headers are not read. A request that carries a `run` key and another key beside it is the REST core's to refuse (SMD-5501).
- **Code that reaches further than names.** The lexer reads names. n8n's own sandbox is what refuses a constructor chain; an expression that never ends was not tried.

**Not run.**

- **No run reached the REST core's fetch,** which SMD-5501 builds, so no run of the passing workflow got past the fetch.
- **A pipe named as a workflow.** Check 31's own read refuses it, but the checker hung all the same: another of its reads opens every file it walks. That is as it was before this change.

**Not taken.**

- The newer node versions, sticky notes, Merge, an HTTP Request node with no credential, and an outside service on a port other than 443: each is refused today, and the README says so.
- A loop of connections, `alwaysOutputData` and `executeOnce` pass: no rule is broken by them.
- Refused though the language would run them: `$json.in / 2` (a member named as an operator word, then a division) and a backslash before a Windows line end inside a string.
- Passed by the rules and refused by n8n's parser alone (run on 2.40.6): a name or a spread written straight on to a number, as `1valueOf()` and `1.5...valueOf()`, since the number token takes the letters and dots after it.
- Held by no check: the lists the README tells in sentences (the refused host endings, the two versions, the trigger's answers) against the code; the table reader's twelve probe pages by what each says, where they are held by how many fail; and that a credential declared twice is held to the later declaration's host.

**Left to other tickets.**

- **PR 2, from two reviewers' prototypes of it:** map a credential's id per plugin in the parsed workflow, never through the templates' text swap, and refuse an id it did not map; write n8n's own name for a credential; make and check the n8n credential's own pin (`allowedHttpRequestDomains`, `allowedDomains`), which is what "unpinned" and "pinned to ollama" mean there; unload a plugin's workflows when it is turned off, for which no rule gives a marker yet; take `run` as a brain scope for plugin workflows.
- **SMD-5503:** the manifest names each workflow's declaration, as text check 31 can read without loading the SDK, and gives its facts. A workflow no declaration names passes today, and `WorkflowFacts` cannot say two declarations for one file.
- **SMD-5501 and SMD-5504:** the fetch's body and answer, and the trigger's body and its key's header.
- **Filed from this work:** SMD-5675 (who mints and provisions each plugin's `run` key and the trigger key), SMD-5672 (n8n's event log), SMD-5674 (the checker's hang on a pipe in a plugin's directory) and SMD-5676 (the newer node versions).

**Tidied while the files were open,** twice. After the third pass, three readers by slice left 35 items, all taken: comments in the module and the checker that an earlier pass's rule still stood in or that said less than the code under them, and sentences of the README, the design page and this record that were too wide or took two readings. After the fifth, two readers left 21 more, all taken: comments and sentences that the commits since the first tidy had made untrue or left one pass old. No code changed either time: each code file transpiles, comments dropped, to the text it had.

**Review passes.**

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 1 | Sort was on the allowlist, and its Code type runs JavaScript | cold-read | off the list, barred by name |
| 1 | Stop and Error's message, with what an expression read, is written to n8n's event log | run-it | barred by name |
| 1 | `neverError` passed a refused call on, and a hand-built retry loop passed | run-it | refused on every HTTP Request node, rule 5 |
| 1 | Batching, unchecked certificates, `availableInMCP` and any setting not named passed | run-it | each part holds listed keys alone |
| 1 | The handle could travel in a header or the query as well | run-it | the fetch's one expression is its body field |
| 1 | An address in hexadecimal and `<name>.dns.podman` passed as outside hosts | run-it | a last part of letters; more endings |
| 1 | A workflow's name was not held, and provisioning replaces by name | walkthrough | named under its plugin; no two of one name |
| 1 | The set rule, the wording and the least facts lived in the checker | walkthrough | moved into the module |
| 1 | Cases compared rule numbers alone: 108 of a reviewer's 203 mutants stood | mutant | cases hold a count and words |
| 1 | A link was followed and a pipe hung the new read | run-it | a regular file alone |
| 1, 2, 3 | Rule 4 was passed in each pass: by `$node?.Run`, by `$item(0)[…]`, then by a bare `valueOf()`, each read on n8n | run-it | every free name read by a lexer, the maintainer's choice |
| 1, 2 | The hold on the fetch's route could not fail, then read one spelling of its line | cold-read | probed; the name in a line it cannot read fails |
| 1, 2, 3 | Facts that are not what they claim passed or threw | run-it | read as unknown, each refused |
| 1, 2, 3 | Sentences false or too wide in each pass, and refusals that did not say how to mend the file | cold-read | mended |
| 2 | A node failing on content writes it to n8n's event log, whatever the lint bars | run-it | measured and said on the design page |
| 2 | Credentials are matched on `id`, and the page gave no passing file, no lists and no way to read one file | walkthrough | said; a written-out file, a table held to the lists, two commands |
| 2 | 23 swapped operators were killed only by a throw, and constants and list entries were held by nothing | mutant | a throw is reported; a written-out file; each entry named |
| 2 | A generic credential type n8n does not know sent the request with no credential | cold-read | the nine it knows |
| 3 | The table's guard read the whole README and kept the last row of a name, so a stale table passed | run-it | read in its section, one row a name, probed to fail |
| 3 | `sendCredentialsOnCrossOriginRedirect` left out sends at 4.2, and the refusal said to leave it out | cold-read | written as false on every HTTP Request node |
| 3 | A declared credential could take a template's id, and at load be bound to that template's unpinned key | walkthrough | no declared id begins `ob1` |
| 3 | "Write it `\x24`" turned a pattern's end anchor into a dollar sign | run-it | strings are read whole; a pattern is made with `RegExp` |
| 3 | The mutant counts could not be made again from the record's words | cold-read | the region, the swaps and the kinds of kill are said |
| tidy | A backslash before a part's `{{`, and `<!--` or `-->` with a line separator or a dot, hid code in what the lexer took for a string or a member's name: each read the trigger on n8n | run-it | each refused; U+2028 and U+2029 refused anywhere |
| tidy | Ten one-edit mutants of the lexer stood: no case held a quote of the other kind in a string, a name after a comma, or a later part | mutant | a case for each of nine; the tenth got its case in pass 5 |
| tidy | The swaps' list left one kind out and "138 entries" counted a list it did not name; two cases' names and two refusals said other than they do; five README sentences were false or too wide | cold-read | mended |
| 4 | A part that begins `#!` passed the rules, its first line a comment to some parsers; n8n's own parser refused it, and nothing was read | automated | `#` outside a string is refused |
| 4 | Two reviewers found no expression that passes the rules and reads the trigger: one by reading n8n's sources, one by two oracles and fuzzing | run-it | every candidate run on n8n; none read the marker |
| 5 | A declared outside host could answer with a redirect to a host of the stack, and the lint reads the written origin alone | run-it | measured: followed by default, refused by n8n where the credential is pinned; said, and the pin named as PR 2's |
| 5 | The one mutant left standing changed more than the record said: with it, `1. valueOf()` passed, and no case held a free name after a number's point | mutant | a case; none of that set stands |
| 5 | A refusal contradicted itself where a credential type is left out; a string's `}}`, the execution timeout's unit and a rule number were not on the page; three sentences said more of n8n than was measured | walkthrough | mended |
| tidy | Eight one-edit mutants of the checks added since the first tidy stood: a separator at a part's edge, a `#` with no `!`, `<!--` with no space, `-->` after a space, two backslashes, and two refusals' words | mutant | a case for each |
| tidy | The `-->` refusal still said what the page no longer did; the header's list of the file's shape, the record's word for PR 2's pin and three README sentences disagreed with the code or one another | cold-read | mended |
