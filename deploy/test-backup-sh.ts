#!/usr/bin/env bun
/**
 * test-backup-sh.ts — deploy/backup.sh against stubs (SMD-5685), hermetic.
 *
 * The script under test is the real file, beside the real lib.sh, run with a stub `docker` (and `podman`, a link to
 * it), `aws`, `age`, `security`, `osascript` and `df` first on PATH and nothing else of the caller's environment but
 * the system's own tools. Each stub logs its calls. The runtime stub answers only calls of the exact shape it knows
 * and records any other, which fails the row. The aws stub keeps a bucket as a directory, and records each call's
 * AWS_* environment and the mode of the credentials file it was handed. So each row reads what the script did, and
 * did not do, with no container, no bucket and no key. The upload key's secret is held to appear in no argument of
 * any stub, no AWS_* variable, nothing the script printed, and no file left behind.
 *
 *   bun deploy/test-backup-sh.ts
 */

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

process.umask(0o022);
const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(HERE, "backup.sh");

let pass = 0;
let fail = 0;
const ok = (cond: boolean, msg: string): void => {
  if (cond) pass++;
  else { fail++; console.error(`  ✗ ${msg}`); }
};

const SECRET = "Sup3rS3cretNeverPrintThis0123456789abcd";
const KEY_ID = "0041a2b3c4d5e6f70000000001";
const RECIPIENT = "age1ql3z7hjy54pw3hyww5ayyfg7zqgvc7w3j2elw8zmrj2kg5sfn9aqmcac8p";
const BUCKET = "ob1-backups-test";

const root = mkdtempSync(join(tmpdir(), "ob1-test-backup-sh-"));
const cleanup = (): void => { try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ } };
process.on("exit", cleanup);
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(sig, () => { cleanup(); process.exit(130); });

const RUNTIME_STUB = `#!/bin/bash
S="$STUB_DIR"; me="$(basename "$0")"
line="$me"; for a in "$@"; do line="$line $a"; done
printf '%s\\n' "$line" >> "$S/calls"
state() { [ ! -f "$S/$1" ] || printf '%s\\n' "$(<"$S/$1")"; }
bad() { echo "stub runtime: unexpected call: $line" >&2; printf '%s\\n' "$line" >> "$S/unexpected"; exit 97; }
P="$(state project)"; P="\${P:-open-brain}"
case "$1" in
  compose)
    cat > /dev/null
    envf=""; prev=""; for a in "$@"; do [ "$prev" = --env-file ] && envf="$a"; prev="$a"; done
    n="$(sed -n 's/^COMPOSE_PROJECT_NAME=//p' "$envf")"
    echo "name: \${n:-open-brain}"; exit 0 ;;
  ps)
    [ "$(state runtime)" != down ] || { echo "Cannot connect to the container runtime" >&2; exit 125; }
    [ $# -eq 8 ] && [ "$2 $3 $4 $5 $6 $7 $8" = "-q --filter label=com.docker.compose.project=$P --filter label=com.docker.compose.service=postgres --filter label=com.docker.compose.oneoff=False" ] || bad
    case "$(state pgs)" in none) ;; two) echo cid-pg; echo cid-pg2 ;; *) echo cid-pg ;; esac
    exit 0 ;;
  exec)
    if [ "$2" = -i ]; then
      [ $# -eq 5 ] && [ "$3 $4 $5" = "cid-pg pg_restore --list" ] || bad
      body="$(cat)"
      case "$(state restore)" in
        fails) echo "pg_restore: error: input file does not appear to be a valid archive" >&2; exit 1 ;;
        nothoughts) echo ";"; echo "1; 0 0 ENCODING - ENCODING"; exit 0 ;;
      esac
      case "$body" in *"FAKE DUMP"*) ;; *) echo "pg_restore: error: not a dump" >&2; exit 1 ;; esac
      echo "; Archive created at 2026-12-28"; echo "4321; 0 16385 TABLE DATA public thoughts postgres"; echo "4322; 0 16390 TABLE DATA public thought_audit postgres"; exit 0
    fi
    [ "$2" = cid-pg ] || bad
    case "$3" in
      printenv) [ $# -eq 4 ] && [ "$4" = POSTGRES_DB ] || bad; d="$(state dbname)"; echo "\${d:-openbrain}" ;;
      psql) [ $# -eq 10 ] && [ "$4 $5 $6 $7 $8 $9" = "-U postgres -d openbrain -X -tAc" ] || bad
        case "\${10}" in
          "SELECT count(*) FROM thoughts") n="$(state thoughts)"; n="\${n:-6000}"; echo "$n"; echo $((n + 2)) > "$S/thoughts" ;;
          "SELECT count(*) FROM thought_audit") n="$(state audit)"; n="\${n:-24000}"; echo "$n"; echo $((n + 3)) > "$S/audit" ;;
          "SELECT pg_database_size(current_database())") echo 405765143 ;;
          *) bad ;;
        esac ;;
      pg_dump) [ $# -eq 7 ] && [ "$4 $5 $6 $7" = "-U postgres -Fc openbrain" ] || bad
        case "$(state dump)" in
          fails) printf 'PARTIAL'; echo "pg_dump: error: connection lost" >&2; exit 1 ;;
          empty) ;;
          hangs) printf 'PARTIAL'; : > "$S/hanging"; exec /bin/sleep 30 ;;
          *) echo "FAKE DUMP $(date +%s%N)" ;;
        esac ;;
      *) bad ;;
    esac
    exit 0 ;;
  *) bad ;;
esac
`;

