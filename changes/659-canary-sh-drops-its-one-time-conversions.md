# 659. canary.sh drops its one-time conversions of canaries from before the coordinator and the data network — each has already run on every canary there is (SMD-4724)

**What changed.** `deploy/canary.sh` goes from 1,639 lines to 1,554. Six steps are deleted, each there only for a canary or stable of a shape from before the coordinator, the data network or SMD-2874, and each no longer needed by any canary there is:

- **`up`, the retired `server` container** (SMD-2287 PR 6b): no longer looked for, stopped and removed. `down`'s `--remove-orphans` still takes it.
- **`up`, the containers the coordinator replaced** (`sleep`, `board-sync`, `extract`, `consolidate`; SMD-3476): no longer stopped and removed, and their passes are no longer copied into the env file's `OB1_PASSES`. `OB1_PASSES` is now read once, from the file, as it already was on every run with no such container.
- **`db_network_of`** finds `<project>_data` alone. Its `_default` fallback is gone, so a run that refreshes (`up --refresh`, or a first `up` with no canary database) now refuses a stable whose Postgres is not on `<stable>_data`, and says so.
- **`published_id`** reads the forwarder alone, not a proxy (from before SMD-2583) or a server (from before SMD-1846) that published the port itself.
- **`down`, the canary's `_default` network** from before SMD-2583: no longer removed. One left behind is an outward network of the project, so podman's forwarding check probes it at every `up`: remove it by hand (Upgrading, above). `down --remove-orphans` stays, for any service `compose.yaml` no longer names.
- **`down`'s own message for a connector at `/canary/mcp` on stable's origin** (from before SMD-2874) is gone; such a connector is still left alone. Any connector on stable's port at `127.0.0.1` or `localhost`, whatever its path, is now named as stable's and left alone. `down` no longer tells the user to pass a `--port` for it, since no `--port` makes stable's port the canary's, nor how to remove it, since `--name` can name stable's own connector.

The header, the comments and `deploy/README.md` lose or correct their lines on these. In `brain-checks.yml`'s canary job, the empty `open-brain-canary_default` network, the stand-in `server`, `sleep` and `board-sync` containers, and the rows that checked their removal and the `OB1_PASSES` carry-over are gone. The canary's env file is given `OB1_PASSES=sleep,board-sync` by hand where the carry-over used to write it, so the rows after it, which hold the coordinator's passes, run as before.

**Why.** Backward compatibility is owed only to the dogfood stable and canary (SMD-4724). Each block had already run where it was needed, but every `canary.sh` change still had to reason about it, and CI still set up an old-shape canary to keep it working. `canary.sh` is maintainer tooling, outside the version contract (MAINTAINING.md, "Versioning"), so the removal is a `minor`, with its **Upgrading:** line.

**Held.**

- **The maintainer's word,** asked for by the ticket and given on 2026-12-08: no canary or stable older than the coordinator and the data network move exists on any machine.
- **This Mac, read before the change:** neither project has a `server`, `sleep`, `board-sync`, `extract` or `consolidate` container; each Postgres is on its `_data` network; only the forwarder publishes a port (stable 8010, canary 8011); the canary has no `_default` network.
- **Kept, as the ticket says:**
  - the password and plugin-role sync, which also re-derives the plugin roles' passwords. CI's first `up` still finds a canary Postgres made on stable's password;
  - `.env.canary.local`;
  - the stable-port protections.
- **Checks:**
  - `bun scripts/check-consistency.ts` passes;
  - actionlint 1.7.7, with shellcheck 0.10.0 over the run bodies, passes on `brain-checks.yml`;
  - `shellcheck -x deploy/canary.sh` gives only the info-level SC2015 that main's copy gives;
  - `deploy/test-canary-upgrade.ts` passes 1,374 rows.
- **The ticket's grep:** `grep -n '_default\|before SMD-2583\|retired in SMD-3476' deploy/canary.sh` finds two comments, both on the password sync that stays.

**Review passes.**

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | With its `/canary/mcp` wording gone, `down` told a connector on stable's port to pass the `--port` the canary was stood up with, which can never make stable's port the canary's | walkthrough | `down` names any connector on stable's port as stable's (`b4b675c43`) |
| 1 | CI's `/canary/mcp` teardown case grepped the same words as the case before it, so it held nothing of its own | cold-read | it greps its own message, the URL shown (`b4b675c43`) |
| 2 | The Upgrading line said an older stable is converted by an older `canary.sh`, which never converted stable, and that `down --volumes` then `up` stands a canary up, which a stable still on `_default` refuses | walkthrough | the line says what converts each, and names the leftover network (`b4b675c43`) |
| 2 | `down` called a connector on another host's port 8010 stable's, and told one named with `--name open-brain` (stable's own) how to remove it | run-it | loopback hosts alone; no removal command (`b4b675c43`) |
| 2 | CI's stable `/mcp` teardown case grepped words both arms print, so main's narrower condition passed it | walkthrough | it greps the stable arm's whole message (`b4b675c43`) |

**Not taken.**

- **The other conversions from before SMD-2874 and SMD-2873,** which the ticket does not list, stay:
  - an env file holding stable's tier, port or keys;
  - a file with no `COMPOSE_PROJECT_NAME`;
  - `up`'s hints for a connector at `/canary/mcp` on stable's origin.
- **Stable's own `open-brain_default` network** on this Mac is left alone. `canary.sh` never removed stable's.
- **`deploy/tier.sh`'s `--network` help** still names a stack from before SMD-2583. It is a general option of another script.
