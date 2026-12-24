# 746. The runner's PR body shows the user name as `<user>` (SMD-5247)

**What changed.**
- **`text.ts` `scrubUser`** replaces the runner's own user name with `<user>`:
  - in its own case, as tools print it, so the repository's owner in mixed case is left whole (its lowercase spelling, as in an image name, shows as `<user>-sgymd`);
  - wherever no letter or digit adjoins it, so `<user>-mbp.local` and `@<user>` are replaced too (SMD-5199's rule for the body: replacing too much costs nothing, too little names the maintainer);
  - passing over the runner's own placeholders (`PLACEHOLDERS`: `<run>`, `<user>`, …), and only those, so a second pass changes nothing and `<name>` is still replaced;
  - not for a name shorter than three characters (`USER_MIN`), which is an ordinary word.
- **In outside text only, before any cut:**
  - `publish.ts` (`scrubBody`, after the path scrub): the worker's commands, reports and words, and the suites' output tails;
  - `run.ts`: the review's words, before the runner frames them as findings (review pass 4);
  - `suites.ts` (`runSuites`, `installFailure`, `podmanProblem`) and `run.ts` `containerSuites`: git's, podman's and the containers' words, before the step's own cuts, as the paths already were.
- **Not in the runner's own words,** which a name that is an ordinary word would garble: the whole body (`runner`), a suite's note (`run`), a check's directory label (`clone`), the install script's marker (`install`), the suites step's reason, the framing of the findings (`review`). Those get the paths alone.
- **`PLACEHOLDERS`** lists the placeholders `scrubUser` passes over; a row holds that the scrubs write no other.
- **Not in the branch's own file and directory names** (review pass 3): the diff's stat and the CI-check files (`test`), where a check ran, the directories installed (`auth`). The pushed branch shows them anyway.
- **The name's way in:** `RunDeps.hostUser`, from `live-run.ts`'s `ExecCtx.user`, which `run.ts` uses on the review's words, `live.ts` hands to the body and `containerSuites` to the suites step.
- **`docs/agent-runner.md`** ("What the runner publishes") says what is replaced and what isn't.

**Why.** SMD-5199's review pass 3 found the name could still reach the public body bare, in `ls -l` or `whoami` output; that ticket's scope was paths.

**Not taken.**
- **The gate.** The base already holds the name in a test label and a handle, so the gate would fail an edit to those lines. A commit can still hold the name.
- **The name in another case** (review pass 2): matching it would garble the repository owner's name in every link; a model copies a login from tools as they print it.
- **A name of one or two characters** still shows: replacing it would garble ordinary words.
- **The branch's name,** from the ticket's title: GitHub shows it as the branch anyway.
- **A directory the worker made and named after the user,** where a check ran: it is a directory of the clone, kept with the branch's names.
- **A secret holding the name as a whole part** (review pass 3): the name pass runs before the scan, and `<user>` in such a token would break the scan's pattern. No tool the worker runs prints a credential built from the login.
- **A body kept by an older runner and retried by step 0** (review pass 1): none is kept, as for SMD-5199.
- **The ticket's word boundary** (no `_` or `-` either side): `-` adjoining the name would leave the host name that now shows as `<user>-mbp.local` whole, naming the maintainer. Case alone keeps the owner whole.
- **The maintainer's full name and email,** as `git log` prints them: they are the public repository's own history.
- **The Mac's host name** (review pass 4), which macOS builds from the owner's full name and `uname -a` or a prompt prints: another identifier than the login, filed as SMD-5270.
- **A name that is a tool's** (`bun`, `git`): it would show as `<user>` in every command. No such login is plausible.

**Held.**
- `publish-check.ts`:
  - `ls -l` and `whoami` in the report show `<user>`, and no row of the body holds the name;
  - the owner, in another case in a GitHub URL, is left whole;
  - a longer word holding the name is left whole, while a host name, a mention and a parenthesis are replaced;
  - a path holding the name is the path's placeholder;
  - a check's command and a suite's tail show `<user>`; a user named `test` leaves the CI-check files and the diff's stat as the branch names them;
  - a name the command's cap would cut is replaced first;
  - no name known replaces nothing;
  - a user named `run` leaves `<run>` whole and a suite not run as not run; `user` is `<user>` once; `runner` or `agent` leaves the runner's words and branch whole; `clone`, `auth` and `podman` leave a check's label, the directories installed and the step's reason whole;
  - the findings get the paths alone in the body, a user named `review` leaving their framing whole; every placeholder the scrubs write is in `PLACEHOLDERS`;
  - `scrubUser`: short names, `null` and `undefined`, a name's `.` and `+` taken as themselves, a placeholder passed over, `<name>` replaced, another case left, a second pass changing nothing.
- `run-check.ts`: in the suites step, a thrown error's, a reason's and a tail's name is `<user>`, before the cut where the cut would split it; a user named `step` leaves the step's words whole; the seam is handed the name, and its thrown error's name is `<user>`; an unparsed report's, an open finding's and an addressed finding's words have the name as `<user>`, the runner's framing whole for a user named `runner` or `review`; a user named `install` or `auth` leaves the install script's marker and its directory read whole; podman's words have the name as `<user>`, and a user named `machine` leaves the runner's words around them whole.
- `live-check.ts`: the body sent shows the deps' user name as `<user>`.
- `live-run-check.ts`: `runDepsFor`, now exported for it, hands on the context's user name and host paths. No row held SMD-5199's `hostPaths` there either.
- Twenty-nine mutants, each killed:
  - the scrub: none; any case; no bounds; the ticket's stricter bounds; no short-name guard; the name unescaped; any bracketed word passed over; placeholders not passed over;
  - the body: the name before the paths; no per-input pass; the whole-body pass put back; a suite's note, a check's directory, the directories installed, the step's reason, the CI-check files or the diff's stat given the name pass;
  - the wiring: `live.ts` passing no name; `runDepsFor` dropping it; the suites step's scrub, or `containerSuites`' own, without the name; `containerSuites` handing on none;
  - the suites step: the install marker read after the name pass; no name pass on the install's words or on podman's;
  - the findings: the review's words left without the name pass in `run.ts`, the addressed ones left without it, the body giving the findings the name pass; a placeholder missing from `PLACEHOLDERS`.
- Held by no row: `live-run.ts`'s suites seam handing the name to `podmanProblem`, since the seam finds and runs a real podman.

**Tidied while the files were open.** Comments and record sentences the four passes had overtaken (the name replaced "in each input", the installed directories as the runner's words, the findings in the body's name pass), "pass" for replacing kept apart from "passed over" for the placeholders, and the host name's ticket named.

**Review.**

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 1 | The name was replaced twice and over the placeholders: a user named `user` showed `<<user>>`, one named `run` turned `<run>` into `<<user>>` | cold-read | Placeholders are passed over, so a second pass changes nothing |
| 1 | The whole-body pass rewrote the runner's own words: a user named `runner` dropped "runner" from "The agent runner produced" | cold-read | No whole-body pass for the name; every input holding outside text has its own |
| 2 | The name pass reached the runner's own words in the inputs: a user named `run` turned a suite not run into one with no result | cold-read | Outside text only; a suite's note, a check's label, the directories installed and the step's reason get the paths alone |
| 2 | The suites step cut git's, podman's and the containers' words before the name was replaced, so a cut could leave a piece of it | cold-read | `suites.ts` and `containerSuites` replace it in their own scrub, before the cuts |
| 2 | Any lowercase word in brackets was passed over as a placeholder, so `<name>` showed | cold-read | Only the runner's own placeholders are passed over |
| 3 | The install script's marker got the name pass before it was read: a user named `install` lost the failing directory, one named `auth` showed `deploy/<user>` | cold-read | The marker is read with the paths alone replaced; the name pass goes on the rest |
| 3 | podman's own words, when it doesn't answer, kept the name | cold-read | `podmanProblem` gives them the name pass, not the runner's words around them |
| 3 | The diff's stat and the CI-check files got the name pass: a user named `test` showed files the reviewer can't find, which the pushed branch shows anyway | cold-read | The branch's own file and directory names get the paths alone |
| 4 | The findings got the name pass with the runner's framing in them: a user named `runner` or `review` garbled "which the runner couldn't read" and "the review's second read answered" | cold-read | `run.ts` gives the review's words the name pass before framing them; the body gives the findings the paths alone |
