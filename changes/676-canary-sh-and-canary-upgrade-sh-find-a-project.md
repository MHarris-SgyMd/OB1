# 676. canary.sh and canary-upgrade.sh find a project's containers through deploy/lib.sh, each lookup saying whether it takes stopped and one-off containers — container_of no longer returns a `compose run` one-off (SMD-4738)

**What changed.** `canary.sh` found a project's containers by compose's labels in six places, five by the project and service labels and one by the project's alone, each with its own choice of `-a`, and none left out a one-off: a `compose run` container carries the same two labels, with `com.docker.compose.oneoff=True`. So `container_of`, which takes the first running container of a service, could take a one-off for the service's own. `canary-upgrade.sh`'s `box()` already asked for `oneoff=False`, and defined its own `status_of` and `running`. Four functions join `deploy/lib.sh`:

- **`containers_of PROJECT SERVICE [--all] [--oneoffs]`:** the ids of a service's containers, one a line. The running ones, or every one with `--all`. A one-off only with `--oneoffs`; without it the lookup asks for `oneoff=False`, which compose puts on each container `up` makes. A choice it does not know is said, and returns 2. A runtime that fails fails the lookup, with its status, so a caller can tell it from no container.
- **`services_of PROJECT`:** the service of each running container of the project, one-offs among them.
- **`status_of ID`** and **`running ID`:** moved from `canary-upgrade.sh` whole. `canary.sh`'s own `inspect -f '{{.State.Status}}'` of its forwarder now calls `status_of`.

Each lookup's choice, as it now stands:

| Site | Asks for | Choice |
|---|---|---|
| `canary.sh` `container_of` | a service's running container, the first | its own only (the fix) |
| `canary.sh` `published_id` | the forwarder, running or stopped, the first | its own only |
| `canary.sh` `down`'s Postgres check | whether a stopped Postgres is there | its own only |
| `canary.sh` `up`'s writers check | the services running | one-offs count: a `compose run` of the import runner writes as it does |
| `canary.sh` `up`'s coordinator stop | every running coordinator | one-offs too, on purpose (SMD-3312 review pass 3) |
| `canary.sh` `up`'s coordinator removal | every coordinator container | one-offs too: the one the stop above stopped is removed with the rest |
| `canary-upgrade.sh` `box()` | a service's container, running or stopped, the first | its own only, as before |

The three that now leave one-offs out are the change in behaviour; `box()` asks the runtime exactly what it asked before. Each of the three reads the service's own container, which a one-off is not: its Postgres through `psql`, its forwarder's port, or whether `compose stop` has a container of the service to stop. One change shows: `container_of "$CANARY" api` decides whether `up` stops the REST core with `compose stop api`, which never stopped a one-off. Where only a one-off of the api ran, main said "canary REST core stopped" and left it running; this branch says nothing. Such a one-off still writes through a refresh (SMD-4999, under **Not taken**).

**Checks.** `scripts/check-consistency.ts`'s check 13 reads `lib.sh`'s functions from its definitions and holds that each one the scripts call is there. These now include `containers_of`, `services_of`, `status_of` and `running`. A script that defines one of them over `lib.sh`'s fails, as for the five before. It also gains four rules, each reading a command continued over lines with `\` as one line:

- No command of `canary.sh`, `tier.sh` or `canary-upgrade.sh` filters on `label=com.docker.compose.service=`.
- Nor does one list containers through compose's own `ps` (`compose … ps`, `canary_compose ps`), which makes its own choice on one-offs: it takes them with `-a` and leaves them out without it. None does today.
- No command of `canary.sh` filters on `label=com.docker.compose.project=` at all.
- No command of `canary.sh` calls `containers_of … --oneoffs` other than the coordinator's stop and removal (`containers_of "$CANARY" coordinator`, or `"${CANARY}"`): the other lookups want the service's own container.

They are text rules: a function of the script's own that wraps `containers_of`, or a lookup through another tool, would pass them.

**Held.**

- **The ticket's Verify:**
  - `shellcheck -x -S warning` passes on `canary.sh`, `tier.sh`, `canary-upgrade.sh` and `lib.sh`.
  - `grep -c 'label=com.docker.compose.project=' deploy/canary.sh` prints 0.
  - `deploy/test-tier-sh.ts` passes 73 rows, 17 of them new: each of `containers_of`'s four choices (and `--oneoffs --all`), as the runtime is asked it, every id printed; a choice it has not, refused with no runtime call; a failing runtime failing the lookup, with and without `--oneoffs`; `services_of`'s call, and its failure; `status_of` with no id, with the runtime's word, and with a container that is gone; `running` on running and on restarting; and `canary.sh`'s own `container_of`, its lines taken from the file, for the api and for Postgres: each asks for that service's running container with one-offs left out, and names the first of the two ids it is given. `deploy/test-canary-upgrade.ts` passes its 1,378 rows unchanged: its stub holds `box()`'s call to the argument. `deploy/test-forwarding-sh.ts` passes its 67.
  - The canary steps run on CI alone and have not run there yet; the new case is in the canary step. Before the `up --refresh`, it stops the canary's coordinator and starts a `compose run` one-off of it (a `sleep`). `containers_of` leaves the one-off out and finds it with `--oneoffs`; the refresh says it stopped the coordinator and leaves the one-off stopped; the next `up` that passes removes it.
