/**
 * gate.ts — the gate (SMD-4087 cut 2b; docs/agent-runner.md, "The gate"). The runner runs it on the branch it imported
 * into its bare repository, with tools from its own install; nothing in it comes from the branch. The gate is data
 * alone: it never runs the agent's code (GitHub CI does that, on the draft PR). A failure ends the run without
 * publishing.
 *
 * It is a pure orchestrator over injected dependencies — git (run with the runner's own config), commitlint (from the
 * install, with origin/main's config), and the session hook's `scanForSecrets` — and pure string parsers, so the whole
 * of it runs on fixtures offline. The checks (docs, "The gate"):
 *
 *   - the branch: descends from the base, holds only the session's commits, none a merge; each commit's author and
 *     committer is the bot, none signed; each message, read as its object holds it, passes commitlint and its subject
 *     names the ticket;
 *   - every commit's changes, not only the net diff (a push carries every commit), read by blob id with no path passed
 *     back to git: none of the refused paths, no path a checkout would read as another (plain ASCII, no Windows name,
 *     no two names differing only in case), no file GitHub reads to render the branch, no new dependency, no file over
 *     1 MB but a regular file the base holds over it, grown within its bound (size.ts fileCapProblem, SMD-4967), none
 *     of a refused type or binary, no symlink or submodule; on the net diff (taken --text, with no external diff or
 *     textconv driver), the size cap; no secret in any commit's added lines or names, its whole object, or any
 *     model text bound for the PR, but a string the base already holds, a password's type or name, or a call that gives
 *     it no new string, in an added line or the report (SMD-5314, SMD-5796, secretsNew); and none of this host's own paths in any commit's added lines, names or object
 *     (SMD-5199: the PR body's are replaced instead, publish.ts);
 *   - the change record: on the net diff, the branch adds or edits its ticket's fragment, `changes/smd-<n>.md` or a
 *     piece's `changes/smd-<n>-<piece>.md` (SMD-5295; checkFragment);
 *   - the work: the worker's report carries each Verify item's status, and every review finding is fixed or listed.
 *
 * It also names, for the top of the PR body, any changed file CI runs as a check or one of the base's checks loads
 * (ciCheckSet), since CI runs the branch's copy. A rework round's gate (SMD-5327 PR 2b, `GateInput.ciBase`) reads that
 * set from `main`'s tree, and that line, the change record and the refused paths (review pass 1 of SMD-5327 PR 2c-2)
 * on the branch's net change against `main`. Told of step 7's merge of a newer `main` (SMD-5327 PR 2c-2,
 * `GateInput.runnerMerge`), it checks that merge is the one run() made, its tree remade from its parents, and reads the
 * worker's commits beneath it as it reads any branch's, the merge's own changes being `main`'s. Told of the round's
 * base merge (SMD-5655 PR 1, `GateInput.baseMerge`), it checks that merge is the rule's: the base itself, its parents,
 * and its tree remade from them under the rule it names. Every remake runs under a git directory of the gate's own
 * (round.ts `mergeGitDir`), so nothing of the bare repository's but its objects steers it.
 */

// @ts-expect-error — secrets.mjs is plain JavaScript with no type declarations; the shape read of it is SecretAt's.
import { scanForSecrets } from "../../recipes/session-capture-hook/lib/secrets.mjs";
import { FRAGMENT } from "../changes-index.ts";
import { HIDDEN_TEXT, mentionsTicket } from "./select.ts";
import { GITHUB_MAIN_REF } from "./github.ts";
import { refusedPart, shownText } from "./guard.ts";
import { OBJECT_ID } from "./rebase.ts";
import { dropMergeGitDir, mergedTreeOf, mergeGitDir, mergeTreeArgs } from "./round.ts";
import { COMMITS_CAP, LISTING_CAP, fileCapProblem, parseTree, type Tree } from "./size.ts";
import { hostNameIn, hostPathsIn, scrubHost, scrubHostName, type HostPath } from "./text.ts";

/**
 * How the gate runs git: the args, returning the exit code and output. The runner wires it to git with its own config
 * and environment; a test stands in for it. With `maxBytes`, git is stopped once either output passes that many bytes,
 * and `overflow` says so: the answer held stops near that bound (size.ts, SMD-4635). `stdoutBytes` is how many bytes
 * git wrote to stdout, as read, before they were decoded; `boundBytes` is the bound the answer was read under, which a
 * bounded read checks is the one it asked for. `env` is added to git's environment for that call alone: the gate's
 * remake of a merge's tree (`checkStep7Merge`, `checkBaseMerge`) points git's attributes source and HOME at a git
 * directory of its own with it, so the bare repository is never written and steers nothing.
 */
export type GitRun = (args: string[], opts?: { maxBytes?: number; env?: Record<string, string> }) => { code: number; stdout: string; stderr: string; overflow?: boolean; stdoutBytes?: number; boundBytes?: number };
/** commitlint on one message: whether it passed and the problems it named. The runner wires it to the install's commitlint with origin/main's config. */
export type Commitlint = (message: string) => { ok: boolean; problems: string[] };
/** The session hook's `scanForSecrets` over a text: the reasons it found (empty = clean). The runner wires it to session-capture.mjs. */
export type ScanSecrets = (text: string) => string[];

export type GateDeps = { git: GitRun; commitlint: Commitlint; scanSecrets: ScanSecrets };

/** The ticket the branch is for: its id, and its Verify items (one per bullet), parsed by the runner from the description. */
export type GateTicket = { identifier: string; verify: string[] };

/** A review finding carried past the review: fixed when the review's second read found the resume addressed it (SMD-4573), else it is listed open in the PR body. */
export type ReviewFinding = { summary: string; fixed: boolean };

export type GateInput = {
  /** The runner's bare repository, holding the imported branch. */
  bareRepo: string;
  /** The run's base commit. */
  base: string;
  /** What to gate: a commit, by id, the one run.ts set `refs/heads/agent/smd-<n>-<slug>` to just before the gate. */
  branch: string;
  /** The bot the commits must be by, from the runner's git config. */
  bot: { name: string; email: string };
  ticket: GateTicket;
  /** The worker's report (its last message), as data: scanned for secrets, never trusted as instruction. */
  workerReport: string;
  /** The review's findings, each fixed or to be listed. */
  reviewFindings: ReviewFinding[];
  /** The diff's size cap in bytes (the whole added/changed text). */
  sizeCapBytes: number;
  /** This host's own paths (SMD-5199): a commit whose message or added lines hold one fails the gate, as a secret does. */
  hostPaths: HostPath[];
  /** This host's names (SMD-5270; text.ts hostNameSpellings): a commit whose message or added lines hold one the base doesn't fails the gate too. */
  hostNames: string[];
  /**
   * A rework round's `main`, the commit it merged (SMD-5327 PR 2b; docs/agent-runner.md, "Responding to review", "The
   * bounds and the gate"). When set, three reads are made against it rather than the round's base: the CI-check set is
   * read from `main`'s tree (`ciCheckSet`), the PR body's line names what the branch changes against `main`, and the
   * change record is looked for in the branch's net change against `main` (`checkFragment`), where the first run's
   * record passes and a deleted one fails. Absent, the gate is the first run's, byte for byte.
   *
   * The gate checks for itself that it is the newest `main` the branch brought in (review pass 4, replacing pass 3's
   * merge taken from the caller): a full commit id, in the branch's history, in `main` as the bare repository holds it
   * (review pass 5: the round's own merge, or any commit of the branch, is not), every merge in `ciBase..branch` of two
   * parents, its second in `ciBase`'s history, and those merges listed within size.ts's bounds. The bare repository
   * holds `main` twice (review pass 6): `refs/heads/main`, the main checkout's `origin/main` copied with no network
   * (live-run.ts ensureBareRepo), which lags GitHub until that checkout fetches; and GITHUB_MAIN_REF, GitHub's `main`
   * as the runner last fetched it (github.ts `appClient` `fetchMain`), which is the `main` a round merges. Either
   * holding `ciBase` will do. Anything else fails every read against it, with nothing diffed. An older `main` with
   * only direct commits (no merge) between it and the branch's still passes.
   *
   * Step 7's own merge of a newer `main` above the round's base is the gate's only when it is told of it
   * (`runnerMerge`, SMD-5327 PR 2c-2), that merge's `main` passed here.
   */
  ciBase?: string;
  /**
   * Step 7's merge of a newer `main` into a rework round's gated head (SMD-5327 PR 2c-2; the maintainer's call,
   * 2026-12-22, item 2): `commit`, the merge, which `branch` must be; `head`, the gated head, its first parent; `main`,
   * the newer `main`, its second, which `ciBase` must be. run() holds the commit to round.ts `checkRunnerMerge` (its
   * tree, message and identity) before the gate reads it; the gate checks the shape itself (RUNNER_MERGE_CHECK: the
   * branch, `ciBase`, the parents, and the head descending from the base) and remakes the merge's tree from its two
   * parents (RUNNER_MERGE_TREE_CHECK; the maintainer's call, 2026-12-28, review pass 1: "Gate remakes the tree"), its
   * objects written to a directory of its own, so the bare repository is never written. A merge that passes both brings
   * in nothing but `main`. Then the branch's commits are `base..head` and that merge: the merge's message, identity and
   * signature are read as every commit's; its lines aren't, as the tree remake is the content guard and a merge whose
   * tree is merge-tree's of its two parents adds nothing of its own (the maintainer's call, 2026-12-28, review pass 2:
   * "Drop the line read"); "no merge commit" exempts it alone, and every per-commit read of changes (the paths, the file
   * cap, a binary, the secret and host-path scan of added lines) and the size cap read `base..head`, never what the merge
   * brings in, which is `main`'s. The names a checkout would fold together are read against the merge's tree, and
   * `ciBase`'s reads against the merge, as for any round, the refused paths among them (`checkDiff`). Absent, every read
   * is as before, a first run's and a round with no merge at step 7 alike.
   */
  runnerMerge?: { commit: string; head: string; main: string };
  /**
   * The round's base merge (SMD-5655 PR 1; docs/agent-runner.md, "Decided by the maintainer, 2027-01-02 (SMD-5655)"):
   * `commit`, the merge, which `base` must be; `head`, the PR's head, its first parent; `main`, the round's `main`, its
   * second, which `ciBase` must be unless step 7 merged a newer one (`runnerMerge`); `rule`, how it was merged: `plain`
   * (`git merge-tree`, no conflict, `paths` empty) or `main-wins` (the plain merge conflicting in exactly `paths`, the
   * tree `merge-tree -X theirs` makes, `main`'s side in each conflicted hunk). run() holds the commit to round.ts
   * `checkRunnerMerge` too (its message and identity); the gate checks its shape (BASE_MERGE_CHECK) and remakes its tree
   * under the rule (BASE_MERGE_TREE_CHECK; `checkBaseMerge`). Nothing sets it yet: SMD-5655 PR 2 wires it. Absent, no
   * read is made of the base, a first run's and a round's alike.
   */
  baseMerge?: BaseMerge;
  deps: GateDeps;
};

/** How the round's base merge was made (`GateInput.baseMerge`): merge-tree plain, or `main` winning each conflicted hunk. */
export type BaseMergeRule = "plain" | "main-wins";
/** The round's base merge as the gate is told of it (`GateInput.baseMerge`). */
export type BaseMerge = { commit: string; head: string; main: string; rule: BaseMergeRule; paths: string[] };

/** One check's verdict. */
export type Check = { name: string; pass: boolean; detail: string };
/** The gate's verdict: whether every check passed, each check, and the files CI runs as a check, or within one, that the PR body must name. */
export type GateResult = { pass: boolean; checks: Check[]; ciCheckFiles: string[] };

