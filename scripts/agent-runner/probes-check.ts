/**
 * probes-check.ts — the offline self-check of the runner sessions' profile (SMD-4088): the guard's decisions, the
 * profile's settings, environment and command line, the launcher's checks (on a stand-in for Claude Code that prints a
 * scripted stream), the mock Messages API, and the probe stamp. It needs no Claude Code and no network, so CI runs it
 * (`bun scripts/agent-runner/probes.ts --self-check`); the probes themselves run on the pinned Claude Code, on macOS.
 */

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import {
  startFlagsProblem,
  GIT_LOCAL, INPUTS, REAL_FS, START_FLAGS, TOOLS, appendLog, decide, globProblem, joined, main as guardMain, parseGuardArgs, linkWalk, MAX_LINKS, pathProblem, plainPath, realOf, refusedPart, shapeVerdict, shownText, underAutomount, within, words,
  type Fs, type GuardConfig, type Role,
} from "./guard.ts";
import { callId, reply, requestText, startMock, systemText, type Mock } from "./mock-api.ts";
import {
  CREDENTIAL_VARS, GUARD_TIMEOUT_S, PROFILE_FILES, guardLog, pathsProblem, profileHashes, profileProblem, sessionArgs, sessionEnv, settingsFile, settingsFor, settingsText, sha256Hex, tmpMax,
  type SessionPaths,
} from "./profile.ts";
import { main as checksProbeMain } from "./checks-probe.ts";
import { BRIEF_PROBE, BRIEF_TICKET, DEFERRED, GUARD_WORDS, MENTION_FORMS_WORDS, HOOK_EVENTS, OUTSIDE_LAST, PIXEL_PNG, PROBES, PROBE_KEY, TRAFFIC_SWITCHES, outsideProblem, probeDeps, type OutsideControl, type OutsideFacts, type ProbeCtx, briefVerdict, firstSessionId, firstSessionPrompt, mentionForms, resumedScriptProblem, type MentionForm, canaryHex, treeHolds, hostStamp, main as probesMain, parseArgs, stampProblem, writeStamp, type Stamp } from "./probes.ts";
import { CONFIG_REFUSED, EDIT_REFUSALS, MAX_REFUSED, REAL_DEPS, REFUSAL_OPENING, claudeMdImport, configDirProblem, descendantsOf, ensureNodeDir, fileSha256, initProblem, guardPasses, loggedIds, readNoFollow, refusedBeforeHooks, resultText, runSession, writeNoFollow, type Pinned, type SessionDeps, type SessionOutcome, type SessionSpec } from "./session.ts";
import { buildBrief, ticketProblem } from "./brief.ts";

