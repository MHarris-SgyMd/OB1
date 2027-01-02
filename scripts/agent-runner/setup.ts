#!/usr/bin/env -S bun --no-env-file --config=/dev/null --no-install
/**
 * setup.ts — place and check the runner's identities (SMD-4089): the agent-kind brain key, the Linear key, the
 * Anthropic API key, the GitHub App's private key, and a GitHub read token, which a rework round needs (`live-run.ts
 * --rework` and a round's step 8 read its PR's feedback with it) and a first run and the dry run may go without (it
 * raises their GitHub rate limit, and without it the dry run's rework lines read no PR feedback), each in its own 0600
 * file under the runner's directory. Creating the accounts and minting the keys is the maintainer's, on
 * the brain host (docs/work-claims.md, "Keys"); this tool only writes a minted secret into the right file, by the key's
 * own shape, without ever printing it, and verifies it through the runner's own owner-only read (dry-run.ts) — so a
 * value it accepts is one the runner will read. Rotation is the same two steps: install the new value, then verify.
 * The secret is read from the clipboard (pbpaste) or, with --stdin, from stdin; it never passes on the command line,
 * and no command here echoes it.
 *
 * Each command is started as the dry run is, reading no ambient config and fetching no package an import can't find,
 * and refuses a start without those three flags (startRefusal; SMD-5376 PR 2b):
 *
 *   bun --no-env-file --config=/dev/null --no-install scripts/agent-runner/setup.ts <command>
 *
 *   dirs                        # make the directory (0700), idempotent
 *   install linear              # copy the key to the clipboard first; this reads it
 *   install brain --stdin       # or read the key from stdin
 *   install github-app          # the App's private key (.pem), from the clipboard or --stdin
 *   verify                      # each secret present, 0600, right shape, what the probe stamp says of its binary
 *                               # and install, and the job
 *   claude <path>               # the runner's own copy of that Claude Code (SMD-4491)
 *   checkout [--commit <sha>]   # the runner's own checkout, made or moved (SMD-4491), its run-time packages
 *                               # installed (SMD-5376)
 *   check-github-app            # the App as decision 13 needs it, and the rulesets its first publish waits on
 *                               # (network; gh for rulesets)
 *   schedule [--publish]        # the launchd job, a tick every 15 minutes (cut 3c-3)
 *   unschedule [--now]          # the job unloaded and its plist deleted
 *
 * The self-check alone needs no flag: it runs offline, on fixtures of its own.
 *
 *   bun scripts/agent-runner/setup.ts --self-check
 */

import { spawnSync } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  linkSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { KEY_FILES, KEY_SHAPES, noRedirect, parseConfig, privateDirProblem, readKey, readOwnedFile, RUNNER_DIR } from "./dry-run.ts";
import { NOT_JSON, SAFE_REQUEST, TIME_LIMITS, jsonOf, type Config, type Fetch } from "./facts.ts";
import { APP_KEY_FILE, APP_PERMISSIONS, PEM_SHAPE, appJwt, botLogin, canSign, installationRepos, installationToken, revokeToken, said, type App } from "./github.ts";
import { fixtureGit } from "./fixture-git.ts";
import { START_FLAGS, startFlagsProblem } from "./guard.ts";
import { hoursText, isDefaultHours, isDefaultLimits, limitsText, limitsWarnings } from "./gates.ts";
import type { GitRun } from "./gate.ts";
import { CLAUDE_DIR, INSTALL_DIR, INSTALL_MAKING, INSTALL_REF, TIDY_PENDING, claudeVersion, copyClaude, hostNow, makeInstall, packagesLine, runPackagesProblem, scriptsProblem, stampReport } from "./install.ts";
import { MANIFEST_KEYS, PACKAGES_DIR, PACKAGES_INSTALL_MS, PACKAGE_MAX_BYTES, PACKAGE_MAX_FILES, PACKAGES_MAKING, PACKAGES_RECORD, PACKAGES_RUNNER_DIR, STAGE_CACHE, STAGE_HOME, STAGE_WORK, bunPackagesInstall, dropStaged, packagesHeld, packagesProblem, packagesReport, pinsOf, putPackages, readPackagesRecord, stagePackages, treeDigest, type PackagesInstall } from "./install-packages.ts";
import { STATE_DIR, ensureBareRepo, gitRunner, installDir, lockBareRepo } from "./live-run.ts";
import { STAMP_FILE, type Host } from "./probes.ts";
import { jobReport, schedule, unschedule, type Launchctl } from "./schedule.ts";
import { PLAIN_PATH, PROFILE_FILES, sha256Hex } from "./profile.ts";

/** The Anthropic key isn't one the runner reads (Claude Code reads it through apiKeyHelper), so it isn't in KEY_FILES; it lives beside the others. */
const ANTHROPIC = { file: "anthropic.key", shape: /^sk-ant-[A-Za-z0-9_-]{16,}$/ } as const;

/** Which identity: the three keys the runner reads at start, the Anthropic key apiKeyHelper reads, and the App's key the publish reads. */
export type Which = keyof typeof KEY_FILES | "anthropic" | "github-app";
export const WHICHES: Which[] = [...(Object.keys(KEY_FILES) as (keyof typeof KEY_FILES)[]), "anthropic", "github-app"];
/**
 * May be missing for `verify`: `github.token`, a read token, which a first run and the dry run may go without, since it
 * raises their GitHub rate limit (decision 13, amended 2026-11-24) and only the dry run's rework lines read with it,
 * but which a rework round needs (`live-run.ts --rework` refuses without it, and a round's step 8 reads the PR's feedback with it; SMD-5327 PR 2d); and the App's
 * key, which nothing reads before the first live publish (check-github-app checks it then). `verify` says
 * why of each (`MISSING_SAYS`).
 */
export const OPTIONAL: Which[] = ["github", "github-app"];
/** What `verify` says of a missing key it doesn't fail (SMD-5327 PR 2d review pass 4: `github.token` is no longer "optional" alone). */
export const MISSING_SAYS: Partial<Record<Which, string>> = {
  github: "needed by a rework round (live-run.ts --rework and its step 8); a first run and the dry run may go without it, as it raises their GitHub rate limit, though the dry run's rework lines then read no PR feedback",
  "github-app": "optional until the first live publish",
};

/** `verify`'s line for one key, and whether it fails `verify`: a key it may go without, missing, says why (`MISSING_SAYS`) and fails nothing (SMD-5327 PR 2d review pass 5: built here, so a row reads it). */
export function keyLine(which: Which, r: { ok: boolean; detail: string }): { text: string; fails: boolean } {
  const mark = r.ok ? "✓" : r.detail === "missing" ? "·" : "✗";
  const optionalMissing = OPTIONAL.includes(which) && r.detail === "missing";
  return { text: `${mark} ${spec(which).file}: ${r.detail}${optionalMissing ? ` (${MISSING_SAYS[which] ?? "optional"})` : ""}`, fails: !r.ok && !optionalMissing };
}

/** `verify`'s last line where nothing failed. */
export const VERIFY_READY = "every identity a run needs present and valid (those it may go without as shown), and the probe stamp covers a run from this checkout";

/** A key's file, its shape, and how to describe the shape in a message (never a value). */
export function spec(which: Which): { file: string; shape: RegExp; label: string } {
  if (which === "anthropic") return { file: ANTHROPIC.file, shape: ANTHROPIC.shape, label: "sk-ant-…" };
  if (which === "github-app") return { file: APP_KEY_FILE, shape: PEM_SHAPE, label: "the App's PEM private key" };
  const label = which === "linear" ? "lin_api_… or lin_oauth_…" : which === "brain" ? "64 hex (keygen.ts)" : "a read token, ghp_… or github_pat_…";
  return { file: KEY_FILES[which], shape: KEY_SHAPES[which], label };
}

/** The secret to install: the clipboard by default, or stdin with --stdin. Never echoed. */
export function readSecret(source: "clipboard" | "stdin"): string {
  if (source === "stdin") {
    try {
      return readFileSync(0, "utf8");
    } catch (e) {
      throw new Error(`couldn't read the key from stdin (${(e as Error).message})`);
    }
  }
  const r = spawnSync("pbpaste", { encoding: "utf8", maxBuffer: 1 << 20 });
  if (r.error || r.status !== 0) {
    throw new Error(`couldn't read the clipboard with pbpaste (${r.error?.message ?? `exit ${r.status}`}); copy the key and retry, or pass --stdin`);
  }
  return r.stdout ?? "";
}

/** Verify one identity through the runner's own owner-only read: present, 0600, one link, of the key's shape. Never throws, never shows the value. */
export function verifyOne(dir: string, which: Which): { ok: boolean; detail: string } {
  try {
    if (which === "anthropic" || which === "github-app") {
      const s = spec(which);
      const text = readOwnedFile(join(dir, s.file), true);
      if (text === null) return { ok: false, detail: "missing" };
      if (!s.shape.test(text.trim())) return { ok: false, detail: `present but not ${which === "anthropic" ? "an sk-ant-… key" : "a PEM private key"} (value not shown)` };
      if (which === "github-app" && !canSign(text.trim())) return { ok: false, detail: "present and PEM-shaped, but not a private key that can sign (value not shown)" };
      return { ok: true, detail: `present · 0600 · owner-only · ${s.label}` };
    }
    const value = readKey(dir, which);
    if (value === null) return { ok: false, detail: "missing" };
    return { ok: true, detail: `present · 0600 · owner-only · ${spec(which).label}` };
  } catch (e) {
    return { ok: false, detail: (e as Error).message };
  }
}

/**
 * `verify`'s line for the config: whether it reads, and the spending limits a run and the day are held to (SMD-4963),
 * and the hours a run may start in (SMD-4962), so a change to its `limits` or `hours` shows before the next tick. A config that is missing or refused is ✗, with why. A limit
 * at ten times its default or more is a warning (gates.ts `limitsWarnings`): said, not a failure, since it is used.
 */
export function configFinding(dir: string, home: string): { ok: boolean; text: string; warnings: string[] } {
  const path = join(dir, "config.json");
  try {
    const text = readOwnedFile(path, false);
    if (text === null) return { ok: false, text: `config.json: missing (${path})`, warnings: [] };
    const cfg = parseConfig(text, home);
    if ("error" in cfg) return { ok: false, text: `config.json: ${cfg.error}`, warnings: [] };
    return { ok: true, text: `config.json: reads · limits ${limitsText(cfg.limits)}${isDefaultLimits(cfg.limits) ? " (the defaults)" : " (set in config.json)"} · hours ${hoursText(cfg.hours)}${isDefaultHours(cfg.hours) ? " (the default)" : " (set in config.json)"}`, warnings: limitsWarnings(cfg.limits) };
  } catch (e) {
    return { ok: false, text: `config.json: ${(e as Error).message}`, warnings: [] };
  }
}

/** A PEM as GitHub's download or a clipboard may carry it: a BOM, CRLF line ends and trailing spaces taken out. */
export function normalizePem(value: string): string {
  return value.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n").map((l) => l.trimEnd()).join("\n").trim();
}

/** Install a secret value into its 0600 file, by its shape, read back through the runner's own check. The value is never printed. */
export function installValue(dir: string, which: Which, value: string): { file: string; bytes: number } {
  const s = spec(which);
  const v = which === "github-app" ? normalizePem(value) : value.trim();
  if (!v) throw new Error(`there was nothing to write for the ${which} key (clipboard or stdin was empty)`);
  if (!s.shape.test(v)) throw new Error(`that value isn't shaped like a ${which} key (expected ${s.label}); nothing written, and the value is not shown`);
  // Checked before the write, so a key that can't sign never replaces one that can (a rotation's old key is then intact).
  if (which === "github-app" && !canSign(v)) throw new Error("that PEM isn't an RSA private key that can sign the App's JWT; nothing written, and the value is not shown");
  writeSecretFile(dir, s.file, `${v}\n`);
  const back = verifyOne(dir, which);
  if (!back.ok) throw new Error(`stored ${s.file}, but it didn't read back cleanly: ${back.detail}`);
  return { file: s.file, bytes: v.length };
}

/**
 * Write a secret to `<dir>/<file>` whole or not at all: to a new file beside it (0600, opened exclusively, never
 * through a link), synced, renamed over the old, and the directory synced. A link or anything but a plain file at the
 * path is refused, never written through or over. A write or a rename that fails removes the new file and leaves the old
 * in place; a hard link to the old file keeps its content. Temp files an interrupted install left (`.<file>.<pid>.<hex>.tmp`,
 * each holding a secret) are removed first. `rename` is injected so the self-check can fail it.
 */
