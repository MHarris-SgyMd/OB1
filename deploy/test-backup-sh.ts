#!/usr/bin/env bun
/**
 * test-backup-sh.ts — deploy/backup.sh against stubs (SMD-5685), hermetic.
 *
 * The script under test is the real file, beside the real lib.sh, run with a stub `docker` (and `podman`, a link to
 * it), `aws`, `age`, `security`, `osascript`, `df`, `date` and `rm` first on PATH and nothing else of the caller's
 * environment but the system's own tools. `date` and `rm` pass through to the system's, but for the dump's name where
 * a row fixes it, the clock where a row steps it, and the work directory's removal where a row fails it. The runtime,
 * aws, age and security stubs log their calls, and osascript its notifications. The runtime stub answers only calls of
 * the exact shape it knows and records any other, exiting 97. The aws stub keeps a bucket as a directory, its objects'
 * metadata in another, and records each call's whole environment and the mode of the credentials file it was handed.
 * So each row reads what the script did, and did not do, with no container, no bucket and no key. The upload key's
 * secret, and the age private key the restore test reads, are held to appear in no argument of any stub, no variable
 * of aws's environment, nothing the script printed, and no file left behind.
 *
 *   bun deploy/test-backup-sh.ts
 */

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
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
const PQ_RECIPIENT = "age1pq1" + "qpzry9x8gf2tvdw0s3jn54khce6mua7l".repeat(60);
const BUCKET = "ob1-backups-test";
const IDENTITY = "AGE-SECRET-KEY-PQ-1TESTIDENTITYNEVERPRINTTHIS0123456789";
const BRAIN_KEY = "5eb1".repeat(16); // a capture key's shape: 64 hex digits
const ITEM = "11111111-2222-4333-8444-555555555555";
const ITEM2 = "66666666-7777-4888-9999-aaaaaaaaaaaa";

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
case "$1" in
  compose)
    # The restore test asks compose for the postgres image where no postgres runs.
    if [ "$6 $7 $8" = "config --images postgres" ]; then
      [ $# -eq 8 ] && [ "$2" = --env-file ] && [ "$4" = -f ] && [ "\${5##*/}" = compose.yaml ] || bad
      [ "$(state composeimage)" != fails ] || { echo "required variable MCP_ACCESS_KEYS is missing a value" >&2; exit 1; }
      i="$(state composeimage)"
      if [ -f "$S/composenonl" ]; then printf '%s' "\${i:-docker.io/pgvector/pgvector:0.8.6-pg16}"; else echo "\${i:-docker.io/pgvector/pgvector:0.8.6-pg16}"; fi
      exit 0
    fi
    cat > /dev/null
    if [ -f "$S/composefails" ]; then
      c="$(state composecount)"; c="\${c:-0}"; echo $((c + 1)) > "$S/composecount"
      [ "$c" -ge "$(state composefails)" ] || { echo "Cannot connect to Podman: the machine is not running" >&2; exit 125; }
    fi
    envf=""; prev=""; for a in "$@"; do [ "$prev" = --env-file ] && envf="$a"; prev="$a"; done
    n="$(sed -n 's/^COMPOSE_PROJECT_NAME=//p' "$envf")"
    echo "name: \${n:-open-brain}"; exit 0 ;;
  ps)
    [ "$(state runtime)" != down ] || { echo "Cannot connect to the container runtime" >&2; exit 125; }
    # The restore test's leftovers: the containers carrying its two labels (this project, these backups), by name.
    if [ "$2" = -a ]; then
      [ $# -eq 8 ] && [ "$3 $4 $5" = "--filter label=org.openbrain.backup.restore-test=open-brain --filter" ] && [ "$7 $8" = "--format {{.Names}}" ] || bad
      case "$6" in label=org.openbrain.backup.dir=[0-9]*) echo "\${6#label=org.openbrain.backup.dir=}" > "$S/dirtag" ;; *) bad ;; esac
      [ ! -f "$S/leftcontainers" ] || cat "$S/leftcontainers"
      exit 0
    fi
    if [ -f "$S/psslow" ]; then /bin/sleep "$(state psslow)"; echo "Cannot connect to the container runtime" >&2; exit 125; fi
    if [ -f "$S/psslowonce" ] && [ ! -f "$S/psslowdone" ]; then : > "$S/psslowdone"; exec /bin/sleep "$(state psslowonce)"; fi
    if [ -f "$S/downtimes" ]; then
      c="$(state downcount)"; c="\${c:-0}"; echo $((c + 1)) > "$S/downcount"
      [ "$c" -ge "$(state downtimes)" ] || { echo "Cannot connect to the container runtime" >&2; exit 125; }
    fi
    [ $# -eq 8 ] && [ "$2 $3 $4 $5 $6 $7 $8" = "-q --filter label=com.docker.compose.project=open-brain --filter label=com.docker.compose.service=postgres --filter label=com.docker.compose.oneoff=False" ] || bad
    case "$(state pgs)" in none) ;; two) echo cid-pg; echo cid-pg2 ;; *) echo cid-pg ;; esac
    exit 0 ;;
  inspect)
    [ $# -eq 4 ] && [ "$2 $3 $4" = "--format {{.Image}} cid-pg" ] || bad
    i="$(state image)"; echo "\${i:-4b1e3c0d9a7f6e5d4c3b2a19087f6e5d4c3b2a19087f6e5d4c3b2a19087f6e5d}"; exit 0 ;;
  run)
    # The restore test's scratch postgres: on no network, with its two labels, trusting every connection.
    [ $# -eq 17 ] && [ "$2 $3" = "-d --name" ] && [ "$5 $6 $7 $8 $9 \${10} \${11}" = "--network none --shm-size 1g --label org.openbrain.backup.restore-test=open-brain --label" ] && [ "\${13} \${14} \${15} \${16}" = "-e POSTGRES_HOST_AUTH_METHOD=trust -e POSTGRES_DB=restore" ] || bad
    [ "\${12}" = "org.openbrain.backup.dir=$(cat "$S/dirtag" 2>/dev/null)" ] || bad
    case "$4" in open-brain-restore-test-[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]T[0-9][0-9][0-9][0-9][0-9][0-9]Z) ;; *) bad ;; esac
    [ "$(state rtrun)" != fails ] || { echo "Error: docker.io/pgvector/pgvector: image not known" >&2; exit 125; }
    p="$(cat "$S/ageidentitypath" 2>/dev/null)"; if [ -n "$p" ] && [ -e "$p" ]; then echo "$p" >> "$S/identityatrun"; fi
    echo "$4" >> "$S/rtstarted"; echo "\${17}" > "$S/rtimage"; echo cid-rt; exit 0 ;;
  rm)
    [ $# -eq 4 ] && [ "$2 $3" = "-f -v" ] || bad
    # Whether a run's secrets or its decrypted dump still stand as the container goes.
    for w in "$S/../my backups/nightly/".open-brain.work.*; do
      for f in credentials copy.dump identity; do [ ! -e "$w/$f" ] || echo "$4 $f" >> "$S/secretsatrm"; done
    done
    [ "$(state rtrmfails)" != 1 ] || { echo "Error: no container with name or ID found" >&2; exit 125; }
    echo "$4" >> "$S/rtremoved"; exit 0 ;;
  exec)
    # pg_dump, pg_restore and psql run under the container's own timeout, at the run's --step-timeout.
    st="$(state steptimeout)"; st="\${st:-3600}"
    # The restore test's scratch postgres, which a call reaches only once it has been started.
    rt=""; case "$2" in open-brain-restore-test-*) rt="$2" ;; esac
    if [ "$2" = -i ]; then case "$3" in open-brain-restore-test-*) rt="$3" ;; esac; fi
    if [ -n "$rt" ]; then
      grep -qxF "$rt" "$S/rtstarted" 2>/dev/null || bad
      if [ "$2" = -i ]; then
        [ $# -eq 13 ] && [ "$4 $5 $6 $7 $8 $9 \${10} \${11} \${12} \${13}" = "timeout $st pg_restore -U postgres -d restore --no-owner --no-privileges --exit-on-error" ] || bad
        cat > "$S/restored"
        [ "$(state rtrestore)" != fails ] || { echo 'pg_restore: error: could not execute query: ERROR:  type "vector" does not exist' >&2; exit 1; }
        [ "$(state rtrestore)" != badbytes ] || { printf 'pg_restore: error: could not execute query: ERROR:  caf\\303 au lait is broken\\n' >&2; exit 1; }
        # COPY's error, its CONTEXT quoting the row's value raw, a quote inside it.
        [ "$(state rtrestore)" != leaks ] || { echo 'pg_restore: error: COPY failed for table "thoughts": ERROR:  value too long' >&2; echo 'CONTEXT:  COPY thoughts, line 7, column content: "she said "the vault code is 9921" and left"' >&2; exit 1; }
        exit 0
      fi
      if [ "$3" = df ]; then
        [ $# -eq 5 ] && [ "$4 $5" = "-Pk /var/lib/postgresql/data" ] || bad
        f="$(state rtfreekb)"; echo "Filesystem 1024-blocks Used Available Capacity Mounted on"; echo "/dev/vda4 190000000 25000000 \${f:-160000000} 14% /var/lib/postgresql/data"; exit 0
      fi
      if [ "$3" = pg_isready ]; then
        [ $# -eq 10 ] && [ "$4 $5 $6 $7 $8 $9 \${10}" = "-q -h 127.0.0.1 -U postgres -d restore" ] || bad
        # A probe slower than a watchdog whose ticks a row's no-op sleep makes instant: stopped at its limit each time.
        [ ! -f "$S/rtslowprobe" ] || /bin/sleep 0.5
        c="$(state rtreadycount)"; c="\${c:-0}"; echo $((c + 1)) > "$S/rtreadycount"
        n="$(state rtnotready)"; n="\${n:-0}"
        [ "$c" -ge "$n" ] || exit 1
        exit 0
      fi
      [ $# -eq 14 ] && [ "$3 $4 $5 $6" = "timeout -s INT $st" ] && [ "$7 $8 $9 \${10} \${11} \${12} \${13}" = "psql -U postgres -d restore -X -tAc" ] || bad
      case "\${14}" in *";"*) bad ;; esac
      case "\${14}" in
        "SELECT count(*) FROM thoughts") v="$(state rtthoughts)"; echo "\${v:-6000}" ;;
        "SELECT count(*) FROM thought_audit") v="$(state rtaudit)"; echo "\${v:-24000}" ;;
        "SELECT count(*) FROM thoughts WHERE embedding IS NOT NULL") v="$(state rtembedded)"; echo "\${v:-5}" ;;
        *"search_thoughts_keyword(w.word)"*) echo "\${14}" > "$S/rtkeywordsql"; v="$(state rtkeyword)"; echo "\${v:-3}" ;;
        *"match_thoughts("*) echo "\${14}" > "$S/rtnearestsql"; v="$(state rtnearest)"; echo "\${v:-true}" ;;
        *) bad ;;
      esac
      exit 0
    fi
    if [ "$2 $3" = "cid-pg pg_isready" ]; then
      [ $# -eq 6 ] && [ "$4 $5 $6" = "-q -U postgres" ] || bad
      c="$(state readycount)"; c="\${c:-0}"; echo $((c + 1)) > "$S/readycount"
      n="$(state notready)"; n="\${n:-0}"
      [ "$c" -ge "$n" ] || { echo "/var/run/postgresql:5432 - rejecting connections" >&2; exit 1; }
      exit 0
    fi
    if [ "$2" = -i ]; then
      [ "$3" = cid-pg ] && [ "$4 $5" = "timeout $st" ] || bad
      set -- "$1" "$2" "$3" "\${@:6}"
      body="$(cat)"
      if [ $# -eq 6 ] && [ "$4 $5 $6" = "pg_restore -f /dev/null" ]; then
        [ "$(state fullread)" != fails ] || { echo "pg_restore: error: could not read input file: end of file" >&2; exit 1; }
        case "$body" in *"FAKE DUMP"*) exit 0 ;; *) echo "pg_restore: error: not a dump" >&2; exit 1 ;; esac
      fi
      # The listing, its stdin drained after it in the container's own shell.
      [ $# -eq 6 ] && [ "$4 $5" = "sh -c" ] && [ "$6" = 'pg_restore --list; s=$?; cat > /dev/null; exit "$s"' ] || bad
      case "$(state restore)" in
        fails) echo "pg_restore: error: input file does not appear to be a valid archive" >&2; exit 1 ;;
        nothoughts) echo ";"; echo "1; 0 0 ENCODING - ENCODING"; exit 0 ;;
        oldname) echo "4321; 0 16385 TABLE DATA public thoughts_old postgres"; exit 0 ;;
        comment) echo "; note: TABLE DATA public thoughts is absent"; echo "1; 0 0 ENCODING - ENCODING"; exit 0 ;;
        auditonly) echo "4322; 0 16390 TABLE DATA public thought_audit postgres"; exit 0 ;;
      esac
      case "$body" in *"FAKE DUMP"*) ;; *) echo "pg_restore: error: not a dump" >&2; exit 1 ;; esac
      echo "; Archive created at 2026-12-28"; echo "4321; 0 16385 TABLE DATA public thoughts postgres"; echo "4322; 0 16390 TABLE DATA public thought_audit postgres"; exit 0
    fi
    # The restore test asks the running postgres its database's size, in the container's own shell.
    if [ "$2 $3 $4" = "cid-pg sh -c" ]; then
      [ $# -eq 5 ] && [ "$5" = 'timeout -s INT 30 psql -U postgres -d "$POSTGRES_DB" -X -tAc "SELECT pg_database_size(current_database())"' ] || bad
      v="$(state livesize)"; echo "\${v:-1000}"; exit 0
    fi
    # psql's lock limit comes in PGOPTIONS, the one -e the stub takes.
    pgo=""; if [ "$2" = -e ]; then pgo="$3"; set -- "$1" "\${@:4}"; fi
    [ "$2" = cid-pg ] || bad
    # psql and pg_dump under the container's timeout sending INT, so each cancels its query.
    if [ "$3" != printenv ]; then [ "$3 $4 $5 $6" = "timeout -s INT $st" ] || bad; set -- "$1" "$2" "\${@:7}"; fi
    case "$3" in
      printenv) [ $# -eq 4 ] && [ "$4" = POSTGRES_DB ] || bad; echo openbrain ;;
      psql) [ $# -eq 10 ] && [ "$4 $5 $6 $7 $8 $9" = "-U postgres -d openbrain -X -tAc" ] && [ "$pgo" = "PGOPTIONS=-c lock_timeout=60s" ] || bad
        # One statement: psql 15 and later prints every statement's result, so "SET …; SELECT …" answers "SET" first.
        case "\${10}" in *";"*) bad ;; esac
        case "\${10}" in
          "SELECT count(*) FROM thoughts") [ "$(state psql)" != fails ] || { echo "psql: error: connection refused" >&2; exit 2; }
            [ "$(state psql)" != inner124 ] || exit 124
            n="$(state thoughts)"; n="\${n:-6000}"; echo "$n"; echo $((n + 2)) > "$S/thoughts" ;;
          "SELECT count(*) FROM thought_audit") n="$(state audit)"; n="\${n:-24000}"; echo "$n"; echo $((n + 3)) > "$S/audit" ;;
          "SELECT pg_database_size(current_database())") echo 405765143 ;;
          *) bad ;;
        esac ;;
      pg_dump) [ $# -eq 8 ] && [ "$4 $5 $6 $7 $8" = "--lock-wait-timeout=60s -U postgres -Fc openbrain" ] || bad
        case "$(state dump)" in
          fails) printf 'PARTIAL'; echo "pg_dump: error: connection lost" >&2; exit 1 ;;
          empty) ;;
          hangs) printf 'PARTIAL'; echo "$$" > "$S/hanging"; exec /bin/sleep 30 ;;
          hangsterm) printf 'PARTIAL'; echo "$$" > "$S/hanging"; trap 'echo term >> "$S/gotterm"' TERM; while :; do /bin/sleep 1; done ;;
          inner124) printf 'PARTIAL'; exit 124 ;;
          multierr) printf 'first line\nsecond line\n' >&2; exit 1 ;;
          badbytes) printf 'pg_dump: error: caf\\303 au lait\n' >&2; exit 1 ;;
          longerr) printf 'x%.0s' $(seq 1 400) >&2; echo >&2; exit 1 ;;
          blankend) printf 'real error\n\n  \n' >&2; exit 1 ;;
          failslow) /bin/sleep 1.2; echo "pg_dump: error: query failed: out of memory" >&2; exit 1 ;;
          slow) echo dumping >> "$S/dumping"; /bin/sleep 1; echo "FAKE DUMP $$" ;;
          *) echo "FAKE DUMP $(date +%s%N)" ;;
        esac ;;
      *) bad ;;
    esac
    exit 0 ;;
  *) bad ;;
esac
`;

const AWS_STUB = `#!/bin/bash
S="$(cat "$(dirname "$0")/../stubdir")"
line="aws"; for a in "$@"; do line="$line $a"; done
printf '%s\\n' "$line" >> "$S/calls"
env | sort > "$S/aws.env.$(date +%s%N)"
c="$AWS_SHARED_CREDENTIALS_FILE"
if [ -f "$c" ]; then
  ls -ln "$c" | awk '{ print $1 }' >> "$S/aws.credmode"
  if grep -qxF "aws_secret_access_key = $(<"$S/secret")" "$c" && grep -qxF "[ob1-backup]" "$c"; then echo yes >> "$S/aws.credok"; else echo no >> "$S/aws.credok"; fi
else echo none >> "$S/aws.credmode"
fi
while [ "\${1:-}" = --profile ] || [ "\${1:-}" = --endpoint-url ] || [ "\${1:-}" = --region ]; do shift 2; done
state() { [ ! -f "$S/$1" ] || printf '%s\\n' "$(<"$S/$1")"; }
case "$1 $2" in
  "s3 cp")
    [ "$3 $4" = "--only-show-errors --no-progress" ] || { echo "aws stub: bad cp $line" >&2; exit 97; }
    shift 4
    if [ "$1" = --checksum-algorithm ]; then echo "$2" >> "$S/checksums"; shift 2; else echo none >> "$S/checksums"; fi
    meta=""; if [ "$1" = --metadata ]; then meta="$2"; shift 2; fi
    [ $# -eq 2 ] || { echo "aws stub: bad cp $line" >&2; exit 97; }
    [ "$(state cp)" != fails ] || { echo "upload failed: Could not connect to the endpoint URL" >&2; exit 1; }
    [ "$(state cp)" != hangs ] || exec /bin/sleep 30
    dst="\${2#s3://}"; mkdir -p "$S/store/$(dirname "$dst")"; cp "$1" "$S/store/$dst"
    # The object's metadata, kept apart from the store's objects.
    rm -f "$S/meta/$dst"; if [ -n "$meta" ]; then mkdir -p "$S/meta/$(dirname "$dst")"; printf '%s' "$meta" > "$S/meta/$dst"; fi ;;
  "s3api head-object")
    if [ "$8" = "[Metadata.thoughts,Metadata.audit]" ]; then
      [ $# -eq 10 ] && [ "$3 $5 $7 $9 \${10}" = "--bucket --key --query --output text" ] || { echo "aws stub: bad head $line" >&2; exit 97; }
      [ -f "$S/store/$4/$6" ] || { echo "Not Found" >&2; exit 254; }
      m="$(cat "$S/meta/$4/$6" 2>/dev/null)"
      t="$(printf '%s' "$m" | tr ',' '\n' | sed -n 's/^thoughts=//p')"; a="$(printf '%s' "$m" | tr ',' '\n' | sed -n 's/^audit=//p')"
      printf '%s\t%s\n' "\${t:-None}" "\${a:-None}"; exit 0
    fi
    [ "$3 $5 $7 $8 $9 \${10}" = "--bucket --key --query ContentLength --output text" ] || { echo "aws stub: bad head $line" >&2; exit 97; }
    f="$S/store/$4/$6"; [ -f "$f" ] || { echo "Not Found" >&2; exit 254; }
    if [ "$(state head)" = short ]; then echo 7; else echo "  $(wc -c < "$f" | tr -d ' ')  "; fi ;;
  "s3api list-objects-v2")
    # The restore test's listing: every key under the prefix, with its size, a tab between.
    if [ "$7 $8" = "--query Contents[].[Key,Size]" ]; then
      [ $# -eq 10 ] && [ "$3 $5 $9 \${10}" = "--bucket --prefix --output text" ] || { echo "aws stub: bad list $line" >&2; exit 97; }
      [ "$(state rtlist)" != fails ] || { echo "AccessDenied" >&2; exit 1; }
      k="$(cd "$S/store/$4" 2>/dev/null && find . -type f | sed 's|^\\./||' | grep "^$6" | sort)"
      if [ -z "$k" ]; then echo None; else printf '%s\n' "$k" | while IFS= read -r x; do printf '%s\t%s\n' "$x" "$(wc -c < "$S/store/$4/$x" | tr -d ' ')"; done; fi
      exit 0
    fi
    [ "$3 $5 $7 $8 $9 \${10} \${11} \${12}" = "--bucket --prefix --max-items 1 --query Contents[].Key --output text" ] || { echo "aws stub: bad list $line" >&2; exit 97; }
    [ "$(state list)" != fails ] || { echo "AccessDenied" >&2; exit 1; }
    k="$(cd "$S/store/$4" 2>/dev/null && find . -type f | sed 's|^\\./||' | grep "^$6" | head -n 1)"
    echo "\${k:-None}" ;;
  "s3api get-object")
    [ $# -eq 9 ] && [ "$3 $5 $7 $8" = "--bucket --key --checksum-mode ENABLED" ] || { echo "aws stub: bad get $line" >&2; exit 97; }
    [ "$(state getfails)" != 1 ] || { echo "An error occurred (InvalidRequest): checksum mismatch" >&2; exit 254; }
    [ "$(state getnone)" != 1 ] || exit 0
    f="$S/store/$4/$6"; [ -f "$f" ] || { echo "NoSuchKey" >&2; exit 254; }
    if [ "$(state getshort)" = 1 ]; then head -c 30 "$f" > "$9"; else cp "$f" "$9"; fi
    printf '{"ContentLength": %s}\n' "$(wc -c < "$9" | tr -d ' ')" ;;
  *) echo "aws stub: unexpected $line" >&2; exit 97 ;;
