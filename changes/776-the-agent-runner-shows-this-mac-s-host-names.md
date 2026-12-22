# 776. The agent runner shows this Mac's host names as `<host>` in its PR body, and its gate refuses a commit that adds one (SMD-5270)

**What changed.**

- **`text.ts`.**
  - `hostNameSpellings` turns what the system gives into the names to look for. It keeps the host name, its first label (without `.local`), the computer name and the local host name, each trimmed and once whatever its case, the longest first. It drops `localhost`, an address (a name with a colon, or only digits and dots) and anything shorter than three characters.
  - `scrubHostName` replaces them with `<host>`: in any case, wherever no letter or digit adjoins them, with the computer name's apostrophe matched straight, curly, or curly as JSON escapes it, and its spaces as a run of white space of at most 256 characters. It passes over the runner's placeholders, so a second pass changes nothing. `<host>` joins `PLACEHOLDERS`.
  - The user name (`scrubUser`, SMD-5247) is also matched after a JSON or terminal escape now, as the host's names are (`NAME_BEFORE`), folded in at the maintainer's word after review pass 2.
  - `hostNameIn` is the gate's test of the same match. `scrubNames` replaces the host's names, then the user name, so a host name holding the login shows as `<host>`, not `<user>-mbp`.
- **`live-run.ts`.** `hostNamesOf` reads the names once a run: `os.hostname()`, and `scutil --get ComputerName` and `LocalHostName` where scutil answers. They go into the run's context and from there into its deps (`RunDeps.hostNames`), beside `hostUser`.
- **The PR body.** The names are replaced wherever SMD-5247 replaces the user name, in the same outside text and before it:
  - the worker's commands, reports and words (`publish.ts` `scrubBody`);
  - the review's words, before the runner frames them (`run.ts`);
  - git's, podman's and the containers' words in the suites step, before its cuts (`suites.ts` `runSuites`, `installFailure`, `podmanProblem`, and the seam's throw in `run.ts`).
  The runner's own words and the branch's own file names are left alone.
- **The gate.** The host-path check now looks for the host's names too, in each commit's message, added lines and file names (`gate.ts` `checkHostPaths`). It skips a name the base already holds as a word of its own, in any case, in its files' text (`hostNamesToFind`, one `git grep -w` a name). A name held only inside longer words is still looked for. The base held none of this Mac's names in its files, its messages or its authors, so the gate looks for them, unlike the user name. A name the search can't answer for is looked for. The detail and the run's record name the place with `<host>`, never the name. The check is now called "no path or name of this host's in the commits or messages".
- **The briefs.** The worker's brief, the review's and the resumed worker's now say not to paste the host name into a commit, since the gate fails one that holds it.
- **Docs.** In `docs/agent-runner.md`, "The gate" has a bullet for the host's names, and the PR body section has a paragraph on `<host>`.
- **Tidied while the files were open.** After six review passes, three doc sentences the passes had layered read in order again, two comments name the boundary as it now stands, a test fixture sits beside its one row, and two comments are rewrapped.

**Why.** The repository is public. A worker's report quoting `uname -a`, `hostname`, a shell prompt or a tool's error would name the maintainer through the Mac's host name. SMD-5247's review pass 4 found this and left it, since that ticket covered the login only.

**Held.**

- The scripts typecheck passes, and so does every runner self-check.
- New rows check the following:
  - `publish-check`: a report's `uname -a`, `hostname`, prompt and computer name show `<host>`, and no row of the body holds any of the names. The same holds in another case and with the apostrophe straight; for a host name holding the login; in a check's command, a suite's tail and the resumed report; and for a name the command's cap would cut. The runner's own words and the diff's stat are left whole. The `text.ts` functions are checked one by one.
  - `run-check`: the review's words; a thrown error in the suites seam, which is handed the names; the step's throw, an install's failure, and a container's output replaced before the reason's and the tail's cuts; podman's words. A commit adding the host name fails the run's gate, and the record names the file and `<host>`, never the name.
  - `gate-check`: a message holding the host name; an added line holding a prompt or the computer name; another case and a straight apostrophe; a file named after the host. A longer word holding the name passes. A name the base holds is not looked for, and one it doesn't is. A search that can't answer looks.
  - `live-check`: the body sent shows `<host>`.
  - `live-run-check`: the deps carry the names, and `hostNamesOf` reads scutil's two names, or the host name alone where scutil doesn't answer.
  - `brief-check`, `bundle-check` and `run-check` check the briefs' new words.
