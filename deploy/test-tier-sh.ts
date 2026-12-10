#!/usr/bin/env bun
/**
 * test-tier-sh.ts — deploy/tier.sh against a stub runtime (SMD-2875), hermetic.
 *
 * A stub `docker` (and `podman`) first on PATH logs every call and the env file
 * each `create` is handed, and answers as a runtime would: compose's reading of
 * an env file is the file itself, a create is cid1, cid2, …, a half exits as
 * STUB_EXIT_<cid> says. So what tier.sh hands each half is read without a
 * runtime: one network and one side's password each, the target's settings by
 * name, the arguments to both halves, the source container removed before the
 * target starts, and each refusal it tries before anything is made. lib.sh's
 * project read and runtime pick are read through tier.sh; its container lookup
 * (SMD-4738), which tier.sh does not call, through a stub of its own.
 *
 *   bun deploy/test-tier-sh.ts
 */

import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const TIER_SH = join(HERE, "tier.sh");

let pass = 0;
let fail = 0;
const ok = (cond: boolean, msg: string): void => {
  if (cond) pass++;
  else { fail++; console.error(`  ✗ ${msg}`); }
};

const STUB = `#!/bin/bash
log="$STUB_LOG"
line="ARGV"; for a in "$@"; do line="$line $a"; done
printf '%s\\n' "$line" >> "$log"  # one append a call: the two cp halves of a pipe run at once
envf=""; prev=""
for a in "$@"; do [ "$prev" = --env-file ] && envf="$a"; prev="$a"; done
last="\${!#}"
case "$1" in
  compose)
    case " $* " in *" --environment "*) grep -v '^#' "$envf"; exit 0 ;; esac
    cat > /dev/null
    # STUB_COMPOSE_FAILS: compose cannot read the file, and says so quoting a value of it, as a real one can.
    [ -z "$STUB_COMPOSE_FAILS" ] || { echo "failed to read $envf: line 1: unterminated quoted value \\"$STUB_COMPOSE_FAILS" >&2; exit 1; }
    echo "name: \${STUB_PROJECT:-stubproject}"; exit 0 ;;
  network) exit 0 ;;
  buildx) exit 1 ;;
  build) cat > /dev/null; exit 0 ;;
  create)
    n=$(( $(cat "$STUB_DIR/count" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$STUB_DIR/count"
    { echo "ENVFILE cid$n"; cat "$envf"; echo "END cid$n"; } >> "$log"
    echo "$envf" > "$STUB_DIR/envpath.cid$n"
    echo "cid$n"; exit 0 ;;
  start)
    [ ! -e "$(cat "$STUB_DIR/envpath.$last" 2>/dev/null)" ] || echo "ENVLEFT $last" >> "$log"
    v="STUB_EXIT_$last"; code="\${!v:-0}"; echo "$code" > "$STUB_DIR/exit.$last"; exit "$code" ;;
  inspect)
    case "$*" in
      *State.Status*) v="STUB_STATE_$last"; echo "\${!v:-exited}" ;;
      *State.ExitCode*) cat "$STUB_DIR/exit.$last" ;;
    esac
    exit 0 ;;
  wait) cat "$STUB_DIR/exit.$last"; exit 0 ;;
  # The source argument decides (cp -a - CID:/tmp/ reads the pipe): a receiver
  # that left it unread could exit first and SIGPIPE the sender (review pass 3).
  cp)
    if [ "\${@: -2:1}" = - ]; then
      case "$last" in
        *:/repo) tar -tf - > "$STUB_DIR/code.\${last%%:*}" 2>/dev/null || cat > /dev/null ;;
        *) cat > /dev/null ;;
      esac
    else echo tarbytes; fi
    exit 0 ;;
  rm) exit 0 ;;
esac
exit 0
`;