esac
`;

const AGE_STUB = `#!/bin/bash
S="$STUB_DIR"
line="age"; for a in "$@"; do line="$line $a"; done
printf '%s\\n' "$line" >> "$S/calls"
if [ "$1" = --decrypt ]; then
  [ "$2 $4" = "-i -o" ] && [ $# -eq 6 ] || { echo "age stub: bad call" >&2; exit 97; }
  echo "$3" > "$S/ageidentitypath"
  # As age 1.4 does: the error, then a line asking for reports of unhelpful errors.
  grep -q '^AGE-SECRET-KEY-' "$3" || { echo "age: error: no identity matched any of the recipients" >&2; echo "age: report unexpected or unhelpful errors at https://filippo.io/age/report" >&2; exit 1; }
  [ ! -f "$S/agedecryptfails" ] || { echo "age: error: no identity matched any of the recipients" >&2; echo "age: report unexpected or unhelpful errors at https://filippo.io/age/report" >&2; exit 1; }
  tail -n +3 "$6" > "$5"; exit 0
fi
[ "$1 $2 $4" = "--encrypt -r -o" ] && [ $# -eq 6 ] || { echo "age stub: bad call" >&2; exit 97; }
[ ! -f "$S/agefails" ] || { echo "age: error: bad recipient" >&2; echo "age: report unexpected or unhelpful errors at https://filippo.io/age/report" >&2; exit 1; }
[ ! -f "$S/agegarbage" ] || { echo "garbage" > "$5"; exit 0; }
[ ! -f "$S/agehangs" ] || { echo "$$" > "$S/agepid"; exec /bin/sleep 30; }
{ printf 'age-encryption.org/v1\\n-> X25519 %s\\n' "$3"; cat "$6"; } > "$5"
`;

const SECURITY_STUB = `#!/bin/bash
S="$STUB_DIR"
line="security"; for a in "$@"; do line="$line $a"; done
printf '%s\\n' "$line" >> "$S/calls"
# Asked without -w (whether the item is there), it answers the attributes alone.
if [ $# -eq 5 ] && [ "$1 $2 $4 $5" = "find-generic-password -s -a brain" ]; then
  [ ! -f "$S/nobrainkey" ] || { echo "security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain." >&2; exit 44; }
  printf 'keychain: "login.keychain-db"\nclass: "genp"\n'; exit 0
fi
if [ $# -eq 5 ] && [ "$1 $2 $4 $5" = "find-generic-password -s -a age" ]; then
  [ ! -f "$S/noagekey" ] || { echo "security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain." >&2; exit 44; }
  printf 'keychain: "login.keychain-db"\nclass: "genp"\n'; exit 0
fi
[ "$1 $2 $4 $6" = "find-generic-password -s -a -w" ] && [ $# -eq 6 ] || { echo "security stub: bad call" >&2; exit 97; }
[ ! -f "$S/nokeychain" ] || { echo "security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain." >&2; exit 44; }
[ ! -f "$S/securityhangs" ] || exec /bin/sleep 30
if [ "$5" = age ]; then
  [ ! -f "$S/noagekey" ] || { echo "security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain." >&2; exit 44; }
  cat "$S/identity"; exit 0
fi
if [ "$5" = brain ]; then
  [ ! -f "$S/nobrainkey" ] || { echo "security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain." >&2; exit 44; }
  cat "$S/brainkey"; exit 0
fi
cat "$S/secret"
`;

const OSASCRIPT_STUB = `#!/bin/bash
S="$STUB_DIR"
# The program must be the notification, its text and title passed as arguments, in that order.
[ "$1|$2|$3|$4|$5|$6|$#" = "-e|on run argv|-e|display notification (item 1 of argv) with title (item 2 of argv)|-e|end run|8" ] || echo "$*" >> "$S/osabad"
printf '%s\\n' "$7" >> "$S/notified"
printf '%s\\n' "$8" >> "$S/titles"
`;

const DF_STUB = `#!/bin/bash
S="$STUB_DIR"
f="$(cat "$S/freekb" 2>/dev/null || echo 900000000)"
echo "Filesystem 1024-blocks Used Available Capacity Mounted on"
if [ -f "$S/dfspace" ]; then echo "//nas/my share 970000000 974000000 $f 50% /"; else echo "/dev/disk3s5 970000000 100 $f 50% /"; fi
`;

// curl, for the brain's item: the script's one call shape alone (any other exits 97). It logs the method and URL, keeps
// each call's config file (the key's header) with its mode and its body, and answers as the row says: brain<route>
// holds the HTTP status on its first line and the body after; braindown, or brain<route>.down, fails to connect.
const CURL_STUB = `#!/bin/bash
S="$STUB_DIR"
if [ $# -ne 25 ] || [ "$1 $2 $3 $4 $5 $6 $7 $8 $9 \${10} \${11} \${12} \${13} \${15} \${17} \${18} \${19} \${21} \${23} \${24}" != "-q -sS --max-time 20 --connect-timeout 5 --max-filesize 1048576 --proto =http,https --noproxy 127.0.0.1,localhost -K -X -H content-type: application/json --data-binary -o -w %{http_code}" ]; then
  echo "curl $*" >> "$S/curlbad"; echo "curl stub: bad call" >&2; exit 97
fi
printf 'curl %s %s\\n' "\${16}" "\${25}" >> "$S/calls"
n="$(cat "$S/curln" 2>/dev/null || echo 0)"; n=$((n + 1)); echo "$n" > "$S/curln"
cp "\${14}" "$S/curlconfig.$n"; ls -ln "\${14}" | awk '{ print $1 }' > "$S/curlconfigmode.$n"
b="\${20}"; cat "\${b#@}" > "$S/curlbody.$n"
case "\${16} \${25}" in
  "POST "*/v1/items/*/status) r=status ;;
  "POST "*/v1/items) r=post ;;
  "PATCH "*/v1/items/*) r=patch ;;
  *) echo "curl \${16} \${25}" >> "$S/curlbad"; echo "curl stub: unexpected" >&2; exit 97 ;;
esac
if [ -f "$S/braindown" ] || [ -f "$S/brain$r.down" ]; then echo "curl: (7) Failed to connect to 127.0.0.1 port 8010 after 0 ms: Couldn't connect to server" >&2; exit 7; fi
id="\${25##*/v1/items/}"; id="\${id%/status}"
if [ -f "$S/brain$r" ]; then code="$(head -n 1 "$S/brain$r")"; tail -n +2 "$S/brain$r" > "\${22}"
else
  code=200
  case "$r" in
    post) printf '{"outcome":"opened","code":null,"item":{"id":"${ITEM}","status":"open","text":"x"}}' > "\${22}" ;;
    patch) printf '{"outcome":"unchanged","code":null,"item":{"id":"%s","status":"open"}}' "$id" > "\${22}" ;;
    status) printf '{"outcome":"changed","code":null,"item":{"id":"%s","status":"done"},"mooted":0}' "$id" > "\${22}" ;;
  esac
fi
printf '%s' "$code"
`;

// rm, failing on a run's work directory where a row says so; every other call to the system's rm.
const RM_STUB = `#!/bin/bash
if [ -f "$STUB_DIR/rmfails" ]; then for a in "$@"; do case "$a" in *.work.??????) echo "rm: \$a: Operation not permitted" >&2; exit 1 ;; esac; done; fi
exec /bin/rm "$@"
`;

// launchctl, for install and uninstall: one agent's label, loaded or not, its run at load's exit as the row says.
const LAUNCHCTL_STUB = `#!/bin/bash
S="$STUB_DIR"
line="launchctl"; for a in "$@"; do line="$line $a"; done
printf '%s\\n' "$line" >> "$S/calls"
state() { [ ! -f "$S/$1" ] || printf '%s\\n' "$(<"$S/$1")"; }
u="gui/$(id -u)"; me="$u/org.openbrain.backup.open-brain"
case "$1" in
  print)
    [ "$2" = "$me" ] && [ -f "$S/agentloaded" ] || { echo "Could not find service" >&2; exit 113; }
    e="$(state agentexit)"; e="\${e:-0}"; [ "$e" != never ] || e="(never exited)"
    printf '\\tstate = not running\\n\\truns = 1\\n\\tlast exit code = %s\\n' "$e" ;;
  bootout)
    [ "$2" = "$me" ] || { echo "launchctl stub: bad bootout $line" >&2; exit 97; }
    [ -f "$S/bootoutstuck" ] || rm -f "$S/agentloaded" ;;
  bootstrap)
    [ "$2" = "$u" ] && [ $# -eq 3 ] || { echo "launchctl stub: bad bootstrap $line" >&2; exit 97; }
    [ ! -f "$S/bootstrapfails" ] || { echo "Bootstrap failed: 5: Input/output error" >&2; exit 5; }
    cp "$3" "$S/agent.loaded.plist"; : > "$S/agentloaded" ;;
  *) echo "launchctl stub: unexpected $line" >&2; exit 97 ;;
esac
`;

// The dump's name from the row's fixed time, and the epoch from a stepped clock, where the row sets them; every other
// call to the system's date.
const DATE_STUB = `#!/bin/bash
if [ -f "$STUB_DIR/stampfails" ] && [ "$*" = "-u +%Y%m%dT%H%M%SZ" ]; then exit 1; fi
if [ -f "$STUB_DIR/stamp" ] && [ "$*" = "-u +%Y%m%dT%H%M%SZ" ]; then cat "$STUB_DIR/stamp"; exit 0; fi
# A clock that runs on by clockstep seconds at each read of the epoch, where a row sets one: a wait by the clock ends
# in a few reads, whatever the machine's speed.
if [ -f "$STUB_DIR/clockstep" ] && [ "$*" = "-u +%s" ]; then
  c="$(cat "$STUB_DIR/clockcount" 2>/dev/null || echo 0)"; echo $((c + 1)) > "$STUB_DIR/clockcount"
  echo $(( $(/bin/date -u +%s) + c * $(cat "$STUB_DIR/clockstep") )); exit 0
fi
exec /bin/date "$@"
`;

type Opts = {
  args: string[];
  state?: Record<string, string>;
  config?: string | null; // null: no settings file
  noAge?: boolean;
  noOsascript?: boolean;
  noLaunchctl?: boolean;
  seed?: (dir: string) => void;
  status?: string;
  envFile?: string;
  env?: Record<string, string>;
};
type Box = { sb: string; stub: string; bin: string; dir: string; backups: string; conf: string; envFile: string; env: Record<string, string>; argv: string[] };
type Result = { code: number; out: string; err: string; sb: string; stub: string; dir: string; calls: string[]; notified: string[]; unexpected: string };

let n = 0;
const goodConfig = (extra = ""): string =>
  `# test settings\nBUCKET=${BUCKET}\nENDPOINT=https://s3.us-west-004.backblazeb2.com\nREGION=us-west-004\nPREFIX=open-brain\nKEY_ID=${KEY_ID}\nSECRET_KEYCHAIN=open-brain-backup\nAGE_RECIPIENT=${RECIPIENT}\n${extra}`;

/** The script's command line: a sandbox's env file, backups directory and settings, then args. */
function argvOf(b: { envFile: string; backups: string; conf: string }, args: string[]): string[] {
  return ["/bin/bash", SCRIPT, "--env-file", b.envFile, "--runtime", "docker", "--backups", b.backups, "--config", b.conf, ...args];
}

function sandbox(o: Opts): Box {
  const sb = join(root, `row ${++n}`);
  const stub = join(sb, "stub");
  const bin = join(sb, "bin");
  const home = join(sb, "home");
  mkdirSync(stub, { recursive: true }); mkdirSync(bin, { recursive: true }); mkdirSync(home, { recursive: true });
  const put = (name: string, body: string): void => { writeFileSync(join(bin, name), body); chmodSync(join(bin, name), 0o755); };
  put("docker", RUNTIME_STUB);
  symlinkSync(join(bin, "docker"), join(bin, "podman"));
  // aws runs under `env -i`: it finds its stub directory by the file stubdir beside its own directory, not by STUB_DIR.
  put("aws", AWS_STUB);
  writeFileSync(join(sb, "stubdir"), stub);
  if (!o.noAge) put("age", AGE_STUB);
  put("security", SECURITY_STUB);
  if (!o.noOsascript) put("osascript", OSASCRIPT_STUB);
  put("df", DF_STUB);
  put("date", DATE_STUB);
  put("rm", RM_STUB);
  put("curl", CURL_STUB);
  if (!o.noLaunchctl) put("launchctl", LAUNCHCTL_STUB);
  writeFileSync(join(stub, "secret"), SECRET + "\n");
  writeFileSync(join(stub, "identity"), IDENTITY + "\n");
  writeFileSync(join(stub, "brainkey"), BRAIN_KEY + "\n");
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
  // With no osascript stub, osascript must be absent, not the system's: /usr/bin/osascript would post a real
  // notification on the machine running the suite. With no launchctl stub, the same for /bin/launchctl, which would
  // load a real agent. The system's tool directories are linked into one of the sandbox's own, those left out, and that
  // stands in for them on PATH.
  let sys = "/usr/bin:/bin:/usr/sbin:/sbin";
  const hidden = [...(o.noOsascript ? ["osascript"] : []), ...(o.noLaunchctl ? ["launchctl", "osascript"] : [])];
  if (hidden.length > 0) {
    const own = join(sb, "sys");
    mkdirSync(own);
    for (const d of ["/usr/bin", "/bin", "/usr/sbin", "/sbin"]) {
      let names: string[] = [];
      try { names = readdirSync(d); } catch { continue; }
      for (const nm of names) if (!hidden.includes(nm) && !existsSync(join(own, nm))) symlinkSync(join(d, nm), join(own, nm));
    }
    sys = own;
  }
  const env = { PATH: `${bin}:${sys}`, HOME: home, STUB_DIR: stub, LANG: "C", ...(o.env ?? {}) };
  const argv = argvOf({ envFile, backups, conf }, o.args);
  return { sb, stub, bin, dir, backups, conf, envFile, env, argv };
}

function read(p: string): string { try { return readFileSync(p, "utf8"); } catch { return ""; } }
function lines(p: string): string[] { return read(p).split("\n").filter(Boolean); }
function collect(b: Box, code: number, out: string, err: string): Result {
  return { code, out, err, sb: b.sb, stub: b.stub, dir: b.dir, calls: lines(join(b.stub, "calls")), notified: lines(join(b.stub, "notified")), unexpected: read(join(b.stub, "unexpected")) };
}
function again(b: Box, args: string[]): Result {
  const p = Bun.spawnSync(argvOf(b, args), { env: b.env, stdout: "pipe", stderr: "pipe" });
  return collect(b, p.exitCode ?? -1, p.stdout.toString(), p.stderr.toString());
}
function run(o: Opts): Result {
  return again(sandbox(o), o.args);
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
const awsEnvs = (r: Result): string[] => readdirSync(r.stub).filter((f) => f.startsWith("aws.env.")).sort().map((f) => read(join(r.stub, f)));

/** The secret in nothing the script printed, no stub's argv, nothing in aws's environment, and no file left. */
function noSecret(r: Result, label: string): void {
  ok(!r.out.includes(SECRET) && !r.err.includes(SECRET), `${label}: the secret was printed`);
  ok(!r.calls.some((c) => c.includes(SECRET)), `${label}: the secret was an argument`);
  ok(awsEnvs(r).every((e) => !e.includes(SECRET)), `${label}: the secret was in aws's environment`);
  const left = walk(join(r.sb, "my backups")).filter((f) => read(f).includes(SECRET));
  ok(left.length === 0, `${label}: the secret is in a file left behind: ${left.join(", ")}`);
}

/** The age private key in nothing the script printed, no stub's argv, nothing in aws's environment, no file left. */
function noIdentity(r: Result, label: string): void {
  ok(!r.out.includes(IDENTITY) && !r.err.includes(IDENTITY), `${label}: the private key was printed`);
  ok(!r.calls.some((c) => c.includes(IDENTITY)), `${label}: the private key was an argument`);
  ok(awsEnvs(r).every((e) => !e.includes(IDENTITY)), `${label}: the private key was in aws's environment`);
  const left = walk(join(r.sb, "my backups")).filter((f) => read(f).includes(IDENTITY));
  ok(left.length === 0, `${label}: the private key is in a file left behind: ${left.join(", ")}`);
}

const dumps = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile() && /^open-brain-nightly-\d{8}T\d{6}Z\.dump$/.test(e.name)).map((e) => e.name).sort() : []);
// The lock file stays between runs (an flock is held on it, not by its being there): no leftover.
const leftovers = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir).filter((f) => f.startsWith(".") && !/^\.[a-z0-9_-]+\.lock$/.test(f)) : []);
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
  [["--stale-hours", "08", "status"], "--stale-hours with a leading zero"],
  [["--reserve-mb", "-1", "run"], "--reserve-mb negative"],
  [["--step-timeout", "0", "run"], "--step-timeout 0"],
  [["--step-timeout", "99999999999999999999", "run"], "--step-timeout of twenty digits"],
  [["--wait-runtime", "12345678", "run"], "--wait-runtime of eight digits"],
  [["--at", "24:00", "plist"], "--at 24:00"],
  [["--if-due", "status"], "--if-due without run"],
  [["--local-only", "restore-test"], "--local-only with restore-test"],
  [["--env-file"], "--env-file without a value"],
] as [string[], string][]) {
  const r = run({ args });
  ok(r.code === 2, `${why}: exit 2, got ${r.code} (${r.err.trim()})`);
  ok(r.calls.length === 0, `${why}: a call was made: ${r.calls.join(" | ")}`);
  ok(!existsSync(r.dir) && r.notified.length === 0, `${why}: the nightly directory was made, or a warning raised`);
}
{
  const r = run({ args: ["--help"] });
  ok(r.code === 0 && r.out.includes("What `run` does, in order.") && r.err === "", `--help: exit 0, on stdout (${r.code})`);
}

// ── a run that can't start warns; status and plist say it as a usage error ──────────────────────────────────────
for (const [o, why, words] of [
  [{ envFile: "COMPOSE_PROJECT_NAME=Bad Name\n" }, "a project name compose would refuse", "no compose project name"],
  [{ args: ["--runtime", "nosuch"] }, "a runtime not on PATH", "--runtime nosuch is not on PATH"],
] as [Partial<Opts>, string, string][]) {
  const r = run({ ...o, args: [...(o.args ?? []), "run"] });
  ok(r.code === 1 && r.err.includes("backup: WARNING the backup could not start:") && r.err.includes(words), `${why}, run: exit 1, warned (${r.code}: ${r.err.trim()})`);
  ok(r.notified.length === 1 && r.notified[0].includes(words), `${why}, run: one notification (${r.notified.join(" | ")})`);
  const s = run({ ...o, args: [...(o.args ?? []), "status"] });
  ok(s.code === 2 && s.err.includes(words) && s.notified.length === 0, `${why}, status: exit 2, said, no notification (${s.code})`);
}
{
  const b = sandbox({ args: [] });
  const r = again({ ...b, envFile: join(b.sb, "gone.env") }, ["run"]);
  ok(r.code === 1 && r.notified.length === 1 && r.notified[0].includes("not a readable file"), `a missing env file, run: exit 1, one notification (${r.code}: ${r.err.trim()})`);
}

// ── a good run: dump, check, keep, encrypt, upload daily and the month's first ──────────────────────────────────
{
  const r = run({ args: ["run"], state: { thoughts: "6047", audit: "23933" } });
  ok(r.code === 0, `good run: exit 0, got ${r.code}: ${r.err}`);
  ok(r.unexpected === "", `good run: unexpected runtime calls: ${r.unexpected}`);
  const d = dumps(r.dir);
  ok(d.length === 1, `good run: one dump, got ${d.join(",")}`);
  ok(d.length === 1 && mode(join(r.dir, d[0])) === 0o600, "good run: the dump is mode 0600");
  ok(mode(join(r.dir, "open-brain.status")) === 0o600, "good run: the status file is mode 0600");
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
  ok(existsSync(stored) && st.upload_bytes === String(statSync(stored).size), "good run: upload_bytes is the stored size");
  // Order: the count of thoughts, pg_dump, the listing, the full read, age, the upload.
  const i = (s: string): number => r.calls.findIndex((c) => c.includes(s));
  ok(i("pg_dump") > i("FROM thoughts") && i("sh -c pg_restore --list") > i("pg_dump") && i("pg_restore -f /dev/null") > i("sh -c pg_restore --list") && i("age --encrypt") > i("pg_restore -f") && i("s3 cp") > i("age --encrypt"), `good run: steps in order: ${r.calls.join(" | ")}`);
  ok(r.calls.some((c) => c === `security find-generic-password -s open-brain-backup -a ${KEY_ID} -w`), "good run: the secret is read from the Keychain item named");
  ok([
    "docker exec cid-pg timeout -s INT 3600 pg_dump --lock-wait-timeout=60s ",
    "docker exec -e PGOPTIONS=-c lock_timeout=60s cid-pg timeout -s INT 3600 psql -U postgres -d openbrain -X -tAc SELECT count(*) FROM thoughts",
    "docker exec -i cid-pg timeout 3600 sh -c pg_restore --list",
    "docker exec -i cid-pg timeout 3600 pg_restore -f /dev/null",
  ].every((w) => r.calls.some((c) => c.startsWith(w))), "good run: pg_dump and psql run under the container's timeout sending INT, with a minute's lock wait; pg_restore under its timeout");
  ok(r.calls.some((c) => c === "docker exec cid-pg pg_isready -q -U postgres"), "good run: postgres is asked whether it takes connections");
  // The order the restore test's count rule rests on: the audit events counted first before the dump, last after it.
  const order = r.calls.map((c) => (c.endsWith("SELECT count(*) FROM thought_audit") ? "audit" : c.endsWith("SELECT count(*) FROM thoughts") ? "thoughts" : c.includes(" pg_dump ") ? "pg_dump" : "")).filter(Boolean);
  ok(order.join(",") === "audit,thoughts,pg_dump,thoughts,audit", `good run: counted audit, thoughts, then the dump, then thoughts, audit (${order.join(",")})`);
  ok(st.counts_order === `audit-first:${d[0]}`, `good run: the counts' order recorded with them, for this dump (${st.counts_order})`);
  ok(!existsSync(join(r.stub, "osabad")), "good run: osascript never called with another program");
  ok(r.calls.filter((c) => c.includes(" s3 cp ")).every((c) => c.includes(" --checksum-algorithm CRC32 ")), "good run: each upload carries a CRC32 checksum");
  const awsCalls = r.calls.filter((c) => c.startsWith("aws "));
  ok(awsCalls.length === 5 && awsCalls.every((c) => c.startsWith("aws --profile ob1-backup --endpoint-url https://s3.us-west-004.backblazeb2.com --region us-west-004 ")), `good run: every aws call names the profile, endpoint and region (${awsCalls.length})`);
  ok(lines(join(r.stub, "aws.credmode")).every((m) => m.startsWith("-rw-------") && m.length <= 11), `good run: the credentials file is mode 0600 (${read(join(r.stub, "aws.credmode")).trim()})`);
  ok(lines(join(r.stub, "aws.credok")).length === 5 && lines(join(r.stub, "aws.credok")).every((m) => m === "yes"), "good run: the credentials file holds the key under [ob1-backup]");
  const envs = awsEnvs(r);
  ok(envs.length === 5 && envs.every((e) => e.includes("AWS_CONFIG_FILE=/dev/null\n") && e.includes("AWS_PROFILE=ob1-backup\n") && e.includes("AWS_EC2_METADATA_DISABLED=true\n") && e.includes("AWS_REQUEST_CHECKSUM_CALCULATION=when_required\n")), "good run: aws's environment holds the script's settings");
  ok(envs.every((e) => /\nHOME=[^\n]*\/my backups\/nightly\/\.open-brain\.work\.[A-Za-z0-9]{6}\n/.test("\n" + e) && !e.includes("STUB_DIR=")), "good run: aws's HOME is the run's own directory, and the caller's STUB_DIR does not reach it");
  ok(r.notified.length === 0, `good run: no warning (${r.notified.join(" | ")})`);
  const free = Bun.spawnSync(["/usr/bin/perl", "-MFcntl=:flock", "-e", 'open(my $f, ">>", $ARGV[0]) or exit 2; flock($f, LOCK_EX | LOCK_NB) or exit 1; exit 0', join(r.dir, ".open-brain.lock")]);
  ok(free.exitCode === 0, "good run: the lock is free after the run");
  noSecret(r, "good run");
}

// ── the caller's AWS_* never reach aws; a proxy does ─────────────────────────────────────────────────────────────
{
  const callers: Record<string, string> = {
    AWS_ACCESS_KEY_ID: "AKIACALLERCALLER", AWS_SECRET_ACCESS_KEY: "callers-own-secret", AWS_SESSION_TOKEN: "callers-token",
    AWS_ROLE_ARN: "arn:aws:iam::111111111111:role/employer", AWS_WEB_IDENTITY_TOKEN_FILE: "/tmp/token",
    AWS_ENDPOINT_URL_S3: "https://elsewhere.invalid", AWS_ENDPOINT_URL: "https://elsewhere.invalid", AWS_PROFILE: "callers-profile",
    AWS_DEFAULT_PROFILE: "callers-default-profile", AWS_CONFIG_FILE: "/tmp/work-config", AWS_SHARED_CREDENTIALS_FILE: "/tmp/work-creds",
    AWS_CA_BUNDLE: "/tmp/ca.pem", AWS_CONTAINER_CREDENTIALS_FULL_URI: "http://169.254.170.2/x",
  };
  const r = run({ args: ["run"], env: { ...callers, HTTPS_PROXY: "http://proxy.example:3128" } });
  ok(r.code === 0, `caller's AWS_*: the run is good (${r.code}: ${r.err.trim()})`);
  const envs = awsEnvs(r);
  for (const [k, v] of Object.entries(callers)) ok(envs.length > 0 && envs.every((e) => !e.includes(v)), `caller's ${k} reached aws`);
  ok(envs.length > 0 && envs.every((e) => e.includes("HTTPS_PROXY=http://proxy.example:3128\n")), "caller's HTTPS_PROXY is handed to aws");
}

// ── runs in a month: one monthly copy, a new month's another; a day keeps its newest; the same second refused ────
{
  const b = sandbox({ args: [], state: { stamp: "20270115T033000Z" } });
  const r1 = again(b, ["run"]);
  ok(r1.code === 0, `month, first run: exit 0 (${r1.err.trim()})`);
  writeFileSync(join(b.stub, "stamp"), "20270116T033000Z");
  const r2 = again(b, ["run"]);
  ok(r2.code === 0, `month, second run: exit 0 (${r2.err.trim()})`);
  const monthly = walk(join(b.stub, "store", BUCKET, "open-brain", "open-brain", "monthly"));
  const daily = walk(join(b.stub, "store", BUCKET, "open-brain", "open-brain", "daily"));
  ok(monthly.length === 1 && monthly[0].endsWith("open-brain-nightly-20270115T033000Z.dump.age"), `month: one monthly copy, the first's (${monthly.map((m) => m.split("/").pop()).join(",")})`);
  ok(daily.length === 2, `month: a daily copy a run, got ${daily.length}`);
  ok(dumps(b.dir).length === 2, `month: both days' dumps kept (${dumps(b.dir).join(",")})`);
  writeFileSync(join(b.stub, "stamp"), "20270201T033000Z");
  const r3 = again(b, ["run"]);
  const monthly3 = walk(join(b.stub, "store", BUCKET, "open-brain", "open-brain", "monthly"));
  ok(r3.code === 0 && monthly3.length === 2 && monthly3.some((m) => m.endsWith("20270201T033000Z.dump.age")), `month: February's first run makes February's copy (${monthly3.length})`);
  // Two runs on one day: the day keeps its newest dump.
  writeFileSync(join(b.stub, "stamp"), "20270201T153000Z");
  const r4 = again(b, ["run"]);
  ok(r4.code === 0 && !dumps(b.dir).includes("open-brain-nightly-20270201T033000Z.dump") && dumps(b.dir).includes("open-brain-nightly-20270201T153000Z.dump"), `one day, two runs: the earlier dump pruned (${dumps(b.dir).join(",")})`);
  // The same second again: refused, the dump of that name untouched.
  const before = read(join(b.dir, "open-brain-nightly-20270201T153000Z.dump"));
  const r5 = again(b, ["run"]);
  ok(r5.code === 1 && r5.err.includes("is there already") && read(join(b.dir, "open-brain-nightly-20270201T153000Z.dump")) === before, `the same second: refused, the dump untouched (${r5.code}: ${r5.err.trim()})`);
}