const AWS_STUB = `#!/bin/bash
S="$STUB_DIR"
line="aws"; for a in "$@"; do line="$line $a"; done
printf '%s\\n' "$line" >> "$S/calls"
env | grep '^AWS_' | sort > "$S/aws.env.$(date +%s%N)"
c="$AWS_SHARED_CREDENTIALS_FILE"
if [ -f "$c" ]; then
  ls -ln "$c" | awk '{ print $1 }' >> "$S/aws.credmode"
  if grep -qxF "aws_secret_access_key = $(<"$S/secret")" "$c" && grep -qxF "[ob1-backup]" "$c"; then echo yes >> "$S/aws.credok"; else echo no >> "$S/aws.credok"; fi
else echo none >> "$S/aws.credmode"
fi
while [ "\${1:-}" = --endpoint-url ] || [ "\${1:-}" = --region ]; do shift 2; done
state() { [ ! -f "$S/$1" ] || printf '%s\\n' "$(<"$S/$1")"; }
case "$1 $2" in
  "s3 cp")
    [ "$3 $4" = "--only-show-errors --no-progress" ] || { echo "aws stub: bad cp $line" >&2; exit 97; }
    [ "$(state cp)" != fails ] || { echo "upload failed: Could not connect to the endpoint URL" >&2; exit 1; }
    dst="\${6#s3://}"; mkdir -p "$S/store/$(dirname "$dst")"; cp "$5" "$S/store/$dst" ;;
  "s3api head-object")
    [ "$3 $5 $7 $8 $9 \${10}" = "--bucket --key --query ContentLength --output text" ] || { echo "aws stub: bad head $line" >&2; exit 97; }
    f="$S/store/$4/$6"; [ -f "$f" ] || { echo "Not Found" >&2; exit 254; }
    if [ "$(state head)" = short ]; then echo 7; else wc -c < "$f" | tr -d ' '; fi ;;
  "s3api list-objects-v2")
    [ "$3 $5 $7 $8 $9 \${10} \${11} \${12}" = "--bucket --prefix --max-items 1 --query Contents[].Key --output text" ] || { echo "aws stub: bad list $line" >&2; exit 97; }
    [ "$(state list)" != fails ] || { echo "AccessDenied" >&2; exit 1; }
    k="$(cd "$S/store/$4" 2>/dev/null && find . -type f | sed 's|^\\./||' | grep "^$6" | head -n 1)"
    echo "\${k:-None}" ;;
  *) echo "aws stub: unexpected $line" >&2; exit 97 ;;
esac
`;

const AGE_STUB = `#!/bin/bash
S="$STUB_DIR"
line="age"; for a in "$@"; do line="$line $a"; done
printf '%s\\n' "$line" >> "$S/calls"
[ "$1 $2 $4" = "--encrypt -r -o" ] && [ $# -eq 6 ] || { echo "age stub: bad call" >&2; exit 97; }
[ ! -f "$S/agefails" ] || { echo "age: error: bad recipient" >&2; exit 1; }
{ printf 'age-encryption.org/v1\\n-> X25519 %s\\n' "$3"; cat "$6"; } > "$5"
`;

const SECURITY_STUB = `#!/bin/bash
S="$STUB_DIR"
line="security"; for a in "$@"; do line="$line $a"; done
printf '%s\\n' "$line" >> "$S/calls"
[ "$1 $2 $4 $6" = "find-generic-password -s -a -w" ] && [ $# -eq 6 ] || { echo "security stub: bad call" >&2; exit 97; }
[ ! -f "$S/nokeychain" ] || { echo "security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain." >&2; exit 44; }
cat "$S/secret"
`;

const OSASCRIPT_STUB = `#!/bin/bash
S="$STUB_DIR"
printf '%s\\n' "\${@: -2:1}" >> "$S/notified"
`;

const DF_STUB = `#!/bin/bash
S="$STUB_DIR"
f="$(cat "$S/freekb" 2>/dev/null || echo 900000000)"
echo "Filesystem 1024-blocks Used Available Capacity Mounted on"
echo "/dev/disk3s5 970000000 100 $f 50% /"
`;

type Opts = {
  args: string[];
  state?: Record<string, string>;
  config?: string | null; // null: no settings file
  noAge?: boolean;
  noOsascript?: boolean;
  seed?: (dir: string) => void;
  status?: string;
  envFile?: string;
  async?: boolean;
};
type Result = { code: number; out: string; err: string; sb: string; stub: string; dir: string; calls: string[]; notified: string[]; unexpected: string };

let n = 0;
const goodConfig = (extra = ""): string =>
  `# test settings\nBUCKET=${BUCKET}\nENDPOINT=https://s3.us-west-004.backblazeb2.com\nREGION=us-west-004\nPREFIX=open-brain\nKEY_ID=${KEY_ID}\nSECRET_KEYCHAIN=open-brain-backup\nAGE_RECIPIENT=${RECIPIENT}\n${extra}`;