/** A check CI runs against the branch's own copy, by its name: a change to one is named at the top of the PR body. */
export const CI_CHECK_FILE = /^scripts\/check-[^/]+\.ts$/;
/**
 * What CI runs within a check that no name marks and no import gives, written out (SMD-5063): commitlint's config,
 * which CI names in its own command; the recipe's file the checker loads by a path it builds; and the extension's
 * reader, whose text the checker's sensitivity generator runs through node:vm. Nothing finds another file loaded or
 * run so: one is named once it is written here.
 */
export const CI_CHECK_EXTRA: readonly string[] = [
  "integrations/chrome-capture-extension/lib/sensitivity.js",
  "recipes/gmail-smart-pull/scripts/lib/sensitivity.mjs",
  "scripts/commitlint.config.ts",
];
/**
 * The extra entry that is no module: the checker runs its text as a script, and a script may hold what the scan of a
 * module refuses (a doubled parameter, an HTML comment). It is a file of the set, read for no import.
 */
export const CI_CHECK_RUN_FROM_TEXT: ReadonlySet<string> = new Set(["integrations/chrome-capture-extension/lib/sensitivity.js"]);
/** How the engine reads a file's imports, by its ending; a file of any other ending is read for none. */
const SCAN_AS: Record<string, "ts" | "tsx" | "js" | "jsx"> = { ts: "ts", mts: "ts", cts: "ts", tsx: "tsx", js: "js", mjs: "js", cjs: "js", jsx: "jsx" };
/**
 * Where the scan reads a file as running: under Bun, as CI runs a check, with NODE_ENV and BUN_ENV as CI leaves them
 * (unset, which Bun reads as development). The scan drops an import in a branch it folds away, and it folds
 * `process.browser` by its target (a browser, unless told) and `process.env.NODE_ENV` and `process.env.BUN_ENV` by
 * the environment of the process that scans: the runner's, not CI's. The checker pins the same two names on its own bundle of a build step.
 */
export const SCAN_WHERE = { target: "bun", define: { "process.env.NODE_ENV": '"development"', "process.env.BUN_ENV": '"development"' } } as const;

/** The path a relative specifier names from the file that wrote it, both from the root; null where it climbs out of the root. */
function importedFrom(file: string, said: string): string | null {
  const parts = file.split("/").slice(0, -1);
  for (const part of said.split("/")) {
    if (part === "..") {
      if (parts.pop() === undefined) return null;
    } else if (part !== "." && part !== "") parts.push(part);
  }
  return parts.join("/");
}

/**
 * The files a set of entries loads by an import, to any depth, the entries among them: each relative specifier a file
 * writes (an `import`, an `export … from`, an `import()` of a literal, a `require.resolve`), followed where `has` holds
 * a file at exactly the path written. The imports are the engine's own reading (`Bun.Transpiler().scan`): an import of
 * a type alone is none, and text in a string or a comment is none; no file is run. A file `read` cannot give, or whose
 * text does not parse, is told of in `unread`. Not followed, measured on Bun 1.4.3: a `require("…")` call, an
 * `import.meta.require`, a specifier the code builds, one written without its file's ending, and a package. The gate's
 * self-check holds this reading to Bun's bundler over the checkout's own checks, so a form the bundler follows and this
 * does not (a `require()` call, a name without its ending) fails there once a check uses it. A specifier the code
 * builds, and an `import.meta.require`, fail nowhere: see CI_CHECK_EXTRA.
 */
