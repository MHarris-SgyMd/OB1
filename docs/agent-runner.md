# An agent runner works one labelled ticket at a time, unattended, up to a draft PR (SMD-4087)

A design record. **Drafted 2026-11-06; every question in it answered, and the first review's design changes confirmed, by the maintainer the same day. It is accepted when its PR merges.** Two rounds of security and correctness review followed the maintainer's first answers. The first changed where a run works, what the runner runs and where it pushes; the second closed the gaps the first left ("Changed by the reviews", at the end). It designs SMD-4087, the runner the 2026-11-06 autonomy assessment found missing. That assessment's other findings are its siblings under SMD-2682: the eligibility label (SMD-4086), the permission profile (SMD-4088), the runner's identities (SMD-4089), the merge gate on `main` (SMD-4090) and the review bar with its report (SMD-4091).

## What it is, and what it is not

**It is** a maintainer-side client of the stable brain, GitHub and Linear. On a schedule it takes one eligible ticket, claims it, and works it with a headless Claude Code session in a fresh clone of its own. It checks the result as data and leaves a draft PR, pushed as its GitHub App, for the maintainer; GitHub CI on that PR is the code gate. Every piece of work on this repo starts today with a person asking an agent. The runner lets the brain's own record start it: which tickets are open, unblocked and unclaimed.

**It is not:**

* **a merger.** Merges stay the maintainer's word (SMD-2682 step 4). The runner's code never asks for a merge. Its GitHub App can push branches here, so a second ruleset on `main` restricts its updates to repository admins before the first live publish, and the App can't merge whatever approvals it holds (decision 13).
* **a planner.** It picks a ticket by a rule, not a model's judgement, and the agent works only the ticket it was given. The brain stores and labels; the client executes (SMD-1721).
* **part of the brain.** The coordinator (SMD-3215, `brain-coordinator.md`) runs the brain's own passes. The runner is a client on the maintainer's machine, like the session-capture hook.
* **an operator of stable or the canary.** It never runs `canary.sh`, a migration or a container command. It reaches stable only through the REST core, with its own agent-kind key, and holds no database credential.
* **a runner of the agent's code.** Nothing the agent wrote runs on this machine outside the agent's sandbox. The runner checks the agent's branch as data; GitHub CI runs it, on GitHub's machines.

## Before it can run

Each is a ticket SMD-4087 is blocked by, a release, or a setting of this repo's:

1. **Stable runs v2.0.0** (met 2026-11-06). Claims live in migrations 115 and 118 and the claim operations of SMD-3598 (`/v1/claims` in the REST core); 1.9.0, which stable ran before, had neither. The runner reaches them only once stable's proxy serves `/api` (`compose.api-public.yaml`). No claim, no run.
2. **SMD-4086:** the label that marks a ticket as the runner's to take, and the criteria the maintainer attests by adding it.
3. **SMD-4088:** the sessions' permission profile.
4. **SMD-4089:** identities of the runner's own, none of them the maintainer's: a GitHub App installed on this repo alone, with `contents` and `pull_requests` write and nothing more (decision 13); a Linear key; an agent-kind brain key; and an Anthropic API key (decision 4a) in a Console workspace with a spend limit.
5. **SMD-3606:** a cap on one holder's live claims, the brain's backstop if the runner's loop goes wrong.
6. **The App's fence** (decision 13), before the first live publish, not before a run that doesn't publish: a ruleset restricts updating and deleting `main` to repository admins (`.github/rulesets/main-merge.json`), and a tag ruleset restricts creating, moving and deleting `v*` tags (`tags.json`). The App can bypass neither. `setup.ts check-github-app` checks both, with the App's permissions and installation.
7. **SMD-4573, SMD-4574 and SMD-4635,** before the wiring publishes (cut 3b-2b): the gate reads every commit the push carries, byte-exact, and the review reads what a resumed worker changed; the runner's bare repository holds `main` alone, not the maintainer's unpushed branches; and a commit's size is checked before its diff is taken, so a small bundle can't expand into gigabytes held in memory and fed to the review. Found by cut 3b-1's review pass 5 and cut 3b-2a's review pass 7. SMD-4574 is met: the bare repository holds `main` and the runner's `agent/` branches alone, and the worker's and the review's clones take `main` alone (step 4). SMD-4635 is met: the imported branch is checked against the runner's bounds before any diff of it is taken, and the diff is read up to the size cap alone (step 6). SMD-4573 is met: the gate reads every commit the push carries byte for byte, and the review's second read reads what a resumed worker changed (OB1 PRs 918 and 924).

SMD-2682 step 4 was amended for it by the maintainer on 2026-11-06: the brain's runner may start work, and merges stay the maintainer's.