// ── failures before the dump is in place: the last good dump stands, the warning is raised ───────────────────────
const OLD = "open-brain-nightly-20261227T093000Z.dump";
const seedOld = (dir: string): void => { writeFileSync(join(dir, OLD), "OLD GOOD DUMP"); chmodSync(join(dir, OLD), 0o600); };
const oldStatus = `dump=${OLD}\ndump_at=${now() - 3600 * 30}\ndump_bytes=130000000\nthoughts=1:1\naudit=2:2\nupload=s3://${BUCKET}/x\nupload_at=${now() - 3600 * 30}\nupload_bytes=1\nlast_run=ok\nlast_run_at=${now() - 3600 * 30}\n`;
for (const [state, why, words] of [
  [{ dump: "fails" }, "pg_dump fails", "pg_dump failed"],
  [{ dump: "empty" }, "pg_dump writes nothing", "pg_dump wrote nothing"],
  [{ restore: "fails" }, "pg_restore can't read it", "pg_restore could not read the dump (pg_restore: error: input file does not appear to be a valid archive)"],
  [{ restore: "oldname" }, "the listing names another table that starts with thoughts", "no data for the thoughts table"],
  [{ restore: "nothoughts" }, "the listing holds no thoughts", "no data for the thoughts table"],
  [{ restore: "comment" }, "the listing names thoughts in a comment alone", "no data for the thoughts table"],
  [{ restore: "auditonly" }, "the listing holds thought_audit's data alone", "no data for the thoughts table"],
  [{ fullread: "fails" }, "the dump can't be read to its end", "could not read the dump to its end (pg_restore: error: could not read input file: end of file)"],
  [{ freekb: String(1024 * 1024) }, "the disk is too full", "MiB free and a dump needs"],
  [{ freekb: "2300000" }, "room for one dump but not two", "MiB free and a dump needs"],
  [{ freekb: "1024", dfspace: "1" }, "a full disk whose device name holds a space", "MiB free and a dump needs"],
  [{ pgs: "none" }, "no postgres container", "no running postgres container"],
  [{ pgs: "two" }, "two postgres containers", "more than one running postgres"],
  [{ runtime: "down" }, "the runtime is down", "does not answer (Cannot connect to the container runtime)"],
] as [Record<string, string>, string, string][]) {
  const r = run({ args: ["--wait-runtime", "0", "run"], state, seed: seedOld, status: oldStatus });
  ok(r.code === 1, `${why}: exit 1, got ${r.code}`);
  ok(r.err.includes("backup: WARNING the backup failed:") && r.err.includes(words), `${why}: the warning says why (${r.err.trim()})`);
  ok(r.notified.length === 1 && r.notified[0].includes(words), `${why}: one notification saying why (${r.notified.join(" | ")})`);
  ok(JSON.stringify(dumps(r.dir)) === JSON.stringify([OLD]) && read(join(r.dir, OLD)) === "OLD GOOD DUMP", `${why}: the last good dump stands alone and whole (${dumps(r.dir).join(",")})`);
  ok(leftovers(r.dir).length === 0, `${why}: files left: ${leftovers(r.dir).join(",")}`);
  const st = status(r.dir);
  ok(st.dump === OLD && st.last_run?.startsWith("failed: ") === true, `${why}: status keeps the good dump and records the failure (${st.dump}, ${st.last_run})`);
  ok(!r.calls.some((c) => c.startsWith("aws ") || c.startsWith("age ")), `${why}: nothing was uploaded`);
  if (why.includes("disk") || why.includes("room")) ok(!r.calls.some((c) => c.includes("pg_dump")), `${why}: pg_dump never ran`);
  ok(r.unexpected === "", `${why}: unexpected runtime calls: ${r.unexpected}`);
}
{
  // The same room with half the expected dump: a run, so the row above refused for the factor two.
  const r = run({ args: ["--local-only", "run"], config: null, state: { freekb: "2300000" }, seed: seedOld, status: oldStatus.replace("dump_bytes=130000000", "dump_bytes=60000000") });
  ok(r.code === 0, `room for twice a smaller dump: a run (${r.code}: ${r.err.trim()})`);
}