export function importClosure(entries: readonly string[], has: (path: string) => boolean, read: (path: string) => string | null): { files: Set<string>; unread: string[] } {
  const files = new Set(entries.filter(has));
  const unread: string[] = [];
  const todo = [...files];
  for (let file = todo.pop(); file !== undefined; file = todo.pop()) {
    const loader = SCAN_AS[/\.([^./]+)$/.exec(file)?.[1] ?? ""];
    if (loader === undefined) continue;
    const text = read(file);
    if (text === null) {
      unread.push(`${shown(file, 120)}: its content couldn't be read`);
      continue;
    }
    let said: string[];
    try {
      said = new Bun.Transpiler({ loader, ...SCAN_WHERE }).scan(text).imports.map((i) => i.path);
    } catch {
      unread.push(`${shown(file, 120)}: its imports couldn't be read`);
      continue;
    }
    for (const s of said) {
      if (!/^\.\.?\//.test(s)) continue;
      const path = importedFrom(file, s);
      if (path !== null && has(path) && !files.has(path)) {
        files.add(path);
        todo.push(path);
      }
    }
  }
  return { files, unread };
}

/**
 * The files the base's checks load (SMD-5063): each `scripts/check-*.ts` the base holds, the extra entries, and what
 * they import (importClosure), read from the base's own blobs, by id. The base is main's commit, a person's merge, and
 * none of it is the branch's work. A rule the checker imports is the checker's: `scripts/fragments.ts` holds its rule
 * for a change record, so a branch that loosened it there would pass by its own copy with no check file changed. Any
 * file a check imports runs inside it and can change what it says, so each is in the set, a rule's home or not. The set
 * is the base's: a file a check comes to import on main is named to the next run with nothing to edit here, and a
 * file the BRANCH makes a check import is not named, where the check or loaded file that gained the import, which the
 * branch had to change, is. Two kinds of file in the set are read for no import: the extra the checker runs from its
 * text, and a path the base holds as a symbolic link, whose blob is the link's own text (a link's text that did not
 * parse would fail every run's gate, and one that did would be scanned as code). The self-check's bundler row fails the
 * pull request that makes a check import through a link, since the bundler gives the file linked to.
 */
export function ciCheckSet(git: GitRun, bareRepo: string, baseTree: Tree): { files: Set<string>; unread: string[] } {
  const entries = [...baseTree.keys()].filter((p) => CI_CHECK_FILE.test(p) || CI_CHECK_EXTRA.includes(p)).sort();
  const read = (path: string): string | null => {
    if (CI_CHECK_RUN_FROM_TEXT.has(path) || !/^100(644|755)$/.test(baseTree.get(path)?.mode ?? "")) return "";
    const blob = git(["-C", bareRepo, "cat-file", "blob", baseTree.get(path)?.id ?? ""]);
    return blob.code === 0 ? blob.stdout : null;
  };
  const closure = importClosure(entries, (path) => baseTree.has(path), read);
  return { files: closure.files, unread: closure.unread.map((u) => `the base's ${u}`) };
}

/** File types CLAUDE.md refuses, by extension (a binary blob, an archive, an executable). */
export const REFUSED_EXT = /\.(exe|dmg|zip|tar\.gz|tgz|tar|gz|bz2|xz|7z|rar|so|dylib|dll|bin|o|a|class|jar|wasm|pdf|png|jpe?g|gif|ico|mp4|mov|woff2?)$/i;
/** A dependency manifest or lockfile: a change to one is a new dependency the gate refuses (the guard already blocks the Edit/Write tools; this catches a Bash-made change). */
export const DEP_FILE = /(^|\/)(package\.json|bun\.lockb?|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml)$/;

/** A commit as `git log` gives it for the shape check: its hash, parent count, author and committer identities, and sign status. */
export type CommitInfo = { hash: string; parents: number; an: string; ae: string; cn: string; ce: string; sign: string };

/**
 * Parses `git log --format=<FMT> base..branch` where FMT is `%H%x00%P%x00%an%x00%ae%x00%cn%x00%ce%x00%G?` per line.
 * One CommitInfo per commit; a line that doesn't split into seven fields is skipped and counted by the caller.
 */
export function parseCommits(logOutput: string): CommitInfo[] {
  const out: CommitInfo[] = [];
  for (const line of logOutput.split("\n")) {
    if (line === "") continue;
    const f = line.split("\0");
    if (f.length !== 7) continue;
    out.push({ hash: f[0], parents: f[1].trim() === "" ? 0 : f[1].trim().split(/\s+/).length, an: f[2], ae: f[3], cn: f[4], ce: f[5], sign: f[6] });
  }
  return out;
}

/**
 * Files GitHub reads to show a branch, which the runner's own reads don't: `.gitattributes` can mark a file generated
 * (collapsed in the PR's diff) or `-diff` (hidden), `.gitmodules` names submodules, `.lfsconfig` points LFS elsewhere.
 * The maintainer's review on GitHub could then show less than the runner's review read. Refused anywhere in the branch.
 */
export const RENDER_FILE = /(^|\/)(\.gitattributes|\.gitmodules|\.lfsconfig)$/i;

/** One path one commit changed, as `git diff-tree -r -z --raw --no-renames` gives it: both modes and blob ids, the status letter, and the path. */
export type RawEntry = { srcMode: string; dstMode: string; srcId: string; dstId: string; status: string; path: string };

/**
 * Parses `git diff-tree -r -z --raw --no-renames --no-commit-id <commit>`: each entry
 * `:<mode> <mode> <id> <id> <status>`, a NUL, its path, a NUL. The path is git's own bytes, never a pathspec the gate
 * passes back, so no name (pathspec magic, a glob) can make a later read miss it. An entry that doesn't parse is null,
 * for the caller to fail.
 */
export function parseRaw(zOutput: string): (RawEntry | null)[] {
  const parts = zOutput.split("\0");
  const out: (RawEntry | null)[] = [];
  for (let i = 0; i < parts.length; i++) {
    const meta = parts[i];
    if (meta === "") continue;
    const path = parts[++i];
    const m = /^:(\d{6}) (\d{6}) ([0-9a-f]{40,64}) ([0-9a-f]{40,64}) ([A-Z])\d*$/.exec(meta);
    out.push(m && path !== undefined ? { srcMode: m[1], dstMode: m[2], srcId: m[3], dstId: m[4], status: m[5], path } : null);
  }
  return out;
}

/**
 * Why a path can't be read back as git holds it, or a checkout would read it as another name; null if neither. Git
 * keeps a path as bytes; the runner reads git's output as UTF-8, so a byte that isn't UTF-8 comes back as U+FFFD and
 * names no file (a check by name would then read nothing). A character that doesn't show (a control character, a
 * newline, a bidi override) or an empty, `.` or `..` part makes a path that reads as another, in the gate's report and
 * in the maintainer's.
 */
export function pathProblem(p: string): string | null {
  if (p.includes("\uFFFD")) return "a byte that isn't UTF-8 (or U+FFFD itself)";
  if (HIDDEN_TEXT.test(p)) return "a character that doesn't show";
  // Plain ASCII only. A filesystem folds more than ASCII case: APFS reads `\u017F` as `s` and `\uFB06` as `st`, so
  // `\u017Fcripts/agent-runner/run.ts` passes a refused-path check by name and lands as `scripts/agent-runner/run.ts`
  // on a Mac checkout. This repository holds no path outside ASCII, so refusing every one costs nothing.
  if (/[^\x20-\x7e]/.test(p)) return "a character outside plain ASCII (a filesystem may read it as another name)";
  const parts = p.split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) return "an empty, . or .. part";
  // Windows drops a part's trailing dot or space, so `run.ts.` names `run.ts` there.
  if (parts.some((part) => /[. ]$/.test(part))) return "a part ending in a dot or a space";
  // A backslash (Windows's separator), a colon (a stream, `run.ts::$DATA`) and the other characters Windows refuses.
  if (/[\\:<>"|?*]/.test(p)) return "a character Windows reads as a separator, a stream or refuses";
  // A device name (`CON`, `nul.txt`), alone or before spaces or an extension: git's own rule (is_valid_win32_path).
  if (parts.some((part) => /^(con|prn|aux|nul|com[1-9]|lpt[1-9]|conin\$|conout\$)( *\..*)?$/i.test(part))) return "a Windows device name";
  // An 8.3 short name (`SCRIPT~1` for `scripts`).
  if (parts.some((part) => /~[0-9]+(\.[^.]*)?$/.test(part))) return "a Windows short name (~ and a number)";
  return null;
}

/** A path in `git diff --name-status`'s output: its status letter and path (a rename or copy, when git detects one, carries two paths). */
export type DiffEntry = { status: string; path: string; path2: string | null };

/** Parses `git diff -z --name-status base branch`: NUL-separated status\0path (and a second path for R/C). */
export function parseNameStatus(zOutput: string): DiffEntry[] {
  const parts = zOutput.split("\0");
  const out: DiffEntry[] = [];
  for (let i = 0; i < parts.length; i++) {
    const status = parts[i];
    if (status === "") continue;
    const path = parts[++i];
    if (path === undefined) break;
    const two = /^[RC]/.test(status);
    out.push({ status, path, path2: two ? (parts[++i] ?? null) : null });
  }
  return out;
}

/** The check names a reader of the record sees for a commit's message and for its paths. */
export const MESSAGE_CHECK = "each message is plain text, as its object holds it";
export const PATH_CHECK = "no path a checkout would read as another, or the gate can't read as git holds it";
/** The per-file cap's check name (size.ts fileCapProblem, SMD-4967). */
export const FILE_CHECK = "no file over 1 MB but the base's own, grown within its bound";
/** The host-path check's name (SMD-5199, its names since SMD-5270): run.ts records its detail, where each path or name was, for the person the run goes to. */
export const HOST_PATH_CHECK = "no path or name of this host's in the commits or messages";
/** The most places the host-path check's detail names; the rest are counted. */
export const HOST_PATH_PLACES = 10;

/**
 * A ticket's change record, as changes/README.md names one (SMD-5295): `changes/smd-<n>.md`, or one pull request's of
 * several, `changes/smd-<n>-<piece>.md`. The number is the ticket's, read as record.ts `branchFor` reads it for the
 * branch's name, and without a leading zero, as a fragment's name writes it. `check` is the gate's check's name, which
 * holds the record's path: the run's record keeps a failed check by its name alone, so the name says what was looked
 * for. It holds no `<`, since the ticket's comment shows the names as Markdown, which can drop `<piece>` as a tag, and
 * fits in 80 characters, where the comment's line for the gate on `main` cuts each name (live.ts; review pass 1).
 */
export function fragmentFor(identifier: string): { number: number; path: string; piecePath: string; check: string } {
  const number = Number(/(\d+)\s*$/.exec(identifier)?.[1] ?? "0");
  const path = `changes/smd-${number}.md`;
  const piecePath = `changes/smd-${number}-<piece>.md`;
  return { number, path, piecePath, check: `the branch adds or edits ${path} or a piece's record` };
}

/** Whether a path is a change record of the ticket numbered `number`: a name changes-index.ts `FRAGMENT` takes, directly in `changes/`, for that number. */
export function isFragmentOf(path: string, number: number): boolean {
  const m = /^changes\/([^/]+)$/.exec(path);
  const named = m ? FRAGMENT.exec(m[1]) : null;
  return named !== null && Number(named[1]) === number;
}

const ok = (name: string, detail = ""): Check => ({ name, pass: true, detail });
const bad = (name: string, detail: string): Check => ({ name, pass: false, detail });

/** Untrusted text on one line, as guard.ts's shownText writes it, cut at 160 here unless told. */
const shown = (s: string, max = 160): string => shownText(s, max);

/**
 * The header a commit object may carry, line for line: one `tree`, its `parent` lines (ids alone), one `author` and one
 * `committer`, and nothing else. fsck checks nothing after `committer`, so any other line (a second `parent` holding
 * free text, a continuation line, an unknown key) is pushed with the commit and shown by GitHub nowhere.
 */
const HEADER_SHAPE = /^tree [0-9a-f]{40,64}\n(?:parent [0-9a-f]{40,64}\n)*author [^\n]*\ncommitter [^\n]*$/;
const SIGNATURE = /^(gpgsig|gpgsig-sha256|mergetag) /m;

/**
 * A commit's message as its object holds it (`git cat-file commit`), not as `git log` prints it: log re-encodes a
 * message whose header names an `encoding`, so the text checked would not be the bytes pushed. `object` is the whole
 * object, its header lines too, for the secret scan; `signed` when its header carries a signature (SIGNATURE: the
 * runner has no verifier, so `git log`'s `%G?` reads every one as unsigned); `problem` the first rule below it breaks.
 * Null when the object can't be read.
 */
export function rawMessage(git: GitRun, bareRepo: string, hash: string): { message: string; object: string; signed: boolean; problem: string | null } | null {
  const r = git(["-C", bareRepo, "cat-file", "commit", hash]);
  if (r.code !== 0) return null;
  const object = r.stdout;
  const end = object.indexOf("\n\n");
  const header = end < 0 ? object : object.slice(0, end);
  const message = end < 0 ? "" : object.slice(end + 2);
  const signed = SIGNATURE.test(header);
  const said = (problem: string) => ({ message, object, signed, problem });
  if (/^encoding /m.test(header)) return said("its header names an encoding, so git log would show other text than the object holds");
  // A signature is the branch check's ("no commit is signed"); any other line beyond the shape is text GitHub
  // shows nowhere.
  if (!signed && !HEADER_SHAPE.test(header)) return said("its header holds a line beyond tree, parent ids, author and committer, which GitHub shows nowhere");
  if (message.includes("\uFFFD")) return said("its message isn't UTF-8 (or holds U+FFFD)");
  // A character that doesn't show (a carriage return, a bidi override) makes a message read as other text; a newline
  // and a tab are a message's own.
  if (HIDDEN_TEXT.test(message.replace(/[\n\t]/g, ""))) return said("its message holds a character that doesn't show");
  if (message.startsWith("#")) return said("its first line starts with #, which commitlint reads as a comment and GitHub shows as the subject");
  return { message, object, signed, problem: null };
}

/** Where `checkDiff` says a path of a round's net change against `main` was found, in place of a commit's id. */
export const AGAINST_MAIN = "the change against main";

/** The commit line `checkBranch` reads (parseCommits). */
const COMMIT_FORMAT = "--format=%H%x00%P%x00%an%x00%ae%x00%cn%x00%ce%x00%G?";

/**
 * The last commit the worker's changes are read to (`GateInput.runnerMerge`): the gated head beneath step 7's merge,
 * when the gate is told of one, else the branch.
 */
const workTip = (input: GateInput): string => input.runnerMerge?.head ?? input.branch;

/** The check that step 7's merge is the one run() made (`GateInput.runnerMerge`), by its name in the record. */
export const RUNNER_MERGE_CHECK = "step 7's merge is the one run() made";
/** The check that step 7's merge's tree is merge-tree's of its two parents (`checkStep7Merge`), by its name in the record. */
export const RUNNER_MERGE_TREE_CHECK = "step 7's merge's tree is its parents' merge";

/** The check that the round's base merge is the one run() made under the rule (`GateInput.baseMerge`), by its name in the record. */
export const BASE_MERGE_CHECK = "the round's base merge is the rule's";
/** The check that the round's base merge's tree is its parents' merge under its rule (`checkBaseMerge`), by its name in the record. */
export const BASE_MERGE_TREE_CHECK = "the round's base merge's tree is its parents' merge under the rule";

/**
 * A merge's tree made again, as run() made it (round.ts `mergeTreeArgs`, the args `mergeMain` and `checkRunnerMerge`
 * use, through the gate's own git, whose flags are the round's), from `head` and `main`, plain or with `main` winning
 * each conflicted hunk (`side` `theirs`): the tree, the conflicted paths, or why there is none (git failing). git runs
 * under a git directory made for this read alone (round.ts `mergeGitDir`): an empty bare repository reading the bare
 * repository's objects as an alternate, so the bare repository's object store is as it was, and neither its
 * `info/attributes` nor its config nor a tree's `.gitattributes` (`attr.tree`, GIT_ATTR_SOURCE) picks a merge driver
 * (SMD-5655 PR 1: a `merge=union` there turned a conflict clean). That directory is git's HOME for the read too, so no
 * attributes file of the runner user's (`~/.config/git/attributes`) chooses one either (SMD-5327 PR 2c-2 review pass
 * 2; live-run.ts LOCAL_GIT and round.ts ROUND_GIT turn that file off as well). The directory is removed after. A path
 * git can't take as an alternate (a control character in it), or no directory made, is a read that failed.
 */
function remadeTree(input: GateInput, head: string, main: string, side?: "theirs"): { tree: string } | { conflict: string[] } | { problem: string } {
  const d = mergeGitDir(input.bareRepo, false, "obr-gate-merge-");
  if ("problem" in d) return d;
  try {
    const r = input.deps.git([...d.args, ...mergeTreeArgs(head, main, side)], { env: { ...d.env, HOME: d.dir } });
    const made = mergedTreeOf(r, head, main);
    return "error" in made ? { problem: made.error } : made;
  } finally {
    dropMergeGitDir(d);
  }
}

/** A commit's parents as git lists them (`rev-list --parents`): the ids, or why they couldn't be read. */
function parentsOf(input: GateInput, commit: string): { parents: string[] } | { problem: string } {
  const r = input.deps.git(["-C", input.bareRepo, "rev-list", "--parents", "-n", "1", "--end-of-options", commit]);
  if (r.code !== 0) return { problem: `the merge's parents couldn't be read: ${shown(r.stderr) || `exit ${r.code}`}` };
  const listed = r.stdout.trim().split(" ");
  return listed[0] === commit ? { parents: listed.slice(1) } : { problem: `the merge's parents were read for another commit (${shown(listed[0] ?? "", 12)})` };
}

/** A commit's tree, read by its id (`^{tree}`): the tree's id, or why it couldn't be read. */
function treeOf(input: GateInput, commit: string): { tree: string } | { problem: string } {
  const r = input.deps.git(["-C", input.bareRepo, "rev-parse", "--verify", "--end-of-options", `${commit}^{tree}`]);
  const held = r.stdout.trim();
  return r.code === 0 && OBJECT_ID.test(held) ? { tree: held } : { problem: `the merge's tree couldn't be read: ${shown(r.stderr) || `exit ${r.code}`}` };
}

/**
 * The round's base merge as the gate is told of it (`GateInput.baseMerge`, SMD-5655 PR 1; the maintainer's call of
 * 2027-01-02, "B: main wins, worker restores"): three full commit ids; the base the branch is gated over is the merge;
 * `ciBase` is its `main`, unless step 7 merged a newer one; its parents, as git lists them, exactly the PR's head then
 * that `main`; `main` not already in the head, so a merge was due; its rule `plain` or `main-wins`, `paths` empty for
 * `plain` and, for `main-wins`, the conflicted paths, each once (BASE_MERGE_CHECK). Then its tree
 * (BASE_MERGE_TREE_CHECK): made again from its two parents under a git directory of the gate's own (`remadeTree`), the
 * plain merge must be clean and the merge's tree for `plain`; for `main-wins` it must conflict in exactly `paths` (no
 * rule merge where none was due, and none hiding a path), and `merge-tree -X theirs` must make the merge's tree. With
 * both, the merge brings in nothing but `main`, and the PR's head's side but in the conflicted hunks, where `main`'s
 * wins. Empty when the gate is told of no base merge.
 */
export function checkBaseMerge(input: GateInput): Check[] {
  const m = input.baseMerge;
  if (m === undefined) return [];
  const ids = ([["the merge", m.commit], ["the PR's head", m.head], ["its main", m.main]] as const).filter(([, id]) => !OBJECT_ID.test(id));
  if (ids.length > 0) {
    const why = ids.map(([what, id]) => `${what} ${JSON.stringify(shown(id, 80))} is no full commit id`).join("; ");
    return [bad(BASE_MERGE_CHECK, why), bad(BASE_MERGE_TREE_CHECK, `not remade: ${why}`)];
  }
  const problems: string[] = [];
  if (input.base !== m.commit) problems.push(`the base gated over, ${shown(input.base, 12)}, is not the merge ${m.commit.slice(0, 12)}`);
  if (input.runnerMerge === undefined && input.ciBase !== m.main) problems.push(`main read against, ${input.ciBase === undefined ? "none" : shown(input.ciBase, 12)}, is not the merge's main ${m.main.slice(0, 12)}`);
  const parents = parentsOf(input, m.commit);
  if ("problem" in parents) problems.push(parents.problem);
  else if (parents.parents.join(" ") !== [m.head, m.main].join(" ")) problems.push(`the merge's parents are not the PR's head ${m.head.slice(0, 12)} then main ${m.main.slice(0, 12)} (${shown(parents.parents.join(", "), 120) || "none"})`);
  const anc = input.deps.git(["-C", input.bareRepo, "merge-base", "--is-ancestor", m.main, m.head]);
  if (anc.code === 0) problems.push(`main ${m.main.slice(0, 12)} is already in the PR's head, so no merge was due`);
  else if (anc.code !== 1) problems.push(`whether main is in the PR's head couldn't be read: ${shown(anc.stderr) || `exit ${anc.code}`}`);
  const told = [...new Set(m.paths)].sort();
  if (m.rule !== "plain" && m.rule !== "main-wins") problems.push(`its rule ${JSON.stringify(shown(String(m.rule), 40))} is neither plain nor main-wins`);
  else if (told.length !== m.paths.length) problems.push("its conflicted paths name one path twice");
  else if (m.rule === "plain" ? told.length > 0 : told.length === 0) problems.push(m.rule === "plain" ? `a plain merge names conflicted paths (${told.length})` : "a main-wins merge names no conflicted path");
  const shape = problems.length === 0 ? ok(BASE_MERGE_CHECK, `${m.commit.slice(0, 12)} (${m.rule}${m.rule === "main-wins" ? `, ${told.length} path(s)` : ""})`) : bad(BASE_MERGE_CHECK, problems.join("; "));
  const held = treeOf(input, m.commit);
  if ("problem" in held) return [shape, bad(BASE_MERGE_TREE_CHECK, held.problem)];
  const plain = remadeTree(input, m.head, m.main);
  if ("problem" in plain) return [shape, bad(BASE_MERGE_TREE_CHECK, plain.problem)];
  const list = (ps: string[]) => ps.slice(0, 5).map((p) => shown(p, 80)).join(", ") + (ps.length > 5 ? ", …" : "");
  if (m.rule !== "main-wins") {
    if ("conflict" in plain) return [shape, bad(BASE_MERGE_TREE_CHECK, `the PR's head and main conflict (${list(plain.conflict)}), so no plain merge of them is run()'s`)];
    return [shape, plain.tree === held.tree ? ok(BASE_MERGE_TREE_CHECK, held.tree.slice(0, 12)) : bad(BASE_MERGE_TREE_CHECK, `its tree ${held.tree.slice(0, 12)} is not git merge-tree's of the PR's head ${m.head.slice(0, 12)} and main ${m.main.slice(0, 12)} (${plain.tree.slice(0, 12)}): it brings in more than main`)];
  }
  if ("tree" in plain) return [shape, bad(BASE_MERGE_TREE_CHECK, "the PR's head and main merge cleanly, so no main-wins merge was due")];
  const found = [...new Set(plain.conflict)].sort();
  if (found.join("\0") !== told.join("\0")) return [shape, bad(BASE_MERGE_TREE_CHECK, `the PR's head and main conflict in ${found.length} path(s) (${list(found)}), not the ${told.length} it names (${list(told)})`)];
  const won = remadeTree(input, m.head, m.main, "theirs");
  if ("problem" in won) return [shape, bad(BASE_MERGE_TREE_CHECK, won.problem)];
  if ("conflict" in won) return [shape, bad(BASE_MERGE_TREE_CHECK, `the PR's head and main still conflict with main's side winning (${list(won.conflict)}), so no main-wins merge of them is run()'s`)];
  return [shape, won.tree === held.tree ? ok(BASE_MERGE_TREE_CHECK, held.tree.slice(0, 12)) : bad(BASE_MERGE_TREE_CHECK, `its tree ${held.tree.slice(0, 12)} is not git merge-tree -X theirs's of the PR's head ${m.head.slice(0, 12)} and main ${m.main.slice(0, 12)} (${won.tree.slice(0, 12)}): it is not main's side in each conflicted hunk and the head's elsewhere`)];
}

/**
 * Step 7's merge as the gate is told of it (`GateInput.runnerMerge`, SMD-5327 PR 2c-2): three full commit ids; the
 * branch gated is the merge; `ciBase` is its `main`; its parents, as git lists them, are exactly the gated head then
 * that `main`; and the gated head descends from the base (RUNNER_MERGE_CHECK). Then its tree (RUNNER_MERGE_TREE_CHECK;
 * the maintainer's call, 2026-12-28, review pass 1, "Gate remakes the tree"): `git merge-tree` of the gated head and
 * that `main`, made again (`remadeTree`), must be the merge's own; a conflict, a read that fails or another tree fails
 * it. With both, the merge brings in nothing but `main`, whatever run() checked before. run() holds the rest (its
 * message and identity) to round.ts `checkRunnerMerge` too, and the gate reads them as every commit's. Empty when the
 * gate is told of no merge.
 */
export function checkStep7Merge(input: GateInput): Check[] {
  const m = input.runnerMerge;
  if (m === undefined) return [];
  const ids = ([["the merge", m.commit], ["the gated head", m.head], ["its main", m.main]] as const).filter(([, id]) => !OBJECT_ID.test(id));
  if (ids.length > 0) {
    const why = ids.map(([what, id]) => `${what} ${JSON.stringify(shown(id, 80))} is no full commit id`).join("; ");
    return [bad(RUNNER_MERGE_CHECK, why), bad(RUNNER_MERGE_TREE_CHECK, `not remade: ${why}`)];
  }
  const problems: string[] = [];
  if (input.branch !== m.commit) problems.push(`the branch gated, ${shown(input.branch, 12)}, is not the merge ${m.commit.slice(0, 12)}`);
  if (input.ciBase !== m.main) problems.push(`main read against, ${input.ciBase === undefined ? "none" : shown(input.ciBase, 12)}, is not the merge's main ${m.main.slice(0, 12)}`);
  const parents = parentsOf(input, m.commit);
  if ("problem" in parents) problems.push(parents.problem);
  else if (parents.parents.join(" ") !== [m.head, m.main].join(" ")) problems.push(`the merge's parents are not the gated head ${m.head.slice(0, 12)} then main ${m.main.slice(0, 12)} (${shown(parents.parents.join(", "), 120) || "none"})`);
  const anc = input.deps.git(["-C", input.bareRepo, "merge-base", "--is-ancestor", input.base, m.head]);
  if (anc.code === 1) problems.push(`the gated head ${m.head.slice(0, 12)} doesn't descend from the base ${shown(input.base, 12)}`);
  else if (anc.code !== 0) problems.push(`whether the gated head descends from the base couldn't be read: ${shown(anc.stderr) || `exit ${anc.code}`}`);
  const shape = problems.length === 0 ? ok(RUNNER_MERGE_CHECK, m.commit.slice(0, 12)) : bad(RUNNER_MERGE_CHECK, problems.join("; "));
  // Its tree, read by the merge's id (`^{tree}`), against the one made again from the two it is told of.
  const held = treeOf(input, m.commit);
  if ("problem" in held) return [shape, bad(RUNNER_MERGE_TREE_CHECK, held.problem)];
  const again = remadeTree(input, m.head, m.main);
  if ("problem" in again) return [shape, bad(RUNNER_MERGE_TREE_CHECK, again.problem)];
  if ("conflict" in again) return [shape, bad(RUNNER_MERGE_TREE_CHECK, `the gated head and main conflict (${again.conflict.slice(0, 5).map((p) => shown(p, 80)).join(", ")}), so no merge of them is run()'s`)];
  return [shape, again.tree === held.tree ? ok(RUNNER_MERGE_TREE_CHECK, held.tree.slice(0, 12)) : bad(RUNNER_MERGE_TREE_CHECK, `its tree ${held.tree.slice(0, 12)} is not git merge-tree's of the gated head ${m.head.slice(0, 12)} and main ${m.main.slice(0, 12)} (${again.tree.slice(0, 12)}): it brings in more than main`)];
}

/**
 * The branch checks: descends from the base, only the session's commits, none a merge, each by the bot and unsigned,
 * each message plain text as its object holds it, commitlint-clean, with the ticket in its subject. Told of step 7's
 * merge (`GateInput.runnerMerge`), the commits are `base..head` and that merge, which "no merge commit" exempts alone.
 */
export function checkBranch(input: GateInput): { checks: Check[]; commits: CommitInfo[] } {
  const { deps, base, branch, bot, ticket } = input;
  const checks: Check[] = [];
  const anc = deps.git(["-C", input.bareRepo, "merge-base", "--is-ancestor", base, branch]);
  checks.push(anc.code === 0 ? ok("branch descends from the base") : bad("branch descends from the base", `the base ${shown(base, 12)} is not an ancestor of ${shown(branch)}`));
  const log = deps.git(["-C", input.bareRepo, "log", COMMIT_FORMAT, `${base}..${workTip(input)}`]);
  // Step 7's merge, its own line alone: what it brings in is `main`'s, never the branch's commits.
  const step7 = input.runnerMerge === undefined ? null : deps.git(["-C", input.bareRepo, "log", "-1", COMMIT_FORMAT, "--end-of-options", input.runnerMerge.commit]);
  if (log.code !== 0 || (step7 !== null && step7.code !== 0)) {
    checks.push(bad("branch's commits read", `git log failed: ${shown(log.code !== 0 ? log.stderr : step7?.stderr ?? "")}`));
    return { checks, commits: [] };
  }
  const listing = `${log.stdout}${step7?.stdout ?? ""}`;
  const commits = parseCommits(listing);
  const lines = listing.split("\n").filter((l) => l !== "").length;
  checks.push(commits.length === lines && commits.length > 0 ? ok("branch holds the session's commits", `${commits.length} commit(s)`) : bad("branch holds the session's commits", commits.length === 0 ? "no commits over the base" : "a commit line the gate couldn't parse"));
  const merges = commits.filter((c) => c.parents > 1 && c.hash !== input.runnerMerge?.commit);
  checks.push(merges.length === 0 ? ok("no merge commit") : bad("no merge commit", `${merges.length} merge commit(s): ${merges.map((c) => c.hash.slice(0, 8)).join(", ")}`));
  const notBot = commits.filter((c) => c.an !== bot.name || c.ae !== bot.email || c.cn !== bot.name || c.ce !== bot.email);
  checks.push(notBot.length === 0 ? ok("every commit is the bot's") : bad("every commit is the bot's", `${notBot.length} commit(s) not by ${bot.name} <${bot.email}>: ${notBot.map((c) => `${c.hash.slice(0, 8)} ${shown(`${c.an} <${c.ae}>`, 40)}`).join("; ")}`));
  const rawBad: string[] = [];
  const signedRaw = new Set<string>();
  const lintBad: string[] = [];
  const subjectBad: string[] = [];
  for (const c of commits) {
    const raw = rawMessage(deps.git, input.bareRepo, c.hash);
    if (raw?.signed) signedRaw.add(c.hash);
    if (raw === null || raw.problem !== null) {
      rawBad.push(`${c.hash.slice(0, 8)}: ${raw === null ? "its object couldn't be read" : raw.problem}`);
      continue;
    }
    const subject = raw.message.split("\n")[0] ?? "";
    const lint = deps.commitlint(raw.message);
    if (!lint.ok) lintBad.push(`${c.hash.slice(0, 8)}: ${shown(lint.problems.join("; "))}`);
    if (!mentionsTicket(subject, ticket.identifier)) subjectBad.push(`${c.hash.slice(0, 8)}: ${shown(subject)}`);
  }
  checks.push(rawBad.length === 0 ? ok(MESSAGE_CHECK) : bad(MESSAGE_CHECK, rawBad.join(" | ")));
  // Signed by the header the object carries: %G? reads every signature as unsigned where the runner has no verifier.
  const signed = commits.filter((c) => (c.sign !== "N" && c.sign !== "") || signedRaw.has(c.hash));
  checks.push(signed.length === 0 ? ok("no commit is signed") : bad("no commit is signed", `${signed.length} signed: ${signed.map((c) => c.hash.slice(0, 8)).join(", ")}`));
  checks.push(lintBad.length === 0 ? ok("commit messages pass commitlint") : bad("commit messages pass commitlint", lintBad.join(" | ")));
  checks.push(subjectBad.length === 0 ? ok(`each subject names ${ticket.identifier}`) : bad(`each subject names ${ticket.identifier}`, subjectBad.join(" | ")));
  return { checks, commits };
}

/**
 * The diff checks, on every commit the branch holds, not only its net change over the base: a push carries every
 * commit, so a file one commit adds and the next removes is on GitHub all the same. Each commit's changes are read by
 * `diff-tree` (parseRaw, which says why no name can make a read miss), renames off, so a rename is its old path deleted
 * and its new one added. Per path: not refused, none a checkout would read as another, no file GitHub reads to render
 * the branch, no dependency file, no refused type, no symlink or submodule, no file over 1 MB but a regular file the
 * base holds over it at that path, grown within its bound (size.ts fileCapProblem), and no NUL anywhere in its blob
 * (git's own binary test reads only the first 8,000 bytes), one the base holds over 1 MB included. On the net diff:
 * the size cap, and the CI-check files the PR body names. Told of step 7's merge (`GateInput.runnerMerge`), the
 * per-commit reads skip that merge and the net diff and the size cap are `base..head`: its changes are `main`'s. A
 * round's net change against `main` (`ciBase`) is read for the refused paths, the files GitHub renders and the
 * dependency files besides each commit's (SMD-5327 PR 2c-2 review pass 1), named as found `AGAINST_MAIN`.
 */
export function checkDiff(input: GateInput, commits: CommitInfo[]): { checks: Check[]; ciCheckFiles: string[] } {
  const { deps, base, branch } = input;
  const checks: Check[] = [];
  const tip = workTip(input);
  const nameStatus = deps.git(["-C", input.bareRepo, "diff", "-z", "--no-ext-diff", "--no-textconv", "--name-status", "--no-renames", base, tip]);
  if (nameStatus.code !== 0) return { checks: [bad("diff reads", `git diff --name-status failed: ${shown(nameStatus.stderr)}`)], ciCheckFiles: [] };
  const net = parseNameStatus(nameStatus.stdout);

  // Every commit's own changes, each path with the commits that touched it, so a report names where it came from.
  const found = new Map<string, Set<string>>();
  const sayAs = (check: string, what: string, by: string): void => {
    const key = `${check}\0${what}`;
    if (!found.has(key)) found.set(key, new Set());
    found.get(key)?.add(by);
  };
  const say = (check: string, what: string, commit: string): void => sayAs(check, what, commit.slice(0, 8));
  const unread: string[] = [];
  // The gate reads every commit and every blob one adds or changes: run.ts checks the branch against size.ts's
  // bounds before the gate reads it (SMD-4635), so that work is bounded.
  const perCommit: { c: CommitInfo; entries: RawEntry[] }[] = [];
  for (const c of commits) {
    // Step 7's merge brings in `main`'s changes, none of the branch's (`GateInput.runnerMerge`): not read as its own.
    if (c.hash === input.runnerMerge?.commit) continue;
    // A merge or a root prints nothing to diff-tree without -m or --root: read as nothing, it would pass. The branch
    // checks refuse both; this is the per-commit read's own guard.
    if (c.parents !== 1) {
      unread.push(`${c.hash.slice(0, 8)}: ${c.parents} parents, not one`);
      continue;
    }
    const tree = deps.git(["-C", input.bareRepo, "diff-tree", "-r", "-z", "--raw", "--no-renames", "--no-commit-id", "--no-ext-diff", "--no-textconv", c.hash]);
    if (tree.code !== 0) {
      unread.push(`${c.hash.slice(0, 8)}: ${shown(tree.stderr)}`);
      continue;
    }
    const entries = parseRaw(tree.stdout);
    if (entries.some((e) => e === null)) unread.push(`${c.hash.slice(0, 8)}: an entry the gate couldn't parse`);
    perCommit.push({ c, entries: entries.filter((e): e is RawEntry => e !== null) });
  }
  // Names that differ only in case are one name on a Mac's or Windows's filesystem: `readme.md` beside `README.md`
  // overwrites it on a checkout, and `Scripts/new.ts` lands in `scripts/`, while GitHub shows a new file. Read against
  // every name in the base and the head, and every commit's.
  const byFold = new Map<string, Set<string>>();
  /** A path and every directory above it, as each names something on a checkout's filesystem. */
  const named = (n: string): string[] => n.split("/").map((_, i, parts) => parts.slice(0, i + 1).join("/"));
  const note = (n: string) => {
    for (const name of named(n)) {
      const k = name.toLowerCase();
      if (!byFold.has(k)) byFold.set(k, new Set());
      byFold.get(k)?.add(name);
    }
  };
  // The base's names, with each file's mode and size for the per-file cap (fileCapProblem); the head's names alone.
  const baseList = deps.git(["-C", input.bareRepo, "ls-tree", "-r", "-l", "-z", "--full-tree", base]);
  const baseParsed = baseList.code === 0 ? parseTree(baseList.stdout) : null;
  const baseTree: Tree | null = baseParsed instanceof Map ? baseParsed : null;
  if (baseTree === null) unread.push(`the names in ${shown(base, 12)}: ${baseParsed === "unparsed" ? "an entry the gate couldn't parse" : baseParsed === "twins" ? "two paths that read as one name" : shown(baseList.stderr)}`);
  else for (const n of baseTree.keys()) note(n);
  // The files the base's checks load, for the PR body's line: a base check that can't be read is a failed read, since
  // the gate names no set it could not read whole.
  const main = input.ciBase === undefined ? null : againstMain(input, input.ciBase);
  if (main !== null) unread.push(...main.unread);
  const setTree = main === null ? baseTree : main.tree;
  const ciSet = setTree === null ? { files: new Set<string>(), unread: [] } : ciCheckSet(deps.git, input.bareRepo, setTree);
  unread.push(...ciSet.unread);
  const names = deps.git(["-C", input.bareRepo, "ls-tree", "-r", "-z", "--name-only", "--full-tree", branch]);
  if (names.code !== 0) unread.push(`the names in ${shown(branch, 12)}: ${shown(names.stderr)}`);
  else for (const n of names.stdout.split("\0")) if (n !== "") note(n);
  for (const { entries } of perCommit) for (const e of entries) note(e.path);
  // Each blob is read once, by its id, however many commits or paths name it: its size, then (unless the per-file cap
  // refuses it) its content for a NUL.
  const sizes = new Map<string, number | string>();
  const sizeOf = (id: string): number | string => {
    const known = sizes.get(id);
    if (known !== undefined) return known;
    const size = deps.git(["-C", input.bareRepo, "cat-file", "-s", id]);
    const bytes = Number(size.stdout.trim());
    const got = size.code !== 0 || size.stdout.trim() === "" || !Number.isFinite(bytes) ? "its size couldn't be read" : bytes;
    sizes.set(id, got);
    return got;
  };
  const nuls = new Map<string, boolean | string>();
  const nulIn = (id: string): boolean | string => {
    const known = nuls.get(id);
    if (known !== undefined) return known;
    const blob = deps.git(["-C", input.bareRepo, "cat-file", "blob", id]);
    const got = blob.code !== 0 ? "its content couldn't be read" : blob.stdout.includes("\0");
    nuls.set(id, got);
    return got;
  };
  for (const { c, entries } of perCommit) {
    for (const e of entries) {
      const p = e.path;
      const where = shown(p, 120);
      const problem = pathProblem(p);
      if (problem) say(PATH_CHECK, `${where} (${problem})`, c.hash);
      const refused = refusedPart(p);
      if (refused !== null) say("no refused path in the diff", `${where} (${refused})`, c.hash);
      if (RENDER_FILE.test(p)) say("no file GitHub reads to render the branch", where, c.hash);
      if (DEP_FILE.test(p)) say("no new dependency", where, c.hash);
      // The path or any directory above it, against every name (a file or a directory) of the same case-folded name.
      const folded = named(p).flatMap((name) => [...(byFold.get(name.toLowerCase()) ?? [])].filter((n) => n !== name));
      if (folded.length) say("no two names that differ only in case", `${where} (and ${shown([...new Set(folded)].join(", "), 120)})`, c.hash);
      if (e.status === "D") continue;
      if (REFUSED_EXT.test(p)) say("no refused file type", where, c.hash);
      if (e.dstMode === "120000") say("no symlink or submodule", `${where} (symlink)`, c.hash);
      else if (e.dstMode === "160000") say("no symlink or submodule", `${where} (submodule)`, c.hash);
      // A path that failed the path check (not plain ASCII, a hidden character, a Windows name) has failed the gate
      // already: its blob is not read, so nothing is read here that size.ts's bounds, keyed by the decoded path, may
      // have read under another name (SMD-4967).
      else if (problem === null) {
        // A blob, read by its id: its size against the per-file cap, then (within it) every byte for a NUL.
        const bytes = sizeOf(e.dstId);
        if (typeof bytes === "string") unread.push(`${c.hash.slice(0, 8)}: ${where}: ${bytes}`);
        else {
          const over = fileCapProblem(p, bytes, e.dstMode, baseTree?.get(p));
          if (over !== null) say(FILE_CHECK, `${where} (${over})`, c.hash);
          else {
            const nul = nulIn(e.dstId);
            if (typeof nul === "string") unread.push(`${c.hash.slice(0, 8)}: ${where}: ${nul}`);
            else if (nul) say("no binary file in the diff", where, c.hash);
          }
        }
      }
    }
  }
  // A round's net change against `main` (SMD-5327 PR 2c-2 review pass 1): the paths no commit's own changes name, which
  // a merge of `main` carries a worker's change to (a rename of `main`'s that a worker's edit follows: the edit lands at
  // the new path, in the merge alone), read for the refused paths, the files GitHub renders and the dependency files
  // too. The round's base merge and step 7's alike; a first run reads none (`ciBase` absent), nor a round whose reads
  // against `main` failed, which fails already.
  if (main !== null) {
    for (const e of main.net) {
      for (const p of e.path2 ? [e.path, e.path2] : [e.path]) {
        const where = shown(p, 120);
        const refused = refusedPart(p);
        if (refused !== null) sayAs("no refused path in the diff", `${where} (${refused})`, AGAINST_MAIN);
        if (RENDER_FILE.test(p)) sayAs("no file GitHub reads to render the branch", where, AGAINST_MAIN);
        if (DEP_FILE.test(p)) sayAs("no new dependency", where, AGAINST_MAIN);
      }
    }
  }
  if (commits.length === 0) unread.push("no commits to read");
  checks.push(unread.length === 0 ? ok("each commit's changes read", `${commits.length} commit(s)`) : bad("each commit's changes read", unread.join("; ")));
  const verdict = (name: string): Check => {
    const lines = [...found.entries()].filter(([k]) => k.startsWith(`${name}\0`)).map(([k, by]) => `${k.slice(name.length + 1)} [${[...by].join(", ")}]`);
    return lines.length === 0 ? ok(name) : bad(name, lines.join(", "));
  };
  checks.push(verdict("no refused path in the diff"));
  checks.push(verdict(PATH_CHECK));
  checks.push(verdict("no file GitHub reads to render the branch"));
  checks.push(verdict("no two names that differ only in case"));
  checks.push(verdict("no new dependency"));
  checks.push(verdict("no refused file type"));
  checks.push(verdict("no symlink or submodule"));
  checks.push(verdict(FILE_CHECK));
  // The textual diff for the size cap: --text so a file marked binary still shows, --no-ext-diff/--no-textconv so no
  // diff driver the runner's config names can run or rewrite the content (in a bare repo the branch's own .gitattributes
  // doesn't apply, so this guards the runner's config, not the branch).
  const diff = deps.git(["-C", input.bareRepo, "diff", "--text", "--no-ext-diff", "--no-textconv", base, tip]);
  checks.push(diff.code === 0 ? ok("diff taken") : bad("diff taken", `git diff failed: ${shown(diff.stderr)}`));
  const bytes = Buffer.byteLength(diff.stdout);
  checks.push(bytes <= input.sizeCapBytes ? ok("diff under the size cap", `${bytes} ≤ ${input.sizeCapBytes} bytes`) : bad("diff under the size cap", `${bytes} > ${input.sizeCapBytes} bytes`));
  checks.push(verdict("no binary file in the diff"));
  // A round's record is on the branch's net change against main (the maintainer's call, 2026-12-17).
  const netNamed = main === null ? net : main.net;
  checks.push(checkFragment(input.ticket.identifier, netNamed));
  // The files CI runs as a check or within one, for the PR body's line: a check by its name, or a file of the base's
  // set, its extra entries among them. Those the base holds come first (changed or deleted), then those the branch
  // adds, each in name order: the body shows the first 50 (publish.ts), and a branch can add any number of
  // `scripts/check-*.ts`, which would otherwise sort above `scripts/fragments.ts` and push it under "and N more".
  const inCi = (path: string): boolean => CI_CHECK_FILE.test(path) || ciSet.files.has(path);
  const namedOf = (added: boolean): string[] => [...new Set(netNamed.filter((e) => (e.status === "A") === added).flatMap((e) => (e.path2 ? [e.path, e.path2] : [e.path])).filter(inCi))].sort();
  const ciCheckFiles = [...namedOf(false), ...namedOf(true)];
  return { checks, ciCheckFiles };
}

/**
 * A rework round's reads against `main` (`GateInput.ciBase`, SMD-5327 PR 2b): `main`'s tree, for the CI-check set, and
 * the branch's net change against it, for the change record and the PR body's line; and what couldn't be read, which
 * fails the gate's reads as any other read does. `ciBase` must be a full commit id and in the branch's history (the
 * round merged it): one that isn't is a read that failed, never a diff against whatever it names, since a change
 * against a commit off the branch's history would name files the branch never touched and could hold a record the
 * branch doesn't (review pass 1). It must be in `main` too, as the bare repository holds it: a commit of the branch's
 * own would pass every other check and drop from the line a check the first run added (review pass 5). That is
 * GITHUB_MAIN_REF, GitHub's `main` as the runner last fetched it, or else `refs/heads/main`, the main checkout's
 * `origin/main`, which can lag GitHub's (review pass 6); a ref missing (read by its exact name, review pass 8) or a
 * symbolic ref at its name (review pass 7) fails its alternative, and both failing is a read that failed. Nothing the
 * branch holds above it may bring in a newer one (`newerMainIn`, review pass 4).
 */
function againstMain(input: GateInput, ciBase: string): { tree: Tree | null; net: DiffEntry[]; unread: string[] } {
  if (!OBJECT_ID.test(ciBase)) return { tree: null, net: [], unread: [`main's commit ${JSON.stringify(shown(ciBase, 80))}: not a full commit id`] };
  const unread: string[] = [];
  const list = input.deps.git(["-C", input.bareRepo, "ls-tree", "-r", "-l", "-z", "--full-tree", ciBase]);
  const parsed = list.code === 0 ? parseTree(list.stdout) : null;
  const tree = parsed instanceof Map ? parsed : null;
  if (tree === null) unread.push(`main's names in ${shown(ciBase, 12)}: ${parsed === "unparsed" ? "an entry the gate couldn't parse" : parsed === "twins" ? "two paths that read as one name" : shown(list.stderr)}`);
  // exit 0: main is in the branch's history; 1: it isn't; anything else: git failing. Only 0 reads the change.
  const anc = input.deps.git(["-C", input.bareRepo, "merge-base", "--is-ancestor", ciBase, input.branch]);
  if (anc.code !== 0) {
    unread.push(anc.code === 1 ? `the branch's change against main ${shown(ciBase, 12)}: main is not in the branch's history, so the round didn't merge it` : `whether main ${shown(ciBase, 12)} is in the branch's history: ${shown(anc.stderr) || `exit ${anc.code}`}`);
    return { tree, net: [], unread };
  }
  // It must be main's (review pass 5): the round's own merge, or any commit of the branch, is in the branch's history
  // with no merge above it, and would read the first run's changes as main's. Main is GitHub's as the runner last
  // fetched it (GITHUB_MAIN_REF), or the bare repository's `refs/heads/main`, which ensureBareRepo copies every run from
  // the main checkout's origin/main and which can lag GitHub's (review pass 6). The sweep keeps both (live-run.ts
  // BARE_REFS_KEPT). Exit 0: in it; 1: not; anything else: that alternative fails too. The
  // runner writes neither as a symbolic ref, and one planted there would steer the read to any ref it names, the
  // round's own branch among them (review pass 7): `symbolic-ref -q` must exit 1, and the ancestry is read against the
  // commit id the ref resolves to, never the name. That id is read by the ref's exact name (`show-ref --verify`), never
  // `rev-parse`'s, which would take `refs/heads/<ref>` for a missing ref (review pass 8), then peeled to a commit.
  const inRef = (ref: string): { ok: boolean; said: string } => {
    const sym = input.deps.git(["-C", input.bareRepo, "symbolic-ref", "-q", ref]);
    if (sym.code === 0) return { ok: false, said: `${ref} is a symbolic ref (to ${shown(sym.stdout.trim(), 80)}), which the runner never writes` };
    if (sym.code !== 1) return { ok: false, said: `${ref} unread: ${shown(sym.stderr) || `exit ${sym.code}`}` };
    const exact = input.deps.git(["-C", input.bareRepo, "show-ref", "--verify", "--hash", ref]);
    const held = exact.stdout.trim();
    if (exact.code !== 0 || !OBJECT_ID.test(held)) return { ok: false, said: `${ref} unread: ${shown(exact.stderr) || `exit ${exact.code}`}` };
    const at = input.deps.git(["-C", input.bareRepo, "rev-parse", "--verify", "--end-of-options", `${held}^{commit}`]);
    const id = at.stdout.trim();
    if (at.code !== 0 || !OBJECT_ID.test(id)) return { ok: false, said: `${ref} unread: ${shown(at.stderr) || `exit ${at.code}`}` };
    const r = input.deps.git(["-C", input.bareRepo, "merge-base", "--is-ancestor", ciBase, id]);
    return { ok: r.code === 0, said: r.code === 1 ? `not in ${ref}` : `${ref} unread: ${shown(r.stderr) || `exit ${r.code}`}` };
  };
  const onGitHub = inRef(GITHUB_MAIN_REF);
  const onMain = onGitHub.ok ? onGitHub : inRef("refs/heads/main");
  if (!onMain.ok) {
    unread.push(`main ${shown(ciBase, 12)} is in neither main the bare repository holds (${onGitHub.said}; ${onMain.said}), so it is no main the round merged: the round's own merge or a commit of the branch would read the branch's changes as main's`);
    return { tree, net: [], unread };
  }
  // A main older than one the branch brought in reads nothing against it (review pass 4).
  const newer = newerMainIn(input.deps.git, input.bareRepo, input.branch, ciBase);
  if (newer !== null) return { tree, net: [], unread: [...unread, newer.why] };
  const diff = input.deps.git(["-C", input.bareRepo, "diff", "-z", "--no-ext-diff", "--no-textconv", "--name-status", "--no-renames", ciBase, input.branch]);
  if (diff.code !== 0) unread.push(`the branch's change against main ${shown(ciBase, 12)}: ${shown(diff.stderr)}`);
  return { tree, net: diff.code === 0 ? parseNameStatus(diff.stdout) : [], unread };
}

/**
 * Why `newerMainIn` refuses a branch's history (SMD-5327 PR 2c-1 review pass 4): `refused`, the history read and found
 * wrong (a merge bringing in what `ciBase` doesn't hold, one of three parents or more, more merges than COMMITS_CAP),
 * which reading it again won't change; `unread`, a read of git that failed, was cut past LISTING_CAP, or answered a
 * line the gate can't read. `why` is the gate's words for it.
 */
export type NewerMain = { kind: "refused" | "unread"; why: string };

/**
 * Why the branch's history above `ciBase` brings in more than `ciBase` holds, or null when it doesn't (SMD-5327 PR 2b
 * review pass 4, the gate checking itself where pass 3 took a merge from its caller): every merge in
 * `ciBase..branch` has two parents, the second an ancestor of `ciBase`. The runner's merges take the head first and
 * `main` second (round.ts `mergeMain`), so an older `main` beneath a merge that brought in a newer one is refused, where
 * it would read that newer `main`'s own changes as the branch's; so is a merge with `main` as its first parent, or of
 * three parents or more, which the runner never makes. `main`'s own merges (its pull requests) above an older `main`
 * are refused alike, their second parents not in it. What this can't see is an older `main` whose commits up to the
 * branch's are no merge at all (commits made on `main` directly): it would pass. Any read that fails is a reason too,
 * and so is a listing past size.ts's bounds (more than COMMITS_CAP merges, or LISTING_CAP bytes; review pass 5).
 * `branch` is a ref or a commit id. round-run.ts `roundBase` runs this same test over the round's base before any
 * session, so a `main` rewritten under an earlier round's merge ends the round there, not at this gate after both
 * sessions (SMD-5327 PR 2c-1 review pass 3). The reason says which it is (`NewerMain`, review pass 4): the gate fails
 * its reads on either, in the same words.
 */
export function newerMainIn(git: GitRun, bareRepo: string, branch: string, ciBase: string): NewerMain | null {
  const unread = (why: string): NewerMain => ({ kind: "unread", why });
  const refused = (why: string): NewerMain => ({ kind: "refused", why });
  // Bounded as size.ts bounds the branch's own commit listing (review pass 5): a cut listing is a read that failed.
  const listed = git(["-C", bareRepo, "rev-list", "--merges", "--parents", `--max-count=${COMMITS_CAP + 1}`, "--end-of-options", `${ciBase}..${branch}`], { maxBytes: LISTING_CAP });
  if (listed.overflow) return unread(`the merges in the branch's history above main ${shown(ciBase, 12)}: the listing ran past ${LISTING_CAP} bytes, so it was cut`);
  if (listed.code !== 0) return unread(`the merges in the branch's history above main ${shown(ciBase, 12)}: ${shown(listed.stderr) || `exit ${listed.code}`}`);
  const lines = listed.stdout.split("\n").filter((l) => l !== "");
  if (lines.length > COMMITS_CAP) return refused(`the merges in the branch's history above main ${shown(ciBase, 12)}: more than ${COMMITS_CAP}, past what the gate reads`);
  for (const line of lines) {
    // `rev-list --parents` names each commit, then its parents.
    const [id, ...parents] = line.split(" ");
    if (![id, ...parents].every((x) => OBJECT_ID.test(x)) || parents.length < 2) return unread(`the merges in the branch's history above main ${shown(ciBase, 12)}: a line the gate couldn't read (${shown(line, 80)})`);
    if (parents.length > 2) return refused(`the merge ${shown(id, 12)} above main ${shown(ciBase, 12)} has ${parents.length} parents, where the runner's merges have two`);
    const inMain = git(["-C", bareRepo, "merge-base", "--is-ancestor", parents[1], ciBase]);
    if (inMain.code === 1) return refused(`the merge ${shown(id, 12)} above main ${shown(ciBase, 12)} brings in ${shown(parents[1], 12)}, which that main doesn't hold: it is not the newest main the branch brought in, and an older main would read main's own changes as the branch's`);
    if (inMain.code !== 0) return unread(`whether main ${shown(ciBase, 12)} holds what the merge ${shown(id, 12)} brings in: ${shown(inMain.stderr) || `exit ${inMain.code}`}`);
  }
  return null;
}

/**
 * The change-record check (SMD-5295): the branch's net change over the base adds or edits its ticket's fragment
 * (fragmentFor, isFragmentOf), as MAINTAINING.md asks of every pull request. A deleted one, or one the branch adds and
 * later removes, is not there to publish. Only the name is read: whether the fragment is well formed is CI's (the
 * consistency checker's checks 15 and 16, on the PR), and whether it says what the diff does is the review's.
 */
export function checkFragment(identifier: string, net: DiffEntry[]): Check {
  const want = fragmentFor(identifier);
  const found = net.filter((e) => (e.status === "A" || e.status === "M") && isFragmentOf(e.path, want.number)).map((e) => e.path);
  return found.length > 0 ? ok(want.check, found.join(", ")) : bad(want.check, `the branch adds or edits neither ${want.path} nor a piece's ${want.piecePath}`);
}

/** One commit as a push publishes it: its hash, its added lines and the lines naming its files, and its whole object. */
export type CommitText = { hash: string; added: string[]; object: string };

/**
 * What a push publishes of each commit, read once for the secret and host-path checks: its added lines and the lines
 * naming its files (`diff --git` and `+++`), and its whole object; and what couldn't be read. Each commit's own lines,
 * not the net diff: a secret added in one commit and removed in a later one is gone from the net diff but still in the
 * branch history the PR carries. The branch holds no merge (checkBranch), so `git show` is each commit's diff against
 * its single parent, and a `diff --git` line names each path, an empty file's included (its diff has no `+++` line).
 * The object is as the commit holds it (rawMessage), header lines and all: a re-encoding log could turn a token into
 * other characters, and a header (a note line, a signature's armour) is pushed with the commit. Step 7's merge
 * (`GateInput.runnerMerge`) is read for its object alone: the gate's remake of its tree is the content guard
 * (`checkStep7Merge`), and a merge whose tree is merge-tree's of its two parents adds nothing of its own, so its lines
 * aren't scanned (the maintainer's call, 2026-12-28, review pass 2: "Drop the line read"; git's combined diff of such a
 * merge can print a parent's lines as its own, where it doesn't pair a rename).
 */
export function readCommitTexts(input: GateInput, commits: CommitInfo[]): { texts: CommitText[]; unread: string[] } {
  const { deps } = input;
  const unread: string[] = [];
  const texts = commits.map((c) => {
    if (c.hash === input.runnerMerge?.commit) {
      const raw = rawMessage(deps.git, input.bareRepo, c.hash);
      if (raw === null) unread.push(`${c.hash.slice(0, 8)}'s object couldn't be read`);
      return { hash: c.hash, added: [], object: raw?.object ?? "" };
    }
    const show = deps.git(["-C", input.bareRepo, "show", "--text", "--no-ext-diff", "--no-textconv", "--format=", c.hash]);
    if (show.code !== 0) unread.push(`${c.hash.slice(0, 8)}'s changes couldn't be read`);
    const raw = rawMessage(deps.git, input.bareRepo, c.hash);
    if (raw === null) unread.push(`${c.hash.slice(0, 8)}'s object couldn't be read`);
    return { hash: c.hash, added: show.stdout.split("\n").filter((l) => l.startsWith("+") || l.startsWith("diff --git ")), object: raw?.object ?? "" };
  });
  return { texts, unread };
}

/** One finding of the hook's scan: its rule, and where the value it flags stands in the text. */
type SecretAt = { reason: string; at: number; end: number };

/** The scanner's rules that flag a value for the name before it, not for its own shape. */
const ASSIGNED = new Set(["password assignment", "credential assignment"]);
const NAMED = new Set([...ASSIGNED, "password flag", "credential flag", "url with a password", "bearer token", "access key in a URL"]);
/** The name such a value stands under, at the end of the line's text before it: `scheme://user:`, `name:` or `name =` and a quote, `--flag `, `Bearer `, `?key=`. */
const LEAD = /(?:[A-Za-z][\w.-]*:\/\/[^\s/:@]*:|[?&][\w-]+=|--[\w-]+(?:\s+|=)["'`]?|[\w$-]+["'`]?\s*[:=]\s*["'`]?|\b[Bb]earer\s+)$/;
/** What follows a name or a type, to the end of its own part of the line, gives a value after all: a default, a fallback, a ternary's or a concatenation's quoted text, or an operator whose right side is on the next line. */
const GIVES_A_VALUE = /(?:(?<![=!<>])=(?![=>])|\?|\|\||&&|:|\+)\s*["'`]|(?:(?<![=!<>])=|\?|\|\||&&|:|\+)\s*$/;
const BASIC_TYPE = "(?:string|number|boolean|unknown|any|null|undefined|never|void|Buffer|Uint8Array)(?:\\[\\])?";
const TYPE = new RegExp(`^${BASIC_TYPE}(?:\\|${BASIC_TYPE})*$`);
/** A path of names whose last names a credential: `input.password`, `process.env.DB_PASSWORD`. */
const PATH = /^(?:[A-Za-z_$][\w$]*[?!]?\.)+(?=[\w$]*(?:pass|pwd|secret|token|key|cred))[A-Za-z_$][\w$]*[?!]?$/i;
/** A reference by name with no default of its own: `${NAME}`, `${opts.password}`, `${NAME:-}`, or a shell's `$NAME` in capitals (`$ecret1` is a password). */
const REFERENCE = /^(?:\$\{[A-Za-z_$][\w$]*(?:\.[\w$]+)*(?::?-)?\}|\$[A-Z][A-Z0-9_]{2,})$/;
/** A call by a dotted name, the value a line of code gives: `atCut.child(`, `this.#vault.read(`, `a?.b(`. A bare one (`decrypt(`) is none: a password may read so. */
const CALL = /^(?:#?[A-Za-z_$][\w$]*[?!]?\.)+#?[A-Za-z_$][\w$]*(?:\?\.)?(?=\()/;
/** How many strings one gate looks for in the base; past it, each stays a finding. */
const BASE_LOOKUPS = 200;

/** Whether the base commit's tracked text files hold `s` exactly, not as part of a longer word. False where git couldn't say. */
export function heldByBase(input: GateInput): (s: string) => boolean {
  const known = new Map<string, boolean>();
  return (s) => {
    const had = known.get(s);
    if (had !== undefined) return had;
    // A line break would make two patterns of one, either of which would match.
    if (known.size >= BASE_LOOKUPS || s.length > 1000 || /[\r\n\0]/.test(s)) return false;
    const held = input.deps.git(["-C", input.bareRepo, "grep", "-q", "-I", "-w", "-F", "-e", s, input.base, "--"]).code === 0;
    known.set(s, held);
    return held;
  };
}

/**
 * What a piece of one line of code quotes, each string on its own (a template's text between its `${…}`, and what is
 * quoted inside one), and its numbers of six digits or more: what could be a value given there. `after` is the place
 * past the bracket that closes the first one opened. Null when the line doesn't hold the whole of it: a bracket or a
 * quote is left open. A quote in a comment is read as any other, so an apostrophe there reads as one left open.
 */
export function quotedIn(code: string): { strings: string[]; after: number } | null {
  const found: string[] = [];
  /** What is open: `(`, `[`, `{`, or `$` for a template's `${`. */
  const open: string[] = [];
  let after = -1;
  /** Reads a quoted text from just past its quote, or a template's rest from just past a `${…}`; the place after its end or its next `${`, -1 when neither comes. */
  const text = (from: number, quote: string): number => {
    let said = "";
    for (let i = from; i < code.length; i++) {
      if (code[i] === "\\") { said += code.slice(i, i + 2); i++; continue; }
      if (code[i] === quote) { found.push(said); return i + 1; }
      if (quote === "`" && code[i] === "$" && code[i + 1] === "{") { found.push(said); open.push("$"); return i + 2; }
      said += code[i];
    }
    return -1;
  };
  for (let i = 0; i < code.length;) {
    const c = code[i];
    if (c === '"' || c === "'" || c === "`") { i = text(i + 1, c); if (i < 0) return null; continue; }
    if (c === "(" || c === "[" || c === "{") open.push(c);
    else if (c === ")" || c === "]" || c === "}") {
      const was = open.pop();
      if (was === "$") { i = text(i + 1, "`"); if (i < 0) return null; continue; }
      // With none open, it ends what holds the line (`{ password: a.b(c) }`), and the rest is still read.
      if (was !== undefined && open.length === 0 && after < 0) after = i + 1;
    }
    const digits = /^\d[\d_]{5,}/.exec(/[\w$]/.test(code[i - 1] ?? "") ? "" : code.slice(i, i + 200));
    if (digits) { found.push(digits[0]); i += digits[0].length; continue; }
    i++;
  }
  return after >= 0 && open.length === 0 ? { strings: found, after } : null;
}

/**
 * Whether the value at `at` is a call's result and the line gives no value of its own (SMD-5796): a call by a dotted
 * name (CALL), whole on its line, with every string and long number from there to the line's end held by the base. A
 * call alone isn't enough, since its arguments or what is joined to it can be the password. A text joined to the call
 * or given in its place (`+ "…"`, `?? "…"`) is a value of the line's own, held or not. In a text's inline code (an odd
 * backtick before it) the line ends with the code.
 */
function callOfHeldStrings(text: string, at: number, held: (s: string) => boolean): boolean {
  const start = text.lastIndexOf("\n", Math.max(0, at - 1)) + 1;
  const eol = text.indexOf("\n", at);
  let line = text.slice(at, eol < 0 ? text.length : eol);
  const ticks = text.slice(start, at).match(/`/g)?.length ?? 0;
  if (ticks % 2 === 1 && line.includes("`")) line = line.slice(0, line.indexOf("`"));
  if (line.length > 5000 || !CALL.test(line)) return false; // a minified line is not read: its finding stays
  const quoted = quotedIn(line);
  if (quoted === null) return false;
  // What follows the call, to the end of its own part of the line, the calls chained to it taken out.
  let rest = line.slice(quoted.after);
  for (let was = ""; was !== rest;) { was = rest; rest = rest.replace(/\([^()]*\)/g, ""); }
  if (GIVES_A_VALUE.test(/^[^,;)}]*/.exec(rest)?.[0] ?? "")) return false;
  return quoted.strings.every((s) => !/[\p{L}\p{N}]/u.test(s) || held(s));
}

/**
 * Whether a finding is no secret of the branch's (SMD-5314, decided 2026-12-31): the base already holds the flagged
 * string, with the name it stands under, so it is public; or a password's or a credential's name is given a type or
 * another name and no value (`password: string;`, `password: input.password,`, `PGPASSWORD=${PGPASSWORD}`, and
 * `scheme://user:${NAME}@`). A bare word is no such name: `password=hunter` and a constant's name read alike. The scan
 * flags the first thing after the name alone, so in either case a line that goes on to give a value
 * (`password: string = "…"`, `env.DB_PASSWORD ?? "…"`) stays a finding: it is the only sign of the value beside it.
 * Two more under a password's or a credential's name (SMD-5796): a call whose line gives no value the base doesn't
 * hold (callOfHeldStrings), and a value another rule flags for its own shape (`shaped`), which the base holds whole.
 * Such a value is public under any name; one flagged for its name alone (`postgres`) is not.
 */
export function publicOrName(text: string, f: SecretAt, held: (s: string) => boolean, shaped = false): boolean {
  let value = text.slice(f.at, f.end);
  // The scan leaves a closing brace out of a value that runs to a space.
  const end = value.startsWith("${") && !value.endsWith("}") && text[f.end] === "}" ? f.end + 1 : f.end;
  value = text.slice(f.at, end);
  const before = text.slice(text.lastIndexOf("\n", Math.max(0, f.at - 1)) + 1, f.at);
  const rest = /^[^,;)}\n]*/.exec(text.slice(end, end + 1000))?.[0] ?? "";
  const quoted = /["'`]$/.test(before);
  // Before the look at what follows the name: the scan flags a call's own text as far as its first quote, so what
  // follows is the call's arguments, which callOfHeldStrings reads whole.
  if (ASSIGNED.has(f.reason) && !quoted && callOfHeldStrings(text, f.at, held)) return true;
  if (ASSIGNED.has(f.reason) && GIVES_A_VALUE.test(rest)) return false;
  if ((ASSIGNED.has(f.reason) || f.reason === "url with a password") && REFERENCE.test(value)) return true;
  if (ASSIGNED.has(f.reason) && !quoted && (TYPE.test(value) || PATH.test(value))) return true;
  if (ASSIGNED.has(f.reason) && shaped && held(value)) return true;
  if (!NAMED.has(f.reason)) return held(value);
  const lead = LEAD.exec(before)?.[0];
  return lead !== undefined && held(lead + value);
}

/**
 * The rules the gate's scanner names over a text, but those whose every finding there is public or a name
 * (publicOrName). The scanner is asked first, as before; the findings are then read with their places, every one, by
 * the hook's own scan. A rule that scan doesn't name in the text keeps its finding.
 */
export function secretsNew(text: string, scan: ScanSecrets, held: (s: string) => boolean): string[] {
  const reasons = scan(text);
  if (reasons.length === 0) return reasons;
  const all = scanForSecrets(text, { every: true }) as SecretAt[];
  /** Whether a rule that flags a value for its own shape flags the same characters. */
  const shaped = (f: SecretAt): boolean => all.some((g) => !NAMED.has(g.reason) && g.at === f.at && g.end === f.end);
  return reasons.filter((r) => {
    const of = all.filter((f) => f.reason === r);
    return of.length === 0 || !of.every((f) => publicOrName(text, f, held, shaped(f)));
  });
}

/**
 * The secret check: every commit's added lines and file names, every commit's whole object (its header and message), and
 * the worker's report, each scanned with the session hook's scanner. In the added lines and the report, what the base
 * already holds, a password's type or name, and a call that gives it no new string are let by (secretsNew, SMD-5314,
 * SMD-5796); a commit's object has no such allowance.
 */
export function checkSecrets(input: GateInput, commits: CommitInfo[], read = readCommitTexts(input, commits)): Check {
  const { deps } = input;
  const added = read.texts.map((t) => t.added.join("\n")).join("\n");
  const objects = read.texts.map((t) => t.object).join("\n");
  const held = heldByBase(input);
  const findings = [
    ...read.unread,
    ...secretsNew(added, deps.scanSecrets, held).map((r) => `added: ${r}`),
    ...deps.scanSecrets(objects).map((r) => `message: ${r}`),
    ...secretsNew(input.workerReport, deps.scanSecrets, held).map((r) => `report: ${r}`),
  ];
  return findings.length === 0 ? ok("no secret in the commits, messages or report") : bad("no secret in the commits, messages or report", findings.join("; "));
}

/**
 * This host's names a commit could add (SMD-5270): those the base doesn't already hold as a word of its own, in any
 * case, in its files' text. One the base holds is public already, and refusing it would refuse an edit near it, as the
 * user name would be (run.ts `RunDeps.hostUser`); a name of an ordinary word, which ordinary text holds, is left to
 * the PR body's scrub. Held only inside longer words (`ian` in `median`) is not held: the commit check finds the name
 * where no letter or digit adjoins it (text.ts hostNameIn), so the base is searched for whole words too (`-w`; review
 * pass 1). A name the base's search couldn't answer for is looked for.
 */
export function hostNamesToFind(input: GateInput): string[] {
  return input.hostNames.filter((n) => input.deps.git(["-C", input.bareRepo, "grep", "-q", "-I", "-i", "-w", "-F", "-e", n, input.base, "--"]).code !== 0);
}

/**
 * The host-path check (SMD-5199): no commit's object (its message and header) or added lines, its files' names among
 * them, holds one of this host's own paths, or one of its names the base doesn't (hostNamesToFind, SMD-5270). The
 * runner can't rewrite a commit without changing what the gate passed, so a path or name there fails the gate, as a
 * secret does, where the PR body's are replaced (publish.ts). The detail says where each was, the commit and its
 * message or the file of the line, with the path's placeholder or `<host>` and never the path or the name: a file's
 * name is shown with the host's paths and names in it replaced. A commit the gate couldn't read fails the secret
 * check, not this one, so this one's detail names only paths and names found.
 */
export function checkHostPaths(input: GateInput, commits: CommitInfo[], read = readCommitTexts(input, commits)): Check {
  const names = hostNamesToFind(input);
  const found = (text: string): string[] => [...hostPathsIn(text, input.hostPaths), ...(hostNameIn(text, names) ? ["<host>"] : [])];
  const places: string[] = [];
  for (const t of read.texts) {
    const at = t.hash.slice(0, 8);
    const inObject = found(t.object);
    if (inObject.length > 0) places.push(`${at}'s message (${inObject.join(", ")})`);
    // The lines as the file holds them, git's `+` taken off, so a name a file wraps across two lines (the computer name's
    // words) is found in its lines joined (review pass 2). The commit's lines read whole first: only a commit holding a
    // path or name is read by file for where.
    const plain = (line: string): string => (line.startsWith("+") ? line.slice(1) : line);
    if (found(t.added.map(plain).join("\n")).length === 0) continue;
    // The added lines by file: a `diff --git` line starts each file's, and is itself the file's name, as is its `+++`.
    let file = "";
    const byFile = new Map<string, string[]>();
    for (const line of t.added) {
      // `a/<name> b/<name>` is the one name, shown once; a name git quoted, or two that differ, are shown as git gave them.
      if (line.startsWith("diff --git ")) file = line.slice("diff --git ".length).replace(/^a\/(.*) b\/\1$/, "$1");
      const lines = byFile.get(file) ?? [];
      lines.push(plain(line));
      byFile.set(file, lines);
    }
    for (const [f, lines] of byFile) {
      // A path is looked for line by line, as it can't span one; a name in the file's lines joined.
      const ws = new Set([...lines.flatMap((l) => hostPathsIn(l, input.hostPaths)), ...(hostNameIn(lines.join("\n"), names) ? ["<host>"] : [])]);
      if (ws.size > 0) places.push(`${at}, ${shown(scrubHostName(scrubHost(f, input.hostPaths), names), 120)} (${[...ws].join(", ")})`);
    }
  }
  if (places.length === 0) return ok(HOST_PATH_CHECK);
  const more = places.length - HOST_PATH_PLACES;
  return bad(HOST_PATH_CHECK, `${places.slice(0, HOST_PATH_PLACES).join("; ")}${more > 0 ? `; and ${more} more` : ""}`);
}

/** The work check: the worker's report carries each Verify item's status, and every review finding is fixed or listed for the PR body. */
export function checkWork(input: GateInput): Check[] {
  const checks: Check[] = [];
  const report = input.workerReport.trim();
  checks.push(report !== "" ? ok("the worker left a report") : bad("the worker left a report", "the report is empty"));
  // Each Verify item's status is the worker's to give; the gate holds that the report is present and names each item, so
  // the PR body and CI (which runs the checks) and the human reviewer judge whether each is truly met — the gate does
  // not run the branch's code (docs, "The gate").
  const unmentioned = input.ticket.verify.filter((v) => v.trim() !== "" && !mentionsVerify(report, v));
  checks.push(unmentioned.length === 0 ? ok("the report addresses each Verify item", `${input.ticket.verify.length} item(s)`) : bad("the report addresses each Verify item", `${unmentioned.length} unaddressed: ${unmentioned.map((v) => shown(v, 60)).join(" | ")}`));
  const openUnlisted = input.reviewFindings.filter((f) => !f.fixed && f.summary.trim() === "");
  checks.push(openUnlisted.length === 0 ? ok("every review finding is fixed or listed", `${input.reviewFindings.filter((f) => f.fixed).length} fixed, ${input.reviewFindings.filter((f) => !f.fixed).length} listed`) : bad("every review finding is fixed or listed", "an open finding has no text to list"));
  return checks;
}

/** Whether a report addresses a Verify item: it shares a run of the item's distinctive words (a loose surface check; CI and the reviewer judge the substance). */
export function mentionsVerify(report: string, item: string): boolean {
  const words = item.toLowerCase().match(/[a-z0-9_]{4,}/g) ?? [];
  if (words.length === 0) return true;
  const hay = report.toLowerCase();
  const hit = words.filter((w) => hay.includes(w)).length;
  return hit >= Math.max(1, Math.ceil(words.length * 0.4));
}

/** The whole gate: every check, pass only if all pass, and the CI-check files for the PR body. Told of step 7's merge, its own two checks come first (`checkStep7Merge`). */
export function gate(input: GateInput): GateResult {
  const baseMerge = checkBaseMerge(input);
  const step7 = checkStep7Merge(input);
  const branch = checkBranch(input);
  const diff = checkDiff(input, branch.commits);
  const read = readCommitTexts(input, branch.commits);
  const secrets = checkSecrets(input, branch.commits, read);
  const hostPaths = checkHostPaths(input, branch.commits, read);
  const work = checkWork(input);
  const checks = [...baseMerge, ...step7, ...branch.checks, ...diff.checks, secrets, hostPaths, ...work];
  return { pass: checks.every((c) => c.pass), checks, ciCheckFiles: diff.ciCheckFiles };
}