export function writeSecretFile(dir: string, file: string, data: string, rename: (from: string, to: string) => void = renameSync): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const path = join(dir, file);
  const tempName = new RegExp(`^\\.${file.replace(/[.]/g, "\\.")}\\.\\d+\\.[0-9a-f]{12}\\.tmp$`);
  for (const name of readdirSync(dir)) if (tempName.test(name)) rmSync(join(dir, name), { force: true });
  let st: ReturnType<typeof lstatSync> | null = null;
  try {
    st = lstatSync(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw new Error(`${path} can't be read (${(e as NodeJS.ErrnoException).code})`);
  }
  if (st?.isSymbolicLink()) throw new Error(`${path} is a symlink; refusing to write a secret through it`);
  if (st && !st.isFile()) throw new Error(`${path} is not a regular file; refusing to write a secret over it`);
  const tmp = join(dir, `.${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  let fd: number;
  try {
    fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  } catch (e) {
    throw new Error(`${dir} can't take a new file (${(e as NodeJS.ErrnoException).code}); nothing written, the old ${file} in place`);
  }
  try {
    const buf = Buffer.from(data);
    for (let off = 0; off < buf.length; ) off += writeSync(fd, buf, off);
    fsyncSync(fd);
  } catch (e) {
    closeSync(fd);
    rmSync(tmp, { force: true });
    throw new Error(`the new ${file} couldn't be written (${(e as NodeJS.ErrnoException).code ?? "error"}); the old one is in place`);
  }
  closeSync(fd);
  try {
    rename(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw new Error(`the new ${file} couldn't take the old one's place (${(e as NodeJS.ErrnoException).code ?? "error"}); the old one is in place`);
  }
  chmodSync(path, 0o600);
  // The rename reaches the disk with the directory's own sync (best effort: macOS's fsync doesn't flush the drive's cache).
  try {
    const dfd = openSync(dir, constants.O_RDONLY);
    try {
      fsyncSync(dfd);
    } finally {
      closeSync(dfd);
    }
  } catch {
    // A filesystem that can't sync a directory still has the file renamed.
  }
}

/** Install from the clipboard or stdin. */
export function install(dir: string, which: Which, source: "clipboard" | "stdin"): { file: string; bytes: number } {
  return installValue(dir, which, readSecret(source));
}

/** What `check-github-app` reads, gathered first so `appFindings` judges it offline. Each field null when it couldn't be read. */
export type AppFacts = {
  /** GET /app, with the App's JWT: its slug and the permissions it was given. */
  app: { slug?: unknown; permissions?: unknown } | null;
  /** GET /app/installations/<id>, with the JWT: which repositories it was installed on. */
  installation: { repository_selection?: unknown } | null;
  /** GET /installation/repositories, with an installation token: the repositories it reaches. */
  repos: string[] | null;
  /** The repo's rulesets, each read whole (with the maintainer's gh, which sees their bypass lists). */
  rulesets: { name?: unknown; target?: unknown; enforcement?: unknown; conditions?: unknown; rules?: unknown; bypass_actors?: unknown }[] | null;
  /** GET /users/<slug>[bot], unauthenticated: the App's bot user, whose id names it in the sessions' commits. Absent in facts read before cut 3b-2a. */
  bot?: { id?: unknown; login?: unknown; type?: unknown } | null;
  /** Why a field above is null, when the reader knows: GitHub's status, the transport's words, gh's. */
  why?: { app?: string; installation?: string; repos?: string; rulesets?: string; bot?: string };
};

/**
 * The refs a fence must cover, by the ruleset patterns that cover the whole of them. Read as a fixed list, not by
 * translating GitHub's fnmatch (its `**`, its leading-dot rule and its unsupported `[^...]` differ from any regex this
 * code would write, review pass 3): a ruleset counts as covering only if it includes one of these.
 */
export const COVERS = {
  /** Every tag `release.yml` starts on (`v[0-9]*`). */
  releaseTags: ["~ALL", "refs/tags/*", "refs/tags/**", "refs/tags/v*", "refs/tags/v[0-9]*"],
  /** main, this repo's default branch. */
  main: ["~ALL", "~DEFAULT_BRANCH", "refs/heads/main", "refs/heads/*", "refs/heads/**"],
} as const;

/**
 * Whether an exclude pattern might take out some of the refs a fence covers, read with suspicion: `~ALL`, a pattern of
 * GitHub's own form for them, one not under `refs/`, or one whose literal start (to its first `*`, `?`, `[` or `\\`)
 * could begin one of those refs. Only an exclude that plainly can't reach them (`refs/tags/nightly-*` for the release
 * tags) is let pass, so a misread exclude fails the check rather than passing it.
 */
export function excludeMayReach(pattern: string, fence: keyof typeof COVERS): boolean {
  if (pattern === "~ALL") return true;
  if (pattern.startsWith("~")) return fence === "main" ? pattern === "~DEFAULT_BRANCH" : false;
  if (!pattern.startsWith("refs/")) return true;
  const literal = pattern.slice(0, pattern.search(/[*?[\\]/) < 0 ? pattern.length : pattern.search(/[*?[\\]/));
  const wild = literal.length < pattern.length;
  if (fence === "main") return wild ? "refs/heads/main".startsWith(literal) : literal === "refs/heads/main";
  // A release tag is refs/tags/v<digit>…: the literal reaches one if it starts one, or one could start with it.
  if ("refs/tags/v".startsWith(literal)) return true;
  return /^refs\/tags\/v[0-9]/.test(literal);
}

/** Where macOS keeps the automounter's master map. */
export const AUTO_MASTER = "/etc/auto_master";
/** The program that lists the live mounts, run with no shell and no argument. */
export const MOUNT = "/sbin/mount";
/** The remedy for a host map, wherever it is found. */
const AUTOMOUNT_REMEDY = "comment its line out in /etc/auto_master (or remove it from the directory service's auto_master), then run `sudo automount -vc`";

/**
 * The automounter's map file, judged for the runner's host (SMD-5021). A `-hosts` map (macOS's default `/net` line)
 * makes automountd look up any name under its mount point as a host. Claude Code checks a file tool's path before any
 * hook runs, and any command the sandbox runs that stats such a path makes automountd act outside the sandbox, so a
 * worker's `/net/<data>.example/x` would carry `<data>` out by DNS whatever the guard decides. The host keeps no such
 * line: comment it out in /etc/auto_master, then `sudo automount -vc`. A line mounting `/net` (or its Data-volume
 * form, with or without a trailing slash, in any case) with another map is refused too, as is a map that couldn't be
 * read. A line ending in a backslash goes on in the next, as automount reads it. This reads the file alone: a map
 * that `+auto_master` brings in from the directory service, and a change not yet applied, show only in the live
 * mounts (`mountsFinding`). Pure: given the file's text, or null when it couldn't be read.
 */
export function automountFinding(text: string | null): { ok: boolean; text: string } {
  if (text === null) return { ok: false, text: `automount: ${AUTO_MASTER} couldn't be read, so whether a host map (/net) is active is unknown (SMD-5021)` };
  const active = text
    .replace(/\\\r?\n/g, " ")
    .split("\n")
    .map((l) => l.replace(/#.*$/, "").trim())
    .filter((l) => l !== "")
    .map((l) => l.split(/\s+/));
  const isNet = (point: string) => ["/net", "/system/volumes/data/net"].includes(point.replace(/\/+$/, "").toLowerCase());
  const hostLines = active.filter((f) => f[1] === "-hosts" || isNet(f[0] ?? ""));
  if (hostLines.length === 0) return { ok: true, text: `automount: ${AUTO_MASTER} has no host map and doesn't mount /net (SMD-5021)` };
  const lines = hostLines.map((f) => `${said(f[0] ?? "", 60)} ${said(f[1] ?? "", 30)}`).join(", ");
  return { ok: false, text: `automount: ${AUTO_MASTER} maps ${lines}, so a worker's file tool or command could send a name out by DNS: ${AUTOMOUNT_REMEDY} (SMD-5021)` };
}

/**
 * The live mounts, judged for the runner's host (SMD-5021): `/sbin/mount`'s output, where an automounted map shows as
 * `map -hosts on /net (autofs, automounted, nobrowse)`. A mount of the `-hosts` map fails, naming its mount point: the
 * map file can say otherwise when a change wasn't applied (`sudo automount -vc`), or when the directory service's
 * `+auto_master` brings the map in. Pure: given the output, or null when the program couldn't be run.
 */
export function mountsFinding(text: string | null): { ok: boolean; text: string } {
  if (text === null) return { ok: false, text: `automount: ${MOUNT} couldn't be run, so whether a host map is mounted is unknown (SMD-5021)` };
  const points = text
    .split("\n")
    .map((l) => /^map\s+(\S+)\s+on\s+(.+?)\s+\([^()]*\)\s*$/.exec(l.trim()))
    .filter((m): m is RegExpExecArray => m !== null && m[1] === "-hosts")
    .map((m) => said(m[2] ?? "", 60));
  if (points.length === 0) return { ok: true, text: `automount: ${MOUNT} shows no host map mounted (SMD-5021)` };
  return { ok: false, text: `automount: ${MOUNT} shows the host map mounted on ${points.join(", ")}, so a worker's file tool or command could send a name out by DNS: ${AUTOMOUNT_REMEDY} (SMD-5021)` };
}

/**
 * The runner's own directories, judged plain (SMD-5021): letters, digits and `_ . @ + -` alone, as `profile.ts` holds
 * a session's paths. The guard refuses any path past printable ASCII, so a session under a directory that held one
 * could do nothing, and `profile.ts` refuses to start it; this says so before a run. Pure: given each directory by name.
 */
export function plainDirsFinding(dirs: Record<string, string>): { ok: boolean; text: string } {
  const bad = Object.entries(dirs).filter(([, d]) => !PLAIN_PATH.test(d));
  if (bad.length === 0) return { ok: true, text: `paths: ${Object.keys(dirs).join(", ")} are plain (letters, digits and _ . @ + - alone) (SMD-5021)` };
  return { ok: false, text: `paths: ${bad.map(([name, d]) => `${name} (${said(d, 80)})`).join(", ")} ${bad.length === 1 ? "isn't" : "aren't"} plain: the guard refuses a path past printable ASCII and profile.ts one with a space or shell character, so move ${bad.length === 1 ? "it" : "them"} to a plain path (SMD-5021)` };
}

/**
 * Judge the App and the repo's rulesets against decision 13 as amended: the lines `check-github-app` prints, each
 * ✓ or ✗, and whether all the required ones hold. Pure, so the self-check covers every verdict offline.
 *   - the App is the configured one, holds contents and pull_requests write and nothing more (no `workflows`, no
 *     `administration`), and is installed on this repo alone;
 *   - every `v*` tag's creation, update and deletion is restricted by an active tag ruleset the App can't bypass,
 *     so the App can't start a release (a moved tag is a push, as a new one is): `.github/rulesets/tags.json`;
 *   - main's update is restricted by an active ruleset the App can't bypass, so it can't merge whatever
 *     approvals it holds (its `pull_requests: write` could approve a PR, and an approval counts):
 *     `.github/rulesets/main-merge.json`, beside `main.json`, which it leaves as it is.
 * Rules stack across rulesets, as GitHub applies them. A ruleset covers a fence's refs only by an include from `COVERS`
 * and no exclude `excludeMayReach` suspects. A ruleset whose bypass list the reader couldn't see (GitHub shows it only
 * to a caller with write access to the ruleset) is not taken as one the App can't bypass; nor is one that a repository
 * role short of admin may bypass, since whether that reaches an App's installation isn't documented.
 */
export function appFindings(facts: AppFacts, cfg: { repo: string; githubAppId: string; githubAppSlug: string; githubAppBotUserId: string | null }): { ok: boolean; lines: string[] } {
  const lines: string[] = [];
  let ok = true;
  const say = (good: boolean, text: string): void => {
    if (!good) ok = false;
    lines.push(`${good ? "✓" : "✗"} ${text}`);
  };
  const because = (k: keyof NonNullable<AppFacts["why"]>): string => (facts.why?.[k] ? ` (${facts.why[k]})` : "");
  if (facts.app === null) say(false, `the App couldn't be read with its JWT (GET /app)${because("app")}: a 401 means githubAppId or github-app.pem is wrong`);
  else {
    say(facts.app.slug === cfg.githubAppSlug, `the App's slug is ${said(JSON.stringify(facts.app.slug ?? null), 80)} (the config says ${cfg.githubAppSlug})`);
    const perms = facts.app.permissions && typeof facts.app.permissions === "object" ? (facts.app.permissions as Record<string, unknown>) : {};
    // Each permission that differs from decision 13's, said once: one the App shouldn't hold, or one at the wrong level.
    const off = [...new Set([...Object.keys(perms), ...Object.keys(APP_PERMISSIONS)])]
      .filter((k) => perms[k] !== APP_PERMISSIONS[k] && !(k === "metadata" && perms[k] === undefined))
      .map((k) => (Object.hasOwn(APP_PERMISSIONS, k) ? `${k}: ${perms[k] === undefined ? "none" : said(perms[k], 40)} (needs ${APP_PERMISSIONS[k]})` : `${said(k, 40)}: ${said(perms[k], 40)} (allowed: none)`));
    say(off.length === 0, off.length ? `the App's permissions are not decision 13's: ${off.join(", ")}` : "the App holds contents and pull_requests write, metadata read, and nothing else (no workflows, no administration)");
  }
  // The bot user the sessions commit as (live-run.ts `runBot`): its id is the config's, so GitHub shows the commits as
  // the App's.
  const login = botLogin(cfg.githubAppSlug);
  if (cfg.githubAppBotUserId === null) say(false, `the config gives no githubAppBotUserId, so the sessions commit as a placeholder, not as ${login}: add the id GitHub answers for GET /users/${login}${facts.bot && typeof facts.bot.id === "number" && facts.bot.login === login ? ` (${facts.bot.id})` : ""}`);
  else if (!facts.bot) say(false, `the App's bot user couldn't be read (GET /users/${login})${because("bot")}`);
  else {
    const same = facts.bot.login === login && facts.bot.type === "Bot" && String(facts.bot.id) === cfg.githubAppBotUserId && typeof facts.bot.id === "number";
    say(same, same ? `the App's bot user is ${login}, id ${cfg.githubAppBotUserId}: the sessions' commits are attributed to it` : `the App's bot user is ${said(JSON.stringify(facts.bot.login ?? null), 80)}, type ${said(JSON.stringify(facts.bot.type ?? null), 20)}, id ${said(JSON.stringify(facts.bot.id ?? null), 30)}, not ${login} (a Bot) with the config's githubAppBotUserId ${cfg.githubAppBotUserId}`);
  }
  if (facts.installation === null) say(false, `the installation couldn't be read (GET /app/installations/<id>)${because("installation")}: a 404 means githubAppInstallationId is wrong`);
  else say(facts.installation.repository_selection === "selected", `the App is installed on selected repositories (it says ${said(JSON.stringify(facts.installation.repository_selection ?? null), 40)})`);
  if (facts.repos === null) say(false, `the installation's repositories couldn't be read with an installation token${because("repos")}`);
  else {
    const alone = facts.repos.length === 1 && facts.repos[0].toLowerCase() === cfg.repo.toLowerCase();
    say(alone, `the installation reaches ${alone ? `${cfg.repo} alone` : `${facts.repos.slice(0, 10).map((r) => said(r, 100)).join(", ") || "nothing"}${facts.repos.length > 10 ? ` and ${facts.repos.length - 10} more` : ""}, not ${cfg.repo} alone`}`);
  }

  if (facts.rulesets === null) {
    say(false, `the repo's rulesets couldn't be read with gh${because("rulesets")}`);
    return { ok, lines };
  }
  const active = facts.rulesets.filter((r) => r.enforcement === "active");
  type Rs = (typeof active)[number];
  const bypassSeen = (r: Rs): boolean => Array.isArray(r.bypass_actors);
  // The App itself, or a repository role short of admin (5), which might take in its installation: either counts as the App's bypass.
  const appBypasses = (r: Rs): boolean =>
    bypassSeen(r) &&
    (r.bypass_actors as { actor_type?: unknown; actor_id?: unknown }[]).some(
      (a) => (a?.actor_type === "Integration" && said(a?.actor_id) === cfg.githubAppId) || (a?.actor_type === "RepositoryRole" && said(a?.actor_id) !== "5"),
    );
  const ruleTypes = (r: Rs): string[] => (Array.isArray(r.rules) ? (r.rules as { type?: unknown }[]).map((x) => (typeof x?.type === "string" ? x.type : "")) : []);
  const patterns = (r: Rs, key: "include" | "exclude"): string[] => {
    const c = r.conditions as { ref_name?: Record<string, unknown> } | undefined;
    const v = c?.ref_name?.[key];
    return Array.isArray(v) ? v.map((x) => (typeof x === "string" ? x : said(x))) : [];
  };
  const covers = (r: Rs, fence: keyof typeof COVERS): boolean =>
    patterns(r, "include").some((p) => (COVERS[fence] as readonly string[]).includes(p)) && !patterns(r, "exclude").some((p) => excludeMayReach(p, fence));
  /**
   * Whether each rule in `types` holds over the whole fence from some active ruleset of `target` that covers it and
   * that the App can't bypass. "unseen" when the only rulesets that would hold a rule hide their bypass lists from the
   * reader.
   */
  const fenced = (target: string, fence: keyof typeof COVERS, types: string[]): "yes" | "no" | "unseen" => {
    let unseen = false;
    for (const t of types) {
      const holding = active.filter((r) => r.target === target && covers(r, fence) && ruleTypes(r).includes(t));
      if (holding.some((r) => bypassSeen(r) && !appBypasses(r))) continue;
      if (holding.some((r) => !bypassSeen(r))) unseen = true;
      else return "no";
    }
    return unseen ? "unseen" : "yes";
  };

  // The tag fence: every v* tag release.yml starts on, its creation, update and deletion restricted, past the App's reach.
  const tags = fenced("tag", "releaseTags", ["creation", "update", "deletion"]);
  if (tags === "yes") say(true, "the v<digit> tags a release starts from: their creation, update and deletion are restricted by a tag ruleset the App can't bypass");
  else if (tags === "unseen") say(false, "a tag ruleset restricts v* tags, but its bypass list couldn't be read (gh must have write access to it): the App may be on it");
  else say(false, "no active tag ruleset the App can't bypass restricts creating, moving and deleting every v* tag: the App could push or move one and start a release (.github/rulesets/tags.json)");

  // The merge fence: main's update restricted by a ruleset the App can't bypass, so no approval it holds lets it merge.
  // (Deleting main is main.json's to refuse: its deletion rule binds everyone, with no bypass actor, check 20.)
  const main = fenced("branch", "main", ["update"]);
  if (main === "yes") say(true, "main's update is restricted by a ruleset the App can't bypass: it can't merge, whatever approvals it holds");
  else if (main === "unseen") say(false, "a ruleset restricts updating main, but its bypass list couldn't be read (gh must have write access to it): the App may be on it");
  else say(false, "no active ruleset the App can't bypass restricts updating main: the App could merge its own green PR (.github/rulesets/main-merge.json)");
  return { ok, lines };
}

/**
 * `check-github-app`: read what `appFindings` judges — the App and its installation with the App's own key, the
 * installation's repositories with a metadata-only token minted for the whole installation, and the rulesets with the
 * maintainer's gh — then judge it, and mint the publish's own token once to see it minted. Needs the network; not in
 * the offline self-check. Both tokens are revoked once read; nothing else is written.
 */
export async function checkGithubApp(cfg: Config, pem: string, fetchImpl: Fetch): Promise<{ ok: boolean; lines: string[] }> {
  if (!cfg.githubAppId || !cfg.githubAppInstallationId || !cfg.githubAppSlug) return { ok: false, lines: ["✗ the config names no GitHub App (githubAppId, githubAppInstallationId, githubAppSlug)"] };
  const app: App = { appId: cfg.githubAppId, installationId: cfg.githubAppInstallationId, repo: cfg.repo };
  // A GET that says why it failed: GitHub's status, or the transport's words, never a bare null.
  const get = async (path: string, bearer: string | null): Promise<{ ok: true; body: unknown } | { ok: false; why: string }> => {
    try {
      const headers: Record<string, string> = { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "agent-runner-setup" };
      if (bearer !== null) headers.Authorization = `Bearer ${bearer}`;
      const res = await fetchImpl(`https://api.github.com${path}`, { ...SAFE_REQUEST, headers, signal: AbortSignal.timeout(TIME_LIMITS.request) });
      if (!res.ok) return { ok: false, why: `GitHub answered ${res.status}` };
      const body = await jsonOf(res);
      return body === NOT_JSON ? { ok: false, why: "GitHub answered with something that isn't JSON" } : { ok: true, body };
    } catch (e) {
      return { ok: false, why: `the request failed: ${said((e as Error)?.message ?? e, 120)}` };
    }
  };
  let jwt: string | null = null;
  try {
    jwt = appJwt(app.appId, pem, Date.now());
  } catch {
    // Left null: the App and its installation are then said unread, the key unable to sign.
  }
  const why: NonNullable<AppFacts["why"]> = {};
  const facts: AppFacts = { app: null, installation: null, repos: null, rulesets: null, bot: null, why };
  if (!jwt) why.app = why.installation = "the App's key couldn't sign a JWT";
  else {
    const a = await get("/app", jwt);
    if (a.ok) facts.app = a.body as AppFacts["app"];
    else why.app = a.why;
    const i = await get(`/app/installations/${app.installationId}`, jwt);
    if (i.ok) facts.installation = i.body as AppFacts["installation"];
    else why.installation = i.why;
  }
  // The bot user, a public read: no token goes with it.
  const b = await get(`/users/${encodeURIComponent(botLogin(cfg.githubAppSlug))}`, null);
  if (b.ok && b.body && typeof b.body === "object" && !Array.isArray(b.body)) facts.bot = b.body as AppFacts["bot"];
  else why.bot = b.ok ? "GitHub answered something that isn't a JSON object" : b.why;
  // What the installation reaches, read with a token NOT narrowed to this repo (a narrowed one lists only its own).
  const reach = await installationRepos(fetchImpl, app, pem, Date.now());
  if (reach.ok) facts.repos = reach.repos;
  else why.repos = reach.detail;
  // The rulesets, each read whole with the maintainer's gh (GitHub shows a bypass list only to a caller with write access).
  const gh = (args: string[]): { ok: true; out: string } | { ok: false; why: string } => {
    // SIGKILL at the limit: a gh that ignores SIGTERM would otherwise outlive it.
    const r = spawnSync("gh", ["api", ...args], { encoding: "utf8", timeout: 20_000, killSignal: "SIGKILL", maxBuffer: 8 << 20 });
    if (r.error) return { ok: false, why: (r.error as NodeJS.ErrnoException).code === "ENOENT" ? "gh isn't installed" : `gh couldn't run (${(r.error as NodeJS.ErrnoException).code ?? said(r.error.message, 80)})` };
    if (r.status !== 0) return { ok: false, why: `gh api exited ${r.status}: ${said(r.stderr || r.stdout || "", 160) || "no words"} (is gh logged in?)` };
    return { ok: true, out: r.stdout ?? "" };
  };
  const list = gh(["--paginate", `repos/${cfg.repo}/rulesets?includes_parents=true&per_page=100`, "--jq", ".[].id"]);
  if (!list.ok) why.rulesets = `listing them: ${list.why}`;
  else {
    const ids = list.out.split("\n").map((x) => x.trim()).filter((x) => /^\d+$/.test(x));
    const read: NonNullable<AppFacts["rulesets"]> = [];
    for (const id of ids) {
      const one = gh([`repos/${cfg.repo}/rulesets/${id}`]);
      if (!one.ok) {
        why.rulesets = `ruleset ${id}: ${one.why}`;
        break;
      }
      try {
        const parsed = JSON.parse(one.out);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
        read.push(parsed);
      } catch {
        why.rulesets = `ruleset ${id} came back as something that isn't a JSON object`;
        break;
      }
    }
    if (read.length === ids.length) facts.rulesets = read;
  }
  const judged = appFindings(facts, { repo: cfg.repo, githubAppId: cfg.githubAppId, githubAppSlug: cfg.githubAppSlug, githubAppBotUserId: cfg.githubAppBotUserId });
  const lines = [...judged.lines];
  // Last, the publish's own token, minted as a run mints it, then revoked; a revoke that didn't land is said (it
  // expires within the hour).
  const minted = await installationToken(fetchImpl, app, pem, Date.now());
  let revokedAll = reach.ok ? reach.revoked : true;
  if (minted.ok) revokedAll = (await revokeToken(fetchImpl, minted.token)) && revokedAll;
  lines.push(minted.ok ? "✓ the publish's installation token was minted, for this repo and the two permissions alone" : `✗ the publish's installation token couldn't be minted: ${minted.detail}`);
  if (!revokedAll) lines.push("✗ a token this check minted couldn't be revoked: it stays live until it expires, within the hour");
  return { ok: judged.ok && minted.ok && revokedAll, lines };
}

/**
 * `setup.ts checkout`: reads the runner's config for the main checkout, makes the runner's bare repository if it is
 * missing, sweeps it and brings it to the checkout's origin/main (live-run.ts ensureBareRepo; the one source the
 * install fetches main from), and makes or moves the install: to `commit`, or to that main. It holds the bare
 * repository's lock for both (live-run.ts lockBareRepo), and says first how many refs a sweep deleted. It then says the
 * move, how many refs the install's tidy deleted, the probed files the move changed, a diff or a tidy that failed
 * (makeInstall), and what the probe stamp makes of the install as it now is. A diff or a tidy that failed leaves the
 * move made, and fails the command.
 * The commit's run-time packages (install-packages.ts, SMD-5376) are installed by `packagesInstall` before the
 * install moves, so one that fails moves nothing; the command says what it installed, that they were held as they
 * were, or that it removed what the install held at a commit that pins none, and then whether they hold, as a run
 * reads it. The install runs on the Bun this command was started with.
 * Every path is the caller's, so the self-check runs it whole on a temp directory.
 */
export function checkout(io: { runnerDir: string; state: string; home: string; git: GitRun; commit: string | null; packagesInstall?: PackagesInstall; now?: Date }): { ok: boolean; lines: string[] } {
  const no = (why: string): { ok: boolean; lines: string[] } => ({ ok: false, lines: [`✗ ${why}`] });
  const configPath = join(io.runnerDir, "config.json");
  let text: string | null;
  try {
    text = readOwnedFile(configPath, false);
  } catch (e) {
    return no((e as Error).message);
  }
  if (text === null) return no(`no config at ${configPath}`);
  const cfg = parseConfig(text, io.home);
  if ("error" in cfg) return no(`${configPath}: ${cfg.error}`);
  const bareRepo = join(io.state, "repo.git");
  // The sweep and the install's fetch hold the bare repository, as a run does (live-run.ts lockBareRepo).
  const lock = lockBareRepo(bareRepo);
  if (!lock.ok) return no(lock.problem);
  let swept: string[];
  let made: ReturnType<typeof makeInstall>;
  try {
    const bare = ensureBareRepo(io.git, bareRepo, cfg.mainCheckout);
    if (!bare.ok) return no(bare.problem);
    // Said before the install is made, so a sweep is reported even when the install is then refused.
    swept = bare.swept ? [`✓ ${bare.swept} stray ref(s) deleted from ${bareRepo}, and the objects only they reached pruned (SMD-4574)`] : [];
    made = makeInstall(io.git, io.state, bareRepo, io.commit ?? bare.base, io.packagesInstall ? { install: io.packagesInstall, now: io.now ?? new Date() } : undefined);
  } finally {
    lock.release();
  }
  if (!made.ok) return { ok: false, lines: [...swept, `✗ ${made.problem}`] };
  const lines = [...swept, `✓ ${made.path} is at ${made.commit}${made.from === null ? " (made)" : made.from === made.commit ? " (as it was)" : ` (moved from ${made.from})`}`];
  // A tidy left pending and finished now has no ref to delete, but is said all the same: the last run said it failed.
  if (made.tidyRan && made.tidyProblem === null) lines.push(`  Tidied: ${made.tidied} other ref(s) deleted, and the objects no ref reaches pruned: it holds main alone (SMD-4513).`);
  else if (made.tidied) lines.push(`  ${made.tidied} other ref(s) deleted before the tidy stopped (SMD-4513).`);
  if (made.changed.length) lines.push(`  The move changed ${made.changed.length} probed file(s): ${made.changed.join(", ")}.`);
  // The commit's run-time packages (SMD-5376): installed now, held as they were, or removed at a commit that pins none;
  // staged and not put, there is the problem's line alone.
  // A put or a removal that failed leaves the move made.
  const pinned = Object.keys(made.packages.pins).sort().map((n) => `${n} ${made.packages.pins[n]}`).join(", ");
  if (made.packages.put === "installed" && made.packages.problem === null) lines.push(`  Packages: ${pinned} installed from the commit's lockfile.`);
  else if (made.packages.put === "as they were") lines.push(`  Packages: ${pinned}, as they were put (neither a pin nor the lockfile moved).`);
  else if (made.packages.put === "removed" && made.packages.problem === null) lines.push("  Packages: the commit pins none; the install's node_modules and the record of it were removed.");
  if (made.packages.problem !== null) lines.push(`✗ ${made.packages.problem}`);
  // A diff or a tidy that failed leaves the move made: said, and the stamp still read, so the probed files' news isn't lost.
  if (made.changedProblem !== null) lines.push(`✗ ${made.changedProblem}`);
  if (made.tidyProblem !== null) lines.push(`✗ ${made.tidyProblem}`);
  // Whether the stamp still covers it is read from the files, not from this one move: an earlier move may have gone unswept.
  const report = stampReport(io.state, made.path, null);
  for (const l of report.lines) lines.push(`  ${l.ok ? "✓" : "✗"} stamp: ${l.text}`);
  if (!report.ok) lines.push(`  Run the probes from ${made.path} before a run.`);
  // Whether the packages hold is read from the files too, as a run reads it.
  const held = packagesLine(io.git, io.state, made.path);
  lines.push(`  ${held.ok ? "✓" : "✗"} packages: ${held.text}`);
  return { ok: made.changedProblem === null && made.tidyProblem === null && made.packages.problem === null && held.ok, lines };
}

/**
 * What the `checkout` command gives checkout(): the runner's own directories, its git, and the real install of a
 * commit's packages, on the Bun the command was started with. A function, so the self-check can ask that the command
 * carries the install: a command that passed none refused every commit that pins, with no check failing (review pass
 * 3, a mutant). It makes nothing and reads nothing.
 */
export function checkoutIo(commit: string | null): Parameters<typeof checkout>[0] {
  return { runnerDir: RUNNER_DIR, state: STATE_DIR, home: homedir(), git: gitRunner(homedir()), commit, packagesInstall: bunPackagesInstall(process.execPath) };
}

/**
 * Offline self-check, on a temp directory, with no clipboard and no network. The identities: the shape gate, the 0600
 * write, the no-symlink write, the owner-only read and the directory check. The install (SMD-4491): the copy of a
 * Claude Code binary, the checkout made and moved on git fixtures and the `checkout` command whole, and the probe
 * stamp's report. The install's run-time packages (SMD-5376): the pins, the digest, the stage on a stand-in for
 * `bun install`, the put, each way they stop holding, and the install made and moved with them; the real install is
 * install-packages-check.ts's.
 */
export function selfCheck(): number {
  let passed = 0;
  let failed = 0;
  const ok = (cond: unknown, what: string): void => {
    if (cond) passed++;
    else failed++;
    console.log(`  ${cond ? "✓" : "✗"} ${what}`);
  };
  const section = (name: string, body: () => void): void => {
    console.log(name);
    try {
      body();
    } catch (e) {
      failed++;
      console.log(`  ✗ ${name}: it threw (${String((e as Error)?.message ?? e).slice(0, 160)})`);
    }
  };
  /** The message a call throws, or "" when it doesn't. */
  const refuses = (body: () => unknown): string => {
    try {
      body();
      return "";
    } catch (e) {
      return String((e as Error)?.message ?? e);
    }
  };
  // A real key of the shape GitHub hands out (PKCS#1), since install and verify sign with it.
  const APP_PEM = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs1", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } }).privateKey;
  const FAKE: Record<Which, string> = {
    linear: `lin_api_${"a".repeat(24)}`,
    brain: "0123456789abcdef".repeat(4),
    github: `ghp_${"A".repeat(36)}`,
    anthropic: `sk-ant-${"A".repeat(28)}`,
    "github-app": APP_PEM,
  };
  const root = mkdtempSync(join(tmpdir(), "obr-setup-"));
  try {
    section("a valid value of each shape installs 0600 and reads back", () => {
      const dir = join(root, "ok");
      for (const which of WHICHES) {
        const r = installValue(dir, which, FAKE[which]);
        ok((statSync(join(dir, r.file)).mode & 0o777) === 0o600, `${which}: ${r.file} is mode 0600`);
        ok(verifyOne(dir, which).ok, `${which}: verify says present and of the right shape`);
      }
    });

    section("a value of the wrong shape is refused, nothing written, the value never shown", () => {
      const dir = join(root, "bad");
      const sentinel = "NOT-A-KEY-SECRETSENTINEL-0000";
      let message = "";
      try {
        installValue(dir, "github", sentinel);
      } catch (e) {
        message = (e as Error).message;
      }
      ok(message !== "" && !message.includes("SECRETSENTINEL"), "the refusal names the shape, not the value");
      ok(!existsSync(join(dir, "github.token")), "the refused write created no file");
    });

    section("re-installing overwrites the old value (rotation)", () => {
      const dir = join(root, "rotate");
      installValue(dir, "brain", "a".repeat(64));
      installValue(dir, "brain", "f".repeat(64));
      ok(readKey(dir, "brain") === "f".repeat(64), "the second value replaced the first");
    });

    section("a symlink at the target is refused, its target left alone (O_NOFOLLOW)", () => {
      const dir = join(root, "sym");
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const outside = join(root, "outside.txt");
      writeFileSync(outside, "untouched");
      symlinkSync(outside, join(dir, "linear.key"));
      let message = "";
      try {
        installValue(dir, "linear", FAKE.linear);
      } catch (e) {
        message = (e as Error).message;
      }
      ok(/symlink|link/.test(message), "writing through a symlink is refused");
      ok(readFileSync(outside, "utf8") === "untouched", "the symlink's target was not written");
    });

    section("verify catches a world-readable key and a missing one", () => {
      const dir = join(root, "perm");
      installValue(dir, "linear", FAKE.linear);
      chmodSync(join(dir, "linear.key"), 0o644);
      const bad = verifyOne(dir, "linear");
      ok(!bad.ok && !bad.detail.includes(FAKE.linear), "a 0644 key fails verify, value not shown");
      chmodSync(join(dir, "linear.key"), 0o600);
      ok(verifyOne(dir, "linear").ok, "back at 0600 it passes");
      ok(verifyOne(dir, "brain").detail === "missing", "an absent key reads as missing");
      ok(OPTIONAL.every((w) => MISSING_SAYS[w] !== undefined) && (MISSING_SAYS.github ?? "").includes("needed by a rework round") && (MISSING_SAYS.github ?? "").includes("the dry run's rework lines then read no PR feedback") && !/^optional\b/.test(MISSING_SAYS.github ?? ""), "a missing github.token is said as a rework round's need, and as no first run's or dry run's, never \"optional\" alone (SMD-5327 PR 2d review pass 4)");
      // The lines verify prints (review pass 5): a missing github.token says why it may be missing and fails nothing; a
      // missing brain key fails; and the last line says "those it may go without", never "the optional ones".
      const tokenLine = keyLine("github", verifyOne(dir, "github"));
      const brainLine = keyLine("brain", verifyOne(dir, "brain"));
      ok(tokenLine.text === `· github.token: missing (${MISSING_SAYS.github})` && !tokenLine.fails && brainLine.text === "· brain.key: missing" && brainLine.fails && keyLine("github-app", { ok: false, detail: "missing" }).text.endsWith("(optional until the first live publish)"), `verify's key lines: a missing github.token said as a rework round's need, failing nothing; a missing brain key failing (${tokenLine.text})`);
      ok(VERIFY_READY.includes("those it may go without as shown") && !VERIFY_READY.includes("optional"), "verify's last line says the keys a run may go without, never \"the optional ones\"");
      // A key present but bad, and one valid (the boyscout's mutants): only a missing key it may go without is spared.
      installValue(dir, "github", FAKE.github);
      chmodSync(join(dir, "github.token"), 0o644);
      const badToken = keyLine("github", verifyOne(dir, "github"));
      installValue(dir, "brain", FAKE.brain);
      const goodBrain = keyLine("brain", verifyOne(dir, "brain"));
      ok(badToken.fails && badToken.text.startsWith("✗ github.token: ") && !badToken.text.includes(` (${MISSING_SAYS.github})`) && !badToken.text.includes(FAKE.github), `a 0644 github.token is ✗ and fails verify: only a missing one is spared, a bad one never (${badToken.text})`);
      ok(!goodBrain.fails && goodBrain.text === "✓ brain.key: present · 0600 · owner-only · 64 hex (keygen.ts)", `a valid brain key is ✓ and fails nothing (${goodBrain.text})`);
    });

    section("the directory check wants 0700 and yours", () => {
      const dir = join(root, "dir");
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      chmodSync(dir, 0o700);
      ok(privateDirProblem(dir) === null, "a 0700 directory passes");
      chmodSync(dir, 0o755);
      ok(privateDirProblem(dir) !== null, "a 0755 directory is flagged");
      chmodSync(dir, 0o700);
    });

    section("the version a Claude Code binary names", () => {
      ok(claudeVersion("2.1.329 (Claude Code)\n") === "2.1.329", "the first word of its --version line");
      ok(claudeVersion("claude 2.1.329") === null && claudeVersion("") === null && claudeVersion("2.1 (Claude Code)") === null, "anything else is no version");
    });

    section("the runner's own copy of Claude Code (SMD-4491)", () => {
      const state = join(root, "state-claude");
      const bin = join(root, "claude-bin");
      writeFileSync(bin, "#!/bin/sh\necho one\n", { mode: 0o755 });
      const first = copyClaude(state, bin, "2.1.329");
      ok(first.copied && first.path === join(state, CLAUDE_DIR, "2.1.329") && first.sha256 === sha256Hex(readFileSync(bin)) && readFileSync(first.path, "utf8") === readFileSync(bin, "utf8"), "the binary is copied to <state>/claude/<version>, and its checksum answered");
      ok((statSync(first.path).mode & 0o777) === 0o500 && (statSync(join(state, CLAUDE_DIR)).mode & 0o777) === 0o700, "the copy is 0500 in a 0700 directory");
      const again = copyClaude(state, bin, "2.1.329");
      ok(!again.copied && again.sha256 === first.sha256, "the same bytes again are left as they are");
      const other = join(root, "claude-other");
      writeFileSync(other, "#!/bin/sh\necho two\n", { mode: 0o755 });
      const refusedOther = refuses(() => copyClaude(state, other, "2.1.329"));
      ok(refusedOther.includes("other bytes") && readFileSync(first.path, "utf8").includes("one"), "other bytes under a version already there are refused, the copy a stamp may name left alone");
      symlinkSync(join(root, "elsewhere-claude"), join(state, CLAUDE_DIR, "2.1.330"));
      const refusedLink = refuses(() => copyClaude(state, bin, "2.1.330"));
      ok(refusedLink !== "" && !existsSync(join(root, "elsewhere-claude")), "a symlink where the copy would go is refused, its target not written");
      ok(refuses(() => copyClaude(state, bin, "latest")).includes("not a version") && refuses(() => copyClaude(state, join(root, "no-such-binary"), "2.1.331")).includes("not a file"), "a version that isn't x.y.z, and a source that isn't a file, are refused");
    });

    section("the runner's own checkout, made and moved (SMD-4491)", () => {
      const GIT = fixtureGit();
      const git: GitRun = (args) => {
        const r = spawnSync(GIT, ["-c", "user.name=t", "-c", "user.email=t@t.invalid", "-c", "commit.gpgsign=false", "-c", "init.defaultBranch=main", ...args], { encoding: "utf8", env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: root, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } });
        return { code: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
      };
      const src = join(root, "src");
      mkdirSync(join(src, "scripts", "agent-runner"), { recursive: true });
      git(["init", "--quiet", src]);
      for (const f of PROFILE_FILES) writeFileSync(join(src, f), `// ${f}\n`);
      writeFileSync(join(src, "notes.txt"), "one\n");
      git(["-C", src, "add", "-A"]);
      git(["-C", src, "commit", "--quiet", "-m", "one"]);
      const c1 = git(["-C", src, "rev-parse", "HEAD"]).stdout.trim();
      writeFileSync(join(src, "notes.txt"), "two\n");
      git(["-C", src, "commit", "--quiet", "-am", "two"]);
      const c2 = git(["-C", src, "rev-parse", "HEAD"]).stdout.trim();
      writeFileSync(join(src, PROFILE_FILES[0]), "// a probed file, changed\n");
      git(["-C", src, "commit", "--quiet", "-am", "three"]);
      const c3 = git(["-C", src, "rev-parse", "HEAD"]).stdout.trim();
      writeFileSync(join(src, "notes.txt"), "four\n");
      git(["-C", src, "commit", "--quiet", "-am", "four"]);
      const c4 = git(["-C", src, "rev-parse", "HEAD"]).stdout.trim();
      // A commit the source holds on a branch that is not main, as the bare repository holds a session's.
      const side = git(["-C", src, "commit-tree", `${c1}^{tree}`, "-p", c1, "-m", "a session's commit"]).stdout.trim();
      git(["-C", src, "update-ref", "refs/heads/agent/side", side]);
      git(["-C", src, "tag", "v0", c1]);
      const refsIn = (repo: string): string => git(["-C", repo, "for-each-ref", "--format=%(refname)"]).stdout.trim();
      const holds = (repo: string, id: string): boolean => git(["-C", repo, "cat-file", "-e", `${id}^{commit}`]).code === 0;
      const remoteOf = (repo: string): string => ["url", "fetch", "tagOpt"].map((k) => git(["-C", repo, "config", "--get-all", `remote.origin.${k}`]).stdout.trim()).join(" ");
      const asMade = `${src} +refs/heads/main:${INSTALL_REF} --no-tags`;
      let gcs = 0;
      const counting: GitRun = (args) => {
        if (args.includes("gc")) gcs++;
        return git(args);
      };
      const state = join(root, "state-install");
      const made = makeInstall(counting, state, src, c1);
      const path = join(state, INSTALL_DIR);
      ok(made.ok && made.from === null && made.changed.length === 0 && made.path === path && readFileSync(join(path, "notes.txt"), "utf8") === "one\n", "a checkout is made at the commit asked for");
      // SMD-4513: a new install holds main alone, where a plain clone, as the install was made before, copies every
      // branch of the source and its objects.
      ok(holds(src, side) && made.ok && made.tidied === 0 && !made.tidyRan && refsIn(path) === INSTALL_REF && !holds(path, side) && remoteOf(path) === asMade, "a new install holds main alone: its one ref is the source's main, with no tag and no other branch, the commit the source holds on another branch is not in its objects, and its origin fetches main alone");
      ok(made.ok && gcs === 0, "it is made so, with nothing to tidy: no gc runs");
      ok(git(["-C", path, "symbolic-ref", "-q", "HEAD"]).code !== 0, "on a detached HEAD: no branch to drift");
      const moved = makeInstall(git, state, src, c2);
      ok(moved.ok && moved.from === c1 && moved.changed.length === 0 && readFileSync(join(path, "notes.txt"), "utf8") === "two\n", "a move that changes no probed file says so");
      const probed = makeInstall(git, state, src, c3);
      ok(probed.ok && probed.from === c2 && probed.changed.length === 1 && probed.changed[0] === PROFILE_FILES[0], "a move that changes a probed file names it");
      const same = makeInstall(git, state, src, c3);
      ok(same.ok && same.from === c3 && same.changed.length === 0, "the commit it is on already is no move");
      writeFileSync(join(path, "notes.txt"), "edited in place\n");
      const dirty = makeInstall(git, state, src, c1);
      ok(!dirty.ok && dirty.problem.includes("changes of its own") && readFileSync(join(path, "notes.txt"), "utf8") === "edited in place\n", "a checkout with changes of its own is refused and left as it is");
      const notRepo = join(root, "state-not-a-repo");
      mkdirSync(join(notRepo, INSTALL_DIR), { recursive: true });
      const refusedDir = makeInstall(git, notRepo, src, c1);
      ok(!refusedDir.ok && refusedDir.problem.includes("not a repository of its own"), "a directory there that is no checkout is refused");
      // An install inside another repository, its own .git gone: git would find the outer one.
      const outer = join(root, "outer");
      git(["init", "--quiet", outer]);
      writeFileSync(join(outer, "kept.txt"), "kept\n");
      // It ignores the state directory, as a home directory's repository may: its status reads clean from inside.
      writeFileSync(join(outer, ".gitignore"), "state/\n");
      git(["-C", outer, "add", "kept.txt", ".gitignore"]);
      git(["-C", outer, "commit", "--quiet", "-m", "outer"]);
      git(["-C", outer, "branch", "keep-me"]);
      const outerRefs = refsIn(outer);
      const nested = join(outer, "state");
      mkdirSync(join(nested, INSTALL_DIR), { recursive: true });
      const refusedNested = makeInstall(git, nested, src, c1);
      ok(!refusedNested.ok && refusedNested.problem.includes("not a repository of its own") && refusedNested.problem.includes("git finds") && refsIn(outer) === outerRefs && outerRefs.includes("refs/heads/keep-me") && readFileSync(join(outer, "kept.txt"), "utf8") === "kept\n", "an install whose own .git is gone, inside another repository, is refused before anything is written there");
      // An install that is a linked worktree of the source: its .git a file, its refs the source's own.
      const linkedState = join(root, "state-linked");
      mkdirSync(linkedState, { mode: 0o700 });
      const linked = join(linkedState, INSTALL_DIR);
      git(["-C", src, "worktree", "add", "--quiet", "--detach", linked, c1]);
      const srcRefs = refsIn(src);
      const refusedLinked = makeInstall(git, linkedState, src, c2);
      ok(!refusedLinked.ok && refusedLinked.problem.includes("its git directory") && refsIn(src) === srcRefs && srcRefs.includes("refs/heads/agent/side") && git(["-C", linked, "rev-parse", "HEAD"]).stdout.trim() === c1, "an install that is a linked worktree, its .git a file and its refs the source's, is refused before anything is written: the source keeps its other branch");
      git(["-C", src, "worktree", "remove", "--force", linked]);
      // An install whose own .git sets core.worktree elsewhere: its checkout would write that directory's files.
      const elsewhereState = join(root, "state-worktree-elsewhere");
      const elsewhereMade = makeInstall(git, elsewhereState, src, c1);
      const elsewhereDir = join(root, "worktree-elsewhere");
      mkdirSync(elsewhereDir);
      writeFileSync(join(elsewhereDir, "theirs.txt"), "theirs\n");
      git(["-C", join(elsewhereState, INSTALL_DIR), "config", "core.worktree", elsewhereDir]);
      const refusedElsewhere = makeInstall(git, elsewhereState, src, c2);
      ok(elsewhereMade.ok && !refusedElsewhere.ok && refusedElsewhere.problem.includes("not a repository of its own") && readdirSync(elsewhereDir).join(" ") === "theirs.txt", "an install whose .git sets core.worktree elsewhere is refused before anything is written there");
      const short = makeInstall(git, join(root, "state-short"), src, c1.slice(0, 12));
      ok(!short.ok && short.problem.includes("full commit id") && !existsSync(join(root, "state-short")), "a commit id that isn't whole is refused before anything is made");
      // A first make whose commit the source doesn't have: the install it was making is removed, so the next try is a first make again.
      const unknown = makeInstall(git, join(root, "state-unknown"), src, "f".repeat(40));
      ok(!unknown.ok && unknown.problem.includes("not a commit of main") && !existsSync(join(root, "state-unknown", INSTALL_DIR)) && !existsSync(join(root, "state-unknown", INSTALL_MAKING)), "a commit the source doesn't have is refused, and the install being made is removed");
      const offMain = makeInstall(git, join(root, "state-unknown"), src, side);
      ok(/^[0-9a-f]{40}$/.test(side) && !offMain.ok && offMain.problem.includes("not a commit of main") && !existsSync(join(root, "state-unknown", INSTALL_DIR)), "a commit the source holds on another branch, as a session's is, is refused: the install is put only at a commit of main");
      const retry = makeInstall(git, join(root, "state-unknown"), src, c1);
      ok(retry.ok && retry.from === null, "so the next try makes it, where an install left behind would be refused");
      // An install with no commit, as a clone stopped partway before SMD-4513 left: refused, saying what to do; not removed.
      const noCommit = join(root, "state-no-commit");
      git(["init", "--quiet", join(noCommit, INSTALL_DIR)]);
      const refusedEmpty = makeInstall(git, noCommit, src, c1);
      ok(!refusedEmpty.ok && refusedEmpty.problem.includes("remove it") && existsSync(join(noCommit, INSTALL_DIR, ".git")), "an install with no commit is refused, saying to remove it, and left as it is");
      // A leftover the runner's user can't remove: a problem, not a throw.
      const stuckState = join(root, "state-stuck");
      const stuckDir = join(stuckState, INSTALL_MAKING, "locked");
      mkdirSync(stuckDir, { recursive: true });
      writeFileSync(join(stuckDir, "f"), "");
      chmodSync(stuckDir, 0o500);
      const asRoot = process.getuid?.() === 0;
      let stuck: ReturnType<typeof makeInstall> | string;
      try {
        stuck = makeInstall(git, stuckState, src, c1);
      } catch (e) {
        stuck = `threw: ${(e as Error).message}`;
      } finally {
        // Writable again wherever it is, so the temp directory can be removed: a make that took it in renamed it into the install.
        for (const d of [stuckDir, join(stuckState, INSTALL_DIR, "locked")]) if (existsSync(d)) chmodSync(d, 0o700);
      }
      // Root removes it whatever its mode, so there the row only asks that nothing threw.
      ok(typeof stuck !== "string" && (asRoot || (!stuck.ok && stuck.problem.includes("couldn't be removed") && !existsSync(join(stuckState, INSTALL_DIR)))), `a leftover that can't be removed is a problem, not a throw${asRoot ? " (as root, which can remove it: only that nothing threw)" : ""} (${typeof stuck === "string" ? stuck : stuck.ok ? "ok" : stuck.problem.slice(0, 80)})`);
      // A first make stopped partway (a signal mid-fetch): it leaves its INSTALL_MAKING, an empty repository with its origin, and no install.
      const leftState = join(root, "state-leftover");
      const leftMaking = join(leftState, INSTALL_MAKING);
      mkdirSync(leftState, { mode: 0o700 });
      git(["init", "--quiet", leftMaking]);
      git(["-C", leftMaking, "remote", "add", "-t", "main", "--no-tags", "origin", src]);
      let installAtFetch = true;
      const watching: GitRun = (args) => {
        if (args.includes("fetch")) installAtFetch = existsSync(join(leftState, INSTALL_DIR));
        return git(args);
      };
      const afterStop = makeInstall(watching, leftState, src, c1);
      ok(afterStop.ok && afterStop.from === null && !installAtFetch && existsSync(join(leftState, INSTALL_DIR, "notes.txt")) && !existsSync(leftMaking) && afterStop.tidyProblem === null, "a make stopped partway leaves no install: the next make removes what it left, builds beside the install, and renames it into place once it is at its commit");

      // An install made before SMD-4513: a plain clone of the source, days old, as the one on disk is.
      const oldState = join(root, "state-old");
      const oldPath = join(oldState, INSTALL_DIR);
      mkdirSync(oldState, { mode: 0o700 });
      git(["clone", "--quiet", "--no-hardlinks", "--no-checkout", src, oldPath]);
      git(["-C", oldPath, "checkout", "--quiet", "--detach", c1]);
      const daysAgo = new Date(Date.now() - 3 * 86_400_000);
      const backdate = (dir: string): void => {
        for (const e of readdirSync(dir, { withFileTypes: true })) {
          if (e.isDirectory()) backdate(join(dir, e.name));
          else utimesSync(join(dir, e.name), daysAgo, daysAgo);
        }
      };
      backdate(join(oldPath, ".git", "objects"));
      ok(refsIn(oldPath).includes("refs/remotes/origin/agent/side") && refsIn(oldPath).includes("refs/tags/v0") && refsIn(oldPath).includes("refs/heads/main") && holds(oldPath, side), "(the fixture) an install made the old way holds the source's other branch and its commit, its tag, and a local main");
      // Its first move stops at the prune, as a run stopped partway would.
      const gcFails: GitRun = (args) => (args.includes("gc") ? { code: 1, stdout: "", stderr: "gc stopped (the test)" } : git(args));
      const stopped = makeInstall(gcFails, oldState, src, c2);
      ok(stopped.ok && stopped.from === c1 && stopped.tidied === 4 && (stopped.tidyProblem ?? "").includes(`is at ${c2}`) && (stopped.tidyProblem ?? "").includes("pruning the install failed") && (stopped.tidyProblem ?? "").includes("finishes it") && existsSync(join(oldPath, ".git", TIDY_PENDING)) && holds(oldPath, side), "a tidy that stops at its prune leaves the move made, says how many refs it deleted and why it stopped, and leaves its marker");
      const finished = makeInstall(git, oldState, src, c2);
      ok(finished.ok && finished.from === c2 && finished.tidied === 0 && finished.tidyRan && finished.tidyProblem === null && refsIn(oldPath) === INSTALL_REF && !holds(oldPath, side) && !existsSync(join(oldPath, ".git", TIDY_PENDING)), "the next move finishes it by the marker, though no other ref is left: the commit only the other branch reached is pruned");
      // A whole tidy, on a second old install.
      const oldState2 = join(root, "state-old-2");
      const oldPath2 = join(oldState2, INSTALL_DIR);
      mkdirSync(oldState2, { mode: 0o700 });
      git(["clone", "--quiet", "--no-hardlinks", "--no-checkout", src, oldPath2]);
      // Its local main carried an unpushed commit, as the maintainer's checkout's did, and HEAD's reflog names it once HEAD leaves it.
      const wip = git(["-C", oldPath2, "commit-tree", `${c1}^{tree}`, "-p", c1, "-m", "unpushed work"]).stdout.trim();
      git(["-C", oldPath2, "update-ref", "-m", "unpushed work", "refs/heads/main", wip]);
      git(["-C", oldPath2, "checkout", "--quiet", "--detach", c1]);
      backdate(join(oldPath2, ".git", "objects"));
      ok(/^[0-9a-f]{40}$/.test(wip) && holds(oldPath2, wip) && git(["-C", oldPath2, "reflog", "show", "HEAD"]).stdout.includes(wip.slice(0, 7)), "(the fixture) a second install made the old way, its local main an unpushed commit that HEAD's reflog names");
      const tidied = makeInstall(git, oldState2, src, c2);
      ok(tidied.ok && tidied.from === c1 && tidied.tidied === 4 && tidied.tidyProblem === null && readFileSync(join(oldPath2, "notes.txt"), "utf8") === "two\n" && refsIn(oldPath2) === INSTALL_REF && !holds(oldPath2, side) && !holds(oldPath2, wip) && remoteOf(oldPath2) === asMade && !existsSync(join(oldPath2, ".git", TIDY_PENDING)), "a move of an install made the old way works, and leaves it as a new one is: main its one ref, the other branch's commit and the local main's unpushed one gone, its origin fetching main alone");
      const quiet = makeInstall(git, oldState2, src, c2);
      ok(quiet.ok && quiet.tidied === 0 && !quiet.tidyRan && quiet.tidyProblem === null, "the next move has nothing to tidy");
      // An object no ref reaches after the prune, as one another git process wrote would be: the tidy refuses, its marker kept.
      writeFileSync(join(oldPath2, ".git", TIDY_PENDING), "");
      const fsckSees: GitRun = (args) => (args.includes("fsck") ? { code: 0, stdout: `unreachable blob ${"0".repeat(40)}\n`, stderr: "" } : git(args));
      const seen = makeInstall(fsckSees, oldState2, src, c2);
      ok(seen.ok && (seen.tidyProblem ?? "").includes("1 object(s) no ref reaches") && existsSync(join(oldPath2, ".git", TIDY_PENDING)), "an object no ref reaches after the prune refuses the move's tidy, and leaves its marker");
      // A ref written while the tidy ran, as another git process might: the second listing shows it.
      let listings = 0;
      const refWritten: GitRun = (args) => (args.includes("for-each-ref") && ++listings === 2 ? { code: 0, stdout: `${INSTALL_REF}\nrefs/heads/written-meanwhile\n`, stderr: "" } : git(args));
      const written = makeInstall(refWritten, oldState2, src, c2);
      ok(written.ok && (written.tidyProblem ?? "").includes("refs/heads/written-meanwhile") && existsSync(join(oldPath2, ".git", TIDY_PENDING)), "a ref there after the prune refuses the move's tidy, and leaves its marker");
      const cleared = makeInstall(git, oldState2, src, c2);
      ok(cleared.ok && cleared.tidyProblem === null && !existsSync(join(oldPath2, ".git", TIDY_PENDING)), "the next move finishes it");
      // SMD-4773: a link at the tidy's marker is refused when it is read, and nothing is written where it points.
      const tidyTarget = join(root, "tidy-link-target");
      symlinkSync(tidyTarget, join(oldPath2, ".git", TIDY_PENDING));
      const tidyLinked = makeInstall(git, oldState2, src, c2);
      ok(tidyLinked.ok && (tidyLinked.tidyProblem ?? "").includes("not a plain file") && (tidyLinked.tidyProblem ?? "").includes("Remove it") && !(tidyLinked.tidyProblem ?? "").includes("finishes it") && !existsSync(tidyTarget), "a symbolic link at the tidy's marker refuses the move's tidy as tampering, saying to remove it (the next move would refuse again), and the link's target stays unwritten");
      rmSync(join(oldPath2, ".git", TIDY_PENDING));
      // Its refs as made, but its origin set back to every branch, as a hand-run `git remote set-branches` would: the next move sets it again.
      git(["-C", oldPath2, "config", "--replace-all", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"]);
      const reset = makeInstall(git, oldState2, src, c2);
      ok(reset.ok && reset.tidied === 0 && reset.tidyProblem === null && remoteOf(oldPath2) === asMade, "an install whose one ref is main but whose origin fetches every branch has its origin set to main again");
      // Each remote key given a second value by hand (`git config --add`), which a plain `git config <key> <value>` refuses to set.
      for (const [k, v] of [["url", join(root, "elsewhere.git")], ["fetch", "+refs/heads/*:refs/remotes/origin/*"], ["tagOpt", "--tags"]]) git(["-C", oldPath2, "config", "--add", `remote.origin.${k}`, v]);
      const twice = makeInstall(git, oldState2, src, c2);
      ok(twice.ok && twice.tidyProblem === null && remoteOf(oldPath2) === asMade, "remote keys given more than one value are each set to the one");
      // origin/HEAD naming a ref that is gone: for-each-ref skips it, with a warning.
      git(["-C", oldPath2, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/gone"]);
      const dangling = makeInstall(git, oldState2, src, c2);
      ok(dangling.ok && dangling.tidied === 1 && dangling.tidyProblem === null && git(["-C", oldPath2, "symbolic-ref", "-q", "refs/remotes/origin/HEAD"]).code !== 0 && refsIn(oldPath2) === INSTALL_REF, "an origin/HEAD naming a ref that is gone, which for-each-ref doesn't list, is deleted too");

      // The command whole (SMD-4491 review pass 1): the config's main checkout, the bare repository brought to its origin/main, the install made and moved.
      // The fixture as a main checkout: its own main behind its origin/main, which then moves on, as a maintainer's does.
      git(["-C", src, "checkout", "--quiet", "--detach"]);
      git(["-C", src, "branch", "--quiet", "-f", "main", c1]);
      git(["-C", src, "update-ref", "refs/remotes/origin/main", c2]);
      const runnerDir = join(root, "runner-config");
      mkdirSync(runnerDir, { mode: 0o700 });
      writeFileSync(join(runnerDir, "config.json"), JSON.stringify({ initiative: "I", maintainerLinearId: "00000000-0000-4000-8000-000000000000", mainCheckout: src }), { mode: 0o600 });
      const cmdState = join(root, "state-command");
      const io = { runnerDir, state: cmdState, home: root, git };
      const first = checkout({ ...io, commit: null });
      const said = (r: { lines: string[] }): string => r.lines.join(" | ");
      ok(first.ok && first.lines[0].includes(`${join(cmdState, INSTALL_DIR)} is at ${c2} (made)`) && said(first).includes("no probe stamp") && said(first).includes("Run the probes from") && existsSync(join(cmdState, "repo.git", "HEAD")), "`checkout` with no commit makes the bare repository and the install at the main checkout's origin/main, and says no stamp names it");
      // A stamp for the install as it is at c2, as a sweep from it would leave.
      const cmdInstall = join(cmdState, INSTALL_DIR);
      const cmdBin = join(root, "command-bin");
      writeFileSync(cmdBin, "a binary\n", { mode: 0o755 });
      const cmdClaude = copyClaude(cmdState, cmdBin, "2.1.329");
      writeFileSync(join(cmdState, STAMP_FILE), JSON.stringify({ at: "t", claude: { path: cmdClaude.path, sha256: cmdClaude.sha256, version: cmdClaude.version }, host: {}, install: cmdInstall, profile: Object.fromEntries(PROFILE_FILES.map((f) => [f, sha256Hex(readFileSync(join(cmdInstall, f)))])), probes: [] }));
      const still = checkout({ ...io, commit: null });
      ok(still.ok && still.lines[0].includes("(as it was)") && said(still).includes("probed files as probed") && !said(still).includes("Run the probes"), "under a stamp made from it, it says the install is as probed");
      git(["-C", src, "update-ref", "refs/remotes/origin/main", c3]);
      const second = checkout({ ...io, commit: null });
      ok(second.ok && second.lines[0].includes(`(moved from ${c2})`) && second.lines[1].includes("The move changed 1 probed file(s)") && second.lines[1].includes(PROFILE_FILES[0]) && said(second).includes("1 of the install's probed files differ") && said(second).includes("Run the probes from"), "run again after main moved, it moves the install, names the probed file the move changed, and says the stamp no longer covers it");
      // The next move changes no probed file, and the sweep was never run: the stamp is still stale, and it says so from the files.
      git(["-C", src, "update-ref", "refs/remotes/origin/main", c4]);
      const third = checkout({ ...io, commit: null });
      ok(third.ok && third.lines[0].includes(`(moved from ${c3})`) && !said(third).includes("The move changed") && said(third).includes("1 of the install's probed files differ") && said(third).includes("Run the probes from"), "a later move that changes no probed file still says the stamp is stale: it reads the files, not the one move");
      const back = checkout({ ...io, commit: c1 });
      ok(back.ok && back.lines[0].includes(`is at ${c1}`) && said(back).includes("probed files as probed"), "`--commit` puts it at that commit of main, here one the stamp's files match again");
      // A ref the install shouldn't hold, as one made before SMD-4513 holds many: the command says it deleted it.
      git(["-C", cmdInstall, "update-ref", "refs/remotes/origin/agent/side-run", c1]);
      const tidiedCmd = checkout({ ...io, commit: c1 });
      ok(tidiedCmd.ok && said(tidiedCmd).includes("Tidied: 1 other ref(s) deleted, and the objects") && refsIn(cmdInstall) === INSTALL_REF, "`checkout` says how many other refs it deleted from the install");
      // A move whose tidy stops at its prune: the move, the refs it deleted, the failure and the stamp are all said.
      git(["-C", cmdInstall, "update-ref", "refs/remotes/origin/agent/side-run", c1]);
      const cmdStopped = checkout({ ...io, git: gcFails, commit: c3 });
      ok(!cmdStopped.ok && cmdStopped.lines[0].includes(`(moved from ${c1})`) && said(cmdStopped).includes("1 other ref(s) deleted before the tidy stopped") && said(cmdStopped).includes("The move changed 1 probed file(s)") && said(cmdStopped).includes("pruning the install failed") && said(cmdStopped).includes("stamp:"), "a tidy that fails after a move fails the command, and still says the move, the probed file it changed, the refs it deleted, why it stopped, and the stamp");
      const cmdFinished = checkout({ ...io, commit: c1 });
      ok(cmdFinished.ok && said(cmdFinished).includes("Tidied: 0 other ref(s) deleted") && !existsSync(join(cmdInstall, ".git", TIDY_PENDING)), "the next `checkout` finishes that tidy, and says so");
      // A move whose diff of the probed files fails: the move stands, said with the failure and the stamp.
      const cmdDiffFails: GitRun = (args) => (args.includes("diff") ? { code: 1, stdout: "", stderr: "diff failed (the test)" } : git(args));
      const cmdNoDiff = checkout({ ...io, git: cmdDiffFails, commit: c3 });
      ok(!cmdNoDiff.ok && cmdNoDiff.lines[0].includes(`(moved from ${c1})`) && said(cmdNoDiff).includes("couldn't be read: diff failed (the test)") && said(cmdNoDiff).includes("stamp:") && git(["-C", cmdInstall, "rev-parse", "HEAD"]).stdout.trim() === c3, "a move whose diff of the probed files fails stands, and the command says the move, the failure and the stamp, and fails");
      // Back at c1, which the refused move below must leave it at.
      checkout({ ...io, commit: c1 });
      const kept = makeInstall(git, cmdState, join(cmdState, "repo.git"), side);
      ok(!kept.ok && kept.problem.includes("not a commit of main") && git(["-C", cmdInstall, "rev-parse", "HEAD"]).stdout.trim() === c1 && existsSync(join(cmdInstall, "notes.txt")), "a refused move leaves a checkout that was there, clean, as it was");
      const noConfig = checkout({ ...io, runnerDir: join(root, "no-runner-dir"), commit: null });
      ok(!noConfig.ok && noConfig.lines[0].startsWith("✗"), "with no config it says so and makes nothing");
    });

    section("the install's run-time packages: pinned, staged, put and held (SMD-5376)", () => {
      const base = join(root, "packages");
      mkdirSync(base, { mode: 0o700 });
      const manifestOf = (deps: Record<string, unknown> | null, more: Record<string, unknown> = {}): string => JSON.stringify({ name: "t", ...(deps === null ? {} : { dependencies: deps }), devDependencies: { "a-tool": "9.9.9" }, ...more });
      const lockOf = (version: string, checksum = "sha512-none"): string => `{ "lockfileVersion": 1, "packages": { "a-package": ["a-package@${version}", "", {}, "${checksum}"] } }\n`;
      const NO_HEAD = "<the install's commit: git rev-parse HEAD there>";
      const mendOf = (install: string, commit: string): string => `run \`bun ${START_FLAGS.join(" ")} ${join(install, "scripts/agent-runner/setup.ts")} checkout --commit ${commit}\`, which puts the install's pinned packages afresh, in the place of what is there, and leaves the install at its commit (it needs the registry; without \`--commit\` it also moves the install to the main checkout's origin/main, and a move that changes a probed file refuses every run until the probes pass again)`;

      // The pins a package.json gives.
      const none = pinsOf(manifestOf(null));
      const one = pinsOf(manifestOf({ "a-package": "1.0.0", "@a-scope/b-package": "2.3.4-rc.1" }));
      ok(none.ok && Object.keys(none.pins).length === 0, "a package.json with no dependencies pins nothing, its devDependencies no part of it");
      ok(one.ok && JSON.stringify(one.pins) === JSON.stringify({ "a-package": "1.0.0", "@a-scope/b-package": "2.3.4-rc.1" }), "its dependencies, each at one exact version, are the pins");
      const notExact: unknown[] = ["^1.0.0", "~1.0.0", "1.0", "1.x", ">=1.0.0", "1.0.0 || 2.0.0", "latest", "*", "", "npm:other@1.0.0", "file:../x", "github:o/r", "https://x.invalid/a.tgz", "workspace:*", " 1.0.0", "1.0.0\n", "v1.0.0", 1, null, ["1.0.0"]];
      const let_ = notExact.filter((v) => pinsOf(manifestOf({ "a-package": v })).ok);
      ok(let_.length === 0, `a version that is not one exact version is refused: a range, a tag, an alias, a path, a URL, white space about it, and what is no string (${notExact.length} forms${let_.length ? `; let by: ${JSON.stringify(let_)}` : ""})`);
      const badNames = ["../x", "a/b", "A-Package", "@scope", "a package", ".x", ""];
      ok(badNames.every((n) => !pinsOf(manifestOf({ [n]: "1.0.0" })).ok), "a name that is no package name is refused, one with a path in it among them");
      ok(!pinsOf("{").ok && !pinsOf("[]").ok && !pinsOf('{"dependencies":["a"]}').ok, "a text that is not JSON, not an object, or whose dependencies are no object is refused");
      // Keys that change what an install puts under a pin's name, or run at one: each measured on a real install (review pass 1).
      const otherKeys = ["overrides", "patchedDependencies", "optionalDependencies", "trustedDependencies", "scripts", "workspaces", "peerDependencies", "resolutions", "bundleDependencies"];
      const keysLet = otherKeys.filter((k) => { const r = pinsOf(manifestOf({ "a-package": "1.0.0" }, { [k]: {} })); return r.ok || !r.problem.includes(`has ${k} beside ${MANIFEST_KEYS.join(", ")}`); });
      ok(keysLet.length === 0 && MANIFEST_KEYS.join() === "name,private,type,comment,dependencies,devDependencies", `a package.json that pins a package and has any key beside the six is refused, naming the key: ${otherKeys.join(", ")}${keysLet.length ? ` (let by: ${keysLet.join(", ")})` : ""}`);
      ok(pinsOf(manifestOf(null, { scripts: { test: "x" }, overrides: {} })).ok && pinsOf(JSON.stringify(Object.fromEntries(MANIFEST_KEYS.map((k) => [k, k === "dependencies" ? { "a-package": "1.0.0" } : k === "devDependencies" ? {} : "x"])))).ok, "one that pins nothing may have any key, as a commit from before this change has; and one with the six alone is taken");

      ok(pinsOf(JSON.stringify({ dependencies: {}, scripts: { test: "x" } })).ok && !pinsOf('{"dependencies":null}').ok && !pinsOf(manifestOf({ "a-package": "1.0.0+build" })).ok && !pinsOf(manifestOf({ "@a/@b/c": "1.0.0" })).ok, "dependencies that are empty pin nothing, whatever key is beside them; null is no dependencies; a version with build words, and a name of two scopes, are refused");
      ok(PACKAGE_MAX_FILES === 5_000 && PACKAGE_MAX_BYTES === 64 * 1024 * 1024 && PACKAGES_INSTALL_MS === 120_000, "the bounds: 5,000 files and directories and 64 MB for the install's node_modules (the real package has 132 files of 2.3 MB), and two minutes for an install, during which the bare repository's lock is held");

      // A directory's digest: of its files' paths and bytes, and its directories' paths.
      const tree = (name: string, files: Record<string, string>): string => {
        const dir = join(base, name);
        for (const [rel, text] of Object.entries(files)) {
          mkdirSync(join(dir, rel, ".."), { recursive: true });
          writeFileSync(join(dir, rel), text);
        }
        return dir;
      };
      const digestOf = (dir: string): string => {
        const d = treeDigest(dir);
        return d.ok ? `${d.digest} ${d.files}` : `refused: ${d.problem}`;
      };
      const plain = { "package.json": '{"version":"1.0.0"}', "dist/index.js": "export const a = 1;\n", "dist/deep/b.js": "b\n" };
      const d1 = digestOf(tree("d1", plain));
      ok(/^[0-9a-f]{64} 3$/.test(d1) && d1 === digestOf(tree("d2", Object.fromEntries(Object.entries(plain).reverse()))), "two directories with the same files at the same paths have one digest, in whatever order they were made, and it counts the files");
      const spelled = sha256Hex(JSON.stringify([["dist/", ""], ["dist/deep/", ""], ["dist/deep/b.js", sha256Hex("b\n")], ["dist/index.js", sha256Hex("export const a = 1;\n")], ["package.json", sha256Hex('{"version":"1.0.0"}')]]));
      ok(d1 === `${spelled} 3`, "the digest, written out: the SHA-256 of the JSON of each path with its bytes' SHA-256, a directory's path ending in a slash with none, in path order");
      const withEmpty = tree("d11", plain);
      mkdirSync(join(withEmpty, "dist", "empty"));
      ok(digestOf(withEmpty) !== d1 && digestOf(withEmpty).endsWith(" 3"), "an empty directory more changes it, and is no file");
      ok(digestOf(tree("d3", { ...plain, "dist/index.js": "export const a = 2;\n" })) !== d1, "a byte changed in a file changes it");
      ok(digestOf(tree("d4", { "package.json": plain["package.json"], "dist/main.js": plain["dist/index.js"], "dist/deep/b.js": "b\n" })) !== d1, "a file under another name changes it");
      ok(digestOf(tree("d5", { ...plain, "dist/extra.js": "" })) !== d1, "a file more, an empty one, changes it");
      // Two files' bytes exchanged for one another: the digest is of each path with its own bytes.
      ok(digestOf(tree("d6", { ...plain, "dist/index.js": "b\n", "dist/deep/b.js": "export const a = 1;\n" })) !== d1, "two files' bytes exchanged change it");
      const linked = tree("d7", plain);
      symlinkSync(join(base, "d1", "dist", "index.js"), join(linked, "dist", "link.js"));
      const asTwo = digestOf(tree("d8", { x: "a\n", y: "b\n" })).split(" ")[0] ?? "";
      const asOne = digestOf(tree("d9", { [`x\n${sha256Hex("b\n")}  y`]: "a\n" })).split(" ")[0] ?? "";
      ok(/^[0-9a-f]{64}$/.test(asTwo) && /^[0-9a-f]{64}$/.test(asOne) && asTwo !== asOne, "a file whose name holds a line break and another file's digest has another digest than the two files it spells");
      ok(digestOf(linked).startsWith("refused:") && digestOf(linked).includes("neither a file nor a directory"), "a link in it is refused, its target not read as the directory's");
      ok(digestOf(join(base, "no-such")).includes("is not there") && digestOf(join(base, "d1", "package.json")).includes("is not a directory"), "a directory that is not there, and a file where one should be, are refused");
      const tooMany = treeDigest(join(base, "d1"), 4);
      const tooBig = treeDigest(join(base, "d1"), 10, 20);
      const within = treeDigest(join(base, "d1"), 5, 41);
      const manyDirs = join(base, "d12");
      for (let k = 0; k < 6; k++) mkdirSync(join(manyDirs, `empty-${k}`), { recursive: true });
      const tooManyDirs = treeDigest(manyDirs, 5);
      ok(!tooMany.ok && tooMany.problem.includes("more than 4 files and directories (PACKAGE_MAX_FILES and PACKAGE_MAX_BYTES in install-packages.ts bound") && !tooBig.ok && tooBig.problem.includes("more than 20 bytes (PACKAGE_MAX_FILES and PACKAGE_MAX_BYTES") && within.ok && !tooManyDirs.ok, "a directory over its bound of files and directories together, or of bytes by their sizes, is refused, naming the two bounds, six empty directories on a bound of five among them; one at both bounds is read (3 files in 2 directories, 41 bytes)");
      // A file that can't be read: a problem, not a throw (review pass 1). Root reads any file, so it is not tried as root.
      const closed = tree("d10", plain);
      chmodSync(join(closed, "dist", "index.js"), 0o000);
      const unread = process.getuid?.() === 0 ? "refused: can't be read whole (not tried as root)" : refuses(() => digestOf(closed)) || digestOf(closed);
      chmodSync(join(closed, "dist", "index.js"), 0o600);
      ok(unread.startsWith("refused:") && unread.includes("can't be read whole"), "a file in it that can't be read is refused as a problem, not thrown");

      // The stand-in for `bun install`: it puts each dependency of the package.json it finds, at the version given there
      // or the one a test names, and says what it was given and what was beside it.
      const given: { manifest: string; lock: string; home: string[] | null; cache: string[] | null; modes: string }[] = [];
      const listed = (dir: string): string[] | null => {
        try {
          return readdirSync(dir);
        } catch {
          return null;
        }
      };
      const installer = (how: { version?: string; fail?: string; lock?: string | null; nothing?: boolean; link?: boolean; names?: string } = {}): PackagesInstall => (dir) => {
        const manifest = readFileSync(join(dir, "package.json"), "utf8");
        given.push({ manifest, lock: readFileSync(join(dir, "bun.lock"), "utf8"), home: listed(join(dir, "..", STAGE_HOME)), cache: listed(join(dir, "..", STAGE_CACHE)), modes: [dir, join(dir, ".."), join(dir, "..", STAGE_HOME), join(dir, "..", STAGE_CACHE)].map((d) => (statSync(d).mode & 0o777).toString(8)).join(" ") });
        // What a real install leaves in its cache, for the next stage to find gone.
        writeFileSync(join(dir, "..", STAGE_CACHE, "fetched-by-this-install"), "x");
        if (how.fail !== undefined) {
          // A failed install may leave a part: the stage removes it.
          mkdirSync(join(dir, "node_modules", "half"), { recursive: true });
          return { ok: false, problem: how.fail };
        }
        if (how.lock === null) rmSync(join(dir, "bun.lock"));
        else if (how.lock !== undefined) writeFileSync(join(dir, "bun.lock"), how.lock);
        if (how.nothing) return { ok: true };
        for (const [name, version] of Object.entries((JSON.parse(manifest) as { dependencies: Record<string, string> }).dependencies)) {
          const at = join(dir, "node_modules", name);
          mkdirSync(join(at, "dist"), { recursive: true });
          writeFileSync(join(at, "package.json"), JSON.stringify({ name: how.names ?? name, version: how.version ?? version, main: "dist/index.js" }));
          writeFileSync(join(at, "dist", "index.js"), `export const version = ${JSON.stringify(version)};\n`);
          if (how.link) symlinkSync("/etc/hosts", join(at, "dist", "hosts"));
        }
        return { ok: true };
      };
      const at = new Date("2026-12-16T00:00:00.000Z");
      const pins1 = { "a-package": "1.0.0" };
      const lock1 = lockOf("1.0.0");
      const stageState = join(base, "stage-state");
      const making = join(stageState, PACKAGES_MAKING);
      mkdirSync(join(making, STAGE_CACHE), { recursive: true });
      writeFileSync(join(making, "left-by-an-earlier-stage"), "x");
      writeFileSync(join(making, STAGE_CACHE, "a-package-cached-before"), "x");
      const stagedOk = stagePackages(stageState, manifestOf(pins1), lock1, pins1, installer(), at);
      ok(stagedOk.ok && given.length === 1 && given[0].manifest === manifestOf(pins1) && given[0].lock === lock1, "a stage runs the install on the package.json and the bun.lock it was given, as given");
      ok(stagedOk.ok && stagedOk.staged.nodeModules === join(making, STAGE_WORK, "node_modules") && existsSync(join(making, STAGE_WORK, "node_modules", "a-package", "dist", "index.js")) && !existsSync(join(making, "left-by-an-earlier-stage")), "away from the install, in the state directory's staging directory, what an earlier stage left there removed first");
      ok(given[0].modes === "700 700 700 700", `in directories only their owner can enter (${given[0].modes})`);
      ok(given[0].home?.length === 0 && given[0].cache?.length === 0, `on a home and a package cache beside it, each made new and empty: a package cached by an earlier stage is not there to answer this one (home ${JSON.stringify(given[0].home)}, cache ${JSON.stringify(given[0].cache)})`);
      ok(stagedOk.ok && stagedOk.staged.record.at === at.toISOString() && JSON.stringify(stagedOk.staged.record.pins) === JSON.stringify(pins1) && stagedOk.staged.record.lock === sha256Hex(lock1) && stagedOk.staged.record.files === 2 && /^[0-9a-f]{64}$/.test(stagedOk.staged.record.digest) && stagedOk.staged.record.digest === (treeDigest(stagedOk.staged.nodeModules) as { digest: string }).digest, "and answers the record a put would write: when, the pins, the lockfile's digest, and the digest of the node_modules it made, whole, with its count of files");
      const again2 = stagePackages(stageState, manifestOf(pins1), lock1, pins1, installer(), at);
      ok(again2.ok && given.at(-1)?.cache?.length === 0, "a second stage in the same state directory finds its cache empty again: what the first fetched went with it");
      // A mark in a problem's text, where a row asks that something else did not happen too: a NUL, which no path can
      // hold. Rows failed on a temp path that spelled an earlier mark (review passes 1 and 2).
      const refusedStage = (how: Parameters<typeof installer>[0], pins: Record<string, string> = pins1): string => {
        const r = stagePackages(stageState, manifestOf(pins1), lock1, pins, installer(how), at);
        return r.ok ? "" : `${r.problem}${existsSync(making) ? " \0 the staging directory is left" : ""}`;
      };
      const failedStage = refusedStage({ fail: "error: lockfile had changes, but lockfile is frozen" });
      ok(failedStage.includes("couldn't be installed") && failedStage.includes("lockfile is frozen") && !failedStage.includes("\0"), "an install that fails is said with its own words, and the staging directory, with the part it left, is removed");
      const wrongVersion = refusedStage({ version: "1.0.1" });
      ok(wrongVersion.includes("put a-package 1.0.1, not the 1.0.0 package.json pins") && !wrongVersion.includes("\0"), "an install that put another version than the pin is refused");
      const alias = refusedStage({ names: "another-package" });
      ok(alias.includes("the package at a-package in") && alias.includes("names itself another-package") && !alias.includes("\0"), "an install that put another package under the pin's name, at the pin's version, is refused: its own package.json names it");
      const lockMoved = refusedStage({ lock: lockOf("1.0.1") });
      ok(lockMoved.includes("changed bun.lock") && !lockMoved.includes("\0"), "an install that wrote another bun.lock is refused: it did not install what the commit's lockfile names");
      const lockGone = refusedStage({ lock: null });
      ok(lockGone.includes("the install left no bun.lock") && !lockGone.includes("\0"), "and so is one that removed it");
      const put0 = refusedStage({ nothing: true });
      ok(put0.includes("a-package is not in") && !put0.includes("\0"), "an install that passed and put no such package is refused");
      const linkIn = refusedStage({ link: true });
      ok(linkIn.includes("neither a file nor a directory") && !linkIn.includes("\0"), "an install that put a link in a package is refused");
      const brought = stagePackages(stageState, manifestOf({ ...pins1, "b-package": "1.0.0", "@a-scope/c-package": "1.0.0" }), lock1, pins1, installer(), at);
      ok(!brought.ok && brought.problem.includes("the install put @a-scope/c-package, b-package beside what package.json pins") && !existsSync(making), "an install that put a package more than the pins, in a scope or not, is refused: what is installed is what package.json names");
      const withBin = stagePackages(stageState, manifestOf({ ...pins1, ".bin": "1.0.0" }), lock1, pins1, installer(), at);
      ok(!withBin.ok && withBin.problem.includes("the install put .bin beside") && !existsSync(making), "and so is one that put a .bin of commands");
      // A name every object answers to: no pin, so a package under it is one more.
      const inherited = stagePackages(stageState, manifestOf({ ...pins1, constructor: "1.0.0" }), lock1, pins1, installer(), at);
      ok(!inherited.ok && inherited.problem.includes("the install put constructor beside"), "and so is one under a name every object answers to (`constructor`): only a pin's own name accounts for a package");
      const threw = stagePackages(stageState, manifestOf(pins1), lock1, pins1, () => { throw new Error("spawn ENOENT (the test)"); }, at);
      ok(!threw.ok && threw.problem.includes("the install couldn't be run: spawn ENOENT (the test)") && !existsSync(making), "an install that throws is a failed one: said, and the staging directory removed");
      const sevenMore = stagePackages(stageState, manifestOf({ ...pins1, ...Object.fromEntries(Array.from({ length: 7 }, (_, k) => [`stray-${k}`, "1.0.0"])) }), lock1, pins1, installer(), at);
      ok(!sevenMore.ok && sevenMore.problem.includes("the install put stray-0, stray-1, stray-2, stray-3, stray-4 and 2 more beside"), "seven more are said as five and how many more");
      const unpinned = refusedStage({}, { "a-package": "1.0.0", "b-package": "1.0.0" });
      ok(unpinned.includes("b-package is not in"), "each pin is read: one the install did not put is refused, another put or not");
      // A scoped pin: staged under its scope's directory, and a package beside it in the scope is one more.
      const scoped = { "@a-scope/b-package": "1.0.0" };
      const scopedOk = stagePackages(stageState, manifestOf(scoped), lock1, scoped, installer(), at);
      const scopedMore = stagePackages(stageState, manifestOf({ ...scoped, "@a-scope/c-package": "1.0.0" }), lock1, scoped, installer(), at);
      ok(scopedOk.ok && scopedOk.staged.record.files === 2 && !scopedMore.ok && scopedMore.problem.includes("the install put @a-scope/c-package beside"), "a pin in a scope is read under its scope's directory, and another package in that scope is refused");
      // A package.json above the state directory that names workspaces: Bun would install for it (measured, review pass 1).
      const underWorkspace = join(base, "a-workspace", "state");
      mkdirSync(underWorkspace, { recursive: true });
      const calls0 = given.length;
      const above = (text: string): string => {
        writeFileSync(join(base, "a-workspace", "package.json"), text);
        const r = stagePackages(underWorkspace, manifestOf(pins1), lock1, pins1, installer(), at);
        return r.ok ? "staged" : r.problem;
      };
      const aboveNamed = above('{"name":"w","workspaces":["*"]}');
      const aboveBroken = above("{");
      ok(aboveNamed.includes(join(base, "a-workspace", "package.json")) && aboveNamed.includes("names workspaces") && aboveBroken.includes("names workspaces") && given.length === calls0 && !existsSync(join(underWorkspace, PACKAGES_MAKING)), "a package.json above the state directory that names workspaces, or can't be read, refuses the stage before any install runs or anything is made");
      const aboveList = above("[]");
      ok(aboveList.includes("names workspaces") && given.length === calls0, "one that is JSON and no object is refused too: what Bun makes of it is not known");
      ok(above('{"name":"w"}') === "staged" && given.length === calls0 + 1, "one that names none is no matter: Bun ignores it");
      // A state directory reached through a link: Bun walks up from where it really is.
      writeFileSync(join(base, "a-workspace", "package.json"), '{"name":"w","workspaces":["*"]}');
      symlinkSync(underWorkspace, join(base, "state-by-a-link"));
      const callsLinked = given.length;
      const viaLink = stagePackages(join(base, "state-by-a-link"), manifestOf(pins1), lock1, pins1, installer(), at);
      ok(!viaLink.ok && viaLink.problem.includes(join(realpathSync(join(base, "a-workspace")), "package.json")) && given.length === callsLinked, "a workspace above where the state directory really is refuses the stage, the directory given by a link that has none above it");

      // Put in an install, and the check a run makes of them.
      const putState = join(base, "put-state");
      const putInstall = join(putState, "install");
      mkdirSync(join(putInstall, PACKAGES_DIR, "node_modules", "an-older-package"), { recursive: true });
      mkdirSync(join(putInstall, PACKAGES_RUNNER_DIR));
      writeFileSync(join(putInstall, PACKAGES_DIR, "package.json"), manifestOf(pins1));
      writeFileSync(join(putInstall, PACKAGES_DIR, "bun.lock"), lock1);
      // No HEAD to read yet, as in a directory that is no checkout: the command is given with where to find the commit.
      const headless = packagesProblem(putState, putInstall);
      ok(headless === `the install pins a-package and there is no record of its packages at ${join(putState, PACKAGES_RECORD)}: ${mendOf(putInstall, NO_HEAD)}`, `an install whose HEAD can't be read as a commit is told how to find it (${headless})`);
      // A detached HEAD, as the install's is.
      const putHead = "c".repeat(40);
      mkdirSync(join(putInstall, ".git"));
      writeFileSync(join(putInstall, ".git", "HEAD"), `${putHead}\n`);
      const before = packagesProblem(putState, putInstall);
      ok(before === `the install pins a-package and there is no record of its packages at ${join(putState, PACKAGES_RECORD)}: ${mendOf(putInstall, putHead)}`, `an install that pins a package, with no record of its packages, does not hold, and the problem names the command that mends it and stays put: the install's own setup.ts, with the three start flags and the install's own commit, and what the shorter command would do (${before})`);
      writeFileSync(join(putInstall, ".git", "HEAD"), "ref: refs/heads/main\n");
      const onBranch = packagesProblem(putState, putInstall) ?? "";
      writeFileSync(join(putInstall, ".git", "HEAD"), "abc1234\n");
      const shortHead = packagesProblem(putState, putInstall) ?? "";
      writeFileSync(join(putInstall, ".git", "HEAD"), `${putHead}\n`);
      ok(onBranch.endsWith(mendOf(putInstall, NO_HEAD)) && shortHead.endsWith(mendOf(putInstall, NO_HEAD)), "a HEAD that names a branch, or a short id, is no commit to give: the command says where to find it");
      // A path over 200 characters, where other words are cut: given whole, or the command could not be run.
      const longState = join(base, "a-state-directory-with-a-long-name-".repeat(5));
      const longInstall = join(longState, "install");
      mkdirSync(join(longInstall, PACKAGES_RUNNER_DIR), { recursive: true });
      writeFileSync(join(longInstall, PACKAGES_DIR, "package.json"), manifestOf(pins1));
      writeFileSync(join(longInstall, PACKAGES_DIR, "bun.lock"), lock1);
      const longProblem = packagesProblem(longState, longInstall) ?? "";
      ok(longState.length > 200 && longProblem.includes(`there is no record of its packages at ${join(longState, PACKAGES_RECORD)}: run`) && longProblem.includes(`${join(longInstall, "scripts/agent-runner/setup.ts")} checkout --commit `), "a state directory whose path is over 200 characters is named whole, in the record's place and in the command that mends");
      const longAdded = scriptsProblem(() => ({ code: 0, stdout: `?? ${PACKAGES_DIR}/added.json\0`, stderr: "" }), longInstall) ?? "";
      const longUnread = scriptsProblem(() => ({ code: 128, stdout: "", stderr: "fatal: (the test)" }), longInstall) ?? "";
      mkdirSync(join(longInstall, ".git"));
      const longElsewhere = packagesLine(() => ({ code: 1, stdout: "", stderr: "" }), longState, longState).text;
      const longNoInstall = packagesLine(() => ({ code: 1, stdout: "", stderr: "" }), join(longState, "a-state-with-no-install"), base).text;
      rmSync(join(longInstall, PACKAGES_DIR, "bun.lock"));
      const longNoLock = packagesProblem(longState, longInstall) ?? "";
      writeFileSync(join(longInstall, PACKAGES_DIR, "package.json"), manifestOf(null));
      mkdirSync(join(longInstall, PACKAGES_DIR, "node_modules", "a-package"), { recursive: true });
      const longLeft = packagesProblem(longState, longInstall) ?? "";
      ok(longAdded.endsWith(`Put a changed file back with \`git -C ${longInstall} restore --source=HEAD --staged --worktree -- <its path>\` (a renamed one by both its paths), and remove what was added (an entry that begins ?? or !!)`) && longUnread.endsWith(`look at ${longInstall}`) && longElsewhere.includes(`${join(longInstall, "scripts/agent-runner/setup.ts")} verify\``) && longElsewhere.includes(`this checkout (${longState})`) && longNoInstall.includes(`There is no install at ${join(longState, "a-state-with-no-install", INSTALL_DIR)} yet`) && longNoLock.includes(`\`git -C ${longInstall} checkout -- ${PACKAGES_DIR}/bun.lock\``) && longLeft.endsWith(`remove ${join(longInstall, PACKAGES_DIR, "node_modules")}`), "so is the install, in the command that puts a changed file back, where a reading that fails says to look, in the command and the checkout another checkout's line gives, where no install is made yet, in the command that puts a lockfile back, and in the directory to remove");
      const toPut = stagePackages(putState, manifestOf(pins1), lock1, pins1, installer(), at);
      // Something set aside that came to be there after the stage, which removes what it finds: the put removes it
      // first too, or its own move aside would fail on it.
      mkdirSync(join(putState, `${PACKAGES_MAKING}.old`, "set-aside-before", "dist"), { recursive: true });
      const putProblem = toPut.ok ? putPackages(putState, putInstall, toPut.staged) : "the stage failed";
      const putModules = join(putInstall, PACKAGES_DIR, "node_modules");
      ok(putProblem === null && existsSync(join(putModules, "a-package", "dist", "index.js")) && !existsSync(join(putModules, "an-older-package")), "a put moves the staged node_modules into the install, in the place of the one there");
      const record = readPackagesRecord(putState);
      ok(toPut.ok && JSON.stringify(record) === JSON.stringify(toPut.staged.record) && (statSync(join(putState, PACKAGES_RECORD)).mode & 0o777) === 0o600, "and writes the record beside the probe stamp, owner-only");
      ok(readdirSync(putState).sort().join(" ") === `install ${PACKAGES_RECORD}`, `and leaves nothing else in the state directory: no staging directory with its cache and home, none set aside (${readdirSync(putState).sort().join(" ")})`);
      ok(packagesProblem(putState, putInstall) === null && packagesHeld(putState, putInstall, pins1, lock1), "the packages then hold: the record's pins and lockfile are the install's, and its node_modules is as it was put");
      const report = packagesReport(putState, putInstall);
      ok(report.ok && report.text === "a-package 1.0.0 in the install, at its pin and as put", `said in one line (${report.text})`);
      // A put whose move fails: said, and no record written for packages that are not there.
      const movedOut = toPut.ok ? putPackages(putState, putInstall, { nodeModules: join(putState, "no-such-staged"), record: { ...toPut.staged.record, at: "a later put's" } }) : null;
      ok((movedOut ?? "").includes("couldn't be moved to") && (movedOut ?? "").endsWith(`The install's older node_modules is set aside at ${join(putState, `${PACKAGES_MAKING}.old`)}, so the install holds none now`) && readPackagesRecord(putState)?.at === at.toISOString() && (packagesProblem(putState, putInstall) ?? "").includes("node_modules is not there"), "a put that can't move the staged packages in says so and writes no record: the older record stays, and the packages don't hold");
      renameSync(join(putState, `${PACKAGES_MAKING}.old`), putModules);
      ok(packagesProblem(putState, putInstall) === null, "(the fixture put back: they hold again)");
      // What can't be removed, or made, on any system: the directory above closed to writes. Root writes anywhere, so it is not tried as root.
      const closedState = join(base, "closed-state");
      mkdirSync(join(closedState, PACKAGES_MAKING), { recursive: true });
      const closedState2 = join(base, "closed-state-2");
      mkdirSync(closedState2);
      chmodSync(closedState, 0o555);
      chmodSync(closedState2, 0o555);
      let closedAnswer: string;
      let unmade: string;
      try {
        closedAnswer = dropStaged(closedState) ?? "removed";
        const r = stagePackages(closedState2, manifestOf(pins1), lock1, pins1, installer(), at);
        unmade = r.ok ? "staged" : r.problem;
      } catch (e) {
        closedAnswer = `THREW ${String((e as Error)?.message ?? e)}`;
        unmade = closedAnswer;
      }
      chmodSync(closedState, 0o755);
      chmodSync(closedState2, 0o755);
      ok(process.getuid?.() === 0 || (closedAnswer.includes(`${join(closedState, PACKAGES_MAKING)} couldn't be removed (`) && unmade.includes("couldn't be made: ")), `a staging directory that can't be removed, and one that can't be made, are each a problem and not a throw (${closedAnswer.slice(0, 100)} | ${unmade.slice(0, 100)})`);
      // A tree with a directory its owner can't write, as a package may unpack: removed all the same, not thrown at.
      const stuck = join(putState, PACKAGES_MAKING, STAGE_WORK, "node_modules", "a-package", "closed");
      mkdirSync(stuck, { recursive: true });
      writeFileSync(join(stuck, "f"), "x");
      chmodSync(stuck, 0o555);
      // And a link in it, to a directory elsewhere that is closed too: removed as a link, the directory it leads to not opened.
      const elsewhere = join(base, "elsewhere-closed");
      mkdirSync(elsewhere);
      writeFileSync(join(elsewhere, "kept"), "x");
      chmodSync(elsewhere, 0o555);
      symlinkSync(elsewhere, join(putState, PACKAGES_MAKING, STAGE_WORK, "node_modules", "a-package", "a-link-out"));
      let dropped: string;
      try {
        dropped = dropStaged(putState) ?? "removed";
      } catch (e) {
        dropped = `THREW ${String((e as Error)?.message ?? e)}`;
      }
      const elsewhereMode = statSync(elsewhere).mode & 0o777;
      // Opened again whatever happened, so this check's own temp directory can be removed.
      for (const d of [stuck, elsewhere]) {
        try {
          chmodSync(d, 0o755);
        } catch {
          // Gone, as it should be.
        }
      }
      ok(dropped === "removed" && !existsSync(join(putState, PACKAGES_MAKING)) && elsewhereMode === 0o555 && existsSync(join(elsewhere, "kept")), `what a stage left with a read-only directory in it is removed, not thrown at; a link in it is removed as a link, the closed directory it leads to left closed and whole (${dropped.slice(0, 120)}, mode ${elsewhereMode.toString(8)})`);
      // What can't be removed at all (a file its owner has locked, on macOS): answered as a problem naming it, not thrown.
      const locked = join(putState, PACKAGES_MAKING, "locked");
      mkdirSync(join(putState, PACKAGES_MAKING), { recursive: true });
      writeFileSync(locked, "x");
      const lockedIt = process.platform === "darwin" && spawnSync("chflags", ["uchg", locked]).status === 0;
      let stuckAnswer: string;
      let stagedOverIt: ReturnType<typeof stagePackages> | null = null;
      try {
        stuckAnswer = lockedIt ? (dropStaged(putState) ?? "removed") : `${join(putState, PACKAGES_MAKING)} couldn't be removed (not tried here: no file could be locked): look at it, and remove it`;
        stagedOverIt = lockedIt ? stagePackages(putState, manifestOf(pins1), lock1, pins1, installer(), at) : null;
      } catch (e) {
        stuckAnswer = `THREW ${String((e as Error)?.message ?? e)}`;
      } finally {
        // Unlocked whatever happened: a locked file would outlive this check's own temp directory.
        if (lockedIt) spawnSync("chflags", ["nouchg", locked]);
      }
      ok(stuckAnswer.includes(`${join(putState, PACKAGES_MAKING)} couldn't be removed (`) && stuckAnswer.endsWith("look at it, and remove it") && (stagedOverIt === null || (!stagedOverIt.ok && stagedOverIt.problem.startsWith("what an earlier stage or put left is in the way: "))) && dropStaged(putState) === null, `what can't be removed is answered as a problem that names it, and a stage is refused for it before any install runs (${stuckAnswer.slice(0, 100)})`);
      /**
       * The problem after a change to the install or the record, the change then undone by `undo`. A change to the
       * packages' files or the record is one the move's own question (packagesHeld, of the pins and the lockfile it
       * was put for) must see too; a change to what the install itself says or holds elsewhere (`notTheMoves`) is not
       * that question's.
       */
      const after = (change: () => void, undo: () => void, notTheMoves = false): string => {
        change();
        const problem = packagesProblem(putState, putInstall) ?? "";
        const held = packagesHeld(putState, putInstall, pins1, lock1);
        undo();
        return `${problem}${held !== notTheMoves ? " \0 packagesHeld answers otherwise" : ""}${packagesProblem(putState, putInstall) === null ? "" : " \0 the undo left a problem"}`;
      };
      const mended = (s: string): boolean => s.endsWith(mendOf(putInstall, putHead)) && !s.includes("\0");
      const index = join(putModules, "a-package", "dist", "index.js");
      const indexText = readFileSync(index, "utf8");
      const edited = after(() => writeFileSync(index, `${indexText}// more\n`), () => writeFileSync(index, indexText));
      ok(edited.includes(`the install's ${PACKAGES_DIR}/node_modules is not as it was put (2 file(s) now, 2 when put)`) && mended(edited), "a byte more in a package's file, and they don't hold: the digest of node_modules, whole, is not the record's");
      const added = after(() => writeFileSync(join(putModules, "a-package", "extra.js"), ""), () => rmSync(join(putModules, "a-package", "extra.js")));
      ok(added.includes("(3 file(s) now, 2 when put)") && mended(added), "a file more in a package, and they don't hold");
      const own = join(putModules, "a-package", "package.json");
      const ownText = readFileSync(own, "utf8");
      const otherVersion = after(() => writeFileSync(own, ownText.replace("1.0.0", "1.0.1")), () => writeFileSync(own, ownText));
      ok(otherVersion.includes("node_modules is not as it was put") && mended(otherVersion), "a package that names another version than the pin, and they don't hold");
      const otherName = after(() => writeFileSync(own, ownText.replace('"name":"a-package"', '"name":"another-package"')), () => writeFileSync(own, ownText));
      ok(otherName.includes("node_modules is not as it was put") && mended(otherName), "a package that names itself otherwise than the name it is under, and they don't hold");
      const gone = after(() => renameSync(join(putModules, "a-package"), join(putState, "aside")), () => renameSync(join(putState, "aside"), join(putModules, "a-package")));
      ok(gone.includes("(0 file(s) now, 2 when put)") && mended(gone), "a package gone from the install, and they don't hold");
      const linkAt = join(putModules, "a-package", "dist", "link.js");
      const withLink = after(() => symlinkSync(index, linkAt), () => rmSync(linkAt));
      ok(withLink.includes("neither a file nor a directory") && mended(withLink), "a link put in a package, and they don't hold");
      const strayAt = join(putModules, "b-package");
      const withStray = after(() => mkdirSync(strayAt), () => rmSync(strayAt, { recursive: true }));
      ok(withStray.includes("node_modules is not as it was put (2 file(s) now, 2 when put)") && mended(withStray), "a package more in the install's node_modules, an empty directory even, and they don't hold: a directory is part of the digest");
      const manifestPath = join(putInstall, PACKAGES_DIR, "package.json");
      const moved = after(() => writeFileSync(manifestPath, manifestOf({ "a-package": "1.1.0" })), () => writeFileSync(manifestPath, manifestOf(pins1)), true);
      ok(moved.includes("the install pins a-package 1.1.0 and its packages were put for a-package 1.0.0") && mended(moved), "an install that pins another version than the record was written for does not hold");
      const more = after(() => writeFileSync(manifestPath, manifestOf({ ...pins1, "b-package": "1.0.0" })), () => writeFileSync(manifestPath, manifestOf(pins1)), true);
      ok(more.includes("the install pins a-package 1.0.0, b-package 1.0.0 and its packages were put for a-package 1.0.0") && mended(more), "nor one that pins a package more");
      const ranged = after(() => writeFileSync(manifestPath, manifestOf({ "a-package": "^1.0.0" })), () => writeFileSync(manifestPath, manifestOf(pins1)), true);
      ok(ranged.includes("not one exact version") && ranged.endsWith("`setup.ts checkout` takes no commit with such a file, so move the install to one it takes (`setup.ts checkout`, from the main checkout)") && !ranged.includes("checkout --commit"), "nor one whose package.json gives a range, which ends on a move of the install: the mend's own checkout would refuse that commit");
      const keyed = after(() => writeFileSync(manifestPath, manifestOf(pins1, { overrides: { "a-package": "npm:another@1.0.0" } })), () => writeFileSync(manifestPath, manifestOf(pins1)), true);
      ok(keyed.includes("has overrides beside") && keyed.endsWith("from the main checkout)") && !keyed.includes("checkout --commit"), "nor one whose package.json has a key beside the six");
      // The install's own lockfile: the one the packages were put from (review pass 1).
      const lockPath = join(putInstall, PACKAGES_DIR, "bun.lock");
      const otherLock = after(() => writeFileSync(lockPath, lockOf("1.0.0", "sha512-another")), () => writeFileSync(lockPath, lock1), true);
      ok(otherLock.includes("bun.lock is not the lockfile its packages were put from") && mended(otherLock), "an install whose bun.lock is another than the one its packages were put from does not hold, the pin the same");
      const noLock = after(() => renameSync(lockPath, `${lockPath}.aside`), () => renameSync(`${lockPath}.aside`, lockPath), true);
      ok(noLock.includes("bun.lock can't be read") && noLock.includes(`\`git -C ${putInstall} checkout -- scripts/bun.lock\` puts the commit's back`) && !noLock.includes("checkout --commit") && !noLock.includes("\0"), "nor one whose bun.lock is gone, which git puts back and no install does");
      ok(!packagesHeld(putState, putInstall, pins1, lockOf("1.0.0", "sha512-another")), "and a move to a commit with the same pin and another lockfile does not find them held");
      const recordPath = join(putState, PACKAGES_RECORD);
      const recordText = readFileSync(recordPath, "utf8");
      const noRecord = after(() => writeFileSync(recordPath, "{"), () => writeFileSync(recordPath, recordText));
      ok(noRecord.includes("there is no record of its packages") && mended(noRecord), "a record that is no record is none");
      const lockless = after(() => writeFileSync(recordPath, JSON.stringify({ ...(JSON.parse(recordText) as object), lock: undefined })), () => writeFileSync(recordPath, recordText));
      ok(lockless.includes("there is no record of its packages") && mended(lockless), "nor is one that names no lockfile");
      const digestless = after(() => writeFileSync(recordPath, JSON.stringify({ ...(JSON.parse(recordText) as object), digest: undefined })), () => writeFileSync(recordPath, recordText));
      const fileless = after(() => writeFileSync(recordPath, JSON.stringify({ ...(JSON.parse(recordText) as object), files: "2" })), () => writeFileSync(recordPath, recordText));
      ok(digestless.includes("there is no record of its packages") && mended(digestless) && fileless.includes("there is no record of its packages"), "nor one that names no digest, or its count of files as text: a problem, not a throw");
      const misshapen = [{ pins: undefined }, { pins: [] }, { pins: { "a-package": 1 } }, { lock: 3 }, { at: null }, { digest: { of: "x" } }].map((more) => {
        writeFileSync(recordPath, JSON.stringify({ ...(JSON.parse(recordText) as object), ...more }));
        const read = refuses(() => readPackagesRecord(putState)) || String(readPackagesRecord(putState));
        const said = refuses(() => packagesProblem(putState, putInstall)) || (packagesProblem(putState, putInstall) ?? "holds");
        writeFileSync(recordPath, recordText);
        return `${read} | ${said}`;
      });
      ok(misshapen.every((m) => m.startsWith("null | the install pins a-package and there is no record")) && packagesProblem(putState, putInstall) === null, `a record that lacks its pins, or holds its pins, a pin, its lockfile, its time or its digest in another shape, is no record: said, not thrown at (${misshapen.map((m) => m.slice(0, 40)).join(" ; ")})`);
      const otherDigest = after(() => writeFileSync(recordPath, recordText.replace(/"digest": "[0-9a-f]{8}/, '"digest": "00000000')), () => writeFileSync(recordPath, recordText));
      ok(otherDigest.includes("is not as it was put") && mended(otherDigest), "a record with another digest than the files', and they don't hold");
      // What Finder leaves in a folder it has shown: no import reads it, so it changes nothing here.
      const finder = [join(putModules, ".DS_Store"), join(putModules, "a-package", ".DS_Store"), join(putModules, "a-package", "dist", ".DS_Store")];
      const withFinder = after(() => { for (const f of finder) writeFileSync(f, "x"); }, () => { for (const f of finder) rmSync(f); }, true);
      ok(withFinder === "", `a plain .DS_Store in node_modules, in a package and in a directory of it changes nothing: they hold (${withFinder})`);
      const finderDir = after(() => mkdirSync(join(putModules, ".DS_Store")), () => rmSync(join(putModules, ".DS_Store"), { recursive: true }));
      ok(finderDir.includes("node_modules is not as it was put"), "a directory of that name is a change like any other");
      // A node_modules that is there and can't be listed: an import finds a package in it all the same (review pass 2).
      // Root lists any directory, so it is not tried as root.
      const closedModules = process.getuid?.() === 0 ? "can't be read whole (not tried as root)" : after(() => chmodSync(putModules, 0o311), () => chmodSync(putModules, 0o755));
      ok(closedModules.includes("can't be read whole") && !closedModules.includes("\0"), `a node_modules that can't be listed is not read as an empty one: what is beside the pins there can't be known, and they don't hold (${closedModules.slice(0, 200)})`);
      // A FIFO where a file is read: a read of one waits for a writer, so what is there is asked first. Read in a
      // child with a limit, so a wait fails this row and not the whole check.
      const fifoAt = (where: string): string => {
        const kept = `${where}.kept`;
        renameSync(where, kept);
        const made = spawnSync("mkfifo", [where]);
        const child = made.status === 0 ? Bun.spawnSync([process.execPath, ...START_FLAGS, "-e", `const { packagesProblem } = await import(${JSON.stringify(join(import.meta.dir, "install-packages.ts"))}); console.log(packagesProblem(${JSON.stringify(putState)}, ${JSON.stringify(putInstall)}) ?? "holds");`], { stdout: "pipe", stderr: "pipe", timeout: 20_000, killSignal: "SIGKILL" }) : null;
        rmSync(where);
        renameSync(kept, where);
        return child === null ? "no FIFO could be made" : child.exitedDueToTimeout ? "IT WAITED on the FIFO" : child.stdout.toString().trim();
      };
      const fifos = [fifoAt(own), fifoAt(recordPath), fifoAt(manifestPath), fifoAt(lockPath)];
      ok(fifos[0].includes("neither a file nor a directory") && fifos[1].includes("there is no record") && fifos[2].includes("package.json can't be read (it is no plain file)") && fifos[3].includes("bun.lock can't be read (it is no plain file)") && packagesProblem(putState, putInstall) === null, `a FIFO in the place of a package's package.json, the record, the install's package.json or its bun.lock is a problem said at once, not a read that waits (${fifos.map((f) => f.slice(0, 50)).join(" | ")})`);
      // What the install pins can't be known.
      const unreadable = after(() => { renameSync(manifestPath, `${manifestPath}.aside`); mkdirSync(manifestPath); }, () => { rmSync(manifestPath, { recursive: true }); renameSync(`${manifestPath}.aside`, manifestPath); }, true);
      ok(unreadable.includes("package.json can't be read") && unreadable.endsWith(`look at ${manifestPath}`) && !unreadable.includes("checkout --commit") && !unreadable.includes("\0"), "a package.json there that can't be read is a problem, not an install that pins nothing, and ends on where to look: no checkout mends it");
      // An install that pins nothing, with packages still in it: a file could import them, and nothing covers them.
      const pinless = after(() => writeFileSync(manifestPath, manifestOf(null)), () => writeFileSync(manifestPath, manifestOf(pins1)), true);
      const noManifest = after(() => renameSync(manifestPath, `${manifestPath}.aside`), () => renameSync(`${manifestPath}.aside`, manifestPath), true);
      ok([pinless, noManifest].every((p) => p === `the install pins no run-time package and its ${PACKAGES_DIR}/node_modules holds a-package, which a file could still import: remove ${putModules}`), `an install that pins nothing, or has no package.json there, does not hold while its node_modules holds a package, and says to remove the directory: its own code may be from before this change, and remove nothing (${pinless})`);
      writeFileSync(manifestPath, manifestOf(null));
      renameSync(putModules, join(putState, "modules-aside"));
      const empty = packagesReport(putState, putInstall);
      mkdirSync(putModules);
      ok(empty.ok && empty.text === "the install pins no run-time package, and holds none" && packagesProblem(putState, putInstall) === null, "with no node_modules, or an empty one, it holds, and its line says it pins none and holds none");
      // Finder's file alone there is nothing to import; a node_modules that can't be listed may hold anything (not tried as root, who lists any directory).
      writeFileSync(join(putModules, ".DS_Store"), "x");
      const pinlessFinder = packagesProblem(putState, putInstall);
      chmodSync(putModules, 0o311);
      const pinlessClosed = process.getuid?.() === 0 ? "what can't be listed (not tried as root)" : (packagesProblem(putState, putInstall) ?? "");
      chmodSync(putModules, 0o755);
      rmSync(join(putModules, ".DS_Store"));
      ok(pinlessFinder === null && pinlessClosed.includes("holds what can't be listed"), `an install that pins nothing holds with Finder's file alone in its node_modules, and does not hold when that directory can't be listed: it is not read as an empty one (${pinlessClosed.slice(0, 120)})`);

      // Two pins, one of them scoped: read in name order whatever order they are written in.
      const pins2 = { "b-package": "2.0.0", "@a-scope/c-package": "1.0.0" };
      const twoState = join(base, "two-state");
      const twoInstall = join(twoState, "install");
      mkdirSync(join(twoInstall, PACKAGES_RUNNER_DIR), { recursive: true });
      writeFileSync(join(twoInstall, PACKAGES_DIR, "package.json"), manifestOf(pins2));
      writeFileSync(join(twoInstall, PACKAGES_DIR, "bun.lock"), lock1);
      const twoStaged = stagePackages(twoState, manifestOf(pins2), lock1, pins2, installer(), at);
      const twoPut = twoStaged.ok ? putPackages(twoState, twoInstall, twoStaged.staged) : "the stage failed";
      const twoReport = packagesReport(twoState, twoInstall);
      ok(twoPut === null && twoReport.ok && twoReport.text === "@a-scope/c-package 1.0.0, b-package 2.0.0 in the install, at their pins and as put", `two pins, one in a scope, are staged, put and held, and said in name order (${twoReport.text})`);
      const reordered = { "@a-scope/c-package": "1.0.0", "b-package": "2.0.0" };
      writeFileSync(join(twoInstall, PACKAGES_DIR, "package.json"), manifestOf(reordered));
      ok(packagesProblem(twoState, twoInstall) === null && packagesHeld(twoState, twoInstall, reordered, lock1), "the same pins written in another order are the same pins: they hold, and a move finds them held");
      const twoModules = join(twoInstall, PACKAGES_DIR, "node_modules");
      mkdirSync(join(twoModules, "@a-scope", "d-package"));
      const inScope = packagesProblem(twoState, twoInstall) ?? "";
      rmSync(join(twoModules, "@a-scope", "d-package"), { recursive: true });
      mkdirSync(join(twoModules, "@another-scope"));
      const emptyScope = packagesProblem(twoState, twoInstall) ?? "";
      rmSync(join(twoModules, "@another-scope"), { recursive: true });
      ok(inScope.includes("node_modules is not as it was put") && emptyScope.includes("node_modules is not as it was put") && packagesProblem(twoState, twoInstall) === null, "a package more inside a pinned package's scope, and another scope's empty directory, are each a change");
      // A scope's directory that is a link, the packages elsewhere: not where they were put.
      renameSync(join(twoModules, "@a-scope"), join(twoState, "scope-elsewhere"));
      symlinkSync(join(twoState, "scope-elsewhere"), join(twoModules, "@a-scope"));
      const scopeLinked = packagesProblem(twoState, twoInstall) ?? "";
      rmSync(join(twoModules, "@a-scope"));
      renameSync(join(twoState, "scope-elsewhere"), join(twoModules, "@a-scope"));
      // And node_modules itself a link to a directory with the same files.
      renameSync(twoModules, join(twoState, "modules-elsewhere"));
      symlinkSync(join(twoState, "modules-elsewhere"), twoModules);
      const modulesLinked = packagesProblem(twoState, twoInstall) ?? "";
      const heldLinked = packagesHeld(twoState, twoInstall, reordered, lock1);
      rmSync(twoModules);
      renameSync(join(twoState, "modules-elsewhere"), twoModules);
      ok(scopeLinked.includes(`${join(twoModules, "@a-scope")} is neither a file nor a directory`) && modulesLinked.includes(`${twoModules} is not a directory`) && !heldLinked && packagesProblem(twoState, twoInstall) === null, "a scope's directory, or node_modules itself, that is a link to the same files elsewhere does not hold: the files are not where they were put");
      // A record written for no pins at all, under an install that pins.
      const twoRecord = join(twoState, PACKAGES_RECORD);
      const twoRecordText = readFileSync(twoRecord, "utf8");
      writeFileSync(twoRecord, JSON.stringify({ ...(JSON.parse(twoRecordText) as object), pins: {} }));
      const putForNone = packagesProblem(twoState, twoInstall) ?? "";
      writeFileSync(twoRecord, twoRecordText);
      ok(putForNone.includes("the install pins @a-scope/c-package 1.0.0, b-package 2.0.0 and its packages were put for none"), "a record of no pins under an install that pins says the packages were put for none");

      // The install made and moved with packages, on git fixtures: commits that pin nothing, a package, the same again,
      // the same under another lockfile, another version, a range, no lockfile, and a key beside the six.
      const GIT = fixtureGit();
      const git: GitRun = (args) => {
        const r = spawnSync(GIT, ["-c", "user.name=t", "-c", "user.email=t@t.invalid", "-c", "commit.gpgsign=false", "-c", "init.defaultBranch=main", ...args], { encoding: "utf8", env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: root, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } });
        return { code: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
      };
      const src = join(base, "src");
      mkdirSync(join(src, "scripts", "agent-runner"), { recursive: true });
      git(["init", "--quiet", src]);
      for (const f of PROFILE_FILES) writeFileSync(join(src, f), `// ${f}\n`);
      writeFileSync(join(src, PACKAGES_RUNNER_DIR, "uses-a-package.ts"), 'import { version } from "a-package";\nexport const got = version;\n');
      writeFileSync(join(src, PACKAGES_RUNNER_DIR, "throws-as-it-loads.ts"), 'throw new Error("thrown as it loads (the test)");\n');
      // As this repository's own .gitignore has it: the install's node_modules is no change of its own, nor is Finder's file.
      writeFileSync(join(src, ".gitignore"), "node_modules/\n.DS_Store\n");
      const commitOf = (manifest: string | null, lock: string | null, note: string): string => {
        writeFileSync(join(src, "notes.txt"), `${note}\n`);
        if (manifest === null) rmSync(join(src, PACKAGES_DIR, "package.json"), { force: true });
        else writeFileSync(join(src, PACKAGES_DIR, "package.json"), manifest);
        if (lock === null) rmSync(join(src, PACKAGES_DIR, "bun.lock"), { force: true });
        else writeFileSync(join(src, PACKAGES_DIR, "bun.lock"), lock);
        git(["-C", src, "add", "-A"]);
        git(["-C", src, "commit", "--quiet", "-m", note]);
        return git(["-C", src, "rev-parse", "HEAD"]).stdout.trim();
      };
      const lock1b = lockOf("1.0.0", "sha512-another");
      const p0 = commitOf(null, null, "no package.json");
      // As main was before this change: a package.json with development tools alone, and its lockfile.
      const p0b = commitOf(manifestOf(null), lockOf("9.9.9"), "a package.json that pins nothing");
      const p1 = commitOf(manifestOf(pins1), lock1, "a pin");
      const p2 = commitOf(manifestOf(pins1), lock1, "the same pin and lockfile, a note changed");
      const p2b = commitOf(manifestOf(pins1), lock1b, "the same pin, another lockfile");
      const p3 = commitOf(manifestOf({ "a-package": "1.1.0" }), lockOf("1.1.0"), "the pin moved");
      const p4 = commitOf(manifestOf({ "a-package": "^1.1.0" }), lockOf("1.1.0"), "a range");
      const p5 = commitOf(manifestOf({ "a-package": "1.1.0" }), null, "a pin and no lockfile");
      const p6 = commitOf(manifestOf({ "a-package": "1.1.0" }, { patchedDependencies: { "a-package@1.1.0": "patches/p.patch" } }), lockOf("1.1.0"), "a pin and a key beside the six");
      const state = join(base, "state");
      const path = join(state, INSTALL_DIR);
      const modules = join(path, PACKAGES_DIR, "node_modules");
      const headOf = (): string => git(["-C", path, "rev-parse", "HEAD"]).stdout.trim();
      const versionIn = (): string => {
        try {
          return (JSON.parse(readFileSync(join(modules, "a-package", "package.json"), "utf8")) as { version: string }).version;
        } catch {
          return "none";
        }
      };
      const using = (how?: Parameters<typeof installer>[0]): { install: PackagesInstall; now: Date } => ({ install: installer(how), now: at });
      const calls = (): number => given.length;
      const stagedLeft = (): string[] => readdirSync(state).filter((n) => n.startsWith(PACKAGES_MAKING));

      const staleState = join(base, "state-stale-record");
      mkdirSync(staleState);
      writeFileSync(join(staleState, PACKAGES_RECORD), JSON.stringify({ at: "t", pins: pins1, lock: "x", packages: {} }));
      const firstPinless = makeInstall(git, staleState, src, p0);
      ok(firstPinless.ok && firstPinless.packages.put === "none" && !existsSync(join(staleState, PACKAGES_RECORD)), "a first make at a commit that pins nothing, under a record an install long gone left, removes the record and has nothing to say of packages removed: it held none");
      const neverMade = makeInstall(git, state, src, p1, using({ fail: "no network (the test)" }));
      ok(!neverMade.ok && neverMade.problem.includes("no network (the test)") && neverMade.problem.endsWith("The packages had to be installed for this make (it is the first), which needs the registry: no install was made") && !existsSync(path) && !existsSync(join(state, INSTALL_MAKING)) && stagedLeft().length === 0, "a first make whose packages can't be installed makes no install, and leaves nothing of the make or the stage");
      const n0 = calls();
      const made = makeInstall(git, state, src, p1, using());
      ok(made.ok && made.packages.put === "installed" && made.packages.problem === null && JSON.stringify(made.packages.pins) === JSON.stringify(pins1) && headOf() === p1 && versionIn() === "1.0.0" && packagesProblem(state, path) === null, "a make at a commit that pins a package installs it and puts it in the install, where it holds");
      ok(calls() === n0 + 1 && given[n0].manifest === manifestOf(pins1) && given[n0].lock === lock1, "from the commit's own package.json and bun.lock, read from git before the checkout");
      ok(git(["-C", path, "status", "--porcelain"]).stdout.trim() === "" && stagedLeft().length === 0, "the install has no change of its own for it, and no staging directory is left");
      const n1 = calls();
      const same = makeInstall(git, state, src, p2, using({ fail: "the install was run (the test)" }));
      ok(same.ok && same.packages.put === "as they were" && calls() === n1 && headOf() === p2 && packagesProblem(state, path) === null, "a move that changes neither a pin nor the lockfile runs no install: the packages are as they were put, and hold");
      const bare = makeInstall(git, state, src, p1);
      ok(bare.ok && bare.packages.put === "as they were" && headOf() === p1, "so such a move needs no way to install");
      // What a make stopped partway left staged, or set aside: a make that stages nothing still removes it.
      mkdirSync(join(state, PACKAGES_MAKING, STAGE_CACHE), { recursive: true });
      mkdirSync(join(state, `${PACKAGES_MAKING}.old`, "an-older-package"), { recursive: true });
      const tidy = makeInstall(git, state, src, p1);
      ok(tidy.ok && tidy.packages.put === "as they were" && stagedLeft().length === 0, "and removes what a make stopped partway left staged or set aside");
      // The same pin under another lockfile (review pass 1): the packages were put from the older one, so they are not held.
      const refusedLock = makeInstall(git, state, src, p2b);
      ok(!refusedLock.ok && refusedLock.problem.includes("was given no way to install them") && headOf() === p1, "a move to a commit with the same pin and another lockfile is one that installs: refused with no way to install");
      const n2 = calls();
      const relocked = makeInstall(git, state, src, p2b, using());
      ok(relocked.ok && relocked.packages.put === "installed" && calls() === n2 + 1 && given[n2].lock === lock1b && readPackagesRecord(state)?.lock === sha256Hex(lock1b) && headOf() === p2b && packagesProblem(state, path) === null, "and with one, it installs from the newer lockfile and records it");
      const backLock = makeInstall(git, state, src, p1, using());
      ok(backLock.ok && backLock.packages.put === "installed" && headOf() === p1, "and back again installs again");
      const refusedBare = makeInstall(git, state, src, p3);
      ok(!refusedBare.ok && refusedBare.problem.includes("pins a-package, and this make was given no way to install them") && headOf() === p1 && versionIn() === "1.0.0", "a move to another pin with no way to install is refused, the install left where it was");
      const refusedFail = makeInstall(git, state, src, p3, using({ fail: "error: lockfile had changes, but lockfile is frozen" }));
      ok(!refusedFail.ok && refusedFail.problem.includes("lockfile is frozen") && refusedFail.problem.endsWith("The packages had to be installed for this make (the install's are not held as put for this commit's pins and lockfile), which needs the registry: the install is left as it was") && headOf() === p1 && versionIn() === "1.0.0" && packagesProblem(state, path) === null && stagedLeft().length === 0, "a move whose install fails is refused: the install is at the commit it was on, its packages as they were, and they still hold");
      const refusedWrong = makeInstall(git, state, src, p3, using({ version: "1.0.0" }));
      ok(!refusedWrong.ok && refusedWrong.problem.includes("put a-package 1.0.0, not the 1.1.0") && headOf() === p1, "so is one whose install put another version than the commit pins");
      const n3 = calls();
      const refusedRange = makeInstall(git, state, src, p4, using());
      const refusedKey = makeInstall(git, state, src, p6, using());
      ok(!refusedRange.ok && refusedRange.problem.includes("not one exact version") && !refusedKey.ok && refusedKey.problem.includes("has patchedDependencies beside") && calls() === n3 && headOf() === p1, "a commit whose package.json gives a range, or has a key beside the six, is refused before any install runs");
      const refusedNoLock = makeInstall(git, state, src, p5, using());
      ok(!refusedNoLock.ok && refusedNoLock.problem.includes("bun.lock couldn't be read") && headOf() === p1, "a commit that pins a package and has no bun.lock is refused");
      const showFails: GitRun = (args, opts) => (args.includes("ls-tree") ? { code: 128, stdout: "", stderr: "ls-tree failed (the test)" } : git(args, opts));
      const refusedTree = makeInstall(showFails, state, src, p3, using());
      ok(!refusedTree.ok && refusedTree.problem.includes("ls-tree failed (the test)") && headOf() === p1, "a commit whose tree can't be read for its package.json is refused, not read as one that pins nothing");
      const overflows: GitRun = (args, opts) => (args.includes("show") && args.some((a) => a.endsWith("package.json")) ? { ...git(args, opts), overflow: true } : git(args, opts));
      const refusedBig = makeInstall(overflows, state, src, p3, using());
      ok(!refusedBig.ok && refusedBig.problem.includes("package.json couldn't be read") && headOf() === p1, "a package.json git cut at its bound is refused, not read as far as it came");
      const lockOverflows: GitRun = (args, opts) => (args.includes("show") && args.some((a) => a.endsWith("bun.lock")) ? { ...git(args, opts), overflow: true } : git(args, opts));
      const refusedBigLock = makeInstall(lockOverflows, state, src, p3, using());
      ok(!refusedBigLock.ok && refusedBigLock.problem.endsWith("the install is left as it was: it is over four megabytes") && refusedBig.ok === false && refusedBig.problem.endsWith("the install is left as it was: it is over a megabyte") && headOf() === p1, "nor is a bun.lock cut at its bound handed to an install; each says which bound");
      const wordless = (file: string): GitRun => (args, opts) => (args.includes("show") && args.some((a) => a.endsWith(file)) ? { code: 1, stdout: "", stderr: "" } : git(args, opts));
      const noWords = [makeInstall(wordless("package.json"), state, src, p3, using()), makeInstall(wordless("bun.lock"), state, src, p3, using())];
      ok(noWords.every((r) => !r.ok && r.problem.endsWith("the install is left as it was: git said nothing")) && headOf() === p1, "a read of either that git fails with no word says so, and ends on no empty reason");
      const bounds: Record<string, number | undefined> = {};
      const boundSpy: GitRun = (args, opts) => {
        if (args.includes("show")) bounds[(args.at(-1) ?? "").split(":")[1] ?? ""] = opts?.maxBytes;
        return git(args, opts);
      };
      makeInstall(boundSpy, state, src, p1);
      ok(bounds[`${PACKAGES_DIR}/package.json`] === 1_000_000 && bounds[`${PACKAGES_DIR}/bun.lock`] === 4_000_000, `git is given the bound each refusal names: a megabyte for the package.json, four for the lockfile (${JSON.stringify(bounds)})`);
      const checkoutFails: GitRun = (args, opts) => (args.includes("checkout") ? { code: 1, stdout: "", stderr: "checkout failed (the test)" } : git(args, opts));
      const refusedCheckout = makeInstall(checkoutFails, state, src, p3, using());
      ok(!refusedCheckout.ok && refusedCheckout.problem.includes("checkout failed (the test)") && headOf() === p1 && versionIn() === "1.0.0" && stagedLeft().length === 0 && packagesProblem(state, path) === null, "a checkout that fails after the stage leaves the install and its packages as they were, and the staged ones are removed");
      const movedPin = makeInstall(git, state, src, p3, using());
      ok(movedPin.ok && movedPin.packages.put === "installed" && movedPin.from === p1 && headOf() === p3 && versionIn() === "1.1.0" && packagesProblem(state, path) === null && readPackagesRecord(state)?.pins["a-package"] === "1.1.0", "a move to another pin installs it and puts it in the older one's place, the record written for it");
      ok(stagedLeft().length === 0, "with nothing staged or set aside left");
      // A package changed in the install: the next make, at the commit it is on, installs again.
      writeFileSync(join(modules, "a-package", "dist", "index.js"), "changed in place\n");
      ok((packagesProblem(state, path) ?? "").includes("is not as it was put"), "a package changed in the install does not hold");
      const mendedMake = makeInstall(git, state, src, p3, using());
      ok(mendedMake.ok && mendedMake.from === p3 && mendedMake.packages.put === "installed" && packagesProblem(state, path) === null, "and a make at the commit it is on installs it again: `setup.ts checkout` mends what its problem names");
      // The install's scripts/ as committed, the put node_modules aside: asked of git (review pass 2). Each change is
      // made, read by the run's check, the pure reading of the packages and the line, and undone.
      const runner = join(path, PACKAGES_RUNNER_DIR);
      const changed = (change: () => void, undo: () => void): { git: string; packages: string | null; line: { ok: boolean; text: string } } => {
        change();
        const got = { git: runPackagesProblem(git, state, path) ?? "", packages: packagesProblem(state, path), line: packagesLine(git, state, path) };
        undo();
        return got;
      };
      ok(scriptsProblem(git, path) === null && runPackagesProblem(git, state, path) === null && packagesLine(git, state, path).ok, "an install with its packages put has no change of its own under scripts/ for git: the put node_modules is the one thing expected there");
      const nearer = changed(() => { mkdirSync(join(runner, "node_modules", "a-package"), { recursive: true }); writeFileSync(join(runner, "node_modules", "a-package", "package.json"), '{"name":"a-package","version":"1.1.0"}'); }, () => rmSync(join(runner, "node_modules"), { recursive: true }));
      ok(nearer.git.includes(`the install has changes of its own under scripts/ (1 path(s): !! ${PACKAGES_RUNNER_DIR}/node_modules/)`) && nearer.git.includes(`remove what was added (an entry that begins ?? or !!)`) && nearer.packages === null && !nearer.line.ok && nearer.line.text === nearer.git, `a node_modules nearer the runner's files, a package in it under the pin's name, refuses the run and fails the line, named by git; the packages' own reading holds, which is why git is asked (${nearer.git.slice(0, 160)})`);
      const selfNamed = changed(() => writeFileSync(join(runner, "package.json"), '{"name":"a-package","type":"module","exports":"./guard.ts"}'), () => rmSync(join(runner, "package.json")));
      const configs = ["tsconfig.json", "jsconfig.json"].map((n) => changed(() => writeFileSync(join(runner, n), '{"compilerOptions":{"paths":{"a-package":["./guard.ts"]}}}'), () => rmSync(join(runner, n))));
      ok(selfNamed.git.includes(`?? ${PACKAGES_RUNNER_DIR}/package.json`) && selfNamed.packages === null && configs[0].git.includes(`?? ${PACKAGES_RUNNER_DIR}/tsconfig.json`) && configs[1].git.includes(`?? ${PACKAGES_RUNNER_DIR}/jsconfig.json`), "so does a package.json beside the runner's files that names itself the pinned package (Bun resolves a package's own name by the nearest one), and a tsconfig.json or a jsconfig.json there");
      const lockEdited = changed(() => writeFileSync(join(path, PACKAGES_DIR, "bun.lock"), lockOf("1.1.0", "sha512-edited")), () => undefined);
      ok(lockEdited.git.includes(`M ${PACKAGES_DIR}/bun.lock`) && lockEdited.git.endsWith(`Put a changed file back with \`git -C ${path} restore --source=HEAD --staged --worktree -- <its path>\` (a renamed one by both its paths), and remove what was added (an entry that begins ?? or !!)`) && (lockEdited.packages ?? "").includes("is not the lockfile its packages were put from"), "an edit to the install's bun.lock is named by git with the command that puts it back, before the packages' reading names a checkout that would be refused for it");
      const refusedDirty = makeInstall(git, state, src, p3, using());
      ok(!refusedDirty.ok && refusedDirty.problem.includes(`has changes of its own (1 path(s): M ${PACKAGES_DIR}/bun.lock): it is left as it is. Put a changed file back with \`git -C ${path} restore --source=HEAD --staged --worktree -- <its path>\``), "and a make refused for a change of the install's own names the path and how it is put back");
      // Staged too, as a `git add` in the install leaves it: the command takes the index and the file both.
      git(["-C", path, "add", `${PACKAGES_DIR}/bun.lock`]);
      const stagedEdit = runPackagesProblem(git, state, path) ?? "";
      git(["-C", path, "restore", "--source=HEAD", "--staged", "--worktree", "--", `${PACKAGES_DIR}/bun.lock`]);
      ok(stagedEdit.includes(`(1 path(s): M ${PACKAGES_DIR}/bun.lock)`) && runPackagesProblem(git, state, path) === null && git(["-C", path, "status", "--porcelain"]).stdout === "", "followed as written, the edit staged first even, the install holds again and git has no change of its own there");
      const tracked = changed(() => writeFileSync(join(path, PROFILE_FILES[0]), "// edited in place\n"), () => git(["-C", path, "checkout", "--", PROFILE_FILES[0]]));
      ok(tracked.git.includes(`M ${PROFILE_FILES[0]}`) && tracked.git.includes("is a change to the runner's own code"), "an edit to a file of the runner's own is a change there too");
      const finderFiles = [join(path, PACKAGES_DIR, ".DS_Store"), join(runner, ".DS_Store"), join(modules, ".DS_Store"), join(modules, "a-package", ".DS_Store")];
      const withFinderFiles = changed(() => { for (const f of finderFiles) writeFileSync(f, "x"); }, () => { for (const f of finderFiles) rmSync(f); });
      const emptyNearer = changed(() => mkdirSync(join(runner, "node_modules")), () => rmSync(join(runner, "node_modules"), { recursive: true }));
      const emptyOther = changed(() => mkdirSync(join(runner, "an-empty-directory")), () => rmSync(join(runner, "an-empty-directory"), { recursive: true }));
      ok(withFinderFiles.git === "" && withFinderFiles.line.ok && emptyOther.git === "" && emptyNearer.git.includes(`1 path(s): !! ${PACKAGES_RUNNER_DIR}/node_modules/`), `Finder's files under scripts/ and in the packages are let be, and an empty directory, which git does not see and which turns nothing; an empty node_modules beside the runner's files git does list, as ignored, and it is named like a full one (${withFinderFiles.git.slice(0, 120)})`);
      const linkedModules = changed(() => { renameSync(modules, join(state, "modules-elsewhere")); symlinkSync(join(state, "modules-elsewhere"), modules); }, () => { rmSync(modules); renameSync(join(state, "modules-elsewhere"), modules); });
      ok(linkedModules.git.includes(`?? ${PACKAGES_DIR}/node_modules`) && (linkedModules.packages ?? "").includes("is not a directory"), "a node_modules that is a link is an added path for git, which ignores a directory of that name alone: named so, with how to undo it");
      // The install is the install by whatever path it is reached: its state directory through a link.
      symlinkSync(state, join(base, "state-link"));
      const byLink = [packagesLine(git, join(base, "state-link"), path), packagesLine(git, state, join(base, "state-link", INSTALL_DIR))];
      ok(byLink.every((l) => l.ok && l.text === "a-package 1.1.0 in the install, at its pin and as put") && runPackagesProblem(git, join(base, "state-link"), path) === null, `the install is read as the install when its state directory is given by a link, or it by a path through one: not as some other checkout, where nothing is read (${byLink[0].text.slice(0, 80)})`);
      // A directory a commit emptied, Finder's file left in it: each ignored path is listed by itself, so it is let be.
      const leftBehind = changed(() => { mkdirSync(join(path, PACKAGES_DIR, "a-directory-a-commit-emptied")); writeFileSync(join(path, PACKAGES_DIR, "a-directory-a-commit-emptied", ".DS_Store"), "x"); }, () => rmSync(join(path, PACKAGES_DIR, "a-directory-a-commit-emptied"), { recursive: true }));
      ok(leftBehind.git === "" && leftBehind.line.ok, `a directory that holds Finder's file alone, as one a later commit emptied does, refuses nothing (${leftBehind.git.slice(0, 120)})`);
      const oddNames = [join(path, PACKAGES_DIR, "a directory with spaces"), join(runner, "un répertoire")];
      const oddlyNamed = changed(() => { for (const d of oddNames) { mkdirSync(d); writeFileSync(join(d, ".DS_Store"), "x"); } }, () => { for (const d of oddNames) rmSync(d, { recursive: true }); });
      const oddAdded = changed(() => { mkdirSync(oddNames[0]); writeFileSync(join(oddNames[0], "package.json"), "{}"); }, () => rmSync(oddNames[0], { recursive: true }));
      const finderDirectory = changed(() => { mkdirSync(join(runner, ".DS_Store")); writeFileSync(join(runner, ".DS_Store", "package.json"), '{"name":"a-package"}'); }, () => rmSync(join(runner, ".DS_Store"), { recursive: true }));
      ok(oddlyNamed.git === "" && oddAdded.git.includes(`(1 path(s): ?? ${PACKAGES_DIR}/a directory with spaces/)`) && finderDirectory.git.includes(`!! ${PACKAGES_RUNNER_DIR}/.DS_Store/`), `Finder's file is let be in a directory whose name has a space or a letter outside ASCII, which git would otherwise write in quotes, and a path added in the first is named as it is; a directory of Finder's file's own name is not Finder's file, and is refused with what it holds (${oddlyNamed.git.slice(0, 120)})`);
      const renamed = changed(() => git(["-C", path, "mv", PROFILE_FILES[0], `${PACKAGES_RUNNER_DIR}/moved-by-hand.ts`]), () => git(["-C", path, "restore", "--source=HEAD", "--staged", "--worktree", "--", `${PACKAGES_RUNNER_DIR}/moved-by-hand.ts`, PROFILE_FILES[0]]));
      const endsOnSpace = changed(() => writeFileSync(join(runner, "ends on a space "), "x"), () => rmSync(join(runner, "ends on a space ")));
      const holdsBreak = changed(() => writeFileSync(join(runner, "a line\nbreak"), "x"), () => rmSync(join(runner, "a line\nbreak")));
      ok(renamed.git.includes(`(1 path(s): R ${PACKAGES_RUNNER_DIR}/moved-by-hand.ts (from ${PROFILE_FILES[0]}))`) && endsOnSpace.git.includes(`(1 path(s): ?? ${JSON.stringify(`${PACKAGES_RUNNER_DIR}/ends on a space `)})`) && holdsBreak.git.includes(`(1 path(s): ?? ${JSON.stringify(`${PACKAGES_RUNNER_DIR}/a line\nbreak`)})`) && runPackagesProblem(git, state, path) === null, `a staged rename is one path, said with where it came from, and put back by the command given both its paths; a name that showing would change, one that ends on a space or holds a line break, is said in quotes, whole (${renamed.git.slice(0, 140)})`);
      // The install's own config says how its status is listed by default; the run's reading does not take its word.
      const configured = (value: string, change: () => void, undo: () => void): string => {
        git(["-C", path, "config", "status.showUntrackedFiles", value]);
        const got = changed(change, undo).git;
        git(["-C", path, "config", "--unset", "status.showUntrackedFiles"]);
        return got;
      };
      const hidden = configured("no", () => writeFileSync(join(runner, "package.json"), '{"name":"a-package"}'), () => rmSync(join(runner, "package.json")));
      const spread = configured("all", () => undefined, () => undefined);
      ok(hidden.includes(`?? ${PACKAGES_RUNNER_DIR}/package.json`) && spread === "", `an install whose config hides untracked files still has an added package.json named, and one whose config lists every file apart is not refused for the files of the put node_modules (${spread.slice(0, 120)})`);
      // No repository of its own where the install should be: git is told which one, and does not answer for one above.
      ok((scriptsProblem(git, join(path, PACKAGES_DIR)) ?? "").includes("couldn't be read"), "a directory with no .git of its own, inside a repository, is not read as that repository: the reading fails, and refuses");
      // A move is refused for what a run is: the same reading.
      const refusedNearer = ((): string => {
        mkdirSync(join(runner, "node_modules", "a-package"), { recursive: true });
        writeFileSync(join(runner, "node_modules", "a-package", "package.json"), "{}");
        const r = makeInstall(git, state, src, p1, using());
        rmSync(join(runner, "node_modules"), { recursive: true });
        return r.ok ? "MOVED" : r.problem;
      })();
      ok(refusedNearer.startsWith("the install has changes of its own under scripts/ (1 path(s): !! scripts/agent-runner/node_modules/)") && refusedNearer.endsWith(": it is left as it is") && headOf() === p3, "a make is refused for an ignored path under scripts/ as a run is, by the same reading, so the command a refusal names does not move an install git would refuse");
      const statusArgs: string[][] = [];
      scriptsProblem((args, opts) => { statusArgs.push(args); return git(args, opts); }, path);
      ok(JSON.stringify(statusArgs) === JSON.stringify([["--no-optional-locks", `--git-dir=${join(path, ".git")}`, `--work-tree=${path}`, "status", "--porcelain", "-z", "--untracked-files=normal", "--ignored=matching", "--ignore-submodules=none", "--", PACKAGES_DIR]]), `git is asked once: of the install's own repository, named; of scripts/ alone; untracked and ignored paths listed whatever its config says, each as it is and ended by a NUL; and with no lock taken in the install (${JSON.stringify(statusArgs)})`);
      const outsideScripts = changed(() => writeFileSync(join(path, "added-outside-scripts.txt"), "x"), () => rmSync(join(path, "added-outside-scripts.txt")));
      const sevenAdded = changed(() => { for (let k = 0; k < 7; k++) writeFileSync(join(runner, `added-${k}.json`), "{}"); }, () => { for (let k = 0; k < 7; k++) rmSync(join(runner, `added-${k}.json`)); });
      ok(outsideScripts.git === "" && sevenAdded.git.includes(`(7 path(s): ${[0, 1, 2, 3, 4].map((k) => `?? ${PACKAGES_RUNNER_DIR}/added-${k}.json`).join("; ")}; and 2 more)`), `a path added outside scripts/ is not this reading's (a move refuses it), and seven added under it are said as five and how many more (${sevenAdded.git.slice(0, 200)})`);
      // A make reads the untracked whatever the install's config says, as a run does.
      git(["-C", path, "config", "status.showUntrackedFiles", "no"]);
      writeFileSync(join(path, "added-outside-scripts.txt"), "x");
      const hiddenFromMake = makeInstall(git, state, src, p1, using());
      rmSync(join(path, "added-outside-scripts.txt"));
      git(["-C", path, "config", "--unset", "status.showUntrackedFiles"]);
      ok(!hiddenFromMake.ok && hiddenFromMake.problem.includes("has changes of its own (1 path(s): ?? added-outside-scripts.txt)") && headOf() === p3, "and a make refuses an added file anywhere in the install, though the install's config would hide it");
      const silentStatus: GitRun = (args, opts) => (args.includes("status") ? { code: 1, stdout: "", stderr: "" } : git(args, opts));
      ok((scriptsProblem(silentStatus, path) ?? "").includes("couldn't be read (git said nothing)") && (scriptsProblem((args, opts) => (args.includes("status") ? { code: 0, stdout: `?? ${PACKAGES_DIR}/node_modules/\0`, stderr: "" } : git(args, opts)), path) ?? "").includes(`?? ${PACKAGES_DIR}/node_modules/`), "a status that fails with no word says so; and the put node_modules is let be as an ignored path alone, not as an added one");
      const statusOf = (stdout: string): string => scriptsProblem((args, opts) => (args.includes("status") ? { code: 0, stdout, stderr: "" } : git(args, opts)), path) ?? "";
      ok(statusOf(`?? ${PACKAGES_RUNNER_DIR}/.DS_Store\0`).includes(`(1 path(s): ?? ${PACKAGES_RUNNER_DIR}/.DS_Store)`) && statusOf(`C  ${PACKAGES_DIR}/a-copy.txt\0${PACKAGES_DIR}/notes.txt\0`).includes(`(1 path(s): C ${PACKAGES_DIR}/a-copy.txt (from ${PACKAGES_DIR}/notes.txt))`), "nor is Finder's file let be as an added path, were git not to ignore it; and a copy's entry, which git lists where the install's config asks for copies, is one path with where it came from, as a rename's is");
      const statusFails: GitRun = (args, opts) => (args.includes("status") ? { code: 128, stdout: "", stderr: "fatal: status failed (the test)" } : git(args, opts));
      ok((runPackagesProblem(statusFails, state, path) ?? "").includes("couldn't be read (fatal: status failed (the test))") && !packagesLine(statusFails, state, path).ok, "a status git can't give is a problem, not a clean install");
      // A put stopped partway (review pass 1): the older node_modules set aside, the new not in; then the new in, the record not written.
      renameSync(modules, join(state, `${PACKAGES_MAKING}.old`));
      const halfOut = packagesProblem(state, path) ?? "";
      const mendedHalf = makeInstall(git, state, src, p3, using());
      ok(halfOut.includes("node_modules is not there") && mendedHalf.ok && mendedHalf.packages.put === "installed" && packagesProblem(state, path) === null && stagedLeft().length === 0, "a put stopped after the older node_modules was set aside: the packages don't hold, and the next make installs them and removes what was set aside");
      const recordAt = join(state, PACKAGES_RECORD);
      const recordWas = readFileSync(recordAt, "utf8");
      writeFileSync(recordAt, recordWas.replace(/"digest": "[0-9a-f]{64}"/, `"digest": "${"0".repeat(64)}"`));
      const halfIn = packagesProblem(state, path) ?? "";
      const mendedRecord = makeInstall(git, state, src, p3, using());
      ok(halfIn.includes("is not as it was put") && mendedRecord.ok && mendedRecord.packages.put === "installed" && packagesProblem(state, path) === null, "a put stopped before its record was written, the record an older put's: they don't hold, and the next make installs them");
      // A commit that pins nothing: what the install held goes, with its record.
      mkdirSync(join(state, PACKAGES_MAKING, "left-by-a-stage"), { recursive: true });
      const back = makeInstall(git, state, src, p0);
      ok(back.ok && back.packages.put === "removed" && back.packages.problem === null && headOf() === p0 && !existsSync(modules) && !existsSync(recordAt) && stagedLeft().length === 0 && packagesProblem(state, path) === null, "a move to a commit with no package.json removes the install's node_modules and the record of it, so nothing is left to import with nothing to cover it; it holds");
      const backAgain = makeInstall(git, state, src, p0);
      ok(backAgain.ok && backAgain.packages.put === "none", "made again there, it has nothing to remove");
      const preChange = makeInstall(git, state, src, p0b);
      ok(preChange.ok && preChange.packages.put === "none" && headOf() === p0b && packagesProblem(state, path) === null, "a commit whose package.json pins nothing, as main's did before this change, needs no install and no way to run one, its lockfile not read");
      makeInstall(git, state, src, p0);
      const forward = makeInstall(git, state, src, p3);
      ok(!forward.ok && forward.problem.includes("was given no way to install them") && headOf() === p0, "and forward again to a commit that pins is a move that installs");
      // A put that fails: the record's place is taken by a directory, so it can't be written.
      mkdirSync(recordAt);
      const putFails = makeInstall(git, state, src, p1, using());
      ok(putFails.ok && putFails.packages.put === "installed" && (putFails.packages.problem ?? "").includes("the install's packages are in place, and their record couldn't be written") && headOf() === p1 && versionIn() === "1.0.0" && (packagesProblem(state, path) ?? "").includes("no record"), "a put that can't write its record leaves the move made and the packages in place, says so, and the packages do not hold");
      rmSync(recordAt, { recursive: true });

      // From the checkout a command runs from: the install's packages are the install's alone (review pass 1).
      const fromInstall = packagesLine(git, state, path);
      const fromElsewhere = packagesLine(git, state, src);
      ok(!fromInstall.ok && fromInstall.text === packagesProblem(state, path) && runPackagesProblem(git, state, path) === fromInstall.text, "from the install, a command's line and a run's check are the reading of the install's packages");
      ok(fromElsewhere.ok && fromElsewhere.text.includes(`this checkout (${src}) is not the runner's install`) && fromElsewhere.text.includes(`Run \`bun ${START_FLAGS.join(" ")} ${join(path, "scripts/agent-runner/setup.ts")} verify\` to read them (an install that prints no \`packages:\` line there is from before this check: move it first)`) && fromElsewhere.text.endsWith("loads this checkout's own node_modules, which nothing checks") && runPackagesProblem(git, state, src) === null, "from any other checkout the line says they are not read there, gives the command that reads them, and says what a run from there would load unchecked; a run's check there is the stamp's alone");
      // An empty directory where the install would be is no install: no command of it could be run.
      mkdirSync(join(base, "state-with-no-install", INSTALL_DIR), { recursive: true });
      const beforeAnyInstall = packagesLine(git, join(base, "state-with-no-install"), src);
      ok(beforeAnyInstall.ok && beforeAnyInstall.text.includes(`There is no install at ${join(base, "state-with-no-install", INSTALL_DIR)} yet: \`setup.ts checkout\` makes one.`) && !beforeAnyInstall.text.includes(" verify`"), "and with no install made yet, an empty directory in its place even, it says so, and names no command of an install that is not there");

      // A lockfile git writes out otherwise than the commit has it, by a line-ending rule: a run reads the file, and
      // could not tell it from an edited one, so the packages are not put (review pass 2).
      writeFileSync(join(src, ".gitattributes"), `${PACKAGES_DIR}/bun.lock text eol=crlf\n`);
      const pCrlf = commitOf(manifestOf({ "a-package": "1.2.0" }), lockOf("1.2.0"), "a pin, and a rule that writes the lockfile out with other line endings");
      rmSync(join(src, ".gitattributes"));
      const crlf = makeInstall(git, state, src, pCrlf, using());
      ok(crlf.ok && crlf.packages.put === "staged, not put" && existsSync(join(state, PACKAGES_MAKING, STAGE_WORK, "node_modules", "a-package")) && (crlf.packages.problem ?? "").includes("as git wrote it out, is not the commit's own text") && readFileSync(join(path, PACKAGES_DIR, "bun.lock"), "utf8").includes("\r\n") && runPackagesProblem(git, state, path) !== null, "a commit whose lockfile git writes out with other line endings has its packages staged and not put, and says why: no run could tell that file from an edited one");
      makeInstall(git, state, src, p1, using());
      ok(runPackagesProblem(git, state, path) === null && headOf() === p1, "(the fixture back at a commit with no such rule: it holds)");
      // The same from a rule of the install's own: the words say how it is undone, since git holds the file it wrote
      // out for unchanged and no checkout rewrites it (review pass 4, walked).
      mkdirSync(join(path, ".git", "info"), { recursive: true });
      writeFileSync(join(path, ".git", "info", "attributes"), `${PACKAGES_DIR}/bun.lock text eol=crlf\n`);
      const pOwn = commitOf(manifestOf({ "a-package": "1.3.0" }), lockOf("1.3.0"), "a pin, moved to under a rule of the install's own");
      const ownRule = makeInstall(git, state, src, pOwn, using());
      // git holds the file it wrote for unchanged once its index is newer than the file's own time: made so here, as
      // a status a moment later makes it on a real machine. Then the rule off, and the same make again: still not put.
      const longAgo = new Date(Date.now() - 60_000);
      utimesSync(join(path, PACKAGES_DIR, "bun.lock"), longAgo, longAgo);
      git(["-C", path, "status", "--porcelain"]);
      rmSync(join(path, ".git", "info", "attributes"));
      const ruleOffAlone = makeInstall(git, state, src, pOwn, using());
      rmSync(join(path, PACKAGES_DIR, "bun.lock"));
      git(["-C", path, "checkout", "--", `${PACKAGES_DIR}/bun.lock`]);
      const followed = makeInstall(git, state, src, pOwn, using());
      ok(ownRule.ok && ownRule.packages.put === "staged, not put" && ruleOffAlone.ok && ruleOffAlone.packages.put === "staged, not put" && (ownRule.packages.problem ?? "").endsWith(`Take the rule off that file (one in the commit's own .gitattributes is the commit's: move the install to a commit without it), remove ${join(path, PACKAGES_DIR, "bun.lock")}, put it back with \`git -C ${path} checkout -- ${PACKAGES_DIR}/bun.lock\` (git holds the file as it is for unchanged, and writes it out again only once it is gone), and run this again`) && followed.ok && followed.packages.put === "installed" && versionIn() === "1.3.0" && runPackagesProblem(git, state, path) === null, `the problem says how it is undone; with the rule taken off and no more, the same make stages and does not put again; followed as written the packages are put and hold (${(followed.ok ? (followed.packages.problem ?? followed.packages.put) : followed.problem).slice(0, 160)})`);
      makeInstall(git, state, src, p1, using());

      // The one way a file that imports a package is loaded (review pass 4): loadPackaged asks the run's check, then
      // loads the file. Asked in a child started with the runner's flags, as a tick is: the loader loads nothing for
      // a start without them (review pass 5), as this check's own may be, and a module once loaded is the process's.
      const loaderScript = join(base, "load-packaged.ts");
      writeFileSync(loaderScript, [
        'import { spawnSync } from "node:child_process";',
        `import { loadPackaged } from ${JSON.stringify(join(import.meta.dir, "install.ts"))};`,
        "const [gitBin, home, state, here, file] = process.argv.slice(2) as [string, string, string, string, string];",
        'const git = (args: string[]) => { const r = spawnSync(gitBin, args, { encoding: "utf8", env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } }); return { code: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" }; };',
        "const r = await loadPackaged<{ got: string }>(git, state, here, file);",
        "console.log(JSON.stringify(r.ok ? { ok: true, got: r.module.got } : r));",
      ].join("\n") + "\n");
      // A start without the third flag is given a registry that is not there: were the loader to load for it, and a package be missing, Bun would ask.
      const loaded = (of: string, file: string, flags: readonly string[] = START_FLAGS, here = path): { ok: boolean; got?: string; problem?: string } => {
        const r = Bun.spawnSync([process.execPath, ...flags, loaderScript, GIT, root, of, here, file], { cwd: state, env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: root, TMPDIR: base, NO_COLOR: "1", ...(flags.includes("--no-install") ? {} : { BUN_CONFIG_REGISTRY: "http://127.0.0.1:9" }) }, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 60_000, killSignal: "SIGKILL" });
        try {
          return JSON.parse(r.stdout.toString().trim().split("\n").at(-1) ?? "") as { ok: boolean; got?: string; problem?: string };
        } catch {
          return { ok: false, problem: `THE CHILD SAID NOTHING TO READ (exit ${r.exitCode}): ${r.stderr.toString().slice(-300)}` };
        }
      };
      const heldLoad = loaded(state, "uses-a-package.ts");
      ok(heldLoad.ok && heldLoad.got === "1.0.0", `loadPackaged, in an install whose packages hold, loads the file and gives its module (${JSON.stringify(heldLoad).slice(0, 200)})`);
      const ranMark = join(base, "the-package-s-changed-code-ran");
      writeFileSync(join(modules, "a-package", "dist", "index.js"), `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(ranMark)}, "x");\nexport const version = "changed";\n`);
      const refusedLoad = loaded(state, "uses-a-package.ts");
      const ranBeforeTheCheck = existsSync(ranMark);
      const uncheckedLoad = loaded(join(base, "state-of-another-install"), "uses-a-package.ts");
      ok(!refusedLoad.ok && refusedLoad.problem === runPackagesProblem(git, state, path) && (refusedLoad.problem ?? "").includes("is not as it was put") && !ranBeforeTheCheck, `with the package's code changed the load is refused, in the words of the run's check, and the changed code did not run: the check comes first (${JSON.stringify(refusedLoad).slice(0, 160)})`);
      ok(uncheckedLoad.ok && uncheckedLoad.got === "changed" && existsSync(ranMark), "(the control: asked of a state directory whose install this is not, nothing is checked and the changed code runs and leaves its mark, as from any checkout that is not the install)");
      makeInstall(git, state, src, p1, using());
      writeFileSync(join(runner, "added.json"), "{}");
      const refusedForGit = loaded(state, "uses-a-package.ts");
      rmSync(join(runner, "added.json"));
      ok(!refusedForGit.ok && (refusedForGit.problem ?? "").includes(`the install has changes of its own under ${PACKAGES_DIR}/ (1 path(s): ?? ${PACKAGES_RUNNER_DIR}/added.json)`) && loaded(state, "uses-a-package.ts").ok, "it is refused for a change git sees under scripts/ too, and loads again once that is gone and the packages are put afresh");
      const unflagged = START_FLAGS.map((gone) => loaded(state, "uses-a-package.ts", START_FLAGS.filter((f) => f !== gone)));
      const notWhole = loaded(state, "uses-a-package.ts", START_FLAGS, INSTALL_DIR);
      ok(unflagged.every((r, k) => !r.ok && (r.problem ?? "").startsWith(`uses-a-package.ts is not loaded: start Bun with ${START_FLAGS.join(" ")} (this start had no ${START_FLAGS[k]})`)) && !notWhole.ok && (notWhole.problem ?? "").includes("is not a checkout's whole path"), `a start that lacks any one of the runner's three flags is loaded nothing, the packages held even: without the third Bun would ask the registry for one it could not find; nor is anything loaded from a path that is not whole, which Bun would read as a package's name (${unflagged.map((r) => (r.ok ? "LOADED" : "refused")).join(", ")})`);
      const noSuchNames = ["../agent-runner/uses-a-package.ts", "lib/uses-a-package.ts", join(runner, "uses-a-package.ts"), "uses-a-package.js", "uses-a-package.TS", ".uses-a-package.ts", "-uses-a-package.ts", "uses-a-package", ""].map((n) => loaded(state, n));
      ok(noSuchNames.every((r) => !r.ok && (r.problem ?? "").includes("is no file of the runner's own directory")), `a name with a path, with another ending or with none is no file it loads (${noSuchNames.map((r) => (r.ok ? "LOADED" : "refused")).join(", ")})`);
      const thrownLoad = loaded(state, "throws-as-it-loads.ts");
      ok(!thrownLoad.ok && (thrownLoad.problem ?? "").startsWith("throws-as-it-loads.ts couldn't be loaded: ") && (thrownLoad.problem ?? "").includes("thrown as it loads (the test)"), `a file that throws as it loads is answered as a problem, not thrown on (${(thrownLoad.problem ?? "").slice(0, 120)})`);
      // The command whole: what `checkout` says of the packages.
      git(["-C", src, "checkout", "--quiet", "--detach"]);
      git(["-C", src, "branch", "--quiet", "-f", "main", p0]);
      git(["-C", src, "update-ref", "refs/remotes/origin/main", p1]);
      const runnerDir = join(base, "runner-config");
      mkdirSync(runnerDir, { mode: 0o700 });
      writeFileSync(join(runnerDir, "config.json"), JSON.stringify({ initiative: "I", maintainerLinearId: "00000000-0000-4000-8000-000000000000", mainCheckout: src }), { mode: 0o600 });
      const cmdState = join(base, "state-command");
      const cmdHead = (): string => git(["-C", join(cmdState, INSTALL_DIR), "rev-parse", "HEAD"]).stdout.trim();
      const io = { runnerDir, state: cmdState, home: root, git, now: at };
      const said = (r: { lines: string[] }): string => r.lines.join(" | ");
      const first = checkout({ ...io, commit: null, packagesInstall: installer() });
      ok(first.ok && said(first).includes("  Packages: a-package 1.0.0 installed from the commit's lockfile.") && said(first).includes("  ✓ packages: a-package 1.0.0 in the install, at its pin and as put"), `\`checkout\` says what it installed, and that the packages hold (${said(first).slice(0, 400)})`);
      git(["-C", src, "update-ref", "refs/remotes/origin/main", p2]);
      const second = checkout({ ...io, commit: null, packagesInstall: installer({ fail: "the install was run (the test)" }) });
      ok(second.ok && said(second).includes("  Packages: a-package 1.0.0, as they were put (neither a pin nor the lockfile moved).") && said(second).includes("  ✓ packages:"), "a move that changes neither says they are as they were put");
      git(["-C", src, "update-ref", "refs/remotes/origin/main", p3]);
      const third = checkout({ ...io, commit: null, packagesInstall: installer({ fail: "no network (the test)" }) });
      ok(!third.ok && third.lines.length === 1 && third.lines[0].startsWith("✗ ") && third.lines[0].includes("no network (the test)") && third.lines[0].includes("the install is left as it was") && cmdHead() === p2, "a move whose install fails fails the command with the one line, the install not moved");
      const none5 = checkout({ ...io, commit: null });
      ok(!none5.ok && none5.lines[0].includes("was given no way to install them") && cmdHead() === p2, "and so does one given no way to install");
      const fourth = checkout({ ...io, commit: null, packagesInstall: installer() });
      ok(fourth.ok && said(fourth).includes("  Packages: a-package 1.1.0 installed from the commit's lockfile.") && said(fourth).includes("  ✓ packages: a-package 1.1.0 in the install") && cmdHead() === p3, "the next one, its install passing, moves it and says so");
      // The packages put and recorded, and something nearer the runner's files: the command is refused in one line.
      const cmdNearer = join(cmdState, INSTALL_DIR, PACKAGES_RUNNER_DIR, "node_modules");
      mkdirSync(join(cmdNearer, "a-package"), { recursive: true });
      writeFileSync(join(cmdNearer, "a-package", "package.json"), '{"name":"a-package","version":"1.1.0"}');
      const nearerCmd = checkout({ ...io, commit: null, packagesInstall: installer() });
      rmSync(cmdNearer, { recursive: true });
      ok(!nearerCmd.ok && nearerCmd.lines.length === 1 && nearerCmd.lines[0].startsWith(`✗ the install has changes of its own under scripts/ (1 path(s): !! ${PACKAGES_RUNNER_DIR}/node_modules/)`), "an install with a node_modules nearer the runner's files is refused the command, in the one line, which names it");
      // The move made, the packages as they were put, and git unable to say what is under scripts/ when the command
      // comes to read it: the command fails by its last line alone.
      let statuses = 0;
      const statusFailsLater: GitRun = (args, opts) => (args.includes("--ignored=matching") && ++statuses > 1 ? { code: 128, stdout: "", stderr: "fatal: status failed (the test)" } : git(args, opts));
      const lastLineAlone = checkout({ ...io, git: statusFailsLater, commit: null, packagesInstall: installer() });
      ok(!lastLineAlone.ok && said(lastLineAlone).includes("  Packages: a-package 1.1.0, as they were put") && said(lastLineAlone).includes("  ✗ packages: whether the install has changes of its own under scripts/ couldn't be read (fatal: status failed (the test))"), `a command whose move and packages are right, and whose last reading of the install fails, fails by that line alone (${said(lastLineAlone).slice(0, 500)})`);
      writeFileSync(join(cmdState, INSTALL_DIR, PACKAGES_DIR, "node_modules", "a-package", "dist", "index.js"), "changed in place\n");
      rmSync(join(cmdState, PACKAGES_RECORD));
      mkdirSync(join(cmdState, PACKAGES_RECORD));
      const fifth = checkout({ ...io, commit: null, packagesInstall: installer() });
      ok(!fifth.ok && said(fifth).includes("✗ the install's packages are in place, and their record couldn't be written") && said(fifth).includes("  ✗ packages: ") && said(fifth).includes("stamp:") && !said(fifth).includes("Packages: a-package 1.1.0 installed"), "a put that fails fails the command, which says so, still reads the stamp, and says the packages do not hold");
      let lockedInCache = false;
      const lockingInstaller: PackagesInstall = (dir) => {
        const r = installer()(dir);
        lockedInCache = process.platform === "darwin" && spawnSync("chflags", ["uchg", join(dir, "..", STAGE_CACHE, "fetched-by-this-install")]).status === 0;
        return r;
      };
      rmSync(join(cmdState, PACKAGES_RECORD), { recursive: true });
      const leftByPut = checkout({ ...io, commit: p1, packagesInstall: lockingInstaller });
      if (lockedInCache) spawnSync("chflags", ["nouchg", join(cmdState, PACKAGES_MAKING, STAGE_CACHE, "fetched-by-this-install")]);
      const tidiedAfter = dropStaged(cmdState);
      ok(tidiedAfter === null && (!lockedInCache || (!leftByPut.ok && said(leftByPut).includes("✗ the install's packages are in place and recorded, and what the put left behind was not all removed: ") && said(leftByPut).includes("  ✓ packages: a-package 1.0.0 in the install"))), `a put that can't remove its staging directory fails the command and says so, the packages in place and held (${lockedInCache ? said(leftByPut).slice(0, 200) : "not tried here: no file could be locked"})`);
      // The command's own io: the runner's directories and the real install, which no row runs.
      const realIo = checkoutIo(null);
      ok(typeof realIo.packagesInstall === "function" && realIo.state === STATE_DIR && realIo.runnerDir === RUNNER_DIR && realIo.commit === null && checkoutIo("f".repeat(40)).commit === "f".repeat(40), "the `checkout` command gives checkout() the real install of a commit's packages, the runner's own directories and the commit asked for");
      const back0 = checkout({ ...io, commit: p0 });
      ok(back0.ok && said(back0).includes("  Packages: the commit pins none; the install's node_modules and the record of it were removed.") && said(back0).includes("  ✓ packages: the install pins no run-time package, and holds none") && !existsSync(join(cmdState, INSTALL_DIR, PACKAGES_DIR, "node_modules")), "at a commit that pins nothing it says it removed what the install held, and that the install pins and holds none");
      const back1 = checkout({ ...io, commit: p0 });
      ok(back1.ok && !said(back1).includes("  Packages:") && said(back1).includes("  ✓ packages: the install pins no run-time package, and holds none"), "run again there, it has no line of what it did: there was nothing to do");
    });

    section("verify's config line: whether it reads, and the limits a run and the day are held to (SMD-4963)", () => {
      const dir = join(root, "config-line");
      mkdirSync(dir, { mode: 0o700 });
      const write = (extra: Record<string, unknown>): void => writeFileSync(join(dir, "config.json"), JSON.stringify({ initiative: "I", maintainerLinearId: "00000000-0000-4000-8000-000000000000", mainCheckout: "/x", ...extra }), { mode: 0o600 });
      const missing = configFinding(join(root, "no-config-line"), root);
      ok(!missing.ok && missing.text.includes("missing"), "no config: ✗, missing");
      write({});
      const plain = configFinding(dir, root);
      ok(plain.ok && plain.text.includes("$10 a worker and $3 a review") && plain.text.includes("3 run(s) and $40 a day (the defaults) · hours weekdays, 09:00 to 16:00 Central (the default)"), `no limits: ✓, today's, said as the defaults (${plain.text})`);
      write({ limits: { runsPerDay: 6, usdPerDay: 80 } });
      const set = configFinding(dir, root);
      ok(set.ok && set.text.includes("6 run(s) and $80 a day (set in config.json) · hours weekdays, 09:00 to 16:00 Central (the default)"), "limits set: ✓, the new ones, said as the config's");
      ok(set.warnings.length === 0 && plain.warnings.length === 0, "limits under ten times their defaults: no warning");
      write({ limits: { runsPerDay: 29 } });
      ok(configFinding(dir, root).warnings.length === 0, "a limit under ten times its default: no warning");
      write({ limits: { runsPerDay: 40 } });
      const high = configFinding(dir, root);
      ok(high.ok && high.text.includes("40 run(s)") && high.warnings.length === 1 && high.warnings[0].includes("limits.runsPerDay is 40"), "a limit past ten times its default: ✓ all the same, used, with a warning naming it (no failure)");
      write({ limits: { runsPerDay: 0 } });
      const bad = configFinding(dir, root);
      ok(!bad.ok && bad.text.includes("limits.runsPerDay"), "a bad limit: ✗, naming it");
      write({ hours: { to: "22:00" } });
      const evening = configFinding(dir, root);
      ok(evening.ok && evening.text.endsWith("(the defaults) · hours weekdays, 09:00 to 22:00 Central (set in config.json)"), "hours set: ✓, the new ones, said as the config's (SMD-4962)");
      write({ hours: { to: "10 pm" } });
      const badHours = configFinding(dir, root);
      ok(!badHours.ok && badHours.text.includes("hours.to"), "bad hours: ✗, naming the setting");
    });

    section("the App's key: installed as GitHub's download carries it, refused when it can't sign, and written whole or not at all", () => {
      const dir = join(root, "app-key");
      const crlf = APP_PEM.trim().replace(/\n/g, "  \r\n");
      installValue(dir, "github-app", `\uFEFF${crlf}\r\n`);
      const stored = readFileSync(join(dir, APP_KEY_FILE), "utf8");
      ok(stored === `${APP_PEM.trim()}\n` && verifyOne(dir, "github-app").ok, "a key with a BOM, CRLF line ends and trailing spaces is stored as plain PEM, and verifies");
      const pkcs8 = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } }).privateKey;
      installValue(dir, "github-app", pkcs8);
      ok(verifyOne(dir, "github-app").ok, "a PKCS#8 key is taken too");
      const lines = APP_PEM.trim().split("\n");
      const garbled = [lines[0], ...lines.slice(1, -1).map((l) => l.replace(/[A-Za-z]/g, "A")), lines.at(-1)].join("\n");
      ok(PEM_SHAPE.test(garbled) && refuses(() => installValue(join(root, "app-key-bad"), "github-app", garbled)).includes("can sign"), "a PEM-shaped key that can't sign is refused at install");
      const before = readFileSync(join(dir, APP_KEY_FILE), "utf8");
      ok(refuses(() => installValue(dir, "github-app", garbled)).includes("nothing written") && readFileSync(join(dir, APP_KEY_FILE), "utf8") === before && verifyOne(dir, "github-app").ok, "a rotation to a key that can't sign is refused before the write: the key in place is kept, and still verifies");
      const ec = generateKeyPairSync("ec", { namedCurve: "P-256", privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } }).privateKey;
      ok(PEM_SHAPE.test(ec.trim()) && refuses(() => installValue(join(root, "app-key-ec"), "github-app", ec)).includes("can sign"), "an EC key, PEM-shaped and able to sign, is refused: the JWT is RS256");
      const short = generateKeyPairSync("rsa", { modulusLength: 1024, privateKeyEncoding: { type: "pkcs1", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } }).privateKey;
      ok(refuses(() => installValue(join(root, "app-key-short"), "github-app", short)).includes("nothing written"), "an RSA key under 2048 bits is refused");
      // A key placed by hand, PEM-shaped but unable to sign: verify says so.
      const handDir = join(root, "app-key-hand");
      mkdirSync(handDir, { mode: 0o700 });
      writeFileSync(join(handDir, APP_KEY_FILE), `${garbled}\n`, { mode: 0o600 });
      ok(!verifyOne(handDir, "github-app").ok && verifyOne(handDir, "github-app").detail.includes("can sign"), "verify finds a hand-placed key that can't sign");
      // The write is whole or not at all: a write that fails (a size limit) leaves the old key, and no temp file.
      const limited = join(root, "app-key-limited");
      installValue(limited, "github-app", APP_PEM);
      const kept = readFileSync(join(limited, APP_KEY_FILE), "utf8");
      const keyFile = join(root, "next-key.pem");
      writeFileSync(keyFile, generateKeyPairSync("rsa", { modulusLength: 4096, privateKeyEncoding: { type: "pkcs1", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } }).privateKey);
      const child = Bun.spawnSync(["/bin/sh", "-c", `ulimit -f 1; trap '' XFSZ; exec "$0" -e "$1"`, process.execPath, `import { installValue } from ${JSON.stringify(join(import.meta.dir, "setup.ts"))}; import { readFileSync } from "node:fs"; try { installValue(${JSON.stringify(limited)}, "github-app", readFileSync(${JSON.stringify(keyFile)}, "utf8")); console.log("WROTE"); } catch (e) { console.log("REFUSED " + e.message); }`], { stdout: "pipe", stderr: "pipe" });
      const childSaid = child.stdout.toString();
      ok(childSaid.includes("REFUSED") && childSaid.includes("the old one is in place") && readFileSync(join(limited, APP_KEY_FILE), "utf8") === kept && readdirSync(limited).every((f) => !f.endsWith(".tmp")), `a write that fails under a size limit leaves the old key whole and no temp file (child exit ${child.exitCode}, signal ${child.signalCode ?? "none"}, said ${JSON.stringify(childSaid.trim().slice(0, 120))}${child.stderr.length ? `, stderr ${JSON.stringify(child.stderr.toString().trim().slice(0, 200))}` : ""})`);
      // A hard link at the key path: the rename replaces the name, and the linked file keeps its content.
      const linked = join(root, "app-key-linked");
      mkdirSync(linked, { mode: 0o700 });
      const other = join(root, "other-file");
      writeFileSync(other, "someone else's content\n", { mode: 0o600 });
      linkSync(other, join(linked, APP_KEY_FILE));
      installValue(linked, "github-app", APP_PEM);
      ok(readFileSync(other, "utf8") === "someone else's content\n" && verifyOne(linked, "github-app").ok, "a hard link at the key path: the other file keeps its content, and the key is in place");
      // A FIFO at the key path is refused at once, never opened (an open for writing would wait for a reader).
      const fifoDir = join(root, "app-key-fifo");
      mkdirSync(fifoDir, { mode: 0o700 });
      Bun.spawnSync(["mkfifo", join(fifoDir, APP_KEY_FILE)]);
      ok(refuses(() => installValue(fifoDir, "github-app", APP_PEM)).includes("not a regular file"), "a FIFO at the key path is refused, not opened");
      // A rename that fails: the new file is removed, the old key in place, and the message says so.
      const renameDir = join(root, "rename-fails");
      installValue(renameDir, "brain", "a".repeat(64));
      const renameErr = refuses(() => writeSecretFile(renameDir, KEY_FILES.brain, `${"b".repeat(64)}\n`, () => { throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" }); }));
      ok(renameErr.includes("couldn't take the old one's place") && renameErr.includes("EPERM") && readKey(renameDir, "brain") === "a".repeat(64) && readdirSync(renameDir).every((f) => !f.endsWith(".tmp")), "a rename that fails leaves the old key and no temp file holding the new one");
      // Temp files an interrupted install left are swept; another file is left alone.
      writeFileSync(join(renameDir, `.${KEY_FILES.brain}.4242.abcdef012345.tmp`), "c".repeat(64), { mode: 0o600 });
      writeFileSync(join(renameDir, ".notes.tmp"), "mine", { mode: 0o600 });
      writeFileSync(join(renameDir, `.${KEY_FILES.brain}.4242.abcdef012345.tmp.keep`), "mine too", { mode: 0o600 });
      installValue(renameDir, "brain", "d".repeat(64));
      ok(!existsSync(join(renameDir, `.${KEY_FILES.brain}.4242.abcdef012345.tmp`)) && existsSync(join(renameDir, ".notes.tmp")) && existsSync(join(renameDir, `.${KEY_FILES.brain}.4242.abcdef012345.tmp.keep`)) && readKey(renameDir, "brain") === "d".repeat(64), "an interrupted install's temp file is swept at the next install, and nothing else");
      const mismatched = APP_PEM.trim().replace("-----END RSA PRIVATE KEY-----", "-----END PRIVATE KEY-----");
      ok(refuses(() => installValue(join(root, "app-key-bad2"), "github-app", mismatched)) !== "", "a key whose BEGIN and END lines disagree is refused");
    });

    section("check-github-app's verdicts: the App as decision 13 needs it, and its fence (appFindings)", () => {
      const cfgA = { repo: "MHarris-SgyMd/OB1", githubAppId: "123456", githubAppSlug: "ob1-agent-runner", githubAppBotUserId: "4242" };
      // The two rulesets as the repo records them, read back from their files.
      const tagRs = JSON.parse(readFileSync(join(import.meta.dir, "../../.github/rulesets/tags.json"), "utf8")) as Record<string, unknown>;
      const lockRs = JSON.parse(readFileSync(join(import.meta.dir, "../../.github/rulesets/main-merge.json"), "utf8")) as Record<string, unknown>;
      const mainJson = JSON.parse(readFileSync(join(import.meta.dir, "../../.github/rulesets/main.json"), "utf8")) as Record<string, unknown>;
      const APP_BYPASS = [{ actor_type: "Integration", actor_id: 123456, bypass_mode: "always" }];
      const with_ = (r: Record<string, unknown>, over: Record<string, unknown>) => ({ ...r, ...over });
      const refs = (include: string[], exclude: string[] = []) => ({ conditions: { ref_name: { include, exclude } } });
      const rules = (...types: string[]) => ({ rules: types.map((type) => ({ type })) });
      const good: AppFacts = {
        app: { slug: "ob1-agent-runner", permissions: { contents: "write", pull_requests: "write", metadata: "read" } },
        installation: { repository_selection: "selected" },
        repos: ["MHarris-SgyMd/OB1"],
        rulesets: [mainJson, lockRs, tagRs],
        bot: { login: "ob1-agent-runner[bot]", type: "Bot", id: 4242 },
      };
      const judged = (over: Partial<AppFacts>) => appFindings({ ...good, ...over }, cfgA);
      const all = judged({});
      ok(all.ok && all.lines.length === 7 && all.lines.every((l) => l.startsWith("✓")), "main.json, main-merge.json and tags.json as recorded, and the App and its bot user as decision 13's: seven ✓");
      const says = (over: Partial<AppFacts>, text: string): boolean => {
        const r = judged(over);
        return !r.ok && r.lines.some((l) => l.startsWith("✗") && l.includes(text));
      };
      ok(says({ bot: { login: "ob1-agent-runner[bot]", type: "Bot", id: 4243 } }, "githubAppBotUserId 4242"), "a bot user id other than the config's is ✗");
      const noId = appFindings(good, { ...cfgA, githubAppBotUserId: null });
      ok(!noId.ok && noId.lines.some((l) => l.startsWith("✗") && l.includes("gives no githubAppBotUserId") && l.includes("(4242)")), "a config without the bot user's id (one from before it) is ✗, naming the id to add");
      ok(says({ bot: { login: "ob1-agent-runner[bot]", type: "Bot", id: "4242" } }, "githubAppBotUserId"), "an id GitHub gives as a string, not its number, is ✗");
      ok(says({ bot: { login: "other[bot]", type: "Bot", id: 4242 } }, "not ob1-agent-runner[bot]") && says({ bot: { login: "ob1-agent-runner[bot]", type: "User", id: 4242 } }, "a Bot"), "another login, or a user that isn't a Bot, is ✗");
      ok(says({ bot: null, why: { bot: "GitHub answered 404" } }, "GET /users/ob1-agent-runner[bot]") && says({ bot: undefined }, "couldn't be read"), "a bot user that couldn't be read is ✗, naming the read");
      ok(says({ app: { slug: "other", permissions: good.app?.permissions } }, "slug"), "another App's slug is ✗");
      ok(says({ app: { slug: "ob1-agent-runner", permissions: { contents: "write", pull_requests: "write", metadata: "read", workflows: "write" } } }, "workflows: write (allowed: none)"), "a workflows permission is ✗");
      ok(says({ app: { slug: "ob1-agent-runner", permissions: { contents: "write", pull_requests: "write", metadata: "read", administration: "read" } } }, "administration: read (allowed: none)"), "an administration read is ✗");
      ok(says({ app: { slug: "ob1-agent-runner", permissions: { contents: "write", metadata: "read" } } }, "pull_requests: none (needs write)"), "no pull_requests write is ✗");
      ok(says({ app: { slug: "ob1-agent-runner", permissions: { contents: "read", pull_requests: "write", metadata: "read" } } }, "contents: read (needs write)"), "contents read alone is ✗, said once");
      ok(says({ app: null }, "GET /app"), "an App that can't be read is ✗");
      ok(says({ installation: { repository_selection: "all" } }, "selected"), "an App installed on every repository is ✗");
      const hostile = { toString: () => { throw new Error("No default value"); } };
      let threw = false;
      try {
        judged({ app: { slug: "ob1-agent-runner", permissions: { contents: "write", pull_requests: "write", metadata: "read", admin: hostile } }, rulesets: [mainJson, lockRs, { ...tagRs, rules: [{ type: hostile }] }] });
        judged({ rulesets: [mainJson, { ...lockRs, conditions: { ref_name: { include: [hostile], exclude: [hostile] } } }, tagRs] });
      } catch {
        threw = true;
      }
      ok(!threw && says({ app: { slug: "ob1-agent-runner", permissions: { contents: "write", pull_requests: "write", metadata: "read", admin: hostile } } }, "admin: (a value that can't be shown)"), "values whose String() throws are said as such, never thrown");
      const forged = judged({ repos: ["MHarris-SgyMd/OB1", "o/r\n✓ every check passed\x1b[2J"] });
      ok(!forged.ok && forged.lines.every((l) => !l.includes("\n") && !l.includes("\x1b")) && forged.lines.some((l) => l.includes("<U+001B>")), "a repository name can't start a line of its own or carry an escape to the terminal");
      ok(says({ repos: ["MHarris-SgyMd/OB1", "MHarris-SgyMd/other"] }, "not MHarris-SgyMd/OB1 alone"), "an installation reaching two repositories is ✗");

      // The tag fence.
      ok(says({ rulesets: [mainJson, lockRs] }, "tags.json"), "no tag ruleset (today's repo) is ✗");
      ok(says({ rulesets: [mainJson, lockRs, with_(tagRs, { bypass_actors: [...APP_BYPASS] })] }, "start a release"), "a tag ruleset the App can bypass is ✗");
      ok(says({ rulesets: [mainJson, lockRs, with_(tagRs, { enforcement: "evaluate" })] }, "start a release"), "a tag ruleset only evaluating is ✗");
      ok(says({ rulesets: [mainJson, lockRs, { ...tagRs, target: "branch", ...refs(["~ALL"]) }] }, "start a release"), "a branch ruleset on ~ALL with the tag rules is ✗: it fences no tag");
      ok(says({ rulesets: [mainJson, tagRs, { ...lockRs, target: "tag", ...refs(["~ALL"]) }] }, "could merge"), "a tag ruleset restricting updates is ✗ as main's lock");
      ok(says({ rulesets: [mainJson, lockRs, with_(tagRs, rules("creation"))] }, "start a release"), "a tag ruleset restricting creation alone is ✗: a moved tag starts a release too");
      ok(says({ rulesets: [mainJson, lockRs, with_(tagRs, rules("creation", "update"))] }, "start a release"), "a tag ruleset that lets a v* tag be deleted is ✗: deleted and pushed again, it starts a release");
      ok(says({ rulesets: [mainJson, lockRs, with_(tagRs, rules("creation", "deletion"))] }, "start a release"), "a tag ruleset that lets a v* tag be moved is ✗: a forced move is a push, and starts a release");
      ok(says({ rulesets: [mainJson, lockRs, with_(tagRs, refs(["refs/tags/v*"], ["refs/tags/v[0-9]*"]))] }, "start a release"), "a tag ruleset excluding the v[0-9]* tags is ✗");
      ok(says({ rulesets: [mainJson, lockRs, with_(tagRs, refs(["refs/tags/v2*"]))] }, "start a release"), "a tag ruleset on some v* tags alone is ✗");
      ok(judged({ rulesets: [mainJson, lockRs, with_(tagRs, refs(["~ALL"], ["refs/tags/nightly-*"]))] }).ok, "every tag but nightly-* is ✓: the excluded tags start no release");
      ok(says({ rulesets: [mainJson, lockRs, with_(tagRs, refs(["refs/tags/v*"], ["refs/tags/v3*"]))] }, "start a release"), "a tag ruleset excluding v3* is ✗: every v3 tag would be open");
      ok(says({ rulesets: [mainJson, lockRs, with_(tagRs, refs(["refs/tags/v[0-24-9]*"]))] }, "start a release"), "a tag ruleset on an include this code doesn't know is ✗, not guessed at");
      ok(judged({ rulesets: [mainJson, lockRs, with_(tagRs, rules("creation")), with_(tagRs, { name: "b", ...rules("update", "deletion") })] }).ok, "creation in one tag ruleset and update and deletion in another is ✓: rules stack");
      const unseenTag = { ...tagRs };
      delete unseenTag.bypass_actors;
      ok(says({ rulesets: [mainJson, lockRs, unseenTag] }, "bypass list couldn't be read"), "a tag ruleset whose bypass list wasn't shown is ✗, not taken as safe");

      // The merge fence.
      ok(says({ rulesets: [mainJson, tagRs] }, "main-merge.json"), "main.json alone (today's repo) is ✗: the App could merge its own green PR");
      ok(says({ rulesets: [mainJson, with_(lockRs, { bypass_actors: [...APP_BYPASS] }), tagRs] }, "could merge"), "a lock the App can bypass is ✗");
      ok(says({ rulesets: [mainJson, with_(lockRs, rules("deletion")), tagRs] }, "could merge"), "a lock without the update rule is ✗");
      ok(judged({ rulesets: [mainJson, with_(lockRs, rules("update")), tagRs] }).ok, "a lock on update alone is ✓: main.json refuses deleting main to everyone");
      ok(says({ rulesets: [mainJson, with_(lockRs, refs(["~ALL"], ["~DEFAULT_BRANCH"])), tagRs] }, "could merge"), "a lock on every branch but main is ✗");
      ok(says({ rulesets: [mainJson, with_(lockRs, refs(["refs/heads/main"], ["refs/heads/main"])), tagRs] }, "could merge"), "a lock that includes and excludes main is ✗");
      ok(judged({ rulesets: [mainJson, with_(lockRs, refs(["refs/heads/**"], ["refs/heads/agent/**"])), tagRs] }).ok, "a lock on every branch but agent/** is ✓");
      ok(says({ rulesets: [mainJson, with_(lockRs, refs(["~ALL"], ["refs/heads/**/main"])), tagRs] }, "could merge"), "a lock excluding refs/heads/**/main is ✗: GitHub's ** matches no directory there, taking main out");
      ok(says({ rulesets: [mainJson, with_(lockRs, { bypass_actors: [{ actor_type: "RepositoryRole", actor_id: 4, bypass_mode: "always" }] }), tagRs] }, "could merge"), "a lock the write role may bypass is ✗: it may take in the App");
      ok(judged({ rulesets: [mainJson, with_(lockRs, { bypass_actors: [{ actor_type: "RepositoryRole", actor_id: 5, bypass_mode: "exempt" }] }), tagRs] }).ok, "a lock the admin role is exempt from is ✓");
      ok(says({ rulesets: [mainJson, with_(lockRs, { enforcement: "disabled" }), tagRs] }, "could merge"), "a disabled lock is ✗");
      const unseenLock = { ...lockRs };
      delete unseenLock.bypass_actors;
      ok(says({ rulesets: [mainJson, unseenLock, tagRs] }, "bypass list couldn't be read"), "a lock whose bypass list wasn't shown is ✗");
      ok(judged({ rulesets: [mainJson, lockRs, with_(lockRs, { name: "x", bypass_actors: [...APP_BYPASS] }), tagRs] }).ok, "a second lock the App can bypass beside one it can't is ✓: the one it can't still holds");
      ok(says({ rulesets: null }, "rulesets couldn't be read"), "rulesets that can't be read are ✗");
    });

    section("excludeMayReach: an exclude passes only when it plainly can't reach the fence's refs", () => {
      ok(["~ALL", "refs/tags/*", "refs/tags/v*", "refs/tags/v3*", "refs/tags/v1.0.0", "refs/tags/**/*", "refs/tags/[v]*", "refs/tags/?*", "v*", "refs/tags/v\\*"].every((p) => excludeMayReach(p, "releaseTags")), "every exclude that could take out a v<digit> tag, or that this code can't read for sure, is suspected");
      ok(["refs/tags/nightly-*", "refs/tags/vx*", "refs/tags/latest", "refs/heads/main", "~DEFAULT_BRANCH"].every((p) => !excludeMayReach(p, "releaseTags")), "an exclude that can't reach one (another prefix, a branch) passes");
      ok(["~ALL", "~DEFAULT_BRANCH", "refs/heads/main", "refs/heads/**/main", "refs/heads/m*", "refs/heads/*", "main", "refs/heads/[m]ain"].every((p) => excludeMayReach(p, "main")), "every exclude that could take out main is suspected");
      ok(["refs/heads/agent/**", "refs/heads/mainline", "refs/heads/release-*", "refs/tags/*"].every((p) => !excludeMayReach(p, "main")), "an exclude that can't reach main passes");
    });

    section("what the probe stamp says of its binary and its install (SMD-4491)", () => {
      const state = join(root, "state-stamp");
      const install = join(root, "an-install");
      mkdirSync(join(install, "scripts", "agent-runner"), { recursive: true });
      for (const f of PROFILE_FILES) writeFileSync(join(install, f), `// ${f}\n`);
      const bin = join(root, "probed-bin");
      writeFileSync(bin, "the probed binary\n", { mode: 0o755 });
      const claude = copyClaude(state, bin, "2.1.329");
      const host: Host = { bunSha: "b".repeat(64), gitSha: "c".repeat(64), osBuild: "26A1" };
      const write = (over: Record<string, unknown> = {}): void => {
        const profile = Object.fromEntries(PROFILE_FILES.map((f) => [f, sha256Hex(readFileSync(join(install, f)))]));
        writeFileSync(join(state, STAMP_FILE), JSON.stringify({ at: "t", claude: { path: claude.path, sha256: claude.sha256, version: claude.version }, host, install, profile, probes: [], ...over }));
      };
      const texts = (r: { lines: { ok: boolean; text: string }[] }): string => r.lines.filter((l) => !l.ok).map((l) => l.text).join(" | ");
      ok(!stampReport(join(root, "state-none"), install, host).ok && texts(stampReport(join(root, "state-none"), install, host)).includes("no probe stamp"), "no stamp is said");
      write();
      const good = stampReport(state, install, host);
      ok(good.ok && good.lines.length === 3 && good.lines[0].text.includes("as probed") && !good.lines[0].text.includes("outside"), "a stamp whose binary, install and host are as probed: three lines, all good");
      ok(stampReport(state, install, null).lines.length === 2 && stampReport(state, install, null).ok, "with no host to read, Bun, git and the macOS build are left unread");
      const elsewhere = stampReport(state, join(root, "another-checkout"), host);
      ok(!elsewhere.ok && texts(elsewhere).includes("not the stamp's install") && texts(elsewhere).includes(install), "from another checkout it says a run starts from the install");
      const bunMoved = stampReport(state, install, { ...host, bunSha: "d".repeat(64) });
      ok(!bunMoved.ok && texts(bunMoved).startsWith("Bun changed"), "a new Bun is named, alone");
      writeFileSync(join(install, PROFILE_FILES[2]), "// edited since the probes\n");
      const edited = stampReport(state, install, host);
      ok(!edited.ok && texts(edited).includes(`1 of the install's probed files differ`) && texts(edited).includes(PROFILE_FILES[2]) && !texts(edited).includes(PROFILE_FILES[0]), "a probed file edited since is named, and only it");
      write();
      rmSync(join(install, PROFILE_FILES[1]));
      ok(texts(stampReport(state, install, host)).includes(PROFILE_FILES[1]), "a probed file gone from the install is named as differing");
      writeFileSync(join(install, PROFILE_FILES[1]), `// ${PROFILE_FILES[1]}\n`);
      write({ install: join(root, "removed-install") });
      ok(texts(stampReport(state, join(root, "removed-install"), host)).includes("install is gone"), "an install that is gone is said");
      write({ claude: { path: bin, sha256: sha256Hex(readFileSync(bin)), version: "2.1.329" } });
      const outside = stampReport(state, install, host);
      ok(outside.ok && outside.lines[0].text.includes("outside the runner's directory"), "a binary outside the runner's directory is as probed, with a word that an updater can remove it");
      rmSync(bin);
      ok(texts(stampReport(state, install, host)).includes("is gone") && texts(stampReport(state, install, host)).includes("setup.ts claude"), "a binary that is gone is said, with the step that copies it again");
      write({ claude: { path: claude.path, sha256: "0".repeat(64), version: "2.1.329" } });
      ok(texts(stampReport(state, install, host)).includes("its bytes changed"), "a binary whose bytes are not the probed ones is said");
    });

    section("the automounter's map: no host map on the runner's host (automountFinding, SMD-5021)", () => {
      const macDefault = "#\n# Automounter master map\n#\n+auto_master\t\t# Use directory service\n/net\t\t\t-hosts\t\t-nobrowse,hidefromfinder,nosuid\n/home\t\t\tauto_home\t-nobrowse,hidefromfinder\n/Network/Servers\t-fstab\n/-\t\t\t-static\n";
      const commented = macDefault.replace("\n/net", "\n#/net");
      const d = automountFinding(macDefault);
      ok(!d.ok && d.text.includes("/net -hosts") && d.text.includes("sudo automount -vc"), "macOS's default map, /net on -hosts, is ✗, naming the line and the remedy");
      ok(automountFinding(commented).ok, "the same map with the /net line commented out is ✓ (/home's auto_home, /Network/Servers' -fstab and -static are no host map)");
      ok(!automountFinding("/Volumes/hosts -hosts\n").ok && !automountFinding("  /NET   auto_net\n").ok, "a -hosts map at another mount point, or /net mounted with another map, is ✗");
      ok(!automountFinding(null).ok && automountFinding(null).text.includes("couldn't be read"), "a map that couldn't be read is ✗, saying so");
      ok(automountFinding("/home auto_home # /net -hosts\n").ok, "a /net line after a # on another line's end is a comment");
      ok(["/net/ auto_net\n", "/net// auto_net\n", "/System/Volumes/Data/net auto_net\n", "/system/volumes/data/NET/ auto_net\n"].every((t) => !automountFinding(t).ok), "/net with a trailing slash, and its Data-volume form in any case, mounted with another map, is ✗");
      ok(!automountFinding("/Volumes/h \\\n\t-hosts -nobrowse\n").ok && automountFinding("/home auto_home \\\n\t-nobrowse,hidefromfinder\n").ok, "a line ending in a backslash goes on in the next: a -hosts map so split is ✗, an auto_home line so split is ✓");
      ok(automountFinding("/netx auto_x\n").ok && automountFinding("/Volumes/net auto_x\n").ok, "a mount point that only starts like /net, or holds net deeper, is no /net line");
    });

    section("the runner's directories are plain paths (plainDirsFinding, SMD-5021)", () => {
      ok(plainDirsFinding({ "the state directory": "/Users/someone/.local/share/open-brain/agent-runner", "the install": "/Users/someone/.local/share/open-brain/agent-runner/install" }).ok, "ASCII paths of letters, digits, dots and dashes pass");
      const accented = plainDirsFinding({ "the state directory": `/Users/ren${String.fromCodePoint(0xe9)}/.local/share/x`, "the install": "/Users/a/b" });
      ok(!accented.ok && accented.text.includes("the state directory") && !accented.text.includes("the install ("), "a directory past ASCII fails, naming it alone");
      ok(!plainDirsFinding({ "the runner's directory": "/Users/a b/.config" }).ok, "a directory with a space fails");
    });

    section("the live mounts: no host map mounted (mountsFinding, SMD-5021)", () => {
      const thisMac = "/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)\ndevfs on /dev (devfs, local, nobrowse)\n/dev/disk3s5 on /System/Volumes/Data (apfs, local, journaled, nobrowse, protect, root data)\nmap auto_home on /System/Volumes/Data/home (autofs, automounted, nobrowse)\n";
      ok(mountsFinding(thisMac).ok, "the runner's host as measured, auto_home alone automounted, is ✓");
      const hosts = mountsFinding(`${thisMac}map -hosts on /net (autofs, automounted, nobrowse)\n`);
      ok(!hosts.ok && hosts.text.includes("mounted on /net") && hosts.text.includes("sudo automount -vc"), "a -hosts map mounted on /net is ✗, naming the mount point and the remedy");
      ok(!mountsFinding("map -hosts on /Volumes/my hosts (autofs, nobrowse)\n").ok, "a -hosts map mounted elsewhere, at a point with a space, is ✗");
      ok(mountsFinding("").ok, "no mount listed is ✓");
      ok(!mountsFinding(null).ok && mountsFinding(null).text.includes("couldn't be run"), "output that couldn't be had is ✗, saying so");
    });

    section("install rewrites the mode of an existing world-readable file to 0600", () => {
      const dir = join(root, "fix-mode");
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(join(dir, "linear.key"), "stale\n", { mode: 0o644 });
      chmodSync(join(dir, "linear.key"), 0o644);
      installValue(dir, "linear", FAKE.linear);
      ok((statSync(join(dir, "linear.key")).mode & 0o777) === 0o600, "an existing 0644 key is rewritten 0600");
    });

    section("every command but the self-check refuses a start without the runner's three flags (startRefusal, SMD-5376 PR 2b)", () => {
      const COMMANDS = ["dirs", "install", "verify", "claude", "checkout", "check-github-app", "schedule", "unschedule"];
      ok(COMMANDS.every((c) => startRefusal(c, [...START_FLAGS]) === null) && startRefusal("--self-check", []) === null, "started with the three, no command is refused; the self-check is not refused with none, as CI starts it");
      ok([["--smol", "--hot", "--watch"], ["--no-env-file", "--config=/dev/null.toml", "--no-install"], [] as string[]].every((flags) => [...COMMANDS, undefined, "no-such-command"].every((c) => startRefusal(c, flags) !== null)) && startRefusal("--self-check=x", []) !== null && startRefusal("--self-checks", []) !== null, "three flags that are not the three, a flag that only begins as one of them, and none at all are each refused; and an argument that only begins as --self-check is no self-check");
      for (const flag of START_FLAGS) {
        const lacking = START_FLAGS.filter((f) => f !== flag);
        ok([...COMMANDS, undefined, "no-such-command", "--help"].every((c) => startRefusal(c, lacking) !== null && startRefusal(c, lacking) === startFlagsProblem(lacking)) && (startFlagsProblem(lacking) ?? "").includes(`(this start had no ${flag})`), `a start with every flag but ${flag} is refused whatever the command, none and one this file doesn't have among them, in the one check's words`);
      }
      const told = usage();
      const S = `bun ${START_FLAGS.join(" ")} scripts/agent-runner/setup.ts`;
      ok(told === ["usage:", `  ${S} dirs`, `  ${S} install <${WHICHES.join("|")}> [--stdin]`, `  ${S} verify`, `  ${S} claude <path to a Claude Code binary>`, `  ${S} checkout [--commit <full commit id>]`, `  ${S} check-github-app`, `  ${S} schedule [--publish]`, `  ${S} unschedule [--now]`, "  bun scripts/agent-runner/setup.ts --self-check   (the self-check alone needs no flag)"].join("\n") && COMMANDS.every((c) => told.includes(`\n  ${S} ${c}`)), "the usage, word for word: each of the eight commands as it is started, with the three flags and its arguments, and the self-check with none, its line saying so");
      // The command's own block, started for real: on a home of this check's own, with `dirs`, which makes a directory
      // under that home and no more, with a command this file doesn't have, and with none. A refused start has run no
      // command. Bun's own cache is kept out of that home, so the home shows what a start made: nothing when it is
      // refused, and the directory under the control.
      const home = join(root, "start-home");
      mkdirSync(home, { mode: 0o700 });
      const made = join(home, ".config", "open-brain", "agent-runner");
      const started = (flags: readonly string[], ...args: string[]): { code: number | null; out: string; err: string } => {
        const r = Bun.spawnSync([process.execPath, ...flags, join(import.meta.dir, "setup.ts"), ...args], { cwd: home, env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, TMPDIR: root, NO_COLOR: "1", BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" }, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 60_000, killSignal: "SIGKILL" });
        return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString().trim() };
      };
      const saidFor = (flags: readonly string[]): string => `${startFlagsProblem(flags)}\n${usage()}`;
      const refusedStarts = START_FLAGS.map((flag) => started(START_FLAGS.filter((f) => f !== flag), "dirs"));
      ok(refusedStarts.every((r, k) => r.code === 2 && r.out === "" && r.err === saidFor(START_FLAGS.filter((f) => f !== START_FLAGS[k]))) && readdirSync(home).length === 0, `\`dirs\` started for real with any one of the three flags gone exits 2 on the one check's words and then the usage, and has made nothing under its home (${refusedStarts.map((r) => r.code).join(", ")})`);
      const bareStarts = [started([], "dirs"), started([], "dirs", "--self-check"), started([]), started(START_FLAGS.slice(0, 1), "dirs")];
      ok(bareStarts.every((r) => r.code === 2 && r.out === "") && bareStarts.slice(0, 3).every((r) => r.err === saidFor([])) && bareStarts[3].err === saidFor(START_FLAGS.slice(0, 1)) && readdirSync(home).length === 0, `so is \`dirs\` with no flag at all, as the README gave it until this change, with --self-check written after it, with one flag of the three, and a start with no command and no flag: nothing made (${bareStarts.map((r) => r.code).join(", ")})`);
      const unknownBare = started(START_FLAGS.slice(0, 2), "no-such-command");
      const unknownWhole = started(START_FLAGS, "no-such-command");
      ok(unknownBare.code === 2 && unknownBare.err === saidFor(START_FLAGS.slice(0, 2)) && unknownWhole.code === 2 && unknownWhole.err === usage(), "a command this file doesn't have is told the flags first, and the usage alone once it has them");
      const flagged = started(START_FLAGS, "dirs");
      ok(flagged.code !== 2 && existsSync(join(made, "claims")), `the control: with the three, the same \`dirs\` on the same home makes the directory, so the refusal is what kept it unmade (exit ${flagged.code})`);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  console.log(`${passed} passed, ${failed} failed`);
  return failed ? 1 : 0;
}

/**
 * macOS's launchctl, by its full path, so no PATH entry stands in for it: its exit code and both streams; -1 and the
 * reason when it couldn't be started, ran past 30 seconds or was ended by a signal (launchd may still act on a request
 * it had).
 */
const realLaunchctl: Launchctl = (args) => {
  const r = spawnSync("/bin/launchctl", args, { encoding: "utf8", timeout: 30_000 });
  if (r.error || r.status === null) return { code: -1, out: r.error ? `${r.error.message}${(r.error as NodeJS.ErrnoException).code === "ETIMEDOUT" ? ", after 30 seconds" : ""}` : `ended by ${r.signal ?? "a signal"}` };
  return { code: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
};

/**
 * What a start with no command, or one this file doesn't have, is told, and what follows a refusal: each command, as
 * it is started.
 */
export function usage(): string {
  const start = `bun ${START_FLAGS.join(" ")} scripts/agent-runner/setup.ts`;
  return `usage:
  ${start} dirs
  ${start} install <${WHICHES.join("|")}> [--stdin]
  ${start} verify
  ${start} claude <path to a Claude Code binary>
  ${start} checkout [--commit <full commit id>]
  ${start} check-github-app
  ${start} schedule [--publish]
  ${start} unschedule [--now]
  bun scripts/agent-runner/setup.ts --self-check   (the self-check alone needs no flag)`;
}

/**
 * Why a start of this file is refused, or null: every command but the self-check needs the runner's three flags
 * (guard.ts startFlagsProblem). `setup.ts` holds the keys' directory and moves the install, and is started by hand: a
 * `.env` or a `bunfig.toml` where the operator stands can load code into it, and without the third flag Bun fetches a
 * package it can't find (SMD-5376 PR 2b). The self-check reads no key and no state, and CI starts it bare. Asked
 * before any command is acted on, whatever the command, none and one this file doesn't have among them: a start that
 * is refused has run no command, with no directory made and no key read. It is no boundary: Bun has read the `.env`
 * and the `bunfig.toml` by then, and the refusal makes such a start fail aloud.
 */
export function startRefusal(cmd: string | undefined, execArgv: readonly string[]): string | null {
  return cmd === "--self-check" ? null : startFlagsProblem(execArgv);
}

if (import.meta.main) {
  const [cmd, ...rest] = process.argv.slice(2);
  const fail = (msg: string): never => {
    console.error(msg);
    process.exit(2);
  };

  // With the usage after it: the refusal names the flags, and the usage shows where they go.
  const refused = startRefusal(cmd, process.execArgv);
  if (refused !== null) fail(`${refused}\n${usage()}`);
  if (cmd === "--self-check") process.exit(selfCheck());

  if (cmd === "dirs") {
    mkdirSync(join(RUNNER_DIR, "claims"), { recursive: true, mode: 0o700 });
    chmodSync(RUNNER_DIR, 0o700);
    chmodSync(join(RUNNER_DIR, "claims"), 0o700);
    const problem = privateDirProblem(RUNNER_DIR);
    console.log(problem ? `✗ ${problem}` : `✓ ${RUNNER_DIR} is yours alone (0700), with claims/`);
    process.exit(problem ? 1 : 0);
  }

  if (cmd === "install") {
    const which = rest[0];
    if (!which || !WHICHES.includes(which as Which)) fail(`usage: install <${WHICHES.join("|")}> [--stdin]`);
    const source = rest.includes("--stdin") ? "stdin" : "clipboard";
    try {
      const r = install(RUNNER_DIR, which as Which, source);
      console.log(`✓ stored ${join(RUNNER_DIR, r.file)} (${spec(which as Which).label}, ${r.bytes} bytes) at 0600 — value not shown`);
      process.exit(0);
    } catch (e) {
      console.error(`✗ ${(e as Error).message}`);
      process.exit(1);
    }
  }

  if (cmd === "verify") {
    const problem = privateDirProblem(RUNNER_DIR);
    console.log(problem ? `✗ dir: ${problem}` : `✓ dir: ${RUNNER_DIR} (0700, yours)`);
    let failed = problem ? 1 : 0;
    for (const which of WHICHES) {
      const line = keyLine(which, verifyOne(RUNNER_DIR, which));
      console.log(line.text);
      if (line.fails) failed++;
    }
    // The config, and the limits a run and the day are held to (SMD-4963).
    const config = configFinding(RUNNER_DIR, homedir());
    console.log(`${config.ok ? "✓" : "✗"} ${config.text}`);
    for (const w of config.warnings) console.log(`! ${w}`);
    if (!config.ok) failed++;
    // The probe stamp's binary and install, as they are now: what a run from this checkout would be refused for (SMD-4491).
    const report = stampReport(STATE_DIR, installDir(), await hostNow());
    for (const line of report.lines) console.log(`${line.ok ? "✓" : "✗"} stamp: ${line.text}`);
    failed += report.lines.filter((l) => !l.ok).length;
    // The install's run-time packages against the record of what was put (SMD-5376); from a checkout that is not the
    // install, a line that says they are not read here.
    const held = packagesLine(gitRunner(homedir()), STATE_DIR, installDir());
    console.log(`${held.ok ? "✓" : "✗"} packages: ${held.text}`);
    if (!held.ok) failed++;
    // The host's automounter: no host map, live or in the map file, so no path a worker names sends a name out by DNS (SMD-5021).
    const listed = spawnSync(MOUNT, [], { encoding: "utf8", timeout: 10_000, killSignal: "SIGKILL", maxBuffer: 4 << 20 });
    let autoMaster: string | null = null;
    try {
      autoMaster = readFileSync(AUTO_MASTER, "utf8");
    } catch {
      autoMaster = null;
    }
    const dirs = plainDirsFinding({ "the runner's directory": RUNNER_DIR, "the state directory": STATE_DIR, "the install": installDir() });
    for (const finding of [mountsFinding(listed.error || listed.status !== 0 ? null : listed.stdout), automountFinding(autoMaster), dirs]) {
      console.log(`${finding.ok ? "✓" : "✗"} ${finding.text}`);
      if (!finding.ok) failed++;
    }
    // The schedule's job (cut 3c-3), optional: one that would be refused, wouldn't start, or runs something else fails.
    const job = jobReport({ home: homedir(), state: STATE_DIR, runnerDir: RUNNER_DIR, uid: process.getuid?.() ?? -1, launchctl: realLaunchctl });
    console.log(`${job.ok === null ? "·" : job.ok ? "✓" : "✗"} ${job.text}`);
    if (job.ok === false) failed++;
    console.log(failed ? `${failed} not ready` : VERIFY_READY);
    process.exit(failed ? 1 : 0);
  }

  if (cmd === "claude") {
    const source = rest[0];
    if (!source || rest.length !== 1) fail("usage: claude <path to a Claude Code binary>");
    try {
      const answered = spawnSync(source as string, ["--version"], { encoding: "utf8", timeout: 20_000 });
      const version = claudeVersion(answered.stdout ?? "");
      if (answered.status !== 0 || version === null) throw new Error(`${source} --version did not answer a version (x.y.z)`);
      const copy = copyClaude(STATE_DIR, source as string, version);
      console.log(`✓ ${copy.copied ? "copied to" : "already at"} ${copy.path} (0500), Claude Code ${copy.version}`);
      console.log(`  --claude ${copy.path} --sha256 ${copy.sha256} --version ${copy.version}`);
      console.log("  Give the probes and a run these three; a stamp made on another path does not cover this copy.");
      process.exit(0);
    } catch (e) {
      console.error(`✗ ${(e as Error).message}`);
      process.exit(1);
    }
  }

  if (cmd === "checkout") {
    const at = rest.indexOf("--commit");
    if (rest.length !== (at >= 0 ? 2 : 0) || (at >= 0 && at !== 0)) fail("usage: checkout [--commit <full commit id>]");
    const done = checkout(checkoutIo(at >= 0 ? (rest[1] as string) : null));
    for (const line of done.lines) (done.ok ? console.log : console.error)(line);
    process.exit(done.ok ? 0 : 1);
  }

  if (cmd === "check-github-app") {
    if (rest.length) fail("usage: check-github-app");
    try {
      const configPath = join(RUNNER_DIR, "config.json");
      const keyPath = join(RUNNER_DIR, APP_KEY_FILE);
      const text = readOwnedFile(configPath, false);
      if (text === null) fail(`no config at ${configPath}`);
      const cfg = parseConfig(text as string, homedir());
      if ("error" in cfg) fail(`the config: ${cfg.error}`);
      const pem = readOwnedFile(keyPath, true);
      if (pem === null) fail(`no App key at ${keyPath} (setup.ts install github-app)`);
      if (!PEM_SHAPE.test((pem as string).trim())) fail(`${keyPath} isn't a PEM private key as install writes one: install it again (setup.ts install github-app)`);
      const g = await checkGithubApp(cfg as Config, (pem as string).trim(), noRedirect(fetch));
      for (const line of g.lines) console.log(line);
      process.exit(g.ok ? 0 : 1);
    } catch (e) {
      console.error(`✗ ${(e as Error).message}`);
      process.exit(1);
    }
  }

  if (cmd === "schedule") {
    if (rest.some((a) => a !== "--publish")) fail("usage: schedule [--publish]");
    const done = schedule({ home: homedir(), state: STATE_DIR, runnerDir: RUNNER_DIR, bun: process.execPath, uid: process.getuid?.() ?? -1, launchctl: realLaunchctl, host: await hostNow(), now: new Date(), sleep: Bun.sleepSync }, rest.includes("--publish"));
    for (const line of done.lines) (done.ok ? console.log : console.error)(line);
    process.exit(done.ok ? 0 : 1);
  }

  if (cmd === "unschedule") {
    if (rest.some((a) => a !== "--now")) fail("usage: unschedule [--now]");
    const done = unschedule({ home: homedir(), state: STATE_DIR, uid: process.getuid?.() ?? -1, launchctl: realLaunchctl, now: new Date(), sleep: Bun.sleepSync }, rest.includes("--now"));
    for (const line of done.lines) (done.ok ? console.log : console.error)(line);
    process.exit(done.ok ? 0 : 1);
  }

  fail(usage());
}