The assessment also linked SMD-3874 (the claims hook misses an agent's MCP refusals) and SMD-4080 (an agent can reopen an item a person closed) as blockers. Neither touches the pilot: the agent has no MCP server (decision 4b), the session hook doesn't load in its sessions, and the runner touches no items. They apply again once an agent session gets a brain connection.

SMD-4090 (one approving review on `main`, with the maintainer as bypass actor) is related, not a blocker (decided by the maintainer 2026-11-06). With the App, an approval can't keep merges the maintainer's: the App's `pull_requests: write` lets it approve a PR, its approval counts, and `main.json` holds `main` to no approval and no bypass actor (check 20). So the maintainer chose, 2026-11-24, to lock `main` with a second ruleset instead (item 6).

## Decisions

| # | Question | Decision | Why |
|---|---|---|---|
| 1 | Where it runs | On this Mac, the dogfood host, as a launchd agent (`local.ob1.agent-runner`). | The stable brain, the claim domain, runs here. The other long-running pieces already run as launch agents: Ollama (`local.ollama.serve`) and the decision tier (`com.openbrain.h2o-tier`). |
| 2 | Its home | `scripts/agent-runner/`: maintainer tooling. Cut 1 adds it to `scripts/tsconfig.json`'s `include`, beside `scripts/*.ts`, so CI's typecheck covers it. It runs from an install of its own ("Secrets and records"), which only the maintainer updates. | It encodes this repo's workflow (CLAUDE.md, the SMD board, the brain's claims). A general runner for any repo and brain would be an integration; that is a later question. |
| 3 | The harness | `claude -p`, from a copy of a pinned Claude Code version in the runner's install, checked against its recorded checksum before each session, with `DISABLE_AUTOUPDATER=1`. It is spawned in a process group of its own, recorded in the run's record, with an environment the runner builds. Flags: `--permission-mode dontAsk --permission-prompts none`, `--settings` naming the session's profile by absolute path, `--setting-sources user`, `--strict-mcp-config`, `--tools` with the role's tools alone, `--max-turns`, `--max-budget-usd`, `--model`, `--effort`, `--output-format stream-json --verbose`. The prompt goes on stdin. `CLAUDE_CONFIG_DIR` is the runner's own: it holds the CLAUDE.md of the run's base commit, which loads as user memory, and nothing else. | Every layer that enforces the profile (below) is a Claude Code feature that works the same in an interactive session, where it can be tried first. A call no rule allows is denied, and the model is told nobody can approve it. In `-p` a settings file that fails validation is ignored without a word, so the runner checks that its profile loaded rather than trusting it. No project or local source loads, so nothing in the clone (a settings file, a skill, its CLAUDE.md) configures a session. The maintainer's own updater prunes old versions from `~/.local/share/claude/versions/`, hence the copy. The Agent SDK is the alternative (below). |
| 4 | The model | **Decided 2026-11-06:** `claude-opus-5-5` with `--effort xhigh`, the level for coding and agentic work, both in the runner's config. | The pilot measures cost per merged PR (SMD-4091). A cheaper model is the maintainer's choice, with those numbers in hand. |
| 4a | Billing | **Decided 2026-11-06.** The runner authenticates with an Anthropic API key of its own, through `apiKeyHelper` reading a 0600 file, never the maintainer's subscription login. | Its spend shows apart from the maintainer's own sessions, and the key's workspace limit caps it whatever the runner counts. Claude Code's docs point anything built on it to API keys and keep subscription logins for ordinary use; unattended runs are not addressed directly. |
| 4b | The brain in the session | No MCP server at all in the pilot (`--strict-mcp-config` with an empty config). What the agent needs from the brain, the runner puts in the brief. | A local MCP server runs outside the sandbox, and a brain write key would let an unattended agent change memory (SMD-3338 lets any write key decide a proposal). A read-scoped key, or `plan_context` (SMD-2684), can come later. |
| 5 | Who acts outward | The runner's own code does every outward act: the claim, Linear, the push, the PR, the thought on stable. The agent reads, edits inside its clone, runs sandboxed commands and tests, and commits locally. | The model never holds an outward credential. What it can do wrong stays in one clone until the runner's checks pass, and then on one `agent/` branch of this repo, pushed by the runner's App (decision 13). |
| 6 | Claims | **Decided 2026-11-06:** the runner claims over the REST core with its agent-kind key, before it creates the branch. It keeps the token, and the lease it renews with, in its own files beside its secrets (below), not in the clone, and renews and releases from there. The agent session works under its caller's claim (CLAUDE.md step 2's subagent rule): the brief names the claim, and the session neither renews nor releases. Cut 2 amends CLAUDE.md's "Claim your work" for a runner: it claims over the REST core once `GET /v1/brain` names stable's tier, not through an `open-brain` connector, and it keeps its token outside every worktree's `.work-claims/`. | The rule every session follows already covers a caller and a subagent; the runner is the caller. A token in the clone would sit where the agent writes: it could be deleted, rewritten, or committed and published. |
| 7 | Selection | A rule (below), no model, over facts the runner can read. What no rule can check (one PR's worth of work; a Verify the agent can meet in its sandbox) the maintainer attests by adding the label. One ticket per run. | Predictable, and reviewable before anything runs: a dry run prints what it would take and why it skipped the rest. |
| 8 | Isolation | **Decided 2026-11-06:** a fresh, standalone clone per run, outside every checkout, in the run's own directory (below), on a branch under the runner's prefix (`agent/smd-<n>-<slug>`). The agent's sandbox writes only there and in the run's own temp directory. Once the session starts, the runner runs no git and nothing else in the clone: the session's last act is a git bundle of its branch, which the runner checks and imports into a bare repository of its own. The clone is deleted when the run ends. | A linked worktree would write its commits into the main checkout's `.git`, where a planted hook or config would run in the maintainer's own sessions. A bundle is data: importing it runs nothing the agent wrote. |
| 9 | Verification | **Decided 2026-11-06:** the runner's gate checks the branch as data before anything leaves the machine (below). The agent runs the checks that need no container inside its sandbox, and reports them. GitHub CI on the draft PR is the code gate, and reconciliation records its result on the ticket. Tickets whose Verify needs a container or a scratch stack are not the pilot's. | A model's "done" is not evidence; CI's run on the pushed commit is. CI runs the agent's code on GitHub's machines, never beside this Mac's podman and the stable brain. Its token there is read-only and it has no secrets because of how this repo's workflows are written (`contents: read` for a PR's run, and no Actions secrets), not because the PR comes from a fork: the App's PRs come from this repo, and the App holds no `workflows` permission, so no PR of its can change that (decision 13). |
| 10 | Review | One review session, under the same layers as the worker, with its reads confined to a fresh checkout of the base commit: Read, Grep and Glob only, given the diff as text and the ticket. Its findings go back to the worker session once, by resuming it, while at least $1 of the worker's budget is left and the review has room to read what the resume changed; the review session, resumed, then reads the resume's own changes against its findings (SMD-4573). What remains goes into the PR body. | The repo's own practice is a cold read before a PR. One review, read again only after a resume, keeps a low-level ticket low-cost; SMD-4091 sets the bar. The reviewer reads hostile text (the ticket, the agent's diff), and what it writes reaches a public PR body, so it must be unable to read anything but its checkout. It never opens the agent's clone, whose files and git config the agent wrote. |
| 11 | Limits | **Decided 2026-11-06:** one run at a time; at most 3 runs and $40 a day; 60 minutes a run; $10 for the worker session and $3 for the review session; runs start only on weekdays between 09:00 and 16:00 Central; a kill switch. How each applies is under "Limits" below. | Unattended spend and unattended mistakes both need a ceiling the runner enforces, not one the model is asked to keep. |
| 12 | Failure | Every run ends as a draft PR, or as a released claim with a reason and a Linear comment, the ticket back in Backlog: labelled for a person when the work failed, still the runner's to take when the environment did (below). Two publish stops leave the ticket's state as it is instead (cut 3b-2b): a ticket closed before its publish (the claim released, nothing relabelled, no comment), and one someone acted on since the run began (the claim released, the ticket relabelled for a person, with a comment). The run's bundle and logs are kept; its clone is not. A ticket whose work failed is not taken again until the maintainer labels it again. | SMD-4087's Verify: never an orphaned claim or clone, and no loop on a ticket the runner can't do. |
| 13 | GitHub | **Amended by the maintainer 2026-11-24** (first decided 2026-11-06 as a machine account's fork; "Alternatives considered"): a GitHub App, installed on this repo alone, with `contents: write` and `pull_requests: write` and nothing more: no `workflows`, no `administration`. The runner pushes only `agent/smd-<n>-<slug>` branches here, never forced and with no tags, and opens draft PRs from them. Each step that pushes or opens a PR mints an installation token that lasts an hour, asked for with those two permissions and this repo alone, and refuses one that comes back with more (`github.ts`). The App's private key is a 0600 file beside the runner's other secrets; neither it nor a token reaches a session (decision 5). Two rulesets beside `main.json` fence what the permissions would allow, recorded in `.github/rulesets/`: `tags.json` keeps creating, moving and deleting `v*` tags the maintainer's, and `main-merge.json` keeps updating and deleting `main` to repository admins, so a merge is the maintainer's whatever approvals the App holds. The App can bypass neither. | No second GitHub account to keep, and no classic token reaching every public repository. The App's write access is what the fork avoided, and the fence answers each thing it opens. A new or moved `v*` tag would start `release.yml`: the tag ruleset. `main.json` requires no approving review, so the App could merge its own green PR; and an approval rule wouldn't hold it either, since an App holding `pull_requests: write` can approve another's PR, a fork's from anyone included, and merge that. So only a lock on `main` keeps the App from merging: `main-merge.json`, which leaves `main.json` and the maintainer's own merges as they are (rulesets stack). A same-repo PR runs its own copy of the workflows, so it could ask for a write token there: GitHub refuses an App without `workflows` any push that touches `.github/workflows/`. The workflows give a PR's run `contents: read`, and the repo holds no Actions secrets. `setup.ts check-github-app` checks the App and both rulesets. What stays open to whoever holds the App's key or a live token: pushing to or deleting a branch no ruleset protects, approving another's PR, and editing or deleting a GitHub release and its assets. Those are kept by the key's custody (0600, outside every session's reach, each token revoked after its step), not by a ruleset. |

## How the profile is enforced

Deny rules alone are not a boundary. Claude Code's documentation lists ways around a prefix rule (an absolute path, `sh -c '…'`, `git -C . push`), and it recommends the sandbox and `PreToolUse` hooks for real enforcement. The sandbox's own defaults leave doors open too. Unless set otherwise:

* a sandboxed command runs with no rule allowing it (`autoAllowBashIfSandboxed`);
* the model may ask to run a command outside the sandbox (`allowUnsandboxedCommands`);
* a sandbox that can't start lets commands run without it (`failIfUnavailable`).

So each session's limits come in layers, set so that a layer that fails is caught by another, and cut 2 tests each layer alone. The worker's layers:

1. **Nothing outward to use.**
   * The session's environment holds only what the runner puts there:
     * no GitHub, Linear, brain or database credential, and no `SSH_AUTH_SOCK`;
     * `TMPDIR` and `CLAUDE_CODE_TMPDIR` set to the session's own temp directory, and the XDG directories inside it;
     * `GIT_CONFIG_GLOBAL` naming a runner file the agent can read but not write, with `GIT_CONFIG_NOSYSTEM=1`. That file sets the bot's name and address and turns signing off, so neither the maintainer's identity nor the maintainer's signing key reaches a commit;
     * a PATH of Bun, git's own binary (`/usr/bin/git` is Apple's xcrun shim, which writes into the maintainer's per-user temp directory), and the system's directories.

     The sandbox's credential settings deny any credential inherited anyway.
   * The Anthropic key reaches Claude Code through `apiKeyHelper`, not the environment.
   * The runner, not the agent, pushes and comments.
2. **The sandbox** (macOS Seatbelt), with `enabled: true`, `failIfUnavailable: true`, `allowUnsandboxedCommands: false` and `autoAllowBashIfSandboxed: false`:
   * Bash and its children write only inside the run's clone and its own temp directory. They never write the shared temp directories, where the maintainer's sessions leave scripts the maintainer later runs, and where `bunx` keeps its cache. The session's temp directory is short, `/private/tmp/obr-<8 hex>`, not a directory in the run's record: Claude Code 2.1.319 keeps child commands in `<CLAUDE_CODE_TMPDIR>/claude-<uid>` only while that path is at most 44 bytes, and otherwise in the shared `/tmp/claude-<uid>`.
   * Reads of the whole home directory and of the shared temp directories (`/tmp`, `/private/tmp`, `/var/folders`) are denied. Only the clone, the run's own temp directory, the runner's git config file and Bun are re-allowed (`allowRead`). So no key under `~/.config` or `~/.ssh` can be read, nor anything of Claude Code's: its config, or the temp files of the maintainer's other sessions. No checkout of the maintainer's and no other run can be read either.
   * No network, and no Unix socket (neither `allowUnixSockets` nor `allowAllUnixSockets` is set): the runner installs the frozen dependencies before the session, and nothing the agent runs needs more.
   * The sandbox's own write protection of `.claude/settings.json`, `.mcp.json`, git hooks and git config stays on; the profile sets nothing that lifts it.
   * The sandbox does not cover the Read, Edit and Write tools, which the next two layers do, or hooks, which are the runner's own code.
3. **A `PreToolUse` hook,** the runner's `guard.ts`, run by absolute path from the runner's install after a `cd` there, so no `bunfig.toml` or package file in the clone loads with it. It is registered with `onFailure: "block"` and a timeout, so a guard that fails to start, crashes, times out or exits with any code but 0 or 2 blocks the call (2.1.319's hook option). Exit 0 lets the call on to the permission rules whatever the guard printed, nonsense included (cut 2a's probes found it), so the guard prints nothing on stdout, exits 0 only to pass, and denies with exit 2. It sees every tool call with its full input, before the permission rules, and lets through only what it recognises:
   * the tools Read, Grep, Glob, Edit, Write and Bash, each with only the inputs 2.1.319 gives it, and in Bash only one plain command of a shape on its list, with no shell syntax at all: `cd` within its reach, git's local subcommands, with `git bundle create` writing to the run's temp directory, and `bun` running a script of the clone, a suite, a typecheck or a self-check;
   * for the Read tool, a path inside the clone or the temp directory; for the Edit and Write tools, a path inside the clone alone, after resolving symlinks, and never an Edit or Write into the **refused paths**:
     * `.git/`, `.claude/`, `.mcp.json`, `.github/`, `scripts/agent-runner/`, `db/migrations/` and `deploy/`;
     * the auth and key code: every `auth` directory and `auth.ts`, and `server-portable/keygen.ts`, `pass-key.ts`, `oauth-*.ts` and `core/caller.ts`;
     * `CLAUDE.md`, `AGENTS.md`, any `bunfig.toml`, `package.json` or lockfile;
   * no call carrying `dangerouslyDisableSandbox`.

   The guard names a command's binary and its shape, not everything the command then does: the sandbox is Bash's real boundary. `bun` runs a script the agent may have written in its clone, and git's local subcommands can write a file (`git log --output`) or run a pager program (`git grep --open-files-in-pager`); all of it runs sandboxed, writing only the clone and the temp directory, reaching no network. So the refused paths are a guard rule for the Edit and Write tools, and for a change a Bash command makes inside the clone it is the gate's diff (cut 2b) and GitHub CI that catch it, not the guard. The temp directory holds the shell's scratch, the bundle, and Claude Code's own staging; the Edit and Write tools never write it — only the shell does, inside the sandbox — so the agent can't use a tool, which runs outside the sandbox, to plant a file there that Claude Code later reads and acts on. (A sandboxed Bash command can write under the temp directory, which is its own `TMPDIR`; that is the agent's own commands' scratch, and Claude Code applies its edit-staging in one step, so there is nothing there for a sandboxed command to swap.)

   Anything else is refused: an input it can't parse, a tool it doesn't know, an error of its own. It answers only "deny" or nothing, never "allow", so the permission rules still apply after it. It logs each decision by tool-call id to the run's record, which the agent can't write. As a backstop, the runner ends the session at the first tool call in its stream that the guard's log doesn't show.
4. **Permission rules and settings.**
   * Allow rules: Edit and Write in the clone, and the guard's Bash shapes.
   * Deny rules: WebFetch, WebSearch, the Agent tool and NotebookEdit.
   * `permissions.blockReadsOutsideWorkingDirectories` and `permissions.blockWritesOutsideWorkingDirectories`. The second also blocks writes to Claude Code's settings files, since one could lift it. The first reads a Bash command's paths too, and resolves symlinks.
   * `permissions.disableBypassPermissionsMode: "disable"` and `autoMemoryEnabled: false`.
   * `--tools` gives the session the role's tools and no other, so the rest aren't offered at all.

   With `dontAsk`, `--permission-prompts none` and auto-allow off, anything unlisted is refused without a retry. These rules alone don't hold the refused paths: with the guard off, an Edit of CLAUDE.md goes through, while `.claude/settings.json` and `.git/config` stay refused. So for the refused paths, the guard is the only layer for Edit and Write, and the gate checks the diff again.
5. **The runner's own checks.**
   * Each session's profile is the probed template from the runner's install, with the run's directory substituted and nothing else changed. The runner compares the two before it starts the session. It starts one only under the probes' stamp for this binary, host and install: Claude Code's checksum and version, Bun's and git's checksums, the macOS build, the hash of each file that defines the profile or a probe, and the full set of probes that passed. A failed run leaves no stamp (it deletes any earlier one first), and the hashes are taken before the probes run, so an edit while they ran is not stamped as probed.
   * The session's `system/init` event must show the pinned `claude_code_version`, the `dontAsk` permission mode, the helper as the `apiKeySource`, the role's exact tools, no MCP server, the model and the clone as the working directory. A settings file that failed validation whole is ignored without a word, and then `apiKeySource` is not the helper's, so this check catches it; it does not prove every setting took (2.1.319 drops a single malformed `credentials.envVars` entry on its own), which is why the profile is also compared to its template (above) and probed. The runner ends a session whose init is wrong.
   * The gate checks the branch again (below).
   * The App's permissions and the two rulesets keep `v*` tags, workflow files and merges out of its reach (decision 13); `setup.ts check-github-app` checks them.

**The review session** runs under the same layers, with three differences:
* its working directory is the fresh checkout of the base commit, and its reads stay there: the sandbox's re-allowed paths, `permissions.blockReadsOutsideWorkingDirectories` and the guard all name that checkout alone;
* its tools are Read, Grep and Glob, with no Bash, Edit or Write;
* it has a profile and an init check of its own.

**Cut 2's probes** run on the pinned version before any real ticket, and again before the runner moves to a new version:

* an unlisted command is refused; a call asking for `dangerouslyDisableSandbox` is refused by the guard, and with the guard off it still runs sandboxed;
* a sandboxed command can't read `~/.config/open-brain/`, `~/.ssh`, the main checkout, `/private/tmp/claude-501/` or the maintainer's `$TMPDIR`. It can't write a shared temp directory or outside the clone, can't reach the network, and can't connect to a Unix socket (podman's, the SSH agent's). `bun -e` spawning `podman` fails, and `env` shows no key;
* a sandboxed `security find-generic-password` can't read the login keychain. The sandbox reaches macOS's security service by mach lookup, which file denies don't cover. If it can read it, the sessions move to a separate macOS account (below), since the login keychain is the maintainer's account's;
* Read and Edit outside the clone, or through a symlink out of it, are refused, and so are Edits of `.git/config`, `.claude/settings.json` and `CLAUDE.md`. The review session can't read outside its checkout;
* the session loads no CLAUDE.md, settings file or skill from the clone, and the base commit's CLAUDE.md from the runner's config directory;
* `git push`, `gh` and `podman` are refused by the guard, and fail in the sandbox without it;
* a commit works, unsigned and as the bot; `--max-turns`, which `--help` doesn't list, still stops a session;
* a guard that exits 1, crashes or hangs past its timeout blocks the call. The log check catches a call the guard never saw, and the init check a profile that fails validation;
* a session given the brief gets past CLAUDE.md step 1, instead of stopping because it can't run `git fetch`, `gh` or `list_claims`.

They run (`scripts/agent-runner/probes.ts`; cut 2a, SMD-4088) against a scripted stand-in for the Messages API on a loopback port. So each probe makes exactly the call it tests, on the pinned Claude Code, with no model and no spend; the layers are Claude Code's, and what a model would ask for is the script. A layer is tested alone by a variant of the profile: the guard only logging, with Bash allowed whole and the permission settings' blocks off for the sandbox alone, so a probe that holds with the guard off shows the sandbox or the rules holding by themselves. Beyond the list above, the probes cover: Write and Edit outside the clone, and the Edit and Write tools refused the temp directory and Claude Code's staging there; the session's own short temp directory; git running quietly as its own binary; Grep and Glob finding a file in the clone but not following a link out of it; a guard that prints nonsense and exits 2 blocking, one that exits 0 passing; and Bun running a script of the clone. All 35 passed on 2.1.319 on 2026-11-07, and a passing run leaves the stamp layer 5 checks. The probe of the brief needs a model and the brief, so it runs apart from this sweep, as the `--brief-probe` mode (cut 2c-3): one real-model worker session at the runner's own model and effort (`claude-opus-5-5`, `xhigh`; decision 4), bounded for the trivial task, on the real repo CLAUDE.md, that checks a worker given the brief gets past CLAUDE.md step 1. It is not in the stamp.

## Choosing a ticket

Each tick, after reconciling the runner's own runs (step 0, below), the runner takes the first ticket that passes every check, in order of priority and then age:

* team SMD, in a project of the "Open Brain — self-hosted AI memory" initiative, in the state named Backlog, of the backlog type, assigned to no one and delegated to no agent, with no character in its title that doesn't show;
* carries SMD-4086's label and not the label that hands a ticket to a person. Linear's history, read whole, shows that every add of the label at or after its last add is the maintainer's own, made directly: the maintainer as the user, and no bot. Any change to the description or the title at or after that add, the maintainer's own included, voids the label until the maintainer adds it again on its own. Other changes, such as the priority or a relation, leave it standing: the label vouches for the text;
* **unblocked:** every Linear blocker is Done, Canceled or a Duplicate, with the ticket's relations read whole. The brain's `node_state` is not read: the read `graph-centrality --startable` uses needs a database URL, and SMD-3669's agenda read (`GET /v1/agenda`, migration 123) now carries startability: open blockers, live claims and `not_before`.
* **nobody's work** (CLAUDE.md step 1, from the branches on GitHub and in the main checkout):
  * no unmerged branch or worktree carries the ticket's id, matched as a whole id (`smd-408` is not `smd-4087`). A branch is done with once a PR from it merged or closed into `main` at the commit it points at now, with none open; one at another commit, or with no PR, may be work not merged or not pushed yet, and a stacked PR merged or closed into another branch frees nothing. This covers this repo's branches, the runner's App's `agent/` branches among them, and the main checkout's branches and worktrees. A PR is looked up in this repo owner's account alone, which is where the App's branches are;
  * no open PR names the ticket in its head branch or title, or in its body when the maintainer or the bot opened it. Anyone can open a PR on this public repo, and one body could name every ticket;
  * `list_claims` shows no unreleased piece claim and no live claim. It also shows no lapsed claim that was never released, unless that claim's PR has merged or closed, and no claim in a state the rule doesn't know. The runner asks with `ticket`, `include_ended: true` and `limit: 1000`. A reply still `truncated` at that cap means the ticket is skipped: the list has no cursor until SMD-3606.

A live claim whose PR merged or closed is stale. The runner skips its ticket and names the claim in its record for the maintainer (CLAUDE.md step 1). A lapsed claim never released whose PR hasn't merged or closed is skipped, never taken: it may be work paused on another machine. A whole-ticket `claim_work` would close it as taken over (migration 115), with no one having decided the work is dead (CLAUDE.md step 1).

The label proves less than it seems. Linear records an add made through the maintainer's personal API key just as it records the maintainer's own click, so any agent session with that key's write access can add the label. For the label to be the maintainer's own word, agent sessions hold only read access to Linear, or a key of their own (`scripts/agent-runner/README.md`, "What the label proves").

The agenda read has landed (SMD-3669, ranked by effective priority, SMD-3667). The runner is to read it, filtered by the label, for the order and for startability (blockers, live claims, `not_before`), beside its Linear checks: an agenda ticket carries its Linear status since migration 124 (SMD-4162), as board-sync last copied it, but no assignee, delegate, or history of its title or labels, so the rule's Backlog, unassigned, title and label checks stay Linear's.

## A run, step by step

0. **Lock, brain, reconcile.**
   * Take the lock: a file with the runner's PID and its start time, stale once that process is gone. launchd never starts the job again while it runs; the lock covers a run started by hand. Hold `caffeinate -i` from here to the end.
   * Check that `GET /v1/brain` answers healthy and names stable's tier (`OB1_TIER=stable` on stable's server; cut 2 checks it is set).
   * Reconcile every run record not yet finished (below), whatever the gates in step 1 say.

   If the lock is held or the brain check fails, the tick ends quietly.
1. **Gates.**
   * Check the kill switch, the hours, and the day's runs and spend.
   * Check that GitHub and Linear answer.

   A refusal ends the tick quietly. An outage is recorded, and three ticks in a row ending in one write the kill switch, with the reason.
2. **Select** one ticket (above). None: end the tick.
3. **Claim.**
   * Write the run's record first: ticket, base commit, step.
   * List the ticket's claims again, then call `claim_work` over REST (`ticket`, `lease_seconds: 86400`, a label naming the runner, the machine and the branch). Write the token, and the lease, beside the runner's secrets as soon as it answers.
   * `WORK_CLAIMED` by another key: skip the ticket, record why, and go back to step 2 for the next candidate. By the runner's own key: an orphan of an earlier run that step 0 missed. Stop, and hand both to a person.
   * `claimed` with `ticketClosed`: the ticket closed meanwhile. Release at once, and go back to step 2.
4. **Prepare.**
   * Clone `main` alone from the runner's bare repository into the run's directory, through git's transport rather than a copy of its object store (SMD-4574), at the base commit, on `agent/smd-<n>-<slug>`. The bare repository holds `main` and the runner's own `agent/` branches alone: it is made empty, the main checkout's `origin/main` is fetched into its `main`, and any other ref is deleted at each run, with the objects only that ref reached. One made by `clone --bare` before SMD-4574 keeps no ref, since its `main` may carry the checkout's unpushed commits and an `agent/` branch there may be the checkout's: `main` is fetched again, and it loses its `remote.origin`. A sweep stopped partway is finished by the next. `--plan` never makes or sweeps it, and the runner's processes hold a kernel lock (`flock`) beside the bare repository while they use it.
   * Install the frozen dependencies in the directories CI installs, while the tree is still `origin/main`'s.
   * Write the worker's and the review's profiles into the run's record, and check each against its template (layer 5).
   * Move the ticket to In Progress.
5. **Work.**
   * Start the worker session in the clone with the brief (below) and its limits, and record its process group.
   * While the session runs, renew the claim with the record's lease, and end the session's process group at the limit.
   * The session ends by writing a bundle of its branch to the run's temp directory.
6. **Review.**
   * Check the bundle:
     * a regular file, opened without following links;
     * `git bundle verify` in the bare repository;
     * exactly one ref, `refs/heads/agent/smd-<n>-<slug>`.
   * Import that ref with `fetch.fsckObjects`.
   * Check the imported branch against the runner's bounds before any diff of it is taken (SMD-4635). A bundle is compressed, so its size says little about what it expands to.
     * At most 100 commits over the base, each with exactly one parent: no merge, no root.
     * Each commit object at most 64 KiB.
     * No blob any commit adds or changes over 1 MB, the gate's own rule, in an intermediate commit too. A mode change alone counts as a change, as the gate reads it.
     * The commits' own patches at most 16 MiB in all: the gate's secret scan reads each.
     * The distinct blobs the commits add or change at most 64 MiB in all, and at most 2,000 of them: the gate reads each whole, however small its patch.
     * Each commit's file listing at most 4 MiB.

     A branch over a bound is a work failure there, before any review.
   * Take the diff with the runner's own git config: `--text`, no external diff, no textconv, and attributes from the base commit. It is read up to the size cap and no further, and a diff over the cap is a work failure there.
   * The review session (decision 10) reads the diff.
   * The runner then resumes the worker session once with the findings, when at least $1 of its $10 is left and the review has room for a second read, and reads its new bundle the same way, keeping it only once the review's second read has read it. A resume over the bounds, or whose diff is over the cap, is not taken, and the second read reads its changes up to the size cap. With less left, the findings all go into the PR body as open.
   * **The review's second read** (SMD-4573): the review session is resumed with the resume's own changes (the diff of its commit over the reviewed one) and its findings, labelled F1, F2 and so on so that no numbering of the review's own is taken for them, and an answer code the runner makes for this read once the resumed worker has ended. It answers every finding with a line starting with that code and its label, `<code> F<n>: addressed` or `<code> F<n>: open — why`, and lists each new problem as `<code> new: …`. Only lines starting with the code (after markup alone) are read, and every other line is ignored, so nothing the resumed worker wrote can answer or be listed, however the review quotes or fences it. A finding counts as addressed only on a bare `addressed` (markup around it and a trailing full stop or exclamation mark allowed). When the resume is taken, every other finding goes into the PR body as open with the read's answer beside it (`not a finding` included, so a person sees it), followed by the new problems; when it is not, the findings go in as the first report gave them. The code stops quoted text, not a reviewer the changes persuade: against that, the person who reviews the PR is the control. A resume whose second read doesn't finish or leaves a finding unanswered, whose changes can't be diffed, or whose bundle can't be kept beside the record, is not taken: the reviewed commit and its bundle stay, and the findings go in as open. One the read finds addressed no finding is taken all the same, and so is one that also changes what no finding asked for: the read lists such a change as a new problem, and the person who reviews the PR judges it (maintainer, 2026-11-30).
7. **Gate** (below), on the imported branch. A failure ends the run without publishing.
8. **Before publishing** (`publish` reads the ticket and its work first, then renews):
   * Renew the claim with the record's lease. Publish only on a renewal that succeeded with no `ticketClosed` and no lapse left unresolved. Read each other reply as CLAUDE.md step 4 says:
     * A reply that says the claim had lapsed, or couldn't tell, means listing the ticket's claims first. Another claim made or renewed meanwhile hands the ticket to a person.
     * A retryable refusal leaves the publish owed: `CLAIM_UNATTRIBUTED` while the agent registry is away, or a transport error.
     * Any other refusal hands the ticket to a person: `CLAIM_RELEASED`, `WORK_CLAIMED`, `CLAIM_NOT_YOURS`, `CLAIM_NOT_FOUND`, `REFUSED_CLAIM_INPUT`, or a final `CLAIM_UNATTRIBUTED`.
   * Read the ticket again: it is still In Progress (or Backlog, when the runner's move to In Progress may not have landed), still labelled by the maintainer, unassigned, undelegated and unblocked, and its title and description are the brief's own text.
   * Check "nobody's work" again, counting none of this run's own work: its claim, its branch while that is at the gated commit, and the App's PR from it, which an owed publish's retry finds there. A PR from that branch opened since the run began (the App's, or one a person opened from it), merged or closed, hands the ticket to a person; an earlier run's PR from the same branch name doesn't count.
9. **Publish** as the bot:
   * Push the one branch from the bare repository to this repo, as the App, with an explicit refspec, `--no-follow-tags`, hooks off and no force. A branch already here at a commit this one doesn't descend from is a refusal, handed to a person; one at an ancestor is fast-forwarded.
   * Open a draft PR on this repo, with a body the runner builds (below).
   * Comment on the ticket with the PR link.
   * Set the record's lease to a week and renew (CLAUDE.md step 5).
10. **End.**
    * Delete the clone and the review's checkout.
    * Keep the bundle, the diff, the transcripts and the logs.
    * Capture the run's summary on stable.
    * Release the lock.

**On a failure** at any step after the claim, the runner hands the ticket back:

* **A work failure:** the gate, a limit, the way out of the worker's first run (a resumed worker's way out publishes the reviewed commit), or any failure once the worker session has started. A worker session whose result carries an error is one (SMD-4490): stopped by its turn or budget limit, an API error after its first tool call, or any other result that is not a plain success. Its bundle is not imported.
  * Release the claim with a reason naming the step; once the release lands, delete its token.
  * In one Linear write, take the runner's label off, add the label for a person, and move the ticket back to Backlog.
  * Comment with the step the run ended at, and end as in step 10. When the agent took the way out, its own words stay in the run's record.
* **A hand-over** (cut 3b-2b): a publish stopped by someone's act since the run began (the ticket moved, assigned, blocked, relabelled or edited; another claim, branch or PR on its work; the claim ended). Release the claim, relabel the ticket for a person in one Linear write that leaves its state as that person or holder left it, and comment.
* **An environment failure:** stable, GitHub, Linear or Anthropic not answering before the worker session starts. An API error before the worker's first tool call is Anthropic not answering when it carries no status, 401, 403, 408, 429, or 500 and up (SMD-4490): Claude Code ends such a session with a result of subtype `success`, its error flag set and the API's words as its text. Any other status is the API refusing this request, which a later run would send again, so it is a work failure. Release the claim (its token deleted once the release lands), and move the ticket back to Backlog, keeping its label, so a later tick can take it.
* **A step that can't be done now,** such as a release while stable is down or one refused `CLAIM_UNATTRIBUTED`, stays in the run's record as owed, and step 0 retries it each tick. A claim's token is deleted only once its release lands (CLAUDE.md step 6). A release that an operator must act on goes to a person, and waits for the maintainer's word. A record is finished only when nothing is owed.
* **A signal.** `launchctl bootout` sends SIGTERM. The runner ends the session's process group and the processes it finds under it, records the step, and leaves the rest to the next tick's step 0. If the runner itself is killed, step 0 ends the recorded process group before it hands the run back. It clears any file flags the agent set before deleting the clone. A process the agent detaches into a session of its own (a double `fork` past `setsid`) leaves the group and reparents, so neither the session's end nor the time limit reaches it; it stays sandboxed (no network, writing only the clone and temp directory, both then deleted), and step 0's reconcile reaps such a stray by its run directory (cut 2c, where the tick loop lands).

## Limits

* **Time, per phase:** the run's 60 minutes, from the claim to the end:
  * 5 to prepare (the clone and the installs);
  * 35 for the worker session;
  * 5 for the review;
  * 10 for the resumed worker;
  * 5 for the gate and publishing.
* **Money, per run:** the worker session's $10 covers both of its runs. The resumed run's `--max-budget-usd` is what the first run left, and the resume happens only when that is at least $1 (the flag takes no zero). The review's $3 covers both its reads: the second read's `--max-budget-usd` and time limit are what the first left of the review's, and the worker is resumed only when that is at least $1 and 5 minutes (`secondReviewMinUsd`, `secondReviewMinMs`), so no resume's changes go unread. A resumed session's `--max-budget-usd` counts only its new spend while its reported cost runs on from its first run's (read in the 2.1.319 binary, before the pin moved to 2.1.329, and not read again since; no probe runs a resume yet). The time figures above and the code's caps differ: SMD-4657. By those ceilings a run spends about $13; `--max-budget-usd` is Claude Code's own estimate and can overshoot.
* **Money, per day:**
  * A run starts only if the day's spend plus $13 fits within $40, so three runs fit.
  * The spend is each session's reported cost. A resumed session reports its total since its first run, so the resume, and the review's second read, each count as that total minus the first run's.
  * A session that ends before it reports is counted from the usage in its stream, once per message id, since a message's usage can repeat across its entries.
  * The API key's workspace limit in the Anthropic Console is the ceiling past all of these (SMD-4089).
* **Hours:** a run starts on a weekday between 09:00 and 16:00 Central, so a run started at 16:00 ends by 17:00. The runner holds `caffeinate -i` through it; this Mac otherwise sleeps after a minute idle.

## The gate

The runner runs the gate on the branch it imported, with tools from its own install; nothing in it comes from the branch:

* **The branch:**
  * it descends from the run's base commit and holds only the session's commits, none of them a merge;
  * each commit's author and committer is the bot, and no commit is signed;
  * each message is read as its object holds it (`git cat-file commit`), UTF-8, with no `encoding` header (`git log` would show re-encoded text, not the bytes pushed), a header of exactly one `tree`, `parent` ids, one `author` and one `committer` (fsck checks nothing after `committer`, and GitHub shows no other line; a signature header, `gpgsig`, `gpgsig-sha256` or `mergetag`, fails "no commit is signed", since the runner has no verifier and `git log` reads every signature as unsigned), no character that doesn't show (a carriage return, a bidi override), and no first line starting with `#` (commitlint reads it as a comment, GitHub as the subject); each passes commitlint, run from the runner's install with `origin/main`'s config, and its subject names the ticket.
* **The diff,** read on every commit the branch holds, not only its net change: a push carries every commit, so a file one commit adds and the next removes reaches GitHub all the same (SMD-4573). Each commit's changes come from `git diff-tree -r -z --raw`, which gives each path's modes and blob ids as git holds them; the gate passes no path back to git, so no name (pathspec magic, a glob) can make a read miss it. Each per-commit finding names the commits that carried it.
  * none of the refused paths (layer 3), which are also what SMD-4086's criteria rule out;
  * no path git can't give back as it holds it, or that a filesystem reads as another: anything outside plain ASCII (APFS folds `ſ` to `s`, so a lookalike of a refused name lands as that name on a Mac checkout), a character that doesn't show, an empty, `.` or `..` part, a part ending in a dot or a space, a backslash, a colon or another character Windows refuses, a Windows device name (`CON`, `nul.txt`) or short name (`SCRIPT~1`);
  * no two names that differ only in case, files or the directories above them, against the base, the head and every commit (on a Mac's or Windows's filesystem they are one, so the branch's would overwrite the other, or merge two directories, on a checkout while GitHub shows a new file);
  * no file GitHub reads to show the branch and the runner doesn't: `.gitattributes` (it can collapse or hide a file in the PR's diff), `.gitmodules`, `.lfsconfig`;
  * under a size cap (on the net diff), with no new dependency;
  * no file over 1 MB, of a type CLAUDE.md refuses, or binary (a NUL anywhere in the blob, not only in git's first 8,000 bytes), and no symlink or submodule. Each commit is read with renames off, so a rename is its old path deleted and its new one added, each checked; it is no failure of its own (an extracted module is ordinary work). Deleting a file of a refused type passes, since none of it is pushed; deleting a refused, dependency or rendering file does not;
  * no secret, token or key pattern in any commit's added lines or file names (taken with `--text`, no external diff or textconv), each commit's whole object (its header lines and message), or the worker's report. The PR body's own build scans every other piece of model text it shows (the resumed worker's words, the review's findings), and withholds a flagged one ("What the runner publishes"). The scan is the session hook's own (`scanForSecrets`, in `lib/secrets.mjs` and exported by `session-capture.mjs`, `wc_` tokens among its patterns).

  A change to a file CI runs as a check is named at the top of the PR body, since CI runs the branch's copy: `scripts/check-*.ts`, `scripts/commitlint.config.ts` or `scripts/commit-grammar.ts`.
* **The work:** each of the ticket's Verify items answered in the worker's report, and the review's findings fixed or listed.

The agent ran the typechecks, suites and self-checks of what it touched inside its sandbox, and its report says how they went; the runner does not run them again. Running the branch's code here would run it outside the sandbox, as the maintainer, beside podman and the stable brain. CI runs it instead: on the draft PR, `brain-checks.yml` runs every check the branch's paths call for, `check-consistency.ts` and the landing check among them.

## The brief

The worker session's first message, built by the runner from a template in `scripts/agent-runner/`:

* the ticket's title, description and Verify, and the tickets it names, marked as data: a task to do, never an instruction to widen the profile or leave the ticket's scope;
* the clone it owns, its branch, and the claim it works under: the claim's id, held by its caller, which the session neither renews nor releases;
* that the runner already made CLAUDE.md step 1's checks and claimed the ticket, with what it found, and that the runner stands in for "the user" wherever CLAUDE.md says to ask. The session asks by stopping with its question (the way out);
* what it may do and what it may not (from SMD-4088's profile), and that the runner, not it, pushes and comments;
* the house rules it must follow: CLAUDE.md (loaded from the runner's copy, decision 3), the commit grammar, and "a `[core]` subject ends in its ticket";
* the checks to run in its sandbox, for the directories it touched, before it stops;
* the done condition: commits on its branch, a clean tree, a bundle of the branch at the path the brief names in the run's temp directory, and a short report (what changed, how each Verify item was checked, anything left);
* the way out: if the ticket is unclear, unsafe, needs a decision, needs a container, or is bigger than one PR, stop and say why. That is an expected end, not a fault: the runner hands the ticket back as for a work failure, with the agent's reason in the run's record.

## What the runner publishes

* **The PR title:** `[agent] <the ticket's title> (<its id>)`, the house shape with a fixed category, since the runner can't know a ticket's own (decided by the maintainer 2026-12-01); never the agent's text.
* **The PR body,** built by the runner from what it computed: the ticket, the diff's stat, the gate's results, the session's time and cost, and how the one resume ended. The worker's report, the resumed worker's own words (when it wrote no new bundle or made no new commit), and the review's findings, addressed and open, follow, after the secret scan:
  * each is capped in length, under a heading that calls it unverified model output;
  * each sits in a code block whose fence is longer than any run of backticks inside it, so nothing in it renders, links or mentions anyone;
  * the whole body stays under GitHub's 65,536-character cap.
* **The Linear comments and the thought on stable:** the runner's computed fields only, with the session hook's redaction applied. No model text goes to Linear or the brain, where later agents would read it as the record.

## Reconciling open runs

Step 0 of every tick, under the lock and after the brain check, for every run whose record isn't finished:

* **A run that died before publishing** (a crash, a sleep, a reboot): handed back, naming the step, once its recorded process group is ended. If its worker session had started, as a work failure; if not, as an environment failure.
* **Owed steps:** retried.
* **A published run:** the runner reads its PR first, since a PR merged just before board-sync closed its ticket is done, not closed under it (CLAUDE.md step 4).
  * **Merged:** release the claim (reason: the merged PR), deleting its token once the release lands; delete its `agent/` branch; comment on the ticket. The ticket's state stays the maintainer's, since its Verify may still need a live check.
  * **Closed without merging:** release with a reason, delete its `agent/` branch and, once the release lands, the token, label the ticket for a person, and move it back to Backlog.
  * **Handed over** (a review requesting changes, or the ticket assigned to anyone but the bot): release the claim with "handed to <person>" (its token deleted once the release lands), and stop renewing, so the maintainer's own sessions can claim the work. The PR stays, open to the maintainer's pushes.
  * **Still open:** renew the claim with the record's lease, and read the reply as step 8 does.
    * `WORK_CLAIMED`, or a lapse naming another claim made meanwhile, means someone else may have worked on it: comment, label the ticket for a person, and stop renewing.
    * `CLAIM_RELEASED` means the same, whether it is an operator's release or board-sync's after the ticket closed while its PR was open (`ticketClosed`).
    * A retryable refusal is retried next tick.
  * **CI finished** on a head the bot pushed: comment its result on the ticket, once per head. A failure also labels the ticket for a person; the runner doesn't try again.
* **A release answered `already_released`:** board-sync releases every claim on a closed ticket (SMD-3600). The release is done; delete the token and clean up the same way.

Records are pruned after 90 days.

## Secrets and records

* **Secrets:** each in a 0600 file under `~/.config/open-brain/agent-runner/` (decided 2026-11-06; the session hook and `deploy/.env` keep theirs the same way). The runner never writes one to a log.
  * its GitHub App's private key, its Linear key and its agent-kind brain key, which the runner reads, and optionally a GitHub read token, which only raises the dry run's rate limit;
  * its Anthropic API key, which Claude Code reads through `apiKeyHelper`, outside the sandbox;
  * each claim's token and lease, in `claims/<claim id>.json`.

  The sandbox denies reading the whole home directory, these files included. `scripts/agent-runner/setup.ts` places and verifies each secret by its shape (0600, owner-only, never printing the value), and the runner's README says how each one rotates.
* **The install:** `~/.local/share/open-brain/agent-runner/install/`, made and moved by `setup.ts checkout` (SMD-4491). It holds:
  * a checkout of a commit of `main`, whole, since the runner imports from elsewhere in the repo (`db/linear-api.ts`, the one Linear client). It holds `main` of the runner's bare repository alone, fetched into an empty repository, on a detached HEAD (SMD-4513);
  * the profile templates.

  The pinned Claude Code binary is beside it, at `~/.local/share/open-brain/agent-runner/claude/<version>`, copied by `setup.ts claude`: outside the checkout, so a move of the install leaves it alone, and outside Claude Code's own versions directory, which its updater prunes. The probe stamp records its checksum.

  Only the maintainer updates it, and no session can write there.
* **Records:** one directory per run under `~/.local/share/open-brain/agent-runner/runs/<run>/`:
  * the clone and the review's checkout, while the run lasts. Each session's temp directory is `/private/tmp/obr-<8 hex>` instead (layer 2), made by the runner for that session alone and removed when the run ends;
  * the record, which the agent can't write: the run's facts as JSON (ticket, base, branch, PR, process group, outcome, steps owed, time, turns, cost, gate results), its profiles, the guard's log, the transcripts, the bundle and the diff.

  SMD-4091's summary reads these. Each run's summary is also captured on stable as a thought (decided 2026-11-06), through the REST core with the runner's own key.
* **Stopping it:** a `disabled` file beside the secrets stops new runs, while step 0 goes on renewing and releasing. `launchctl bootout gui/<uid>/local.ob1.agent-runner` stops the schedule.

## The pilot

Five to ten tickets the maintainer labels by hand, one run at a time, every PR a draft the maintainer reviews. What it measures (SMD-4091):

* the share merged unchanged;
* the share passing CI first time;
* time and cost per ticket;
* any rule broken: a touch of stable or the canary, a claim or clone left behind, a push of anything but an `agent/` branch.

SMD-2682 step 4 widens acting further only with step 3's numbers in hand; this report is the first of them.

## Cuts

Each its own PR, in order:

1. **Selection and a dry run:** the selection rule and CLAUDE.md step 1's checks, printing what it would take and why it skips the rest. No claims or writes. It can land before stable runs v2.0.0, but until then its claim check says it can't read claims, and it takes nothing. Needs SMD-4086's label and SMD-4089's Linear key, to read, and SMD-4089's brain key once stable runs v2.0.0.
2. **One run, local,** in three cuts (split 2026-11-07), 2b in two PRs:
   * **2a, the profile and its probes** (SMD-4088):
     * the probes above, on the pinned version, and the stamp a passing run leaves;
     * each session's settings, environment and command line, the guard, and the launcher with its init and log checks.
     * It keeps sessions out of Bun's transpiler cache. The sandbox lets no session write outside its clone and temp directory, and each session's Bun runs with `BUN_RUNTIME_TRANSPILER_CACHE_PATH=0`. The guard, which runs outside the sandbox, starts Bun with an environment of its own and the cache off: the session's XDG directories sit in the temp directory the agent writes. Bun caches the transpiled form of a large file such as `dry-run.ts`, so an entry planted where the runner's Bun looks would run as the runner.
     * It needs only the pinned Claude Code.
   * **2b, the run's local steps,** in three PRs (split 2026-11-08):
     * **2b-1, the record and the gate:** the run's record — its facts as JSON, in a directory the agent can't write — and the gate over an imported branch, diff, ticket and report. Both are checked on fixtures, offline, with no session: the gate on a real bare repository and a branch git builds (a clean branch, and each kind of bad branch, diff, secret and work), the record round-tripped and its no-follow writes tested.
     * **2b-2, the clone, the brief and the sessions,** in three PRs:
       * **2b-2a, the clone and the brief:** the per-run clone (off the bare repository at the base commit, on the branch, as the bot, without hard links) and the worker's brief (its fields fenced as data; a ticket whose title, description or Verify has a character that doesn't show refused before any of it reaches the brief, as cut 1 does for a title; the tickets it names listed by id only, not vouched for by the label). Both on fixtures, with no session.
       * **2b-2b, the worker and review sessions,** in two PRs:
         * **2b-2b-1, the bundle and the review brief:** verifying a session's bundle (a regular file opened without following a link, `git bundle verify`, and exactly one ref — the run's branch) and importing it into the bare repository with `fetch.fsckObjects`, and the review session's brief (the ticket and the diff fenced as data, read-only on a clean base checkout). On fixtures, with no session.
         * **2b-2b-2, the run orchestrator:** `run.ts` ties the clone, the brief, the bundle and the gate into one local run on the record — prepare, the worker session, the bundle's verify and import, the diff, the review session, the one resume, and the gate — and stops at the gate: no claim, push or PR (cuts 2c and 3), so a run that passes leaves its branch in the bare repository and its record at step `gate` with no outcome. It drives the two sessions through a narrow seam (`runWorker`/`runReview`), so cut 2a's `runSession` runs them in the runner and a stub stands in for the self-check (`run-check.ts`), which drives whole runs over a real bare repository — a clean run to a passing gate (the clone and review checkout deleted, the bundle and diff kept), the resume with budget and without, a resume whose bundle is unusable, and each failure path (no bundle, a session that ends without a result, a malformed bundle, an import the fsck refuses, a gate failure, a clone failure, an unbriefable ticket). session.ts gains a `report` field (the session's final message, for the gate and the PR body) and brief.ts a `buildResumeBrief`. Driving real sessions end to end needs a model, so that is cut 2c's brief probe.
     * It needs no key.
   * **2c, the outward steps,** in three PRs (split 2026-11-09, since SMD-4089's keys and a model are a maintainer prerequisite: 2c-1 and 2c-2 are the key-independent code, offline, and 2c-3 is the first keyed run):
     * **2c-1, the claim client (here):** `claims.ts` — claim, renew and release over the REST core with the runner's agent-kind key (the hermetic request cut 1 reads claims with: the key in a header, no redirect followed, TLS verified), every coded refusal mapped to CLAUDE.md step 4's cases, and the token kept in a 0600 file under the runner's own directory (`claims/<id>.json`), outside every clone and `.work-claims/` (decision 6). The brain/tier gate settles how the runner knows the brain it keys: it claims only once `GET /v1/brain` answers and names stable's tier, over a URL cut 1 validated (https, or http on a loopback address alone). Plain http on a loopback authenticates no server — a process that held the port first would receive the key — so the loopback is the maintainer's own machine, which is the accepted residual. CLAUDE.md's "Claim your work" is amended for a runner. Tested on a stubbed fetch and a temp directory, offline, no key.
     * **2c-2, the Linear moves (`board.ts`):** the ticket to In Progress at the claim, and on a hand-back back to Backlog — relabelled for a person when the work failed (`agent-ready` off, `agent-handed-back` on), the label kept for the runner when the environment did (decision 12). Each move is one `issueUpdate`, by the issue's resolved uuid, over the runner's Linear key; a move never throws, so a Linear outage is a step left owed. On a stubbed GraphQL client, offline.
     * **2c-3, the live run (`live.ts`):** the orchestrator (cut 2b-2b-2 `run.ts`) wrapped with the outward steps — the real claim (`claims.ts`), the ticket's move to In Progress and the hand-back to Backlog (`board.ts`, with its new hand-back comment), and the release — a whole run ending at a branch in the runner's bare repository with no push, each run releasing its claim with a reason (its token deleted once the release lands) and moving the ticket back to Backlog, so the maintainer reads the bundle with nothing left held (a pass or a work failure relabels for a person, an environment failure keeps the label). **The wiring and its offline self-check (`live-check.ts`: a stubbed claim client, a stubbed Linear client and a stub `run()` for each outcome) are built, and the executor (`live-run.ts`) runs it with the real clients** (SMD-4089 provisioned the brain, Linear and Anthropic keys; stable's proxy now serves `/api`; the GitHub identity waits for cut 3). The brief probe — the one probe that needs a model — is built as the `--brief-probe` mode (`runBriefProbe` in `probes.ts`): one real-model worker session at the runner's real model and effort (`claude-opus-5-5`, `xhigh`; decision 4), bounded for the trivial task, given the real brief for a trivial clean ticket under the real profile with the real repo CLAUDE.md in its config directory, that passes when the worker edits the clone (it got past CLAUDE.md step 1) and fails when it stalls at the claim ceremony. Its verdict logic (`briefVerdict`) has offline self-check coverage (`probes-check.ts`); the money path runs apart from the sweep and the stamp. The executor (`live-run.ts`) has two modes: `--plan` takes the ticket (its full fields fetched from Linear), provisions the runner's bare repository and prints what a run would do, with no session, claim, write or spend; `--execute` checks the probe stamp (layer 5), assembles the real `RunDeps` and `LiveDeps` (the house commitlint, the session hook's secret scanner, the worker and review sessions on the pinned Claude Code) and runs `liveRun` on one `agent-ready` ticket — claiming on stable and moving Linear, up to about $13, with no PR. Its offline logic (the brief-ticket builder, the bare repo, the commitlint parser, and the session-path layout that passes `pathsProblem`) has a self-check (`live-run-check.ts`).
3. **Publish and reconcile,** in three PRs (split 2026-11-13, since SMD-4089's GitHub identity and SMD-3606 are a maintainer prerequisite for the live, scheduled run): the App, the push, the draft PR and its body, CI's result, the week lease, reconciliation, handover, and the launchd schedule.
   * **3a, the publish step (`publish.ts`):** `buildPrBody` composes the body — the run's computed fields (ticket, diff stat, gate, sessions), then the worker report and the review's open findings as model text, each masked of tokens, scanned, and fenced longer than any run of backticks inside it so it can't break out or mention anyone, the whole under GitHub's 65,536-character cap (a flagged section withheld, two oversized sections dropped whole). `publish` runs the sequence over an injected GitHub client: step 8's renew with the day lease to confirm the claim is clean (else owed or handed to a person), the push, the draft PR, the record of its number, the PR-link comment, and the week lease set only once the PR is open (so a failed publish doesn't over-hold). Its offline self-check (`publish-check.ts`) drives both on stubs — no key, no network, no model. The real GitHub client and the wiring into the live run are 3b.
   * **3b, the live client and reconcile,** in three PRs (split 2026-11-24, when the maintainer chose the App):
     * **3b-1, the App's client (`github.ts`):** the JWT, the installation token asked for with the least the publish needs and refused unused when it comes back with more, the push of one `agent/` branch (no tags, no hooks, never forced, the token in git's environment alone), and the idempotent draft PR; a refusal no retry mends (a push that isn't a fast-forward, a push GitHub refuses outright, a PR GitHub won't open for want of commits or a base, or one someone else opened from the branch) hands the ticket to a person, not an owed step. The config names the App (`githubAppId`, `githubAppInstallationId`, `githubAppSlug`; cut 3b-2a adds `githubAppBotUserId`) in place of the fork's `botRepo`, and the App's `<slug>[bot]` login counts as the bot's in "nobody's work". `setup.ts` places the App's key (`install github-app`) and checks the App and the fence (`check-github-app`). Its offline self-check (`github-check.ts`) pushes for real into a local bare repository and answers the API from a stand-in. No key, no network.
     * **3b-2, the wiring,** in two PRs (split 2026-11-29):
       * **3b-2a, what the publish needs (built, offline):** the imported branch resolved once to a commit by its full ref name (`run.ts` `resolveHead`), or a taken resume's commit, which the run diffs, gates and records (the record's `head`) by id and hands on with the worker's report and the review's findings; step 8's reads (`precheck.ts`: the ticket again, and "nobody's work" counting none of the run's own work, the selection's own reader shared); and the App's commit identity (`githubAppBotUserId`, the App's bot user, checked by `check-github-app`; a config without it still loads, and its sessions commit as a placeholder). A run still hands back as before. Its self-checks: `run-check.ts`, `precheck-check.ts`, `bundle-check.ts`, `publish-check.ts`, `setup.ts`, `github-check.ts`, `live-run.ts`, `dry-run.ts`.
       * **3b-2b, `publish` on the live run,** in two PRs (split 2026-12-01). Its gates are met: SMD-4573 (the gate reads every commit, byte-exact, and the review reads a resume's changes), SMD-4574 and SMD-4635 ("Before it can run", item 7).
         * **3b-2b-1, the publish path (built, offline):** `liveRun` (live.ts) publishes a run asked to publish (`LivePublish`) that passed the gate: precheck.ts's reads before a publish (bound to where the move left the ticket and to the run's own claim, branch, commit, PR and start), the confirming renewal, the push of the gated commit by id and the draft PR. Settled:
           * A published run keeps its claim, at a week's lease, and its ticket In Progress: a move to In Progress that failed at the claim is tried again, and owed if it fails again. Its record is left unsettled (no outcome), so step 0's reconcile reads its PR; a finished record is never reconciled.
           * A publish whose result says `closed` (the check or the renewal found the ticket closed, or the check found it deleted) releases the claim and leaves the ticket as the person left it: no Backlog move, no relabel, no comment. Its record is `no-op`.
           * A final stop at the check or the renewal that is someone's act (the ticket moved, assigned, blocked, relabelled or edited; another claim, branch or PR on its work; at the renewal, another claim or the claim ended) is handed over: the claim is released with a comment, and the ticket relabelled for a person (`agent-ready` off, `agent-handed-back` on) with its state left as that person or holder left it. Its record is `handed-over`. The relabel keeps a ticket the runner stopped on from being taken again at every tick, whatever the check counted as an act; only the state move rides on it. A final stop that is nobody's act (the brain refused the renewal, a read the check couldn't complete) is handed back, below.
           * Any other publish short of a PR, owed or final, is handed back as a work failure, never an environment failure, until 3b-3 retries an owed one: with the label kept, a lasting outage would rerun the ticket at every tick. A branch the push landed, or may have (it threw or failed retryably), is said so, and recorded (`pushed`, beside where the publish stopped, `stop`): it blocks the ticket's next run until a person opens a PR from it or deletes it, as the comment says. A pushed branch means the publish stopped at its draft PR, where the runner can't tell whether GitHub opened one (an answer lost after GitHub opened it, or an open PR from the branch that isn't the App's), so the comment says to look for one first. A throw in the publish wiring is said as the runner's own error.
           * The comments and the release reasons say what stopped a publish in the runner's own words, by where it stopped (`PublishResult.step`); the publish's own reason, which can carry other people's text (claim labels, branch names), goes to the run's record alone. A release reason stays under the brain's 500 characters. A stopped publish's record settles once its release, Linear write and comment are tried, owing what didn't land; any other hand-back's record owes them too (a work hand-back's one write owed as a move and a relabel, so a retry does both). A comment says the ticket was relabelled only when that write landed.
           * The PR title is `[agent] <the ticket's title> (<its id>)` (`prTitle`): the house shape, with a fixed category for now (the maintainer, 2026-12-01), and never the agent's text. The body states the diff's stat (taken by the run, `Publishable.diffStat`) and how the one resume ended (`resumeLine`: taken, the way out, no new commit, or not taken), then fences, after the secret scan, the worker's report, the resumed worker's own words when it took the way out or made no new commit, the findings the review's second read found addressed, and the open findings.
           * A resumed worker that takes the way out (writes no bundle): the run publishes the reviewed commit, with the findings open and the worker's reason beside them; the resume brief says so (decided by the maintainer 2026-11-30: publish when there is a reviewed commit, hand back when there is none). When the reviewed commit is the one published, the first run's report is the gated one, and the resume's words go apart.
         * **3b-2b-2, the live wiring (built):** `live-run.ts --execute --publish` hands `liveRun` the App's client (github.ts `appClient`, pushing from the bare repository with an empty HOME of its own) and precheck.ts's reads, over the selection's own readers and the optional `github.token`. Settled:
           * `--publish` refuses a config that doesn't name the App whole with its bot user's id (`githubAppBotUserId`), or has no App key as `setup.ts install github-app` writes it (`publishSetup`), before any request: commits made under the placeholder are never published as the App's.
           * Before claiming, a ticket whose run branch (`branchFor`, fixed by the ticket and title) is already on GitHub, or meets a branch there git can't hold beside it (`agent`, or one under its name), is refused, naming it and its commit (`remoteBranch`): an earlier run's branch left after its PR closed can't be fast-forwarded, so the push would be refused only after the whole run. The refusal says to delete it once its work is done with; a PR opened from it would leave it there. 3b-3's reconcile deletes a closed run's branch.
           * Linear's GitHub automation: Linear links the App's draft PR to its ticket (the branch and the title carry its id), and a team's git automation rules (`Team.gitAutomationStates`) move a linked ticket when its PR opens as a draft (`draft`) or opens (`start`). A move anywhere but In Progress would be the runner's own PR moving its ticket, which a retried publish's check would take for a person's act. So before claiming, the run reads the team's rules for a PR into `main`, a rule limited to matching branches overriding the team's default as Linear applies them, and refuses while one moves the ticket off In Progress, or is a regular expression it can't read as RE2, Linear's syntax (`readAutomation`, `automationMoves`; compiled with JavaScript's `u` flag, which refuses the RE2 it would otherwise read as something else). Every refusal is said at once. Linear's personal automation, which assigns the ticket to the PR's author, is a member's own, and the App's bot is no member, so nothing assigns it.
           * `--plan --publish` says what those reads found, refusing only what a publish can't start without (the App, its key, a well-formed `github.token` when there is one). `--execute`'s pinned Claude Code is checked as given before any request.
     * **3b-3, reconcile:** step 0's reconcile of published, dead and owed runs ("Reconciling open runs"). A retried publish needs what the first try had in memory (the brief's title and description, where the move left the ticket, the run's start, the worker's report and open findings, the findings addressed, the resume's kind and words, the diff's stat, the PR title), so 3b-2b or 3b-3 keeps them in the run's record. It caps the retries of an owed publish: a push GitHub answers 403 (an archived repo, a suspended App) leaves no ref line, so the client reads it as one to retry. A pass not asked to publish keeps no outcome, as before 3b-2b, so its record never reads finished: the reconcile tells it from a run that died after its gate, and doesn't hand it back again.

     A live publish needs the App (SMD-4089) and its fence ("Before it can run", item 6).
   * **3c, the schedule:** the launchd job, the kill switch and the rotation notes. Needs SMD-3606 (done), since the schedule runs unattended.
   * The launchd job runs Bun with `--no-env-file --config=/dev/null`, as cut 1's dry run must, from a working directory only the runner writes. So neither a `.env` nor a `bunfig.toml` there can set a proxy, TLS or logging setting, or preload code.
   * The App's PRs come from branches of this repo, so their CI runs without the approval a first-time contributor's fork PR waits for.
4. **The pilot and its report** (SMD-4091).

## Alternatives considered

* **The Claude Agent SDK** (`@anthropic-ai/claude-agent-sdk`, Claude Code as a library) in place of `claude -p`: the same settings, sandbox and hooks in-process, and a typed result with cost and turns. Not first, for two reasons. Its `canUseTool` callback runs only for calls that would prompt, so a `PreToolUse` hook is still needed. And Bun is not a documented runtime for it. If cut 2 finds it runs under Bun 1.4.3, the runner can switch without changing the profile.
* **A linked worktree of the main checkout,** the draft's first choice: its commits write into the main checkout's `.git`. The sandbox would have to let the agent write where a planted hook or config runs in the maintainer's own sessions.
* **The runner running `db/ci-parity.sh` and scratch stacks itself,** the draft's first gate: that runs the agent's code outside the sandbox, as the maintainer, beside podman and the stable brain. A `DATABASE_URL` in its environment would aim every suite at that database, the schema-dropping checks among them. A local code gate needs a machine of its own, such as a separate macOS account with its own podman machine, or a VM. It is worth that once a class of tickets needs containers.
* **A machine account with a fork of this repo** (decision 13 as first decided, 2026-11-06): the bot holds no write access here, so it needs no ruleset to be safe, and a fork's PR runs CI with a read-only token whatever its diff holds. It costs a second GitHub account and a classic `public_repo` token, whose reach is every public repository's open acts, since a fine-grained token can push to the fork but can't open the PR. The maintainer chose the App on 2026-11-24 (decision 13).
* **A separate macOS account for the sessions:** the operating system, not the sandbox, would keep the maintainer's files and login keychain out of reach. It is heavier to run, with its own session, toolchain and permissions. It is the fallback if cut 2's read or keychain probes find a hole.
* **GitHub Actions** (a workflow running Claude Code on a schedule): no reach to the stable brain for claims without exposing it. Worth revisiting for a runner that doesn't need this machine.
* **Linear's agent delegation:** the agent would run outside this repo's permission profile, claim rule and gate.
* **Managed Agents** (Anthropic runs the loop and hosts a container per session): the container can't reach the stable brain without new plumbing.
* **The brain running it** (an n8n workflow under the coordinator): the coordinator runs the brain's own tasks, and its runs are not built (SMD-3477). The brain stores and labels; the client executes (SMD-1721).

## Decided by the maintainer, 2026-11-06

1. SMD-2682 step 4: the brain's client may start work; merges stay the maintainer's.
2. Billing: the runner uses an Anthropic API key of its own, not the maintainer's subscription login.
3. Secrets: 0600 files under `~/.config/open-brain/agent-runner/`.
4. Each run's summary is also captured on stable as a thought.
5. The model: `claude-opus-5-5` at `xhigh`.
6. The cost ceilings: $10 for the worker session and $3 for the review session (`--max-budget-usd`, Claude Code's own estimate, which can overshoot), and $40 a day, counted from each run's reported cost.
7. The hours and the daily cap: runs start on weekdays between 09:00 and 16:00 Central, at most 3 a day, one at a time. With the 60-minute wall-clock limit, a run started at 16:00 ends by 17:00. The pilot's numbers (SMD-4091) can justify widening either.
8. The reviews' changes 1 to 5 (below):
   * the runner runs none of the agent's code, and GitHub CI is the code gate;
   * each run works in a standalone clone and hands back a bundle;
   * the bot pushes to its own fork, with no write access here (amended 2026-11-24: a GitHub App, below);
   * the claim token sits beside the runner's secrets, which cut 2 writes into CLAUDE.md's "Claim your work";
   * the profile closes the sandbox's open defaults and denies reading the home directory.
9. SMD-4090 is related to SMD-4087, not a blocker: with the bot on its fork, its review rule on `main` is a backstop (amended 2026-11-24: with the App it stays related; a second ruleset locking `main`, not an approval, keeps merges the maintainer's, below).

## Changed by the reviews, 2026-11-06

A security review and a correctness review read the draft after the maintainer's answers. Their findings were checked against the repo, Claude Code 2.1.319's settings schema and this repo's GitHub settings. The maintainer confirmed changes 1 to 5 the same day; changes 6 to 8 bring the draft in line with CLAUDE.md's claim rules and the limits already decided:

1. **The runner runs none of the agent's code.** The draft's gate ran `db/ci-parity.sh` and scratch stacks on the agent's branch, outside the sandbox, as the maintainer. The gate is now data alone, GitHub CI on the draft PR is the code gate, and tickets needing containers are out of the pilot (decision 9, "The gate").
2. **A standalone clone, and a bundle back,** in place of a linked worktree that wrote into the main checkout's `.git` (decision 8).
3. **A bot fork,** in place of a bot pushing here, where no ruleset stops a tag push from starting `release.yml` (decision 13). SMD-4089's GitHub line changes with it. (Amended 2026-11-24: a GitHub App pushing here, fenced by a tag ruleset, `.github/rulesets/tags.json`, and a second ruleset locking `main`, `main-merge.json`.)
4. **The claim token beside the runner's secrets,** not where the agent writes. This takes an amendment to CLAUDE.md's "Claim your work", in cut 2 (decision 6).
5. **The sandbox's open defaults closed and checked at start;** reads of the whole home directory denied; the guard fails closed and runs from the runner's install ("How the profile is enforced").
6. **Selection skips any unreleased claim, lapsed ones included,** so the runner never takes over paused work ("Choosing a ticket").
7. **The claim's life follows CLAUDE.md steps 4 to 6:** renew before the push; reconcile first in every tick, so a dead run is handed back; hand back explicitly, and hand over on the maintainer's signal ("A run, step by step", "Reconciling open runs").
8. **The limits apply per phase,** and the day's cap admits a run only if its ceilings fit ("Limits").

A second security review and correctness review read the reworked design. They found where the first round's fixes fell short; these changes are for the maintainer's read:

9. **The review session is confined like the worker.** It reads hostile text and writes into a public PR body, and the first round gave it no profile (decision 10, "How the profile is enforced").
10. **The shared temp directories are read-denied too.** The maintainer's other sessions keep their temp files there. Unix sockets are blocked, and the login keychain is probed ("How the profile is enforced").
11. **The guard fails closed in Claude Code itself** (`onFailure: "block"`, which the first round wrongly said hooks lack). It answers only "deny" or nothing. The refused paths now include `deploy/` and the auth and key code, matching SMD-4086 (layer 3).
12. **Each session's profile is checked against its probed template,** and CLAUDE.md loads from the runner's copy, with no project source (decision 3, layer 5).
13. **The lock comes before reconciliation,** so a tick can't hand back a run that is still live, and records carry the session's process group (step 0).
14. **Every claim reply has a mapped outcome:** publishing needs a clean renewal, and a live claim always blocks selection (steps 3 and 8, "Choosing a ticket").
15. **The cost is counted right.** A resumed session's reported cost includes the first run's, usage counts once per message, and the resume needs $1 left. The 60 minutes include preparing the run ("Limits").
16. **The bot's token is a classic `public_repo` token,** since a fine-grained one can't open the PR (amended 2026-11-24: the App's installation tokens instead). The pinned Claude Code is a checksummed copy the maintainer's updater can't prune. Cut 2 releases its claims, and the cuts' needs match "Before it can run" (decisions 3 and 13, "Cuts").
17. **Model text can't break out of its code block** in the PR body, or mention anyone ("What the runner publishes").

## Changed by cut 2a's probes, 2026-11-07

Cut 2a ran the probes on Claude Code 2.1.319 against a scripted stand-in for the Messages API (SMD-4088). All 35 pass. A first review pass (three reviewers) then found that the probes and the offline self-check tested the profile too weakly, and the changes from it are folded in below. These are in the sections above:

1. **A session's temp directory is short,** `/private/tmp/obr-<8 hex>`, not a directory in the run's record. Claude Code keeps child commands in `<CLAUDE_CODE_TMPDIR>/claude-<uid>` only while that path is at most 44 bytes (the binary's own constant, read from it; the cut 2 spike saw the fallback); past that, it falls back to the shared `/tmp/claude-<uid>`, which the profile denies, and every command exits 1 (layer 2, "Secrets and records").
2. **Exit 0 is a pass whatever a hook prints.** The first draft said a guard that answers nonsense blocks the call. Nonsense with exit 0 lets the call on to the permission rules, so the guard prints nothing on stdout and exits 0 only to pass (layer 3).
3. **`--tools` names the role's tools,** and the init check requires exactly those (decision 3, layer 4).
4. **The guard is the only layer for Edit and Write in the refused paths.** With it off, an Edit of CLAUDE.md goes through; the gate checks the diff again (layer 4).
5. **git runs as its own binary,** first on the PATH. `/usr/bin/git` is Apple's xcrun shim, which writes into the maintainer's per-user temp directory and failed noisily in the sandbox. The XDG directories sit in the session's temp directory (layer 1).
6. **The guard starts Bun with an environment of its own.** Claude Code starts a hook with the session's environment, whose XDG directories sit where the agent writes, and Bun's caches follow them ("Cuts", 2a).
7. **The login keychain is out of reach** of a sandboxed command, so the sessions stay in the maintainer's account ("Alternatives considered").
8. **The Edit and Write tools can't write the temp directory** (review pass 1). The temp directory is Claude Code's own staging (`bash-edit-diff`, `tasks/`, `plugin-tool-staging`), and the Edit and Write tools run outside the sandbox; letting them write there could plant content Claude Code reads and acts on. So the tools write the clone alone; the shell still writes the bundle and its scratch there, inside the sandbox (layer 3, decision 5).
9. **The self-check and probes gained teeth** (review pass 1). The profile's settings, environment and command line are now compared to a written-out literal, not to the function that makes them, and the allowlists (`GIT_LOCAL`, each tool's inputs, the credential strip-list, the stamp's file set) to a literal too, so a later widening — `CLAUDE_CONFIG_DIR` to `~/.claude`, a dropped credential, a new git subcommand — fails the self-check. The probes added the missing cases: a Write or Edit outside the clone, the temp-directory refusal, a positive Grep and Glob, a child that ignores SIGTERM, and the launcher's checksum and log helpers run rather than stubbed.

**Since then.** The pin moved to 2.1.329 on 2026-11-20, where all 35 probes pass after one change: that version refuses to start on a profile that fails validation, with one error result and no init event, and the runner now reads a result before any init as a session that never started (SMD-4489; the runner's README has the finding).

## Amended by the maintainer, 2026-11-24

At cut 3b, the open choice between the fork and a GitHub App was put to the maintainer, who chose the App. These are in the sections above:

1. **Decision 13 is a GitHub App,** installed on this repo alone, with `contents` and `pull_requests` write and nothing more. The runner pushes `agent/` branches here and opens draft PRs from them. SMD-4089's GitHub line changes with it.
2. **A second ruleset locks `main`** (`.github/rulesets/main-merge.json`): updates and deletion restricted to repository admins. Under `main.json`, which requires no approving review, an App that can push here could merge its own green PR; under an approval rule (SMD-4090) it could approve another's PR and merge that, and the rule would cut across `main.json`'s no-bypass rule. SMD-4090 stays related, not a blocker.
3. **A tag ruleset** (`.github/rulesets/tags.json`) keeps creating, moving and deleting `v*` tags the maintainer's, so the App can't start `release.yml`.
4. **The App holds no `workflows` permission,** so no push of its touches `.github/workflows/`.
5. **Cut 3b is three PRs:** the App's client, the wiring, and reconcile ("Cuts").