const root = mkdtempSync(join(tmpdir(), "ob1-test-tier-sh-"));
// Removed however the run ends, a kill included (its logs hold the fixtures' env files).
const cleanup = () => rmSync(root, { recursive: true, force: true });
process.on("exit", cleanup);
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(sig, () => { cleanup(); process.exit(128 + ({ SIGINT: 2, SIGTERM: 15, SIGHUP: 1 } as const)[sig]); });
const bin = join(root, "bin");
Bun.spawnSync(["mkdir", "-p", bin]);
for (const name of ["docker", "podman"]) {
  writeFileSync(join(bin, name), STUB);
  chmodSync(join(bin, name), 0o755);
}
// Two brains' env files, each with a password of its own and keys tier.ts never reads.
const PA = "pa0aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const PB = "pb0bbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const envA = join(root, "a.env");
const envB = join(root, "b.env");
writeFileSync(envA, `POSTGRES_PASSWORD=${PA}\nOB1_COMPARE_KEY=ck-a\nOB1_EMBEDDING_MODEL=model-a\n`);
writeFileSync(envB, `OB1_EMBEDDING_MODEL=model-b\nOB1_EMBEDDING_API_KEY=ek-b\nOB1_METADATA_MODEL=mm-b\nOB1_LLM_API_KEY=lk-b\nOB1_WORKER_KEY=wk-b\nOB1_AUTH_OPERATOR_PASSWORD=op-b\nOB1_COMPARE_KEY=ck-b\nOB1_PLUGINS=x\nPOSTGRES_PASSWORD=${PB}\nOB1_TIER=canary\nOB1_LLM_BASE_URL=http://u:p@llm:11434/v1\n`);

type Run = { code: number; err: string; out: string; log: string };
let runN = 0;
const run = (args: string[], extraEnv: Record<string, string> = {}): Run => {
  const dir = join(root, `run${++runN}`);
  Bun.spawnSync(["mkdir", "-p", dir]);
  const logFile = join(dir, "log");
  writeFileSync(logFile, "");
  const env: Record<string, string> = { PATH: `${bin}:/usr/bin:/bin`, HOME: root, TMPDIR: dir, STUB_LOG: logFile, STUB_DIR: dir, ...extraEnv };
  const p = Bun.spawnSync(["bash", TIER_SH, "--runtime", "docker", ...args], { env, stdout: "pipe", stderr: "pipe" });
  return { code: p.exitCode ?? -1, err: p.stderr.toString(), out: p.stdout.toString(), log: readFileSync(logFile, "utf8") };
};
const argvLines = (r: Run) => r.log.split("\n").filter((l) => l.startsWith("ARGV "));
const creates = (r: Run) => argvLines(r).filter((l) => l.startsWith("ARGV create "));
const envOf = (r: Run, cid: string) => r.log.match(new RegExp(`ENVFILE ${cid}\\n([\\s\\S]*?)\\nEND ${cid}`))?.[1] ?? "";
const networksOf = (line: string) => [...line.matchAll(/--network (\S+)/g)].map((m) => m[1]);