- **Rehearsed on this Mac:** the CI case's mechanics ran under a made-up project, `ob1rehearse4738`, with podman and its docker-compose provider, and passed 9 checks:
  - the service's own container runs;
  - a `compose run -d --name` one-off of it runs, labelled `oneoff=True`;
  - with the service's own container then stopped and the one-off running, `containers_of` finds nothing with no choice, the one-off with `--oneoffs`, the stopped one with `--all`, and both with `--all --oneoffs` (four checks);
  - the stop of `--oneoffs` stops the one-off;
  - the removal of `--all --oneoffs` leaves none;
  - nothing of the project is left.

  The live stacks' containers all carry `oneoff=False`, so the default lookup finds them.
- `scripts/check-consistency.ts`, actionlint with shellcheck, and `scripts/`'s `tsc --noEmit` pass.
- **Mutants:** 31, each killed:
  - 14 against check 13, each failing it with its own sentence: a label lookup back in `canary.sh`'s coordinator stop and in its writers check; `box()` back to its own `ps`, on one line and split over two; a `status_of` of `canary-upgrade.sh`'s own; a service-label lookup in `tier.sh`; `lib.sh`'s `containers_of` or `running` renamed; `--oneoffs` added to `container_of`, to `published_id` and to `down`'s Postgres check, and to `published_id` split over two lines; `published_id` through `"$RUNTIME" compose … ps`, and `down`'s check through `canary_compose ps`. Three controls pass it: the coordinator stop written `"${CANARY}"`, the coordinator removal split over two lines, and a message that names `docker ps`;
  - 15 against `test-tier-sh.ts`. In `lib.sh`: one-offs taken by default; `--oneoffs` or `--all` ignored; an unknown choice taken quietly; the first id alone; a failing runtime swallowed; one-offs left out of `services_of`; `status_of` asking with no id; `running` true on restarting; `status_of` failing on a container that is gone. In `canary.sh`'s `container_of`: `--oneoffs`; `--all`; the last id taken for the first; the service's name inspected for the id; the api asked for whatever the service;
  - 2 against `test-canary-upgrade.ts`: `box()` with `--oneoffs`, and `box()` without `--all`.

  The coordinator stop without `--oneoffs`, and its removal without it, are killed by the CI case alone, on CI's own stack, once it runs there: the refresh would not say it stopped the coordinator, and the one-off would be left after the next `up`.

**Review passes.**

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | Nothing held the fix itself: `container_of`, `published_id` or `down`'s Postgres check asking for one-offs again passed every suite, check 13 and the CI case | mutant | check 13 allows `--oneoffs` on the coordinator's lookups alone; a row runs `canary.sh`'s own `container_of` against the stub (`c4a51a5ea`) |
| 1 | The CI case's lookup assertions passed on a lookup that failed, an empty answer on both sides | cold-read | each lookup is read into a variable, its failure said; the one-off's id must be there (`c4a51a5ea`) |
| 2 | Check 13's lookup rules read one line at a time, so `--oneoffs` or a service-label filter on a line a `\` continues passed | mutant | the rules read a continued command as one (`c4a51a5ea`) |
| 2 | A lookup through compose's own `ps`, which takes one-offs with `-a`, passed check 13 | mutant | check 13 refuses `compose … ps` and `canary_compose ps` in the three scripts (`c4a51a5ea`) |
| 2 | Check 13's coordinator allowance took `"$CANARY"` alone, failing the same call written `"${CANARY}"` with a sentence that called it another lookup | mutant | `"${CANARY}"` taken (`c4a51a5ea`) |
| 4 | The row for `canary.sh`'s `container_of` read only the `ps` it asks, for the api alone, so `container_of` taking the last id, inspecting the service's name, or asking for the api whatever the service passed it | mutant | the row reads both calls, for the api and for Postgres, each given two ids (`c4a51a5ea`) |

Pass 3 changed no mechanism: its one item, how check 13's message and this record word compose's own `ps`, is in the review commit.

**Not taken.**

- **A `compose run` one-off of the api, the MCP server or `migrate`** is neither stopped nor refused by `up`, so it writes through a refresh or a migration; compose's `stop` never reached one, on main either. Nor does `down --volumes` refuse where a one-off Postgres server runs on the canary's volume. Both are SMD-4999.
- **The `--all` choice** of `published_id`, `down`'s Postgres check and the coordinator removal is held by no local suite or check, as on main: check 13 holds `--oneoffs` alone, and `test-forwarding-sh.ts` stubs no `ps`. CI's canary step runs each of them against real containers.
- **The name `running` is a common word,** and check 13's test for a definition of `lib.sh`'s functions blanks quoted text a line at a time, so a line of a script's multi-line `bun -e '…'` block reading `running()` would be taken for a definition. No line does. The name is kept because `canary-upgrade.sh` called the function `running` before it moved.
- **`canary-upgrade.sh`'s project-wide `ps -aq`** asks whether the runtime answers before any lookup, and reads no container; it stays as it is.
- **`tier.sh`'s `inspect` of a tier half's state** answers `gone` where `status_of` answers nothing, and reads a container `tier.sh` made itself, not a compose service's; it keeps its own.