function sandbox(o: Opts): { sb: string; stub: string; dir: string; env: Record<string, string>; argv: string[] } {
  const sb = join(root, `row ${++n}`);
  const stub = join(sb, "stub");
  const bin = join(sb, "bin");
  const home = join(sb, "home");
  mkdirSync(stub, { recursive: true }); mkdirSync(bin, { recursive: true }); mkdirSync(home, { recursive: true });
  const put = (name: string, body: string): void => { writeFileSync(join(bin, name), body); chmodSync(join(bin, name), 0o755); };
  put("docker", RUNTIME_STUB);
  symlinkSync(join(bin, "docker"), join(bin, "podman"));
  put("aws", AWS_STUB);
  if (!o.noAge) put("age", AGE_STUB);
  put("security", SECURITY_STUB);
  if (!o.noOsascript) put("osascript", OSASCRIPT_STUB);
  put("df", DF_STUB);
  writeFileSync(join(stub, "secret"), SECRET + "\n");
  for (const [k, v] of Object.entries(o.state ?? {})) writeFileSync(join(stub, k), v);
  const envFile = join(sb, "stack.env");
  writeFileSync(envFile, o.envFile ?? "POSTGRES_PASSWORD=never-print-this-password\n");
  const backups = join(sb, "my backups");
  const dir = join(backups, "nightly");
  const conf = join(sb, "backup.conf");
  if (o.config !== null) writeFileSync(conf, o.config ?? goodConfig());
  if (o.seed || o.status !== undefined) { mkdirSync(dir, { recursive: true, mode: 0o700 }); }
  if (o.status !== undefined) writeFileSync(join(dir, "open-brain.status"), o.status);
  o.seed?.(dir);
  const env = { PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: home, STUB_DIR: stub, LANG: "C" };
  const argv = ["/bin/bash", SCRIPT, "--env-file", envFile, "--runtime", "docker", "--backups", backups, "--config", conf, ...o.args];
  return { sb, stub, dir, env, argv };
}

function read(p: string): string { try { return readFileSync(p, "utf8"); } catch { return ""; } }
function lines(p: string): string[] { return read(p).split("\n").filter(Boolean); }
function collect(sb: string, stub: string, dir: string, code: number, out: string, err: string): Result {
  return { code, out, err, sb, stub, dir, calls: lines(join(stub, "calls")), notified: lines(join(stub, "notified")), unexpected: read(join(stub, "unexpected")) };
}

function run(o: Opts): Result {
  const { sb, stub, dir, env, argv } = sandbox(o);
  const p = Bun.spawnSync(argv, { env, stdout: "pipe", stderr: "pipe" });
  return collect(sb, stub, dir, p.exitCode ?? -1, p.stdout.toString(), p.stderr.toString());
}

/** Every file under a directory, recursively. */
function walk(d: string): string[] {
  if (!existsSync(d)) return [];
  const outp: string[] = [];
  for (const e of readdirSync(d, { withFileTypes: true })) {
    const p = join(d, e.name);
    if (e.isDirectory()) outp.push(...walk(p)); else outp.push(p);
  }
  return outp;
}

/** The secret in nothing the script printed, no stub's argv, no AWS_* variable, and no file left (bar the stubs' own). */
function noSecret(r: Result, label: string): void {
  ok(!r.out.includes(SECRET) && !r.err.includes(SECRET), `${label}: the secret was printed`);
  ok(!r.calls.some((c) => c.includes(SECRET)), `${label}: the secret was an argument`);
  for (const f of readdirSync(r.stub).filter((x) => x.startsWith("aws.env."))) ok(!read(join(r.stub, f)).includes(SECRET), `${label}: the secret was in aws's environment`);
  const left = walk(join(r.sb, "my backups")).filter((f) => read(f).includes(SECRET));
  ok(left.length === 0, `${label}: the secret is in a file left behind: ${left.join(", ")}`);
}