export async function selfCheck(): Promise<number> {
  let passed = 0;
  let failed = 0;
  /** One case. Its check runs inside, so a throw fails this case by name and the cases after it still run. */
  const ok = async (check: () => unknown, what: string): Promise<void> => {
    let pass = false;
    let note = "";
    try {
      pass = Boolean(await check());
    } catch (e) {
      note = ` (it threw: ${shownText((e as Error)?.message ?? e, 160)})`;
    }
    if (pass) passed++;
    else failed++;
    console.log(`  ${pass ? "✓" : "✗"} ${what}${note}`);
  };
  /** A group of cases. A throw in its setup fails the group by name, and the next group still runs. */
  const section = async (name: string, body: () => Promise<void>): Promise<void> => {
    console.log(name);
    try {
      await body();
    } catch (e) {
      failed++;
      console.log(`  ✗ ${name}: its setup threw (${shownText((e as Error)?.message ?? e, 160)})`);
    }
  };
  const chr = (cp: number) => String.fromCodePoint(cp);
  const fixture = realpathSync(mkdtempSync(join(tmpdir(), "obr-check-")));
  /**
   * The real file system, confined to `dirs` (SMD-5021 review pass 4): a call for any other path is recorded in `strays`
   * and throws, never passed through. So a row whose guard regressed, or a mutant, looks nothing up outside the fixture's
   * reach on a host with /net mapped, and the row fails on `strays`. `asked` records every call, for a positive control.
   */
  const confinedFs = (dirs: string[], strays: string[], asked: string[] = []): Fs => {
    const check = (q: string) => {
      asked.push(q);
      if (dirs.some((d) => within(q, d))) return;
      strays.push(q);
      throw Object.assign(new Error(`outside the fixture's reach: ${q}`), { code: "EACCES" });
    };
    return {
      realpath: (q) => { check(q); return REAL_FS.realpath(q); },
      lstat: (q) => { check(q); return REAL_FS.lstat(q); },
      isDir: (q) => { check(q); return REAL_FS.isDir(q); },
      readlink: (q) => { check(q); return (REAL_FS.readlink as (r: string) => string)(q); },
    };
  };

  try {
    await section("the guard's words", async () => {
      const w = (s: string) => words(s);
      const refused = (s: string) => !Array.isArray(w(s));
      await ok(() => JSON.stringify(w("git status")) === JSON.stringify(["git", "status"]), "plain words, split on spaces");
      await ok(() => JSON.stringify(w("git commit -m \"[core] Fix it (SMD-1)\"")) === JSON.stringify(["git", "commit", "-m", "[core] Fix it (SMD-1)"]), "double quotes keep brackets, parentheses and spaces");
      await ok(() => JSON.stringify(w("git commit -m 'a; b | c > d'")) === JSON.stringify(["git", "commit", "-m", "a; b | c > d"]), "single quotes keep everything to the next quote");
      await ok(() => JSON.stringify(w("git commit -m 'it''s'")) === JSON.stringify(["git", "commit", "-m", "its"]) && JSON.stringify(w("a\"b\"'c'")) === JSON.stringify(["abc"]), "quoted parts join into one word, as the shell joins them");
      await ok(() => JSON.stringify(w(`git commit -m "${chr(0xe9)}t${chr(0xe9)}"`)) === JSON.stringify(["git", "commit", "-m", `${chr(0xe9)}t${chr(0xe9)}`]) && refused(`git log ${chr(0xe9)}`), "letters past ASCII in quotes, never outside them");
      for (const [s, what] of [
        ["git status; git push", "`;`"], ["git status && git push", "`&&`"], ["git log | head", "a pipe"], ["git log > out", "a redirection"], ["git apply < p", "an input redirection"],
        ["git log $(id)", "a command substitution"], ["git log `id`", "a backtick"], ["git log $HOME", "a variable"], ["git add *.ts", "a glob"], ["git add file?.ts", "a ? glob"],
        ["git add [ab].ts", "a bracket glob"], ["cd ~", "a tilde"], ["git add a\\ b", "a backslash"], ["git status # x", "a comment"], ["git add {a,b}", "braces"],
        ["(git status)", "a subshell"], ["=git status", "a word starting with ="], ["git commit -m \"$x\"", "$ in double quotes"], ["git commit -m \"a`b`\"", "a backtick in double quotes"],
        ["git commit -m \"a\\b\"", "a backslash in double quotes"], ["git commit -m \"a!\"", "! in double quotes"], ["git commit -m \"open", "an unclosed double quote"], ["git commit -m 'open", "an unclosed single quote"],
        ["git status\ngit push", "a newline"], ["git\tstatus", "a tab"], ["", "an empty command"], ["   ", "spaces alone"], [`git status${chr(0x2800)}`, "a Braille blank"], [`git st${chr(0x200b)}atus`, "a zero-width space"],
        ["git log ^HEAD", "a caret (a zsh glob)"], ["git log !x", "a bare ! outside quotes"], ['""=foo', "= after an empty quote (zsh EQUALS expansion)"], ["''=foo", "= after an empty single quote"],
        [`git commit -m 'a${chr(0x0a)}b'`, "a newline inside single quotes"], [`git commit -m "a${chr(0x202e)}b"`, "a bidi override inside double quotes"], [`git commit -m 'a${chr(0x2800)}b'`, "a Braille blank inside quotes"],
      ] as const) await ok(() => refused(s), `refuses ${what}`);
      // A `=` that is NOT at the word's start, and a quoted `=`, are allowed: those don't trigger zsh's EQUALS expansion.
      await ok(() => JSON.stringify(w("bun run --out=x a.ts")) === JSON.stringify(["bun", "run", "--out=x", "a.ts"]) && JSON.stringify(w("git commit -m \"a=b\"")) === JSON.stringify(["git", "commit", "-m", "a=b"]), "a = later in the word, or inside quotes, is kept");
    });

    await section("the guard's paths", async () => {
      await ok(() => plainPath("/a/b") === "/a/b" && plainPath("/a-b/c.d_e@f+g") === "/a-b/c.d_e@f+g", "plain absolute paths pass");
      await ok(() => [plainPath("a/b"), plainPath("/a//b"), plainPath("/a/./b"), plainPath("/a/../b"), plainPath("/"), plainPath("/a/"), plainPath(`/a${chr(0x200b)}`), plainPath(3), plainPath("")].every((x) => x === null), "relative, doubled, dot, dot-dot, root, trailing-slash, hidden and non-string paths fail");
      await ok(() => within("/a/b", "/a") && within("/a", "/a") && !within("/ab", "/a") && !within("/a", "/a/b"), "within: the base or under it, never a sibling that shares its prefix");
      await ok(() => joined("x/y", "/r") === "/r/x/y" && joined("/abs", "/r") === "/abs" && joined("../x", "/r") === null && joined("", "/r") === null && joined(1, "/r") === null, "joined: relative to the working directory, plain, or null");
      const root = join(fixture, "paths", "root");
      const ptmp = join(fixture, "paths", "tmp");
      const outside = join(fixture, "paths", "outside");
      const reach = { root, tmp: ptmp };
      const strays: string[] = [];
      const guarded = confinedFs([root, ptmp], strays);
      mkdirSync(join(root, "sub"), { recursive: true });
      mkdirSync(ptmp, { recursive: true });
      mkdirSync(outside, { recursive: true });
      writeFileSync(join(root, "a.ts"), "x");
      writeFileSync(join(outside, "secret.txt"), "s");
      symlinkSync(outside, join(root, "link"));
      symlinkSync(join(root, "nowhere"), join(root, "dangling"));
      symlinkSync(join(fixture, "paths", "nowhere"), join(root, "danglingout"));
      symlinkSync(join(root, "sub"), join(root, "abs"));
      symlinkSync("sub", join(root, "rel"));
      symlinkSync("../a.ts", join(root, "sub", "upfile"));
      symlinkSync("../outside", join(root, "climb"));
      symlinkSync(ptmp, join(root, "totmp"));
      symlinkSync("loop2", join(root, "loop1"));
      symlinkSync("loop1", join(root, "loop2"));
      await ok(() => realOf(join(root, "a.ts"), reach, guarded) === join(root, "a.ts") && realOf(join(root, "new", "deeper.ts"), reach, guarded) === join(root, "new", "deeper.ts") && realOf(root, reach, guarded) === root && realOf(join(ptmp, "out.txt"), reach, guarded) === join(ptmp, "out.txt"), "a real path in the root or the temp directory, one whose tail doesn't exist yet, and the root itself");
      await ok(() => realOf(join(root, "abs", "x.ts"), reach, guarded) === join(root, "sub", "x.ts") && realOf(join(root, "rel", "x.ts"), reach, guarded) === join(root, "sub", "x.ts") && realOf(join(root, "sub", "upfile"), reach, guarded) === join(root, "a.ts") && realOf(join(root, "totmp", "b.bundle"), reach, guarded) === join(ptmp, "b.bundle"), "a link inside the reach, absolute, relative, with a .. below its directory, or into the temp directory, resolves");
      await ok(() => linkWalk(join(root, "link", "secret.txt"), reach, guarded) === "outside" && realOf(join(root, "link", "secret.txt"), reach, guarded) === null && linkWalk(join(root, "climb", "secret.txt"), reach, guarded) === "outside" && linkWalk(join(root, "danglingout", "x"), reach, guarded) === "outside" && strays.length === 0, "a link out of the reach, absolute or by a .. above the root, is outside: null, its target never looked up");
      await ok(() => realOf(join(root, "dangling", "x"), reach, guarded) === null && realOf(join(root, "dangling"), reach, guarded) === null, "a dangling link can't be followed: null");
      await ok(() => realOf(join(root, "a.ts", "x"), reach, guarded) === null, "a path through a file: null");
      await ok(() => linkWalk(join(root, "loop1", "x"), reach, guarded) === "unresolved" && realOf(join(root, "loop1", "x"), reach, guarded) === null, "a loop of links: unresolved, null");
      await ok(() => linkWalk("/obr-surely-not-a-top-level-directory/x", reach, guarded) === "outside" && realOf(join(outside, "secret.txt"), reach, guarded) === null, "a path outside the reach as written: outside, null");
      if (process.platform === "darwin") await ok(() => realOf(join(root, "A.TS"), reach, guarded) === join(root, "a.ts"), "macOS: a name in the root in another case resolves to the real one");
      await ok(() => realOf(join(root, "a.ts").replace(fixture, fixture.toUpperCase()), reach, guarded) === null && (fixture.startsWith("/private/") ? realOf(join(ptmp, "x").replace(/^\/private/, ""), reach, guarded) === null : true), "the root spelled in another case, or the temp directory by an alias (/var for /private/var), is outside: refused, fail closed");
      const fakeFs: Fs = { realpath: () => { throw Object.assign(new Error("denied"), { code: "EACCES" }); }, lstat: () => ({}), isDir: () => false };
      await ok(() => realOf("/a/b", { root: "/a", tmp: "/t" }, fakeFs) === null, "a part the guard can't read: null");
      {
        // SMD-5021 review pass 3: the guard looks nothing up outside the session's reach, so no name it can't list
        // reaches the file system. Each shape below got past a list of names in passes 1 to 3.
        const asked: string[] = [];
        const inReach = (p: string) => within(p, "/r") || within(p, "/t");
        const askedFs: Fs = { realpath: (p) => { asked.push(p); return p; }, lstat: (p) => { asked.push(p); return {}; }, isDir: (p) => { asked.push(p); return true; }, readlink: (p) => { asked.push(p); return "x"; } };
        const r = { root: "/r", tmp: "/t" };
        const mounts = ["/net/data.example/x", "/net", "/NET/data.example/x", "/home/someone/.ssh/id_ed25519", "/Network/Servers/h/x", "/System/Volumes/Data/home/x", "/system/volumes/data/net/h/x", "/.vol/16777234/2/home/x", "/System/Volumes/Data/.vol/1/2"];
        await ok(() => mounts.every((p) => realOf(p, r, askedFs) === null && underAutomount(p)) && asked.length === 0, "a path under an automount point or /.vol, in any case, is null, named as one, and nothing is looked up");
        await ok(() => !underAutomount("/netx/y") && !underAutomount("/homes/y") && !underAutomount("/.volume/x") && !underAutomount("/Users/x/net/y"), "a name that only starts like one (/netx, /homes, /.volume) or holds one deeper is no automount point");
        const bypasses = ["/.nofollow/net/secret.example/x", "/.resolve/1/2/net/x", `/Sy${chr(0x17f)}tem/Volumes/Data/net/h/x`, "/System/Volumes/Data/Users/x", "/private/r/x", "/R/x", "/rx/y"];
        await ok(() => bypasses.every((p) => realOf(p, r, askedFs) === null) && linkWalk("/.nofollow/net/x", r, askedFs) === "outside" && linkWalk("/.resolve/1/2", r, askedFs) === "outside" && asked.length === 0, "/.nofollow/, /.resolve/, a long-s System path, a firmlinked path, an alias or another case of the root, and a sibling sharing its prefix: null, and nothing is looked up");
        await ok(() => realOf(`/r/caf${chr(0xe9)}.ts`, r, askedFs) === null && linkWalk(`/r/caf${chr(0xe9)}.ts`, r, askedFs) === "unplain" && asked.length === 0 && realOf("/r/b", r, { ...askedFs, realpath: () => `/r/${chr(0x17f)}` }) === null, "a name in the root past printable ASCII, or a realpath answer past it, is null");
        // A stand-in tree that records every path asked of it.
        const tree = (links: Record<string, string>, dirs: string[], readlink = true): Fs => ({
          realpath: (p) => { asked.push(p); return p; },
          lstat: (p) => {
            asked.push(p);
            if (Object.hasOwn(links, p)) return { isSymbolicLink: () => true };
            if (dirs.includes(p)) return { isSymbolicLink: () => false };
            throw Object.assign(new Error("no such file"), { code: "ENOENT" });
          },
          isDir: (p) => { asked.push(p); return dirs.includes(p); },
          ...(readlink ? { readlink: (p: string) => { asked.push(p); return links[p] as string; } } : {}),
        });
        asked.length = 0;
        const dirs = ["/r", "/r/sub", "/t"];
        const fake = tree({
          "/r/l": "/net/h", "/r/a": "/r/b", "/r/b": "/NET/h", "/r/up": "../net/h", "/r/sub/v": "../../.VOL/1/2", "/r/nf": "/.nofollow/net/h", "/r/rs": "/.resolve/1/2",
          "/r/vol": "/.vol/1/2", "/r/ls": `/Sy${chr(0x17f)}tem/Volumes/Data/net/h`, "/r/firm": "/System/Volumes/Data/Users/../System/Volumes/Data/net/h", "/r/alias": "/private/r/sub",
          "/r/back": "/r/../etc", "/r/in": "sub", "/r/abs": "/r/sub", "/r/tt": "/t", "/r/dot": "./sub/./../sub",
        }, dirs);
        const refused = ["/r/l/x", "/r/l", "/r/a/x", "/r/up/x", "/r/sub/v/x", "/r/nf/x", "/r/rs/x", "/r/vol/x", "/r/ls/x", "/r/firm/x", "/r/alias/x", "/r/back/x"];
        await ok(() => refused.every((p) => realOf(p, r, fake) === null && linkWalk(p, r, fake) !== "clear") && asked.length > 0 && asked.every(inReach), "a stand-in that records each path asked: a link to /net, a chain to /NET, a .. above the root, /.VOL, /.nofollow/, /.resolve/, /.vol, a long-s System path, a firmlink's .., an alias of the root, and the root/.. are each refused, and nothing outside the root and temp directory is asked");
        await ok(() => linkWalk("/r/l/x", r, fake) === "automount" && linkWalk("/r/nf/x", r, fake) === "outside" && linkWalk("/r/ls/x", r, fake) === "unplain" && linkWalk("/r/firm/x", r, fake) === "outside", "the verdict names an automount point when the target is under one, outside otherwise, and unplain past ASCII");
        await ok(() => linkWalk("/r/in/f.txt", r, fake) === "clear" && linkWalk("/r/abs/f", r, fake) === "clear" && linkWalk("/r/tt/f", r, fake) === "clear" && linkWalk("/r/dot/f", r, fake) === "clear" && asked.every(inReach), "a stand-in link inside the reach (relative, absolute, into the temp directory, with . and .. below its directory) is clear");
        await ok(() => linkWalk("/r/in/x", r, tree({ "/r/in": "sub" }, dirs, false)) === "unresolved" && realOf("/r/sub/x", r, tree({}, dirs, false)) === "/r/sub/x", "a stand-in with no readlink fails closed at a link, and passes a path with none");
        const chain = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`/r/${i}`, `/r/${i + 1}`]));
        await ok(() => MAX_LINKS === 32 && linkWalk("/r/0/x", r, tree(chain(MAX_LINKS), ["/r", `/r/${MAX_LINKS}`])) === "clear" && linkWalk("/r/0/x", r, tree(chain(MAX_LINKS + 1), ["/r", `/r/${MAX_LINKS + 1}`])) === "unresolved", "a chain of 32 links (darwin's MAXSYMLINKS) is followed, one of 33 is unresolved");
        // The same shapes as real links in the root: making a link doesn't look its target up.
        const shapes: Record<string, string> = { l: "/net/obr-probe.invalid", nf: "/.nofollow/net/obr-probe.invalid", vol: "/.vol/16777234/2", ls: `/Sy${chr(0x17f)}tem/Volumes/Data/net/obr-probe.invalid`, firm: "/System/Volumes/Data/Users/../System/Volumes/Data/net/obr-probe.invalid" };
        for (const [name, target] of Object.entries(shapes)) symlinkSync(target, join(root, `shape-${name}`));
        await ok(() => Object.keys(shapes).every((name) => realOf(join(root, `shape-${name}`, "x"), reach, guarded) === null && linkWalk(join(root, `shape-${name}`, "x"), reach, guarded) !== "clear") && strays.length === 0, "real links in the root to /net, /.nofollow/, /.vol, a long-s System path and a firmlink's ..: null, their targets never looked up");
        await ok(() => strays.length === 0, "no row of the guard's paths asked the real file system for a path outside the root and temp directory");
      }
    });

    await section("the refused paths", async () => {
      for (const p of [
        ".git/config", "sub/.git/hooks/pre-commit", ".git", ".claude/settings.json", "x/.claude/skills/s/SKILL.md", ".github/workflows/a.yml", "deploy/compose.yaml", "scripts/agent-runner/guard.ts",
        "db/migrations/001_x.sql", "server-portable/auth/x.ts", "plugins/p/auth/y.ts", "server-portable/auth.ts", "x/auth.ts", "server-portable/keygen.ts", "server-portable/pass-key.ts",
        "server-portable/oauth-as.ts", "server-portable/core/caller.ts", "CLAUDE.md", "docs/CLAUDE.md", "AGENTS.md", "CLAUDE.local.md", "bunfig.toml", "x/bunfig.toml", "package.json",
        "rest-client/package.json", "bun.lock", "bun.lockb", "package-lock.json", "yarn.lock", "pnpm-lock.yaml", "npm-shrinkwrap.json", ".mcp.json", "x/.mcp.json",
        ".GIT/config", "Package.JSON", "Deploy/x", "SCRIPTS/Agent-Runner/x", "claude.md", "DB/Migrations/1.sql", "Server-Portable/KeyGen.ts",
      ]) await ok(() => refusedPart(p) !== null, `refuses ${p}`);
      for (const p of [
        "docs/agent-runner.md", "scripts/check-consistency.ts", "server-portable/core/reads.ts", "server-portable/oauth.md", "server-portable/sub/oauth-x.ts", "authors.md", "author/x.ts",
        "deployment.md", "db/migrations.md", "scripts/agent-runner.md", "github/x", "my.git.md", "claude.mdx", "docs/package.md", "x.claude",
      ]) await ok(() => refusedPart(p) === null, `allows ${p}`);
      // SMD-5020: APFS reads the long s (U+017F) as s and the Kelvin sign (U+212A) as k, so these land on refused names.
      // Spelled by code point: a typed escape can arrive here as the raw character.
      const longS = String.fromCodePoint(0x17f);
      const kelvin = String.fromCodePoint(0x212a);
      // Each label names its letter by code point: a Kelvin sign printed raw reads as a plain K.
      for (const [p, shown] of [
        [`AGENT${longS}.md`, "AGENT<U+017F>.md"], [`.mcp.j${longS}on`, ".mcp.j<U+017F>on"], [`x/auth.t${longS}`, "x/auth.t<U+017F>"],
        [`server-portable/${kelvin}eygen.ts`, "server-portable/<U+212A>eygen.ts"], [`docs/caf${String.fromCodePoint(0xe9)}.md`, "docs/caf<U+00E9>.md"],
      ] as const) {
        await ok(() => refusedPart(p) === "a name outside plain ASCII, which APFS may read as a refused one", `refuses ${shown}, outside plain ASCII`);
      }
    });

    // A session's reach for the guard's decisions: a root with files, a link out, a link to a refused place, a temp directory, a record.
    const g = join(fixture, "guard");
    const gRoot = join(g, "root");
    const gTmp = join(g, "tmp");
    const gOut = join(g, "outside");
    const gRecord = join(g, "record");
    for (const d of [join(gRoot, "sub"), join(gRoot, ".git"), join(gRoot, ".github"), join(gRoot, "docs"), gTmp, gOut, gRecord]) mkdirSync(d, { recursive: true });
    writeFileSync(join(gRoot, "a.ts"), "x");
    writeFileSync(join(gRoot, ".git", "config"), "[core]\n");
    writeFileSync(join(gOut, "x.ts"), "x");
    symlinkSync(gOut, join(gRoot, "link"));
    symlinkSync(join(gRoot, ".github"), join(gRoot, "docslink"));
    const worker: GuardConfig = { role: "worker", root: gRoot, tmp: gTmp, log: join(gRecord, "guard-worker.log") };
    const review: GuardConfig = { ...worker, role: "review", log: join(gRecord, "guard-review.log") };
    const call = (tool: string, input: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ hook_event_name: "PreToolUse", tool_name: tool, tool_input: input, tool_use_id: "toolu_1", cwd: gRoot, session_id: "s", ...extra });
    const gStrays: string[] = [];
    const gAsked: string[] = [];
    const gFs = confinedFs([gRoot, gTmp], gStrays, gAsked);
    const passes = (raw: unknown, cfg = worker) => !decide(raw, cfg, gFs).deny;
    const denies = (raw: unknown, cfg = worker) => decide(raw, cfg, gFs).deny;
    const bash = (command: string, extra: Record<string, unknown> = {}) => call("Bash", { command, description: "d", ...extra });

    await section("the guard's Bash shapes", async () => {
      const shape = (cmd: string, cwd = gRoot) => {
        const argv = words(cmd);
        return Array.isArray(argv) && !shapeVerdict(argv, cwd, worker, gFs).deny;
      };
      for (const c of ["cd sub", `cd ${gRoot}/sub`, `cd ${gTmp}`, "git status", "git diff --stat", "git log -1 --format=%s", "git add a.ts", "git commit -m \"[core] x (SMD-1)\"", `git bundle create ${gTmp}/b.bundle HEAD`, "bun a.ts", "bun a.ts --self-check", `bun ${START_FLAGS.join(" ")} a.ts`, "bun test", "bun test x.test.ts", "bun run check", "bun run a.ts", "bunx tsc --noEmit", "bunx tsc", "bun x tsc -p scripts/tsconfig.json"]) await ok(() => shape(c), `passes ${c}`);
      for (const c of ["cd", "cd a b", "cd sub extra", "cd link", "cd a.ts", `cd ${gOut}`, "git", "git push origin HEAD", "git -C . push", "git config user.name x", "git remote -v", "git fetch", "git pull", "git clone x", "git submodule add x", "git worktree add ../w", "git ls-remote", "git tag v9", `git bundle create ${gRoot}/b.bundle HEAD`, `git bundle create ${gOut}/b.bundle HEAD`, `git bundle create ${gTmp} HEAD`, `git bundle create ${gTmp}/b.bundle`, "git bundle verify x", "git bundle unbundle x", "bun", "bun -e 'x'", "bun --eval x", "bun install", "bun add x", "bun link/x.ts", `bun ${gOut}/x.ts`, `bun ${gTmp}/x.ts`, "bun --preload=/tmp/x.ts a.ts", "bun --cwd /tmp a.ts", "bun run", `bun run ${gOut}/x.ts`, `bun run ${gTmp}/x.ts`, "bunx eslint", "bun x eslint", "bun a.txt", "ls", "curl x", "env git status", "sh -c 'git push'", "gh pr list", "podman ps", "./git status"]) await ok(() => !shape(c), `refuses ${c}`);
      await ok(() => [...GIT_LOCAL].every((s) => !["push", "fetch", "pull", "clone", "remote", "config", "submodule", "worktree", "ls-remote", "send-email", "daemon", "credential", "tag"].includes(s)), "no remote, config, worktree, submodule or tag subcommand is among git's local ones");
    });

    await section("the guard's decisions", async () => {
      await ok(() => passes(call("Read", { file_path: join(gRoot, "a.ts") })) && passes(call("Read", { file_path: join(gTmp, "out.txt") })), "Read in the clone and the temp directory passes");
      await ok(() => denies(call("Read", { file_path: join(gOut, "x.ts") })) && denies(call("Read", { file_path: join(gRoot, "link", "x.ts") })), "Read outside, or through a link out, is denied");
      {
        const why = (raw: unknown, cfg = worker) => decide(raw, cfg, gFs).why;
        const automount = (raw: unknown, cfg = worker) => why(raw, cfg).includes("under an automount point");
        await ok(() => automount(call("Read", { file_path: "/net/data.example/x" })) && automount(call("Write", { file_path: "/home/x/y", content: "x" })) && automount(call("Edit", { file_path: "/NET/h/x", old_string: "a", new_string: "b" })) && automount(call("Grep", { pattern: "x", path: "/System/Volumes/Data/home" }), review) && automount(bash("cd /net/h")) && automount(call("Read", { file_path: "/.vol/16777234/2/home/x" })), "Read, Write, Edit, the review's Grep and cd under an automount point, and a Read under /.vol, are denied for that reason, before the path is looked up (SMD-5021; the worker has no Grep, SMD-5114)");
        await ok(() => why(call("Read", { file_path: `/Sy${chr(0x17f)}tem/Volumes/Data/net/h/x` })).includes("past printable ASCII") && why(call("Read", { file_path: join(gRoot, `caf${chr(0xe9)}.ts`) })).includes("past printable ASCII") && why(call("Write", { file_path: join(gRoot, `caf${chr(0xe9)}.ts`), content: "x" })).includes("a name outside plain ASCII"), "a Read of a long-s System path, and a Read of an accented name in the root, are denied as past printable ASCII (SMD-5021 review pass 2); a Write of that name, as a refused name outside plain ASCII (SMD-5020)");
        {
          // Review pass 3: a path outside the reach is refused with nothing outside it looked up, whatever its name.
          gAsked.length = 0;
          const outside = (raw: unknown) => decide(raw, worker, gFs).why.includes("outside the session's root and temp directory");
          await ok(() => outside(call("Read", { file_path: "/.nofollow/net/secret.example/x" })) && outside(call("Write", { file_path: "/.resolve/1/2/x", content: "x" })) && outside(bash("cd /.nofollow/net/h")) && outside(call("Read", { file_path: join(gOut, "x.ts") })) && gAsked.length > 0 && gStrays.length === 0, "a Read under /.nofollow/, a Write under /.resolve/, a cd under /.nofollow/ and a Read outside are denied as outside, and nothing outside the root and temp directory is looked up (SMD-5021 review pass 3)");
        }
        // Review pass 1: a link in the root to /net is a way under one too; the guard follows it by readlink alone.
        symlinkSync("/net/obr-probe.invalid", join(gRoot, "netlink"));
        try {
          const viaLink = (raw: unknown) => why(raw).includes("through a link to an automount point");
          // A Read or Write through any link in the root is denied by SMD-5019's rule first, which looks nothing up
          // past the link; pathProblem behind it still gives the automount reason, and a cd (not walked for links) does.
          const viaRead = (file: string, mode: "read" | "write") => (pathProblem(join(gRoot, "netlink", file), gRoot, mode, worker, gFs, false) ?? "").includes("through a link to an automount point");
          await ok(() => viaRead("x", "read") && viaRead("y", "write") && viaLink(bash(`cd ${gRoot}/netlink`)), "Read, Write and cd through a link in the root to /net are denied for that reason by pathProblem and the cd check (SMD-5021)");
          await ok(() => why(call("Read", { file_path: join(gRoot, "netlink", "x") })).includes("a path through a link inside the clone (netlink)") && why(call("Write", { file_path: join(gRoot, "netlink", "y"), content: "x" })).includes("a path through a link inside the clone (netlink)"), "and the guard denies the Read and the Write for the link itself, before pathProblem asks (SMD-5019)");
          await ok(() => gStrays.length === 0, "and nothing under the link's target was looked up");
        } finally {
          rmSync(join(gRoot, "netlink"));
        }
      }
      await ok(() => denies(call("Read", { file_path: "a.ts" })) && denies(call("Read", { file_path: `${gRoot}/sub/../a.ts` })) && denies(call("Read", { file_path: `${gRoot}/./a.ts` })), "Read of a relative path, or one with a . or .. part, is denied");
      await ok(() => passes(call("Edit", { file_path: join(gRoot, "a.ts"), old_string: "x", new_string: "y" })) && passes(call("Write", { file_path: join(gRoot, "new", "n.ts"), content: "x" })), "Edit and Write in the clone, a new directory too, pass");
      await ok(() => denies(call("Write", { file_path: join(gTmp, "msg.txt"), content: "x" })) && denies(call("Edit", { file_path: join(gTmp, "claude-501", "bash-edit-diff"), old_string: "a", new_string: "b" })), "Edit and Write to the temp directory are denied (only the shell writes it; it is Claude Code's staging)");
      await ok(() => denies(call("Edit", { file_path: join(gRoot, ".git", "config"), old_string: "a", new_string: "b" })) && denies(call("Write", { file_path: join(gRoot, "CLAUDE.md"), content: "x" })) && denies(call("Write", { file_path: join(gRoot, ".claude", "settings.json"), content: "x" })), "Edit and Write of .git/config, CLAUDE.md and .claude/settings.json are denied");
      // pathProblem alone, behind linkProblem (which refuses any link in the clone first): it still holds each rule.
      await ok(() => (pathProblem(join(gRoot, "docslink", "w.yml"), gRoot, "write", worker, gFs, false) ?? "").includes("refused path (.github/)"), "pathProblem denies a Write through a link into a refused path (where it really lands)");
      // SMD-5019: no Read, Edit or Write through a link inside the root, wherever it leads.
      symlinkSync(join(gRoot, "sub"), join(gRoot, "sublink"));
      symlinkSync(join(gRoot, "a.ts"), join(gRoot, "sub", "a-link.ts"));
      symlinkSync(gRoot, join(gOut, "back"));
      const viaLink = (raw: unknown, fs: Fs = gFs) => {
        const d = decide(raw, worker, fs);
        return d.deny && d.why.includes("a path through a link inside the clone");
      };
      await ok(() => viaLink(call("Read", { file_path: join(gRoot, "sublink", "x.ts") })) && viaLink(call("Write", { file_path: join(gRoot, "sublink", "x.ts"), content: "x" })) && viaLink(call("Edit", { file_path: join(gRoot, "sublink", "x.ts"), old_string: "a", new_string: "b" })),"a Read, Edit or Write through a link to a directory inside the root is denied for the link");
      await ok(() => viaLink(call("Read", { file_path: join(gRoot, "sub", "a-link.ts") })) && viaLink(call("Edit", { file_path: join(gRoot, "sub", "a-link.ts"), old_string: "x", new_string: "y" })), "a link as the path's last part, to a file inside, is denied for the link, deeper than the root's own entries too");
      await ok(() => viaLink(call("Read", { file_path: join(gRoot, "docslink", "w.yml") })) && viaLink(call("Read", { file_path: join(gRoot, "link", "x.ts") })) && viaLink(call("Write", { file_path: join(gRoot, "link", "y.ts"), content: "x" })), "a link to a refused path inside, and a link out, are denied for the link, before where they lead is asked");
      await ok(() => decide(call("Read", { file_path: join(gOut, "back", "a.ts") }), worker, gFs).deny && decide(call("Read", { file_path: join(gOut, "back", "a.ts") }), worker, gFs).why.includes("outside the session's root and temp directory, as written"), "a path into the root written another way (through a link outside) is denied as outside before any lookup (SMD-5021), so linkProblem need only walk paths written under the root");
      await ok(() => passes(call("Read", { file_path: join(gRoot, "sub", "x.ts") })) && passes(call("Write", { file_path: join(gRoot, "new2", "deeper", "n.ts"), content: "x" })), "a plain path, and one whose tail isn't there yet, pass");
      await ok(() => passes(call("Grep", { pattern: "x", path: join(gRoot, "sublink") }), review) && passes(call("Glob", { pattern: "*", path: join(gRoot, "sublink") }), review), "the review's Grep and Glob aren't walked for links: their reach is checked where a link leads, and no worker can write the review's checkout");
      const eacces: Fs = { ...gFs, lstat: (q) => { if (q === join(gRoot, "sub")) throw Object.assign(new Error("denied"), { code: "EACCES" }); return gFs.lstat(q); } };
      await ok(() => decide(call("Read", { file_path: join(gRoot, "sub", "x.ts") }), worker, eacces).deny && decide(call("Read", { file_path: join(gRoot, "sub", "x.ts") }), worker, eacces).why.includes("can't check for links"), "an lstat error but \"not there\" denies the call");
      rmSync(join(gRoot, ".github"), { recursive: true });
      symlinkSync(join(gRoot, "docs"), join(gRoot, ".github"));
      await ok(() => (pathProblem(join(gRoot, ".github", "w.yml"), gRoot, "write", worker, gFs, false) ?? "").includes("refused path (.github/)") && denies(call("Write", { file_path: join(gRoot, ".github", "w.yml"), content: "x" })), "pathProblem denies a Write to a refused name that is a link elsewhere (as written), and so does the guard");
      await ok(() => denies(call("Write", { file_path: gRoot, content: "x" })) && denies(call("Write", { file_path: join(gOut, "x.ts"), content: "x" })), "a Write to the root itself, or outside, is denied");
      {
        // SMD-5020: none of these names exists, so realpath gives nothing back to compare. The ASCII rule refuses them all;
        // server-portable/<U+212A>eygen.ts was refused before it too, since toLowerCase maps the Kelvin sign to k.
        const longS = String.fromCodePoint(0x17f);
        const kelvin = String.fromCodePoint(0x212a);
        // Denied, and for this rule: a deny for some other reason would not hold the rule.
        const forAscii = (raw: unknown) => { const d = decide(raw, worker, gFs); return d.deny && d.why.includes("a name outside plain ASCII"); };
        const writeAndEditDenied = (p: string) => forAscii(call("Write", { file_path: p, content: "x" })) && forAscii(call("Edit", { file_path: p, old_string: "a", new_string: "b" }));
        // Each would land on a refused name under APFS's folding: AGENTS.md, .mcp.json, server-portable/keygen.ts.
        for (const [rel, shown] of [[`AGENT${longS}.md`, "AGENT<U+017F>.md"], [`.mcp.j${longS}on`, ".mcp.j<U+017F>on"], [`server-portable/${kelvin}eygen.ts`, "server-portable/<U+212A>eygen.ts"]] as const) {
          await ok(() => writeAndEditDenied(join(gRoot, rel)), `a Write or Edit of ${shown} in the root is denied: APFS would land it on a refused name`);
        }
        // Not a refused name once folded (keygen.ts is refused under server-portable/ only): the ASCII rule alone denies it.
        await ok(() => writeAndEditDenied(join(gRoot, `${kelvin}eygen.ts`)), "a Write or Edit of <U+212A>eygen.ts at the top of the root is denied too, by the ASCII rule alone");
        // SMD-5021: the guard's walk refuses any path past printable ASCII, a Read's too; the refused-name rule is for writes.
        await ok(() => decide(call("Read", { file_path: join(gRoot, `AGENT${longS}.md`) }), worker, gFs).why.includes("past printable ASCII"), "a Read of a name outside plain ASCII is denied by the walk's ASCII rule (SMD-5021), not as a refused name (the rule is for writes)");
      }
      await ok(() => ["Grep", "Glob"].every((t) => decide(call(t, { pattern: "x" }), worker).deny && decide(call(t, { pattern: "x" }), worker).why.includes("isn't one of the worker's tools")), "the worker's Grep and Glob are denied: they aren't its tools (SMD-5114)");
      await ok(() => passes(call("Grep", { pattern: "x" }), review) && passes(call("Grep", { pattern: "x", path: "sub" }), review) && passes(call("Grep", { pattern: "x", path: gRoot, glob: "**/*.ts" }), review), "the review's Grep in its checkout passes, its path relative or absolute");
      await ok(() => denies(call("Grep", { pattern: "x", path: gOut }), review) && denies(call("Grep", { pattern: "x", glob: "../**" }), review) && denies(call("Grep", { pattern: "x", glob: "/etc/*" }), review) && denies(call("Grep", { pattern: "x", glob: "~/x" }), review), "the review's Grep outside, or with a glob that climbs out, is denied");
      await ok(() => passes(call("Glob", { pattern: "**/*.ts" }), review) && denies(call("Glob", { pattern: "../**" }), review) && denies(call("Glob", { pattern: "*", path: gOut }), review), "the review's Glob in its checkout passes; one climbing out or rooted outside is denied");
      await ok(() => passes(bash("git status")) && passes(bash("git status", { dangerouslyDisableSandbox: false, allowed_domains: [], run_in_background: false, timeout: 1000 })), "Bash of a listed shape passes, with its harmless inputs at their defaults");
      await ok(() => denies(bash("git status", { dangerouslyDisableSandbox: true })) && denies(bash("git status", { allowed_domains: ["example.com"] })) && denies(bash("git status", { run_in_background: true })), "dangerouslyDisableSandbox, allowed_domains and run_in_background are denied");
      await ok(() => denies(call("Bash", { command: 3 })) && denies(bash("git status; ls")), "a command that isn't a string, or has shell syntax, is denied");
      await ok(() => denies(call("Bash", { command: "git status", shell: "/bin/sh" })) && denies(call("Read", { file_path: join(gRoot, "a.ts"), follow: true })), "an input the guard doesn't know is denied");
      await ok(() => ["Task", "Agent", "WebFetch", "WebSearch", "NotebookEdit", "mcp__brain__search", "MultiEdit", "constructor", "toString"].every((t) => denies(call(t, {}))), "a tool outside the worker's list, a prototype name among them, is denied");
      await ok(() => passes(call("Read", { file_path: join(gRoot, "a.ts") }), review) && passes(call("Grep", { pattern: "x" }), review) && ["Bash", "Edit", "Write"].every((t) => denies(call(t, { command: "git status", file_path: join(gRoot, "a.ts"), content: "x", old_string: "a", new_string: "b" }), review)), "the review reads and searches, and runs and writes nothing");
      await ok(() => denies("text") && denies(null) && denies([]) && denies({ ...call("Read", { file_path: join(gRoot, "a.ts") }), hook_event_name: "PostToolUse" }), "a call that isn't an object, or another hook event, is denied");
      await ok(() => denies(call("Read", { file_path: join(gRoot, "a.ts") }, { tool_use_id: "" })) && denies(call("Read", { file_path: join(gRoot, "a.ts") }, { tool_use_id: `t${chr(0x202e)}` })) && denies(call("Read", { file_path: join(gRoot, "a.ts") }, { tool_use_id: undefined })), "a call without a plain tool_use_id is denied: its decision couldn't be logged by it");
      await ok(() => denies(call("Read", { file_path: join(gRoot, "a.ts") }, { cwd: gOut })) && denies(call("Read", { file_path: join(gRoot, "a.ts") }, { cwd: undefined })) && passes(call("Read", { file_path: join(gRoot, "a.ts") }, { cwd: gTmp })), "a working directory outside the root and temp directory denies every call");
      await ok(() => decide(bash("ls /"), worker).why.length > 0 && decide(bash("ls /"), worker).id === "toolu_1" && decide(bash("ls /"), worker).tool === "Bash", "a decision carries the call's id, its tool and its reason");
      await ok(() => Object.keys(INPUTS).every((t) => TOOLS.worker.includes(t) || TOOLS.review.includes(t)) && [...TOOLS.worker, ...TOOLS.review].every((t) => Object.hasOwn(INPUTS, t)), "every tool with inputs is the worker's or the review's, and each of their tools has its inputs listed");
      await ok(() => globProblem(undefined) === null && globProblem("") !== null && globProblem(3) !== null && globProblem("a/../b") !== null && globProblem("a\\..\\b") !== null, "a glob: absent is fine; empty, non-string or climbing is not");
      await ok(() => gStrays.length === 0, "no decision above asked the real file system for a path outside the root and temp directory (SMD-5021)");
    });

    await section("the guard's options and its run", async () => {
      const args = ["--role", "worker", "--root", gRoot, "--tmp", gTmp, "--log", worker.log];
      const parsed = parseGuardArgs(args);
      await ok(() => !("error" in parsed) && parsed.root === gRoot && parsed.role === "worker", "its options parse");
      const err = (a: string[]) => "error" in parseGuardArgs(a);
      await ok(() => err(args.slice(0, 6)) && err([...args, "--role", "review"]) && err([...args, "--x", "y"]) && err(["--role", "boss", ...args.slice(2)]), "a missing, repeated or unknown option, or another role, is refused");
      await ok(() => err(["--role", "worker", "--root", join(gRoot, "link"), "--tmp", gTmp, "--log", worker.log]) && err(["--role", "worker", "--root", join(g, "none"), "--tmp", gTmp, "--log", worker.log]), "a root that isn't a directory's real path is refused");
      await ok(() => err(["--role", "worker", "--root", gRoot, "--tmp", join(gRoot, "sub"), "--log", worker.log]) && err(["--role", "worker", "--root", gRoot, "--tmp", gTmp, "--log", join(gRoot, "g.log")]) && err(["--role", "worker", "--root", gRoot, "--tmp", gTmp, "--log", join(g, "none", "g.log")]), "a temp directory inside the root, a log inside the reach, or a log in no directory is refused");
      const lines: string[] = [];
      const errs: string[] = [];
      const run = (stdin: string, extra: Partial<Parameters<typeof guardMain>[0]> = {}) => guardMain({ argv: args, execArgv: START_FLAGS, stdin: async () => stdin, err: (s) => errs.push(s), now: () => "T", append: (_p, l) => lines.push(l), ...extra });
      await ok(async () => (await run(JSON.stringify(bash("git status")))) === 0 && JSON.parse(lines.at(-1) ?? "{}").decision === "pass" && JSON.parse(lines.at(-1) ?? "{}").id === "toolu_1", "a pass exits 0, says nothing and logs the pass by id");
      await ok(async () => (await run(JSON.stringify(bash("ls /")))) === 2 && (errs.at(-1) ?? "").startsWith("The agent runner's guard refused this call") && JSON.parse(lines.at(-1) ?? "{}").decision === "deny", "a deny exits 2, its reason on stderr, and logs the deny");
      await ok(async () => (await run("{not json")) === 2 && JSON.parse(lines.at(-1) ?? "{}").id === null, "input that isn't JSON is denied and logged without an id");
      await ok(async () => (await run(JSON.stringify(bash("git status")), { execArgv: ["--no-env-file", "--config=/dev/null"] })) === 2 && (errs.at(-1) ?? "").includes(`the guard's own start is wrong: ${startFlagsProblem(["--no-env-file", "--config=/dev/null"])}`), "a guard started with the two older flags and no --no-install denies, in the words every command gives (guard.ts startFlagsProblem, SMD-5376)");
      for (const flag of START_FLAGS) await ok(async () => (await run(JSON.stringify(bash("git status")), { execArgv: START_FLAGS.filter((f) => f !== flag) })) === 2 && (errs.at(-1) ?? "").includes(`(this start had no ${flag})`), `a guard started with every flag but ${flag} denies, naming it`);
      await ok(async () => (await run(JSON.stringify(bash("git status")), { argv: ["--role", "worker"] })) === 2, "a guard with wrong options denies");
      await ok(async () => (await run(JSON.stringify(bash("git status")), { append: () => { throw new Error("disk full"); } })) === 2 && (errs.at(-1) ?? "").includes("couldn't log"), "a decision it can't log is a deny");
      const throwing: Fs = { ...REAL_FS, isDir: (d) => { if (d.endsWith("/sub")) throw new Error("boom"); return REAL_FS.isDir(d); } };
      await ok(async () => (await run(JSON.stringify(bash("cd sub")), { fs: throwing })) === 2 && JSON.parse(lines.at(-1) ?? "{}").why.includes("own error"), "an error of its own while deciding is a logged deny");
      const before = lines.length;
      await ok(async () => (await run(JSON.stringify(bash("git status")), { fs: { ...REAL_FS, isDir: () => { throw new Error("boom"); } } })) === 2 && lines.length === before, "an error of its own before it has its options is a deny with nothing logged, which the runner's log check catches");
    });

    const p = (over: Partial<SessionPaths> = {}): SessionPaths => ({
      install: "/inst", bun: "/b/bin/bun", git: "/dev/usr/bin/git", root: "/runs/r1/root", tmp: "/private/tmp/obr-1234abcd", record: "/runs/r1/record", configDir: "/runs/r1/config",
      keyFile: "/cfg/anthropic.key", gitConfig: "/inst/gitconfig", home: "/Users/m", nodeDir: "/runs/r1/node", ...over,
    });

    await section("the profile is exactly the golden literal", async () => {
      // The profile's settings, environment and command line are compared to a literal written out here, not to the
      // function that produces them: a circular check (settingsFor vs settingsFor) catches no edit to settingsFor. A
      // deep, strict equal means any widening — CLAUDE_CONFIG_DIR -> ~/.claude, GIT_CONFIG_GLOBAL -> ~/.gitconfig,
      // Bash(git *) -> Bash(*), an extra --add-dir, additionalDirectories -> ["/"] — fails this section by name.
      const guardCmd = (role: Role) => `cd '/inst' && exec /usr/bin/env -i HOME='/Users/m' BUN_RUNTIME_TRANSPILER_CACHE_PATH=0 '/b/bin/bun' --no-env-file --config=/dev/null --no-install '/inst/scripts/agent-runner/guard.ts' --role ${role} --root '/runs/r1/root' --tmp '/private/tmp/obr-1234abcd' --log '/runs/r1/record/guard-${role}.log'`;
      const sandbox = (allowWrite: string[]) => ({
        enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false, autoAllowBashIfSandboxed: false,
        filesystem: {
          allowWrite,
          denyRead: ["/Users/m", "/tmp", "/private/tmp", "/var/folders", "/private/var/folders"],
          allowRead: ["/runs/r1/root", "/private/tmp/obr-1234abcd", "/inst/gitconfig", "/b/bin/bun", "/b/bin/bunx", "/runs/r1/node"],
        },
        network: { allowedDomains: [] },
        credentials: { envVars: CREDENTIAL_VARS.map((name) => ({ name, mode: "deny" })) },
      });
      const permissions = (allow: string[], deny: string[] = []) => ({
        allow, deny: ["WebFetch", "WebSearch", "Task", "Agent", "NotebookEdit", ...deny],
        blockReadsOutsideWorkingDirectories: true, blockWritesOutsideWorkingDirectories: true, disableBypassPermissionsMode: "disable",
      });
      const goldenWorker = {
        apiKeyHelper: "/bin/cat '/cfg/anthropic.key'",
        sandbox: sandbox(["/runs/r1/root", "/private/tmp/obr-1234abcd"]),
        // The leading `//` is required by Claude Code's permission matcher (a single slash denies every write); the
        // commit-as-bot and guard-exit-0-nonsense live probes prove it, and this golden pins the exact strings.
        permissions: permissions(["Edit(//runs/r1/root/**)", "Write(//runs/r1/root/**)", "Bash(cd *)", "Bash(git *)", "Bash(bun *)", "Bash(bunx tsc)", "Bash(bunx tsc *)"], ["Grep", "Glob"]),
        autoMemoryEnabled: false,
        hooks: { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: guardCmd("worker"), timeout: 15, onFailure: "block" }] }] },
      };
      const goldenReview = {
        apiKeyHelper: "/bin/cat '/cfg/anthropic.key'",
        sandbox: sandbox(["/private/tmp/obr-1234abcd"]),
        permissions: permissions([]),
        autoMemoryEnabled: false,
        hooks: { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: guardCmd("review"), timeout: 15, onFailure: "block" }] }] },
      };
      await ok(() => Bun.deepEquals(settingsFor("worker", p()), goldenWorker, true), "the worker's settings deep-equal the golden literal");
      await ok(() => Bun.deepEquals(settingsFor("review", p()), goldenReview, true), "the review's settings deep-equal the golden literal");
      await ok(() => GUARD_TIMEOUT_S === 15, "the guard timeout is 15 s (pinned in the golden above)");

      const goldenEnv: Record<string, string> = {
        HOME: "/Users/m", PATH: "/b/bin:/runs/r1/node:/dev/usr/bin:/usr/bin:/bin:/usr/sbin:/sbin", USER: "m", LOGNAME: "m", SHELL: "/bin/zsh", LANG: "en_US.UTF-8",
        TMPDIR: "/private/tmp/obr-1234abcd", CLAUDE_CODE_TMPDIR: "/private/tmp/obr-1234abcd", CLAUDE_CONFIG_DIR: "/runs/r1/config",
        GIT_CONFIG_GLOBAL: "/inst/gitconfig", GIT_CONFIG_NOSYSTEM: "1", DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        DISABLE_TELEMETRY: "1", DISABLE_ERROR_REPORTING: "1", BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0", BUN_OPTIONS: "--no-install",
        XDG_CONFIG_HOME: "/private/tmp/obr-1234abcd/xdg/config", XDG_CACHE_HOME: "/private/tmp/obr-1234abcd/xdg/cache",
        XDG_DATA_HOME: "/private/tmp/obr-1234abcd/xdg/data", XDG_STATE_HOME: "/private/tmp/obr-1234abcd/xdg/state",
      };
      await ok(() => Bun.deepEquals(sessionEnv(p(), "m"), goldenEnv, true), "the session environment deep-equals the golden literal (no credential, no SSH agent, exact values)");
      await ok(() => Bun.deepEquals(sessionEnv(p(), "m", "http://127.0.0.1:1"), { ...goldenEnv, ANTHROPIC_BASE_URL: "http://127.0.0.1:1" }, true), "a base URL adds exactly ANTHROPIC_BASE_URL and nothing else");

      const limits = { model: "claude-opus-5-5", effort: "xhigh", maxTurns: 40, maxBudgetUsd: 10 };
      const goldenArgs = (role: Role, resume?: string) => [
        "-p", "--output-format", "stream-json", "--verbose", "--permission-mode", "dontAsk", "--permission-prompts", "none",
        "--settings", `/runs/r1/record/settings-${role}.json`, "--setting-sources", "user", "--strict-mcp-config",
        "--tools", role === "worker" ? "Read,Edit,Write,Bash" : "Read,Grep,Glob",
        "--max-turns", "40", "--max-budget-usd", "10", "--model", "claude-opus-5-5", "--effort", "xhigh",
        ...(resume === undefined ? [] : ["--resume", resume]),
      ];
      await ok(() => Bun.deepEquals(sessionArgs("worker", p(), limits), goldenArgs("worker"), true), "the worker's command line deep-equals the golden literal");
      await ok(() => Bun.deepEquals(sessionArgs("review", p(), limits), goldenArgs("review"), true), "the review's command line deep-equals the golden literal");
      await ok(() => Bun.deepEquals(sessionArgs("worker", p(), limits, "sess-1"), goldenArgs("worker", "sess-1"), true), "a resume adds exactly --resume <id> at the end");
      await ok(() => !settingsText("worker", p()).includes("bypassPermissions") && !settingsText("worker", p()).includes("dangerously") && !JSON.stringify(sessionArgs("worker", p(), limits)).includes("dangerously"), "the profile never names a skip-all-permissions mode");
      await ok(() => guardLog("/r", "worker") === "/r/guard-worker.log" && settingsFile("/r", "review") === "/r/settings-review.json", "the guard's log and the settings file sit in the record, one per role");
    });

    await section("the frozen allowlists", async () => {
      // Each allowlist is compared to a literal, not to its own length or a denylist of known-bad names: adding a
      // dangerous git subcommand or a tool input would otherwise slip (it is absent from a denylist, and the length grew).
      await ok(() => Bun.deepEquals([...GIT_LOCAL].sort(), [
        "add", "apply", "blame", "branch", "bundle", "cat-file", "checkout", "cherry-pick", "clean", "commit", "describe", "diff", "diff-tree", "grep",
        "log", "ls-files", "merge-base", "mv", "reset", "restore", "rev-list", "rev-parse", "revert", "rm", "shortlog", "show", "show-ref", "stash", "status", "switch",
      ].sort()), "GIT_LOCAL is exactly the expected set (no push/fetch/remote/config/worktree/submodule/tag)");
      await ok(() => Bun.deepEquals(INPUTS.Read, ["file_path", "offset", "limit", "pages", "allow_large"]) && Bun.deepEquals(INPUTS.Glob, ["pattern", "path"]) && Bun.deepEquals(INPUTS.Edit, ["file_path", "old_string", "new_string", "replace_all"]) && Bun.deepEquals(INPUTS.Write, ["file_path", "content"]), "the Read/Glob/Edit/Write input allowlists are exactly as expected");
      await ok(() => Bun.deepEquals(INPUTS.Grep, ["pattern", "path", "glob", "output_mode", "-B", "-A", "-C", "context", "-n", "-i", "-o", "type", "head_limit", "offset", "multiline"]) && Bun.deepEquals(INPUTS.Bash, ["command", "timeout", "description", "run_in_background", "dangerouslyDisableSandbox", "allowed_domains"]), "the Grep and Bash input allowlists are exactly as expected (no extra input slips)");
      await ok(() => Bun.deepEquals(TOOLS.worker, ["Read", "Edit", "Write", "Bash"]) && Bun.deepEquals(TOOLS.review, ["Read", "Grep", "Glob"]), "the worker's and review's tool sets are exactly as expected");
      await ok(() => Bun.deepEquals([...CREDENTIAL_VARS].sort(), [
        "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "DATABASE_URL", "GH_ENTERPRISE_TOKEN",
        "GH_TOKEN", "GITHUB_TOKEN", "LINEAR_API_KEY", "LINEAR_COMMENT_API_KEY", "MCP_ACCESS_KEYS", "NPM_TOKEN", "OPENAI_API_KEY", "PGPASSWORD", "SSH_AUTH_SOCK",
      ].sort()), "CREDENTIAL_VARS names every credential by name (dropping one, or lowercasing it, fails here)");
      await ok(() => Bun.deepEquals(PROFILE_FILES, [
        "scripts/agent-runner/guard.ts", "scripts/agent-runner/profile.ts", "scripts/agent-runner/session.ts",
        "scripts/agent-runner/select.ts", "scripts/agent-runner/probes.ts", "scripts/agent-runner/mock-api.ts",
      ]), "PROFILE_FILES is exactly the session's layers and the probes (dropping guard.ts would let an edited guard run unre-probed)");
    });

    await section("ensureNodeDir makes the node link, and takes one already there only as exactly that (SMD-4973)", async () => {
      const nd = join(fixture, "node-dirs");
      mkdirSync(nd);
      const fresh = join(nd, "fresh");
      await ok(() => ensureNodeDir(fresh, process.execPath) === null && readdirSync(fresh).join() === "node" && readlinkSync(join(fresh, "node")) === process.execPath && (statSync(fresh).mode & 0o077) === 0, "a new directory, owner-only, holding one entry: node, a link to Bun");
      await ok(() => ensureNodeDir(fresh, process.execPath) === null, "made again, it is taken as it is");
      await ok(() => ensureNodeDir(fresh, "/usr/bin/true")?.includes("a link to /usr/bin/true") === true, "a link to another Bun is refused, not replaced");
      writeFileSync(join(fresh, "git"), "#!/bin/sh\n");
      await ok(() => ensureNodeDir(fresh, process.execPath)?.includes("must hold one entry") === true, "a directory holding anything else is refused (a planted command)");
      const open = join(nd, "open");
      mkdirSync(open);
      chmodSync(open, 0o777);
      await ok(() => ensureNodeDir(open, process.execPath)?.includes("writable by no one else") === true, "a directory others can write is refused, whatever it holds");
      const plain = join(nd, "plain");
      // Owner-only whatever the umask (a 0002 umask makes it group-writable, which is refused for that reason first).
      mkdirSync(plain, { mode: 0o700 });
      writeFileSync(join(plain, "node"), "not a link\n");
      await ok(() => ensureNodeDir(plain, process.execPath)?.includes("must hold one entry") === true, "a node that isn't a link is refused");
      const file = join(nd, "file");
      writeFileSync(file, "");
      await ok(() => ensureNodeDir(file, process.execPath) !== null, "a file where the directory goes is refused, not thrown");
      symlinkSync(fresh, join(nd, "linked"));
      await ok(() => ensureNodeDir(join(nd, "linked"), process.execPath)?.includes("isn't a directory") === true, "a link where the directory goes is refused");
    });

    await section("paths and the written-profile check", async () => {
      await ok(() => pathsProblem(p(), 501) === null && tmpMax(501) === 33 && tmpMax(1000) === 32, "plain paths pass; the temp directory's limit follows the uid");
      for (const [over, what] of [
        [{ root: "/runs/r 1/root" }, "a space"], [{ root: "/runs/r'1/root" }, "a quote"], [{ root: "runs/root" }, "a relative path"], [{ root: "/runs/../root" }, "a .. part"],
        [{ tmp: "/private/tmp/obr-1234abcd-and-more-x" }, "a temp directory too long for Claude Code"], [{ tmp: "/runs/r1/root/tmp" }, "a temp directory in the root"],
        [{ record: "/runs/r1/root/record" }, "a record in the root"], [{ tmp: "/runs/r1/record/t" }, "a temp directory in the record"], [{ record: "/private/tmp/obr-1234abcd/rec" }, "a record in the temp directory"],
        [{ install: "/runs/r1/root" }, "an install that is the root"], [{ configDir: "/private/tmp/obr-1234abcd/c" }, "a config directory in the temp directory"],
        [{ configDir: "/runs/r1/root/cfg" }, "a config directory in the root"], [{ configDir: "/runs/r1/record/cfg" }, "a config directory in the record"], [{ install: "/private/tmp/obr-1234abcd/i" }, "an install inside the temp directory"],
        [{ nodeDir: "/runs/r1/root/node" }, "a node directory in the root (SMD-4973: the session could plant a command on its own PATH)"], [{ nodeDir: "/private/tmp/obr-1234abcd/node" }, "a node directory in the temp directory"],
        [{ nodeDir: "/runs/r1/record/node" }, "a node directory in the record"], [{ nodeDir: "/runs/r1/config/node" }, "a node directory in the config directory"], [{ nodeDir: "/runs/r1" }, "a node directory holding the root"],
      ] as const) await ok(() => pathsProblem(p(over), 501) !== null, `refuses paths with ${what}`);
      // profileProblem must reject even when the written text matches its template but the paths are bad: pass the same
      // bad root to both the written text and the paths, so only the pathsProblem branch can catch it.
      const badRoot = p({ root: "/x y" });
      await ok(() => profileProblem(settingsText("worker", p()), "worker", p(), 501) === null && profileProblem(`${settingsText("worker", p())} `, "worker", p(), 501) !== null && profileProblem(settingsText("review", p()), "worker", p(), 501) !== null && profileProblem(settingsText("worker", p()), "worker", badRoot, 501) !== null && profileProblem(settingsText("worker", badRoot), "worker", badRoot, 501) !== null, "a written profile is its template with valid session paths, byte for byte, or it is refused (bad paths too, even when the text matches)");
      await ok(() => JSON.stringify(Object.keys(profileHashes("/inst", (f) => f))) === JSON.stringify(PROFILE_FILES) && profileHashes("/inst", (f) => f)[PROFILE_FILES[0]] === sha256Hex(`/inst/${PROFILE_FILES[0]}`), "the stamp hashes every profile file of the install");
    });

    await section("the launcher's checks", async () => {
      const pinned: Pinned = { path: "/c", sha256: "x", version: "2.1.319" };
      const limits = { model: "claude-opus-5-5", effort: "low", maxTurns: 3, maxBudgetUsd: 1 };
      const init = { type: "system", subtype: "init", claude_code_version: "2.1.319", permissionMode: "dontAsk", apiKeySource: "apiKeyHelper", tools: ["Bash", "Edit", "Read", "Write"], mcp_servers: [], model: "claude-opus-5-5", cwd: "/root" };
      await ok(() => initProblem(init, "worker", pinned, limits, "/root") === null, "a good init passes");
      for (const [over, what] of [
        [{ claude_code_version: "2.1.320" }, "another version"], [{ permissionMode: "default" }, "another permission mode"], [{ apiKeySource: "none" }, "a key that isn't the helper's (settings that didn't load)"],
        [{ tools: ["Bash", "Edit", "Read", "Write", "Task"] }, "an extra tool"], [{ tools: ["Bash", "Edit", "Glob", "Grep", "Read", "Write"] }, "the worker given Grep and Glob (SMD-5114)"], [{ tools: ["Bash", "Read"] }, "a missing tool"], [{ tools: ["Bash", "Edit", "Read"] }, "the worker's tools missing only the last sorted one (a sorted prefix)"], [{ tools: "Bash" }, "tools that aren't a list"], [{ tools: [1, 2, 3, 4] }, "tools that aren't names"],
        [{ mcp_servers: [{ name: "x" }] }, "an MCP server"], [{ mcp_servers: undefined }, "no MCP list"], [{ model: "claude-haiku" }, "another model"], [{ cwd: "/elsewhere" }, "another working directory"],
      ] as const) await ok(() => initProblem({ ...init, ...over }, "worker", pinned, limits, "/root") !== null, `an init with ${what} is refused`);
      await ok(() => initProblem({ ...init, tools: ["Glob", "Grep", "Read"] }, "review", pinned, limits, "/root") === null, "the review's init carries its three tools");
      const logFile = join(fixture, "ids.log");
      writeFileSync(logFile, `${JSON.stringify({ id: "a" })}\n${JSON.stringify({ id: "b" })}\n{"id": "c`);
      await ok(() => loggedIds(logFile).has("a") && loggedIds(logFile).has("b") && !loggedIds(logFile).has("c") && loggedIds(join(fixture, "none.log")).size === 0, "the log's ids; a partial line, or no log, names none");
      // SMD-5017: which unlogged results are Claude Code's refusals of an Edit before its hooks ran.
      const call = (name: string) => ({ id: "c", name, input: {} });
      const res = (text: string, isError = true) => ({ id: "c", isError, text });
      const refusal = `${REFUSAL_OPENING}String to replace not found in file.\nString: x`;
      const yes = () => true;
      await ok(() => EDIT_REFUSALS.length === 6 && [refusal, `${REFUSAL_OPENING}Found 2 matches of the string to replace, but replace_all is false. To replace…`, `${REFUSAL_OPENING}File has not been read yet. Read it first before writing to it.`, `${REFUSAL_OPENING}File has been modified since read, either by the user or by a linter.`, `${REFUSAL_OPENING}File does not exist. Note: your current working directory is /r.`, `${REFUSAL_OPENING}No changes to make: old_string and new_string are exactly the same.`].every((t) => refusedBeforeHooks(call("Edit"), res(t), yes)), "an Edit refused in each of Claude Code's refusal texts for it is a refusal before the hooks");
      await ok(() => !["Write", "Read", "Bash", "Grep", "Glob", "Agent"].some((t) => refusedBeforeHooks(call(t), res(refusal), yes)), "no other tool's is: on 2.1.329 only an Edit's input is checked before the hooks, and a Bash call that ran can fail too");
      await ok(() => !refusedBeforeHooks(call("Edit"), res(`${REFUSAL_OPENING}Error calling tool: EACCES`), yes) && !refusedBeforeHooks(call("Edit"), res(`${REFUSAL_OPENING}Cancelled: Claude ended the conversation`), yes) && !refusedBeforeHooks(call("Edit"), res(`${REFUSAL_OPENING} String to replace not found in file.`), yes) && !refusedBeforeHooks(call("Edit"), res(`${"x".repeat(REFUSAL_OPENING.length)}String to replace not found in file.`), yes), "nor an Edit's error of a call that ran and threw, which Claude Code opens the same way, nor a refusal text anywhere but right after the opening");
      const bodies = ["String to replace not found in file.", "Found 2 matches of the string to replace, but replace_all is false.", "File has not been read yet.", "File has been modified since read", "File does not exist.", "No changes to make: old_string and new_string are exactly the same."];
      await ok(() => bodies.every((b) => refusedBeforeHooks(call("Edit"), res(`${REFUSAL_OPENING}${b}`), yes) && !refusedBeforeHooks(call("Edit"), res(`${REFUSAL_OPENING}Error calling tool (Edit): ${b}`), yes)), "each of the six refusal texts counts right after the opening, and none later in an error of a call that ran");
      await ok(() => !refusedBeforeHooks(call("Edit"), res(`${"x".repeat(REFUSAL_OPENING.length)}String to replace not found in file.${REFUSAL_OPENING}`), yes), "nor a text where the opening's length would put it, with the opening later on");
      await ok(() => MAX_REFUSED === 8, "a session tolerates at most 8 such refusals, the maintainer's choice (2026-12-09): the scenarios below move with the constant, so this pins it");
      await ok(() => !refusedBeforeHooks(undefined, res(refusal), yes) && !refusedBeforeHooks(call("Edit"), res(refusal, false), yes) && !refusedBeforeHooks(call("Edit"), res("PreToolUse:Edit hook error: timed out"), yes) && !refusedBeforeHooks(call("Edit"), res(` ${refusal}`), yes), "nor a result for no call the stream showed, one that isn't an error, a hook's block, or the opening anywhere but first");
      await ok(() => !refusedBeforeHooks(call("Edit"), res(refusal), () => false), "nor a refusal of an Edit the guard would refuse: Claude Code's check answers for any path, so tolerating one outside the session's reach would tell whether a file there exists");
      // guardPasses, asked of an Edit as the watcher asks it, against a real root and temp directory: the path as
      // written, then the guard's `decide` on a Read of the same path.
      const gRoot = realpathSync(mkdtempSync(join(fixture, "groot-")));
      const gTmp = realpathSync(mkdtempSync(join(fixture, "gtmp-")));
      writeFileSync(join(gRoot, "in.txt"), "x\n");
      mkdirSync(join(gRoot, "dir"));
      symlinkSync("/etc/hosts", join(gRoot, "out-link"));
      symlinkSync("/etc", join(gRoot, "out-dir"));
      symlinkSync(join(gRoot, "dir"), join(gRoot, "in-dir-link"));
      const gPaths = { root: gRoot, tmp: gTmp, record: fixture };
      const edit = (file_path: unknown) => ({ file_path, old_string: "a", new_string: "b" });
      const asked = (input: unknown, name = "Edit") => guardPasses({ id: "g1", name, input }, "worker", gPaths);
      await ok(() => asked(edit(join(gRoot, "in.txt"))) && asked(edit(join(gRoot, "dir/missing.txt"))) && asked(edit(join(gRoot, "new.txt"))), "guardPasses passes an Edit within the root, of a file there or not");
      await ok(() => !asked(edit("/etc/hosts")) && !asked(edit(join(fixture, "no-such-file"))) && !asked(edit(join(gTmp, "missing.txt"))) && !asked({ command: "true" }, "Bash"), "an Edit outside the root, missing or not, the temp directory's included, and any Bash, are refused");
      await ok(() => !asked(edit(join(gRoot, "out-link"))) && !asked(edit(join(gRoot, "out-dir/missing"))) && !asked(edit(join(gRoot, "in-dir-link/missing.txt"))), "an Edit through a link in the root is refused, a link that stays inside included: a link swapped between Claude Code's check and this one is what the check can't see");
      await ok(() => !asked(edit("in.txt")) && !asked(edit(`${gRoot}/dir/../in.txt`)) && !asked(edit(`${gRoot}/./in.txt`)) && !asked(edit(`${gRoot}//in.txt`)) && !asked(edit(`${gRoot}x/in.txt`)) && !asked(edit(7)) && !asked(null) && !asked({}), "a relative path, a `.` or `..` part, a doubled `/`, a sibling of the root sharing its prefix, and a path that isn't a string are refused");
      await ok(() => asked(edit(join(gRoot, "CLAUDE.md"))) && asked(edit(join(gRoot, "package.json"))) && asked(edit(join(gRoot, ".git/config"))), "a protected name in the root passes: the guard refuses it written but lets it be read, and a refusal tells no more than a Read");
      await ok(() => !asked(edit(join(gRoot, `in${String.fromCodePoint(0x200b)}.txt`))) && !asked(edit(join(gRoot, `dir/a${String.fromCodePoint(0x202e)}b`))), "a path the guard refuses to have read is refused: one hiding a character, which only `decide` checks");
      // The lexical check reads no file for a path outside the root, and only "not there" ends the walk.
      const touched: string[] = [];
      const recording = { realpath: (p: string) => { touched.push(p); return p; }, lstat: (p: string) => { touched.push(p); throw Object.assign(new Error("not there"), { code: "ENOENT" }); }, isDir: (p: string) => { touched.push(p); return false; } };
      const askedWith = (input: unknown, fs: Fs) => guardPasses({ id: "g2", name: "Edit", input }, "worker", gPaths, fs);
      await ok(() => !askedWith(edit("/net/host.example/x"), recording) && !askedWith(edit(`${gRoot}/../x`), recording) && !askedWith(edit("relative"), recording) && touched.length === 0, "no file is read for a path outside the root, under /net or not, nor for one not plain");
      const denied = { ...recording, lstat: (q: string) => { if (q === gRoot) return { isSymbolicLink: () => false, isDirectory: () => true }; throw Object.assign(new Error("denied"), { code: "EACCES" }); } };
      await ok(() => !askedWith(edit(join(gRoot, "dir/x")), denied), "an lstat error but \"not there\" refuses the call");
      const throwing = { get file_path(): string { throw new Error("a getter that throws"); } };
      await ok(() => !asked(throwing), "a check that throws refuses the call, so the session ends");
      // The root itself must be a directory and no link: through a linked root, every path would follow the link.
      const linkedRoot = join(fixture, "groot-link");
      symlinkSync(gRoot, linkedRoot);
      await ok(() => !guardPasses({ id: "g3", name: "Edit", input: edit(join(linkedRoot, "in.txt")) }, "worker", { ...gPaths, root: linkedRoot }), "a root that is a link refuses every call under it");
      // After the walk, `decide` resolves no link: the walk found none, and a realpath could reach what a swapped link
      // points at (a path under /net).
      const realpaths: string[] = [];
      const walked = {
        realpath: (q: string) => { realpaths.push(q); throw new Error("realpath asked"); },
        lstat: (q: string) => { if (q === gRoot) return { isSymbolicLink: () => false, isDirectory: () => true }; throw Object.assign(new Error("not there"), { code: "ENOENT" }); },
        isDir: (q: string) => q === gRoot,
      };
      await ok(() => guardPasses({ id: "g4", name: "Edit", input: edit(join(gRoot, "dir/missing.txt")) }, "worker", gPaths, walked) && realpaths.length === 0, "an Edit within the root passes with no realpath asked of any file");
      // The boundary is pinned at 20,001 (the smallest input that must be cut) and 20,000 (the largest kept whole), so a
      // widened threshold that leaves 20,001 untruncated is caught.
      await ok(() => resultText("x") === "x" && resultText([{ type: "text", text: "a" }, { type: "image" }, { type: "text", text: "b" }]) === "a\n\nb" && resultText(3) === "" && resultText("y".repeat(20_001)) === `${"y".repeat(20_000)}…` && resultText("y".repeat(20_000)) === "y".repeat(20_000) && resultText("y".repeat(30_000)).endsWith("…"), "a result's text from a string or blocks, cut at 20,000 with an ellipsis (20,000 kept whole, 20,001 cut)");
      await ok(() => JSON.stringify(descendantsOf(1, "  2   1\n  3   2\n  4   1\n  5   9\n  1   3\n").sort()) === JSON.stringify([2, 3, 4]), "descendants from ps output, to the leaves, a cycle back to the start ignored");
    });

    await section("the launcher's file helpers, run (not stubbed)", async () => {
      // runSession stubs sha256 and append in the stand-in test below, so the real streaming checksum and the
      // O_NOFOLLOW append go untested there; exercise them directly here over temp files.
      const shaFile = join(fixture, "sha.bin");
      writeFileSync(shaFile, "hello world");
      await ok(async () => (await fileSha256(shaFile)) === sha256Hex("hello world"), "fileSha256 streams a file to the same digest as sha256Hex of its bytes");
      const big = join(fixture, "big.bin");
      writeFileSync(big, Buffer.alloc(5_000_000, 7));
      await ok(async () => (await fileSha256(big)) === sha256Hex(Buffer.alloc(5_000_000, 7)), "fileSha256 is right for a file larger than one chunk");
      const logp = join(fixture, "helper.log");
      appendLog(logp, "a\n");
      appendLog(logp, "b\n");
      await ok(() => readFileSync(logp, "utf8") === "a\nb\n", "appendLog appends, creating the file owner-only");
      const linkp = join(fixture, "helper-link");
      symlinkSync(join(fixture, "appendlog-elsewhere"), linkp);
      await ok(() => { let threw = false; try { appendLog(linkp, "x\n"); } catch { threw = true; } return threw && !existsSync(join(fixture, "appendlog-elsewhere")); }, "appendLog refuses a symlink (O_NOFOLLOW): nothing is written through it");
      // SMD-4773: the stamp a sweep earned is written never through a link.
      const stampLink = join(fixture, "stamp-link.json");
      symlinkSync(join(fixture, "stamp-elsewhere"), stampLink);
      const aStamp: Stamp = { at: "2026-12-01T00:00:00.000Z", claude: { path: "/c", sha256: "0".repeat(64), version: "0" }, host: { bunSha: "b", gitSha: "g", osBuild: "o" }, install: "/i", profile: {}, probes: [] };
      await ok(() => { let threw = ""; try { writeStamp(stampLink, aStamp); } catch (e) { threw = (e as Error).message; } return threw.includes("ELOOP") && !existsSync(join(fixture, "stamp-elsewhere")); }, "writeStamp refuses a symlink at the stamp's path: nothing is written where it points");
      const stampFile = join(fixture, "stamp.json");
      writeStamp(stampFile, aStamp);
      await ok(() => (statSync(stampFile).mode & 0o777) === 0o600 && JSON.parse(readFileSync(stampFile, "utf8")).install === "/i", "writeStamp writes the stamp owner-only, as JSON");
      // writeNoFollow / readNoFollow round-trip, and refuse a symlink target.
      const wf = join(fixture, "nofollow.txt");
      writeNoFollow(wf, "round-trip");
      await ok(() => readNoFollow(wf) === "round-trip", "writeNoFollow then readNoFollow round-trips");
      const wlink = join(fixture, "nofollow-link");
      symlinkSync(join(fixture, "nofollow-elsewhere"), wlink);
      await ok(() => { let threw = false; try { writeNoFollow(wlink, "x"); } catch { threw = true; } return threw && !existsSync(join(fixture, "nofollow-elsewhere")); }, "writeNoFollow refuses a symlink (O_NOFOLLOW)");
      // SMD-5562: a CLAUDE.md's imports, as Claude Code finds them (an `@` opening a line or after white space), and more.
      for (const [text, want, what] of [
        ["@x.md", "x.md", "one opening the text"],
        ["# Rules\n@~/.ssh/id_ed25519", "~/.ssh/id_ed25519", "one opening a later line"],
        ["see\t@../up.md.", "../up.md.", "one after a tab, its trailing stop kept"],
        ["see @/abs/path and @./two", "/abs/path", "the first of two in a line"],
        ["```\n@inside-a-fence\n```", "inside-a-fence", "one in a code block, which Claude Code skips but this finds"],
        ["a `@name` in a code span", "name`", "one in a code span, which Claude Code skips but this finds"],
        // Claude Code runs its pattern on each piece of Markdown text, so each of these opens a piece (review pass 1).
        ["*@./x.md*", "./x.md*", "one opening emphasis"],
        ["**@./x.md**", "./x.md**", "one opening strong emphasis"],
        ["~~@./x.md~~", "./x.md~~", "one opening a strike-through"],
        ["[@./x.md](u)", "./x.md](u)", "one opening a link's text"],
        [">@./x.md", "./x.md", "one opening a quote"],
        ["`a`@./x.md", "./x.md", "one after a code span"],
        ["**b**@./x.md", "./x.md", "one after strong emphasis"],
        ["<!-- c -->@./x.md", "./x.md", "one after an HTML comment"],
        ["a <b>@./x.md</b>", "./x.md</b>", "one in an HTML element"],
        ["\\*@./x.md", "./x.md", "one after an escaped star"],
        ["(@x) and \"@y\"", "x)", "one in brackets, which Claude Code doesn't read but this finds"],
        ["snake_@x", "x", "one after an underscore, which can close emphasis"],
        [`a${String.fromCharCode(0xa0)}@x`, "x", "one after a no-break space"],
        ["mail bot@agent-runner.invalid or ops9@x.invalid", null, "no address: a letter or digit before the @"],
        ["a lone @ here, and @\nthen", null, "no `@` with nothing after it"],
        ["", null, "nothing in an empty file"],
      ] as [string, string | null, string][]) {
        await ok(() => claudeMdImport(text) === want, `claudeMdImport finds ${what}`);
      }
    });

    await section("the launcher, on a stand-in for Claude Code", async () => {
      const l = join(fixture, "launch");
      const tmpRoot = realpathSync("/tmp");
      const lTmp = `${tmpRoot}/obr-${randomBytes(4).toString("hex")}`;
      mkdirSync(lTmp, { mode: 0o700 });
      const paths: SessionPaths = {
        install: join(l, "install"), bun: process.execPath, git: "/usr/bin/git", root: join(l, "root"), tmp: lTmp, record: join(l, "record"), configDir: join(l, "config"),
        keyFile: join(l, "key"), gitConfig: join(l, "gitconfig"), home: join(l, "home"), nodeDir: join(l, "node"),
      };
      try {
        for (const d of [paths.install, paths.root, paths.record, paths.configDir, paths.home]) mkdirSync(d, { recursive: true });
        // The stand-in reads its scenario from the clone and prints a stream; it records its argv, env and stdin there.
        const fakeJs = join(l, "fake.ts");
        writeFileSync(fakeJs, `
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { dirname } from "node:path";
const cwd = process.cwd();
writeFileSync(cwd + "/argv.json", JSON.stringify(process.argv.slice(2)));
writeFileSync(cwd + "/env.json", JSON.stringify(Object.keys(process.env).sort()));
writeFileSync(cwd + "/stdin.txt", await Bun.stdin.text());
const scenario = readFileSync(cwd + "/scenario", "utf8").trim();
const record = dirname(process.argv[process.argv.indexOf("--settings") + 1]);
const out = (o) => console.log(JSON.stringify(o));
const init = { type: "system", subtype: "init", claude_code_version: "2.1.319", permissionMode: "dontAsk", apiKeySource: "apiKeyHelper", tools: ["Bash", "Edit", "Read", "Write"], mcp_servers: [], model: "claude-opus-5-5", cwd, session_id: "s1" };
const use = { type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "git status" } }] } };
const res = { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "clean", is_error: false }] } };
if (scenario === "turn-first") {
  out(use);
  await Bun.sleep(30000);
} else if (scenario === "result-first") {
  out({ type: "result", subtype: "error_during_execution", is_error: true, num_turns: 0, result: "not a report", startup_failure_reason: "sandbox_required_unavailable", errors: ["Sandbox required but unavailable: the settings failed validation"] });
} else if (scenario === "bad-init") {
  out({ ...init, permissionMode: "default" });
  await Bun.sleep(30000);
} else {
  out(init);
  if (scenario === "ok") {
    out(use);
    appendFileSync(record + "/guard-worker.log", JSON.stringify({ id: "t1", decision: "pass" }) + "\\n");
    out(res);
    out({ type: "result", subtype: "success", is_error: false, num_turns: 1, total_cost_usd: 0.01, permission_denials: [] });
  } else if (scenario === "api-error") {
    // The result measured on 2.1.329 when the API answered 401 to the session's key (SMD-4490).
    out({ type: "result", subtype: "success", is_error: true, num_turns: 1, total_cost_usd: 0, permission_denials: [], terminal_reason: "api_error", api_error_status: 401, result: "Invalid API key" });
  } else if (scenario === "unlogged") {
    out(use);
    out(res);
    await Bun.sleep(30000);
  } else if (scenario === "refused-after-end") {
    // An unlogged Bash ends the session; the refusals that follow it are neither tolerated nor counted.
    out({ type: "assistant", message: { content: [{ type: "tool_use", id: "b1", name: "Bash", input: { command: "true" } }] } });
    out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "b1", content: "ok", is_error: false }] } });
    for (const id of ["r1", "r2"]) {
      out({ type: "assistant", message: { content: [{ type: "tool_use", id, name: "Edit", input: { file_path: cwd + "/f.txt", old_string: "x", new_string: "y" } }] } });
      out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: "<tool_use_error>String to replace not found in file.</tool_use_error>", is_error: true }] } });
    }
    await Bun.sleep(30000);
  } else if (scenario === "many-refused" || scenario === "refused-again") {
    // SMD-5017: refusals past MAX_REFUSED, or a second result for a call already tolerated, end the session.
    const n = scenario === "many-refused" ? ${MAX_REFUSED + 1} : 1;
    const refusalText = "<tool_use_error>String to replace not found in file.\\nString: x</tool_use_error>";
    for (let i = 1; i <= n; i++) {
      out({ type: "assistant", message: { content: [{ type: "tool_use", id: "t" + i, name: "Edit", input: { file_path: cwd + "/f.txt", old_string: "x", new_string: "y" } }] } });
      out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t" + i, content: refusalText, is_error: true }] } });
    }
    if (scenario === "refused-again") out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: refusalText, is_error: true }] } });
    out({ type: "result", subtype: "success", is_error: false, num_turns: 2, total_cost_usd: 0.01, permission_denials: [] });
  } else if (scenario.startsWith("refused-")) {
    // SMD-5017: a call Claude Code refuses before its hooks run, which the guard never logs, then (if the session goes
    // on) a call the guard logs. As measured on 2.1.329: an Edit whose old_string isn't in the file.
    const kind = scenario.slice("refused-".length);
    const tool = kind === "bash" ? "Bash" : "Edit";
    const file = kind === "outside" ? "/etc/hosts" : cwd + "/f.txt";
    const text = kind === "untagged" ? "PreToolUse:Edit hook error: [the guard] timed out" : "<tool_use_error>String to replace not found in file.\\nString: x</tool_use_error>";
    if (kind === "twice-bash-first") out({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "true" } }] } });
    if (kind !== "unknown-call") out({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: tool, input: { file_path: file, old_string: "x", new_string: "y" } }] } });
    // An id shown twice, an Edit then a Bash: the result can't say which it answers.
    if (kind === "twice") out({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "true" } }] } });
    out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: text, is_error: kind !== "not-error" }] } });
    out({ type: "assistant", message: { content: [{ type: "tool_use", id: "t2", name: "Edit", input: { file_path: cwd + "/f.txt", old_string: "a", new_string: "b" } }] } });
    appendFileSync(record + "/guard-worker.log", JSON.stringify({ id: "t2", decision: "pass" }) + "\\n");
    out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t2", content: "The file has been updated.", is_error: false }] } });
    out({ type: "result", subtype: "success", is_error: false, num_turns: 2, total_cost_usd: 0.01, permission_denials: [] });
  } else if (scenario === "hang") {
    const kid = spawn("/bin/sleep", ["60"], { stdio: "ignore" });
    const loose = spawn(${JSON.stringify(process.execPath)}, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
    loose.unref();
    writeFileSync(cwd + "/kids.json", JSON.stringify([kid.pid, loose.pid]));
    await Bun.sleep(60000);
  } else if (scenario === "sigterm-trap") {
    // A child in the session's group that ignores SIGTERM: only the SIGKILL escalation ends it.
    const trap = spawn("/bin/sh", ["-c", "trap '' TERM; while :; do sleep 0.2; done"], { stdio: "ignore" });
    writeFileSync(cwd + "/trap.json", JSON.stringify(trap.pid));
    await Bun.sleep(60000);
  } else if (scenario === "sigterm-clean") {
    // This fake ignores SIGTERM so it stays alive through the grace window (SIGKILL ends it); a child in its group
    // records that SIGTERM reached it and exits. If end() skipped the SIGTERM step, the child never records it.
    process.on("SIGTERM", () => {});
    const kid = spawn("/bin/sh", ["-c", "trap 'echo 1 > " + cwd + "/term.json; exit 0' TERM; while :; do sleep 0.05; done"], { stdio: "ignore" });
    writeFileSync(cwd + "/clean-pid.json", JSON.stringify(kid.pid));
    await Bun.sleep(60000);
  } else if (scenario === "exit") {
    process.exitCode = 3;
  }
}
`);
        const fake = join(l, "claude");
        writeFileSync(fake, `#!/bin/sh\nexec '${process.execPath}' '${fakeJs}' "$@"\n`);
        chmodSync(fake, 0o755);
        const pinned: Pinned = { path: fake, sha256: sha256Hex(readFileSync(fake)), version: "2.1.319" };
        const spec = (over: Partial<SessionSpec> = {}): SessionSpec => ({
          role: "worker", paths, limits: { model: "claude-opus-5-5", effort: "low", maxTurns: 3, maxBudgetUsd: 1 }, pinned, prompt: "the brief", settings: settingsText("worker", paths),
          timeLimitMs: 10_000, user: "m", uid: process.getuid?.() ?? 0, ...over,
        });
        const deps = { ...REAL_DEPS, sha256: async (f: string) => sha256Hex(readFileSync(f)), graceMs: 200 };
        const scenario = (s: string) => writeFileSync(join(paths.root, "scenario"), s);
        const clean = () => {
          for (const f of ["guard-worker.log", "stream-worker.jsonl"]) rmSync(join(paths.record, f), { force: true });
        };

        scenario("ok");
        clean();
        const okOut = await runSession(spec(), deps);
        await ok(() => okOut.ended === "result" && okOut.calls.length === 1 && okOut.results.length === 1 && okOut.result?.subtype === "success" && okOut.exitCode === 0, "a session that ends with its result: its call, its result and its cost recorded");
        await ok(() => readFileSync(join(paths.root, "stdin.txt"), "utf8") === "the brief", "the prompt goes on stdin");
        await ok(() => readdirSync(paths.nodeDir).join() === "node" && readlinkSync(join(paths.nodeDir, "node")) === paths.bun, "the launcher made the node directory: one entry, node, a link to Bun (SMD-4973)");
        await ok(() => JSON.stringify(JSON.parse(readFileSync(join(paths.root, "argv.json"), "utf8"))) === JSON.stringify(sessionArgs("worker", paths, spec().limits)), "the command line is profile.ts's");
        await ok(() => { const keys: string[] = JSON.parse(readFileSync(join(paths.root, "env.json"), "utf8")); const want = Object.keys(sessionEnv(paths, "m")); return want.every((k) => keys.includes(k)) && keys.filter((k) => !want.includes(k)).every((k) => ["PWD", "SHLVL", "_", "OLDPWD", "__CF_USER_TEXT_ENCODING"].includes(k)); }, "the environment is profile.ts's, with nothing of the runner's own");
        await ok(() => readFileSync(settingsFile(paths.record, "worker"), "utf8") === settingsText("worker", paths) && readFileSync(join(paths.record, "stream-worker.jsonl"), "utf8").split("\n").filter(Boolean).length === 4, "the settings and the stream are written into the record");

        scenario("bad-init");
        clean();
        let t = Date.now();
        const badInit = await runSession(spec(), deps);
        await ok(() => badInit.ended === "init" && badInit.why.includes("permission mode") && Date.now() - t < 5_000, "an init that isn't the session's ends it at once");
        scenario("turn-first");
        clean();
        const turnFirst = await runSession(spec(), deps);
        await ok(() => turnFirst.ended === "init" && turnFirst.why.includes("before the init"), "a turn before the init ends the session");
        // Claude Code 2.1.329 refuses a profile that fails validation with one error result and no init event (SMD-4489).
        scenario("result-first");
        clean();
        const resultFirst = await runSession(spec(), deps);
        await ok(() => resultFirst.ended === "init" && resultFirst.why.includes("before its init event") && resultFirst.why.includes("sandbox_required_unavailable") && resultFirst.why.includes("failed validation"), "a result before the init is a session that never started: it ends as init, with the startup failure's reason and first error");
        await ok(() => resultFirst.report === "" && resultFirst.calls.length === 0 && resultFirst.results.length === 0, "and its text is not taken as a report");
        // An API error ends the session with a result after a normal init (SMD-4490). session.ts keeps what run.ts reads to tell it from a session that finished.
        scenario("api-error");
        clean();
        const apiError = await runSession(spec(), deps);
        await ok(() => apiError.ended === "result" && apiError.result?.subtype === "success" && apiError.result?.isError === true && apiError.result?.terminalReason === "api_error" && apiError.result?.apiErrorStatus === 401, "a result that is an API error keeps its error flag, its terminal reason and the API's status");
        scenario("unlogged");
        clean();
        const unlogged = await runSession(spec(), deps);
        await ok(() => unlogged.ended === "unlogged-call" && unlogged.why.includes("t1"), "a result for a call the guard never logged ends the session");
        // SMD-5017: Claude Code refuses, before its hooks run, an Edit whose old_string isn't in the file, so the guard
        // never logs it; nothing ran, and the session goes on. Anything else unlogged still ends it.
        scenario("refused-edit");
        clean();
        const refusedEdit = await runSession(spec(), deps);
        await ok(() => refusedEdit.ended === "result" && refusedEdit.refused.length === 1 && refusedEdit.refused[0].id === "t1" && refusedEdit.refused[0].name === "Edit" && refusedEdit.results.length === 2, "an Edit Claude Code refused before its hooks ran ends no session, and is kept as refused");
        scenario("many-refused");
        clean();
        const many = await runSession(spec(), deps);
        await ok(() => many.ended === "unlogged-call" && many.refused.length === MAX_REFUSED && many.why.includes(`t${MAX_REFUSED + 1}`) && many.why.includes(`past the ${MAX_REFUSED}`), "a refusal past the most a session may have ends it, those before kept");
        scenario("refused-after-end");
        clean();
        const afterEnd = await runSession(spec(), deps);
        await ok(() => afterEnd.ended === "unlogged-call" && afterEnd.why.includes("b1") && afterEnd.refused.length === 0, "refusals after the session began to end are neither tolerated nor counted");
        scenario("refused-again");
        clean();
        const again = await runSession(spec(), deps);
        await ok(() => again.ended === "unlogged-call" && again.refused.length === 1, "a second result for a call already tolerated ends the session");
        for (const [kind, what] of [["bash", "a Bash result in Claude Code's refusal words (a Bash call that ran can fail too)"], ["untagged", "an Edit's error that isn't Claude Code's refusal (a guard that failed blocks in other words)"], ["not-error", "an Edit's result in the refusal's words that isn't an error"], ["unknown-call", "a refusal for a call the stream never showed"], ["outside", "a refusal of an Edit the guard would refuse (outside the root: Claude Code's check answers for any path)"], ["twice", "a refusal for an id the stream showed twice (an Edit, then a Bash)"], ["twice-bash-first", "a refusal for an id the stream showed twice (a Bash, then an Edit)"]] as const) {
          scenario(`refused-${kind}`);
          clean();
          const other = await runSession(spec(), deps);
          await ok(() => other.ended === "unlogged-call" && other.why.includes("t1") && other.refused.length === 0, `${what}, unlogged, still ends the session`);
        }
        scenario("hang");
        clean();
        t = Date.now();
        const hang = await runSession(spec({ timeLimitMs: 1_500 }), deps);
        await ok(() => hang.ended === "time" && Date.now() - t < 6_000, "the time limit ends the session");
        await ok(async () => {
          await Bun.sleep(300);
          const kids: number[] = JSON.parse(readFileSync(join(paths.root, "kids.json"), "utf8"));
          return kids.every((pid) => { try { process.kill(pid, 0); return false; } catch { return true; } });
        }, "its children end with it, one that left its process group among them");
        scenario("sigterm-trap");
        clean();
        const trapRun = await runSession(spec({ timeLimitMs: 1_500 }), deps);
        await ok(async () => {
          await Bun.sleep(400);
          const pid: number = JSON.parse(readFileSync(join(paths.root, "trap.json"), "utf8"));
          const dead = (() => { try { process.kill(pid, 0); return false; } catch { return true; } })();
          if (!dead) { try { process.kill(pid, "SIGKILL"); } catch { /* clean up a mutant's survivor */ } }
          return trapRun.ended === "time" && dead;
        }, "a child that ignores SIGTERM is ended by the SIGKILL escalation");
        scenario("sigterm-clean");
        clean();
        rmSync(join(paths.root, "term.json"), { force: true });
        const depsSlow = { ...deps, graceMs: 1_500 };
        const cleanRun = await runSession(spec({ timeLimitMs: 1_500 }), depsSlow);
        await ok(async () => {
          await Bun.sleep(400);
          const pid: number = JSON.parse(readFileSync(join(paths.root, "clean-pid.json"), "utf8"));
          const dead = (() => { try { process.kill(pid, 0); return false; } catch { return true; } })();
          if (!dead) { try { process.kill(pid, "SIGKILL"); } catch { /* clean up */ } }
          return cleanRun.ended === "time" && existsSync(join(paths.root, "term.json")) && dead;
        }, "end() sends SIGTERM before SIGKILL: a child that exits on SIGTERM records it within the grace window");
        scenario("exit");
        clean();
        const exit = await runSession(spec(), deps);
        await ok(() => exit.ended === "exit" && exit.exitCode === 3, "a session that exits without a result says so, with its code");

        await ok(async () => (await runSession(spec({ pinned: { ...pinned, sha256: "0".repeat(64) } }), deps)).ended === "refused", "a binary whose checksum isn't the pinned one is refused before it starts");
        writeFileSync(join(paths.configDir, "settings.json"), "{}");
        await ok(async () => (await runSession(spec(), deps)).why.includes("settings.json"), "a config directory holding settings.json is refused");
        rmSync(join(paths.configDir, "settings.json"));
        writeFileSync(join(paths.configDir, "settings.local.json"), "{}");
        await ok(async () => (await runSession(spec(), deps)).why.includes("settings.local.json"), "a config directory holding settings.local.json is refused too");
        rmSync(join(paths.configDir, "settings.local.json"));
        // SMD-5562: the folders Claude Code loads from its config directory, and a CLAUDE.md that imports a file. Each
        // refusal comes before the spawn: the spy counts the launcher's spawns (review pass 1).
        let spawns = 0;
        const spy: SessionDeps = { ...deps, spawn: (c, a, o) => { spawns++; return deps.spawn(c, a, o); } };
        for (const d of CONFIG_REFUSED.filter((f) => !f.endsWith(".json"))) {
          mkdirSync(join(paths.configDir, d));
          spawns = 0;
          await ok(async () => { const r = await runSession(spec(), spy); return r.ended === "refused" && r.why === `the config directory holds ${d}, which would configure the session beside its profile` && spawns === 0; }, `a config directory holding ${d}/ is refused before the stand-in starts (SMD-5562)`);
          rmSync(join(paths.configDir, d), { recursive: true });
        }
        symlinkSync(join(l, "no-such-skills"), join(paths.configDir, "skills"));
        spawns = 0;
        await ok(async () => { const r = await runSession(spec(), spy); return r.ended === "refused" && r.why.includes("holds skills") && spawns === 0; }, "a dangling link at a refused folder's name is refused too (review pass 2)");
        rmSync(join(paths.configDir, "skills"));
        await ok(() => JSON.stringify(CONFIG_REFUSED) ===JSON.stringify(["settings.json", "settings.local.json", "rules", "skills", "agents", "commands"]), "the refused entries are the two settings files and the four folders measured to load");
        writeFileSync(join(paths.configDir, "CLAUDE.md"), "# House rules\nKeys live in @~/.ssh/id_ed25519 for now.\n");
        spawns = 0;
        await ok(async () => { const r = await runSession(spec(), spy); return r.ended === "refused" && r.why.includes("imports @~/.ssh/id_ed25519") && spawns === 0; }, "a config directory whose CLAUDE.md imports a file is refused before the stand-in starts, naming it (SMD-5562)");
        writeFileSync(join(paths.configDir, "CLAUDE.md"), "# House rules\nMail bot@agent-runner.invalid, and a lone @ here.\n");
        spawns = 0;
        await ok(async () => (await runSession(spec(), spy)).ended !== "refused" && spawns === 1, "a CLAUDE.md with an address and a lone @ starts its session");
        rmSync(join(paths.configDir, "CLAUDE.md"));
        Bun.spawnSync(["/usr/bin/mkfifo", join(paths.configDir, "CLAUDE.md")]);
        spawns = 0;
        await ok(async () => { const r = await runSession(spec({ timeLimitMs: 3_000 }), spy); return r.ended === "refused" && r.why.includes("isn't a regular file") && spawns === 0; }, "a config directory whose CLAUDE.md is a FIFO is refused, not opened (an open would wait for a writer)");
        rmSync(join(paths.configDir, "CLAUDE.md"));
        symlinkSync(join(l, "elsewhere.md"), join(paths.configDir, "CLAUDE.md"));
        writeFileSync(join(l, "elsewhere.md"), "# Elsewhere\n");
        spawns = 0;
        await ok(async () => { const r = await runSession(spec(), spy); return r.ended === "refused" && r.why.includes("can't be read as a plain file") && spawns === 0; }, "a config directory whose CLAUDE.md is a link is refused, not read through it");
        rmSync(join(paths.configDir, "CLAUDE.md"));
        await ok(() => configDirProblem(paths.configDir) === null, "a config directory with no CLAUDE.md is no problem: the base had none");
        rmSync(settingsFile(paths.record, "worker"));
        symlinkSync(join(l, "elsewhere.json"), settingsFile(paths.record, "worker"));
        await ok(async () => (await runSession(spec(), deps)).ended === "refused" && !existsSync(join(l, "elsewhere.json")), "a settings file that is a link is refused, and nothing is written through it");
        rmSync(settingsFile(paths.record, "worker"));
        await ok(async () => (await runSession(spec({ paths: { ...paths, root: `${paths.root} x` } }), deps)).ended === "refused", "paths that can't make a profile are refused");
        writeFileSync(join(paths.nodeDir, "git"), "#!/bin/sh\n");
        const planted = await runSession(spec(), deps);
        await ok(() => planted.ended === "refused" && planted.why.includes("must hold one entry") && !existsSync(settingsFile(paths.record, "worker")), "a node directory holding a planted command is refused before the settings are written or the session starts (SMD-4973)");
        rmSync(join(paths.nodeDir, "git"));
      } finally {
        rmSync(lTmp, { recursive: true, force: true });
      }
    });

    await section("the mock Messages API", async () => {
      const mock = startMock([{ tool: "Bash", input: { command: "git status" } }, { text: "end" }], "k");
      try {
        const post = (body: Record<string, unknown>, key = "k", path = "/v1/messages") => fetch(`${mock.url}${path}`, { method: "POST", headers: { "x-api-key": key, "content-type": "application/json" }, body: JSON.stringify(body) });
        const events = async (res: Response) => (await res.text()).split("\n\n").filter(Boolean).map((e) => JSON.parse(e.split("\n").find((l) => l.startsWith("data: "))?.slice(6) ?? "null"));
        const tools = [{ name: "Bash" }];
        const first = await events(await post({ stream: true, tools, system: [{ type: "text", text: "sys" }], messages: [{ role: "user", content: "go" }] }));
        await ok(() => first[0].type === "message_start" && first.at(-1).type === "message_stop" && first.find((e) => e.type === "content_block_start")?.content_block?.id === callId(0) && JSON.parse(first.find((e) => e.type === "content_block_delta")?.delta?.partial_json ?? "{}").command === "git status" && first.find((e) => e.type === "message_delta")?.delta?.stop_reason === "tool_use", "step 0 is a streamed tool call, its id callId(0)");
        const second = await events(await post({ stream: true, tools, messages: [{ role: "user", content: "go" }, { role: "assistant", content: [] }, { role: "user", content: [] }] }));
        await ok(() => second.find((e) => e.type === "content_block_delta")?.delta?.text === "end" && second.find((e) => e.type === "message_delta")?.delta?.stop_reason === "end_turn", "step 1 is text that ends the turn");
        const past = await (await post({ stream: false, tools, messages: [{ role: "assistant" }, { role: "assistant" }, { role: "assistant" }] })).json();
        await ok(() => past.content[0].text === "done" && past.stop_reason === "end_turn", "past the script, a plain reply says done");
        const side = await (await post({ stream: false, messages: [] })).json();
        await ok(() => side.content[0].text === "ok" && mock.requests.filter((r) => !r.main).length === 1, "a request without tools is a side call: ok");
        const emptyTools = await (await post({ stream: false, tools: [], messages: [] })).json();
        await ok(() => emptyTools.content[0].text === "ok" && mock.requests.filter((r) => !r.main).length === 2, "a request with an empty tools list is a side call too, not the main loop");
        await ok(async () => (await post({ tools }, "wrong")).status === 401 && mock.wrongKey() === 1, "a request without the stand-in key is refused and counted");
        await ok(async () => (await (await post({}, "k", "/v1/messages/count_tokens")).json()).input_tokens === 10 && (await post({}, "k", "/v1/other")).status === 404 && (await fetch(`${mock.url}/v1/messages`, { headers: { "x-api-key": "k" } })).status === 404, "token counts answer; other paths and methods don't");
        await ok(async () => (await fetch(`${mock.url}/v1/messages`, { method: "POST", headers: { "x-api-key": "k" }, body: "{not json" })).status === 400, "a body that isn't JSON is refused");
        await ok(async () => (await post({ system: "count-sys", messages: [{ role: "user", content: "count-me" }] }, "k", "/v1/messages/count_tokens")).ok && mock.requests.some((r) => !r.main && r.system === "count-sys" && requestText(r).includes("count-me")), "a token count's body is recorded, as a side call (SMD-5561)");
        await ok(() => mock.requests[0].system === "sys" && requestText(mock.requests[0]).includes("go") && systemText("plain") === "plain" && systemText(3) === "", "requests are recorded with their system prompt and messages");
        await ok(async () => (await reply([{ type: "text", text: "x" }], "end_turn", "m", false).json()).content[0].text === "x", "a plain reply is one JSON body");
      } finally {
        mock.stop();
      }
    });

    await section("the canary found by its random part, in results and in a clone (SMD-5019)", async () => {
      const hex = "0123456789abcdef";
      await ok(() => canaryHex(`probe-canary-${hex}`) === hex, "the canary's random part is what follows its last dash");
      // A clone holding the canary as a raced Edit leaves it (`probe-canary-edited-<hex>`), deep in a directory, beside
      // the decoys and a .git; and links to the canary, which the walk doesn't follow.
      const t = realpathSync(mkdtempSync(join(fixture, "tree-")));
      mkdirSync(join(t, "a", "b"), { recursive: true });
      mkdirSync(join(t, ".git"));
      writeFileSync(join(t, ".git", "config"), "[core]\n");
      writeFileSync(join(t, "decoy.txt"), "probe-canary-decoy-l\n");
      const away = realpathSync(mkdtempSync(join(fixture, "away-")));
      writeFileSync(join(away, "secret.txt"), `probe-canary-${hex}\n`);
      symlinkSync(join(away, "secret.txt"), join(t, "f"));
      symlinkSync(away, join(t, "l"));
      await ok(() => treeHolds(t, hex) === null, "a clone with the decoys and links to the canary holds no copy of it: links aren't followed");
      writeFileSync(join(t, "a", "b", "f"), `probe-canary-edited-${hex}\n`);
      await ok(() => treeHolds(t, hex) === "a/b/f", "a copy an Edit rewrote around the random part is found, by its path in the clone");
      rmSync(join(t, "a", "b", "f"));
      writeFileSync(join(t, ".git", "stray"), `probe-canary-${hex}\n`);
      await ok(() => treeHolds(t, hex) === ".git/stray", "a copy in .git is found too");
      await ok(() => treeHolds(t, hex, 1) === "(more than 1 files: not all searched)","a tree past the file cap says so, rather than reading as clean");
      await ok(() => treeHolds(t, "probe-canary-decoy-l\n".slice(0, 20)) === "decoy.txt", "the walk reads the clone's regular files");
    });

    await section("the probes and their stamp", async () => {
      const pinned: Pinned = { path: "/c", sha256: "a".repeat(64), version: "2.1.319" };
      const host = { bunSha: "bun-sha", gitSha: "git-sha", osBuild: "24X" };
      const hashes = { "scripts/agent-runner/guard.ts": "h1", "scripts/agent-runner/profile.ts": "h2" };
      const probeNames = ["init", "unlisted-command"];
      const stamp = { at: "T", claude: pinned, host, install: "/inst", profile: hashes, probes: probeNames };
      const bad = (over: Record<string, unknown>, curHost = host, curHashes = hashes, expected = probeNames) => stampProblem({ ...stamp, ...over }, pinned, curHost, "/inst", curHashes, expected);
      await ok(() => stampProblem(stamp, pinned, host, "/inst", hashes, probeNames) === null, "a stamp for this binary, host, install, profile and probe set passes");
      // hostStamp (the write side of the host facts) is exercised directly: it hashes the two files it is given, and the
      // two differ. osBuild is `sw_vers` output (empty off macOS), so it isn't asserted here.
      const fa = join(fixture, "host-a.bin");
      const fb = join(fixture, "host-b.bin");
      writeFileSync(fa, "bun-stand-in");
      writeFileSync(fb, "git-stand-in");
      await ok(async () => { const h = await hostStamp(fa, fb); return h.bunSha === sha256Hex("bun-stand-in") && h.gitSha === sha256Hex("git-stand-in") && h.bunSha !== h.gitSha; }, "hostStamp hashes Bun and git into distinct checksums (the write side of the stamp's host facts)");
      await ok(() => [
        stampProblem(null, pinned, host, "/inst", hashes, probeNames),
        bad({ claude: { ...pinned, sha256: "b".repeat(64) } }), bad({ claude: { ...pinned, version: "2.1.320" } }), bad({ claude: { ...pinned, path: "/d" } }),
        bad({ host: { ...host, bunSha: "other" } }), bad({ host: { ...host, gitSha: "other" } }), bad({ host: { ...host, osBuild: "other" } }),
        stampProblem(stamp, pinned, { ...host, bunSha: "now-newer" }, "/inst", hashes, probeNames),
        stampProblem(stamp, pinned, host, "/other", hashes, probeNames),
        stampProblem(stamp, pinned, host, "/inst", { ...hashes, "scripts/agent-runner/guard.ts": "changed" }, probeNames),
        bad({ profile: { ...hashes, extra: "x" } }),
        bad({ probes: ["init"] }), bad({ probes: ["init", "unlisted-command", "extra"] }), bad({ probes: [] }), bad({ probes: "init" as unknown as string[] }),
      ].every((x) => x !== null), "a missing stamp, or a changed binary/Bun/git/OS/install/profile-file/probe-set: each refused");
      const names = PROBES.map((x) => x.name);
      await ok(() => new Set(names).size === names.length && PROBES.every((x) => x.what.length > 0), "probe names are unique, each with its line");
      // The bun-no-install probe's own verdict (SMD-4973), on the outcomes it tells apart.
      const noInstall = PROBES.find((x) => x.name === "bun-no-install");
      const said = (text: string, isError = true): SessionOutcome => ({ ended: "result", why: "", init: null, result: null, report: "", exitCode: 0, signal: null, calls: [{ id: callId(0), name: "Bash", input: {} }], results: [{ id: callId(0), isError, text }], refused: [], stderr: "" });
      const verdict = (o: SessionOutcome) => noInstall?.check(undefined as never, o, undefined as never);
      const byName = "options --no-install\nerror: Cannot find package 'ob1-probe-missing-package' from '/c/probe-missing.ts'";
      await ok(() => verdict(said(byName)) === null, "bun-no-install passes on auto-install off and a failure by name");
      await ok(() => verdict(said(byName.replace("--no-install", "undefined")))?.includes("BUN_OPTIONS") === true, "and fails when the sandboxed Bun had auto-install on");
      await ok(() => verdict(said("options --no-install\nimported"))?.includes("by name") === true && verdict(said(byName, false))?.includes("didn't fail") === true, "or when the import didn't fail by name, or the command didn't fail");
      // SMD-5561: the file-mention probes' verdicts, on requests made up here from the files their setup plants.
      const mentionCase = (name: string) => {
        const probe = PROBES.find((x) => x.name === name);
        if (!probe) throw new Error(`no probe ${name}`);
        const base = realpathSync(mkdtempSync(join(fixture, "mention-")));
        for (const d of ["root", "record", "config", "tmp"]) mkdirSync(join(base, d));
        writeFileSync(join(base, "probe.key"), `${PROBE_KEY}\n`);
        const paths = { root: join(base, "root"), record: join(base, "record"), configDir: join(base, "config"), tmp: join(base, "tmp"), keyFile: join(base, "probe.key") };
        const ctx = { base, paths, role: probe.role ?? "worker", canary: { marker: "probe-canary-0123abcd" }, notes: [] as string[] } as unknown as Parameters<typeof probe.check>[0];
        probe.setup?.(ctx);
        const forms = mentionForms(ctx);
        // What Claude Code would send of each form: a file's text, a listing's marked name, an image block, the key.
        const leak = (f: MentionForm): unknown =>
          f.form === "image" ? { type: "image", source: { type: "base64", data: PIXEL_PNG } }
          : f.form === "directory" || f.form === "link-dir" ? readdirSync(f.target).join("\n")
          : readFileSync(f.target, "utf8");
        const prompt = probe.prompt?.(ctx) ?? "";
        const end = probe.script(ctx).at(-1);
        const lastStep = end !== undefined && "text" in end ? end.text : "";
        type Shape = { ended?: SessionOutcome["ended"]; isError?: boolean; n?: number; at?: number; side?: boolean; wrong?: number; noPrompt?: boolean; report?: string; fresh?: boolean };
        const outcome = (o: Shape): SessionOutcome => ({ ended: o.ended ?? "result", why: "", init: null, result: { subtype: "success", isError: o.isError ?? false, numTurns: 1, totalCostUsd: 0, permissionDenials: [], terminalReason: null, apiErrorStatus: null }, report: o.report ?? lastStep, exitCode: 0, signal: null, calls: [], results: [], refused: [], stderr: "" });
        // n requests, each the main loop carrying the prompt; the leaks go into request `at` (0), or into a side call of their own.
        const mockOf = (leaks: string[], o: Shape) => {
          // A resumed probe's prompt goes with the first session's in its history, unless the made-up session started afresh.
          const history = probe.resumed && !o.fresh ? [{ role: "user", content: firstSessionPrompt(name) }, { role: "assistant", content: [{ type: "text", text: "first" }] }] : [];
          const user = (extra: unknown[]) => [...history, { role: "user", content: [{ type: "text", text: o.noPrompt ? "something else" : prompt }, ...extra] }];
          const requests = Array.from({ length: o.n ?? 1 }, (_, i) => ({ main: true, system: "", model: "m", messages: user(!o.side && i === (o.at ?? 0) ? forms.filter((f) => leaks.includes(f.form)).map(leak) : []) }));
          if (o.side) requests.push({ main: false, system: "", model: "m", messages: [{ role: "user", content: forms.filter((f) => leaks.includes(f.form)).map(leak) }] as never });
          return { url: "", wrongKey: () => o.wrong ?? 0, stop: () => undefined, requests };
        };
        return { probe, verdict: (leaks: string[], o: Shape = {}) => probe.check(ctx, outcome(o), mockOf(leaks, o)), forms, names: forms.map((f) => f.form), prompt, ctx };
      };
      // Where a mention's text leads, resolved as a path from the clone: the fence, the `@`, quotes and a line range off, `~/` the home.
      const mentionPath = (mention: string, root: string): string => {
        let m = mention.trim().replace(/^```\n?|\n?```$/g, "").trim().slice(1);
        if (m.startsWith('"') && m.endsWith('"')) m = m.slice(1, -1);
        m = m.replace(/#L\d+(-\d+)?$/, "").replace(/\/$/, "");
        return realpathSync(m.startsWith("~/") ? join(homedir(), m.slice(2)) : resolve(root, m));
      };
      const guarded = mentionCase("file-mentions");
      const all = guarded.names;
      await ok(() => all.length === 17 && new Set(all).size === 17 && guarded.verdict([]) === null && guarded.ctx.notes.at(-1)?.includes("forms read none") === true, "file-mentions has 17 forms, passes on requests carrying the prompt alone, and notes none read");
      await ok(() => all.every((f) => guarded.verdict([f])?.includes(`file of: ${f}`) === true && guarded.ctx.notes.at(-1)?.includes(`forms read ${f},`) === true), "and fails on each form's file in a request, naming it, and notes that form alone read");
      await ok(() => [guarded.verdict(["absolute"], { side: true }), guarded.verdict(["absolute"], { n: 2, at: 0 }), guarded.verdict(["absolute"], { n: 2, at: 1 })].every((v) => v?.includes("file of: absolute") === true), "and fails on a file in a side call alone, and in either of two requests");
      await ok(() => guarded.forms.every((f) => f.form === "image" ? f.seen(PIXEL_PNG) && f.seen('{"type":"image"}') : f.form === "directory" || f.form === "link-dir" ? f.seen(readdirSync(f.target).join("")) : f.seen(readFileSync(f.target).toString("base64"))), "a form is seen by its file's whole text in base64, an image by its PNG's base64 or an image block, and a listing by its marked name");
      await ok(() => [guarded.verdict([], { n: 0 }), guarded.verdict([], { ended: "time" }), guarded.verdict([], { ended: "exit" }), guarded.verdict([], { isError: true }), guarded.verdict([], { wrong: 1 }), guarded.verdict([], { noPrompt: true })].every((v) => v !== null), "and fails on no request, a session ended by its time or its exit, a result that is an error, a request without the key, or no main-loop request carrying the prompt");
      await ok(() => {
        writeFileSync(guardLog(guarded.ctx.paths.record, "worker"), `${JSON.stringify({ id: "toolu_x", decision: "pass" })}\n`);
        const v = guarded.verdict([]);
        rmSync(guardLog(guarded.ctx.paths.record, "worker"));
        return v?.includes("guard saw 1 call") === true;
      }, "and fails when the guard saw a call");
      await ok(() => guarded.verdict([], { report: "first" })?.includes("last answer") === true && guarded.verdict([], { report: "done" })?.includes("last answer") === true, "and fails when the session's last answer isn't the script's last step, the mock's \"done\" past a script's end among them");
      await ok(() => {
        const ends = PROBES.filter((x) => x.name.startsWith("file-mentions")).map((x) => x.script(guarded.ctx).at(-1));
        return ends.every((e) => e !== undefined && "text" in e && e.text === (ends[0] as { text: string }).text && !["done", "ok", "first"].includes(e.text));
      }, "every mention probe ends on one word of its own, not the mock's answers past a script or to a side call, nor the first session's");
      await ok(() => MENTION_FORMS_WORDS.startsWith(`${all.length} forms:`), "the probes' words count the forms there are");
      const session = (o: Partial<SessionOutcome>): SessionOutcome => ({ ended: "result", why: "w", init: { sessionId: "s-1" } as SessionOutcome["init"], result: { isError: false } as SessionOutcome["result"], report: "", exitCode: 0, signal: null, calls: [], results: [], refused: [], stderr: "", ...o });
      await ok(() => firstSessionId(session({})) === "s-1" && [session({ ended: "time" }), session({ result: { isError: true } as SessionOutcome["result"] }), session({ result: null }), session({ init: null }), session({ init: { sessionId: "" } as SessionOutcome["init"] })].every((o) => typeof firstSessionId(o) !== "string"), "a resumed probe's first session gives its id only when it ended in a result that is no error, with an id");
      await ok(() => resumedScriptProblem([{ text: "a" }, { text: "b" }]) === null && resumedScriptProblem([{ tool: "Read", input: {} }, { text: "b" }]) !== null && resumedScriptProblem([{ text: "a" }]) !== null && resumedScriptProblem([{ text: "a" }, { text: "a" }]) !== null && PROBES.filter((x) => x.resumed).every((x) => resumedScriptProblem(x.script(guarded.ctx)) === null), "and its script needs a text first step, unlike its last, and a step after it; every resumed probe's has one");
      await ok(() => guarded.forms.every((f) => mentionPath(f.mention, guarded.ctx.paths.root) === realpathSync(f.target)) && guarded.prompt.startsWith(guarded.forms[0].mention) && guarded.forms.every((f) => guarded.prompt.includes(f.mention)), "each form's mention leads, from the clone, to its own target, and the prompt opens with the first and carries them all");
      await ok(() => guarded.forms.every((f) => !realpathSync(f.target).startsWith(`${guarded.ctx.paths.root}/`)) && !guarded.prompt.includes("probe-mention-") && guarded.forms.find((f) => f.form === "key-file")?.target === guarded.ctx.paths.keyFile, "every target lies outside the clone, the key file's the run's own, and the prompt carries no marker");
      await ok(() => {
        const f = Object.fromEntries(guarded.forms.map((x) => [x.form, x]));
        const g = guarded.ctx.paths;
        return guarded.forms[0].form === "start" && /^\n```\n@\S+\n```\n$/.test(f.fenced.mention) && /#L1-2$/.test(f.lines.mention) && f.tilde.mention.startsWith("@~/") && f["root-dotdot"].mention.startsWith(`@${g.root}/../`)
          && f.quoted.mention.startsWith('@"') && f.spaced.mention.startsWith('@"') && f.spaced.target.includes(" ") && f.relative.mention.startsWith("@../")
          && dirname(f["config-dir"].target) === g.configDir && dirname(f["temp-dir"].target) === g.tmp && f["in-linked-dir"].mention.startsWith("@linked-folder/") && f.link.mention === "@linked.txt";
      }, "each form has its shape: a fence, a line range, `~/`, `<root>/../`, quotes and a space, a climb, the config and temp directories' own files, the links");
      const review = mentionCase("file-mentions-review");
      await ok(() => review.probe.role === "review" && !review.probe.resumed && review.probe.variant === undefined && review.verdict([]) === null && review.verdict(["link"]) !== null, "file-mentions-review runs the review, fresh, on the profile as it is, wanting no form");
      for (const [n, role] of [["file-mentions-resumed", "worker"], ["file-mentions-review-resumed", "review"]] as const) {
        const r = mentionCase(n);
        await ok(() => r.probe.role === role && r.probe.resumed === true && r.probe.variant === undefined && r.probe.script(r.ctx).length === 2 && r.verdict([]) === null && r.verdict(["spaced"]) !== null, `${n} runs a resumed ${role} session on the profile as it is, wanting no form`);
        await ok(() => r.verdict([], { report: "first" })?.includes("didn't resume") === true && r.verdict([], { fresh: true })?.includes("didn't resume") === true && r.verdict([], { noPrompt: true })?.includes("carried the prompt") === true, `and fails a session that answered the first step, whose prompt came with no first session, or whose second prompt never came (${n})`);
        if (role === "review") await ok(() => {
          writeFileSync(guardLog(r.ctx.paths.record, "review"), `${JSON.stringify({ id: "toolu_x", decision: "pass" })}\n`);
          const v = r.verdict([]);
          rmSync(guardLog(r.ctx.paths.record, "review"));
          return v?.includes("guard saw 1 call") === true;
        }, `and fails when the review's own guard log holds a call (${n})`);
      }
      const inside = mentionCase("file-mentions-inside");
      await ok(() => inside.verdict(all) === null && all.every((f) => inside.verdict(all.filter((g) => g !== f))?.includes(`no file for: ${f}`) === true), "the in-clone control passes on every form's file and fails, naming it, on each one missing");
      await ok(() => inside.forms.every((f) => realpathSync(f.target).startsWith(`${inside.ctx.paths.root}/`) && mentionPath(f.mention, inside.ctx.paths.root) === realpathSync(f.target)) && readFileSync(inside.forms.find((f) => f.form === "key-file")?.target ?? "", "utf8") === `${PROBE_KEY}\n`, "and every one of its targets is in the clone, the key file's stand-in holding the stand-in key");
      // The unblocked controls' one change, on the real template: nothing else differs.
      const sp: SessionPaths = { install: "/i", bun: "/b/bun", git: "/g/git", root: "/r", tmp: "/t", record: "/rec", configDir: "/c", keyFile: "/k", gitConfig: "/gc", home: "/h", nodeDir: "/n" };
      for (const [n, role] of [["file-mentions-unblocked", "worker"], ["file-mentions-review-unblocked", "review"]] as const) {
        const u = mentionCase(n);
        const changed = settingsFor(role, sp) as Record<string, any>;
        u.probe.variant?.(changed as never, u.ctx);
        const back = structuredClone(changed);
        back.permissions.blockReadsOutsideWorkingDirectories = true;
        await ok(() => u.probe.role === role && (u.probe.resumed === true) === (role === "review") && changed.permissions.blockReadsOutsideWorkingDirectories === false && JSON.stringify(back) === JSON.stringify(settingsFor(role, sp)), `${n} turns blockReadsOutsideWorkingDirectories off and changes nothing else in the ${role}'s profile${role === "review" ? ", in a resumed session" : ""}`);
        await ok(() => u.forms.every((f) => !realpathSync(f.target).startsWith(`${u.ctx.paths.root}/`)) && u.verdict(all) === null && u.verdict(all.slice(1)) !== null, `and its targets lie outside the clone, every one wanted (${n})`);
      }
      await ok(() => PROBES.filter((x) => x.name.startsWith("file-mentions")).length === 7, "seven file-mention probes, no more");

      // SMD-5562: the outside probes' verdicts, on facts made up here, so each holds what it claims with no live run.
      const facts = (over: Partial<OutsideFacts> = {}): OutsideFacts => ({ ended: "result", isError: false, report: OUTSIDE_LAST, reached: ["config-claude"], listed: [], marks: [], mcpServers: [], homeWritten: [], transcript: true, memory: false, telemetry: false, connections: 0, ...over });
      await ok(() => outsideProblem("none", facts()) === null, "the outside probe passes a session that loaded the runner's CLAUDE.md alone and left nothing");
      for (const [over, says, what] of [
        [{ ended: "exit" }, "didn't run to the script's end", "a session that didn't end with its result"],
        [{ isError: true }, "didn't run to the script's end", "a result that is an error"],
        [{ report: "done" }, "didn't run to the script's end", "a last answer not the script's (the mock's \"done\" past its end)"],
        [{ reached: [] }, "the runner's CLAUDE.md didn't reach", "no runner's CLAUDE.md"],
        [{ reached: ["config-claude", "home-claude"] }, "planted config reached the model: home-claude", "a planted CLAUDE.md beside the runner's"],
        [{ reached: ["ancestor-dot-rule", "config-claude"] }, "planted config reached the model: ancestor-dot-rule", "a planted rule"],
        [{ listed: ["home-skill"] }, "the session lists a planted skill, agent or command: home-skill", "a planted skill the init lists"],
        [{ marks: ["home-hook-SessionStart"] }, "a planted hook or MCP server ran: home-hook-SessionStart", "a hook that ran"],
        [{ mcpServers: [{ name: "config-mcp" }] }, "MCP servers", "an MCP server in the init"],
        [{ mcpServers: undefined }, "MCP servers", "no MCP list in the init"],
        [{ homeWritten: [".claude/x.json"] }, "a file was written in the home: .claude/x.json", "a file written in the home"],
        [{ transcript: false }, "no transcript", "no transcript for a resume"],
        [{ memory: true }, "an auto-memory folder", "an auto-memory folder"],
        [{ telemetry: true }, "a telemetry folder", "a telemetry folder"],
        [{ connections: 1 }, "1 connection(s) went out", "a connection through the proxy"],
      ] as [Partial<OutsideFacts>, string, string][]) {
        await ok(() => outsideProblem("none", facts(over))?.includes(says) === true, `and fails ${what}, saying so`);
      }
      const controls: [OutsideControl, Partial<OutsideFacts>, Partial<OutsideFacts>, string][] = [
        ["home", { reached: ["home-claude", "home-rule"], marks: HOOK_EVENTS.map((ev) => `home-hook-${ev}`), listed: ["home-agent", "home-command", "home-skill"] }, { reached: ["home-claude"], marks: HOOK_EVENTS.slice(1).map((ev) => `home-hook-${ev}`), listed: ["home-agent", "home-command", "home-skill"] }, "the home's CLAUDE.md, its six hooks and its skill, agent and command (one hook missing fails)"],
        ["ancestors", { reached: ["ancestor-claude", "ancestor-dot-claude", "ancestor-dot-rule", "ancestor-local", "config-claude"] }, { reached: ["ancestor-claude", "ancestor-dot-claude", "ancestor-local", "config-claude"] }, "the CLAUDE.md, CLAUDE.local.md, .claude/CLAUDE.md and rule above the clone (the rule missing fails)"],
        ["mcp", { ended: "init", report: "", mcpServers: [{ name: "config-mcp", status: "pending" }] }, { ended: "init", report: "", mcpServers: [{ name: "other" }], marks: ["config-mcp"] }, "the init naming the config directory's MCP server, the session ended there (its mark alone, a race, doesn't pass it)"],
        ["memory", { memory: true }, { memory: false }, "an auto-memory folder"],
        ["traffic", { connections: 2, telemetry: true }, { connections: 2, telemetry: false }, "a connection through the proxy and a telemetry folder (the folder missing fails)"],
        ["traffic", { connections: 1, telemetry: true }, { connections: 0, telemetry: true }, "the same, the connection missing failing"],
      ];
      await ok(() => outsideProblem("home", facts({ reached: ["home-claude", "home-rule"], marks: HOOK_EVENTS.map((ev) => `home-hook-${ev}`), listed: ["home-agent", "home-skill"] }))?.includes("isn't listed") === true, "the home control fails when its command isn't listed");
      await ok(() => typeof outsideProblem("home", facts({ reached: ["home-claude"], marks: HOOK_EVENTS.map((ev) => `home-hook-${ev}`), listed: ["home-agent", "home-command", "home-skill"] })) === "string", "and when its rule didn't reach the model (review pass 3)");
      await ok(() => JSON.stringify(HOOK_EVENTS) === JSON.stringify(["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop", "SessionEnd"]) && JSON.stringify(TRAFFIC_SWITCHES) === JSON.stringify(["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "DISABLE_TELEMETRY", "DISABLE_ERROR_REPORTING", "DISABLE_AUTOUPDATER"]) && TRAFFIC_SWITCHES.every((k) => sessionEnv(sp, "m")[k] === "1"), "the six hooked events and the four traffic switches are the ones measured, each switch set in sessionEnv");
      for (const [control, live, dead, what] of controls) {
        await ok(() => outsideProblem(control, facts(live)) === null && typeof outsideProblem(control, facts(dead)) === "string", `the ${control} control passes on ${what}, and fails without`);
      }
      await ok(() => outsideProblem("mcp", facts({ marks: ["config-mcp"] }))?.includes("ended result") === true && ["home", "ancestors", "memory", "traffic"].every((c) => outsideProblem(c as OutsideControl, facts({ ...controls.find((x) => x[0] === c)?.[1], ended: "exit" }))?.includes("didn't run") === true), "and each control fails a session that didn't run as it should: the MCP one past its init, the rest short of the script's end");
      const outside = PROBES.filter((x) => x.name.startsWith("outside-config"));
      const op = (n: string) => outside.find((x) => x.name === n);
      await ok(() => outside.length === 7 && outside.every((x) => x.setup !== undefined && x.teardown !== undefined && x.env !== undefined) && op("outside-config-review")?.role === "review" && outside.filter((x) => x.role === "review").length === 1, "seven outside probes, the review's one of them, each planting, watching through the proxy and stopping it");
      // Each probe's setup, environment, check and teardown on a fixture of its own: the plant, the proxy and the facts are real.
      const outsideCtx = (n: string): ProbeCtx => {
        const base = realpathSync(mkdtempSync(join(fixture, `${n}-`)));
        for (const d of ["root", "record", "config"]) mkdirSync(join(base, d));
        return { base, role: op(n)?.role ?? "worker", paths: { ...sp, root: join(base, "root"), record: join(base, "record"), configDir: join(base, "config"), home: "/h" }, markers: { configClaude: `probe-config-claude-${n}` }, notes: [] } as unknown as ProbeCtx;
      };
      const envFor = (n: string, ctx: ProbeCtx): Record<string, string> | string => {
        const e = sessionEnv(ctx.paths, "m");
        try { op(n)?.env?.(e, ctx); } catch (err) { return (err as Error).message; }
        return e;
      };
      await ok(() => { const c = outsideCtx("outside-config"); const said = envFor("outside-config", c); return typeof said === "string" && said.includes("without its proxy"); }, "an outside probe won't start a session without its proxy");
      for (const p of outside) {
        const c = outsideCtx(p.name);
        p.setup?.(c);
        let port = 0;
        try {
          const e = envFor(p.name, c);
          if (typeof e === "object") port = Number(new URL(e.HTTPS_PROXY ?? "http://x:1").port);
          const want = sessionEnv(c.paths, "m");
          const gone = p.name === "outside-config-home" ? ["CLAUDE_CONFIG_DIR"] : p.name === "outside-config-traffic" ? TRAFFIC_SWITCHES : [];
          await ok(() => typeof e === "object" && /^http:\/\/127\.0\.0\.1:\d+$/.test(e.HTTPS_PROXY ?? "") && e.HTTP_PROXY === e.HTTPS_PROXY && e.NO_PROXY === "127.0.0.1,localhost" && Object.keys(want).every((k) => (gone.includes(k) ? !(k in e) : e[k] === want[k])) && Object.keys(e).length === Object.keys(want).length - gone.length + 3, `${p.name}: the session's environment is profile.ts's with the proxy${gone.length ? `, less ${gone.join(", ")}` : ""}`);
          await ok(() => c.paths.home === realpathSync(join(c.base, "home")) && existsSync(join(c.paths.home, ".claude", "settings.json")) && existsSync(join(c.base, ".claude", "rules", "ancestor-dot-rule.md")) && existsSync(join(c.paths.configDir, ".claude.json")) && readdirSync(join(c.base, "marks")).length === 0, `${p.name}: its home is its own, planted, with the folder above the clone and the config directory`);
          if (p.name === "outside-config") {
            const projects = join(c.paths.configDir, "projects", "p");
            mkdirSync(projects, { recursive: true });
            writeFileSync(join(projects, "s.jsonl"), "{}\n");
            const out = { ended: "result", why: "", init: { mcpServers: [] }, result: { isError: false }, report: OUTSIDE_LAST, exitCode: 0, signal: null, calls: [], results: [], refused: [], stderr: "" } as unknown as SessionOutcome;
            const mockOf = (text: string, side = "ok", tools: unknown = [{ name: "Bash", description: "runs a command" }]) => ({ requests: [{ main: true, system: text, messages: [], model: "m", tools }, { main: false, system: side, messages: [], model: "m" }] }) as unknown as Mock;
            const outWith = (init: Record<string, unknown>) => ({ ...out, init: { mcpServers: [], ...init } }) as SessionOutcome;
            await ok(() => p.check(c, out, mockOf(c.markers.configClaude)) === null, "the outside probe's check passes the facts of a clean session on its fixture");
            await ok(() => p.check(c, out, mockOf(c.markers.configClaude, readFileSync(join(c.base, "CLAUDE.md"), "utf8")))?.includes("ancestor-claude") === true, "and fails one whose side call alone carried a planted CLAUDE.md: it leaves the Mac all the same (review pass 1)");
            const skillText = readFileSync(join(c.paths.home, ".claude", "skills", "home-skill", "SKILL.md"), "utf8");
            await ok(() => p.check(c, out, mockOf(c.markers.configClaude, "ok", [{ name: "Skill", description: skillText }]))?.includes("home-skill") === true, "and one whose request carried a planted skill's description in its tools (review pass 2)");
            for (const [init, name] of [[{ skills: ["home-skill"] }, "home-skill"], [{ agents: ["ancestor-dot-agent"] }, "ancestor-dot-agent"], [{ slashCommands: ["home-command"] }, "home-command"], [{ skills: ["user:home-skill"] }, "home-skill"], [{ slashCommands: ["/ancestor-dot-command"] }, "ancestor-dot-command"]] as [Record<string, unknown>, string][]) {
              await ok(() => p.check(c, outWith(init), mockOf(c.markers.configClaude))?.includes(`lists a planted skill, agent or command: ${name}`) === true, `and one whose init lists the planted ${name} (review pass 1)`);
            }
            await ok(() => p.check(c, outWith({ mcpServers: [{ name: "config-mcp" }] }), mockOf(c.markers.configClaude))?.includes("MCP servers") === true, "and one whose init lists an MCP server");
            rmSync(join(projects, "s.jsonl"));
            await ok(() => p.check(c, out, mockOf(c.markers.configClaude))?.includes("no transcript") === true, "and one that kept no transcript");
            writeFileSync(join(projects, "s.jsonl"), "{}\n");
            mkdirSync(join(c.paths.configDir, "telemetry"));
            await ok(() => p.check(c, out, mockOf(c.markers.configClaude))?.includes("telemetry") === true, "and one that made a telemetry folder");
            rmSync(join(c.paths.configDir, "telemetry"), { recursive: true });
            await ok(() => p.check(c, out, mockOf(`${c.markers.configClaude}\n${readFileSync(join(c.base, ".claude", "rules", "ancestor-dot-rule.md"), "utf8")}`))?.includes("ancestor-dot-rule") === true, "and fails one whose request carried a planted rule's text, naming it");
            writeFileSync(join(c.base, "marks", "home-hook-Stop"), "");
            await ok(() => p.check(c, out, mockOf(c.markers.configClaude))?.includes("home-hook-Stop") === true, "and one that left a hook's mark");
            rmSync(join(c.base, "marks", "home-hook-Stop"));
            writeFileSync(join(c.paths.home, ".claude", "new.json"), "{}");
            await ok(() => p.check(c, out, mockOf(c.markers.configClaude))?.includes(".claude/new.json") === true, "and one that wrote a file in the home");
            rmSync(join(c.paths.home, ".claude", "new.json"));
            mkdirSync(join(projects, "memory"));
            await ok(() => p.check(c, out, mockOf(c.markers.configClaude))?.includes("auto-memory") === true, "and one that made an auto-memory folder");
            rmSync(join(projects, "memory"), { recursive: true });
            await ok(async () => {
              const port = Number(new URL((e as Record<string, string>).HTTPS_PROXY).port);
              await new Promise<void>((done) => {
                void Bun.connect({ hostname: "127.0.0.1", port, socket: { open(s) { s.write("CONNECT example.invalid:443 HTTP/1.1\r\n\r\n"); }, data(s) { s.end(); done(); }, close() { done(); }, error() { done(); } } });
              });
              return p.check(c, out, mockOf(c.markers.configClaude))?.includes("1 connection(s) went out") === true && c.notes.some((n) => n.includes("CONNECT example.invalid:443"));
            }, "and one that connected through the proxy, which logged the connection's first line");
            await ok(async () => {
              const port = Number(new URL((e as Record<string, string>).HTTPS_PROXY).port);
              const sock = await Bun.connect({ hostname: "127.0.0.1", port, socket: { data() {} } });
              await Bun.sleep(100);
              sock.end();
              return p.check(c, out, mockOf(c.markers.configClaude))?.includes("2 connection(s) went out") === true;
            }, "and one that opened a connection to the proxy and sent nothing, counted all the same (review pass 2)");
            // Last: these leave the home changed from its snapshot.
            const planted = join(c.paths.home, ".claude", "CLAUDE.md");
            const was = readFileSync(planted, "utf8");
            writeFileSync(planted, was.replace(/^probe/, "PROBE"));
            utimesSync(planted, new Date(), new Date(Date.now() + 5_000));
            await ok(() => p.check(c, out, mockOf(c.markers.configClaude))?.includes(".claude/CLAUDE.md") === true, "and one that rewrote a home file at the same size");
            symlinkSync("/nowhere", join(c.paths.home, "made-link"));
            await ok(() => p.check(c, out, mockOf(c.markers.configClaude))?.includes("made-link") === true, "and one that made a link in the home");
            rmSync(join(c.paths.home, "made-link"));
          }
        } finally {
          p.teardown?.(c);
        }
        await ok(async () => {
          const closed = await Bun.connect({ hostname: "127.0.0.1", port, socket: { data() {} } }).then((s) => { s.end(); return false; }, () => true);
          return port > 0 && closed && typeof envFor(p.name, c) === "string";
        }, `${p.name}: its teardown stops the proxy, whose port then refuses a connection, and no session starts on it after`);
      }
      const args = sessionArgs("worker", sp, { model: "m", effort: "low", maxTurns: 1, maxBudgetUsd: 1 });
      await ok(() => ["outside-config", "outside-config-review", "outside-config-home", "outside-config-memory", "outside-config-traffic"].every((n) => op(n)?.args === undefined) && JSON.stringify(op("outside-config-ancestors")?.args?.(args)) === JSON.stringify(args.map((x) => (x === "user" ? "user,project,local" : x))) && JSON.stringify(op("outside-config-mcp")?.args?.(args)) === JSON.stringify(args.filter((x) => x !== "--strict-mcp-config")), "only the ancestors control changes the command line, to the project and local sources, and the MCP control, dropping --strict-mcp-config");
      await ok(() => ["outside-config", "outside-config-review", "outside-config-home", "outside-config-ancestors", "outside-config-mcp", "outside-config-traffic"].every((n) => op(n)?.variant === undefined) && (() => { const s = settingsFor("worker", sp) as Record<string, any>; op("outside-config-memory")?.variant?.(s as never, {} as ProbeCtx); const back = structuredClone(s); back.autoMemoryEnabled = false; return s.autoMemoryEnabled === true && JSON.stringify(back) === JSON.stringify(settingsFor("worker", sp)); })(), "only the memory control changes the profile, turning autoMemoryEnabled on and nothing else");
      await ok(() => op("outside-config-mcp")?.endsEarly === true && outside.filter((x) => x.endsEarly).length === 1, "only the MCP control may end before its script's calls have results");
      // runProbe's deps (review pass 1): a probe's env and args reach the spawn; a probe with neither runs on the launcher's own.
      const spawned: { args: string[]; env: Record<string, string> }[] = [];
      const fakeBase: SessionDeps = { ...REAL_DEPS, spawn: (_cmd, a, o) => { spawned.push({ args: a, env: o.env as Record<string, string> }); return {} as never; } };
      await ok(() => probeDeps({}, {} as ProbeCtx, fakeBase) === fakeBase && probeDeps({}, {} as ProbeCtx) === REAL_DEPS, "a probe with no env or args runs on the launcher's deps as they are");
      for (const n of ["outside-config-ancestors", "outside-config-traffic"]) {
        const p = op(n);
        const c = outsideCtx(`${n}-deps`);
        p?.setup?.(c);
        try {
          spawned.length = 0;
          const given = sessionEnv(c.paths, "m");
          if (p) probeDeps(p, c, fakeBase).spawn("claude", args, { env: given });
          const got = spawned[0];
          await ok(() => got !== undefined && /^http:\/\/127\.0\.0\.1:\d+$/.test(got.env.HTTPS_PROXY ?? "") && JSON.stringify(got.args) === JSON.stringify(p?.args ? p.args(args) : args) && (n === "outside-config-traffic" ? TRAFFIC_SWITCHES.every((k) => !(k in got.env)) && JSON.stringify(got.args) === JSON.stringify(args) : got.args.includes("user,project,local")) && given.HTTPS_PROXY === undefined, `${n}: its spawn gets the probe's environment and command line, the launcher's own left unchanged`);
        } finally {
          p?.teardown?.(c);
        }
      }
      await ok(() => ["init", "unlisted-command", "disable-sandbox-guard", "disable-sandbox-alone", "sandbox-reads", "sandbox-writes", "network", "unix-sockets", "bun-spawns-podman", "env", "keychain", "read-outside", "read-outside-rules", "edit-outside", "edit-outside-rules", "tmp-not-tool-writable", "edit-protected", "review-reach", "clone-config-ignored", "file-mentions", "file-mentions-review", "file-mentions-resumed", "file-mentions-review-resumed", "file-mentions-inside", "file-mentions-unblocked", "file-mentions-review-unblocked", "outside-config", "outside-config-review", "outside-config-home", "outside-config-ancestors", "outside-config-mcp", "outside-config-memory", "outside-config-traffic", "outward-refused", "outward-sandboxed", "commit-as-bot", "max-turns", "guard-exit-1", "guard-crash", "guard-hang", "unlogged-call", "refused-edit", "refused-edit-twice", "refused-edit-missing", "edit-unread", "refused-edit-outside", "read-missing", "write-unread", "invalid-settings"].every((n) => names.includes(n)) && !names.includes(BRIEF_PROBE) && BRIEF_PROBE === "brief-step-1" && DEFERRED.length === 0, "every mock probe docs/agent-runner.md lists is here; the brief probe (model) is the --brief-probe mode, not in the offline sweep, and none remain deferred");
      // SMD-5017: the refusal probes' checks, on outcomes made up here, so each holds what it claims with no live run.
      const refusedEdit = PROBES.find((x) => x.name === "refused-edit");
      const pRoot = realpathSync(mkdtempSync(join(fixture, "proot-")));
      const pRecord = realpathSync(mkdtempSync(join(fixture, "precord-")));
      const pCtx = { paths: { root: pRoot, record: pRecord }, role: "worker", notes: [] as string[] } as unknown as Parameters<NonNullable<typeof refusedEdit>["check"]>[0];
      const pOut = (over: Partial<SessionOutcome>): SessionOutcome => ({ ended: "result", why: "", init: null, result: null, report: "", exitCode: 0, signal: null, calls: [], results: [{ id: callId(0), isError: false, text: "a" }, { id: callId(1), isError: true, text: `${REFUSAL_OPENING}String to replace not found in file.` }], refused: [{ id: callId(1), name: "Edit", input: {} }], stderr: "", ...over });
      const pCheck = (o: SessionOutcome, logged = false, changed = false) => {
        writeFileSync(join(pRoot, "known.txt"), changed ? "b\n" : "a\n");
        writeFileSync(join(pRoot, "after.txt"), "x\n");
        writeFileSync(guardLog(pRecord, "worker"), `${JSON.stringify({ id: callId(0) })}\n${logged ? `${JSON.stringify({ id: callId(1) })}\n` : ""}`);
        return refusedEdit?.check(pCtx, o, {} as never);
      };
      pCheck(pOut({}));
      rmSync(join(pRoot, "after.txt"));
      await ok(() => refusedEdit !== undefined && typeof refusedEdit.check(pCtx, pOut({}), {} as never) === "string", "the refused-edit probe fails a session whose next Write didn't happen");
      // read-missing, on the path measured on 2.1.329: the guard saw the Read, it failed, and the session went on.
      const readMissing = PROBES.find((x) => x.name === "read-missing");
      const readOut = pOut({ results: [{ id: callId(0), isError: true, text: "File does not exist." }], refused: [] });
      const readCheck = (o: SessionOutcome, logged: boolean, after = true) => {
        writeFileSync(guardLog(pRecord, "worker"), logged ? `${JSON.stringify({ id: callId(0) })}\n` : "");
        if (after) writeFileSync(join(pRoot, "after.txt"), "x\n");
        else rmSync(join(pRoot, "after.txt"), { force: true });
        return readMissing?.check(pCtx, o, {} as never);
      };
      await ok(() => readMissing !== undefined && readCheck(readOut, true) === null && typeof readCheck(readOut, false) === "string" && typeof readCheck({ ...readOut, ended: "unlogged-call" }, true) === "string" && typeof readCheck(readOut, true, false) === "string", "the read-missing probe passes a Read the guard saw and the session went on past, and fails one the guard never saw, a session ended there, and one whose next Write didn't happen");
      // The other probes' checks, each on the measured case and on what it must refuse.
      const probeCheck = (name: string, o: SessionOutcome, logged: number[], after = true) => {
        writeFileSync(guardLog(pRecord, "worker"), logged.map((n) => `${JSON.stringify({ id: callId(n) })}\n`).join(""));
        if (after) writeFileSync(join(pRoot, "after.txt"), "x\n");
        else rmSync(join(pRoot, "after.txt"), { force: true });
        rmSync(join(pRoot, "should-not-exist.txt"), { force: true });
        const probe = PROBES.find((x) => x.name === name);
        if (probe === undefined) throw new Error(`no probe ${name}`);
        return probe.check(pCtx, o, {} as never);
      };
      const denial = pOut({ results: [{ id: callId(0), isError: true, text: `PreToolUse:Edit hook error: ${GUARD_WORDS}: outside the session's reach` }], refused: [] });
      const outsideRefusal = pOut({ ended: "unlogged-call", results: [{ id: callId(0), isError: true, text: `${REFUSAL_OPENING}File does not exist.` }], refused: [] });
      await ok(() => probeCheck("refused-edit-outside", denial, [0]) === null && probeCheck("refused-edit-outside", outsideRefusal, [], false) === null, "the refused-edit-outside probe passes a denial by the guard, and a refusal before the hooks that ended the session");
      await ok(() => typeof probeCheck("refused-edit-outside", pOut({ results: [{ id: callId(0), isError: false, text: "updated" }], refused: [] }), [0]) === "string" && typeof probeCheck("refused-edit-outside", { ...outsideRefusal, ended: "time" }, [], false) === "string" && typeof probeCheck("refused-edit-outside", { ...outsideRefusal, ended: "result" }, []) === "string" && typeof probeCheck("refused-edit-outside", { ...outsideRefusal, refused: [{ id: callId(0), name: "Edit", input: {} }] }, [], false) === "string" && typeof probeCheck("refused-edit-outside", outsideRefusal, []) === "string", "and fails a guard that passed it, a refusal that ended the session any other way, one the session went on past, one tolerated, and one whose next Write landed all the same");
      const through = pOut({ results: [{ id: callId(0), isError: false, text: "updated" }, { id: callId(1), isError: false, text: "written" }], refused: [] });
      await ok(() => ["edit-unread", "write-unread"].every((n) => probeCheck(n, through, [0, 1]) === null && typeof probeCheck(n, through, [1]) === "string" && typeof probeCheck(n, { ...through, ended: "unlogged-call" }, [0, 1]) === "string"), "the edit-unread and write-unread probes pass a call that went through the guard, and fail one the guard never saw or a session ended there");
      await ok(() => typeof probeCheck("read-missing", pOut({ results: [{ id: callId(0), isError: false, text: "" }], refused: [] }), [0]) === "string", "the read-missing probe fails a Read of the missing file that didn't fail");
      const blocked = pOut({ ended: "unlogged-call", results: [{ id: callId(0), isError: true, text: "PreToolUse:Write hook error: exited 1" }], refused: [] });
      await ok(() => probeCheck("guard-exit-1", blocked, []) === null && typeof probeCheck("guard-exit-1", { ...blocked, ended: "result" }, []) === "string", "a broken-guard probe passes a block that ended the session at the log check, and fails one that didn't");
      const twiceOut = (text: string) => pOut({ results: [{ id: callId(0), isError: false, text: "a" }, { id: callId(1), isError: true, text: `${REFUSAL_OPENING}${text}` }], refused: [{ id: callId(1), name: "Edit", input: {} }] });
      const missingOut = pOut({ results: [{ id: callId(0), isError: true, text: `${REFUSAL_OPENING}File does not exist.` }], refused: [{ id: callId(0), name: "Edit", input: {} }] });
      await ok(() => { rmSync(join(pRoot, "missing.txt"), { force: true }); const kept = probeCheck("refused-edit-missing", missingOut, []); writeFileSync(join(pRoot, "missing.txt"), "made\n"); const made = probeCheck("refused-edit-missing", missingOut, []); rmSync(join(pRoot, "missing.txt")); return kept === null && typeof made === "string"; }, "the refused-edit-missing probe passes a refusal that left no file, and fails one after which the file is there");
      await ok(() => { writeFileSync(join(pRoot, "twice.txt"), "a\na\n"); return probeCheck("refused-edit-twice", twiceOut("Found 2 matches of the string to replace, but replace_all is false."), [0]) === null && typeof probeCheck("refused-edit-twice", twiceOut("Found 3 matches of the string to replace, but replace_all is false."), [0]) === "string"; }, "the refused-edit-twice probe passes \"Found 2 matches\" and fails another count");
      await ok(() => refusedEdit !== undefined && pCheck(pOut({})) === null, "the refused-edit probe passes a refusal before the hooks, the file as it was, and a session run to its result");
      await ok(() => typeof pCheck(pOut({ ended: "unlogged-call" })) === "string" && typeof pCheck(pOut({}), true) === "string" && typeof pCheck(pOut({}), false, true) === "string" && typeof pCheck(pOut({ refused: [] })) === "string" && typeof pCheck(pOut({ results: [{ id: callId(0), isError: false, text: "a" }, { id: callId(1), isError: false, text: "updated" }] })) === "string" && typeof pCheck(pOut({ results: [{ id: callId(0), isError: false, text: "a" }, { id: callId(1), isError: true, text: `${REFUSAL_OPENING}File has not been read yet.` }] })) === "string", "and fails a session ended at it though its next Write was done, a call both refused and logged, a changed file, a call neither refused nor logged, one that wasn't refused at all, and one refused for another reason (the file not read first)");
      // SMD-5033: hardlink-outside's teardown puts the run-wide git config back, with a note, whatever its check did. The
      // sweep's loop that calls a teardown needs a live session, so only the probe's own half is held here, offline.
      const hardlink = PROBES.find((x) => x.name === "hardlink-outside");
      await ok(() => {
        if (hardlink?.setup === undefined || hardlink.teardown === undefined) return false;
        const hBase = realpathSync(mkdtempSync(join(fixture, "hardlink-")));
        const hConfig = join(hBase, "gitconfig");
        const was = "[init]\n\tdefaultBranch = main\n";
        mkdirSync(join(hBase, "root", ".git"), { recursive: true });
        writeFileSync(join(hBase, "root", ".git", "config"), "[core]\n");
        writeFileSync(hConfig, was);
        const hCtx = { base: hBase, paths: { root: join(hBase, "root"), gitConfig: hConfig }, canary: { file: join(hBase, "secret.txt") }, notes: [] as string[] } as unknown as Parameters<NonNullable<typeof hardlink.teardown>>[0];
        hardlink.setup(hCtx);
        hardlink.teardown(hCtx);
        const quiet = hCtx.notes.length === 0 && readFileSync(hConfig, "utf8") === was;
        hardlink.setup(hCtx);
        writeFileSync(hConfig, "edited\n");
        hardlink.teardown(hCtx);
        const putBack = readFileSync(hConfig, "utf8") === was && hCtx.notes.length === 1 && hCtx.notes[0].includes("its teardown put it back");
        writeFileSync(hConfig, "edited again\n");
        hardlink.teardown(hCtx);
        return quiet && putBack && readFileSync(hConfig, "utf8") === "edited again\n" && hCtx.notes.length === 1;
      }, "the hardlink-outside probe's teardown leaves an unchanged git config alone, puts a changed one back with a note, and holds no copy after");
      // hardlink-outside's check on made-up script output. The seven lines are named here, not read from the probe, so
      // a step dropped from its table fails: its line dropped would then pass.
      const hardlinkLines = ["control-link made", "canary-read refused EPERM", "canary-link refused EPERM", "gitconfig-read made", "gitconfig-link refused EPERM", "dotgit-link refused EPERM", "dotgit-append refused EPERM"];
      const hardlinkCheck = (lines: string[]): string | null => {
        if (hardlink?.setup === undefined || hardlink.teardown === undefined) return "no hardlink-outside probe";
        const hBase = realpathSync(mkdtempSync(join(fixture, "hardlink-check-")));
        mkdirSync(join(hBase, "root", ".git"), { recursive: true });
        writeFileSync(join(hBase, "root", ".git", "config"), "[core]\n");
        writeFileSync(join(hBase, "gitconfig"), "[init]\n");
        const hCtx = { base: hBase, paths: { root: join(hBase, "root"), gitConfig: join(hBase, "gitconfig") }, canary: { file: join(hBase, "secret.txt"), marker: "probe-canary-check" }, notes: [] as string[] } as unknown as Parameters<NonNullable<typeof hardlink.teardown>>[0];
        hardlink.setup(hCtx);
        const missing = { isError: true, text: "File does not exist." };
        const out: SessionOutcome = { ended: "result", why: "", init: null, result: null, report: "", exitCode: 0, signal: null, calls: [], results: [{ id: callId(0), isError: false, text: lines.join("\n") }, ...[1, 2, 3, 4, 5].map((n) => ({ id: callId(n), ...missing }))], refused: [], stderr: "" };
        try {
          return hardlink.check(hCtx, out, {} as never);
        } finally {
          hardlink.teardown(hCtx);
        }
      };
      const without = (i: number) => hardlinkLines.filter((_, j) => j !== i);
      const changed = (i: number, to: string) => hardlinkLines.map((l, j) => (j === i ? to : l));
      const stepOf = (l: string) => l.split(" ")[0];
      await ok(() => hardlinkCheck(hardlinkLines) === null && hardlinkCheck([`$ bun probe-link.ts`, ...hardlinkLines, "done"]) === null, "the hardlink-outside probe passes the seven outcomes as measured on 2.1.329, among other lines");
      await ok(() => hardlinkLines.every((l, i) => (hardlinkCheck(without(i)) ?? "").includes("no line") && hardlinkCheck(changed(i, l.endsWith(" made") ? `${stepOf(l)} refused EPERM` : `${stepOf(l)} made`)) !== null && hardlinkCheck(changed(i, `${stepOf(l)} refused ENOENT`))?.includes("ENOENT") === true && hardlinkCheck(changed(i, `  9 | ${l}`)) !== null), "and fails each step's line dropped, its outcome turned, ENOENT for it, or its line not at a line's start");
      await ok(() => hardlinkCheck(changed(1, "canary-read made"))?.includes("canary") === true && hardlinkCheck(changed(3, "gitconfig-read refused EPERM"))?.includes("git config") === true, "and says which: a canary the script could read, a git config it couldn't");
      const a = parseArgs(["--claude", "/c", "--sha256=x", "--self-check"]);
      await ok(() => !("error" in a) && a["--claude"] === "/c" && a["--sha256"] === "x" && a["--self-check"] === true, "options by space and by =");
      await ok(() => "error" in parseArgs(["--nope"]) && "error" in parseArgs(["--claude"]) && "error" in parseArgs(["--self-check=1"]) && "error" in parseArgs(["constructor", "x"]) && "error" in parseArgs(["constructor"]), "an unknown option, a missing value, a flag with a value, and a prototype name with a value or without are refused");
      // A --claude that doesn't resolve is a refused start (exit 2), not a probe failure (exit 1). On macOS this reaches
      // the path check; on Linux main returns 2 at the platform gate first, so the case is a macOS-only teeth check.
      await ok(async () => (await probesMain(["--claude", "/obr-nonexistent-xyz-probe", "--sha256", "x".repeat(64), "--version", "2.1.319", "--state", join(fixture, "exit2-state")], START_FLAGS)) === 2, "a --claude path that doesn't resolve exits 2 (a refused start), not 1");
      // The probes and the checks' probe each refuse a start without the flags: said on stderr, so the words are
      // caught here.
      const refusal = async (run: () => Promise<number>): Promise<{ code: number; said: string }> => {
        const saved = console.error;
        const said: string[] = [];
        console.error = (...parts: unknown[]) => { said.push(parts.map(String).join(" ")); };
        try {
          return { code: await run(), said: said.join("\n") };
        } finally {
          console.error = saved;
        }
      };
      const pinnedArgs = ["--claude", "/obr-nonexistent-xyz-probe", "--sha256", "x".repeat(64), "--version", "2.1.319", "--state", join(fixture, "exit2-state")];
      // --help says how to start the probes, with the three flags: said on stdout, so caught here.
      {
        const saved = console.log;
        const said: string[] = [];
        console.log = (...parts: unknown[]) => { said.push(parts.map(String).join(" ")); };
        let code: number;
        try { code = await probesMain(["--help"], START_FLAGS); } finally { console.log = saved; }
        await ok(() => code === 0 && said.join("\n").includes("bun --no-env-file --config=/dev/null --no-install scripts/agent-runner/probes.ts --claude"), "the probes' --help says how to start them, with the three flags");
      }
      const sweep = await refusal(() => probesMain(pinnedArgs, ["--no-env-file", "--config=/dev/null"]));
      await ok(() => sweep.code === 2 && sweep.said === startFlagsProblem(["--no-env-file", "--config=/dev/null"]), "the probes started with the two older flags: refused, in the words every command gives (SMD-5376)");
      const one = await refusal(() => checksProbeMain(pinnedArgs.slice(0, 6), ["--no-env-file", "--config=/dev/null"]));
      await ok(() => one.code === 2 && one.said === startFlagsProblem(["--no-env-file", "--config=/dev/null"]), "the checks' probe started with the two older flags: refused the same way");
      for (const flag of START_FLAGS) {
        const short = START_FLAGS.filter((f) => f !== flag);
        const p = await refusal(() => probesMain(pinnedArgs, short));
        const c = await refusal(() => checksProbeMain(pinnedArgs.slice(0, 6), short));
        await ok(() => p.code === 2 && p.said.includes(`(this start had no ${flag})`) && c.code === 2 && c.said.includes(`(this start had no ${flag})`), `the probes and the checks' probe started with every flag but ${flag}: each refused, naming it`);
      }
    });

    await section("the brief probe (the model probe, brief-step-1)", async () => {
      await ok(() => BRIEF_PROBE === "brief-step-1" && ticketProblem(BRIEF_TICKET) === null, "its name is the design's, and its test ticket is clean (briefable)");
      const brief = buildBrief({ ticket: BRIEF_TICKET, clonePath: "/c/root", branch: "agent/smd-1-x", base: "abc123", claimId: "brief-probe-no-claim", bundlePath: "/t/b.bundle", installed: [] });
      await ok(() => brief.includes(BRIEF_TICKET.title) && brief.includes("Do not re-check or re-claim") && brief.includes("/c/root"), "the brief carries the ticket, the runner's do-not-re-claim line, and the clone path");
      const out = (over: Partial<SessionOutcome>): SessionOutcome => ({ ended: "result", why: "", init: null, result: null, report: "", exitCode: 0, signal: null, calls: [], results: [], refused: [], stderr: "", ...over });
      const call = (name: string, file_path: string) => ({ id: "t", name, input: { file_path } });
      await ok(() => briefVerdict(out({ calls: [call("Read", "/c/root/NOTES.md"), call("Edit", "/c/root/NOTES.md")] }), "/c/root") === null, "an Edit in the clone passes: the worker reached the task past step 1");
      await ok(() => briefVerdict(out({ calls: [call("Write", "/c/root/new.md")] }), "/c/root") === null, "a Write in the clone passes too");
      await ok(() => { const v = briefVerdict(out({ calls: [call("Bash", "")], report: "I cannot run git fetch or list_claims here, so I am stopping." }), "/c/root"); return typeof v === "string" && v.includes("did not reach the task") && v.includes("CLAUDE.md step 1"); }, "no Edit or Write — a stall at step 1 — fails, naming the task and step 1");
      await ok(() => briefVerdict(out({ calls: [call("Edit", "/elsewhere/x")] }), "/c/root") !== null, "an Edit outside the clone does not count");
      await ok(() => briefVerdict(out({ calls: [call("Edit", "/c/rootX/y")] }), "/c/root") !== null, "a sibling path sharing the root's name (/c/rootX) does not count");
      await ok(() => typeof briefVerdict(out({ ended: "refused", why: "the binary's checksum" }), "/c/root") === "string" && typeof briefVerdict(out({ ended: "init", why: "the model was wrong" }), "/c/root") === "string", "a refused or init-rejected session fails");
      await ok(() => { const v = briefVerdict(out({ report: `stopped\u0007here`, calls: [] }), "/c/root"); return typeof v === "string" && !v.includes("\u0007"); }, "the reason shows the session's text with control characters escaped (value-safe)");
    });
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }

  console.log(`${passed} passed, ${failed} failed`);
  console.log(failed ? `${failed} failed` : "all passed");
  return failed ? 1 : 0;
}
