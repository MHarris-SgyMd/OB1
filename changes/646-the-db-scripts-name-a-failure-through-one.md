# 646. The db scripts name a failure through one `errorReason` — backup's line carries the client's `ERR_` code, as lint-sweep's and the backfill's do (SMD-4749)

**What changed.**

- **`errorReason(e)`** is new in `db/connect.ts`. It names an error the way the scripts' failure lines do: the SQLSTATE a PostgresError carries (its `errno`, five capitals or digits), else a Node or Bun `ERR_` code of capitals, digits and underscores, then the message's first line. Anything thrown that is not an Error is read through `String()`. `connect.ts`'s header, and `db/README.md`'s paragraph on it, now name this job beside the module's others.
- **The three private `reasonOf` copies are gone:**
  - backfill-metadata's and lint-sweep's were the same code, which `errorReason` keeps, now taking digits in a code;
  - backup's had lost the `ERR_` branch.

  Their 12 call sites (1 in backfill-metadata, 7 in lint-sweep, 4 in backup) now call `errorReason`.
- **`test-connect.ts`** gains seven rows:
  - a server error named by its SQLSTATE over the client's code, first line only;
  - a client error named by its `ERR_` code: a PostgresError with a code and no `errno`, the shape in which Bun's client throws its own failures;
  - a client code with a digit, Bun's `ERR_POSTGRES_AUTHENTICATION_FAILED_PBKDF2`;
  - a real rename that fails, as backup's can: ENOENT, no prefix;
  - a thrown string, `null`, `undefined` and a number;
  - an `errno` that is not a string of five capitals or digits: four or six, lower case, an underscore, a number, an array of one;
  - a code that is not a string of `ERR_` and capitals, digits and underscores alone: `EEXIST`, a bare or lower-case `ERR_`, text before or after it, a dot, a dash, an array of one.

**Why.** Three scripts formatted a failure with private copies of one function, and one had drifted. The same failure read differently in backup's log and in lint-sweep's.

**What a user sees.** Backup's failure lines change for an error with an `ERR_` code and no SQLSTATE, such as a connection refused, or closed while backup waits on its lock (both measured). Run against a closed port, backup now says "backup FAILED — ERR_POSTGRES_CONNECTION_REFUSED Failed to connect. …", where main says "backup FAILED — Failed to connect. …". `recipes/brain-backup/README.md` quoted the old line for a run without the compose file that publishes Postgres's port, and now quotes the new one. All three scripts' lines also now name a client code with a digit in it, which every copy dropped. Bun has two, `ERR_POSTGRES_AUTHENTICATION_FAILED_PBKDF2` and `ERR_POSTGRES_SASL_SIGNATURE_INVALID_BASE64`, both from its SCRAM authentication, though a scratch SCRAM server could make neither fire. A server's error (a SQLSTATE) and a file error (ENOENT, EEXIST) read as before.

**Named `errorReason`, not `reasonOf`.** The ticket's Work exports `reasonOf`, and its Verify greps for one `function reasonOf` in `db/`. But `server-portable/priority-scale.ts` already exports a `reasonOf` with another meaning, a priority statement's reason (`reasonOf("linear", "High")`), and `db/ingest-records.ts` and `db/sync-linear.ts` import it. Two exports of one name and two meanings are what SMD-4748 removed from the benches. So the Verify is held as: no `function reasonOf` in `db/`, and one `function errorReason`.

**Held.**

- **The ticket's Verify:**
  - test-live's sections [50] (backup) and [51] (backfill), in the `sweep` shard, and [26] (lint-sweep), in the `sleep` shard, pass unedited: no row asserts a failure line that an `ERR_` code now prefixes, and lint-sweep's row already expected `ERR_POSTGRES_CONNECTION_REFUSED`. Against a throwaway Postgres the sweep shard passed 151 of 151 and the sleep shard 204 of 204, both before review pass 2's change for digits and after it.
  - `test-connect.ts` holds the new rows: a PostgresError with an `errno`, one with an `ERR_` code and no `errno`, a thrown string, and the edges above. It passes 1,043 rows.
  - `grep -c 'function reasonOf' db/*.ts` totals 0, and `function errorReason` is in `db/connect.ts` alone.
- **Differential:** `errorReason` against main's copies over 200,000 random error-shaped inputs: PostgresErrors, Errors and plain objects with every mix of `errno`, `code` and message. 15,538 differ from backfill's and lint-sweep's copy, each an `ERR_` code with a digit and no SQLSTATE. 46,955 differ from backup's, each an `ERR_` code with no SQLSTATE.
- **Mutants:** all 20 listed here are killed by test-connect:
  - the `ERR_` branch dropped (backup's old copy); the client's code before the SQLSTATE; the whole message, not its first line;
  - the `errno` test: any string, lower case, an underscore, four characters, six or more, unanchored, or of any type;
  - the code test: any code, a bare `ERR_`, lower case, a dot or a dash, no digits (every copy's rule), unanchored at its start or its end, or of any type;
  - a thrown string read as `undefined`; the code joined with a colon.

  Others survive, none for a message these scripts meet: `?? e` as `|| e`, which differs only for a message that is empty, 0, `false` or `NaN` (an empty message is an edge under Not taken); and a first line trimmed, or split at a carriage return, as no row's message has spaces around it or a CRLF.
- **Typecheck and scanners:** `bunx tsc --noEmit` in `db/`; `test-cli.ts` and `test-connect.ts`, which scan the `db/` scripts.

**Review passes.**

| Pass | Finding | Caught | Fix commit |
|---|---|---|---|
| 1 | Six mutants of the `errno` and code tests survived: no row had a six-character `errno`, a number or an array for either, or text around an `ERR_` code | mutant | `efc6e6dc1` |
| 2 | The code test took no digit, like every copy's, so Bun's `ERR_POSTGRES_AUTHENTICATION_FAILED_PBKDF2` went unnamed; digits are taken | run-it | `efc6e6dc1` |
| 3 | A dot or a dash in a code, and an underscore in an `errno`, survived: no row had one | mutant | `efc6e6dc1` |

**Not taken.**

- **The four claim passes' "heartbeat … not ended on the refusal" line** (`consolidate.ts`, `extract-entities.ts`, `reembed.ts`, `retag.ts`) is left as it is. The ticket allows SMD-4727's shared run preamble to carry it, and those files are in SMD-4446's open pull requests.
- **The other inline first-line sites,** about 36, stay, as the ticket says: many sit where tests assert exact text.
- **`server-portable/spans.ts`** keeps its broader code rule on purpose: it fills a span's code field, which takes any code of capitals, digits and underscores, a network error's too.
- **A TLS certificate failure is named by its message alone.** Under `sslmode=verify-full`, Bun throws a plain Error whose code, such as `DEPTH_ZERO_SELF_SIGNED_CERT`, has no `ERR_` prefix. Every copy did the same, and the message, "self signed certificate", reads on its own.
- **Three edges all three copies shared stay as they were.** An Error with no code and an empty message is named by nothing, so backup's line would read "backup FAILED — . …". A thrown object with no prototype and no message makes `String()` throw inside the failure's own handler. A plain object with a code and no message reads as `[object Object]`: `{ code: "ERR_X" }` gives "ERR_X [object Object]". None is thrown by Bun's client or the file calls these scripts make.