const dumps = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile() && /^open-brain-nightly-\d{8}T\d{6}Z\.dump$/.test(e.name)).map((e) => e.name).sort() : []);
const leftovers = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir).filter((f) => f.startsWith(".")) : []);
const status = (dir: string): Record<string, string> => Object.fromEntries(lines(join(dir, "open-brain.status")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
const mode = (p: string): number => statSync(p).mode & 0o777;
const stampOf = (d: Date): string => d.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
const now = (): number => Math.floor(Date.now() / 1000);

// ── usage errors: exit 2, no call made ───────────────────────────────────────────────────────────────────────────
for (const [args, why] of [
  [[], "no command"],
  [["frobnicate"], "an unknown command"],
  [["--nope", "run"], "an unknown option"],
  [["run", "status"], "two commands"],
  [["--stale-hours", "0", "status"], "--stale-hours 0"],
  [["--stale-hours", "2x", "status"], "--stale-hours not a number"],
  [["--reserve-mb", "-1", "run"], "--reserve-mb negative"],
  [["--at", "24:00", "plist"], "--at 24:00"],
  [["--if-due", "status"], "--if-due without run"],
  [["--env-file"], "--env-file without a value"],
] as [string[], string][]) {
  const r = run({ args });
  ok(r.code === 2, `${why}: exit 2, got ${r.code} (${r.err.trim()})`);
  ok(!r.calls.some((c) => !c.startsWith("docker compose")), `${why}: a call beyond compose's name read was made: ${r.calls.join(" | ")}`);
  ok(!existsSync(r.dir), `${why}: the nightly directory was made`);
}
{
  const r = run({ args: ["run"], envFile: "COMPOSE_PROJECT_NAME=Bad Name\n" });
  ok(r.code === 2 && r.err.includes("no compose project name"), `a project name compose would refuse: exit 2 and said (${r.code}: ${r.err.trim()})`);
}

// ── a good run: dump, check, keep, encrypt, upload daily and the month's first ──────────────────────────────────
{
  const r = run({ args: ["run"], state: { thoughts: "6047", audit: "23933" } });
  ok(r.code === 0, `good run: exit 0, got ${r.code}: ${r.err}`);
  ok(r.unexpected === "", `good run: unexpected runtime calls: ${r.unexpected}`);
  const d = dumps(r.dir);
  ok(d.length === 1, `good run: one dump, got ${d.join(",")}`);
  ok(d.length === 1 && mode(join(r.dir, d[0])) === 0o600, "good run: the dump is mode 0600");
  ok(mode(r.dir) === 0o700, `good run: the nightly directory is mode 0700, got ${mode(r.dir).toString(8)}`);
  ok(d.length === 1 && read(join(r.dir, d[0])).startsWith("FAKE DUMP"), "good run: the dump holds pg_dump's output");
  ok(leftovers(r.dir).length === 0, `good run: files left: ${leftovers(r.dir).join(",")}`);
  const st = status(r.dir);
  ok(st.dump === d[0], `good run: status names the dump (${st.dump})`);
  ok(st.thoughts === "6047:6049" && st.audit === "23933:23936", `good run: counts before and after recorded (${st.thoughts}, ${st.audit})`);
  ok(st.last_run === "ok", `good run: last_run ok (${st.last_run})`);
  ok(Math.abs(Number(st.dump_at) - now()) < 60 && Math.abs(Number(st.upload_at) - now()) < 60, "good run: dump_at and upload_at are now");
  const daily = `open-brain/open-brain/daily/${d[0]}.age`;
  const monthly = `open-brain/open-brain/monthly/${d[0]}.age`;
  ok(st.upload === `s3://${BUCKET}/${daily}`, `good run: status names the upload (${st.upload})`);
  const stored = join(r.stub, "store", BUCKET, daily);
  ok(existsSync(stored) && read(stored).startsWith("age-encryption.org/v1"), "good run: the daily copy is stored, an age file");
  ok(existsSync(stored) && read(stored).includes(`X25519 ${RECIPIENT}`), "good run: encrypted to the settings' recipient");
  ok(existsSync(join(r.stub, "store", BUCKET, monthly)), "good run: the month's first copy is stored under monthly/");
  ok(st.upload_bytes === String(statSync(stored).size), "good run: upload_bytes is the stored size");
  // Order: counts, dump, list, counts; then the upload after the dump is in place.
  const i = (s: string): number => r.calls.findIndex((c) => c.includes(s));
  ok(i("pg_dump") > i("FROM thoughts") && i("pg_restore") > i("pg_dump") && i("age --encrypt") > i("pg_restore") && i("s3 cp") > i("age --encrypt"), `good run: steps in order: ${r.calls.join(" | ")}`);
  ok(r.calls.some((c) => c === `security find-generic-password -s open-brain-backup -a ${KEY_ID} -w`), "good run: the secret is read from the Keychain item named");
  ok(r.calls.filter((c) => c.startsWith("aws ")).every((c) => c.startsWith("aws --endpoint-url https://s3.us-west-004.backblazeb2.com --region us-west-004 ")), "good run: every aws call names the endpoint and region");
  ok(lines(join(r.stub, "aws.credmode")).every((m) => m.startsWith("-rw-------") && m.length <= 11), `good run: the credentials file is mode 0600 (${read(join(r.stub, "aws.credmode")).trim()})`);
  ok(lines(join(r.stub, "aws.credok")).length > 0 && lines(join(r.stub, "aws.credok")).every((m) => m === "yes"), "good run: the credentials file holds the key under [ob1-backup]");
  const envs = readdirSync(r.stub).filter((f) => f.startsWith("aws.env.")).map((f) => read(join(r.stub, f)));
  ok(envs.length > 0 && envs.every((e) => e.includes("AWS_CONFIG_FILE=/dev/null\n") && e.includes("AWS_PROFILE=ob1-backup\n") && !/AWS_ACCESS_KEY_ID|AWS_SECRET_ACCESS_KEY|AWS_SESSION_TOKEN/.test(e)), "good run: aws reads no other config or profile, and no key from its environment");
  ok(r.notified.length === 0, `good run: no warning (${r.notified.join(" | ")})`);
  ok(!existsSync(join(r.dir, ".lock")), "good run: the lock is gone");
  noSecret(r, "good run");
}

// ── the month's second run: no second monthly copy ───────────────────────────────────────────────────────────────
{
  const r = run({
    args: ["run"],
    seed: () => {},
  });
  // A second run in the same sandbox, by hand, a second later: a dump's name is its second, and the script refuses
  // to replace one.
  Bun.sleepSync(1100);
  const p = Bun.spawnSync(["/bin/bash", SCRIPT, "--env-file", join(r.sb, "stack.env"), "--runtime", "docker", "--backups", join(r.sb, "my backups"), "--config", join(r.sb, "backup.conf"), "run"], { env: { PATH: `${join(r.sb, "bin")}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: join(r.sb, "home"), STUB_DIR: r.stub, LANG: "C" }, stdout: "pipe", stderr: "pipe" });
  if (p.exitCode !== 0) console.error(p.stderr.toString());
  ok(p.exitCode === 0, `second run: exit 0, got ${p.exitCode}`);
  const monthly = walk(join(r.stub, "store", BUCKET, "open-brain", "open-brain", "monthly"));
  const daily = walk(join(r.stub, "store", BUCKET, "open-brain", "open-brain", "daily"));
  ok(monthly.length === 1, `second run: still one monthly copy, got ${monthly.length}`);
  ok(daily.length === 2, `second run: a daily copy per run, got ${daily.length}`);
  ok(dumps(r.dir).length === 1, `second run: the day's earlier dump pruned locally, its newest kept (${dumps(r.dir).join(",")})`);
}

// ── failures before the dump is in place: the last good dump stands, the warning is raised ───────────────────────
const OLD = "open-brain-nightly-20261227T093000Z.dump";
const seedOld = (dir: string): void => { writeFileSync(join(dir, OLD), "OLD GOOD DUMP"); chmodSync(join(dir, OLD), 0o600); };
const oldStatus = `dump=${OLD}\ndump_at=${now() - 3600 * 30}\ndump_bytes=130000000\nthoughts=1:1\naudit=2:2\nupload=s3://${BUCKET}/x\nupload_at=${now() - 3600 * 30}\nupload_bytes=1\nlast_run=ok\nlast_run_at=${now() - 3600 * 30}\n`;
for (const [state, why, words] of [
  [{ dump: "fails" }, "pg_dump fails", "pg_dump failed"],
  [{ dump: "empty" }, "pg_dump writes nothing", "pg_dump wrote nothing"],
  [{ restore: "fails" }, "pg_restore can't read it", "pg_restore could not read"],
  [{ restore: "nothoughts" }, "the listing holds no thoughts", "no data for the thoughts table"],
  [{ freekb: String(1024 * 1024) }, "the disk is too full", "MiB free and a dump needs"],
  [{ pgs: "none" }, "no postgres container", "no running postgres container"],
  [{ pgs: "two" }, "two postgres containers", "more than one running postgres"],
  [{ runtime: "down" }, "the runtime is down", "does not answer"],
] as [Record<string, string>, string, string][]) {
  const r = run({ args: ["run"], state, seed: seedOld, status: oldStatus });
  ok(r.code === 1, `${why}: exit 1, got ${r.code}`);
  ok(r.err.includes("backup: WARNING the backup failed:") && r.err.includes(words), `${why}: the warning says why (${r.err.trim()})`);
  ok(r.notified.length === 1 && r.notified[0].includes(words), `${why}: one notification saying why (${r.notified.join(" | ")})`);
  ok(JSON.stringify(dumps(r.dir)) === JSON.stringify([OLD]) && read(join(r.dir, OLD)) === "OLD GOOD DUMP", `${why}: the last good dump stands alone and whole (${dumps(r.dir).join(",")})`);
  ok(leftovers(r.dir).length === 0, `${why}: files left: ${leftovers(r.dir).join(",")}`);
  const st = status(r.dir);
  ok(st.dump === OLD && st.last_run?.startsWith("failed: ") === true, `${why}: status keeps the good dump and records the failure (${st.dump}, ${st.last_run})`);
  ok(!r.calls.some((c) => c.startsWith("aws ") || c.startsWith("age ")), `${why}: nothing was uploaded`);
  if (why === "the disk is too full") ok(!r.calls.some((c) => c.includes("pg_dump")), "the disk is too full: pg_dump never ran");
  ok(r.unexpected === "", `${why}: unexpected runtime calls: ${r.unexpected}`);
}

// ── failures off the machine: the new dump is kept, the upload not recorded, the warning raised ──────────────────
for (const [o, why, words] of [
  [{ state: { cp: "fails" } }, "the upload fails", "the upload to"],
  [{ state: { head: "short" } }, "the stored size differs", "bytes where"],
  [{ state: { list: "fails" } }, "the monthly listing fails", "could not be listed"],
  [{ state: { agefails: "1" } }, "age fails", "age could not encrypt"],
  [{ state: { nokeychain: "1" } }, "no Keychain item", "the Keychain holds no item"],
  [{ noAge: true }, "no age on PATH", "age is not on PATH"],
  [{ config: null }, "no settings file", "no off-machine copy is set up"],
  [{ config: goodConfig().replace(`BUCKET=${BUCKET}`, "BUCKET=Bad_Bucket") }, "a bad bucket", "BUCKET is missing"],
  [{ config: goodConfig().replace("https://s3", "http://s3") }, "an http endpoint", "ENDPOINT must be an https"],
  [{ config: goodConfig().replace("https://s3.us-west-004.backblazeb2.com", "http://127.0.0.1.example.com") }, "http on a name that starts like loopback", "ENDPOINT must be an https"],
  [{ config: goodConfig().replace(RECIPIENT, "age1short") }, "a bad recipient", "AGE_RECIPIENT is missing"],
  [{ config: goodConfig().replace("PREFIX=open-brain", "PREFIX=a/../b") }, "a prefix with ..", "PREFIX must be"],
  [{ config: goodConfig().replace(`KEY_ID=${KEY_ID}`, "KEY_ID=") }, "no key id", "KEY_ID is missing"],
  [{ config: goodConfig().replace("SECRET_KEYCHAIN=open-brain-backup", "") }, "no secret source", "neither SECRET_KEYCHAIN nor SECRET_FILE"],
] as [Partial<Opts>, string, string][]) {
  const r = run({ args: ["run"], seed: seedOld, status: oldStatus, ...o });
  ok(r.code === 1, `${why}: exit 1, got ${r.code}`);
  ok(r.err.includes("backup: WARNING the backup failed:") && r.err.includes(words), `${why}: the warning says why (${r.err.trim()})`);
  ok(r.notified.length === 1, `${why}: one notification (${r.notified.length})`);
  const d = dumps(r.dir);
  ok(d.length === 2 && d.includes(OLD), `${why}: the new dump is kept beside the old (${d.join(",")})`);
  const st = status(r.dir);
  // The monthly listing comes after the daily copy landed and was checked: that upload is recorded.
  const wantUpload = why === "the monthly listing fails" ? `s3://${BUCKET}/open-brain/open-brain/daily/${st.dump}.age` : `s3://${BUCKET}/x`;
  ok(st.dump !== OLD && st.upload === wantUpload, `${why}: status records the new dump and ${why === "the monthly listing fails" ? "the daily upload" : "no upload"} (${st.dump}, ${st.upload})`);
  ok(leftovers(r.dir).length === 0, `${why}: files left (credentials or the encrypted copy): ${leftovers(r.dir).join(",")}`);
  noSecret(r, why);
}

{
  const r = run({ args: ["run"], config: goodConfig().replace("https://s3.us-west-004.backblazeb2.com", "http://127.0.0.1:9000") });
  ok(r.code === 0 && r.calls.some((c) => c.startsWith("aws --endpoint-url http://127.0.0.1:9000 ")), `http on loopback: taken (${r.code}: ${r.err.trim()})`);
}

// ── the secret from a file ───────────────────────────────────────────────────────────────────────────────────────
for (const [m, good] of [[0o600, true], [0o644, false], [0o640, false]] as [number, boolean][]) {
  const secretFile = join(root, `secret-${m.toString(8)}`);
  writeFileSync(secretFile, SECRET + "\n"); chmodSync(secretFile, m);
  const r = run({ args: ["run"], config: goodConfig().replace("SECRET_KEYCHAIN=open-brain-backup", `SECRET_FILE=${secretFile}`) });
  ok(r.code === (good ? 0 : 1), `secret file mode ${m.toString(8)}: exit ${good ? 0 : 1}, got ${r.code}: ${r.err.trim()}`);
  if (!good) ok(r.err.includes("can be read by others"), `secret file mode ${m.toString(8)}: said`);
  ok(!r.calls.some((c) => c.startsWith("security ")), `secret file mode ${m.toString(8)}: the Keychain is not asked`);
  noSecret(r, `secret file mode ${m.toString(8)}`);
}
{
  const r = run({ args: ["run"], config: goodConfig("SECRET_FILE=/nonexistent\n") });
  ok(r.code === 1 && r.err.includes("both SECRET_KEYCHAIN and SECRET_FILE"), `both secret sources: refused (${r.err.trim()})`);
}

// ── a nightly directory made open by someone else is made private ───────────────────────────────────────────────
{
  const r = run({ args: ["--local-only", "run"], config: null, seed: (dir) => { chmodSync(dir, 0o755); } });
  ok(r.code === 0 && mode(r.dir) === 0o700, `an open nightly directory: made 0700 (${r.code}, ${mode(r.dir).toString(8)})`);
}

// ── --local-only ─────────────────────────────────────────────────────────────────────────────────────────────────
{
  const r = run({ args: ["--local-only", "run"], config: null });
  ok(r.code === 0, `--local-only: exit 0, got ${r.code}: ${r.err}`);
  ok(dumps(r.dir).length === 1 && !r.calls.some((c) => c.startsWith("aws ") || c.startsWith("age ") || c.startsWith("security ")), "--local-only: a dump and no off-machine step");
  ok(r.notified.length === 0, "--local-only: no warning");
}

// ── retention: this job's names alone, 7 days, 4 ISO weeks, 6 months, and the newest ─────────────────────────────
function isoWeek(ymd: string): string {
  const d = new Date(Date.UTC(+ymd.slice(0, 4), +ymd.slice(4, 6) - 1, +ymd.slice(6, 8)));
  const day = (d.getUTCDay() + 6) % 7; // Monday 0
  d.setUTCDate(d.getUTCDate() - day + 3); // the Thursday of its week
  const year = d.getUTCFullYear();
  const jan4 = new Date(Date.UTC(year, 0, 4));
  const week = 1 + Math.round(((d.getTime() - jan4.getTime()) / 86400000 - 3 + ((jan4.getUTCDay() + 6) % 7)) / 7);
  return `${year}-${String(week).padStart(2, "0")}`;
}
function expectKept(names: string[], newest: string): Set<string> {
  const keep = new Set<string>();
  const days = new Set<string>(), weeks = new Set<string>(), months = new Set<string>();
  for (const nm of [...names].sort().reverse()) {
    const d = nm.slice("open-brain-nightly-".length, "open-brain-nightly-".length + 8);
    let k = nm === newest;
    if (!days.has(d) && days.size < 7) { days.add(d); k = true; }
    const w = isoWeek(d);
    if (!weeks.has(w) && weeks.size < 4) { weeks.add(w); k = true; }
    const m = d.slice(0, 6);
    if (!months.has(m) && months.size < 6) { months.add(m); k = true; }
    if (k) keep.add(nm);
  }
  return keep;
}
{
  const others = [
    "open-brain-nightly-20200101T000000Z.dump.bak",
    "open-brain-nightly-2020010T000000Z.dump",
    "other-nightly-20200101T000000Z.dump",
    "stable-pre-v2.4.0-20261221T214803Z.dump",
    "open-brain-canary-before-24bf601-20261228T140537Z.dump",
    ".env-copy",
  ];
  const seeded: string[] = [];
  const r = run({
    args: ["--local-only", "run"],
    seed: (dir) => {
      const t0 = Date.now();
      for (let i = 1; i <= 420; i++) {
        const nm = `open-brain-nightly-${stampOf(new Date(t0 - i * 86400000))}.dump`;
        seeded.push(nm); writeFileSync(join(dir, nm), "x");
      }
      // Two on one recent day, the later one kept by its day.
      const extra = `open-brain-nightly-${stampOf(new Date(t0 - 2 * 86400000 - 3600000))}.dump`;
      seeded.push(extra); writeFileSync(join(dir, extra), "x");
      for (const o of others) writeFileSync(join(dir, o), "keep me");
      writeFileSync(join(dirname(dir), "open-brain-nightly-20200101T000000Z.dump"), "outside the nightly directory");
      // A link of the job's own name to an old regular file: pruning would remove it, were links not passed over.
      writeFileSync(join(dirname(dir), "linked-target"), "a file elsewhere");
      symlinkSync(join(dirname(dir), "linked-target"), join(dir, "open-brain-nightly-20190101T000000Z.dump"));
    },
  });
  ok(r.code === 0, `retention: exit 0, got ${r.code}: ${r.err}`);
  const now_ = dumps(r.dir);
  const newest = now_[now_.length - 1];
  const want = expectKept([...seeded, newest], newest);
  ok(JSON.stringify([...want].sort()) === JSON.stringify(now_), `retention: kept exactly the 7/4/6 set and the newest:\n    want ${[...want].sort().join(" ")}\n    got  ${now_.join(" ")}`);
  ok(now_.length >= 7 && now_.length <= 18, `retention: between 7 and 18 kept, got ${now_.length}`);
  for (const o of others) ok(existsSync(join(r.dir, o)), `retention: ${o} is left alone`);
  ok(existsSync(join(dirname(r.dir), "open-brain-nightly-20200101T000000Z.dump")), "retention: a file outside the nightly directory is left alone");
  ok(existsSync(join(r.dir, "open-brain-nightly-20190101T000000Z.dump")) && read(join(dirname(r.dir), "linked-target")) === "a file elsewhere", "retention: a symlink of the job's name, and its target, are left alone");
}

// ── staleness ────────────────────────────────────────────────────────────────────────────────────────────────────
{
  // --if-due with a fresh dump and an old off-machine copy: no dump, the copy's age said, exit 1.
  const st = `dump=${OLD}\ndump_at=${now() - 3600 * 10}\nupload=s3://${BUCKET}/x\nupload_at=${now() - 3600 * 60}\nlast_run=ok\nlast_run_at=${now() - 3600 * 10}\n`;
  const r = run({ args: ["--if-due", "run"], seed: seedOld, status: st });
  ok(r.code === 1, `--if-due, a stale copy: exit 1, got ${r.code}`);
  ok(!r.calls.some((c) => c.includes("pg_dump")), "--if-due, a fresh dump: no dump taken");
  ok(r.notified.length === 1 && r.notified[0].includes("off-machine copy of open-brain is 60 hours old"), `--if-due: the copy's age is the warning (${r.notified.join(" | ")})`);
  const s = run({ args: ["status"], seed: seedOld, status: st });
  ok(s.code === 1 && s.err.includes("60 hours old") && s.notified.length === 0, `status, a stale copy: exit 1, said, no notification (${s.code}: ${s.err.trim()})`);
  const l = run({ args: ["--local-only", "status"], seed: seedOld, status: st });
  ok(l.code === 0, `status --local-only, a fresh dump and a stale copy: exit 0, got ${l.code}: ${l.err.trim()}`);
}
{
  // --if-due with a dump 21 hours old: due, a dump taken.
  const st = `dump=${OLD}\ndump_at=${now() - 3600 * 21}\nupload_at=${now() - 3600 * 21}\n`;
  const r = run({ args: ["--if-due", "run"], seed: seedOld, status: st });
  ok(r.code === 0 && dumps(r.dir).length === 2, `--if-due, a dump 21 hours old: a dump taken (${r.code}, ${dumps(r.dir).length}): ${r.err}`);
}
{
  // --if-due with a fresh status whose dump file is gone: due.
  const st = `dump=${OLD}\ndump_at=${now() - 3600}\nupload_at=${now() - 3600}\n`;
  const r = run({ args: ["--if-due", "run"], status: st });
  ok(r.code === 0 && dumps(r.dir).length === 1, `--if-due, the status's dump missing: a dump taken (${r.code})`);
}
{
  const r = run({ args: ["status"] });
  ok(r.code === 1 && r.out.includes("no backup of open-brain has run") && r.err.includes("no good dump"), `status, never run: exit 1, said (${r.code}: ${r.out.trim()} / ${r.err.trim()})`);
  ok(r.calls.every((c) => c.startsWith("docker compose")), "status: reads no container");
}
{
  // A good run with no osascript: the warning on stderr alone.
  const st = `dump=${OLD}\ndump_at=${now() - 3600 * 10}\nupload_at=${now() - 3600 * 60}\n`;
  const r = run({ args: ["--if-due", "run"], seed: seedOld, status: st, noOsascript: true });
  ok(r.code === 1 && r.err.includes("backup: WARNING"), `no osascript: the warning on stderr (${r.err.trim()})`);
}

// ── the lock ─────────────────────────────────────────────────────────────────────────────────────────────────────
{
  const holder = Bun.spawn(["/bin/sleep", "20"]);
  const r = run({ args: ["run"], seed: (dir) => { mkdirSync(join(dir, ".lock")); writeFileSync(join(dir, ".lock", "pid"), String(holder.pid)); } });
  ok(r.code === 0 && r.out.includes("holds") && !r.calls.some((c) => c.includes("pg_dump")), `a live lock: nothing done, exit 0 (${r.code}: ${r.out.trim()})`);
  ok(existsSync(join(r.dir, ".lock", "pid")), "a live lock: left in place");
  holder.kill();
  const dead = Bun.spawnSync(["/bin/sh", "-c", "echo $$"]).stdout.toString().trim();
  const t = run({ args: ["--local-only", "run"], seed: (dir) => { mkdirSync(join(dir, ".lock")); writeFileSync(join(dir, ".lock", "pid"), dead); } });
  ok(t.code === 0 && t.out.includes("took over a lock") && dumps(t.dir).length === 1, `a dead run's lock: taken over (${t.code}: ${t.out.trim()})`);
  ok(!existsSync(join(t.dir, ".lock")), "a dead run's lock: gone after the run");
  const y = run({ args: ["run"], seed: (dir) => { mkdirSync(join(dir, ".lock")); } });
  ok(y.code === 0 && y.out.includes("holds") && existsSync(join(y.dir, ".lock")), `a fresh lock with no pid yet: held (${y.code}: ${y.out.trim()})`);
}

// ── a signal while pg_dump runs ──────────────────────────────────────────────────────────────────────────────────
{
  const { sb, stub, dir, env, argv } = sandbox({ args: ["run"], state: { dump: "hangs" }, seed: seedOld, status: oldStatus });
  const p = Bun.spawn(argv, { env, stdout: "pipe", stderr: "pipe", detached: true } as Parameters<typeof Bun.spawn>[1]);
  const t0 = Date.now();
  while (!existsSync(join(stub, "hanging")) && Date.now() - t0 < 10000) Bun.sleepSync(50);
  ok(existsSync(join(stub, "hanging")), "signal: pg_dump started");
  try { process.kill(-p.pid, "SIGTERM"); } catch { p.kill("SIGTERM"); }
  const code = await p.exited;
  ok(code === 143, `signal: exit 143, got ${code}`);
  ok(JSON.stringify(dumps(dir)) === JSON.stringify([OLD]) && leftovers(dir).length === 0, `signal: only the old dump, nothing left (${readdirSync(dir).join(",")})`);
  ok(Date.now() - t0 < 15000, "signal: ended promptly");
  void sb;
}

// ── plist ────────────────────────────────────────────────────────────────────────────────────────────────────────
{
  const r = run({ args: ["--at", "04:05", "plist"] });
  ok(r.code === 0, `plist: exit 0, got ${r.code}: ${r.err}`);
  ok(r.out.includes("<key>Label</key><string>org.openbrain.backup.open-brain</string>"), "plist: its label names the project");
  ok(r.out.includes("<key>Hour</key><integer>4</integer><key>Minute</key><integer>5</integer>"), "plist: the hour and minute");
  ok(r.out.includes("<string>--if-due</string>\n    <string>run</string>\n  </array>"), "plist: runs `--if-due run`");
  ok(r.out.includes("<key>RunAtLoad</key><true/>"), "plist: runs at load");
  ok(r.out.includes(`<string>${SCRIPT}</string>`), "plist: the script's absolute path");
  ok(r.out.includes(`/my backups</string>`), "plist: the backups directory");
  ok(r.calls.every((c) => c.startsWith("docker compose")), "plist: touches nothing");
  const amp = run({ args: ["plist"], seed: () => {} });
  void amp;
  const plutil = Bun.spawnSync(["/bin/sh", "-c", "command -v plutil"]).stdout.toString().trim();
  if (plutil) {
    const f = join(root, "test.plist");
    writeFileSync(f, r.out);
    const lint = Bun.spawnSync([plutil, "-lint", f]);
    ok(lint.exitCode === 0, `plist: plutil reads it (${lint.stdout.toString().trim()})`);
  }
}

console.log(`test-backup-sh: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