// canary.sh's call: stable's env file for --from, the canary's for --to, each side's network named.
const CANARY = ["--env-file", envB, "--from-env-file", envA, "--project", "pb", "--network", "pb_data", "--from-network", "pa_data", "--refresh", "--from", "postgres", "--to", "postgres", "--tier", "canary"];
{
  const r = run(CANARY);
  const [src, dst] = creates(r);
  ok(r.code === 0, `canary.sh's call runs through (exit ${r.code}: ${r.err.trim().split("\n").pop()})`);
  ok(creates(r).length === 2 && JSON.stringify(networksOf(src ?? "")) === '["pa_data"]' && JSON.stringify(networksOf(dst ?? "")) === '["pb_data"]',
    `two containers, the source on the --from side's network alone and the target on the --to side's alone (${creates(r).map((l) => networksOf(l).join(",")).join(" | ")})`);
  const s = envOf(r, "cid1"), t = envOf(r, "cid2");
  ok(s.includes(PA) && !s.includes(PB) && s.split("\n").filter(Boolean).every((l) => /^(TIER_FROM_URL|OB1_ENV_FILES)=/.test(l)),
    `the source half's env file holds --from's URL alone, with stable's password and never the canary's (${s.split("\n").map((l) => l.split("=")[0]).join(",")})`);
  ok(t.includes(PB) && !t.includes(PA), "the target half's env file holds the canary's password and never stable's");
  const tNames = t.split("\n").filter(Boolean).map((l) => l.split("=")[0]).sort();
  ok(JSON.stringify(tNames) === JSON.stringify(["OB1_ALLOW_REMOTE_DB", "OB1_EMBEDDING_MODEL", "OB1_ENV_FILES", "OB1_PLUGINS", "OB1_TIER", "POSTGRES_PASSWORD", "TIER_TO_URL"]),
    `the target half gets the settings a migration reads, by name, and no key (${tNames.join(",")})`);
  ok(/sh -c .* tier --refresh --tier canary$/.test(src ?? "") && /sh -c .* tier --refresh --tier canary$/.test(dst ?? ""), "both halves get the arguments the wrapper does not read (a bad one is refused before the dump)");
  ok(/--label ob1\.tier-half=source/.test(src ?? "") && /--label ob1\.tier-half=target/.test(dst ?? ""), "each half is labelled with its side");
  // The checkout is not mounted: each half is handed git's list of the code,
  // which no env file is on (review pass 4: the mount carried both brains').
  ok(!creates(r).some((l) => / -v | --volume |--mount /.test(l)), "no create mounts anything (the checkout's env files would ride a mount)");
  const code = (cid: string) => { try { return readFileSync(join(root, `run${runN}`, `code.${cid}`), "utf8").split("\n").filter(Boolean); } catch { return []; } };
  for (const cid of ["cid1", "cid2"]) {
    const files = code(cid);
    ok(files.includes("db/tier.ts") && files.includes("db/migrate.ts") && files.some((f) => f.startsWith("server-portable/")) && files.some((f) => /^plugins\/[^/]+\/index\.ts$/.test(f)) && !files.some((f) => /(^|\/)\.env($|\.)/.test(f) && !/\.example$/.test(f)) && !files.some((f) => f.startsWith("deploy/")),
      `${cid} is handed the code tier.ts runs, from git's list, and no env file (${files.length} files)`);
  }
  ok(/ build .*-t pb-tier:latest/.test(argvLines(r).find((l) => l.startsWith("ARGV build ")) ?? "") && /\bpb-tier:latest\b/.test(src ?? ""), "the image is the --to side's project's, pb-tier");
  const order = argvLines(r).map((l) => l.replace(/^ARGV /, "")).filter((l) => /^(start|cp|rm)\b/.test(l));
  const at = (re: RegExp) => order.findIndex((l) => re.test(l));
  // The two cp's are one pipe's halves, so their order between them is the
  // scheduler's; both come after the source half and before its removal.
  ok(at(/^cp - cid1:\/repo$/) < at(/^start -a cid1$/) && at(/^cp - cid2:\/repo$/) < at(/^start -a cid1$/) && at(/^start -a cid1$/) < at(/^cp cid1:/) && at(/^start -a cid1$/) < at(/^cp -a - cid2:\/tmp\/$/)
      && Math.max(at(/^cp cid1:/), at(/^cp -a - cid2:\/tmp\/$/)) < at(/^rm -f cid1$/) && at(/^rm -f cid1$/) < at(/^start -a cid2$/),
    `the source half runs, its hand-off passes, its container goes, then the target starts (${order.join(" ; ")})`);
  ok(!/pa0a|pb0b/.test(r.out + r.err), "no password on tier.sh's output");
  ok(!r.log.includes("ENVLEFT"), "each half's env file is gone from the host before that half starts");
  ok(!readdirSync(join(root, `run${runN}`)).some((f) => f.startsWith("ob1-tier")), "no temporary env file is left");
}