- 51 mutants, each removing one piece, fail their self-checks:
  - in the body, and in the review's words: no names given (two);
  - in the suites step: no names for its words, the install's failure, podman, or the seam's throw, and the names not handed to the seam;
  - at the gate: no names given, the base not searched, a failed search read as held, the message or the lines not checked, a file's name shown raw, the test in one case;
  - in `text.ts`: one case only; the apostrophe as itself; the pattern unsorted; no first label; `localhost` or an address kept; no dedupe; no left or no right boundary; scutil's answer untrimmed; `<host>` not a placeholder; the user name before the host's;
  - in the wiring: the body, or the deps, not handed the names; no local host name read;
  - from review pass 1: the base searched for substrings, no JSON-escaped apostrophe, a space matched as itself, an IPv6 address kept;
  - from review pass 2: no escape's letter allowed before a name, git's `+` kept on the gate's lines, names looked for line by line, and the login without the escape's letter;
  - from review pass 3: no raw colour code before a name, no JSON-escaped one, a JSON-escaped line end not a space;
  - from review pass 4: the white-space run unbounded, colour codes alone (no other control sequence), no character-set choice, a run of spaces in the name kept apart;
  - from review pass 5: no JSON `\uXXXX` escape before a name, no intermediate bytes, no escape written as text, no one-letter escape, no 8-bit CSI, no line-size escape, the white-space run back at 64.