// ── failures off the machine: the new dump kept, the warning raised, no upload recorded but a daily one checked ──
for (const [o, why, words] of [
  [{ state: { cp: "fails" } }, "the upload fails", "the upload to"],
  [{ state: { head: "short" } }, "the stored size differs", "bytes where"],
  [{ state: { list: "fails" } }, "the monthly listing fails", "could not be listed"],
  [{ state: { agefails: "1" } }, "age fails, its error said and not its report line", "age could not encrypt the dump (age: error: bad recipient)"],
  [{ state: { agegarbage: "1" } }, "age writes no age file", "age wrote no age file"],
  [{ state: { nokeychain: "1" } }, "no Keychain item", "the Keychain holds no item"],
  [{ state: { secret: "has a space\n" } }, "a secret with white space", "holds white space"],
  [{ noAge: true }, "no age on PATH", "age is not on PATH"],
  [{ config: null }, "no settings file", "no off-machine copy is set up"],
  [{ config: goodConfig().replace(`BUCKET=${BUCKET}`, "BUCKET=Bad_Bucket") }, "a bad bucket", "BUCKET is missing"],
  [{ config: goodConfig().replace("https://s3", "http://s3") }, "an http endpoint", "ENDPOINT must be an https"],
  [{ config: goodConfig().replace("https://s3.us-west-004.backblazeb2.com", "http://127.0.0.1.example.com") }, "http on a name that starts like loopback", "ENDPOINT must be an https"],
  [{ config: goodConfig().replace("REGION=us-west-004", "REGION=Bad_Region") }, "a bad region", "REGION is no region"],
  [{ config: goodConfig().replace(RECIPIENT, "age1short") }, "a bad recipient", "AGE_RECIPIENT is missing"],
  [{ config: goodConfig().replace(RECIPIENT, "age1pq1short") }, "a post-quantum recipient too short", "AGE_RECIPIENT is missing"],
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

// ── settings: CRLF and trailing blanks read; http on loopback; a post-quantum recipient ─────────────────────────
for (const [config, why] of [
  [goodConfig().replace(/\n/g, "\r\n"), "CRLF line ends"],
  [goodConfig().replace(`BUCKET=${BUCKET}`, `BUCKET=${BUCKET}   `), "trailing blanks"],
  [goodConfig().replace("https://s3.us-west-004.backblazeb2.com", "http://127.0.0.1:9000"), "http on loopback"],
  [goodConfig().replace(RECIPIENT, PQ_RECIPIENT), "a post-quantum recipient"],
] as [string, string][]) {
  const r = run({ args: ["run"], config });
  ok(r.code === 0, `settings with ${why}: a good run (${r.code}: ${r.err.trim()})`);
  if (why === "a post-quantum recipient") ok(r.calls.some((c) => c.startsWith(`age --encrypt -r ${PQ_RECIPIENT} -o `)), "a post-quantum recipient: handed to age whole");
}

// ── the secret from a file ───────────────────────────────────────────────────────────────────────────────────────
for (const [m, good] of [[0o600, true], [0o400, true], [0o644, false], [0o640, false]] as [number, boolean][]) {
  const secretFile = join(root, `secret-${m.toString(8)}`);
  writeFileSync(secretFile, SECRET + "\n"); chmodSync(secretFile, m);
  const r = run({ args: ["run"], config: goodConfig().replace("SECRET_KEYCHAIN=open-brain-backup", `SECRET_FILE=${secretFile}`) });
  ok(r.code === (good ? 0 : 1), `secret file mode ${m.toString(8)}: exit ${good ? 0 : 1}, got ${r.code}: ${r.err.trim()}`);
  if (!good) ok(r.err.includes("can be read by others"), `secret file mode ${m.toString(8)}: said`);
  ok(!r.calls.some((c) => c.startsWith("security ")), `secret file mode ${m.toString(8)}: the Keychain is not asked`);
  noSecret(r, `secret file mode ${m.toString(8)}`);
}
{
  const target = join(root, "secret-linked");
  writeFileSync(target, SECRET + "\n"); chmodSync(target, 0o600);
  symlinkSync(target, join(root, "secret-link"));
  const r = run({ args: ["run"], config: goodConfig().replace("SECRET_KEYCHAIN=open-brain-backup", `SECRET_FILE=${join(root, "secret-link")}`) });
  ok(r.code === 1 && r.err.includes("is not a file"), `a secret file that is a link: refused (${r.err.trim()})`);
}
{
  // An access list on macOS (chmod +a); a machine without one skips the row.
  const f = join(root, "secret-acl");
  writeFileSync(f, SECRET + "\n"); chmodSync(f, 0o600);
  if (Bun.spawnSync(["/bin/chmod", "+a", "everyone allow read", f]).exitCode === 0) {
    const r = run({ args: ["run"], config: goodConfig().replace("SECRET_KEYCHAIN=open-brain-backup", `SECRET_FILE=${f}`) });
    ok(r.code === 1 && r.err.includes("access list"), `a secret file with an ACL: refused (${r.err.trim()})`);
  }
}
{
  const r = run({ args: ["run"], config: goodConfig("SECRET_FILE=/nonexistent\n") });
  ok(r.code === 1 && r.err.includes("both SECRET_KEYCHAIN and SECRET_FILE"), `both secret sources: refused (${r.err.trim()})`);
}

// ── the nightly directory: made private; a link to one refused, nothing written through it ──────────────────────
{
  const r = run({ args: ["--local-only", "run"], config: null, seed: (dir) => { chmodSync(dir, 0o755); } });
  ok(r.code === 0 && mode(r.dir) === 0o700, `an open nightly directory: made 0700 (${r.code}, ${mode(r.dir).toString(8)})`);
  const l = run({ args: ["--local-only", "run"], config: null, seed: (dir) => { rmSync(dir, { recursive: true }); mkdirSync(join(dirname(dir), "elsewhere")); symlinkSync(join(dirname(dir), "elsewhere"), dir); } });
  ok(l.code === 1 && l.err.includes("is not a directory") && readdirSync(join(dirname(l.dir), "elsewhere")).length === 0, `a nightly directory that is a link: refused, nothing written through it (${l.code}: ${readdirSync(join(dirname(l.dir), "elsewhere")).join(",")})`);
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
ok(isoWeek("20261228") === "2026-53" && isoWeek("20270101") === "2026-53" && isoWeek("20270104") === "2027-01" && isoWeek("20210103") === "2020-53", "the suite's own ISO-week reckoning");
for (const [label, t0, stampAt] of [
  ["now", Date.now(), null],
  // Over a year's turn in ISO week 53: a week number taken with the calendar year would split it.
  ["2027-01-03", Date.UTC(2027, 0, 3, 3, 30), "20270103T033000Z"],
  ["2021-01-04", Date.UTC(2021, 0, 4, 3, 30), "20210104T033000Z"],
] as [string, number, string | null][]) {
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
    state: stampAt ? { stamp: stampAt } : {},
    seed: (dir) => {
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
  ok(r.code === 0, `retention at ${label}: exit 0, got ${r.code}: ${r.err}`);
  const kept = dumps(r.dir);
  const newest = stampAt ? `open-brain-nightly-${stampAt}.dump` : kept[kept.length - 1];
  const want = expectKept([...seeded, newest], newest);
  ok(JSON.stringify([...want].sort()) === JSON.stringify(kept), `retention at ${label}: kept exactly the 7/4/6 set and the newest:\n    want ${[...want].sort().join(" ")}\n    got  ${kept.join(" ")}`);
  ok(kept.length >= 7 && kept.length <= 18, `retention at ${label}: between 7 and 18 kept, got ${kept.length}`);
  for (const o of others) ok(existsSync(join(r.dir, o)), `retention at ${label}: ${o} is left alone`);
  ok(existsSync(join(dirname(r.dir), "open-brain-nightly-20200101T000000Z.dump")), `retention at ${label}: a file outside the nightly directory is left alone`);
  ok(existsSync(join(r.dir, "open-brain-nightly-20190101T000000Z.dump")) && read(join(dirname(r.dir), "linked-target")) === "a file elsewhere", `retention at ${label}: a symlink of the job's name, and its target, are left alone`);
}
{
  // A dump named in the future (a clock set back since): the run's own new dump is kept all the same.
  const r = run({
    args: ["--local-only", "run"],
    state: { stamp: "20270110T033000Z" },
    // Enough of them to take every day's, week's and month's place: the new dump is kept by its own rule alone.
    seed: (dir) => {
      for (const d of ["20270111", "20270112", "20270113", "20270114", "20270115", "20270116", "20270117", "20270118", "20270125", "20270201", "20270301", "20270401", "20270501", "20270601", "20270701"]) writeFileSync(join(dir, `open-brain-nightly-${d}T033000Z.dump`), "x");
    },
  });
  ok(r.code === 0 && dumps(r.dir).includes("open-brain-nightly-20270110T033000Z.dump"), `a dump named in the future: the new dump is kept (${dumps(r.dir).join(",")})`);
}

// ── staleness and --if-due ───────────────────────────────────────────────────────────────────────────────────────
{
  // --if-due with a fresh dump whose copy landed and an old copy time: no dump, the copy's age said, exit 1.
  const st = `dump=${OLD}\ndump_at=${now() - 3600 * 10}\nupload=s3://${BUCKET}/open-brain/open-brain/daily/${OLD}.age\nupload_at=${now() - 3600 * 60}\nlast_run=ok\nlast_run_at=${now() - 3600 * 10}\n`;
  const r = run({ args: ["--if-due", "run"], seed: seedOld, status: st });
  ok(r.code === 1, `--if-due, a stale copy: exit 1, got ${r.code}`);
  ok(!r.calls.some((c) => c.includes("pg_dump") || c.startsWith("aws ")), "--if-due, a fresh dump with its copy made: no dump, no upload");
  ok(r.notified.length === 1 && r.notified[0].includes("off-machine copy of open-brain is 60 hours old"), `--if-due: the copy's age is the warning (${r.notified.join(" | ")})`);
  const s = run({ args: ["status"], seed: seedOld, status: st });
  ok(s.code === 1 && s.err.includes("60 hours old") && s.notified.length === 0, `status, a stale copy: exit 1, said, no notification (${s.code}: ${s.err.trim()})`);
  const l = run({ args: ["--local-only", "status"], seed: seedOld, status: st });
  ok(l.code === 0, `status --local-only, a fresh dump and a stale copy: exit 0, got ${l.code}: ${l.err.trim()}`);
}
{
  // --if-due with a fresh dump whose copy is owed: the copy is made, no dump taken.
  const st = `dump=${OLD}\ndump_at=${now() - 3600 * 2}\nupload=s3://${BUCKET}/open-brain/open-brain/daily/open-brain-nightly-20261226T093000Z.dump.age\nupload_at=${now() - 3600 * 26}\n`;
  const r = run({ args: ["--if-due", "run"], seed: seedOld, status: st });
  ok(r.code === 0 && !r.calls.some((c) => c.includes("pg_dump")), `--if-due, a copy owed: no dump, exit 0 (${r.code}: ${r.err.trim()})`);
  ok(status(r.dir).upload === `s3://${BUCKET}/open-brain/open-brain/daily/${OLD}.age` && existsSync(join(r.stub, "store", BUCKET, "open-brain", "open-brain", "daily", `${OLD}.age`)), `--if-due, a copy owed: the newest dump uploaded (${status(r.dir).upload})`);
}
for (const [hours, due] of [[13, false], [21, true]] as [number, boolean][]) {
  const st = `dump=${OLD}\ndump_at=${now() - 3600 * hours}\nupload=s3://${BUCKET}/open-brain/open-brain/daily/${OLD}.age\nupload_at=${now() - 3600 * hours}\n`;
  const r = run({ args: ["--if-due", "run"], seed: seedOld, status: st });
  ok(r.code === 0 && dumps(r.dir).length === (due ? 2 : 1), `--if-due, a dump ${hours} hours old: ${due ? "a dump taken" : "none taken"} (${r.code}, ${dumps(r.dir).length}): ${r.err.trim()}`);
}
{
  // --if-due with a fresh status whose dump file is gone: due.
  const st = `dump=${OLD}\ndump_at=${now() - 3600}\nupload_at=${now() - 3600}\n`;
  const r = run({ args: ["--if-due", "run"], status: st });
  ok(r.code === 0 && dumps(r.dir).length === 1, `--if-due, the status's dump missing: a dump taken (${r.code})`);
  const s = run({ args: ["status"], status: st });
  ok(s.code === 1 && s.err.includes("no good dump"), `status, a fresh dump time and no file: stale (${s.code}: ${s.err.trim()})`);
}
{
  const r = run({ args: ["status"] });
  ok(r.code === 1 && r.out.includes("no backup of open-brain has run") && r.err.includes("no good dump"), `status, never run: exit 1, said (${r.code}: ${r.out.trim()} / ${r.err.trim()})`);
  ok(r.calls.every((c) => c.startsWith("docker compose")), "status: reads no container");
}
{
  // A status file's times are read as numbers alone: arithmetic would evaluate anything else.
  // The dump the status names is there, so the times are read past the file's test.
  const b = sandbox({ args: [], status: "", seed: seedOld });
  const mark = join(b.sb, "PWNED");
  // `limit` is a variable stale_words sets: a subscript of a set variable is expanded, and the command in it run.
  writeFileSync(join(b.dir, "open-brain.status"), `dump=${OLD}\ndump_at=limit[$(touch '${mark}')]\nupload_at=abc\n`);
  const s = again(b, ["status"]);
  ok(s.code === 1 && !existsSync(mark), `a status time that is no number: stale, and nothing it holds run (${s.code}, ${existsSync(mark)})`);
  ok(s.err.includes("stale: no good dump") && !s.err.includes("unbound"), `a status time that is no number: said as no dump, not a crash (${s.err.trim()})`);
  const r = again(b, ["--if-due", "--local-only", "run"]);
  ok(r.code === 0 && !existsSync(mark) && dumps(b.dir).length === 2, `--if-due over a status time that is no number: a dump taken, nothing run (${r.code}: ${r.err.trim()})`);
}
{
  // A stale copy with no osascript: the warning on stderr alone.
  const st = `dump=${OLD}\ndump_at=${now() - 3600 * 10}\nupload=s3://${BUCKET}/open-brain/open-brain/daily/${OLD}.age\nupload_at=${now() - 3600 * 60}\n`;
  const b = sandbox({ args: [], seed: seedOld, status: st, noOsascript: true });
  const none = Bun.spawnSync(["/bin/sh", "-c", "command -v osascript || echo none"], { env: b.env }).stdout.toString().trim();
  ok(none === "none", `no osascript: none on the row's PATH, so no real notification is posted (found ${none})`);
  const r = again(b, ["--if-due", "run"]);
  ok(r.code === 1 && r.err.includes("backup: WARNING"), `no osascript: the warning on stderr (${r.err.trim()})`);
}

/** A pid a stub wrote to a file: a whole number above 1, or null. process.kill(0) would signal this suite's own group. */
const pidIn = (file: string): number | null => { const v = Number(read(file).trim()); return Number.isInteger(v) && v > 1 ? v : null; };

// ── the lock: an flock, held for a run's life ────────────────────────────────────────────────────────────────────
const freshStatus = (): string => `dump=${OLD}\ndump_at=${now() - 3600}\nupload=s3://${BUCKET}/open-brain/open-brain/daily/${OLD}.age\nupload_at=${now() - 3600}\n`;
/** Another run's hold of a lock file: perl holding an flock on it until killed. Waits until it holds. */
async function holdLock(lockFile: string, mark: string): Promise<ReturnType<typeof Bun.spawn>> {
  const p = Bun.spawn(["/usr/bin/perl", "-MFcntl=:flock", "-e", 'open(my $f, ">>", $ARGV[0]) or die; flock($f, LOCK_EX) or die; open(my $m, ">", $ARGV[1]); close $m; sleep 60', lockFile, mark], { stdout: "ignore", stderr: "ignore" });
  const t0 = Date.now();
  while (!existsSync(mark) && Date.now() - t0 < 10000) await Bun.sleep(20);
  return p;
}
{
  // Held, nothing stale: no backup, exit 0, quiet. Held over a stale backup: warned, exit 1.
  const b = sandbox({ args: [], status: freshStatus(), seed: seedOld });
  const holder = await holdLock(join(b.dir, ".open-brain.lock"), join(b.stub, "held"));
  const r = again(b, ["run"]);
  ok(r.code === 0 && r.out.includes("another run holds") && !r.calls.some((c) => c.includes("pg_dump")) && r.notified.length === 0, `a held lock, nothing stale: no backup, exit 0, quiet (${r.code}: ${r.out.trim()})`);
  const t = again(b, ["restore-test"]);
  ok(t.code === 1 && t.err.includes("no restore test was taken. Run it again once that run has ended.") && !t.calls.some((c) => c.startsWith("aws ") || c.startsWith("security ")), `a held lock, restore-test: no test, exit 1, said (${t.code}: ${t.err.trim()})`);
  ok(t.notified.length === 0 && !t.err.includes("stopped unexpectedly"), `a held lock, restore-test: no notification, no unforeseen-stop warning (${t.notified.join(" | ")})`);
  // Held while no restore test has passed (the other run may be the first test): no warning of a stuck run for it.
  writeFileSync(b.conf, goodConfig("AGE_IDENTITY_KEYCHAIN=open-brain-backup-age\n"));
  const q = again(b, ["run"]);
  ok(q.code === 0 && q.notified.length === t.notified.length && !q.err.includes("no restore test"), `a held lock, the restore test set up and none passed: quiet, the test not called stuck (${q.code}: ${q.err.trim()})`);
  writeFileSync(b.conf, goodConfig());
  writeFileSync(join(b.dir, "open-brain.status"), oldStatus.replace(/_at=\d+/g, `_at=${now() - 3600 * 100}`));
  const s = again(b, ["run"]);
  ok(s.code === 1 && s.notified.length === 1 && s.notified[0].includes("100 hours old") && s.notified[0].includes("holds the lock"), `a held lock over a stale backup: warned (${s.code}: ${s.notified.join(" | ")})`);
  holder.kill(); await holder.exited;
  // The holder gone, the lock file left behind: a run takes it.
  writeFileSync(join(b.dir, "open-brain.status"), freshStatus());
  const g = again(b, ["--local-only", "run"]);
  ok(g.code === 0 && dumps(b.dir).length === 2, `a lock file whose holder is gone: the run takes it (${g.code}: ${g.out.trim()})`);
}
{
  // A lock held a moment is asked for again a second on: the night's backup is taken.
  const b = sandbox({ args: [], status: freshStatus(), seed: seedOld });
  const mark = join(b.stub, "heldbrief");
  const p = Bun.spawn(["/usr/bin/perl", "-MFcntl=:flock", "-e", 'open(my $f, ">>", $ARGV[0]) or die; flock($f, LOCK_EX) or die; open(my $m, ">", $ARGV[1]); close $m; select(undef, undef, undef, 0.4)', join(b.dir, ".open-brain.lock"), mark], { stdout: "ignore", stderr: "ignore" });
  const t0 = Date.now();
  while (!existsSync(mark) && Date.now() - t0 < 10000) await Bun.sleep(20);
  const r = again(b, ["--local-only", "run"]);
  await p.exited;
  ok(r.code === 0 && !r.out.includes("another run holds") && dumps(b.dir).length === 2, `a lock held a moment: asked again, the backup taken (${r.code}: ${r.out.trim().slice(0, 200)})`);
}
{
  // Another project's lock is not this one's.
  const b = sandbox({ args: [], config: null, seed: () => {} });
  const holder = await holdLock(join(b.dir, ".open-brain-canary.lock"), join(b.stub, "held"));
  const o = again(b, ["--local-only", "run"]);
  ok(o.code === 0 && dumps(b.dir).length === 1, `another project's lock: this one runs (${o.code}: ${o.out.trim()})`);
  holder.kill(); await holder.exited;
}
for (const [why, make] of [
  ["a link", (p: string) => symlinkSync(join(dirname(p), "elsewhere"), p)],
  ["a directory", (p: string) => mkdirSync(p)],
] as [string, (p: string) => void][]) {
  const r = run({ args: ["--local-only", "run"], config: null, seed: (dir) => make(join(dir, ".open-brain.lock")) });
  ok(r.code === 1 && r.err.includes("is not a plain file") && dumps(r.dir).length === 0 && r.notified.length === 1, `a lock that is ${why}: refused, warned (${r.code}: ${r.err.trim()})`);
}
{
  // Twenty runs at once: one takes the backup, the rest are held, none warns.
  const b = sandbox({ args: [], config: null, state: { dump: "slow" }, status: freshStatus(), seed: seedOld });
  const procs = Array.from({ length: 20 }, () => Bun.spawn([...b.argv, "--local-only", "run"], { env: b.env, stdout: "pipe", stderr: "pipe" }));
  const codes = await Promise.all(procs.map((p) => p.exited));
  const errs = await Promise.all(procs.map((p) => new Response(p.stderr).text()));
  ok(lines(join(b.stub, "dumping")).length === 1, `twenty at once: one dump taken, got ${lines(join(b.stub, "dumping")).length}`);
  ok(codes.every((c) => c === 0) && errs.every((e) => !e.includes("WARNING")), `twenty at once: all exit 0, none warns (${codes.join(",")}; ${errs.filter(Boolean).join(" / ").slice(0, 400)})`);
  ok(dumps(b.dir).filter((d) => d !== OLD).length === 1 && leftovers(b.dir).length === 0, `twenty at once: one new dump, nothing left (${readdirSync(b.dir).join(",")})`);
}
{
  // A run killed outright mid-dump: its command holds no copy of the lock, so the next run takes it and sweeps.
  const b = sandbox({ args: [], config: null, state: { dump: "hangs" }, status: freshStatus(), seed: seedOld });
  const p = Bun.spawn([...b.argv, "--local-only", "run"], { env: b.env, stdout: "pipe", stderr: "pipe" });
  const t0 = Date.now();
  while (!existsSync(join(b.stub, "hanging")) && Date.now() - t0 < 10000) Bun.sleepSync(50);
  p.kill("SIGKILL"); await p.exited;
  const orphan = pidIn(join(b.stub, "hanging"));
  ok(leftovers(b.dir).length > 0, `SIGKILL mid-dump: the run's files are left (${leftovers(b.dir).join(",")})`);
  writeFileSync(join(b.stub, "dump"), "");
  writeFileSync(join(b.dir, "open-brain.status"), oldStatus);
  const r = again(b, ["--local-only", "run"]);
  ok(r.code === 0 && r.out.includes("left by a run that was killed") && leftovers(b.dir).length === 0 && dumps(b.dir).length === 2, `after SIGKILL: the next run takes the lock and sweeps (${r.code}: ${r.out.trim()})`);
  // The stub's own sleep, this row's, and only while it is still that sleep: a pid can be reused once it is gone.
  // A machine with no ps (a slim image) leaves the sleep to end by itself, within 30 s.
  let isOurs = false;
  try { isOurs = orphan !== null && Bun.spawnSync(["ps", "-o", "command=", "-p", String(orphan)]).stdout.toString().includes("sleep 30"); } catch { isOurs = false; }
  if (isOurs && orphan !== null) { try { process.kill(orphan, "SIGKILL"); } catch { /* gone already */ } }
}

// ── what a killed run left: this project's own dot-files, removed; others' left ─────────────────────────────────
{
  const own = [".open-brain-nightly-20261228T010101Z.dump.AbC123", ".open-brain-nightly-20261228T010101Z.dump.age.XyZ789", ".open-brain.status.4242.tmp"];
  const theirs = [".open-brain-canary-nightly-20261228T010101Z.dump.AbC123", ".open-brain-nightly-x.dump.AbC123", ".open-brain-nightly-20261228T010101Z.dump.AbC12", ".other.status.1.tmp", ".env-copy"];
  const r = run({
    args: ["--local-only", "run"], config: null,
    seed: (dir) => {
      for (const f of [...own, ...theirs]) writeFileSync(join(dir, f), "left");
      mkdirSync(join(dir, ".open-brain.work.QwErTy")); writeFileSync(join(dir, ".open-brain.work.QwErTy", "credentials"), SECRET);
      mkdirSync(join(dir, ".open-brain-canary.work.QwErTy"));
    },
  });
  ok(r.code === 0, `leftovers: a good run (${r.code}: ${r.err.trim()})`);
  for (const f of [...own, ".open-brain.work.QwErTy"]) ok(!existsSync(join(r.dir, f)), `leftovers: ${f} removed`);
  for (const f of [...theirs, ".open-brain-canary.work.QwErTy"]) ok(existsSync(join(r.dir, f)), `leftovers: ${f} left alone`);
  ok(r.out.includes("left by a run that was killed"), "leftovers: each removal said");
}

// ── signals and the step limit ───────────────────────────────────────────────────────────────────────────────────
const gone = (pid: number | null): boolean => { if (pid === null) return false; try { process.kill(pid, 0); return false; } catch { return true; } };
for (const [sig, target, code] of [["SIGTERM", "script", 143], ["SIGHUP", "script", 129], ["SIGINT", "group", 130]] as [NodeJS.Signals, string, number][]) {
  const b = sandbox({ args: ["run"], state: { dump: "hangs" }, seed: seedOld, status: oldStatus });
  const p = Bun.spawn(b.argv, { env: b.env, stdout: "pipe", stderr: "pipe", detached: true } as Parameters<typeof Bun.spawn>[1]);
  const t0 = Date.now();
  while (!existsSync(join(b.stub, "hanging")) && Date.now() - t0 < 10000) Bun.sleepSync(50);
  ok(existsSync(join(b.stub, "hanging")), `${sig} to the ${target}: pg_dump started`);
  const t1 = Date.now();
  // launchd signals the job's own process: the script alone, its child left running, must end at once.
  if (target === "group") { try { process.kill(-p.pid, sig); } catch { p.kill(sig); } } else p.kill(sig);
  const c = await p.exited;
  ok(c === code, `${sig} to the ${target}: exit ${code}, got ${c}`);
  const said = await new Response(p.stderr).text();
  ok(said === "", `${sig} to the ${target}: nothing on standard error, bash's notice of the watchdog's end included (${said.trim().slice(0, 200)})`);
  ok(Date.now() - t1 < 5000, `${sig} to the ${target}: ended within 5 s, took ${Date.now() - t1} ms`);
  ok(JSON.stringify(dumps(b.dir)) === JSON.stringify([OLD]) && leftovers(b.dir).length === 0, `${sig} to the ${target}: only the old dump, nothing left (${readdirSync(b.dir).join(",")})`);
  ok(lines(join(b.stub, "notified")).length === 0, `${sig} to the ${target}: a signal is no failure to warn of`);
  // The command in hand is stopped with the script, not left running.
  const childPid = pidIn(join(b.stub, "hanging"));
  Bun.sleepSync(300);
  ok(gone(childPid), `${sig} to the ${target}: pg_dump's process (${childPid}) stopped with the script`);
}
// A hang at each step the run waits on: stopped at the limit, said, the run ended within the limit and a margin.
for (const [state, why, cfg] of [
  [{ dump: "hangs" }, "pg_dump", null],
  [{ securityhangs: "1" }, "the Keychain", undefined],
  [{ agehangs: "1" }, "age", undefined],
  [{ cp: "hangs" }, "the upload", undefined],
] as [Record<string, string>, string, string | null | undefined][]) {
  const t0 = Date.now();
  const r = run({ args: ["--step-timeout", "2", ...(cfg === null ? ["--local-only"] : []), "run"], state: { ...state, steptimeout: "2" }, seed: seedOld, status: oldStatus, ...(cfg === null ? { config: null } : {}) });
  const took = Date.now() - t0;
  ok(r.code === 1 && r.err.includes("ran past --step-timeout, 2 s"), `${why} hangs past --step-timeout: stopped, said (${r.code}: ${r.err.trim()})`);
  ok(took < 6500, `${why} hangs past --step-timeout 2: the run ended within 6.5 s, took ${took} ms`);
  ok(r.notified.length === 1 && leftovers(r.dir).length === 0, `${why} hangs past --step-timeout: one warning, nothing left (${readdirSync(r.dir).join(",")})`);
}
{
  // A command that ignores TERM is killed ten seconds on.
  const t0 = Date.now();
  const r = run({ args: ["--step-timeout", "1", "--local-only", "run"], config: null, state: { dump: "hangsterm", steptimeout: "1" }, seed: seedOld, status: oldStatus });
  const took = Date.now() - t0;
  ok(r.code === 1 && r.err.includes("ran past --step-timeout, 1 s") && took < 16000, `a pg_dump that ignores TERM: killed, said (${r.code}, ${took} ms: ${r.err.trim()})`);
  const childPid = pidIn(join(r.stub, "hanging"));
  ok(gone(childPid), `a pg_dump that ignores TERM: its process (${childPid}) is gone`);
}
{
  // A command that fails on its own just past a second's turn is no timeout, and its own words are the reason.
  const r = run({ args: ["--step-timeout", "2", "--local-only", "run"], config: null, state: { dump: "failslow", steptimeout: "2" }, seed: seedOld, status: oldStatus });
  ok(r.code === 1 && !r.err.includes("ran past") && r.err.includes("pg_dump failed (pg_dump: error: query failed: out of memory)"), `a pg_dump failing on its own at 1.2 s: its reason, no timeout (${r.err.trim()})`);
}
{
  // TERM while age runs: ended at once, age's process gone.
  const b = sandbox({ args: ["run"], state: { agehangs: "1" }, seed: seedOld, status: oldStatus });
  const p = Bun.spawn(b.argv, { env: b.env, stdout: "pipe", stderr: "pipe" });
  const t0 = Date.now();
  while (!lines(join(b.stub, "calls")).some((c) => c.startsWith("age ")) && Date.now() - t0 < 10000) Bun.sleepSync(50);
  Bun.sleepSync(200);
  p.kill("SIGTERM");
  const c = await p.exited;
  ok(c === 143 && leftovers(b.dir).length === 0, `TERM while age runs: exit 143, nothing left (${c}: ${readdirSync(b.dir).join(",")})`);
  Bun.sleepSync(300);
  ok(gone(pidIn(join(b.stub, "agepid"))), "TERM while age runs: age's process is gone");
}

// ── a first run's room: the database's size once, not twice ─────────────────────────────────────────────────────
for (const [freekb, good] of [["2450000", false], ["2600000", true]] as [string, boolean][]) {
  // The stub's database is 405,765,143 bytes: 396,255 KiB, plus the 2 GiB reserve, needs 2,493,407 KiB.
  const r = run({ args: ["--local-only", "run"], config: null, state: { freekb } });
  ok(r.code === (good ? 0 : 1), `a first run with ${freekb} KiB free: ${good ? "a dump" : "refused"} (${r.code}: ${r.err.trim()})`);
  if (!good) ok(r.err.includes("the database's 386 MiB, on a first run"), `a first run refused: the room said (${r.err.trim()})`);
}

{
  // A dump size in the status file too long for arithmetic is no size: the room is the database's, as on a first run.
  const r = run({ args: ["--local-only", "run"], config: null, state: { freekb: "2450000" }, status: `dump_bytes=99999999999999999999\n` });
  ok(r.code === 1 && r.err.includes("the database's 386 MiB, on a first run"), `a dump size of twenty digits: read as none (${r.code}: ${r.err.trim()})`);
}

// ── a runtime not up yet is waited for ───────────────────────────────────────────────────────────────────────────
{
  // The budget counts from the run's start, the project read included, so on a slow machine less of it is left for
  // the sleep: 5 s leaves at least 2 s of waiting where reading the project takes up to 3.
  const t0 = Date.now();
  const r = run({ args: ["--wait-runtime", "5", "--local-only", "run"], config: null, state: { downtimes: "1" } });
  ok(r.code === 0 && r.out.includes("waiting up to 5 s") && dumps(r.dir).length === 1 && Date.now() - t0 >= 2000, `a runtime down once: waited for, then a dump (${r.code}, ${Date.now() - t0} ms: ${r.out.trim()})`);
  const f = run({ args: ["--wait-runtime", "2", "--local-only", "run"], config: null, state: { runtime: "down" } });
  ok(f.code === 1 && f.notified.length === 1 && f.notified[0].includes("does not answer"), `a runtime down past --wait-runtime: warned (${f.code})`);
}

// ── times in the future, counts unread, the status file ─────────────────────────────────────────────────────────
{
  // A clock that once ran ahead: a dump time a month on is no time, so a dump is taken and nothing reads as fresh.
  const ahead = now() + 30 * 86400;
  const st = `dump=${OLD}\ndump_at=${ahead}\nupload=s3://${BUCKET}/open-brain/open-brain/daily/${OLD}.age\nupload_at=${ahead}\n`;
  const s = run({ args: ["status"], seed: seedOld, status: st });
  ok(s.code === 1 && s.err.includes("no good dump") && s.err.includes("no off-machine copy"), `status, times in the future: stale (${s.code}: ${s.err.trim()})`);
  const r = run({ args: ["--if-due", "--local-only", "run"], config: null, seed: seedOld, status: st });
  ok(r.code === 0 && dumps(r.dir).length === 2, `--if-due, a dump time in the future: a dump taken (${r.code}: ${r.out.trim()})`);
}
{
  const r = run({ args: ["--local-only", "run"], config: null, state: { psql: "fails" } });
  ok(r.code === 0 && status(r.dir).thoughts === "unread:unread" && status(r.dir).audit === "24000:24003", `psql failing on thoughts: counts recorded as unread (${status(r.dir).thoughts})`);
}
{
  // Two runs: each key once in the status file, and --if-due records its own run.
  const b = sandbox({ args: [], config: null, state: { stamp: "20270115T033000Z" } });
  again(b, ["--local-only", "run"]);
  writeFileSync(join(b.stub, "stamp"), "20270116T033000Z");
  again(b, ["--local-only", "run"]);
  const keys = lines(join(b.dir, "open-brain.status")).map((l) => l.slice(0, l.indexOf("=")));
  ok(keys.length === new Set(keys).size && keys.length === 10 && keys.includes("backup_ok_at") && keys.includes("backup_failed_at"), `two runs: each key once in the status file (${keys.join(",")})`);
  writeFileSync(join(b.dir, "open-brain.status"), read(join(b.dir, "open-brain.status")).replace(/last_run_at=\d+/, "last_run_at=1000"));
  const r = again(b, ["--if-due", "--local-only", "run"]);
  ok(r.code === 0 && status(b.dir).last_run === "ok" && Math.abs(Number(status(b.dir).last_run_at) - now()) < 60, `--if-due with nothing due: records its run (${status(b.dir).last_run_at})`);
  ok(!r.calls.some((c) => c.startsWith("aws ") || c.startsWith("age ")), "--if-due --local-only: nothing off the machine");
}
{
  // --local-only with an upload owed by the status: still nothing off the machine.
  const st = `dump=${OLD}\ndump_at=${now() - 3600}\n`;
  const r = run({ args: ["--if-due", "--local-only", "run"], seed: seedOld, status: st });
  ok(r.code === 0 && !r.calls.some((c) => c.startsWith("aws ") || c.startsWith("age ") || c.startsWith("security ")), `--if-due --local-only, nothing uploaded before: no off-machine step (${r.code})`);
}

// ── the warning reaches the operator whatever else fails ────────────────────────────────────────────────────────
{
  // Standard output and error closed (a log on a full disk can't be written): the notification still comes.
  const b = sandbox({ args: [], state: { freekb: "1024" }, seed: seedOld, status: oldStatus });
  const p = Bun.spawnSync(["/bin/bash", "-c", 'exec >&- 2>&-; exec /bin/bash "$@"', "bash", ...b.argv.slice(1), "--wait-runtime", "0", "run"], { env: b.env });
  ok(p.exitCode === 1 && lines(join(b.stub, "notified")).length === 1, `a full disk with the log unwritable: exit 1, notified (${p.exitCode}, ${lines(join(b.stub, "notified")).length})`);
}
{
  // A failure no step foresaw (a status file it can't read): the run still warns, saying its exit status.
  const b = sandbox({ args: [], config: null, status: oldStatus, seed: seedOld });
  chmodSync(join(b.dir, "open-brain.status"), 0o000);
  const r = again(b, ["--if-due", "--local-only", "run"]);
  chmodSync(join(b.dir, "open-brain.status"), 0o600);
  if (process.getuid?.() !== 0) ok(r.code !== 0 && r.notified.length === 1 && r.notified[0].includes("stopped unexpectedly"), `an unforeseen failure: warned all the same (${r.code}: ${r.notified.join(" | ")})`);
}
{
  const b = sandbox({ args: [], seed: seedOld, status: oldStatus });
  chmodSync(b.conf, 0o000);
  const r = again(b, ["run"]);
  chmodSync(b.conf, 0o600);
  if (process.getuid?.() !== 0) ok(r.code === 1 && r.notified.length === 1 && r.notified[0].includes("can't be read"), `a settings file it can't read: warned (${r.code}: ${r.err.trim()})`);
}

// ── a directory named like a killed run's temp file is no file of its own ────────────────────────────────────────
{
  const r = run({ args: ["--local-only", "run"], config: null, seed: (dir) => { mkdirSync(join(dir, ".open-brain-nightly-20261228T010101Z.dump.DiR123")); } });
  ok(r.code === 0 && existsSync(join(r.dir, ".open-brain-nightly-20261228T010101Z.dump.DiR123")), `a directory named like a temp dump: left alone, the run good (${r.code}: ${r.err.trim()})`);
}

// ── TERM to a run whose command ignores TERM ─────────────────────────────────────────────────────────────────────
{
  // TERM to the run while a command that ignores TERM runs: the command is killed a second on, not left behind.
  const b = sandbox({ args: ["run"], config: null, state: { dump: "hangsterm" }, seed: seedOld, status: oldStatus });
  const p = Bun.spawn([...b.argv.slice(0, -1), "--local-only", "run"], { env: b.env, stdout: "pipe", stderr: "pipe" });
  const t0 = Date.now();
  while (!existsSync(join(b.stub, "hanging")) && Date.now() - t0 < 10000) Bun.sleepSync(50);
  p.kill("SIGTERM");
  const c = await p.exited;
  Bun.sleepSync(500);
  ok(c === 143 && gone(pidIn(join(b.stub, "hanging"))), `TERM during a command that ignores TERM: exit 143, the command killed (${c})`);
}

// ── a failure's words: the container's timeout, stderr's last line, cut at 300, what is stale besides ────────────
for (const [state, why, words] of [
  [{ dump: "inner124", steptimeout: "2" }, "pg_dump stopped by the container's timeout", "pg_dump failed (it ran past --step-timeout, 2 s"],
  [{ psql: "inner124", steptimeout: "2" }, "a count stopped by the container's timeout", "psql ran past --step-timeout, 2 s"],
] as [Record<string, string>, string, string][]) {
  const r = run({ args: ["--step-timeout", "2", "--local-only", "run"], config: null, state, seed: seedOld, status: oldStatus });
  ok(r.code === 1 && r.err.includes(words) && r.notified.length === 1, `${why} (exit 124): said as the limit (${r.code}: ${r.err.trim()})`);
}
for (const [dump, want] of [["multierr", "(second line)"], ["blankend", "(real error)"]] as [string, string][]) {
  const r = run({ args: ["--local-only", "run"], config: null, state: { dump }, seed: seedOld, status: oldStatus });
  ok(r.err.includes(`pg_dump failed ${want}`), `pg_dump's stderr ${dump}: its last line that says something (${r.err.trim()})`);
}
{
  const r = run({ args: ["--local-only", "run"], config: null, state: { dump: "longerr" }, seed: seedOld, status: oldStatus });
  const m = /pg_dump failed \((x+)\)/.exec(r.err);
  ok(m !== null && m[1].length === 300, `a long stderr line: cut to 300 characters (${m ? m[1].length : "none"})`);
}
{
  // A failed run's warning says what is stale besides.
  const r = run({ args: ["--wait-runtime", "0", "--local-only", "run"], config: null, state: { pgs: "none" } });
  ok(r.notified.length === 1 && r.notified[0].includes("(no good dump of open-brain is on this machine)"), `a failed first run: the warning says nothing good is there (${r.notified.join(" | ")})`);
  ok(lines(join(r.stub, "titles")).every((t) => t === "Brain backup (open-brain)") && !existsSync(join(r.stub, "osabad")), "the notification: its title, and the program, as meant");
}

// ── the step limit's KILL, and the wait for the runtime ──────────────────────────────────────────────────────────
{
  // A TERM-ignoring command: sent TERM first, KILL at ten seconds on, the run over within 13 s.
  const t0 = Date.now();
  const r = run({ args: ["--step-timeout", "1", "--local-only", "run"], config: null, state: { dump: "hangsterm", steptimeout: "1" }, seed: seedOld, status: oldStatus });
  ok(r.code === 1 && existsSync(join(r.stub, "gotterm")) && Date.now() - t0 < 13000, `TERM first, then KILL: within 13 s (${Date.now() - t0} ms, TERM seen: ${existsSync(join(r.stub, "gotterm"))})`);
}
{
  // The wait reads the clock: a runtime whose answers are slow can't stretch it.
  const t0 = Date.now();
  const r = run({ args: ["--step-timeout", "10", "--wait-runtime", "5", "--local-only", "run"], config: null, state: { psslow: "3", steptimeout: "10" } });
  ok(r.code === 1 && Date.now() - t0 < 10000, `a slow runtime with --wait-runtime 5: given up by the clock (${Date.now() - t0} ms)`);
  // Postgres not taking connections yet is waited for too.
  const q = run({ args: ["--wait-runtime", "3", "--local-only", "run"], config: null, state: { notready: "1" } });
  ok(q.code === 0 && q.out.includes("takes no connections yet") && dumps(q.dir).length === 1, `postgres not ready once: waited for (${q.code}: ${q.out.trim()})`);
  // A compose that can't read the project yet (a podman machine still starting) is waited for in a run.
  // read_project asks the runtime's compose, then docker's, then podman's: three fail before the read does.
  const c = run({ args: ["--wait-runtime", "3", "--local-only", "run"], config: null, state: { composefails: "3" } });
  ok(c.code === 0 && dumps(c.dir).length === 1, `compose failing once at login: read again, then a dump (${c.code}: ${c.err.trim()})`);
  // One budget for both waits: compose failing for the first 3 s, then the runtime down, ends at --wait-runtime 3,
  // not at twice it.
  const t1 = Date.now();
  const w = run({ args: ["--wait-runtime", "3", "--local-only", "run"], config: null, state: { composefails: "3", runtime: "down" } });
  ok(w.code === 1 && Date.now() - t1 < 5500, `compose late, then the runtime down: one --wait-runtime for both (${w.code}, ${Date.now() - t1} ms)`);
  const cs = run({ args: ["status"], state: { composefails: "3" } });
  ok(cs.code === 2, `compose failing once, status: no waiting, a usage error (${cs.code})`);
}
{
  // SIGKILL while waiting for the runtime: the wait's sleep holds no copy of the lock, so a run at once takes it.
  const b = sandbox({ args: [], config: null, state: { runtime: "down" }, seed: seedOld, status: freshStatus() });
  const p = Bun.spawn([...b.argv, "--wait-runtime", "30", "--local-only", "run"], { env: b.env, stdout: "pipe", stderr: "pipe" });
  const t0 = Date.now();
  while (!lines(join(b.stub, "calls")).some((c) => c.startsWith("docker ps ")) && Date.now() - t0 < 10000) Bun.sleepSync(50);
  Bun.sleepSync(300);
  p.kill("SIGKILL"); await p.exited;
  rmSync(join(b.stub, "runtime"));
  writeFileSync(join(b.dir, "open-brain.status"), oldStatus);
  const r = again(b, ["--local-only", "run"]);
  ok(lines(join(b.stub, "calls")).some((c) => c.startsWith("docker ps ")), "SIGKILL while waiting: the run was waiting when killed");
  ok(r.code === 0 && !r.out.includes("another run holds") && dumps(b.dir).length === 2, `SIGKILL while waiting: the next run takes the lock (${r.code}: ${r.out.trim()})`);
}
{
  // A timeout in the wait, then a failure of pg_dump's own: its own words, not the wait's timeout. The wait leaves
  // room for a loaded machine: with 2 s the first answer's timeout used it all up there.
  const r = run({ args: ["--step-timeout", "1", "--wait-runtime", "8", "--local-only", "run"], config: null, state: { psslowonce: "3", dump: "fails", steptimeout: "1" }, seed: seedOld, status: oldStatus });
  ok(r.code === 1 && r.err.includes("pg_dump failed (pg_dump: error: connection lost)") && !r.err.includes("ran past"), `a timeout in the wait, then pg_dump's own failure: its own words (${r.err.trim()})`);
}

// ── the status file, the log and the exit trap ───────────────────────────────────────────────────────────────────
{
  // A status file it can't read is left as it is, not rewritten from nothing: the runtime down, so the run fails
  // (and fail() writes its status) before it reads the file.
  const b = sandbox({ args: [], config: null, status: oldStatus, seed: seedOld, state: { runtime: "down" } });
  chmodSync(join(b.dir, "open-brain.status"), 0o000);
  again(b, ["--wait-runtime", "0", "--local-only", "run"]);
  chmodSync(join(b.dir, "open-brain.status"), 0o600);
  if (process.getuid?.() !== 0) ok(read(join(b.dir, "open-brain.status")) === oldStatus, "a status file it can't read: left whole");
}
{
  // The log's pipe closed before the first line (`run | true`: true reads nothing and is gone): the run goes on to
  // its end. A reader that took a line first (head -n 1) could take them all before closing, and send no SIGPIPE.
  const b = sandbox({ args: [], config: null, seed: seedOld, status: oldStatus });
  const p = Bun.spawnSync(["/bin/bash", "-c", '"$@" | true', "bash", ...b.argv, "--local-only", "run"], { env: b.env });
  ok(status(b.dir).last_run === "ok" && dumps(b.dir).length === 2, `the log's pipe closed: the run ends well (${p.exitCode}, ${status(b.dir).last_run})`);
  // Standard output closed from the start: a good run, exit 0.
  const c = sandbox({ args: [], config: null, seed: seedOld, status: oldStatus });
  const q = Bun.spawnSync(["/bin/bash", "-c", 'exec >&-; exec "$@"', "bash", ...c.argv, "--local-only", "run"], { env: c.env });
  ok(q.exitCode === 0 && dumps(c.dir).length === 2, `standard output closed: a good run, exit 0 (${q.exitCode})`);
}
{
  // The exit trap can't be cut short: a removal that fails after a good run is no failure, and after an unforeseen
  // failure the warning still comes.
  const r = run({ args: ["--local-only", "run"], config: null, state: { rmfails: "1" } });
  ok(r.code === 0 && r.notified.length === 0, `a good run whose work directory can't be removed: exit 0, quiet (${r.code}: ${r.err.trim()})`);
  const b = sandbox({ args: [], config: null, status: oldStatus, seed: seedOld, state: { rmfails: "1" } });
  chmodSync(join(b.dir, "open-brain.status"), 0o000);
  const u = again(b, ["--if-due", "--local-only", "run"]);
  chmodSync(join(b.dir, "open-brain.status"), 0o600);
  if (process.getuid?.() !== 0) ok(u.code !== 0 && u.notified.length === 1 && u.notified[0].includes("stopped unexpectedly"), `an unforeseen failure with a removal failing too: warned (${u.code}: ${u.notified.join(" | ")})`);
}

// ── times ahead, a dump size past the cap, UPLOAD_CHECKSUM ───────────────────────────────────────────────────────
{
  // Times: ten minutes ahead is ahead; a dump size of nineteen digits is past the cap.
  const st = `dump=${OLD}\ndump_at=${now() + 600}\nupload=s3://${BUCKET}/open-brain/open-brain/daily/${OLD}.age\nupload_at=${now() + 600}\n`;
  const s = run({ args: ["status"], seed: seedOld, status: st });
  ok(s.code === 1 && s.err.includes("no good dump") && s.out.includes("of no readable age"), `times ten minutes ahead: none (${s.code}: ${s.out.trim()})`);
  const r = run({ args: ["--local-only", "run"], config: null, state: { freekb: "2450000" }, status: `dump_bytes=9999999999999999999\n` });
  ok(r.code === 1 && r.err.includes("on a first run"), `a dump size of nineteen digits: read as none (${r.code}: ${r.err.trim()})`);
}
{
  // UPLOAD_CHECKSUM: CRC32 by default, none for a provider that refuses it, anything else refused.
  const d = run({ args: ["run"] });
  ok(lines(join(d.stub, "checksums")).every((c) => c === "CRC32") && lines(join(d.stub, "checksums")).length === 2, `uploads carry CRC32 by default (${read(join(d.stub, "checksums")).trim()})`);
  const n = run({ args: ["run"], config: goodConfig("UPLOAD_CHECKSUM=none\n") });
  ok(n.code === 0 && lines(join(n.stub, "checksums")).every((c) => c === "none"), `UPLOAD_CHECKSUM=none: no checksum sent (${n.code})`);
  const x = run({ args: ["run"], config: goodConfig("UPLOAD_CHECKSUM=MD5\n") });
  ok(x.code === 1 && x.err.includes("UPLOAD_CHECKSUM is CRC32"), `UPLOAD_CHECKSUM=MD5: refused (${x.err.trim()})`);
}

// ── install and uninstall: the LaunchAgent, through a stub launchctl, under the sandbox's HOME ─────────────────────
const agentOf = (b: Box): string => join(b.sb, "home", "Library", "LaunchAgents", "org.openbrain.backup.open-brain.plist");
const agentDirOf = (b: Box): string => dirname(agentOf(b));
const lcCalls = (b: Box): string[] => lines(join(b.stub, "calls")).filter((c) => c.startsWith("launchctl "));
{
  // A first install: the agent written, loaded, its run at load read back.
  const b = sandbox({ args: [] });
  const r = again(b, ["install"]);
  const printed = again(b, ["plist"]).out;
  ok(r.code === 0 && r.out.includes("installed ") && r.out.includes("its run at load exited 0"), `install: loaded, its run at load exited 0 (${r.code}: ${r.out.trim()} / ${r.err.trim()})`);
  ok(read(agentOf(b)) === printed && printed.includes("<key>Label</key>"), "install: the agent in place is the one plist prints");
  ok((statSync(agentOf(b)).mode & 0o777) === 0o644, "install: the agent is mode 0644, as launchd reads it");
  ok(read(join(b.stub, "agent.loaded.plist")) === printed, "install: the agent loaded is the one in place");
  const lc = lcCalls(b).map((c) => c.split(" ")[1]);
  ok(lc[0] === "print" && lc.includes("bootstrap") && !lc.includes("bootout"), `install over nothing: no bootout, then bootstrap (${lc.join(",")})`);
  ok(readdirSync(agentDirOf(b)).length === 1, `install: nothing else left in LaunchAgents (${readdirSync(agentDirOf(b)).join(",")})`);
  // Again, with another time: the agent loaded before is unloaded first, then replaced.
  const r2 = again(b, ["--at", "04:05", "install"]);
  const lc2 = lcCalls(b).slice(lc.length).map((c) => c.split(" ")[1]);
  ok(r2.code === 0 && r2.out.includes("unloaded the agent installed before"), `install again: the old agent unloaded (${r2.code}: ${r2.out.trim()})`);
  ok(lc2.indexOf("bootout") >= 0 && lc2.indexOf("bootout") < lc2.indexOf("bootstrap"), `install again: bootout before bootstrap (${lc2.join(",")})`);
  ok(read(agentOf(b)).includes("<key>Hour</key><integer>4</integer><key>Minute</key><integer>5</integer>"), "install again: the agent replaced with the new time");
  // uninstall: unloaded and removed; again, nothing to do.
  const u = again(b, ["uninstall"]);
  ok(u.code === 0 && u.out.includes("unloaded ") && u.out.includes("removed ") && !existsSync(agentOf(b)) && !existsSync(join(b.stub, "agentloaded")), `uninstall: unloaded and removed (${u.code}: ${u.out.trim()})`);
  const u2 = again(b, ["uninstall"]);
  ok(u2.code === 0 && u2.out.includes("nothing done"), `uninstall with nothing installed: nothing done, exit 0 (${u2.code}: ${u2.out.trim()})`);
}
{
  // A refused agent (no postgres found) leaves the agent installed before as it was, loaded.
  const b = sandbox({ args: [], state: { pgs: "none" } });
  mkdirSync(agentDirOf(b), { recursive: true });
  writeFileSync(agentOf(b), "THE AGENT BEFORE");
  writeFileSync(join(b.stub, "agentloaded"), "");
  const r = again(b, ["install"]);
  ok(r.code === 2 && r.err.includes("finds no running postgres"), `install refused: exit 2, said (${r.code}: ${r.err.trim()})`);
  ok(read(agentOf(b)) === "THE AGENT BEFORE" && existsSync(join(b.stub, "agentloaded")), "install refused: the agent before stays in place and loaded");
  ok(!lcCalls(b).some((c) => c.startsWith("launchctl bootout") || c.startsWith("launchctl bootstrap")), "install refused: nothing unloaded or loaded");
  ok(readdirSync(agentDirOf(b)).length === 1, `install refused: no file of its own left (${readdirSync(agentDirOf(b)).join(",")})`);
}
{
  // launchd refusing the agent: said, exit 1.
  const b = sandbox({ args: [], state: { bootstrapfails: "1" } });
  const r = again(b, ["install"]);
  ok(r.code === 1 && r.err.includes("launchctl could not load") && existsSync(agentOf(b)), `install, launchd refusing it: exit 1, said, the file in place (${r.code}: ${r.err.trim()})`);
}
{
  // The run at load failing: said, with the log's last lines, exit 1; the agent stays loaded.
  const b = sandbox({ args: [], state: { agentexit: "1" } });
  mkdirSync(join(b.sb, "home", "Library", "Logs"), { recursive: true });
  writeFileSync(join(b.sb, "home", "Library", "Logs", "open-brain-backup-open-brain.log"), "backup: WARNING the backup failed: the reason\n");
  const r = again(b, ["install"]);
  ok(r.code === 1 && r.err.includes("its run at load exited 1") && r.err.includes("the backup failed: the reason") && existsSync(join(b.stub, "agentloaded")), `install, its run at load failing: exit 1, the log quoted, still loaded (${r.code}: ${r.err.trim()})`);
}
{
  // An agent launchd won't let go of: uninstall says so after ten seconds, exit 1. The seconds are counted through a
  // sleep stub that returns at once: ten real ones would cost CI's consistency job ten seconds it hasn't got.
  const b = sandbox({ args: [], state: { bootoutstuck: "1" } });
  writeFileSync(join(b.stub, "agentloaded"), "");
  writeFileSync(join(b.bin, "sleep"), `#!/bin/sh\nprintf 'sleep %s\\n' "$*" >> "$STUB_DIR/calls"\n`);
  chmodSync(join(b.bin, "sleep"), 0o755);
  const r = again(b, ["uninstall"]);
  const sleeps = r.calls.filter((c) => c.startsWith("sleep "));
  ok(r.code === 1 && r.err.includes("still holds") && sleeps.length === 10 && sleeps.every((c) => c === "sleep 1"), `uninstall, launchd holding on: exit 1 after its ten seconds (${r.code}, ${sleeps.length} x ${sleeps[0] ?? "no sleep"})`);
}
{
  // A directory where the agent goes: refused, by hand to remove.
  const b = sandbox({ args: [] });
  mkdirSync(agentOf(b), { recursive: true });
  const r = again(b, ["install"]);
  ok(r.code === 2 && r.err.includes("not a plain file") && lcCalls(b).every((c) => c.startsWith("launchctl print")), `install over a directory: refused (${r.code}: ${r.err.trim()})`);
}
{
  // No launchctl (not macOS): install and uninstall refuse, pointing at cron.
  const r = run({ args: ["install"], noLaunchctl: true });
  ok(r.code === 2 && r.err.includes("launchctl is not on PATH") && r.err.includes("cron"), `install without launchctl: exit 2, cron named (${r.code}: ${r.err.trim()})`);
  const none = Bun.spawnSync(["/bin/sh", "-c", "command -v launchctl || echo none"], { env: sandbox({ args: [], noLaunchctl: true }).env }).stdout.toString().trim();
  ok(none === "none", `no launchctl: none on the row's PATH, so no real agent is loaded (found ${none})`);
}

// ── the restore test: the newest off-machine copy into a scratch postgres, counted and searched ───────────────────
const rtConfig = (extra = "AGE_IDENTITY_KEYCHAIN=open-brain-backup-age\n"): string => goodConfig(extra);
const started = (r: Result): string[] => lines(join(r.stub, "rtstarted"));
const removed = (r: Result): string[] => lines(join(r.stub, "rtremoved"));
// The metadata the aws stub keeps for the daily copy of the status file's dump.
const metaOf = (b: { stub: string; dir: string }): string => join(b.stub, "meta", BUCKET, "open-brain/open-brain/daily", `${status(b.dir).dump}.age`);
/** A box whose run (no restore test set up) left a good dump and its copy; then the settings name the age key. */
function seeded(state: Record<string, string> = {}, config = rtConfig()): Box {
  const b = sandbox({ args: [] });
  const r = again(b, ["run"]);
  if (r.code !== 0) throw new Error(`seeded: the run failed: ${r.err}`);
  writeFileSync(b.conf, config);
  for (const [k, v] of Object.entries(state)) writeFileSync(join(b.stub, k), v);
  return b;
}
{
  // A run with the restore test set up and none passed: the backup, then the test.
  const r = run({ args: ["run"], config: rtConfig() });
  ok(r.code === 0, `restore test in a run: exit 0 (${r.code}: ${r.err.trim()})`);
  ok(r.unexpected === "", `restore test in a run: unexpected runtime calls: ${r.unexpected}`);
  const st = status(r.dir);
  ok(st.last_run === "ok" && st.restore_test === "ok", `restore test in a run: the run and the test recorded ok (${st.last_run}, ${st.restore_test})`);
  ok(st.restore_test_counts === "thoughts 6000 (recorded 6000:6002), audit events 24000 (24000:24003), counts from its own metadata", `restore test in a run: the counts recorded (${st.restore_test_counts})`);
  ok(st.restore_test_copy === `s3://${BUCKET}/open-brain/open-brain/daily/${st.dump}.age`, `restore test in a run: the copy tested is the new dump's (${st.restore_test_copy})`);
  ok(Math.abs(Number(st.restore_test_at) - now()) < 60 && st.restore_test_ok_at === st.restore_test_at, "restore test in a run: tried and passed now");
  ok(read(metaOf(r)) === "thoughts=6000:6002,audit=24000:24003", "restore test in a run: the upload carries the dump's counts as its metadata");
  ok(r.calls.includes("security find-generic-password -s open-brain-backup-age -a age -w"), "restore test in a run: the private key is read from the Keychain item named, account age");
  ok(r.calls.findIndex((c) => c === "security find-generic-password -s open-brain-backup-age -a age") < r.calls.findIndex((c) => c.includes("Contents[].[Key,Size]")) && r.calls.findIndex((c) => c.endsWith("-a age -w")) > r.calls.findIndex((c) => c.includes("get-object")), "restore test in a run: the key's item checked first, without its secret; the key itself read only once the copy is down");
  ok(r.calls.includes("docker inspect --format {{.Image}} cid-pg") && read(join(r.stub, "rtimage")).trim() === "4b1e3c0d9a7f6e5d4c3b2a19087f6e5d4c3b2a19087f6e5d4c3b2a19087f6e5d", "restore test in a run: the scratch postgres runs the image id the project's postgres runs");
  ok(started(r).length === 1 && removed(r).includes(started(r)[0]), `restore test in a run: the scratch postgres started and removed with its volume (${started(r)} / ${removed(r)})`);
  ok(read(join(r.stub, "restored")) === read(join(r.dir, st.dump)), "restore test in a run: what pg_restore was handed is the dump itself, decrypted from the copy");
  const idPath = read(join(r.stub, "ageidentitypath")).trim();
  ok(/\/my backups\/nightly\/\.open-brain\.work\.[A-Za-z0-9]{6}\/identity$/.test(idPath) && !existsSync(idPath), `restore test in a run: the key was a file of the run's own, gone after (${idPath})`);
  ok(!existsSync(join(r.stub, "identityatrun")), "restore test in a run: the key's file was gone before the scratch postgres started, as soon as age had read it");
  const i = (s: string): number => r.calls.findIndex((c) => c.includes(s));
  ok(i("Contents[].[Key,Size]") > i("s3 cp") && i("get-object") > i("Contents[].[Key,Size]") && i("age --decrypt") > i("get-object") && i("docker run -d") > i("age --decrypt") && i("pg_restore -U postgres -d restore") > i("docker run -d") && i("-d restore -X -tAc SELECT count(*) FROM thoughts") > i("pg_restore -U postgres -d restore") && r.calls.lastIndexOf(`docker rm -f -v ${started(r)[0]}`) > i("search_thoughts_keyword"), `restore test in a run: its steps in order (${r.calls.join(" | ")})`);
  ok(read(join(r.stub, "rtnearestsql")).includes("match_thoughts((SELECT embedding FROM thoughts WHERE id = (SELECT id FROM y)), 0.0, 1)") && read(join(r.stub, "rtnearestsql")).includes("(m.similarity > 0.9999)") && read(join(r.stub, "rtkeywordsql")).includes("search_thoughts_keyword(w.word)"), "restore test in a run: the vector search for the thought's own embedding, and the keyword search for its word");
  ok(r.err.includes("restore test passed") || r.out.includes("restore test passed"), "restore test in a run: said it passed");
  ok(r.notified.length === 0 && leftovers(r.dir).length === 0, `restore test in a run: no warning, nothing left (${r.notified} / ${leftovers(r.dir)})`);
  noSecret(r, "restore test in a run");
  noIdentity(r, "restore test in a run");
}
{
  // Passed today: the next --if-due run takes no test; restore-test on demand takes one all the same; status says it.
  const b = sandbox({ args: [], config: rtConfig() });
  again(b, ["run"]);
  const n0 = lines(join(b.stub, "calls")).length;
  const r = again(b, ["--if-due", "run"]);
  ok(r.code === 0 && !r.calls.slice(n0).some((c) => c.includes("get-object") || c.includes("docker run")), `restore test passed today: an --if-due run takes none (${r.code})`);
  const t = again(b, ["restore-test"]);
  ok(t.code === 0 && started(t).length === 2 && removed(t).includes(started(t)[1]), `restore test on demand: taken all the same, exit 0 (${t.code}: ${t.err.trim()})`);
  const s = again(b, ["status"]);
  ok(s.code === 0 && s.out.includes("last restore test: ok (0 hours old), of s3://") && s.out.includes("it held thoughts 6000 (recorded 6000:6002), audit events 24000 (24000:24003), counts from its own metadata; the vector search found a thought's own embedding at similarity 1, and the keyword search 3 for a word of it"), `status after a restore test: says it (${s.code}: ${s.out.trim()})`);
}
{
  // Set up and never passed: status counts it stale; not set up: status says so and counts nothing.
  const b = seeded();
  const s = again(b, ["status"]);
  ok(s.code === 1 && s.out.includes("last restore test: none yet") && s.err.includes("no restore test of open-brain has passed"), `status, set up and never tested: stale (${s.code}: ${s.out.trim()} / ${s.err.trim()})`);
  writeFileSync(b.conf, goodConfig());
  const u = again(b, ["status"]);
  ok(u.code === 0 && u.out.includes("restore test: not set up"), `status, not set up: said, nothing stale (${u.code}: ${u.out.trim()})`);
}
for (const [state, words, why] of [
  [{ rtthoughts: "5999" }, "the restore holds 5999 thoughts, where the dump recorded 6000, then 6002", "fewer thoughts than the dump had"],
  [{ rtthoughts: "6003" }, "the restore holds 6003 thoughts, where the dump recorded 6000, then 6002", "more thoughts than the dump could"],
  [{ rtaudit: "24004" }, "the restore holds 24004 audit events, where the dump recorded 24000, then 24003", "more audit events than the dump could"],
  [{ rtthoughts: "lots" }, "the thoughts' count in the restore is no number (lots)", "a count that is no number"],
  [{ rtnearest: "false" }, "the vector search (match_thoughts) did not find a thought's own embedding at similarity 1 (it answered false)", "the vector search finding another"],
  [{ rtnearest: "none" }, "did not find a thought's own embedding at similarity 1 (it answered none)", "the vector search finding nothing"],
  [{ rtkeyword: "0" }, "the keyword search (search_thoughts_keyword) found nothing", "the keyword search finding nothing"],
  [{ rtrestore: "fails" }, 'pg_restore could not restore open-brain-nightly-', "pg_restore failing"],
  [{ rtrun: "fails" }, "a scratch postgres could not be started from 4b1e3c0d9a7f6e5d4c3b2a19087f6e5d4c3b2a19087f6e5d4c3b2a19087f6e5d", "the scratch postgres not starting"],
  [{ agedecryptfails: "1" }, "with the settings' private key (age: error: no identity matched any of the recipients)", "age not decrypting, its error said"],
  [{ identity: "not a key at all\n" }, "the age private key from the settings holds no line AGE-SECRET-KEY-", "a Keychain item that is no age key"],
  [{ noagekey: "1" }, "the Keychain holds no item with service open-brain-backup-age and account age", "no key in the Keychain"],
  [{ getshort: "1" }, "downloaded as 30 bytes where the listing says", "a download cut short"],
  [{ getfails: "1" }, "could not be downloaded (An error occurred (InvalidRequest): checksum mismatch)", "a download whose checksum fails"],
  [{ rtlist: "fails" }, "the copies under s3://ob1-backups-test/open-brain/open-brain/daily/ could not be listed (AccessDenied)", "the listing refused"],
  [{ image: "bad image;rm" }, "open-brain's postgres names no image the test can run", "an image name the test won't pass on"],
] as [Record<string, string>, string, string][]) {
  const b = seeded(state);
  const before = status(b.dir);
  const r = again(b, ["restore-test"]);
  const st = status(b.dir);
  ok(r.code === 1 && r.err.includes("backup: WARNING the restore test failed: ") && r.err.includes(words), `restore test, ${why}: exit 1, warned (${r.code}: ${r.err.trim()})`);
  ok(r.notified.length === 1 && r.notified[0].startsWith("the restore test failed: "), `restore test, ${why}: one notification (${r.notified.join(" | ")})`);
  ok((st.restore_test ?? "").startsWith("failed: ") && st.restore_test_ok_at === undefined, `restore test, ${why}: recorded as failed (${st.restore_test})`);
  ok(st.last_run === before.last_run && st.last_run_at === before.last_run_at && st.dump === before.dump, `restore test, ${why}: the backup's own record stands`);
  ok(started(r).every((c) => removed(r).includes(c)), `restore test, ${why}: every scratch postgres removed (${started(r)} / ${removed(r)})`);
  ok(!existsSync(join(b.stub, "secretsatrm")), `restore test, ${why}: the credentials file, the key and the decrypted dump gone before the container was removed (${read(join(b.stub, "secretsatrm")).trim()})`);
  ok(leftovers(b.dir).length === 0, `restore test, ${why}: nothing left (${leftovers(b.dir)})`);
  noIdentity(r, `restore test, ${why}`);
}
/** Set the dump's recorded counts, in the status file and on its copy's metadata alike. */
function setCounts(b: Box, t: string, a: string): void {
  const sf = join(b.dir, "open-brain.status");
  writeFileSync(sf, read(sf).replace(/^thoughts=.*$/m, `thoughts=${t}`).replace(/^audit=.*$/m, `audit=${a}`));
  writeFileSync(metaOf(b), `thoughts=${t},audit=${a}`);
}
for (const [counts, state, pass, why] of [
  [["6001:6000", "24000:24002"], { rtthoughts: "6000", rtaudit: "24001" }, true, "a thought deleted during the dump"],
  [["6000:6000", "24000:24002"], { rtthoughts: "5999", rtaudit: "24001" }, true, "a thought deleted, then one added, during the dump"],
  [["6000:6000", "24000:24002"], { rtthoughts: "5998", rtaudit: "24001" }, false, "two thoughts fewer than one event allows"],
  [["6000:6002", "24000:24003"], { rtthoughts: "6002", rtaudit: "24003" }, true, "the restore at the count after"],
  [["6000:6002", "24000:24003"], { rtthoughts: "6001", rtaudit: "24003" }, false, "a thought fewer than the count after, with no event after the dump"],
  [["0:0", "0:0"], { rtthoughts: "0", rtaudit: "0", rtembedded: "0" }, true, "an empty brain"],
] as [[string, string], Record<string, string>, boolean, string][]) {
  const b = seeded(state);
  setCounts(b, counts[0], counts[1]);
  const r = again(b, ["restore-test"]);
  if (pass) ok(r.code === 0 && status(b.dir).restore_test === "ok", `restore counts, ${why}: passes (${r.code}: ${r.err.trim()})`);
  else ok(r.code === 1 && r.err.includes("audit events were written between the first count and the dump"), `restore counts, ${why}: fails, saying the room (${r.code}: ${r.err.trim()})`);
}
for (const [counts, words, why] of [
  [["unread:6002", "24000:24003"], "the thoughts' counts recorded for", "a thoughts count the dump's run could not read"],
  [["6000:6002", "24000:unread"], "the audit events' counts recorded for", "an audit count the dump's run could not read"],
  [["0:99999999999999999999", "24000:24003"], "are not two numbers (0:99999999999999999999)", "a count too long for the shell's arithmetic"],
] as [[string, string], string, string][]) {
  const b = seeded();
  setCounts(b, counts[0], counts[1]);
  const r = again(b, ["restore-test"]);
  ok(r.code === 1 && r.err.includes(words) && !r.calls.some((c) => c.includes("get-object")), `restore counts, ${why}: refused, saying so, nothing downloaded (${r.code}: ${r.err.trim()})`);
}
{
  // The copy's metadata must agree with the status file's counts for its dump; a copy with none uses the status file's.
  const b = seeded();
  writeFileSync(metaOf(b), "thoughts=1:1,audit=2:2");
  const r = again(b, ["restore-test"]);
  ok(r.code === 1 && r.err.includes("says it holds thoughts 1:1 and audit events 2:2, where the status file recorded 6000:6002 and 24000:24003"), `a copy whose metadata disagrees: refused (${r.code}: ${r.err.trim()})`);
  rmSync(metaOf(b));
  const n = again(b, ["restore-test"]);
  ok(n.code === 0 && (status(b.dir).restore_test_counts ?? "").endsWith("counts from the status file (the copy carries none)"), `a copy with no metadata, of the status file's dump: its counts used (${n.code}: ${status(b.dir).restore_test_counts})`);
  ok(n.calls.some((c) => c.includes("head-object") && c.includes("[Metadata.thoughts,Metadata.audit]")), "the copy's metadata is read even where the status file names its dump");
}
{
  // The brain down: the image from its compose file; compose unable to name it: refused.
  const b = seeded({ pgs: "none", composeimage: "docker.io/pgvector/pgvector:0.8.7-pg16" });
  const r = again(b, ["restore-test"]);
  ok(r.code === 0 && read(join(b.stub, "rtimage")).trim() === "docker.io/pgvector/pgvector:0.8.7-pg16" && r.calls.some((c) => c.endsWith("config --images postgres")), `the brain down: the compose file's image (${r.code}: ${r.err.trim()})`);
  writeFileSync(join(b.stub, "composeimage"), "fails");
  const f = again(b, ["restore-test"]);
  ok(f.code === 1 && f.err.includes("open-brain's postgres is not running, and compose could not name its image"), `the brain down, compose refusing: refused (${f.code}: ${f.err.trim()})`);
}
{
  // Too little room in the runtime's storage, which the live brain shares: refused before the restore.
  const b = seeded({ rtfreekb: "1000" });
  const r = again(b, ["restore-test"]);
  ok(r.code === 1 && r.err.includes("storage, which the live brain's data shares, has 0 MiB free") && !existsSync(join(b.stub, "restored")), `too little room in the runtime's storage: refused, nothing restored (${r.code}: ${r.err.trim()})`);
  ok(started(r).every((c) => removed(r).includes(c)), "too little room in the runtime's storage: the scratch postgres removed");
}
{
  // Set up means the settings' last line, as the test reads it: a key named, then blanked, is not set up.
  const b = seeded({}, rtConfig("AGE_IDENTITY_KEYCHAIN=open-brain-backup-age\nAGE_IDENTITY_KEYCHAIN=\n"));
  const s = again(b, ["status"]);
  ok(s.code === 0 && s.out.includes("restore test: not set up"), `a key named, then blanked: not set up, nothing stale (${s.code}: ${s.out.trim()})`);
  const r = again(b, ["--if-due", "run"]);
  ok(r.code === 0 && started(r).length === 0 && !r.calls.some((c) => c.includes("-a age")), `a key named, then blanked: no test taken (${r.code})`);
}
{
  // status names the copy a failed test was about, and which searches ran.
  const b = seeded({ rtthoughts: "5999" });
  again(b, ["restore-test"]);
  const s = again(b, ["status"]);
  ok(s.out.includes("last restore test: failed: the restore holds 5999 thoughts") && s.out.includes(`, of s3://${BUCKET}/open-brain/open-brain/daily/${status(b.dir).dump}.age`), `status after a failed test: names the copy it tested (${s.out.trim()})`);
  // A test that passed, then one that failed before choosing a copy: the failure names no copy, not even the earlier
  // one's.
  const k = seeded();
  again(k, ["restore-test"]);
  writeFileSync(join(k.stub, "noagekey"), "1");
  again(k, ["restore-test"]);
  const kl = again(k, ["status"]).out.split("\n").find((l) => l.startsWith("last restore test:")) ?? "";
  ok(kl.startsWith("last restore test: failed: the Keychain holds no item") && !kl.includes(" of s3://"), `status after a test that failed before choosing a copy: no copy named, the earlier test's included (${kl})`);
  const w = seeded({ rtkeyword: "noword" });
  again(w, ["restore-test"]);
  ok(again(w, ["status"]).out.includes("no keyword search ran"), "status after a test with no keyword search: says so");
  const e = seeded({ rtembedded: "0" });
  again(e, ["restore-test"]);
  ok(again(e, ["status"]).out.includes("no search ran: no thought holds an embedding"), "status after a test with no search: says so");
}
{
  // The copy's size in each disk check, with no reserve: a copy of 1 MiB needs 6 MiB here and 4 MiB in the runtime's
  // storage.
  const pad = (b: Box): void => {
    const f = join(b.stub, "store", BUCKET, "open-brain/open-brain/daily", `${status(b.dir).dump}.age`);
    writeFileSync(f, Buffer.concat([readFileSync(f), Buffer.alloc(1048576 - statSync(f).size)]));
  };
  const h = seeded({ freekb: String(5 * 1024) });
  pad(h);
  const hr = again(h, ["--reserve-mb", "0", "restore-test"]);
  ok(hr.code === 1 && hr.err.includes("has 5 MiB free and the test needs 6 MiB (the copy, its decrypted dump and the restored database at four times the copy"), `a 1 MiB copy with 5 MiB free here: refused (${hr.code}: ${hr.err.trim()})`);
  const c = seeded({ freekb: String(7 * 1024), rtfreekb: String(3 * 1024) });
  pad(c);
  const cr = again(c, ["--reserve-mb", "0", "restore-test"]);
  ok(cr.code === 1 && cr.err.includes("has 3 MiB free and the restore needs 4 MiB (four times the copy"), `a 1 MiB copy with 3 MiB free in the runtime's storage: refused (${cr.code}: ${cr.err.trim()})`);
  const g = seeded({ freekb: String(7 * 1024), rtfreekb: String(5 * 1024) });
  pad(g);
  const gr = again(g, ["--reserve-mb", "0", "restore-test"]);
  ok(gr.code === 0, `a 1 MiB copy with room in both: passes (${gr.code}: ${gr.err.trim()})`);
}
{
  // A copy uploaded before uploads carried counts is of a dump whose run counted the thoughts first at the start: a
  // write between those two counts is in the audit count alone, so only the count after bounds its thoughts. With its
  // own counts, both bound them.
  const b = seeded({ rtthoughts: "101", rtaudit: "201" });
  setCounts(b, "100:101", "201:201");
  rmSync(metaOf(b));
  const r = again(b, ["restore-test"]);
  ok(r.code === 0, `a copy without counts, a write between its first two counts: passes (${r.code}: ${r.err.trim()})`);
  setCounts(b, "100:101", "201:201");
  const m = again(b, ["restore-test"]);
  ok(m.code === 1 && m.err.includes("the restore holds 101 thoughts, where the dump recorded 100, then 101"), `the same counts carried by the copy: the count before bounds them too (${m.code}: ${m.err.trim()})`);
}
{
  // The image: two running postgres refused; compose's answer of more than one line refused, not joined; compose's
  // error text in neither the log nor the status file.
  const t = seeded({ pgs: "two" });
  const tr = again(t, ["restore-test"]);
  ok(tr.code === 1 && tr.err.includes("open-brain has more than one running postgres container"), `two running postgres: refused (${tr.code}: ${tr.err.trim()})`);
  const l = seeded({ pgs: "none", composeimage: "WARN: the attribute version is obsolete\ndocker.io/pgvector/pgvector:0.8.6-pg16" });
  const lr = again(l, ["restore-test"]);
  ok(lr.code === 1 && lr.err.includes("named no single image") && started(lr).length === 0, `compose naming two lines: refused, nothing started (${lr.code}: ${lr.err.trim()})`);
  const f = seeded({ pgs: "none", composeimage: "fails" });
  const fr = again(f, ["restore-test"]);
  ok(fr.code === 1 && fr.err.includes("compose could not name its image:") && fr.err.includes("config --quiet") && !fr.err.includes("MCP_ACCESS_KEYS") && !read(join(f.dir, "open-brain.status")).includes("MCP_ACCESS_KEYS"), `compose refusing: its error text in neither the log nor the status file (${fr.code}: ${fr.err.trim()})`);
}
{
  // A test that stops unforeseen, still recorded as started, is recorded as failed by the exit trap.
  const b = seeded({ getnone: "1" });
  const r = again(b, ["restore-test"]);
  const st = status(b.dir);
  ok(r.code !== 0 && (st.restore_test ?? "").startsWith("failed: stopped unexpectedly (exit ") && r.err.includes("the restore test stopped unexpectedly"), `a test that stops unforeseen: recorded as failed, warned (${r.code}: ${st.restore_test})`);
  ok(Math.abs(Number(st.test_failed_at) - now()) < 120, `a test that stops unforeseen: its failure's time recorded (${st.test_failed_at})`);
}
{
  // restore-test failing before the test itself (its work directory): the test's failure, never the backup's, and after
  // a pass it names no copy, not even the earlier test's.
  const b = seeded();
  again(b, ["restore-test"]);
  writeFileSync(join(b.bin, "mktemp"), '#!/bin/sh\nfor a in "$@"; do [ "$a" != -d ] || exit 1; done\nexec /usr/bin/mktemp "$@"\n');
  chmodSync(join(b.bin, "mktemp"), 0o755);
  const before = status(b.dir);
  const r = again(b, ["restore-test"]);
  const st = status(b.dir);
  ok(r.code === 1 && r.err.includes("WARNING the restore test failed: a private directory") && st.last_run === before.last_run && st.last_run_at === before.last_run_at, `restore-test failing before the test: the test's failure, the backup's record standing (${r.code}: ${r.err.trim()})`);
  ok((st.restore_test ?? "").startsWith("failed: a private directory") && !st.restore_test_copy, `restore-test failing before the test, after a pass: no copy named (${st.restore_test_copy})`);
  ok(Math.abs(Number(st.test_failed_at) - now()) < 120, `restore-test failing before the test: its failure's time recorded (${st.test_failed_at})`);
}
{
  // A dump counted before counts_order (PR 1's order), its upload owed: uploaded with no counts, so the test bounds it
  // by the count after alone.
  const b = sandbox({ args: [] });
  again(b, ["--local-only", "run"]);
  const sf = join(b.dir, "open-brain.status");
  writeFileSync(sf, read(sf).replace(/^counts_order=.*\n/m, ""));
  const r = again(b, ["--if-due", "run"]);
  const meta = metaOf(b);
  ok(r.code === 0 && existsSync(join(b.stub, "store", BUCKET, "open-brain/open-brain/daily", `${status(b.dir).dump}.age`)) && !existsSync(meta), `a dump counted before counts_order, uploaded later: no counts on its copy (${r.code}: ${read(meta)})`);
}
{
  // A test still `started`: with the lock free, status says it was stopped; held, it reads as running.
  const b = seeded();
  const sf = join(b.dir, "open-brain.status");
  writeFileSync(sf, read(sf) + `restore_test=started\nrestore_test_at=${now() - 3600}\n`);
  const s = again(b, ["status"]);
  ok(s.out.includes("last restore test: started, then stopped before it could record an end"), `a test left started, the lock free: said stopped (${s.out.trim()})`);
  const holder = await holdLock(join(b.dir, ".open-brain.lock"), join(b.stub, "held2"));
  const h = again(b, ["status"]);
  holder.kill(); await holder.exited;
  ok(h.out.includes("last restore test: started (1 hours old)"), `a test started, the lock held: reads as running (${h.out.trim()})`);
}
{
  // A killed run left `started`: this run, stopping unforeseen before its own test, leaves that record as it is.
  const b = seeded();
  const sf = join(b.dir, "open-brain.status");
  const at = String(now() - 30 * 3600);
  writeFileSync(sf, read(sf) + `restore_test=started\nrestore_test_at=${at}\n`);
  mkdirSync(join(b.dir, ".open-brain.work.AbC123"));
  writeFileSync(join(b.stub, "rmfails"), "1");
  const r = again(b, ["restore-test"]);
  const st = status(b.dir);
  ok(r.code !== 0 && st.restore_test === "started" && st.restore_test_at === at, `another run's started, this run stopping before its test: left as it is (${r.code}: ${st.restore_test} ${st.restore_test_at})`);
}
{
  // status: --local-only names why there is no test; a key removed after tests says the monthly test no longer runs.
  const b = seeded();
  again(b, ["restore-test"]);
  const l = again(b, ["--local-only", "status"]);
  ok(l.out.includes("last restore test: ok") && l.out.includes("no restore test runs under --local-only") && !l.out.includes("no longer set up"), `--local-only after a test: the test said, and --local-only named (${l.out.trim()})`);
  writeFileSync(b.conf, goodConfig());
  const k = again(b, ["status"]);
  ok(k.out.includes("the restore test is no longer set up in ") && k.out.includes("no monthly test runs"), `the key removed after a test: said (${k.out.trim()})`);
  const n = seeded();
  const nl = again(n, ["--local-only", "status"]);
  ok(nl.out.includes("restore test: none under --local-only"), `--local-only, never tested: the reason named (${nl.out.trim()})`);
}
{
  // The scratch postgres the exit trap could not remove: said in the log.
  const b = seeded({ rtrestore: "fails", rtrmfails: "1" });
  const r = again(b, ["restore-test"]);
  ok(r.code === 1 && (r.out + r.err).includes("was not removed (Error: no container with name or ID found): the next run removes it"), `the trap's rm failing: said (${(r.out + r.err).trim().slice(-200)})`);
}
{
  // compose's answer: no final newline taken; white space inside the name refused, never joined.
  const n = seeded({ pgs: "none", composenonl: "1" });
  const nr = again(n, ["restore-test"]);
  ok(nr.code === 0 && read(join(n.stub, "rtimage")).trim() === "docker.io/pgvector/pgvector:0.8.6-pg16", `compose's answer with no final newline: taken (${nr.code}: ${nr.err.trim()})`);
  const w = seeded({ pgs: "none", composeimage: "pgvector/pgvector :pg16" });
  const wr = again(w, ["restore-test"]);
  ok(wr.code === 1 && wr.err.includes("names no image the test can run") && started(wr).length === 0, `compose's answer with white space inside: refused (${wr.code}: ${wr.err.trim()})`);
}
{
  // The live database larger than four times the copy: the restored database sized by it, in both checks.
  const b = seeded({ livesize: String(10 * 1024 ** 3), rtfreekb: String(5 * 1024 * 1024) });
  const r = again(b, ["restore-test"]);
  ok(r.code === 1 && r.err.includes("storage, which the live brain's data shares, has 5120 MiB free and the restore needs 12288 MiB (the live database's size"), `a live database of 10 GiB: the runtime's storage needs it (${r.code}: ${r.err.trim()})`);
  const h = seeded({ livesize: String(10 * 1024 ** 3), freekb: String(11 * 1024 * 1024) });
  const hr = again(h, ["restore-test"]);
  ok(hr.code === 1 && hr.err.includes("the restored database at the live database's size"), `a live database of 10 GiB: this machine's disk needs it too (${hr.code}: ${hr.err.trim()})`);
}
{
  // A backup's run, with no test set up too, removes what a killed test left: no scratch postgres outlives it a month.
  const b = sandbox({ args: [], state: { leftcontainers: "open-brain-restore-test-20261201T000000Z\nsomeone-elses\n" } });
  const r = again(b, ["run"]);
  ok(r.code === 0 && removed(r).includes("open-brain-restore-test-20261201T000000Z") && !removed(r).includes("someone-elses"), `a backup's run: a killed test's container removed (${r.code}: ${removed(r)})`);
}
{
  // pg_restore's error cut at its first quote: no thought's text reaches the log, the status file or a notification.
  const b = seeded({ rtrestore: "fails" });
  const r = again(b, ["restore-test"]);
  ok(r.err.includes("pg_restore could not restore") && r.err.includes("could not execute query: ERROR:  type …") && !r.err.includes("vector") && !read(join(b.dir, "open-brain.status")).includes("vector"), `pg_restore's error: cut at its first quote (${r.err.trim().slice(0, 200)})`);
  const l = seeded({ rtrestore: "leaks" });
  const lr = again(l, ["restore-test"]);
  ok(lr.err.includes("pg_restore: error: COPY failed for table …") && !lr.err.includes("vault") && !lr.err.includes("9921") && !read(join(l.dir, "open-brain.status")).includes("9921") && !lr.notified.some((n) => n.includes("9921")), `pg_restore's error with a quote inside a row's text: none of the text said (${lr.err.trim().slice(0, 200)})`);
}
{
  // The backups directory's label is the directory's, however it is named: a trailing slash, the same.
  const b = seeded();
  again(b, ["restore-test"]);
  const plain = read(join(b.stub, "dirtag")).trim();
  again(b, ["--backups", b.backups + "/", "restore-test"]);
  ok(plain !== "" && read(join(b.stub, "dirtag")).trim() === plain, `the backups directory named with a trailing slash: the same label (${plain} / ${read(join(b.stub, "dirtag")).trim()})`);
}
{
  // counts_order names its dump: a marker of another dump puts no counts on this one's late upload.
  const b = sandbox({ args: [] });
  again(b, ["--local-only", "run"]);
  const sf = join(b.dir, "open-brain.status");
  writeFileSync(sf, read(sf).replace(/^counts_order=.*$/m, "counts_order=audit-first:open-brain-nightly-20200101T000000Z.dump"));
  again(b, ["--if-due", "run"]);
  ok(!existsSync(metaOf(b)), "counts_order of another dump: no counts on this one's upload");
}
{
  // A failed test in a run: the backup recorded good first; tried again a day later, not at every login.
  const b = sandbox({ args: [], config: rtConfig(), state: { rtthoughts: "5999" } });
  const r = again(b, ["run"]);
  ok(r.code === 1 && status(b.dir).last_run === "ok" && (status(b.dir).restore_test ?? "").startsWith("failed: "), `a run whose test fails: exit 1, the backup recorded good (${r.code}: ${status(b.dir).last_run})`);
  const n0 = started(r).length;
  const l = again(b, ["--if-due", "run"]);
  ok(started(l).length === n0, `a failed test: not tried again at the next login (${started(l).length})`);
  const day = String(now() - 21 * 3600);
  writeFileSync(join(b.dir, "open-brain.status"), read(join(b.dir, "open-brain.status")).replace(/^restore_test_at=.*$/m, `restore_test_at=${day}`));
  rmSync(join(b.stub, "rtthoughts"));
  const d = again(b, ["--if-due", "run"]);
  ok(d.code === 0 && started(d).length === n0 + 1 && status(b.dir).restore_test === "ok", `a failed test: tried again 21 hours on, and passing (${d.code}: ${d.err.trim()})`);
}
{
  // A test passed 29 days ago is not due; one passed 31 days ago is due again; one passed 36 days ago is stale.
  const b = sandbox({ args: [], config: rtConfig() });
  again(b, ["run"]);
  const past = (days: number): void => {
    const t = String(now() - days * 86400);
    writeFileSync(join(b.dir, "open-brain.status"), read(join(b.dir, "open-brain.status")).replace(/^restore_test_at=.*$/m, `restore_test_at=${t}`).replace(/^restore_test_ok_at=.*$/m, `restore_test_ok_at=${t}`));
  };
  past(36);
  const s = again(b, ["status"]);
  ok(s.code === 1 && s.err.includes("the last restore test of open-brain to pass is 36 days old") && s.err.includes("over 35 days for the restore test"), `a test passed 36 days ago: stale, its limit named (${s.code}: ${s.err.trim()})`);
  past(29);
  const n0 = started(again(b, ["--if-due", "run"])).length;
  ok(n0 === 1, `a test passed 29 days ago: not due (${n0})`);
  past(31);
  const r = again(b, ["--if-due", "run"]);
  ok(r.code === 0 && started(r).length === 2, `a test passed 31 days ago: due, and taken (${started(r).length})`);
}
{
  // The copy tested is the newest by its name; a key of another form, or deeper under the listing's prefix, is passed
  // over.
  const b = seeded();
  const daily = join(b.stub, "store", BUCKET, "open-brain/open-brain/daily");
  const real = join(daily, `${status(b.dir).dump}.age`);
  const meta = join(b.stub, "meta", BUCKET, "open-brain/open-brain/daily");
  for (const k of ["open-brain-nightly-20200101T000000Z.dump.age", "open-brain-nightly-29991231T235959Z.dump.age", "open-brain-nightly-latest.dump.age", "open-brain-nightly-sub/open-brain-nightly-39991231T235959Z.dump.age", "open-brain-nightly-39991231T235959Z.dump.age.bak"]) {
    mkdirSync(dirname(join(daily, k)), { recursive: true });
    writeFileSync(join(daily, k), read(real));
    mkdirSync(dirname(join(meta, k)), { recursive: true });
    writeFileSync(join(meta, k), "thoughts=6000:6002,audit=24000:24003");
  }
  const r = again(b, ["restore-test"]);
  ok(r.code === 0 && status(b.dir).restore_test_copy === `s3://${BUCKET}/open-brain/open-brain/daily/open-brain-nightly-29991231T235959Z.dump.age`, `the newest copy by name is tested (${r.code}: ${status(b.dir).restore_test_copy})`);
  ok(r.calls.some((c) => c.includes("head-object") && c.includes("[Metadata.thoughts,Metadata.audit]")), "a copy of another dump than the status file's: its counts are read from its metadata");
}
{
  // A copy with no counts recorded, in the status file or on it, is refused.
  const b = seeded();
  const daily = join(b.stub, "store", BUCKET, "open-brain/open-brain/daily");
  writeFileSync(join(daily, "open-brain-nightly-29991231T235959Z.dump.age"), read(join(daily, `${status(b.dir).dump}.age`)));
  const r = again(b, ["restore-test"]);
  ok(r.code === 1 && r.err.includes("no counts are recorded for open-brain-nightly-29991231T235959Z.dump.age"), `a copy with no counts: refused (${r.code}: ${r.err.trim()})`);
  ok(!r.calls.some((c) => c.includes("get-object")) && started(r).length === 0, "a copy with no counts: nothing downloaded or started");
}
{
  // No copy at all.
  const b = seeded();
  rmSync(join(b.stub, "store", BUCKET, "open-brain/open-brain/daily"), { recursive: true });
  const r = again(b, ["restore-test"]);
  ok(r.code === 1 && r.err.includes("no off-machine copy of open-brain is under s3://ob1-backups-test/open-brain/open-brain/daily/"), `no copy: refused (${r.code}: ${r.err.trim()})`);
}
{
  // Too little room for the copy and its decrypted dump: refused before the download.
  const b = seeded({ freekb: "1000" });
  const r = again(b, ["restore-test"]);
  ok(r.code === 1 && r.err.includes("and the test needs") && !r.calls.some((c) => c.includes("get-object")), `too little room for the test: refused, nothing downloaded (${r.code}: ${r.err.trim()})`);
}
{
  // Containers a killed test left: those of its label and its exact names alone are removed.
  const b = seeded({ leftcontainers: "open-brain-restore-test-20261201T000000Z\nsomeone-elses\nopen-brain-restore-test-x\nopen-brain-restore-test-20261201T000000Z-2\n" });
  const r = again(b, ["restore-test"]);
  ok(r.code === 0 && removed(r).includes("open-brain-restore-test-20261201T000000Z"), `left by a killed test: removed (${removed(r)})`);
  ok(!removed(r).some((c) => ["someone-elses", "open-brain-restore-test-x", "open-brain-restore-test-20261201T000000Z-2"].includes(c)), `left by a killed test: nothing of another name removed (${removed(r)})`);
}
{
  // Waiting for the scratch postgres: until it takes connections over TCP; two minutes at most, by the clock.
  const b = seeded({ rtnotready: "3" });
  const r = again(b, ["restore-test"]);
  ok(r.code === 0 && read(join(b.stub, "rtreadycount")).trim() === "4", `a scratch postgres ready on the fourth ask: waited for (${r.code}, ${read(join(b.stub, "rtreadycount")).trim()})`);
  // A clock that runs on 10 s at each read: two minutes pass in about a dozen asks, on any machine.
  const s = seeded({ rtnotready: "500", clockstep: "10" });
  writeFileSync(join(s.bin, "sleep"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(s.bin, "sleep"), 0o755);
  const t = again(s, ["restore-test"]);
  // The count is the script's own: the no-op sleep makes the watchdog's ticks instant too, so on a loaded machine it
  // can stop a probe before the stub counts it.
  const asks = Number(/took no connections in two minutes \((\d+) asks/.exec(t.err)?.[1] ?? "-1");
  ok(t.code === 1 && asks >= 5 && asks <= 20, `a scratch postgres never ready: refused once two minutes have passed by the clock (${t.code}, ${asks} asks: ${t.err.trim().slice(0, 160)})`);
  ok(started(t).every((c) => removed(t).includes(c)), "a scratch postgres never ready: removed");
}
{
  // The readiness failure names the limit each ask was held to (10 s), not --step-timeout's.
  const b = seeded({ rtnotready: "500", clockstep: "10", rtslowprobe: "1" });
  writeFileSync(join(b.bin, "sleep"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(b.bin, "sleep"), 0o755);
  const r = again(b, ["restore-test"]);
  ok(r.code === 1 && r.err.includes("took no connections in two minutes") && r.err.includes("it ran past --step-timeout, 10 s, and was stopped"), `a probe stopped at its limit: the message names 10 s (${r.code}: ${r.err.trim().slice(0, 220)})`);
}
{
  // A brain with no embedded thought: counted, nothing to search; a thought with no word of five letters: no keyword.
  const b = seeded({ rtembedded: "0" });
  const r = again(b, ["restore-test"]);
  ok(r.code === 0 && !existsSync(join(b.stub, "rtnearestsql")) && (r.err + r.out).includes("no search to run"), `no embedded thought: passes, no search (${r.code})`);
  const w = seeded({ rtkeyword: "noword" });
  const q = again(w, ["restore-test"]);
  ok(q.code === 0 && (q.err + q.out).includes("holds no word of five letters"), `no word of five letters: passes, said (${q.code})`);
}
{
  // The key from a file: mode 0600 taken, the Keychain not asked; mode 0644 refused; both named, or neither, refused.
  const b = seeded();
  const kf = join(b.sb, "age-key.txt");
  writeFileSync(kf, `# created: test\n${IDENTITY}\n`, { mode: 0o600 });
  writeFileSync(b.conf, rtConfig(`AGE_IDENTITY_FILE=${kf}\n`));
  const r = again(b, ["restore-test"]);
  ok(r.code === 0 && !r.calls.some((c) => c.includes("-a age")) && read(join(b.stub, "ageidentitypath")).trim() === kf && existsSync(kf), `the key from a 0600 file: taken in place, the Keychain not asked (${r.code}: ${r.err.trim()})`);
  chmodSync(kf, 0o644);
  const o = again(b, ["restore-test"]);
  ok(o.code === 1 && o.err.includes(`${kf} can be read by others`), `the key from a 0644 file: refused (${o.code})`);
  writeFileSync(b.conf, rtConfig(`AGE_IDENTITY_KEYCHAIN=open-brain-backup-age\nAGE_IDENTITY_FILE=${kf}\n`));
  const both = again(b, ["restore-test"]);
  ok(both.code === 1 && both.err.includes("name both AGE_IDENTITY_KEYCHAIN and AGE_IDENTITY_FILE"), `both keys named: refused (${both.code})`);
  writeFileSync(b.conf, goodConfig());
  const none = again(b, ["restore-test"]);
  ok(none.code === 1 && none.err.includes("the settings name neither AGE_IDENTITY_KEYCHAIN nor AGE_IDENTITY_FILE"), `no key named, on demand: refused (${none.code})`);
}

// ── the brain's item: opened by a run that warns, asked after by the next, closed by a clean one ──────────────────
const brainConfig = (extra = "BRAIN_KEY_KEYCHAIN=open-brain-backup-brain\n"): string => goodConfig(`BRAIN_URL=http://127.0.0.1:8010/api\n${extra}`);
const curls = (r: Result): string[] => r.calls.filter((c) => c.startsWith("curl "));
const bodyOf = (r: Result, k: number): Record<string, unknown> => { try { return JSON.parse(read(join(r.stub, `curlbody.${k}`))); } catch { return {}; } };
/** The brain's key in nothing the script printed, no stub's argv, no file left; handed to curl in its config alone. */
function noBrainKey(r: Result, label: string): void {
  ok(!r.out.includes(BRAIN_KEY) && !r.err.includes(BRAIN_KEY), `${label}: the brain's key was printed`);
  ok(!r.calls.some((c) => c.includes(BRAIN_KEY)), `${label}: the brain's key was an argument`);
  const left = walk(join(r.sb, "my backups")).filter((f) => read(f).includes(BRAIN_KEY));
  ok(left.length === 0, `${label}: the brain's key is in a file left behind: ${left.join(", ")}`);
  ok(read(join(r.stub, "curlbad")) === "", `${label}: curl called in another shape: ${read(join(r.stub, "curlbad"))}`);
}
const failing = { args: ["--wait-runtime", "0", "run"], state: { dump: "fails" }, seed: seedOld };
{
  // A failing run opens one item, the warning's words in it; the key goes to curl in a 0600 config file alone.
  const r = run({ ...failing, status: oldStatus, config: brainConfig() });
  ok(r.code === 1 && r.notified.length === 1 && r.notified[0].includes("pg_dump failed"), `brain, a failing run: the warning raised as ever (${r.code}: ${r.notified.join(" | ")})`);
  ok(JSON.stringify(curls(r)) === JSON.stringify(["curl POST http://127.0.0.1:8010/api/v1/items"]), `brain, a failing run: one item opened (${curls(r).join(" | ")})`);
  const b = bodyOf(r, 1);
  // The script's quoting: plain where a path needs none, else $'…' with every byte but letters, digits and / . _ -
  // written \xHH.
  const q = (p: string): string => /^[A-Za-z0-9/._-]+$/.test(p) ? p : "$'" + [...Buffer.from(p)].map((c) => /[A-Za-z0-9/._-]/.test(String.fromCharCode(c)) ? String.fromCharCode(c) : "\\x" + c.toString(16).padStart(2, "0")).join("") + "'";
  ok(typeof b.text === "string" && b.text.startsWith("The nightly backup of open-brain needs you. `bash ") && b.text.endsWith("It warned: the backup failed: pg_dump failed (pg_dump: error: connection lost); the partial file was removed.") && b.owner === "the operator" && Object.keys(b).length === 3, `brain, a failing run: the item says what failed, last, for the operator (${JSON.stringify(b)})`);
  const cmd = /`([^`]*)`/.exec(String(b.text))?.[1] ?? "";
  ok(cmd === `bash ${q(SCRIPT)} --env-file ${q(join(r.sb, "stack.env"))} --runtime docker --backups ${q(join(r.sb, "my backups"))} --config ${q(join(r.sb, "backup.conf"))} --wait-runtime-unused status`.replace(" --wait-runtime-unused", "") && String(b.text).includes("~/Library/Logs/open-brain-backup-open-brain.log"), `brain, a failing run: the status command as this job runs it, every path absolute and quoted, and the log (${cmd})`);
  ok(typeof b.due_at === "string" && Math.abs(Date.parse(b.due_at) / 1000 - now()) < 120, `brain, a failing run: due now, so the agenda reads it overdue (${b.due_at})`);
  ok(typeof b.text === "string" && b.text.length <= 1000 && !/[\u0000-\u001f\u007f]/.test(b.text), `brain, a failing run: 1000 characters at most, no control character (${String(b.text).length})`);
  ok(Math.abs(Number(status(r.dir).backup_failed_at) - now()) < 120 && status(r.dir).backup_ok_at === undefined, `brain, a failing run: the backup's failure recorded (${status(r.dir).backup_failed_at})`);
  ok(read(join(r.stub, "curlconfig.1")) === `header = "x-brain-key: ${BRAIN_KEY}"\n`, `brain, a failing run: curl's config holds the key's header alone (${read(join(r.stub, "curlconfig.1")).length} bytes)`);
  ok(read(join(r.stub, "curlconfigmode.1")).trim().startsWith("-rw-------"), `brain, a failing run: curl's config is mode 0600 (${read(join(r.stub, "curlconfigmode.1")).trim()})`);
  ok(r.calls.includes("security find-generic-password -s open-brain-backup-brain -a brain -w"), "brain, a failing run: the key is read from the Keychain item named, account brain");
  ok(status(r.dir).item === ITEM && r.out.includes(`opened the brain's item ${ITEM}`), `brain, a failing run: the item's id kept in the status file, and said (${status(r.dir).item})`);
  ok(status(r.dir).last_run?.startsWith("failed: pg_dump failed") === true, `brain, a failing run: the failure recorded as ever (${status(r.dir).last_run})`);
  ok(leftovers(r.dir).length === 0, `brain, a failing run: files left: ${leftovers(r.dir).join(",")}`);
  noBrainKey(r, "brain, a failing run");
  noSecret(r, "brain, a failing run");
}
{
  // The next failing run asks after it (its owner, which writes nothing while it stands as opened), opens none, and
  // gives it this warning's words.
  const r = run({ ...failing, status: `${oldStatus}item=${ITEM}\n`, config: brainConfig() });
  const patch = `curl PATCH http://127.0.0.1:8010/api/v1/items/${ITEM}`;
  ok(JSON.stringify(curls(r)) === JSON.stringify([patch, patch]), `brain, failing again: the item asked after, then its words changed, none opened (${curls(r).join(" | ")})`);
  ok(JSON.stringify(bodyOf(r, 1)) === JSON.stringify({ owner: "the operator" }), `brain, failing again: the ask sends the owner alone (${read(join(r.stub, "curlbody.1"))})`);
  ok(Object.keys(bodyOf(r, 2)).join() === "text" && String(bodyOf(r, 2).text).includes("pg_dump failed"), `brain, failing again: the text alone, this warning's (${read(join(r.stub, "curlbody.2")).slice(0, 120)})`);
  ok(status(r.dir).item === ITEM && r.out.includes("still open"), `brain, failing again: the same item kept (${status(r.dir).item})`);
  noBrainKey(r, "brain, failing again");
}
for (const [reply, why] of [
  [`403\n{"code":"ITEM_NOT_YOURS","retryable":false,"item":{"kind":"item","key":"${ITEM}"},"dueRef":null}`, "closed, dropped or edited by the operator (117 answers a capture key ITEM_NOT_YOURS)"],
  [`200\n{"outcome":"unchanged","item":{"id":"${ITEM}","status":"done"}}`, "closed by the job itself, its status file not written"],
  [`404\n{"code":"ITEM_NOT_FOUND","retryable":false}`, "gone, should the brain say so"],
] as [string, string][]) {
  // An item the operator closed or changed, or one gone: theirs, and a new one, as the maintainer chose (12-31).
  const r = run({ ...failing, state: { ...failing.state, brainpatch: reply, brainpost: `200\n{"outcome":"opened","item":{"id":"${ITEM2}","status":"open"}}` }, status: `${oldStatus}item=${ITEM}\n`, config: brainConfig() });
  ok(JSON.stringify(curls(r)) === JSON.stringify([`curl PATCH http://127.0.0.1:8010/api/v1/items/${ITEM}`, "curl POST http://127.0.0.1:8010/api/v1/items"]), `brain, the item ${why}: asked after, then another opened (${curls(r).join(" | ")})`);
  ok(status(r.dir).item === ITEM2, `brain, the item ${why}: the new item's id kept (${status(r.dir).item})`);
}
for (const [state, st, why] of [
  [{ braindown: "1" }, oldStatus, "the brain down, no item yet"],
  [{ brainpost: `401\n{"code":"UNAUTHORIZED"}` }, oldStatus, "the key refused"],
  [{ brainpost: "200\n{}" }, oldStatus, "an answer naming no item"],
  [{ brainpost: `200\n{"outcome":"opened","item":{"id":"${ITEM2}","status":"open"},"pad":"${"x".repeat(1100000)}"}` }, oldStatus, "an answer over 1 MiB"],
  [{ brainpatch: "200\n<html>not the brain</html>" }, `${oldStatus}item=${ITEM}\n`, "an ask answered 200 with no item"],
  [{ brainpatch: `200\n{"outcome":"unchanged","item":{"id":"${ITEM2}","status":"done"}}` }, `${oldStatus}item=${ITEM}\n`, "an ask answered for another item"],
  [{ brainpost: `409\n{"code":"CONFLICT","item":{"id":"${ITEM2}","status":"open"}}` }, oldStatus, "an answer of another status naming an item"],
  [{ brainpatch: `503\n{"code":"STORE_UNAVAILABLE","retryable":true}` }, `${oldStatus}item=${ITEM}\n`, "the brain unable to say, an item open"],
  [{ braindown: "1" }, `${oldStatus}item=${ITEM}\n`, "the brain down, an item open"],
] as [Record<string, string>, string, string][]) {
  // Nothing changes but the log's line: the notification is the warning, and the next run tries again.
  const r = run({ ...failing, state: { ...failing.state, ...state }, status: st, config: brainConfig() });
  ok(r.code === 1 && r.notified.length === 1 && r.err.includes("backup: WARNING the backup failed: pg_dump failed"), `brain, ${why}: the warning raised as ever (${r.code}: ${r.notified.join(" | ")})`);
  ok(curls(r).length === 1, `brain, ${why}: one call, no other opened (${curls(r).join(" | ")})`);
  ok((status(r.dir).item ?? "") === (st.includes("item=") ? ITEM : ""), `brain, ${why}: the status file's item as it was (${status(r.dir).item})`);
  ok(/the brain could not be (told|asked)/.test(r.out), `brain, ${why}: said in the log (${r.out.trim().split("\n").slice(-2).join(" | ")})`);
  ok(leftovers(r.dir).length === 0, `brain, ${why}: files left: ${leftovers(r.dir).join(",")}`);
  noBrainKey(r, `brain, ${why}`);
}
{
  const r = run({ ...failing, state: { ...failing.state, braindown: "1" }, status: oldStatus, config: brainConfig() });
  ok(r.out.includes("(curl: (7) Failed to connect to 127.0.0.1 port 8010"), `brain down: curl's own words in the log (${r.out.trim().split("\n").pop()})`);
}
{
  // The work directory not removed (rm refused on it): curl's config, the key in it, is gone all the same.
  const r = run({ ...failing, state: { ...failing.state, rmfails: "1" }, status: oldStatus, config: brainConfig() });
  ok(curls(r).length === 1 && walk(r.dir).some((f) => f.includes(".work.")), `brain, the work directory left: the item opened, the directory stands (${curls(r).join(" | ")})`);
  noBrainKey(r, "brain, the work directory left");
}
{
  // A clean run closes it as done, and forgets it; a clean run with none calls nothing.
  const cb = sandbox({ args: ["run"], status: `item=${ITEM}\n`, config: brainConfig() });
  const r = again(cb, ["run"]);
  ok(r.code === 0, `brain, a clean run: exit 0 (${r.code}: ${r.err.trim()})`);
  ok(JSON.stringify(curls(r)) === JSON.stringify([`curl POST http://127.0.0.1:8010/api/v1/items/${ITEM}/status`]), `brain, a clean run: the item closed (${curls(r).join(" | ")})`);
  const b = bodyOf(r, 1);
  ok(b.status === "done" && typeof b.reason === "string" && /^a run at \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ found nothing failing or stale$/.test(b.reason), `brain, a clean run: closed as done, saying why (${JSON.stringify(b)})`);
  ok(status(r.dir).item === "" && r.out.includes(`closed the brain's item ${ITEM}`), `brain, a clean run: the item forgotten, and said (${status(r.dir).item})`);
  noBrainKey(r, "brain, a clean run");
  // --if-due: no second dump, whose name a run in the same second would find taken.
  const r2 = again(cb, ["--if-due", "run"]);
  ok(r2.code === 0 && curls(r2).length === 1, `brain, a clean run with no item: no call (${r2.code}: ${curls(r2).join(" | ")})`);
}
for (const [state, why, gone] of [
  [{ brainstatus: `404\n{"code":"ITEM_NOT_FOUND"}` }, "gone", true],
  [{ brainstatus: `403\n{"code":"ITEM_NOT_YOURS"}` }, "changed by another key", true],
  [{ brainstatus: `200\n{"outcome":"unchanged","item":{"id":"${ITEM}","status":"done"}}` }, "closed already", true],
  [{ braindown: "1" }, "the brain down", false],
  [{ brainstatus: `500\n{"code":"INTERNAL"}` }, "the brain failing", false],
] as [Record<string, string>, string, boolean][]) {
  const r = run({ args: ["run"], state, status: `item=${ITEM}\n`, config: brainConfig() });
  ok(r.code === 0 && r.notified.length === 0, `brain, closing it, ${why}: the run good as ever (${r.code}: ${r.err.trim()})`);
  ok((status(r.dir).item ?? "") === (gone ? "" : ITEM), `brain, closing it, ${why}: ${gone ? "forgotten" : "kept for the next run"} (${status(r.dir).item})`);
}
// Closed only while nothing is failing, by the status file's record, and nothing is stale (review pass 1: "nothing
// stale" closed an item at a run that retried nothing; pass 3: a record of what the item stood for drifted from what
// was failing; pass 5: by the order of the records, not the clock). A failure sets backup_failed_at or test_failed_at;
// a backup taken, or a test passed, clears it.
const fresh = (): string => `dump=${OLD}\ndump_at=${now() - 3600}\ndump_bytes=13\nupload=s3://${BUCKET}/open-brain/open-brain/daily/${OLD}.age\nupload_at=${now() - 3600}\nlast_run=ok\nlast_run_at=${now() - 3600}\nrestore_test=ok\nrestore_test_at=${now() - 86400}\nrestore_test_ok_at=${now() - 86400}\n`;
for (const [args, st, cfg, closes, why] of [
  [["--if-due", "run"], `${fresh()}item=${ITEM}\nbackup_failed_at=${now() - 1800}\n`, brainConfig(), false, "the backup failed, a run that took no dump (--if-due)"],
  [["run"], `${fresh()}item=${ITEM}\nbackup_failed_at=${now() - 1800}\n`, brainConfig(), true, "the backup failed, a backup taken"],
  [["--if-due", "run"], `${fresh().replace(/^upload=.*\n/m, "upload=s3://x/older\n")}item=${ITEM}\nbackup_failed_at=${now() - 1800}\n`, brainConfig(), true, "the backup failed, the copy owed and uploaded"],
  [["--local-only", "run"], `${fresh()}item=${ITEM}\nbackup_failed_at=${now() - 1800}\n`, brainConfig(), true, "the backup failed, a --local-only run, which counts no copy"],
  [["--if-due", "run"], `${fresh().replace(/^restore_test[^\n]*\n/gm, "")}item=${ITEM}\nrestore_test=failed: x\nrestore_test_at=${now() - 3600}\nrestore_test_ok_at=${now() - 10 * 86400}\ntest_failed_at=${now() - 3600}\n`, brainConfig("BRAIN_KEY_KEYCHAIN=open-brain-backup-brain\nAGE_IDENTITY_KEYCHAIN=open-brain-backup-age\n"), false, "the test failed, not retried yet"],
  [["run"], `${fresh().replace(/^restore_test[^\n]*\n/gm, "")}item=${ITEM}\nrestore_test=failed: x\nrestore_test_at=${now() - 3600}\nrestore_test_ok_at=${now() - 10 * 86400}\ntest_failed_at=${now() - 3600}\n`, brainConfig("BRAIN_KEY_KEYCHAIN=open-brain-backup-brain\nAGE_IDENTITY_KEYCHAIN=open-brain-backup-age\n"), false, "a backup taken, the test still failed"],
  [["run"], `${fresh().replace(/^restore_test[^\n]*\n/gm, "")}item=${ITEM}\nrestore_test=failed: x\nrestore_test_at=${now() - 3600}\nrestore_test_ok_at=${now() - 10 * 86400}\ntest_failed_at=${now() - 3600}\n`, brainConfig(), true, "the test failed, no longer set up"],
  [["--local-only", "run"], `${fresh().replace(/^restore_test[^\n]*\n/gm, "")}item=${ITEM}\nrestore_test=failed: x\nrestore_test_at=${now() - 3600}\nrestore_test_ok_at=${now() - 10 * 86400}\ntest_failed_at=${now() - 3600}\n`, brainConfig("BRAIN_KEY_KEYCHAIN=open-brain-backup-brain\nAGE_IDENTITY_KEYCHAIN=open-brain-backup-age\n"), true, "the test failed, a --local-only run, where no test runs"],
  [["run"], `${fresh().replace(/^restore_test[^\n]*\n/gm, "")}item=${ITEM}\nrestore_test=failed: stopped by a signal (exit 143)\nrestore_test_at=${now() - 3600}\nrestore_test_ok_at=${now() - 5 * 86400}\n`, brainConfig("BRAIN_KEY_KEYCHAIN=open-brain-backup-brain\nAGE_IDENTITY_KEYCHAIN=open-brain-backup-age\n"), true, "a test stopped by a signal, which is no failure"],
  [["run"], `${fresh().replace(/^restore_test[^\n]*\n/gm, "")}item=${ITEM}\nrestore_test=failed: stopped by a signal (exit 143)\nrestore_test_at=${now() - 3600}\nrestore_test_ok_at=${now() - 5 * 86400}\ntest_failed_at=${now() - 7200}\n`, brainConfig("BRAIN_KEY_KEYCHAIN=open-brain-backup-brain\nAGE_IDENTITY_KEYCHAIN=open-brain-backup-age\n"), false, "a test that failed, then one stopped by a signal: the failure stands"],
  [["run"], `${fresh()}item=${ITEM}\nbackup_failed_at=\nbackup_ok_at=${now() - 3600}\n`, brainConfig(), true, "a failure cleared by a backup taken since"],
  [["--if-due", "run"], `${fresh()}item=${ITEM}\nbackup_failed_at=${now() + 86400}\nbackup_ok_at=${now() - 3600}\n`, brainConfig(), false, "a failure recorded with the clock a day ahead: still failing, by order, not by the clock"],
  [["run"], `${fresh().replace(/^restore_test[^\n]*\n/gm, "")}item=${ITEM}\nrestore_test=failed: x\nrestore_test_at=${now() - 7200}\nrestore_test_ok_at=${now() - 3600}\ntest_failed_at=\n`, brainConfig("BRAIN_KEY_KEYCHAIN=open-brain-backup-brain\nAGE_IDENTITY_KEYCHAIN=open-brain-backup-age\n"), true, "a test failure cleared by a pass since"],
  [["--if-due", "run"], `${fresh().replace(/^restore_test[^\n]*\n/gm, "")}item=${ITEM}\nrestore_test=failed: x\nrestore_test_at=${now() - 3600}\nrestore_test_ok_at=${now() - 10 * 86400}\n`, brainConfig("BRAIN_KEY_KEYCHAIN=open-brain-backup-brain\nAGE_IDENTITY_KEYCHAIN=open-brain-backup-age\n"), false, "a test failed in a status file from before test_failed_at: still failing"],
] as [string[], string, string, boolean, string][]) {
  const r = run({ args, status: st, config: cfg, seed: seedOld });
  ok(r.code === 0, `brain close rule, ${why}: exit 0 (${r.code}: ${r.err.trim().split("\n").pop()})`);
  ok(closes ? curls(r).length === 1 && status(r.dir).item === "" : curls(r).length === 0 && status(r.dir).item === ITEM && r.out.includes(`the brain's item ${ITEM} stands: failing or stale: `), `brain close rule, ${why}: ${closes ? "closed" : "left open, nothing asked, said"} (${curls(r).join(" | ")}; item=${status(r.dir).item}; ${r.out.trim().split("\n").pop()})`);
}
{
  // A close the brain didn't take is asked again by the next run that exits 0, a login run that takes no dump included.
  const b = sandbox({ args: [], status: `${fresh()}item=${ITEM}\nbackup_failed_at=${now() - 1800}\n`, config: brainConfig(), seed: seedOld, state: { brainstatus: `200\n{"outcome":"unchanged","item":{"id":"${ITEM}","status":"open"}}` } });
  const r1 = again(b, ["run"]);
  rmSync(join(b.stub, "brainstatus"));
  const r2 = again(b, ["--if-due", "run"]);
  ok(r1.code === 0 && status(b.dir).item === "" && curls(r2).length === 2 && r2.out.includes(`closed the brain's item ${ITEM}`), `brain, a close not taken: the next run that exits 0, a login run, asks again and closes it (${curls(r2).join(" | ")})`);
}
{
  // A run stopped unforeseen (the dump's name could not be made) is recorded as the backup failing, as a failed step
  // is, and the item stays open on it: a restore test by hand then can't close it.
  const r = run({ args: ["run"], state: { stampfails: "1" }, status: `${fresh()}item=${ITEM}\n`, config: brainConfig(), seed: seedOld });
  const st = status(r.dir);
  ok(r.code !== 0 && r.notified.length === 1 && r.notified[0].includes("the backup stopped unexpectedly") && String(st.last_run).startsWith("failed: stopped unexpectedly (exit ") && Math.abs(Number(st.backup_failed_at) - now()) < 120, `a run stopped unforeseen: recorded as failed, the backup's failure with it (${r.code}: ${st.last_run}; ${st.backup_failed_at})`);
  ok(st.item === ITEM && curls(r).length === 2, `a run stopped unforeseen: the item asked after and kept (${curls(r).join(" | ")})`);
}
{
  // A restore test stopped by a signal (TERM while the Keychain is asked) records no failure's time.
  const b = seeded({ securityhangs: "1" });
  const p = Bun.spawn(argvOf(b, ["restore-test"]), { env: b.env, stdout: "pipe", stderr: "pipe" });
  const t0 = Date.now();
  while (!lines(join(b.stub, "calls")).some((c) => c.startsWith("security find-generic-password -s open-brain-backup-age -a age -w")) && Date.now() - t0 < 20000) Bun.sleepSync(50);
  p.kill("SIGTERM");
  const c = await p.exited;
  const st = status(b.dir);
  ok(c === 143 && String(st.restore_test).startsWith("failed: stopped by a signal") && st.test_failed_at === undefined, `a restore test stopped by TERM: recorded stopped, no failure's time (${c}: ${st.restore_test}; ${st.test_failed_at})`);
}
{
  // A setting holding a byte that is no UTF-8, under a UTF-8 locale: refused as no region, not a run stopped unforeseen.
  const b = sandbox({ args: [], seed: seedOld, status: oldStatus, env: { LANG: "en_US.UTF-8" } });
  const [head, tail] = goodConfig().split("REGION=us-west-004\n");
  writeFileSync(b.conf, Buffer.concat([Buffer.from(head + "REGION=us-west-004"), Buffer.from([0xa0]), Buffer.from("\n" + tail)]));
  const r = again(b, ["run"]);
  ok(r.code === 1 && r.err.includes("the settings' REGION is no region name") && !/illegal byte/i.test(r.err), `a setting with a byte that is no UTF-8, under a UTF-8 locale: refused as such (${r.err.trim().split("\n").pop()})`);
}
{
  // pg_restore's error line in the restore test, holding bytes that are no UTF-8, under a UTF-8 locale: said whole.
  const b = seeded({ rtrestore: "badbytes" });
  b.env.LANG = "en_US.UTF-8";
  const r = again(b, ["restore-test"]);
  ok(r.code === 1 && r.err.includes("ERROR:  caf") && r.err.includes(" au lait is broken") && !/illegal byte/i.test(r.err), `a restore test's pg_restore error with bytes that are no UTF-8, under a UTF-8 locale: said whole (${r.err.trim().split("\n").pop()})`);
}
{
  // A tool's error line holding bytes that are no UTF-8, under a UTF-8 locale: its reason whole, nothing refused.
  const r = run({ args: ["--wait-runtime", "0", "run"], state: { dump: "badbytes" }, seed: seedOld, status: oldStatus, env: { LANG: "en_US.UTF-8" } });
  ok(r.code === 1 && r.err.includes("pg_dump failed (pg_dump: error: caf") && r.err.includes(" au lait)") && !/illegal byte/i.test(r.err), `an error line with bytes that are no UTF-8, under a UTF-8 locale: said whole (${r.err.trim().split("\n").pop()})`);
}
{
  // A failed test recorded before test_failed_at was kept (PR 2's record) is still a failure: retried a day on.
  const r = run({ args: ["--if-due", "run"], status: `${fresh().replace(/^restore_test[^\n]*\n/gm, "")}restore_test=failed: x\nrestore_test_at=${now() - 21 * 3600}\nrestore_test_ok_at=${now() - 10 * 86400}\n`, config: rtConfig(), seed: seedOld });
  ok(r.calls.some((c) => c.includes(" run -d ")) || r.out.includes("restore test of open-brain"), `a test failed before test_failed_at was kept, its last pass 10 days old: retried a day on (${r.code})`);
}
{
  // A restore-test stopped unforeseen before it records its start (a killed run's work directory it can't remove):
  // a failure all the same, with its time.
  const b = seeded();
  mkdirSync(join(b.dir, ".open-brain.work.AbC123"));
  writeFileSync(join(b.stub, "rmfails"), "1");
  const before = status(b.dir).restore_test;
  const r = again(b, ["restore-test"]);
  rmSync(join(b.stub, "rmfails"));
  const st = status(b.dir);
  ok(r.code !== 0 && st.restore_test === before && Math.abs(Number(st.test_failed_at) - now()) < 120 && String(st.test_failed_why).startsWith("stopped unexpectedly before it began (exit "), `a restore-test stopped unforeseen before its start: a failure, with its time, the test's record left as it is (${r.code}: ${st.restore_test}; ${st.test_failed_at})`);
}
{
  // A test stopped by a signal after a pass is no failure, and no retry: the month's rule stands.
  const r = run({ args: ["--if-due", "run"], status: `${fresh().replace(/^restore_test[^\n]*\n/gm, "")}restore_test=failed: stopped by a signal (exit 143)\nrestore_test_at=${now() - 21 * 3600}\nrestore_test_ok_at=${now() - 10 * 86400}\n`, config: rtConfig(), seed: seedOld });
  ok(r.code === 0 && !r.calls.some((c) => c.includes(" run -d ")), `a test stopped by a signal after a pass 10 days old: not retried (${r.code})`);
}
{
  // A tool's error text can leave bytes that are no UTF-8 in the status file (cut at 300 bytes under launchd's C
  // locale): status and the next run read it under a UTF-8 locale all the same.
  const bad = Buffer.concat([Buffer.from(`${fresh()}last_run=failed: pg_dump: error: caf`), Buffer.from([0xc3]), Buffer.from("\n")]);
  const b = sandbox({ args: [], seed: seedOld, config: brainConfig(), env: { LANG: "en_US.UTF-8" } });
  writeFileSync(join(b.dir, "open-brain.status"), bad);
  const st = again(b, ["status"]);
  ok(st.code === 0 && st.err === "" && st.out.includes("newest good dump: "), `a status file holding bytes that are no UTF-8, read under a UTF-8 locale: status answers (${st.code}: ${st.err.trim()})`);
  const r = again(b, ["run"]);
  ok(r.code === 0 && !r.err.includes("illegal byte sequence") && dumps(b.dir).length === 2, `the same, the next run: the backup taken (${r.code}: ${r.err.trim().split("\n").pop()})`);
}
{
  // A test that failed is retried a day later, whatever the last pass's age (PR 2's header; pass 3 found it waited a month).
  const r = run({ args: ["--if-due", "run"], status: `${fresh().replace(/^restore_test[^\n]*\n/gm, "")}restore_test=failed: x\nrestore_test_at=${now() - 21 * 3600}\nrestore_test_ok_at=${now() - 10 * 86400}\ntest_failed_at=${now() - 21 * 3600}\n`, config: rtConfig(), seed: seedOld });
  ok(r.calls.some((c) => c.includes(" run -d ")) || r.out.includes("restore test of open-brain"), `a failed restore test, its last pass 10 days old: retried a day on (${r.code}: ${r.out.trim().split("\n").slice(-2).join(" | ")})`);
}
for (const [st, why] of [[`${oldStatus}item=../../v1/claims\n`, "a path"], [`${oldStatus}item=a b\n`, "a space"]] as [string, string][]) {
  // An id from the status file is held to an id's shape: a hand edit never reaches another route.
  const r = run({ ...failing, status: st, config: brainConfig() });
  ok(JSON.stringify(curls(r)) === JSON.stringify(["curl POST http://127.0.0.1:8010/api/v1/items"]) && status(r.dir).item === ITEM && r.out.includes("no item's id: opening another"), `brain, the status file's item ${why}: never sent, another opened (${curls(r).join(" | ")})`);
}
{
  const r = run({ args: ["run"], status: `item=../../v1/claims\n`, config: brainConfig() });
  ok(curls(r).length === 0 && status(r.dir).item === "" && r.out.includes("no item's id: forgotten"), `brain, a clean run, the status file's item no id: forgotten, nothing sent (${curls(r).join(" | ")})`);
}
{
  // A warning holding a control character and running long, the backups directory's own path of two-byte characters
  // (raw in the item's command, where only what the brain's cleaning changes is escaped): the words lose the control
  // character and stop at 1000 characters, never inside one.
  const b = sandbox({ args: [], config: brainConfig() });
  const long = join(b.sb, "b\u0001" + "é".repeat(70), ...Array.from({ length: 5 }, () => "é".repeat(70)));
  mkdirSync(long, { recursive: true });
  writeFileSync(join(b.stub, "freekb"), "1024");
  const r = again({ ...b, backups: long }, ["run"]);
  const t = String(bodyOf(r, 1).text ?? "");
  ok(r.code === 1 && curls(r).length === 1 && t.startsWith("The nightly backup of open-brain needs you. `bash ") && !t.includes("\u0001") && !t.includes("\ufffd") && [...t].length === 1000, `brain, a long warning with a control character and two-byte characters: taken out, cut at 1000 characters, never inside one (${[...t].length} characters)`);
}
{
  // A path holding a character the brain's text cleaning changes (a no-break space): written as an escape, so the
  // command pasted from the item runs on the same path.
  const b = sandbox({ args: [], config: brainConfig(), env: { LANG: "en_US.UTF-8", PERL_UNICODE: "SDA" } });
  const nb = join(b.sb, "my  \u00a0backups é");
  mkdirSync(nb, { recursive: true });
  writeFileSync(join(b.stub, "freekb"), "1024");
  const r = again({ ...b, backups: nb }, ["run"]);
  const cmd = /`([^`]*)`/.exec(String(bodyOf(r, 1).text ?? ""))?.[1] ?? "";
  ok(cmd.includes("--backups $'") && cmd.includes("\\x20\\x20\\xc2\\xa0backups\\x20é'") && !cmd.includes("\u00a0") && !cmd.includes("  ") && String(bodyOf(r, 1).text).includes("It warned: the backup failed"), `brain, a path with two spaces and a no-break space: escapes in the item's command, which the brain's cleaning leaves (${cmd.slice(cmd.indexOf("--backups"), cmd.indexOf("--backups") + 80)})`);
  // Pasted as the brain would hold it (runs of white space folded), it reads the same backups.
  const pasted = Bun.spawnSync(["/bin/bash", "-c", cmd.replace(/\s+/g, " ")], { env: b.env, stdout: "pipe", stderr: "pipe" });
  ok(pasted.stdout.toString().includes("last run: failed") && !pasted.stdout.toString().includes("is not there"), `brain, that command pasted: the job's own status (${pasted.stdout.toString().trim().split("\n")[0]})`);
}
{
  // The item's words as the script cleans them, its own line run on a text built for it: control characters out, and a
  // cut at 1000 characters that lands on a two-byte one keeps it whole.
  const src = readFileSync(SCRIPT, "utf8");
  const line = /^ {2}text="\$\(printf '%s' "\$text" \| bperl [^\n]*$/m.exec(src)?.[0] ?? "";
  const bperl = /^bperl\(\) \{[^\n]*$/m.exec(src)?.[0] ?? "";
  const probe = (text: string): string => Bun.spawnSync(["/bin/bash", "-c", `${bperl}\ntext="$1"\n${line}\nprintf '%s' "$text"`, "bash", text], { env: { PATH: "/usr/bin:/bin", LANG: "C" } }).stdout.toString();
  const out = probe("a\u0001b" + "x".repeat(996) + "é" + "tail");
  ok(line !== "" && bperl !== "" && out === "ab" + "x".repeat(996) + "é" + "t", `brain, the item's words: a control character out, the cut at 1000 characters keeping a two-byte one whole (${[...out].length} characters, ends ${JSON.stringify(out.slice(-3))})`);
}
{
  const r = run({ ...failing, state: { ...failing.state, brainpost: "404\n" }, status: oldStatus, config: brainConfig() });
  ok(r.out.includes("HTTP 404: is the REST core on BRAIN_URL? Its /api needs compose.api-public.yaml"), `brain, a 404 with no refusal: said as /api not routed (${r.out.trim().split("\n").pop()})`);
}
{
  // The backup's failure is recorded whatever the brain does: a failure it never heard of still holds the item open.
  const r = run({ ...failing, state: { ...failing.state, braindown: "1" }, status: `${oldStatus}item=${ITEM}\n`, config: brainConfig() });
  ok(status(r.dir).item === ITEM && Math.abs(Number(status(r.dir).backup_failed_at) - now()) < 120, `brain down, an item open: the backup's failure recorded all the same (${status(r.dir).backup_failed_at})`);
}
for (const [reply, why] of [["200\n<html>not the brain</html>", "an answer naming no item"], [`200\n{"outcome":"changed","item":{"id":"${ITEM2}","status":"done"}}`, "an answer for another item"], [`200\n{"outcome":"unchanged","item":{"id":"${ITEM}","status":"open"}}`, "an answer leaving it open"]] as [string, string][]) {
  // A close is taken only from an answer naming this item, done.
  const r = run({ args: ["run"], state: { brainstatus: reply }, status: `item=${ITEM}\n`, config: brainConfig() });
  ok(r.code === 0 && curls(r).length === 1 && status(r.dir).item === ITEM && r.out.includes("could not be closed (HTTP 200, its answer not the one asked for)"), `brain, closing it, ${why}: kept, said, the next run tries again (${r.out.trim().split("\n").pop()})`);
}
{
  // No settings file: nothing to ask, so no call, the id left for a run that has one.
  const r = run({ args: ["--local-only", "run"], config: null, status: `item=${ITEM}\n` });
  ok(r.code === 0 && curls(r).length === 0, `brain, no settings file: no call (${curls(r).join(" | ")})`);
}
for (const [cfg, words, why] of [
  [goodConfig("BRAIN_KEY_KEYCHAIN=open-brain-backup-brain\n"), "no BRAIN_URL", "a key but no URL"],
  [goodConfig("BRAIN_URL=http://127.0.0.1:8010/api\n"), "neither BRAIN_KEY_KEYCHAIN nor BRAIN_KEY_FILE", "a URL but no key"],
  [brainConfig("BRAIN_KEY_KEYCHAIN=open-brain-backup-brain\nBRAIN_KEY_FILE=/nowhere\n"), "both BRAIN_KEY_KEYCHAIN and BRAIN_KEY_FILE", "both keys"],
  [goodConfig("BRAIN_URL=http://brain.example:8010/api\nBRAIN_KEY_KEYCHAIN=open-brain-backup-brain\n"), "must be an https:// URL", "plain http off this machine"],
  [goodConfig("BRAIN_URL=https://brain.example/api?key=x\nBRAIN_KEY_KEYCHAIN=open-brain-backup-brain\n"), "must be an https:// URL", "a query in the URL"],
  [brainConfig("BRAIN_KEY_KEYCHAIN=bad service\n"), "no service name", "a service name with a space"],
] as [string, string, string][]) {
  const r = run({ ...failing, status: oldStatus, config: cfg });
  ok(r.code === 1 && r.notified.length === 1, `brain settings, ${why}: the warning raised as ever (${r.code})`);
  ok(curls(r).length === 0 && r.out.includes(`no item in the brain: `) && r.out.includes(words), `brain settings, ${why}: no call, said (${r.out.trim().split("\n").pop()})`);
}
{
  const r = run({ ...failing, state: { ...failing.state, nobrainkey: "1" }, status: oldStatus, config: brainConfig() });
  ok(curls(r).length === 0 && r.out.includes("the Keychain holds no item with service open-brain-backup-brain and account brain"), `brain, no Keychain item: no call, said (${r.out.trim().split("\n").pop()})`);
}
{
  const r = run({ ...failing, state: { ...failing.state, brainkey: "not-a-key\n" }, status: oldStatus, config: brainConfig() });
  ok(curls(r).length === 0 && r.out.includes("not one keygen makes") && !r.out.includes("not-a-key"), `brain, a key of another shape: no call, said, the value never (${r.out.trim().split("\n").pop()})`);
}
{
  // The key from a 0600 file; refused from a file others can read.
  const b = sandbox({ ...failing, status: oldStatus, config: "" });
  const kf = join(b.sb, "brain.key");
  writeFileSync(kf, BRAIN_KEY + "\n"); chmodSync(kf, 0o600);
  writeFileSync(b.conf, brainConfig(`BRAIN_KEY_FILE=${kf}\n`).replace("BRAIN_KEY_KEYCHAIN=open-brain-backup-brain\n", ""));
  const r = again(b, failing.args);
  ok(curls(r).length === 1 && read(join(r.stub, "curlconfig.1")) === `header = "x-brain-key: ${BRAIN_KEY}"\n` && !r.calls.some((c) => c.includes("-a brain")), `brain, the key from a 0600 file: read from it, no Keychain asked (${curls(r).join(" | ")})`);
  noBrainKey(r, "brain, the key from a file");
  chmodSync(kf, 0o644);
  writeFileSync(join(b.dir, "open-brain.status"), oldStatus);
  rmSync(join(b.stub, "calls"), { force: true });
  const r2 = again(b, failing.args);
  ok(curls(r2).length === 0 && r2.out.includes("can be read by others"), `brain, the key in a file others can read: refused (${r2.out.trim().split("\n").pop()})`);
}
{
  // Not set up: no call, no word of it.
  const r = run({ ...failing, status: oldStatus });
  ok(curls(r).length === 0 && !/the brain|item/.test(r.out), `brain not set up: no call, nothing said (${curls(r).join(" | ")})`);
}
{
  // The restore test: a failure opens one; a pass with nothing stale closes it.
  const f = seeded({ noagekey: "1" }, rtConfig("AGE_IDENTITY_KEYCHAIN=open-brain-backup-age\nBRAIN_URL=http://127.0.0.1:8010/api\nBRAIN_KEY_KEYCHAIN=open-brain-backup-brain\n"));
  const rf = again(f, ["restore-test"]);
  ok(rf.code === 1 && JSON.stringify(curls(rf)) === JSON.stringify(["curl POST http://127.0.0.1:8010/api/v1/items"]) && String(bodyOf(rf, 1).text).includes("the restore test failed"), `brain, a restore test that fails: an item opened (${curls(rf).join(" | ")}: ${String(bodyOf(rf, 1).text).slice(0, 120)})`);
  const g = seeded({}, rtConfig("AGE_IDENTITY_KEYCHAIN=open-brain-backup-age\nBRAIN_URL=http://127.0.0.1:8010/api\nBRAIN_KEY_KEYCHAIN=open-brain-backup-brain\n"));
  writeFileSync(join(g.dir, "open-brain.status"), read(join(g.dir, "open-brain.status")) + `item=${ITEM}\ntest_failed_at=${now() - 60}\ntest_failed_why=x\n`);
  const rg = again(g, ["restore-test"]);
  ok(rg.code === 0 && JSON.stringify(curls(rg)) === JSON.stringify([`curl POST http://127.0.0.1:8010/api/v1/items/${ITEM}/status`]) && status(rg.dir).item === "" && status(rg.dir).test_failed_at === "" && status(rg.dir).test_failed_why === "", `brain, a restore test that passes after a failure, nothing stale: the failure cleared, the item closed (${rg.code}: ${curls(rg).join(" | ")})`);
  noBrainKey(rg, "brain, a restore test");
  ok(String(status(rf.dir).restore_test).startsWith("failed: ") && Math.abs(Number(status(rf.dir).test_failed_at) - now()) < 120 && String(status(rf.dir).test_failed_why).startsWith("the Keychain holds no item"), `brain, a restore test that fails: recorded failed, with its time (${status(rf.dir).restore_test}; ${status(rf.dir).test_failed_at})`);
  // A pass mends no backup's failure: while the backup's last failure stands, the item stands.
  const k = seeded({}, rtConfig("AGE_IDENTITY_KEYCHAIN=open-brain-backup-age\nBRAIN_URL=http://127.0.0.1:8010/api\nBRAIN_KEY_KEYCHAIN=open-brain-backup-brain\n"));
  writeFileSync(join(k.dir, "open-brain.status"), read(join(k.dir, "open-brain.status")) + `item=${ITEM}\nbackup_failed_at=${now()}\n`);
  const rk = again(k, ["restore-test"]);
  ok(rk.code === 0 && curls(rk).length === 0 && status(rk.dir).item === ITEM, `brain, a restore test that passes, a backup's item: it stands (${rk.code}: ${curls(rk).join(" | ")})`);
  // The backup's failure newer than its last backup taken: a pass closes nothing.
  const m = seeded({}, rtConfig("AGE_IDENTITY_KEYCHAIN=open-brain-backup-age\nBRAIN_URL=http://127.0.0.1:8010/api\nBRAIN_KEY_KEYCHAIN=open-brain-backup-brain\n"));
  writeFileSync(join(m.dir, "open-brain.status"), read(join(m.dir, "open-brain.status")).replace(/^backup_ok_at=\d+$/m, `backup_ok_at=${now() - 7200}`) + `item=${ITEM}\nbackup_failed_at=${now() - 3600}\n`);
  const rm = again(m, ["restore-test"]);
  ok(rm.code === 0 && curls(rm).length === 0 && status(rm.dir).item === ITEM, `brain, a restore test that passes after a failed backup: it stands (${rm.code}: ${curls(rm).join(" | ")})`);
  // A pass that leaves something stale (the dump 3 days old) is no clean end: the item stands, and nothing is asked.
  const h = seeded({}, rtConfig("AGE_IDENTITY_KEYCHAIN=open-brain-backup-age\nBRAIN_URL=http://127.0.0.1:8010/api\nBRAIN_KEY_KEYCHAIN=open-brain-backup-brain\n"));
  writeFileSync(join(h.dir, "open-brain.status"), read(join(h.dir, "open-brain.status")).replace(/^dump_at=\d+$/m, `dump_at=${now() - 72 * 3600}`) + `item=${ITEM}\n`);
  const rh = again(h, ["restore-test"]);
  ok(rh.code === 0 && curls(rh).length === 0 && status(rh.dir).item === ITEM && rh.out.includes("stands: failing or stale: the newest good dump"), `brain, a restore test that passes with the dump stale: the item stands, said (${rh.code}: ${curls(rh).join(" | ")})`);
  // A test that fails while the dump is stale: an item opened.
  const sf = seeded({ noagekey: "1" }, rtConfig("AGE_IDENTITY_KEYCHAIN=open-brain-backup-age\nBRAIN_URL=http://127.0.0.1:8010/api\nBRAIN_KEY_KEYCHAIN=open-brain-backup-brain\n"));
  writeFileSync(join(sf.dir, "open-brain.status"), read(join(sf.dir, "open-brain.status")).replace(/^dump_at=\d+$/m, `dump_at=${now() - 72 * 3600}`));
  const rsf = again(sf, ["restore-test"]);
  ok(rsf.code === 1 && status(rsf.dir).item === ITEM, `brain, a restore test that fails with the dump stale: an item opened (${rsf.code})`);
}
{
  // status names the item; a run that can't take the lock touches none, even warning of a stale backup.
  const r = run({ args: ["status"], status: `${freshStatus()}item=${ITEM}\n`, config: brainConfig() });
  ok(r.out.includes(`the brain's item: ${ITEM}, opened by a run that warned; failing now: nothing. A run that exits 0 with nothing failing or stale closes it`) && !r.err.includes("command not found") && curls(r).length === 0, `brain, status: the item named with what closes it, no call (${r.out.trim()} | ${r.err.trim()})`);
  const sb = run({ args: ["status"], status: `${freshStatus()}item=${ITEM}\nbackup_failed_at=${now() - 60}\n`, config: brainConfig() });
  ok(sb.out.includes("failing now: the backup. A run that exits 0"), `brain, status: what is failing, said (${sb.out.trim().split("\n").pop()})`);
  const part = run({ args: ["status"], status: `${freshStatus()}item=${ITEM}\n`, config: goodConfig("BRAIN_KEY_KEYCHAIN=open-brain-backup-brain\n") });
  ok(part.out.includes("no run can close it until this is put right: the settings name a brain's key but no BRAIN_URL"), `brain, status: settings in part, said (${part.out.trim().split("\n").pop()})`);
  const both = run({ args: ["status"], status: `${freshStatus()}item=${ITEM}\n`, config: brainConfig("BRAIN_KEY_KEYCHAIN=open-brain-backup-brain\nBRAIN_KEY_FILE=/x\n") });
  ok(both.out.includes("no run can close it until this is put right: the settings name both BRAIN_KEY_KEYCHAIN and BRAIN_KEY_FILE: keep one"), `brain, status: settings a run would refuse, said (${both.out.trim().split("\n").pop()})`);
  const nk = run({ args: ["status"], state: { nobrainkey: "1" }, status: `${freshStatus()}item=${ITEM}\n`, config: brainConfig() });
  ok(nk.out.includes("no run can close it until this is put right: the Keychain holds no item with service open-brain-backup-brain and account brain") && !nk.calls.some((c) => c.endsWith(" -w")), `brain, status: no Keychain item, said, the secret never asked (${nk.out.trim().split("\n").pop()})`);
  const kb = sandbox({ args: ["status"], status: `${freshStatus()}item=${ITEM}\n`, config: "" });
  const kf = join(kb.sb, "brain.key"); writeFileSync(kf, BRAIN_KEY + "\n"); chmodSync(kf, 0o644);
  writeFileSync(kb.conf, goodConfig(`BRAIN_URL=http://127.0.0.1:8010/api\nBRAIN_KEY_FILE=${kf}\n`));
  const kr = again(kb, ["status"]);
  ok(kr.out.includes("no run can close it until this is put right: ") && kr.out.includes("can be read by others"), `brain, status: a key file others can read, said (${kr.out.trim().split("\n").pop()})`);
  const lf = run({ args: ["status"], status: `${freshStatus()}restore_test=failed: stopped by a signal (exit 143)\nrestore_test_at=${now() - 3600}\nrestore_test_ok_at=${now() - 5 * 86400}\ntest_failed_at=${now() - 7200}\ntest_failed_why=the copy could not be decrypted\n`, config: rtConfig() });
  ok(lf.out.includes("  its last failure: the copy could not be decrypted"), `status, a failed test then one stopped by a signal: its last failure's reason, said (${lf.out.trim()})`);
  const gone = run({ args: ["status"], status: `${freshStatus()}item=${ITEM}\n` });
  ok(gone.out.includes("the settings no longer name the brain, so no run closes it: close it there by hand"), `brain, status: the settings gone, the item left to the operator, said (${gone.out.trim()})`);
  const b = sandbox({ args: [], status: oldStatus.replace(/_at=\d+/g, `_at=${now() - 3600 * 100}`), seed: seedOld, config: brainConfig() });
  const holder = await holdLock(join(b.dir, ".open-brain.lock"), join(b.stub, "held"));
  const h = again(b, ["run"]);
  holder.kill(); await holder.exited;
  ok(h.code === 1 && h.notified.length === 1 && curls(h).length === 0, `brain, a held lock over a stale backup: warned, no item (${h.code}: ${curls(h).join(" | ")})`);
}
{
  // A run stopped by a signal opens none: the operator's or the scheduler's stop is no failure.
  const b = sandbox({ args: ["run"], state: { dump: "hangs" }, seed: seedOld, status: oldStatus, config: brainConfig() });
  const p = Bun.spawn(b.argv, { env: b.env, stdout: "pipe", stderr: "pipe" });
  const t0 = Date.now();
  while (!existsSync(join(b.stub, "hanging")) && Date.now() - t0 < 10000) Bun.sleepSync(50);
  p.kill("SIGTERM");
  const c = await p.exited;
  ok(c === 143 && lines(join(b.stub, "calls")).every((l) => !l.startsWith("curl ")) && (status(b.dir).item ?? "") === "", `brain, a run stopped by TERM: no item (${c})`);
}

// ── plist ────────────────────────────────────────────────────────────────────────────────────────────────────────
const plutil = Bun.spawnSync(["/bin/sh", "-c", "command -v plutil"]).stdout.toString().trim();
const lint = (text: string): boolean => {
  if (!plutil) return true;
  const f = join(root, `lint-${++n}.plist`);
  writeFileSync(f, text);
  return Bun.spawnSync([plutil, "-lint", f]).exitCode === 0;
};
{
  const r = run({ args: ["--at", "04:05", "plist"] });
  ok(r.code === 0, `plist: exit 0, got ${r.code}: ${r.err}`);
  ok(r.out.includes("<key>Label</key><string>org.openbrain.backup.open-brain</string>"), "plist: its label names the project");
  ok(r.out.includes("<key>Hour</key><integer>4</integer><key>Minute</key><integer>5</integer>"), "plist: the hour and minute");
  ok(r.out.includes("<string>--if-due</string>\n    <string>run</string>\n  </array>"), "plist: runs `--if-due run`");
  ok(r.out.includes("<key>RunAtLoad</key><true/>"), "plist: runs at load");
  ok(r.out.includes(`<string>${SCRIPT}</string>`), "plist: the script's absolute path");
  ok(r.out.includes(`/my backups</string>`), "plist: the backups directory");
  ok(r.calls.every((c) => c.startsWith("docker compose") || c.startsWith("docker ps ")), "plist: asks the runtime for the postgres alone");
  ok(lint(r.out), "plist: plutil reads it");
}
{
  // Relative paths made absolute: launchd starts the job in /.
  const b = sandbox({ args: [] });
  const p = Bun.spawnSync(["/bin/bash", SCRIPT, "--env-file", "stack.env", "--runtime", "docker", "--backups", "rel backups", "--config", "backup.conf", "plist"], { env: b.env, cwd: b.sb, stdout: "pipe", stderr: "pipe" });
  const out = p.stdout.toString();
  const at = realpathSync(b.sb); // the shell's own working directory, links resolved (/var is /private/var on macOS)
  ok(p.exitCode === 0 && out.includes(`<string>${at}/stack.env</string>`) && out.includes(`<string>${at}/rel backups</string>`) && out.includes(`<string>${at}/backup.conf</string>`), `plist: relative paths made absolute (${p.exitCode}: ${p.stderr.toString().trim()})`);
}
{
  // A backups path holding XML's own characters: escaped.
  const b = sandbox({ args: [] });
  const p = Bun.spawnSync(["/bin/bash", SCRIPT, "--env-file", b.envFile, "--runtime", "docker", "--backups", join(b.sb, "a&b<c>"), "--config", b.conf, "plist"], { env: b.env, stdout: "pipe", stderr: "pipe" });
  const out = p.stdout.toString();
  ok(p.exitCode === 0 && out.includes("a&amp;b&lt;c&gt;</string>") && !out.includes("a&b<c>"), "plist: & < > escaped");
  ok(lint(out), "plist with & < >: plutil reads it");
}
{
  const r = run({ args: ["--stale-hours", "9", "--reserve-mb", "10", "--step-timeout", "5", "--wait-runtime", "7", "--local-only", "plist"] });
  const want = ["--stale-hours", "9", "--reserve-mb", "10", "--step-timeout", "5", "--wait-runtime", "7", "--local-only"];
  ok(r.code === 0 && want.every((w) => r.out.includes(`<string>${w}</string>`)), `plist: every option not at its default is carried (${r.code})`);
}
{
  const r = run({ args: ["plist"], state: { pgs: "none" } });
  ok(r.code === 2 && r.err.includes("finds no running postgres") && r.out === "", `plist with no postgres found: refused, nothing printed (${r.code}: ${r.err.trim()})`);
}

// ── the watchdog stopped as soon as a quick command ends (SMD-5748) ─────────────────────────────────────────────
// run_bg's own text, under a trap that removes WORK as the script's does, 600 quick commands four at a time: a watchdog
// told to end before it had put the traps aside ran them, and WORK went from under the run (bash 5.2: 56 of
// these 600; bash 3.2 was not seen to). A chance row: green is not proof, and with TERM back it fails on CI's bash.
{
  const text = /^run_bg\(\) \{\n[\s\S]*?^\}\n/m.exec(readFileSync(SCRIPT, "utf8"))?.[0] ?? "";
  const loop = `set -uo pipefail\nSTEP_TIMEOUT=30; TIMED=0; CHILD=""; WATCH=""; gone=0\nWORK="$(mktemp -d "$1/w.XXXXXX")"\ntrap 'rm -rf "$WORK"' EXIT; trap 'exit 143' TERM\n${text}`
    + `for ((i = 0; i < 150; i++)); do run_bg true > "$WORK/q" || true; [ -d "$WORK" ] || { gone=$((gone + 1)); mkdir -p "$WORK"; }; done\necho "$gone"\n`;
  const four = await Promise.all([1, 2, 3, 4].map(async () => { const p = Bun.spawn(["bash", "-c", loop, "bash", root], { stdout: "pipe", stderr: "pipe" }); return (await Promise.all([p.stdout, p.stderr].map((o) => new Response(o).text()))).join("").trim(); }));
  ok(text !== "" && four.join() === "0,0,0,0", `a watchdog stopped at once never runs the script's own traps: WORK stands after each of 600 quick commands (gone: ${four.join(", ")})`);
}

console.log(`test-backup-sh: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