// The copy rule on a checkout of its own (review passes 5–6): every tracked
// file under the directories, but never an env file's name (a tracked
// .env.example passes) nor a directory (a submodule's gitlink: its .env and
// .git would ride a recursing tar); an untracked one only when it is code, its
// SQL only in a migrations directory; and a tracked file deleted in the work
// tree, listed last, left out without failing the copy.
{
  const scratch = join(root, "checkout");
  const gitEnv = { PATH: "/usr/bin:/bin", HOME: root, GIT_CONFIG_NOSYSTEM: "1" };
  const git = (cwd: string, args: string[]) => Bun.spawnSync(["git", "-c", "user.email=t@t", "-c", "user.name=t", "-c", "protocol.file.allow=always", ...args], { cwd, env: gitEnv });
  for (const d of ["deploy", "db/migrations", "evals", "plugins/demo", "scripts/nested", "server-portable"]) Bun.spawnSync(["mkdir", "-p", join(scratch, d)]);
  writeFileSync(join(scratch, "deploy/tier.sh"), readFileSync(TIER_SH, "utf8"));
  // What tier.sh sources from beside itself (SMD-4335), as a checkout holds it.
  writeFileSync(join(scratch, "deploy/lib.sh"), readFileSync(join(HERE, "lib.sh"), "utf8"));
  writeFileSync(join(scratch, "db/tier.Dockerfile"), "FROM scratch\n");
  for (const f of ["db/tier.ts", "evals/e.ts", "plugins/demo/index.ts", "server-portable/zz.ts"]) writeFileSync(join(scratch, f), "// tracked\n");
  writeFileSync(join(scratch, "db/.env.test"), "POSTGRES_PASSWORD=tracked-leak\n");
  writeFileSync(join(scratch, "db/.env.example"), "POSTGRES_PASSWORD=\n");
  writeFileSync(join(scratch, ".gitignore"), "node_modules/\n");
  // A repository inside, committed and added as a gitlink, with a .env of its own.
  writeFileSync(join(scratch, "scripts/nested/.env"), "SECRET=leak\n");
  writeFileSync(join(scratch, "scripts/nested/tool.ts"), "// a nested repository's file\n");
  git(join(scratch, "scripts/nested"), ["init", "-q"]);
  git(join(scratch, "scripts/nested"), ["add", "-A"]);
  git(join(scratch, "scripts/nested"), ["commit", "-qm", "nested"]);
  git(scratch, ["init", "-q"]);
  git(scratch, ["add", "-A"]);
  git(scratch, ["commit", "-qm", "t"]);
  rmSync(join(scratch, "server-portable/zz.ts"));
  writeFileSync(join(scratch, "db/migrations/092_new.sql"), "-- untracked migration\n");
  writeFileSync(join(scratch, "db/backup.sql"), "-- a stray dump\n");
  writeFileSync(join(scratch, "db/notes.json"), "{}\n");
  writeFileSync(join(scratch, "db/.env.ts"), "// an env file's name, code's extension\n");
  Bun.spawnSync(["mkdir", "-p", join(scratch, "db/node_modules/pkg")]);
  writeFileSync(join(scratch, "db/node_modules/pkg/index.ts"), "// ignored: an installed package\n");
  const gitlink = git(scratch, ["ls-files", "-s", "scripts/nested"]).stdout.toString();
  const run = () => {
    const dir = join(root, `run${++runN}`);
    Bun.spawnSync(["mkdir", "-p", dir]);
    writeFileSync(join(dir, "log"), "");
    const env: Record<string, string> = { PATH: `${bin}:/usr/bin:/bin`, HOME: root, TMPDIR: dir, STUB_LOG: join(dir, "log"), STUB_DIR: dir };
    const r = Bun.spawnSync(["bash", join(scratch, "deploy/tier.sh"), "--runtime", "docker", ...CANARY], { env, stdout: "pipe", stderr: "pipe" });
    let files: string[] = [];
    try { files = readFileSync(join(dir, "code.cid1"), "utf8").split("\n").filter(Boolean).sort(); } catch { /* none */ }
    return { code: r.exitCode, err: r.stderr.toString().trim().split("\n").pop(), files };
  };
  const first = run();
  ok(/^160000 /.test(gitlink), `the fixture's nested repository is a gitlink (${gitlink.trim().slice(0, 20)})`);
  ok(first.code === 0, `a checkout with a tracked file deleted last in git's list still copies (exit ${first.code}: ${first.err})`);
  ok(JSON.stringify(first.files) === JSON.stringify(["db/.env.example", "db/migrations/092_new.sql", "db/tier.Dockerfile", "db/tier.ts", "evals/e.ts", "plugins/demo/index.ts"]),
    `the tracked files and the untracked migration go in, and nothing else: no tracked or untracked env file's name, no submodule, no ignored file, no stray .sql, no .json, no deleted file (${first.files.join(", ")})`);
  // With no untracked code, the deleted tracked file is the last thing listed:
  // the loop must not take its absence as its status (pipefail would fail the copy).
  rmSync(join(scratch, "db/migrations/092_new.sql"));
  rmSync(join(scratch, "db/.env.ts"));
  const second = run();
  ok(second.code === 0, `…and copies when that deleted file is the last one git lists (exit ${second.code}: ${second.err})`);
}

