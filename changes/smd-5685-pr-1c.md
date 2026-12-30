---
type: added
bump: patch
tickets: [SMD-5685]
migrations: []
---

## Changelog

`deploy/backup.sh install` installs the nightly backup as a macOS LaunchAgent in one command, and `uninstall` removes it (SMD-5685). `install` writes the agent to a file of its own, checks it, unloads any agent installed before, puts the new one in place, loads it, and says how its run at load exited; run again, it replaces the agent the same way, and a refusal leaves the agent installed before as it was. `uninstall` unloads the agent and deletes its file, leaving the backups and settings.

## Record

The nightly backup installed and removed by `backup.sh` itself — PR 1c of SMD-5685 (SMD-5685)

PR 1's README installed the LaunchAgent with a block of shell to paste: `plist` to a new file, `mv`, `launchctl bootstrap`. The maintainer found that it was no repeatable install. A second paste fails on an agent already loaded unless `bootout` comes first by hand, and nothing checks the agent loaded or ran. Asked on 2026-12-29, the maintainer chose two commands in the script.

**What changed.**
- **`deploy/backup.sh install`** (macOS):
  - It writes `plist`'s agent to a `mktemp` file in `~/Library/LaunchAgents`, mode 0644, and lints it with `plutil` where it is there.
  - It notes on stderr when the script sits in a linked git worktree, as the agent would stop with it.
  - It then unloads any agent of the label loaded before (`bootout`), waiting up to ten seconds for launchd to let it go. It renames the new file into place and loads it (`bootstrap gui/<uid>`).
  - It reads `launchctl print` for up to 30 s for the run at load's exit:
    - 0 is said;
    - any other code exits 1 with the log's last lines;
    - a run still going (a dump due) is said as such.
  - A refusal from `plist`, a file that won't lint, or one that can't be made leaves the agent installed before in place and loaded.
  - A link or a directory at the agent's path is refused, to remove by hand.
- **`uninstall`** unloads the agent (the same wait) and deletes its file. It says when nothing was installed, and leaves the backups, the status file and the settings.
- Both refuse, exit 2, where `launchctl` is not on PATH, naming cron for other systems.
- **`plist`** prints the same agent, through one `emit_plist` the three share.
- **`deploy/test-backup-sh.ts`:** 632 assertions on macOS.
  - **The stub:** a `launchctl` stub keeps one label loaded or not, and its run at load's exit as a row says.
  - **The rows:**
    - a first install, its file equal to `plist`'s output, mode 0644, loaded;
    - a second install with another time, `bootout` before `bootstrap`;
    - `uninstall`, and `uninstall` again;
    - a refused install leaving the agent before in place and loaded;
    - launchd refusing the agent;
    - the run at load failing, with the log quoted;
    - launchd holding on after `bootout`;
    - a directory at the agent's path;
    - no `launchctl`, from a PATH that holds none, so no real agent can load.
- **`deploy/README.md`,** "Backups": step 6 is `install`, and removing the agent is `uninstall`.

**Checked:** seven mutants of the new code, each killed by its row: no unload before a re-install, the agent written in place, `uninstall` keeping the file, the run's exit ignored, no `launchctl` check, no plain-file check, no wait for launchd. The real `launchctl print` was read on this Mac for its field names (`state`, `last exit code`, `(never exited)`, and exit 113 for no such label).
