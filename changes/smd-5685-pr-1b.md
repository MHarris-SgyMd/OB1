---
type: fixed
bump: patch
tickets: [SMD-5685]
migrations: []
---

## Changelog

`deploy/backup.sh` reads its counts and the database's size again (SMD-5685). Each `psql` query had been prefixed with `SET lock_timeout = '60s';`, and psql 15 and later prints every statement's result, so the answer read was the line `SET`: a first run stopped with "neither the last dump's size nor the database's could be read". The lock limit now goes in `PGOPTIONS`.

## Record

`deploy/backup.sh`'s psql answers are numbers again: the lock limit moves to `PGOPTIONS` — PR 1b of SMD-5685 (SMD-5685)

PR 1 (OB1 PR 1246) merged with a review pass 3 change that was never run against a real Postgres. To bound a count's lock wait, `qval` sent `psql -tAc "SET lock_timeout = '60s'; SELECT …"`. psql 15 and later shows the result of each statement in a multi-statement `-c`, so it printed `SET` and then the number, and `qval` read the first line. Every count read as unread. A first run, which has no earlier dump size to fall back on, stopped at the room check. The maintainer's first run on stable, on 2026-12-29, stopped there. It took no dump, and nothing on stable changed.

**What changed.**
- **`deploy/backup.sh`:** `qval` runs `psql` with `-e "PGOPTIONS=-c lock_timeout=60s"` on the runtime's `exec`, and the bare query. A minute is still the longest a count waits for a lock.
- **`deploy/test-backup-sh.ts`:** the runtime stub's `psql` now requires that `PGOPTIONS`, and refuses any query that holds a `;`, as a real psql 15 or later would answer it line by line. Against PR 1's script the suite fails 105 rows, the first quoting the multi-statement call; against this one it passes all 611 on macOS.

**Checked against real servers** (2026-12-29):
- PostgreSQL 16 (pgvector 0.8.6): the old form printed `SET` then the size; `PGOPTIONS` gave `lock_timeout` as `1min` and the size alone.
- **A run from end to end:**
  - a scratch PostgreSQL 16 carrying compose's labels;
  - the scratch S3 gateway, the real `aws` CLI (2.44.9) and the real `age` (1.4.0) with a throwaway post-quantum key;
  - counts read (50,000 thoughts, 80,000 audit events), the dump checked, encrypted and uploaded, and the month's first copy made;
  - the off-machine copy downloaded, decrypted with the private key, read to its end, and restored into a fresh database with the same counts.

**Lesson, for the record:** a review pass that changes how the script calls a real tool needs that tool run again. The pass 3 change went through the suite's stub alone.

**Review passes.** None beyond the checks above: a one-line fix to a merged PR, proven against the real tool and with the suite made to catch it.