// A failed source half stops the run: no hand-off, no target, its status.
{
  const r = run(CANARY, { STUB_EXIT_cid1: "3" });
  const lines = argvLines(r);
  ok(r.code === 3 && !lines.some((l) => /^ARGV cp (cid1:\/tmp\/handoff|-a )/.test(l)) && !lines.some((l) => l === "ARGV start -a cid2"), `a source half that fails ends the run with its status, before the hand-off and the target (exit ${r.code})`);
  ok(lines.some((l) => /^ARGV rm -f cid1/.test(l)) && lines.some((l) => /^ARGV rm -f .*cid2|^ARGV rm -f cid2/.test(l)), "…and both containers are removed");
}
// A target half that never ran says so.
{
  const r = run(CANARY, { STUB_STATE_cid2: "created" });
  ok(r.code === 1 && /a tier half's container did not run to its end/.test(r.err), `a half whose container never ran is named and fails (exit ${r.code})`);
}
// One project, no --from flags: both halves on its network, one password.
{
  const r = run(["--env-file", envB, "--project", "pb", "--refresh", "--from", "postgres", "--to", "postgres/working", "--tier", "working"]);
  ok(r.code === 0 && creates(r).every((l) => JSON.stringify(networksOf(l)) === '["pb_data"]'), `one project: both halves on its data network (exit ${r.code})`);
}

// Refusals: exit 2, before anything is built or made.
const refused = (what: string, args: string[], re: RegExp, extraEnv: Record<string, string> = {}) => {
  const r = run(args, extraEnv);
  ok(r.code === 2 && re.test(r.err) && !argvLines(r).some((l) => /^ARGV (build|create) /.test(l)), `${what}: refused, exit 2, nothing made (exit ${r.code}: ${r.err.trim().split("\n")[0]})`);
};
refused("--from on another project's network with no --from-env-file", ["--env-file", envB, "--project", "pb", "--from-project", "pa", "--refresh", "--from", "postgres", "--to", "postgres"], /--from is on pa_data, not --to's network, and no --from-env-file gives its password/);
refused("…and by --from-network", ["--env-file", envB, "--project", "pb", "--from-network", "pa_data", "--refresh", "--from", "postgres", "--to", "postgres"], /no --from-env-file gives its password/);
refused("a shell COMPOSE_PROJECT_NAME beside --from-env-file", ["--env-file", envB, "--from-env-file", envA, "--refresh", "--from", "postgres", "--to", "postgres"], /COMPOSE_PROJECT_NAME is set in the shell/, { COMPOSE_PROJECT_NAME: "x" });
refused("--handoff", [...CANARY, "--handoff", "/x"], /--handoff is tier\.sh's own/);
refused("a list of networks", ["--env-file", envB, "--network", "pb_data,pa_data", "--refresh", "--from", "postgres", "--to", "postgres"], /--network takes one network name/);
for (const flag of ["--network", "--project", "--from-network", "--from-project", "--env-file", "--from-env-file", "--runtime", "--from", "--to"]) {
  refused(`${flag}=VALUE`, ["--env-file", envB, "--refresh", "--from", "postgres", "--to", "postgres", `${flag}=x`], new RegExp(`give ${flag} VALUE, not ${flag}=VALUE`));
}
refused("--diff", ["--env-file", envB, "--diff", "--from", "a", "--to", "b"], /--diff runs over HTTP now/);
refused("--diff ahead of a list of networks (an old command line)", ["--env-file", envB, "--network", "a_data,b_data", "--diff", "--from", "a", "--to", "b"], /--diff runs over HTTP now/);
refused("--from-project with --from-network", ["--env-file", envB, "--from-env-file", envA, "--project", "pb", "--from-project", "pa", "--from-network", "pa_data", "--refresh", "--from", "postgres", "--to", "postgres"], /--from-project and --from-network both name/);
refused("--from-env-file with both sides on one network (a canary file naming no project)", ["--env-file", envB, "--from-env-file", envA, "--refresh", "--from", "postgres", "--to", "postgres"], /--from-env-file names another brain, but both sides come out on stubproject_data/);
refused("no verb", ["--env-file", envB, "--from", "postgres", "--to", "postgres"], /tier\.sh runs one of --refresh and --promote/);
refused("POSTGRES_PASSWORD in the shell beside --from-env-file", CANARY, /POSTGRES_PASSWORD is set in the shell/, { POSTGRES_PASSWORD: "x" });
// The project read, lib.sh's (SMD-4335): a file no compose reads is refused with tier.sh's own sentence, naming
// the flag and the command that shows compose's reason, and none of compose's words, which can quote a value.
{
  const r = run(["--env-file", envB, "--refresh", "--from", "postgres", "--to", "postgres"], { STUB_COMPOSE_FAILS: "secret-in-the-file" });
  ok(r.code === 2 && r.err.includes(`could not read the stack's project from ${envB} through compose; name it with --project, or run \`docker compose --env-file ${envB} -f ${join(HERE, "compose.yaml")} config --quiet\` to see compose's reason.`) && !(r.out + r.err).includes("secret-in-the-file"),
    `an env file no compose reads: refused, exit 2, the command named, compose's words dropped (exit ${r.code}: ${r.err.trim()})`);
  const f = run(["--env-file", envB, "--from-env-file", envA, "--project", "pb", "--refresh", "--from", "postgres", "--to", "postgres"], { STUB_COMPOSE_FAILS: "secret-in-the-file" });
  ok(f.code === 2 && f.err.includes(`from ${envA} through compose; name it with --from-project,`) && !(f.out + f.err).includes("secret-in-the-file"), `…and --from-env-file's, naming --from-project (exit ${f.code}: ${f.err.trim()})`);
}
refused("a project no compose project takes, from the env file", ["--env-file", envB, "--refresh", "--from", "postgres", "--to", "postgres"], new RegExp(`the project \\(COMPOSE_PROJECT_NAME in ${envB.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}, or compose\\.yaml's open-brain\\) takes a compose project name \\(lower-case letters, digits, - and _\\): 'Bad Name'`), { STUB_PROJECT: "Bad Name" });
refused("…and from the shell's COMPOSE_PROJECT_NAME", ["--env-file", envB, "--refresh", "--from", "postgres", "--to", "postgres"], /the project \(COMPOSE_PROJECT_NAME in the shell, which wins over \S+b\.env\) takes a compose project name/, { STUB_PROJECT: "-x", COMPOSE_PROJECT_NAME: "-x" });
// lib.sh's runtime pick: a --runtime not on PATH; no --runtime where neither docker nor podman is; and, with no
// --runtime, the one it picks.
{
  const pick = (path: string, args: string[] = [], env: Record<string, string> = {}) => {
    const p = Bun.spawnSync(["/bin/bash", TIER_SH, ...args, "--env-file", envB, "--refresh", "--from", "postgres", "--to", "postgres"], { env: { PATH: path, HOME: root, ...env }, stdout: "pipe", stderr: "pipe" });
    return { code: p.exitCode, err: p.stderr.toString() };
  };
  // A PATH of its own: the tools named, from /usr/bin and /bin, and the links given.
  const pathOf = (name: string, tools: string[], links: Record<string, string> = {}) => {
    const dir = join(root, name);
    Bun.spawnSync(["mkdir", "-p", dir]);
    for (const tool of tools) { const at = Bun.which(tool, { PATH: "/usr/bin:/bin" }); if (at) Bun.spawnSync(["ln", "-sf", at, join(dir, tool)]); }
    for (const [link, to] of Object.entries(links)) Bun.spawnSync(["ln", "-sf", to, join(dir, link)]);
    return dir;
  };
  let p = pick(`${bin}:/usr/bin:/bin`, ["--runtime", "nerdctl"]);
  ok(p.code === 2 && p.err === "--runtime nerdctl is not on PATH.\n", `a --runtime not on PATH: exit 2, saying so (exit ${p.code}: ${p.err.trim()})`);
  p = pick(pathOf("none", ["git", "sed", "dirname", "head", "tr", "mkdir"]));
  ok(p.code === 2 && p.err === "neither docker nor podman is on PATH.\n", `no --runtime, and neither docker nor podman on PATH: exit 2, saying so (exit ${p.code}: ${p.err.trim()})`);
  // With no --runtime, the runtime picked is docker where both are on PATH, and podman where it alone is: read from
  // the command the project read's refusal names, so neither stub gets past compose.
  const named = (path: string) => {
    const dir = join(root, `pick${++runN}`);
    Bun.spawnSync(["mkdir", "-p", dir]);
    writeFileSync(join(dir, "log"), "");
    return pick(path, [], { STUB_LOG: join(dir, "log"), STUB_DIR: dir, STUB_COMPOSE_FAILS: "x" });
  };
  const podOnly = pathOf("podman-only", ["sed", "head", "tr", "cat", "grep", "dirname", "mkdir"], { podman: join(bin, "podman") });
  const both = named(`${bin}:/usr/bin:/bin`), pod = named(podOnly);
  ok(both.code === 2 && both.err.includes("or run `docker compose --env-file"), `no --runtime, docker and podman on PATH: docker (exit ${both.code}: ${both.err.trim()})`);
  ok(pod.code === 2 && pod.err.includes("or run `podman compose --env-file"), `no --runtime, podman alone on PATH: podman (exit ${pod.code}: ${pod.err.trim()})`);
}
// tier.sh where lib.sh is not beside it, or does not parse: exit 2, saying so, before any runtime is called.
{
  for (const [what, lib] of [["no lib.sh beside it", null], ["a lib.sh with a merge's conflict marks", `<<<<<<< HEAD\n${readFileSync(join(HERE, "lib.sh"), "utf8")}=======\n>>>>>>> theirs\n`]] as const) {
    const d = join(root, `nolib${++runN}`);
    Bun.spawnSync(["mkdir", "-p", join(d, "deploy")]);
    writeFileSync(join(d, "deploy/tier.sh"), readFileSync(TIER_SH, "utf8"));
    if (lib !== null) writeFileSync(join(d, "deploy/lib.sh"), lib);
    const logFile = join(d, "log");
    writeFileSync(logFile, "");
    const p = Bun.spawnSync(["bash", join(d, "deploy/tier.sh"), "--runtime", "docker", ...CANARY], { env: { PATH: `${bin}:/usr/bin:/bin`, HOME: root, TMPDIR: d, STUB_LOG: logFile, STUB_DIR: d }, stdout: "pipe", stderr: "pipe" });
    const err = p.stderr.toString();
    ok(p.exitCode === 2 && err.includes(`deploy/lib.sh is not beside tier.sh (in ${join(d, "deploy")}), or this bash cannot parse it`) && readFileSync(logFile, "utf8") === "", `tier.sh with ${what}: exit 2, saying so, no runtime called (exit ${p.exitCode}: ${err.trim().split("\n").pop()})`);
    // …and --help answers without it: the test comes once the arguments are read.
    const h = Bun.spawnSync(["bash", join(d, "deploy/tier.sh"), "--help"], { env: { PATH: `${bin}:/usr/bin:/bin`, HOME: root }, stdout: "pipe", stderr: "pipe" });
    ok(h.exitCode === 2 && h.stderr.toString().includes("Run db/tier.ts's --refresh and --promote") && !h.stderr.toString().includes("lib.sh"), `…and with ${what}, --help answers as it does with it (exit ${h.exitCode})`);
  }
}
// lib.sh's container lookup (SMD-4738), which canary.sh and canary-upgrade.sh call: lib.sh sourced under
// `set -euo pipefail`, as they source it, with a runtime stub of its own that logs each call and answers ps and
// inspect as its environment says.
{
  const LOOKUP_STUB = `#!/bin/bash
line="ARGV"; for a in "$@"; do line="$line $a"; done
printf '%s\\n' "$line" >> "$STUB_LOG"
[ -z "\${STUB_FAILS:-}" ] || { echo "Cannot connect to the container runtime" >&2; exit 125; }
case "$1" in
  ps) printf '%s' "\${STUB_PS:-}" ;;
  inspect) [ -n "\${STUB_STATE:-}" ] || { echo "Error: no such container $4" >&2; exit 125; }; echo "$STUB_STATE" ;;
esac
`;
  const dir = join(root, "lookup");
  Bun.spawnSync(["mkdir", "-p", join(dir, "bin")]);
  writeFileSync(join(dir, "bin/docker"), LOOKUP_STUB);
  chmodSync(join(dir, "bin/docker"), 0o755);
  const lib = join(HERE, "lib.sh");
  const call = (statement: string, env: Record<string, string> = {}) => {
    const logFile = join(dir, `log${++runN}`);
    writeFileSync(logFile, "");
    const p = Bun.spawnSync(["bash", "-c", `set -euo pipefail; RUNTIME=docker; HERE=${JSON.stringify(dir)}; . ${JSON.stringify(lib)}; ${statement}`], { env: { PATH: `${join(dir, "bin")}:/usr/bin:/bin`, STUB_LOG: logFile, ...env }, stdout: "pipe", stderr: "pipe" });
    return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString(), log: readFileSync(logFile, "utf8") };
  };
  const P = "label=com.docker.compose.project=pb --filter label=com.docker.compose.service=coordinator";
  // Each choice, as the runtime is asked it: running or every container, one-offs left out unless asked for.
  for (const [choice, argv] of [
    ["", `ps -q --filter ${P} --filter label=com.docker.compose.oneoff=False`],
    [" --all", `ps -aq --filter ${P} --filter label=com.docker.compose.oneoff=False`],
    [" --oneoffs", `ps -q --filter ${P}`],
    [" --all --oneoffs", `ps -aq --filter ${P}`],
    [" --oneoffs --all", `ps -aq --filter ${P}`],
  ] as const) {
    const r = call(`containers_of pb coordinator${choice}`, { STUB_PS: "cid-a\ncid-b\n" });
    ok(r.code === 0 && r.log === `ARGV ${argv}\n` && r.out === "cid-a\ncid-b\n" && r.err === "", `containers_of pb coordinator${choice}: asks \`${argv}\` and prints every id (${JSON.stringify(r)})`);
  }
  let r = call("containers_of pb coordinator --stopped");
  ok(r.code === 2 && r.err === "containers_of: no such choice: --stopped\n" && r.log === "", `containers_of with a choice it has not: exit 2, saying so, no runtime called (${JSON.stringify(r)})`);
  // A runtime that fails fails the lookup, so a caller can tell it from no container.
  for (const choice of ["", " --oneoffs"]) {
    r = call(`ids="$(containers_of pb coordinator${choice})" || echo "failed $?"`, { STUB_FAILS: "1" });
    ok(r.out === "failed 125\n", `containers_of pb coordinator${choice} where the runtime fails: fails with its status (${JSON.stringify(r)})`);
  }
  r = call("services_of pb", { STUB_PS: "api\ncoordinator\n" });
  ok(r.code === 0 && r.log === `ARGV ps --filter label=com.docker.compose.project=pb --format {{.Label "com.docker.compose.service"}}\n` && r.out === "api\ncoordinator\n", `services_of pb: every running container's service, one-offs not left out (${JSON.stringify(r)})`);
  r = call(`s="$(services_of pb)" || echo "failed $?"`, { STUB_FAILS: "1" });
  ok(r.out === "failed 125\n", `services_of where the runtime fails: fails with its status (${JSON.stringify(r)})`);
  // status_of: nothing for no id, with no call; the runtime's word; nothing where inspect fails. running: 0 on running alone.
  r = call(`echo "[$(status_of "")]"`, { STUB_STATE: "running" });
  ok(r.out === "[]\n" && r.log === "", `status_of with no id: nothing, and no runtime call (${JSON.stringify(r)})`);
  r = call(`echo "[$(status_of cid-a)]"`, { STUB_STATE: "restarting" });
  ok(r.out === "[restarting]\n" && r.log === "ARGV inspect --format {{.State.Status}} cid-a\n", `status_of: the runtime's word for the state (${JSON.stringify(r)})`);
  // Read into a variable, as the callers read it, so a failure would end the shell under set -e.
  r = call(`s="$(status_of cid-gone)"; echo "[$s]"`);
  ok(r.code === 0 && r.out === "[]\n" && r.err === "", `status_of a container that is gone: nothing, and no failure (${JSON.stringify(r)})`);
  r = call("if running cid-a; then echo yes; else echo no; fi", { STUB_STATE: "running" });
  const restarting = call("if running cid-a; then echo yes; else echo no; fi", { STUB_STATE: "restarting" });
  ok(r.out === "yes\n" && restarting.out === "no\n", `running: 0 on running, 1 on restarting, which docker calls Running too (${r.out.trim()}, ${restarting.out.trim()})`);
  // canary.sh's own container_of, its lines taken from the file whole: the service's running container, a `compose
  // run` one-off left out (the ticket's fix), and its name as the runtime gives it.
  const canarySh = readFileSync(join(HERE, "canary.sh"), "utf8");
  const containerOf = canarySh.match(/^container_of\(\) \{\n[\s\S]*?^\}\n/m)?.[0];
  ok(containerOf !== undefined, "canary.sh defines container_of() at a line's start, closed by a `}` of its own");
  if (containerOf) {
    // Two services, each answered with two ids: the lookup is the service asked for, and the name is the first id's.
    for (const service of ["api", "postgres"]) {
      r = call(`${containerOf}\ncontainer_of pb ${service}`, { STUB_PS: `cid-${service}-first\ncid-${service}-second\n`, STUB_STATE: `/pb-${service}-1` });
      ok(r.code === 0 && r.out === `pb-${service}-1\n` && r.log === `ARGV ps -q --filter label=com.docker.compose.project=pb --filter label=com.docker.compose.service=${service} --filter label=com.docker.compose.oneoff=False\nARGV inspect -f {{.Name}} cid-${service}-first\n`,
        `canary.sh's container_of pb ${service} asks for the service's running container, one-offs left out, and names the first it is given (${JSON.stringify(r)})`);
    }
  }
}
{
  // A postgres:// --from on another network carries its own password: not refused.
  const r = run(["--env-file", envB, "--project", "pb", "--from-network", "pa_data", "--refresh", "--from", "postgres://postgres:given@postgres:5432/openbrain", "--to", "postgres"]);
  ok(r.code === 0 && !envOf(r, "cid1").includes(PB), `a postgres:// --from on another network runs, with --to's password nowhere in the source half (exit ${r.code})`);
}

console.log(`test-tier-sh: ${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
