---
type: added
bump: patch
tickets: [SMD-2929]
migrations: []
---

## Changelog

`scripts/podman-forwarding.ts` gains `probe`: beside the read of each bridge's forwarding, a container on each outward network of a stack opens a connection to the host and the stack's published port is asked for a byte. `deploy/canary.sh up` and the eval kit's `--up` run it after their `up` where their engine is podman's, and stop where it fails (SMD-2929).

## Record

A probe beside the forwarding check — after an `up` under podman's engine a container on each outward network reaches for the host and the published port is asked for a byte, and the launcher stops where either fails (SMD-2929)

PR 2b of SMD-2929. SMD-2929's record has the pull requests before it: the script's `check` and `clean` (PR 1), and `before-up`, `after-up`, `deploy/forwarding.sh` and the two launchers' calls (PR 2a). That record stands as PR 2a merged it. Where this one gives another count or sentence for the same thing, this one is the later.

**What changed in PR 2b.**

- **`probe --project NAME`** is what the stack itself would see, beside the read: a network can read as forwarding and carry no packet. It has two halves, each made whatever became of the other.
- **`--image IMAGE --reach HOST:PORT`:** a throwaway container on each outward network of the project, from an image the machine already holds (never pulled; the stack's server image, which has bun), looks HOST up and opens one connection to it at PORT. All of them are run by one script sent into the machine. The engine ends a container that has not ended by itself in 20 s and removes it, so one that hangs is not left on the stack's network.
- **What a connection says.** One that opens reaches. One refused at once passes too, so a provider that is down fails no probe: a network that forwards nothing gives no answer at all. Five seconds with no answer says the network does not reach.
- **No route is a network not probed.** bun 1.4.3 gives nearly every connection that fails at once the code of a refusal, one with no route among them (measured, in a container with no network; its source keeps nine other codes, none a route's). So at a refusal the container reads its own route table, the longest line that holds the address deciding and a route of the unreachable or prohibit kind counting as none. With no route the network was not probed: a sound network can be made with no default route.
- **A name that could not be looked up,** or took five seconds, says nothing of the network: not made. HOST is one outside the container: `localhost` and the 127 addresses are refused.
- **`--port N`:** this host asks `127.0.0.1:N` for a byte, three times at most. A port that takes the connection and sends nothing back in seven seconds is what a published port gives where its network forwards nothing. Seven is past either of the two five-second deadlines of the canary's forwarder, and short of the ten at which a podman machine gives a connection up.
- **Its statuses:** exit 1 where a network does not reach or the port is silent; 2 where a probe could not be made and none failed; 0 otherwise. The script writes nothing. The engine makes and removes what a container's run needs: the bridge of a network not yet up, and its file.
- **`after-up` takes the same options** and probes once a check has read the stack's networks forwarding. A probe that fails is its exit 3 too. One that could not be made is said and is no stop, and so are podman or the machine failing inside it and a fault of the script's own there, which PR 2a's record has as exit 2 everywhere. Where its check had nothing to read it makes no probe: the port's silence means what it does only behind a machine's forwarding.
- **A word of the probe's that the script would refuse** costs `after-up` its probe, said, and not its check. A value that is empty or begins with `--` is a usage error for every verb, which no launcher hands.
- **The launchers hand it** the stack's server image, the host as the stack's REST core dials it, and the stack's published port. `forwarding_after_up` takes the three. `canary.sh` reads the first two from its own compose configuration: where the provider is on the host, its own port; where it is elsewhere, the host at a port nothing listens on, since a refusal passes and a provider out on the internet is no measure of this network. The eval kit names its own, `host.docker.internal:11434` and port 8012, as its env file is first written.
- **It is a connection where Work 1 said a fetch,** and it runs under podman's engine alone (Not taken).
- **`deploy/README.md`** has the verb, its statuses and who runs it under "A fresh network that forwards nothing (podman machine)". `evals/README.md` says what `--up` now does and when a clean mends its stop.

**Why.** PR 2a's check reads a number, each bridge's forwarding. The fault that took stable down showed as containers that reached nothing and a port that answered nothing. The decision's second item puts the read "beside Work 1's probe", so that a network that reads as sound and carries nothing still stops the `up`.

**Held.** Kept, below, means in the maintainer's `~/.cache/smd2929/` on the machine these ran on, not in the repository.

- **The self-check, 284 rows** under the file's nine headings, where PR 2a's record has 185 under eight. The probe's container is the stub's too, its run held to its sixteen words, and the stub's run reads its input to the end as an engine may.
- **The port is asked for real,** of ten servers of the run's own on 127.0.0.1, which end with the run however it ends. What the container runs is run there against one of them, a port nothing listens on and a name that is no name. Its route check is run on tables of the run's own, by itself and through a refusal.
- **Time in the rows.** The port's wait is short only in the rows where a port must stay silent: a child that starts slowly is then no silence. No row is decided by time over more than the one call that must not answer, the port that must not, or the probe's call that must outlast a limit not its own.
- **Mutants: 365 of the script's logic, all killed** by the self-check, on the file as committed, in a directory that held nothing a mutant had left when the run ended (run at review, not in CI; kept). One was killed in a run of its own with the harness given ten minutes: most of the rows it fails wait out the port's seven seconds.
- **`deploy/test-forwarding-sh.ts`, 65 rows,** where PR 2a's record has 53. Seven are of `canary.sh`'s own lines that say what to probe: five run them on configurations of the suite's making (they need python3, as `canary.sh` does) and two read them. 74 mutants of `forwarding.sh` and of `canary.sh`'s lines, all killed (kept).
- **The eval kit:** what `after-up` is handed for its probe and what its status says are held by five cases of the kit's self-check; each of 20 mutants of the two functions fails a case (kept).
- **On Linux,** in the `oven/bun:1.4.3-slim` image with python3 installed first: the self-check and the launchers' suite passed four runs of four, one with loud fakes of docker and podman in `/usr/bin`, which no row called (kept).
- **Held by no row:** a fault of the script's own inside the probe; the container's two waits waited out (the rows hold the numbers; the real runs show the connection's, kept); a port's error that is neither a refusal nor a reset, and a word of the port's child this does not know; the port's wait at its real length, its pause, and its child's own limit; in `forwarding.sh`, a value with a space in it; and the kit's own stop, which only a real `--up` runs (SMD-4833).

**Measured after, on the maintainer's podman machine** (2026-12-02 and 12-03 UTC; the host's podman 6.1.4, the machine's 6.0.2, netavark 2.0.0). Each run made an outward network of its own, labelled as a project no stack has, and removed it by name.

- **The probe on a scratch network** (2026-12-02, and again by the file of each review pass; kept, with the file's checksum): from the arm64 bun image a container reached the host's open port and was refused at a closed one, exit 0 each. An address nothing routes to was no answer in 5 s, exit 1. An image that is not there, and a port nothing listens on, were exit 2.
- **What gave the container its limit:** on an earlier run of that day the image under the tag used had become an amd64 one. Its bun aborted under emulation and never ended, each call was given up at two minutes, and three containers stayed on the network, which then could not be removed (they were removed by name). With the limit, that image's container was ended by the engine at 20 s and the probe said it could not be made, exit 2 after 21 s, nothing left. That image had gone from the machine by the later runs.
- **The container's own program,** run from the arm64 bun image with a route and with no network at all, said `refused` and `noroute` (kept).
- **The fault made and mended** (the maintainer's run, 2026-12-02 12:47Z, by the file of `f0b6c96ce`; kept). On a network of the run's own, with a container answering on a published port, `after-up` passed with its probe. Forwarding was then set to 0 on that bridge inside the machine. `check` named the network, exit 1. `probe` was exit 1: the container had no answer in 5 s, and the port took a connection and sent nothing back. `after-up` failed its check, made its one clean, passed its check and its probe, exit 0.
- **The fault as it happens** (the maintainer's run, 2026-12-03 02:43Z, by the file of review pass 1; kept). The scratch network came up, of itself, on a bridge name with a leaked no-forwarding file and did not forward. `after-up` named it at its first check. Its clean removed five leaked files of names no network held, removed the no-forwarding file from under that live network and set its forwarding back to 1. The check and the probe then passed, exit 0. With forwarding set to 0 again by hand, `check` and `probe` were exit 1 each, and `after-up` mended it and passed.
- **Not yet done on a real machine:** the fault made and mended by the file of review pass 2 or 3, each of which changed what the container runs; a `canary.sh up` that hands a probe; an eval kit `--up`; a launcher's stop on exit 3; a probe that fails where the check passes, which is what the probe is for; and a probe from a stack's own server image on a stack's own networks.

**Review passes.** Three, each by three readers who had seen neither each other's work nor the passes before: one ran it, one audited it against the sources of what it relies on, one read the texts cold against the kept logs.

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 1 | bun gives a connection with no route the code of a refusal, on Linux too: a container with no route to the host read as reaching it | run-it | f6adb6eb2 |
| 1 | The container's five seconds spanned its name lookup: a slow lookup stopped an `up` | cold read | f6adb6eb2 |
| 1 | The container's word was the last line of all its run printed: a line of the engine's after it lost a failure | cold read | f6adb6eb2 |
| 1 | A machine that could not be read skipped the port, and a silent port was lost with it | run-it | f6adb6eb2 |
| 1 | The port's wait was the forwarder's own five seconds, a toss-up between the stop and going on | run-it | f6adb6eb2 |
| 1 | A word of the probe's that the script refused cost `after-up` its check | run-it | f6adb6eb2 |
| 1 | The self-check gave every port's row 300 ms, which a cold child outran: 7 rows failed on each of two readers' first runs | run-it | f6adb6eb2 |
| 1 | A self-check killed midway left its servers running | run-it | f6adb6eb2 |
| 1 | A line of the machine's with fewer than four fields was a fault of the script's own | run-it | f6adb6eb2 |
| 1 | A `bunfig.toml` preload's line, where the launcher stood, hid the port's word | run-it | f6adb6eb2 |
| 1 | The kit called a failed probe "forwards nothing" and prescribed a clean | cold read | f6adb6eb2 |
| 1 | Rows that held less than they said: 10 of the 24 mutants one reader ran survived, and all 6 of another's | mutant | f6adb6eb2 |
| 2 | `after-up` handed `--reach` alone dropped its probe unsaid | run-it | 8d9ca2646 |
| 2 | The probe's call was held to the other calls' two minutes, from four networks up | run-it | 8d9ca2646 |
| 2 | Two rows of the self-check turned on the machine they ran on: a resolver, and the directory it was run from | run-it | 8d9ca2646 |
| 2 | A route the kernel refuses by counted as a route to the address | cold read | 8d9ca2646 |
| 2 | No row held the route check, the container's two waits or the port's bounds | mutant | 8d9ca2646 |
| 2 | An answer cut short was a line no network owned; the last try's word and a network with no line had no row. 7 of the 24 mutants one reader ran survived, and 5 of another's 6 | mutant | 8d9ca2646 |
| 3 | A container with no route to the address was a failure, the launcher's stop, on a sound network made with no default route | walkthrough | 639b39eb1 |
| 3 | The route check took any line that held the address, where the kernel takes the longest | walkthrough | 639b39eb1 |
| 3 | `--reach` at the container's own address was taken, and passes under the fault | walkthrough | 639b39eb1 |
| 3 | A run that failed was "ended by the engine" whatever its status | walkthrough | 639b39eb1 |
| 3 | `after-up` with no machine to read and a port that sent nothing back exited 3 | run-it | 639b39eb1 |
| 3 | A refusal was "an answer came back", where bun says the same of other failures; a silent port was given the one cause | run-it | 639b39eb1 |
| 3 | 23 of the 64 mutants one reader ran passed every row, 7 of them on things already listed as held by none: rows added for six | mutant | 639b39eb1 |

**Not taken.**

- **The probe under Docker's engine** (SMD-4766). The decision's second item puts the forwarding read "beside Work 1's probe", and Work 1 sketched that probe for both engines. The maintainer chose podman first (2026-12-01): the fault has shown on podman machine alone, and CI's canary job runs under Docker's. The probe is built for that day: the script the engine's host runs takes the engine's own program as a word, so only the call that carries it is the machine's, and the port is asked from the host.
- **A probe that fetches over HTTP.** A connection says what the network does, and what answers on it is the provider's own matter.
- **Naming the image by its id,** where a short name can resolve to an older image of the same name (both hold bun).
- **A machine without gvproxy,** and any target on the container's own subnet, the bridge's gateway among them: a connection there crosses no forwarding, and a refusal says little.
- **A line for a network of the project that is no managed bridge,** and `after-up` saying once, not twice, that there is nothing to read where the verb `probe` is run.
- **A second try for the container** (SMD-4832). A machine whose gvproxy has ten dials pending drops a SYN, and holds those dials far longer than a retry would wait.
- **Telling a reject on the way, or another failure that comes at once, from a refusal,** which bun does not (SMD-4834). None is the fault's silence. Policy routing, and a container with IPv6 alone, where the one table read is not all of the routing.
- **Reading a whole answer where ssh failed after it,** or a word a run printed before it failed. A call that failed is no answer.
- **Keeping the port's half where `after-up` kept back a word of the containers'.** One word refused costs it both halves, said.
- **A container the engine failed to remove,** and the machine's loop going on after its call was given up, each run still ended at 20 s (noted on SMD-4665).
- **The temporary directory of a self-check that is killed,** and a provider's port 0, which `canary.sh` reads as its scheme's.
- **Earlier commits' bodies,** left as they are:
  - `f0b6c96ce` says a closed port is refused in 7 ms (6 to 8 in the kept log), and that a refusal says the network reaches the host, which held only where the container had a route.
  - `f6adb6eb2` says three rows keep the short wait (four).
  - `147656c6e` says the port was silent "through its three waits of seven seconds", which no log shows.
  - `f6adb6eb2` and `8d9ca2646` say each row the slow mutant fails waits out the port's seven seconds three times (most do; one waits once, and one a short wait).
  - This branch's commits before its merge of main wrote this pull request's part into SMD-2929's merged record, and joined that record's lists to keep its 150 lines. Main then brought SMD-4630's rule. The commit after the merge put the merged record back as PR 2a left it and gave this file the part.

**Follow-ups.** SMD-4766: the probe under Docker's engine. SMD-4832: the container's one try against a machine whose port forwarder is saturated. SMD-4833: the 17 mutants of the probe that still pass every row. SMD-4834: bun's one code for nearly every failed connect, to be read again when the Bun pin moves. A note on SMD-4665: the probe's call, given up on at its limit, can go on inside the machine as a write can.

**Upstream status.** As SMD-2929's record has it; not read again for this pull request.