**Review passes.**

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 1 | The gate searched the base for a name anywhere, but looks in commits for it as a word of its own. A host named `Ian` is held in `median`, so it was dropped from the gate's list, and a commit adding `uname -n` output with `Ian` alone passed. | cold-read | The base is searched for whole words (`git grep -w`); a row with a name the base holds only inside a longer word fails without it. |
| 1 | The computer name was missed as a JSON encoder escapes its apostrophe, and with other white space between its words. | cold-read | Both spellings are matched; a row for each. |
| 1 | An IPv6 address with letters (`fe80::1`) was kept as a name. | cold-read | A name with a colon is dropped; a row for it. |
| 1 | A short host name that is a word (`dev`) is replaced in ordinary text, a path's `/dev/` among it. | cold-read | Kept, as the paths' rule is (replacing too much in the body costs nothing); the docs say so. |
| 2 | A name right after a JSON escape's letter (`\nExample-MacBook-Pro`, a prompt at a line's start in a JSON-encoded transcript) was missed in the body and at the gate: the letter counted as adjoining. | cold-read | A name may follow a backslash escape's letter (`text.ts` `NAME_BEFORE`); a row in the body and one at the gate. |
| 2 | The gate missed the computer name wrapped across two lines of a file: the lines it searched still began with git's `+`. | cold-read | Each file's added lines are searched together with the `+` taken off; a row fails without it. |
| 2 | The login (`scrubUser`, SMD-5247) had the same escape boundary: a login right after `\n` in JSON text showed. | cold-read | Folded in at the maintainer's word: the login shares the host names' boundary; a row fails without it. |
| 3 | A terminal colour code before a name (`ESC[01;32m<login>@<host>`, raw or JSON-escaped) hid it from the body and the gate: the code ends in a letter. | cold-read | `NAME_BEFORE` lets a name follow a colour code; rows in the body and at the gate, the gate's fixture holding the name after colour codes alone. |
| 3 | The computer name with a JSON-escaped line end between its words was missed. | cold-read | An escaped line end or tab counts as white space there; a row. |
| 3 | The base search (`git grep -w`) counts `_` as a letter and knows no escapes, where the commit search doesn't. | cold-read | Kept and said in the docs: a name the base holds only in such a spelling stays on the gate's list, so the gate refuses too much there, never too little. |
| 3 | The record named the boundary `HOST_BEFORE`, renamed `NAME_BEFORE` when the login took it. | cold-read | Renamed here. |
| 4 | Pass 3's white space between the computer name's words, `(?:\s\|\\[nrt])+`, met the regex engine's backtracking limit after the name's first word followed by about 921,600 white-space characters. The engine reads that as no match for the whole text, so a commit padding a file so, with the host name in a later file, passed the gate, and the PR body kept the name. | run-it | The run is at most 64 (`WHITE_RUN`), and a run of spaces in the name is one; rows in the body and at the gate (a million spaces; a file padded, then the name in a file after it) fail without it. |
| 4 | Other terminal control sequences before a name still hid it: `grep --color`'s `ESC[K`, bash's bracketed paste `ESC[?2004h`, `:` in a colour, `ESC(B`. | run-it | `NAME_BEFORE` takes a CSI sequence ending in a letter and a character-set choice, raw or JSON-escaped; a row. |
| 5 | A name after any other JSON `\uXXXX` escape (a curly quote, a dash), after a CSI with intermediate bytes (zsh's `ESC[2 q`), a one-letter or line-size escape (`ESC7`, `ESC#8`), the 8-bit CSI, or an escape written as text (`\033[1m`, `\e[1m`) was missed. Fuzzing 1 to 8 MB of noise before a name found no whole-text miss, the slowest 132 ms. | run-it | `NAME_BEFORE` takes each, its CSI runs bounded (256 parameter, 16 intermediate bytes); a row, and a row for ordinary letters left whole. |
| 5 | The 64-character white-space bound missed the computer name across a wrapped line's deep indent. | run-it | The bound is 256; a row with a 255-space indent. |
| 5 | The gate's padding row sat a few hundred characters above the engine's limit, so an engine with a higher one would pass it with the bug back. | run-it | More line ends at the gate (950,000 since pass 6) and two million spaces in the body. |
| 6 | The gate row's padding file was over the gate's 1,000,000-byte file cap its comment said it was under; the docs said "ending in a letter" of escapes that may end in a digit (`ESC7`), and read as if the 8-bit CSI could be escaped; the Not taken list was split by blank lines and left out more than 16 intermediate bytes and other escape notations. | cold-read | 950,000 line ends, still past the limit (from about 700,000 in the gate's text); the words corrected; the list joined, with an entry for the notations not matched. |

**Not taken.**

- **A CSI sequence with more than 256 parameter bytes, or 16 intermediate ones, before a name.** The name right after it is missed; nothing else in the text is. No terminal writes one, and a worker set on hiding a name can glue a letter before it whatever the bound: the check is against accidents.
- **Escapes in other notations before a name**: `cat -v`'s caret `^[[01;32m`, a BEL (`\x07`, `\007`) ending a title before a prompt, Rust's `\u{1b}`, SS3 (`ESC O P`), and, for the login, whose match keeps its case, `\E[1m`. The 8-bit CSI is matched raw only, and a raw 0x9B byte in UTF-8 text decodes to U+FFFD, so that alternative rarely fires.
- **The Linear comment for a run that throws** carries the error's words with tokens masked but no path, login or host name replaced, as before this change. Linear is not public.
- **The computer name's no-break space JSON-escaped, or its apostrophe as an HTML entity** (`&rsquo;`), is not matched.
- **The computer name percent-encoded in a URL** (`%E2%80%99s%20`). A URL holding the computer name is rare, and matching every encoding would grow the pattern for little.
- **A base file whose path alone holds a name.** The base search reads files' text, not their paths, so such a name stays on the gate's list and an edit to that file fails the gate. The base holds no such path.
- **The owner's first name on its own.** It isn't one of the names the system gives, and replacing a first name everywhere would garble ordinary words.
- **The live read itself** (`ExecCtx.hostNames: hostNamesOf()`, and the suites seam handing the names to `podmanProblem`) runs only in a live run, where no self-check reaches. `hostNamesOf`'s reads are checked with fakes, and once on this machine, where it gives a list of names that the row doesn't print.
