# deploy — the compose stack

The brain is `compose.yaml`: the forwarder and proxy in front, the REST core,
the MCP server at `/mcp`, the operator GUI, Postgres and the migrator, and the
profiles beside them, each an ordinary piece of infrastructure
you run, with its settings in an env file. This directory is the smallest
working arrangement of them. It is a reference, not a production topology: no
TLS and no resource limits, and its backups are yours to set up ("Backups").

## Prerequisites

- podman or docker, with Docker Compose v2.23.1 or later (`docker compose`, or
  what `podman compose` runs when it is installed): the proxy's route table is
  an inline `configs:` entry, which older compose does not read, and the Python
  podman-compose refuses the file (1.6.0: `missing networks: default`)
- To build the images from a checkout (`up --build`): Docker Engine 25 or later,
  or podman 5.1 or later — the server's Dockerfile sets its healthcheck's
  `--start-interval`, which older builders refuse (SMD-3194). A release install
  pulls the images and needs neither
- A model provider: the stack's own Ollama (`--profile local-models`, one line to
  set: `OB1_LLM_LOCAL=1`), an Ollama on the host, or an OpenRouter key — the shipped defaults are
  local; `deploy/.env.example`, "Model provider", is the one line to choose

## Steps

### 1. Configure

```bash
cp deploy/.env.example deploy/.env
openssl rand -hex 24                                    # → POSTGRES_PASSWORD
bun server-portable/keygen.ts --name laptop --scope write   # → a line for MCP_ACCESS_KEYS; keep the key
bun server-portable/keygen.ts --name mcp-forwarder --scope forward   # → a line for MCP_ACCESS_KEYS too, its key OB1_FORWARDER_KEY
```

`MCP_ACCESS_KEYS` takes both lines, comma-separated. The second is the MCP
server's own forward key (SMD-2287), required: compose refuses the stack
without `OB1_FORWARDER_KEY`.

`deploy/.env` is gitignored. Its values are ordinary environment variables,
which a platform's secret store can supply instead.

### 2. Bring it up

```bash
# the check first: up runs only when it passes
bun --no-env-file deploy/instance.ts check -f deploy/compose.yaml --profile local-models &&
  podman compose -f deploy/compose.yaml --profile local-models up --build
```

`instance.ts check` renders the stack as compose will: the same env files, `-f`
files, profiles and project name (`--env-file`, `-f`, `--profile` and `-p` as
for compose). With no `--env-file`, it reads `COMPOSE_ENV_FILES`, else the
`.env` beside the first compose file, as compose does; a `COMPOSE_FILE` in the
env file or the shell needs the same files given with `-f`. It runs only under
`bun --no-env-file`, and never beside a Bun `--env-file`, since Bun would load a
`.env` in the working directory into the check, where compose reads it as the
shell's; otherwise it refuses, naming the command.

It refuses an env file whose project was made from other env files (the ones
compose records for `--env-file` or `COMPOSE_ENV_FILES`, or the project
directory's `.env` where none was given), since that `up` would recreate the
other brain's containers with this file's settings; an env file that only moved
is recreated from with `up -d --force-recreate`. Then, for each host port the
brain would publish, it says whether the port is free, already the same
service's own, or held: by another brain's container (a stopped one included,
which takes its port back when it starts; Docker's read from its port bindings),
by another of this brain's services, by a second mapping of this brain's, or by
a process on the host. A port this brain's service holds now is its own (a
stopped container that also asks for it is named); a port its stopped service
will take back is tried first, in case a process took it meanwhile. A refusal
names the setting to change (`SERVER_PORT`, and the others "One env file is one
brain" lists).

It only reads, so it is safe beside a running brain: run it before every `up`.
Each line is `✓` (free, or this brain's own), `✗` (a refusal, naming what to
change), `?` (unknown: a stopped container's ports could not be read) or `·` (a
note). Any exit but 0 means do not `up`: 2 is a refusal, a usage error or
compose's own. It never prints compose's words, which can quote an env file's
values: it says what failed from a line number, a setting's name and its own
reading of the files (a quote left open, a port that is none), and names the
`compose … config --quiet` command that prints them.

It reads every container runtime on the PATH, docker and podman both
(`--runtime` names one). Where compose's own bind failure, at the end of an
`up`, names no setting, its refusal names the one to change (SMD-2873).

The profile is the stack's own Ollama, where the server's model endpoint
defaults; drop it when `deploy/.env` names another provider (an Ollama on the
host, OpenRouter — `.env.example`, "Model provider"). Without either, the server
container refuses to start: preflight dials an endpoint whose name is local once
(`GET /models`, 2.5 s) and its `provider endpoint` row fails on the `ollama` name with nothing
behind it, naming the profile, the two host aliases and a hosted provider as the
ways out (SMD-1875). Before that row the name counted as local and was not
dialled, so the stack came up `preflight OK` and the first capture failed on it
(`getaddrinfo ENOTFOUND ollama`) with the server log ending at `Started server`.
A name that resolves with nothing answering yet is the other case: an Ollama
on the host not started yet, or the profile's `ollama` container started and
not yet listening (one not started at all is a name that does not resolve,
and still fails). The row warns, and
the server starts degraded: captures land without their vectors, searches
answer by exact matches, and keyed `/health` (`provider.status`, `since`) and
`brain_info` (its `Provider` row, `unreachable since …`) say so. It
re-probes every `OB1_PROVIDER_REPROBE_INTERVAL` seconds (15) and leaves
degraded when the provider answers, with no restart (SMD-2890).

The services, in order, the last two with the profile:

| Service | What it is |
| --- | --- |
| `postgres` | The brain's database, Postgres with pgvector (`pgvector/pgvector:0.8.6-pg16`) |
| `migrate` | The `ob1-migrate` image (`db/Dockerfile`): runs `db/migrate.ts`, then exits |
| `api` | The REST core: every operation, as JSON, over Postgres and the model provider; internal unless opted in (SMD-2284). It builds the server image, which `mcp` and `app` run; `server`, the MCP server `server-portable/index.ts` was, built it until SMD-2287 PR 6b retired both |
| `mcp` | The MCP server at `/mcp`, a client of the REST core, on the mesh alone (SMD-2287) |
| `app` | The operator GUI at `/dashboard`, a client of the REST core, on the mesh alone (SMD-2280; `dashboard/README.md`) |
| `proxy` | The stack's one origin, with the MCP server at `/mcp` on it ("One origin" below) |
| `forwarder` | The stack's one published port, in front of the proxy, which is on internal networks alone (SMD-2583) |
| `ollama` (profile) | The stack's own model endpoint: `OB1_LLM_BASE_URL` defaults to `http://ollama:11434/v1`, unless the env file names another provider |
| `ollama-pull` (profile) | Pulls both models; runs once, then exits |

### 3. Verify

```bash
OB1_SMOKE_KEY=<your key> ./deploy/smoke.sh
```

### 4. Connect a client

```
http://127.0.0.1:8000/mcp?key=<your key>
```

8000 is `SERVER_PORT`, set in `deploy/.env` when something on the host already
publishes it (a devcontainer publishing 8000 on the podman VM was the case met);
the URL, `smoke.sh` and the `lsof` line below follow it. It is the port in front
of the proxy (the forwarder's, SMD-2583), and `/mcp` the MCP server's path on it. A client configured before SMD-1846 at the
root (`http://127.0.0.1:8000/?key=…`) stopped working at v2.0.0, when the
proxy's legacy route went (SMD-2532): give clients `/mcp` ("Moving a client to
/mcp").

That URL works from this machine and nowhere else, by default — a client on
this machine, such as Claude Code at user scope
(`claude mcp add --transport http --scope user open-brain http://127.0.0.1:8000/mcp
--header "x-brain-key: <key>"`). A claude.ai or Claude Desktop custom connector
connects from Anthropic's side, not from your machine, so it needs a TLS proxy
or a tunnel in front; one on this host (caddy, cloudflared, `tailscale funnel`)
dials `127.0.0.1:8000` itself and the loopback default serves it — `SERVER_BIND`
changes only when the proxy is on another machine, as the next section says.
`127.0.0.1`, not `localhost`: the mapping binds the IPv4 loopback only, and a
client that resolves `localhost` to `::1` first without falling back is refused
(`smoke.sh` dials `127.0.0.1` for the same reason).

## Pinning a release

The stack above builds the server image (as `api`) and `migrate` from the checkout, pins
`postgres` and `ollama` by tag (`ollama`'s is the one `x-ollama-image` anchor in
`compose.yaml`, shared by `ollama-pull`), and `proxy`, `forwarder`, `n8n`, `lgtm` and `pg-exporter` by digest in
`compose.yaml` itself, which the overlay leaves as they are. A release pins everything: the workflow
`.github/workflows/release.yml` (SMD-1860; its steps are in `release-steps.yml`)
runs on the tag a cut is named by —
`v<X.Y.Z>`; [`MAINTAINING.md`](../MAINTAINING.md) "Versioning" and "Cutting a release" have the scheme and the cut —
publishes the two images to GHCR, `ghcr.io/mharris-sgymd/ob1-server:<X.Y.Z>` and
`ghcr.io/mharris-sgymd/ob1-migrate:<X.Y.Z>` for linux/amd64 and linux/arm64, and
creates the GitHub release with a compose overlay that names the two by tag and
digest and `ollama` by the digest its tag resolved to when the job ran, beside
`compose.yaml`, `.env.example`, `compose.api-public.yaml`, `compose.hooks-public.yaml`, `compose.grafana-public.yaml` and `compose.grafana-port.yaml` from the same tag, the change files the release
numbered and `scripts/mechanism-yield.ts`'s table. Before the release existed, the
job brought a stack up from the *pulled* images and held it to this file's checks
(the `Full stack, no Supabase` lines, `smoke.sh`, no Supabase binary) and to
preflight's schema-version row for the version the release's migrator wrote.

On a machine with Docker (or Podman) and no checkout:

```bash
mkdir ob1 && cd ob1
curl -fsSLO https://github.com/MHarris-SgyMd/OB1/releases/download/v<X.Y.Z>/compose.yaml
curl -fsSLO https://github.com/MHarris-SgyMd/OB1/releases/download/v<X.Y.Z>/compose.release.yaml
curl -fsSL -o .env https://github.com/MHarris-SgyMd/OB1/releases/download/v<X.Y.Z>/env.example
curl -fsSLO https://github.com/MHarris-SgyMd/OB1/releases/download/v<X.Y.Z>/compose.api-public.yaml   # optional: /api on the proxy, a third -f ("The REST core" below)
curl -fsSLO https://github.com/MHarris-SgyMd/OB1/releases/download/v<X.Y.Z>/compose.hooks-public.yaml   # optional: plugins' webhooks at /hooks, another -f ("Plugins' webhooks" below)
curl -fsSLO https://github.com/MHarris-SgyMd/OB1/releases/download/v<X.Y.Z>/compose.grafana-port.yaml   # optional: Grafana on 127.0.0.1:3000, another -f ("The observability profile" below)
curl -fsSLO https://github.com/MHarris-SgyMd/OB1/releases/download/v<X.Y.Z>/compose.grafana-public.yaml   # optional: Grafana at /grafana on the stack's origin, another -f (the same)
# fill in .env as step 1 says, minting its keys with the release's own image (no checkout needed):
docker run --rm --entrypoint bun ghcr.io/mharris-sgymd/ob1-server:<X.Y.Z> keygen.ts --name laptop --scope write          # its line in MCP_ACCESS_KEYS; keep the key
docker run --rm --entrypoint bun ghcr.io/mharris-sgymd/ob1-server:<X.Y.Z> keygen.ts --name mcp-forwarder --scope forward   # its line in MCP_ACCESS_KEYS too, the key OB1_FORWARDER_KEY
# then:
docker compose -f compose.yaml -f compose.release.yaml pull
docker compose -f compose.yaml -f compose.release.yaml up -d --wait   # --profile local-models on both for the stack's own Ollama
```

`up` without `--build`: `compose.yaml`'s `build:` stays under the overlay and is
used only when asked, so a pinned stack never rebuilds behind the overlay's back.
The server's log carries preflight's row for the brain the release's migrator
wrote — `schema version   <X.Y.Z> · highest migration NNN` (a release before 2.0.0
prints `<X.Y.Z>+upstream.<sha>`) — and
warns, by name, when a brain is at another release than its server: a server
older than its brain, or a brain migrated past the range its version names (both
images carry `releases.json` as of the tag, so the second reads the release's
range). `releases.json` at the repo root records which migration range, server
commit, upstream pin and change files each tag closed. `smoke.sh` against a pinned
stack takes the URL and the key as arguments ("Using smoke.sh against a real
deployment" below).

One thing to check after the first tag: the two GHCR packages' visibility. A
package a workflow first publishes may be created **private** whatever the
repository's visibility is, and `pull` on a clean machine then wants a login —
make `ob1-server` and `ob1-migrate` public in the package settings if they are
not.

## One env file is one brain

A brain is its env file (SMD-2873, under the one-brain-per-stack decision,
[`docs/one-brain-per-stack.md`](../docs/one-brain-per-stack.md)). Any number run
on one machine, each from its own file, all from the one `compose.yaml`:

- **`COMPOSE_PROJECT_NAME`** names it. Unset, the project is `compose.yaml`'s
  `name:`, `open-brain`. The value in the env file wins over that, as the shell's
  and `-p` do. Everything the project makes carries its name: containers are
  `<project>-<service>-1`, networks `<project>_data`, `<project>_egress` and
  the rest, the database volume `<project>_pgdata`, and the server image
  `<project>-server`. Two instances share no network, volume, image tag or
  container name (measured, the decision's "Measured").
- **Its own secrets**: a `POSTGRES_PASSWORD` and `MCP_ACCESS_KEYS` of its own
  (step 1). A key opens only the brains whose `MCP_ACCESS_KEYS` lists its hash.
- **Its host ports.** These are the only thing two instances collide on. With no
  profile that is the forwarder's, `SERVER_PORT` (8000; `SERVER_BIND`
  127.0.0.1). Each profile or overlay an instance runs adds its own:
  - `N8N_PORT` for `--profile orchestration`;
  - `POSTGRES_PORT`, `OLLAMA_PORT` and `JEV_PORT` for `compose.host-ports.yaml`,
    each with its `_BIND`.

  Set each one in the second instance's file. `bun --no-env-file
  deploy/instance.ts check --env-file deploy/.env.<name>.local -f
  deploy/compose.yaml`, with the same `-f` files and `--profile`s as its `up`,
  says before that `up` which one is still taken, and by what; compose's own
  bind failure names no setting.

A second brain beside the first:

```bash
cp deploy/.env.example deploy/.env.ob1b.local   # .env.*.local: the root .gitignore ignores it
# deploy/.env.ob1b.local: its own POSTGRES_PASSWORD and MCP_ACCESS_KEYS, as in step 1, and
#   COMPOSE_PROJECT_NAME=ob1b
#   SERVER_PORT=8040
bun --no-env-file deploy/instance.ts check --env-file deploy/.env.ob1b.local -f deploy/compose.yaml &&
  docker compose --env-file deploy/.env.ob1b.local -f deploy/compose.yaml up -d --build
OB1_SMOKE_KEY=<ob1b's key> ./deploy/smoke.sh http://127.0.0.1:8040/mcp
```

Name an instance's file `.env.<name>.local`, the form the root `.gitignore`
ignores (it does not ignore `.env.<name>`); Daemonic Brain's checks refuse a
tracked env file.
`--env-file` replaces `deploy/.env` for that command, so give it on every
compose command for that brain: `ps`, `logs`, `down` and the rest. A canary's
env file names the canary's project, port, address, tier and profiles
(SMD-2874), but the refresh and its checks are `canary.sh`'s: stand it up and
take it down with `canary.sh`, and give compose its file only to look (`ps`,
`logs`). The scripts
take the brain the same way:
- `deploy/canary.sh --env-file deploy/.env.ob1b.local --port 8021 up` stands `ob1b`'s canary. Its
  project is `ob1b-canary`, its connector `ob1b-canary`, and its env file
  `.env.ob1b-canary.local`. `--stable-project` overrides the project the env
  file names.
- `deploy/tier.sh --env-file deploy/.env.ob1b.local` joins `ob1b_data` and
  builds its image as `ob1b-tier`. `--project` overrides the project, and
  `--network` names the network outright.

**Local models.** An instance on `--profile local-models` runs its own Ollama
and `ollama` volume, so both models are pulled, and held in memory, once per
instance. The alternative is one Ollama on the host that every instance names
(`deploy/.env.example`, Option B):
- Under podman machine, a container reaches the host's loopback, so `ollama
  serve` on its 127.0.0.1 default serves every instance (measured).
- On Docker on Linux, a container does not reach a port the host binds to
  loopback, so that Ollama must listen on the bridge address (SETUP.md) or on
  every interface. The second exposes it on the LAN.

## Several brains behind one edge

The edge proxy (SMD-2876) puts several brains behind one port, each at a host
of its own: `http://<name>.localhost:8090/mcp`, or `<name>.<domain>` with the
registry's `edge.domain`, a name under `localhost`. curl and browsers resolve
`*.localhost` to loopback themselves. Bun and most other programs ask the
system's resolver, which answers it on macOS and under systemd-resolved. On
another Linux resolver, give each name a hosts line (`127.0.0.1
stable.localhost`), or the name goes to upstream DNS. The edge is a compose
project of its own, `ob1-edge` (`deploy/edge/`). It reaches each brain
through the brain's published port, as any client on the host does, and
joins no brain's network. Each brain is served at the root of a host of its
own. Access keys pass through; sign-in waits for TLS at the edge (below).

```bash
cp deploy/edge/brains.example.yaml deploy/edge/brains.local.yaml   # ignored by git
# deploy/edge/brains.local.yaml: each brain by name, with the port it is published on
bun --no-env-file deploy/edge/edge.ts check  # the shape, what publishes each brain's port, the URLs; starts nothing
bun --no-env-file deploy/edge/edge.ts up     # renders the table, picks the shape, starts the edge
bun --no-env-file deploy/edge/edge.ts down
# a client of one brain through the edge, with that brain's own key:
claude mcp add --transport http stable http://stable.localhost:8090/mcp --header "x-brain-key: <stable's key>"
```

A brain's port is its env file's `SERVER_PORT`: 8000 unless set, or 8010
for the dogfood stack. A canary's is the `--port` that `deploy/canary.sh`
was first given, which it keeps in the canary's env file.
`check` names the container that publishes each port, so a registry that
swaps two ports, which would send one brain's key to the other, shows up
there.

- **Each brain still answers on its own port**, and keeps its own keys. The
  edge holds no key. A client's `?key=` or `x-brain-key` header passes
  through unchanged to the brain the host names.
- **Any 502 becomes a bare 404 on that brain's host alone.** That covers a
  brain that is down, and also a running brain whose own proxy answers 502,
  such as while its server restarts. An unknown host gets the edge's 404.
- **The edge deletes `X-Brain-Forwarder`, `X-Brain-Run` and
  `X-OB1-Legacy-Route`** from each request. A brain's proxy treats the first
  as its own. The second is a run's id, which only n8n inside a brain's stack
  presents (SMD-5497). A v1.x brain's server read the third as its legacy
  route's (a v2.0.0 brain ignores it); the edge deletes it for the older
  brains it can front.
- **The edge does not route `/api/v1/run-input`** or anything under it, on
  any brain's host: that is the fetch of a run's input, served inside a
  brain's stack only (SMD-5497). Such a request gets the edge's 404.
- **Sign-in (OAuth) is not served through the edge yet. Keys are.** Each
  brain's host on the edge would be its origin, with its challenge, its
  discovery documents and its authorization server its own. But MCP SDK v2
  and Claude Code send a token request over plain HTTP only to exactly
  `localhost`, `127.0.0.1` or `::1`, never to a name under `localhost`. This
  was measured on MCP SDK v2, and the same rule is read in Claude Code
  2.1.301's bundle. Sign-in at `<name>.localhost` therefore needs
  TLS at the edge (SMD-3053). A token is accepted at `/mcp`, which
  `mcp-server/` serves since SMD-2287 PR 5b, trading it at the hop
  (SMD-2286); the brain's origin will then be its host on the edge.

  Until then, a brain running the `auth` profile keeps its
  `OB1_PUBLIC_ORIGIN`. Since the edge's host is not its origin's, through the
  edge its `/mcp` answers keys alone: a call with no key gets the server's
  refusal (JSON-RPC -32001), not a sign-in. Its `/auth` paths still answer
  through the edge, by path, naming its own origin.
- **The authorization server's per-address limits see the edge's address**
  for every client that comes through the edge. One client's failed
  authentications at a brain's `/auth` through the edge therefore lock out
  every client behind the edge for the lockout's length.
- **The domain is `localhost` or a name under it.** The edge listens on
  loopback alone. Under that domain, the resolvers that follow RFC 6761 answer
  loopback themselves, where a public name would send a client's key off the
  machine over plain HTTP. A Linux resolver that doesn't follow it needs the
  hosts lines above.
- **Two shapes**, because no one binding reaches a brain's loopback port from
  a container on both runtimes (measured;
  [`docs/one-brain-per-stack.md`](../docs/one-brain-per-stack.md)):
  - **Under a rootful podman machine** (`podman machine inspect --format
    '{{.Rootful}}'`), the edge is a container that publishes
    `127.0.0.1:<port>` and dials each brain at `host.containers.internal`.
    podman publishes a port on one loopback only, so `[::1]:<port>` is left
    to anything else. A client asking for `<name>.localhost` tries `::1`
    first, so `check` and `up` refuse while something answers there.
  - **On Docker Engine on Linux**, it runs on the host's network, listens on
    both 127.0.0.1 and `[::1]`, and dials each brain at 127.0.0.1. Its
    healthcheck's ping is on `edge.ping_port`. A host with IPv6 turned off
    has no `[::1]`, so `check` and `up` refuse there, saying so.

  `edge.ts` picks the shape from the runtime. Every other runtime is refused
  until `--shape bridge` or `--shape host` names one: a rootless podman
  machine, a rootless engine, podman on Linux, and Docker Desktop.
  `--shape host` under podman machine is refused outright, since it was
  measured unreachable from the Mac. Docker Desktop has no known working
  shape. Its containers name the host `host.docker.internal`, not the bridge
  shape's name, and a host-network container there listens inside its VM,
  out of the Mac's reach.
- **`up` checks that the table is served.** The table has a probe route of
  its own, `_edge.<domain>`, which no brain's name can take and which
  answers 418. Until that route answers, `up` treats the table as not
  loaded. In that case it recreates the edge once, and then fails, naming
  the log. It never asks a brain, so a brain that is down doesn't fail `up`.
- **Changing the registry:** `up` again. The table's digest is a label on
  the edge's container, so a changed table recreates it.

## The slot broker for the brains on one host

Brains that share a model server, such as stable and a canary on this Mac's
Ollama, each hold their background calls to a share of its slots
(`OB1_BACKGROUND_SLOTS`, above). Fixed shares split the slots ahead of time:
a brain alone can't use another's share, and one brain's sleep doesn't yield
to another brain's live calls. The federated coordinator's slot broker
(SMD-3379 PR 3a, `docs/brain-coordinator.md` row 2) shares the slots as they
free:
- **A live call** is granted at once, always.
- **A background call** is granted in turn across the brains, within the room
  the live calls leave. Each server keeps `reserve` slots per model (or in
  all, with `per_model: false`) that background never takes, though
  background always keeps at least one.
- **A brain alone** may use every background slot. Two backlogged brains
  split the slot time: the turn goes to the waiting brain that has had less
  of it over the last minutes, and a brain arriving starts level with the
  others. Each has about half for calls well under five minutes. A call is
  never cut short, so a brain of minute-long calls has a little more (0.54
  of the time for 71 s calls beside 50 ms ones).
- **A model that isn't loaded waits its turn** (SMD-3379 PR 3c-1), on a
  server whose registry entry names `ps`, its list of loaded models. A model
  server holds only so many models at once. A call for one that isn't loaded
  may put another out, and that waits for every call on the other to end,
  with each later load queued behind it. Measured before this rule: a load
  waited 24 minutes for a model background calls kept busy, and live
  embeddings queued behind it. So, for background calls only:
  - **A call for a loaded model** goes as above.
  - **A call for a model that isn't loaded** is taken at once where the
    server has no model loaded, and granted once no background runs there.
    Otherwise it first waits out `stay_s` (60 s unset) from the end of the
    server's last background load, which is when the list first names that
    load's model. So a model that background loaded stays at least that
    long, whatever another brain's asks say.
    After that it goes when either holds:
    - the loaded models are idle: no background call for 5 s and no live
      call for two minutes;
    - it has waited its `max_wait_s` (the pass's `--max-wait`, 60 s unset)
      and no live call is running on the server at that moment.
  - **The drain.** The broker then grants the server's other models no
    background calls. Once those running have ended, it grants the waiting
    call, and the others stay paused until the list names its model. One
    model loads at a time.
  - **A live call for a model that isn't loaded** is granted at once, as
    every live call is, and pauses the server's other background calls the
    same way until its model is loaded.
  - **Two bounds, 120 s each.**
    - A drain that isn't done by then (a background call that long, or one
      never given back) is given up. The other models' background goes on,
      and the broker begins no drain for another 120 s. It never grants a
      load while background still runs on a model the load may put out.
    - A load holds the server's other background that long. Past it the
      model is left out of the rule for 120 s, then held to again while its
      calls still run, turn about, and the log says so. So a load waiting
      on a model that live calls keep busy has the server's background out
      of its way half the time. The other half is the loaded models': no
      load for another model begins while a load is left out and its calls
      still run. The model's own waiting asks are not granted either until
      the load ends, and its time left out ends with the load.
  - **A load whose calls all end without the list ever naming its model**
    is judged once, by the list as the load began and as it is at the next
    read after its last call ends, whether or not it was left out at its
    120 s bound meanwhile. Once one of its calls has ended, or it has
    been left out at that bound, no more of that model's asks join the
    load. Until it is judged the model takes no background, so one failed
    read of the list delays its next load and nothing else.
    - **A model a brain was using is gone from the list, and none has
      come** (but ones some brain asks for by name): the load put that
      model out and loaded nothing. The model's next load waits 60 s more
      for each such load in a row, up to ten minutes, and the log says so.
      None of its background asks is granted meanwhile. Such a load begins
      no stay, and what it put out is taken for due for the next two
      minutes, whatever its asks' age. A model no brain had used in the
      two minutes before the load doesn't count: the server's own idle
      timer may have unloaded it. Nor is anything held against a load
      that began while another model's was under way or not yet judged.
    - **Otherwise** nothing is held against it, and that count starts
      again.

    Either way the model stays under the rule. A model the list never
    names is a misconfiguration: the server lists it under another name,
    or doesn't know it. Each call to it waits its turn as a load, so it
    runs slowly (see the costs below).
    From its third such load the log says so, with any model the server
    lists that no brain asks for. Name the model in the brain's settings
    as the server lists it.
  - **A live call running two minutes or more** on a listed model holds
    back no load. A brain gives a model call up at `OB1_LLM_TIMEOUT` (120 s
    unset), so one older is taken for lost. A brain with that setting
    raised has its longer live calls taken for lost too. A live call to a
    model the list doesn't name is a load, with the bounds above.

  What this costs:
  - Where the loaded models can't share the server's memory, the next live
    call after a background load waits for that model's running call to
    end, then for its own to load.
  - Two backlogs on models that can't share memory take turns of `stay_s`,
    so each has part of the server's time, not all of it, and each turn
    costs a load.
  - A brain's call to a model that isn't listed pauses the server's other
    background: up to 120 s a load, or until the list's next read where the
    call ends first. A call that runs on unlisted for longer (one never
    given back, say) pauses it every other 120 s until `lease_s`, and no
    other model is loaded for background in all that time. The broker logs
    each load at most once a minute a brain, with the count since, and
    doesn't cap it, as with a brain's live calls.
    An ask's age and `max_wait_s` are its brain's own word too: they order
    the loads between brains, and `stay_s` keeps the turns.
  - After one call to a model that put another out, that other's backlog
    waits out `stay_s` before it is loaded again, even if the first has no
    more work.
  - A model named another way than the server lists it runs at a fraction
    of its speed. It has one batch of calls a turn, and each turn waits
    out `stay_s`, or its ask's `max_wait_s` where live calls leave no
    quiet. Its turn begins no stay, so the model it put out waits the same
    way to be loaded again, with nothing running meanwhile. In simulations
    it had a tenth of the calls it had under the right name, and the
    server sat idle a third of the time. Another brain's backlog on a
    rightly named model was not slowed.
  - A model that takes longer to load than its callers wait
    (`OB1_LLM_TIMEOUT`, 120 s unset) reads as one that doesn't load. Its
    callers give up, the broker backs it off and loads what it put out,
    and the load, finished too late, is put out in turn. In a simulation
    of two such models with 150 s loads, the brains had 47 and 24 calls in
    half an hour, against 415 and 131 with no rule. For scale: 1,670
    loads on one Mac (Ollama 0.33.3) took 4.6 s on average and 50 s at
    most. Raise the timeout above the load time.
  - Models that would all fit still load one per `stay_s`, since the broker
    can't see the server's memory. After a server unloaded three idle
    models, they came back with work waiting at 8, 68 and 136 s in a
    simulation.
  - While live calls overlap without a gap, no background load begins on
    that server, so a backlog on a model that isn't loaded waits them out.
  - Background calls longer than two minutes, running back to back on the
    loaded model, can hold off another model's load for as long as they
    keep coming: each drain is given up before the call ends. One long
    call delays the other model by its own length, or by up to four
    minutes where the drain was given up first.
  - A background slot a brain never gives back holds off every drain on
    that server until the broker takes it back at `lease_s` (900 s unset):
    the broker can't tell it from a long call, and never loads a model
    beside one. The loaded models' background goes on meanwhile, less the
    120 s of each drain tried.

  Measured on one Mac's Ollama 0.33.3 (SMD-3379 PR 3c-2). Each run below
  was made once. The Mac has 64 GiB, and Ollama keeps at most two models
  loaded there (`OLLAMA_MAX_LOADED_MODELS=2`) where three were in use:
  the embedder and the metadata model, which every capture calls
  (extraction calls the metadata model too), and a 22 GiB judge model,
  which the sleep's later passes call (here the subject sweep alone). One
  brain's background asked for the metadata model and the judge model at
  once, extraction with three workers and the sweep with its one. That
  took loading its notes in two parts: a backlog that is there when the
  sleep's period begins is extracted before the judge model's passes
  start, so it asks for one model at a time, and notes that arrive during
  those passes make it ask for both. Another brain, with no background of
  its own, took a live capture and a search every 30 s for 20 minutes,
  each timed to its answer (and from minute 12 a burst of 60 timed calls
  was made on each brain):

  | Run | Capture, median | 90th percentile | Over 60 s | Saved without a vector or tags | Backlogged brain: thoughts extracted | Its judge-model calls ended |
  |---|---|---|---|---|---|---|
  | `ps`, no backlog (6 minutes) | 3.3 s | 4.4 s | 0 of 12 | 0 | | |
  | no `ps` | 53 s | 99 s | 17 of 40 | 3 | 8 | 10 |
  | `ps` | 8.8 s | 65 s | 6 of 40 | 0 | 47 | 8 |
  | `ps`, the backlogged brain's `OB1_SLEEP_MAX_WAIT=600` | 4.1 s | 7.9 s | 0 of 40 | 0 | 97 | 2 |

  - **With `ps` and the wait unset, a live call still waits** when it
    arrives while the judge model runs a call and a model it needs isn't
    loaded: 16 of the 40 captures took over 30 s, 33 to 86 s. Fifteen
    waited out what was left of the judge model's call in hand (71 s a
    call on average there); the last waited behind a load of the judge
    model that waited 46 s for room.
  - **With the wait at 600 s** the judge model loaded twice, 607 and
    611 s after it was asked for, and one capture took over 30 s. The
    price is the backlogged brain's: its judge model ended 2 calls in the
    20 minutes, not 8. That run differed in another way too, not
    explained: after both of the judge model's loads the metadata model
    loaded next and fitted beside it, where in the run with `ps` and the
    wait unset the embedder always loaded next and the metadata model then
    waited for room. Whether the order or the memory free at those moments
    made the difference was not established, so the last row owes to that
    as well as to the wait.
  - Without `ps`, two of the 40 searches were answered by exact matches
    alone, the embedder not answering in time.

  Two brains backlogged at once, on the same Mac (SMD-3379 PR 3c-3 to
  3c-6). Each brain had the share `chat=1,embed=1` with no broker, or
  both were on the broker with `ps`. A run is 20 minutes. Except in the
  sixth bullet's runs, no live write reached either brain in a run's
  first 12 minutes, since a live write pauses its own brain's sleep. In
  those 12 minutes a probe sent each brain a search every 30 s, and sent
  the model server, from outside any brain and any broker, the metadata
  call a capture makes. A search not answered by its embedding in 120 s
  is answered by exact matches alone. From minute 12 a harness timed
  captures on both brains at once; in the sixth bullet's runs captures
  arrived throughout instead. The first four rows show one run each on
  this Mac's usual model server, which its other brains use too, on the
  build before a sleep's judge-model passes yielded to extraction
  (SMD-4495, the sleep's `yield:` line). The two on one model were made
  twice, the first pair disturbed, and the second is shown. The last
  four rows are the runs on two models made again on a model server of
  their own, on two builds: the last build before the yield (the first
  rows' build and one unrelated change) and the first build with it. The
  yield applies where the judge's model is not extraction's, as in these
  brains. Those four rows are the runs on a calm machine, as the fourth
  bullet says, and their broker cells give the range over four runs. No
  row shows a build with the yield on the usual server: the two broker
  runs of that kind are in the fourth bullet. Nor does a row show a run
  with captures arriving throughout: six of those are in the sixth
  bullet. The table is of the first 12 minutes, and its medians are of
  every call the probe sent:

  | Background asks for | Shares | Search, median | Metadata call, median | Judge model listed, of 720 s | Thoughts extracted, the two brains |
  |---|---|---|---|---|---|
  | one model, before the yield, usual server | fixed | 0.1 s | 3.2 s | not asked for | 68 |
  | one model, before the yield, usual server | broker | 0.1 s | 3.2 s | not asked for | 104 |
  | two models, before the yield, usual server | fixed | 46 of 48 not answered by their embedding | 3.2 s | 0 | 72 |
  | two models, before the yield, usual server | broker | 18.9 s | 15.0 s | 438 | 27 |
  | two models, before the yield, server of their own | fixed | 44 of 48 not answered by their embedding | 22 of 24 timed out | 673 | 4 |
  | two models, before the yield, server of their own | broker, four runs | 9.3 to 18.1 s | 9.0 to 21.8 s | 435 to 459 | 24 to 29 |
  | two models, with the yield, server of their own | fixed | 46 of 48 not answered by their embedding | 3.3 s | 0 | 83 |
  | two models, with the yield, server of their own | broker, four runs | 4.9 to 12.0 s | 4.8 to 11.8 s | 355 to 439 | 38 to 44 |

  - **On one model, fixed shares and the broker were alike.** Each
    brain's background held one of the server's three slots
    (`OLLAMA_NUM_PARALLEL=3`) and the probe's calls found another:
    beside both backlogs the metadata call took 3.2 s, and 1.9 s with no
    background at work. From minute 12 the captures paused both sleeps,
    which ended the thoughts they had in hand over the next minute:
    captures timed beside those took 2.8 to 7.0 s, and captures after
    them 2.3 to 3.7 s. Why the broker's brains extracted more was not
    established: the model server generated a fifth faster in that run
    than in the fixed-shares one, and between two fixed-shares runs on
    two models on that server, the table's and a later one, its speed
    differed by more. All of this held while no other caller asked for
    another model. In the first run under fixed shares a third brain on
    the server asked for the judge model after minute 12, and 24 of the
    next 32 searches waited 120 s and were answered by exact matches
    alone; in the first run on the broker no third brain asked.
  - **On two models on the usual server, fixed shares left the judge
    model and the embedder unloaded.** A share is per model, so both
    brains kept the metadata model busy while each also asked for the
    judge model. Ollama decided the judge model's load 21 s in and began
    it 19 minutes 30 s later, two minutes after the first capture's
    write, a warm-up's, had paused both sleeps for 20 s; what released
    it was not established. The embedder left Ollama's list as that load
    was decided, so every search sent in the rest of the 12 minutes
    waited 120 s and was answered by exact matches alone, and the timed
    captures began only after the judge model's load. The notes' own
    load before the run took three times as long as on the broker, and
    16 of each brain's 150 notes were saved without a vector or without
    tags.
  - **On two models the broker kept all three in turn, at a price.** The
    judge model loaded four times in the 12 minutes and every call the
    probe sent was answered, half the searches after 18.9 s or more: 18
    of 48 took over 30 s. Extraction did 27 thoughts where fixed shares
    did 72. From minute 12, four of 30 timed captures were saved without
    tags after 120 s, each sent seconds after the judge model was
    granted. The probe's metadata call is not a brain's: the broker
    never saw it, and it was itself a third caller asking for the
    metadata model every 30 s, so neither its 15.0 s nor its part in the
    other figures is a brain's own. The next two bullets have the
    two-model runs made again.
  - **With no capture arriving, on the broker the yield moved work from
    the judge model to extraction.** The yield makes a brain's
    consolidation and sweep calls wait while one of its own extraction
    calls is asked for or running, 60 s at most in one stretch unless
    `OB1_SLEEP_MAX_WAIT` says otherwise; it does not see another brain's
    extraction. To tell its effect from the rest, the two-model runs
    were made again on two builds one pull request apart, the one before
    the yield and the one with it. They ran on a model server no other
    caller used, with the background of this Mac's other brains stopped,
    and with no note going in until both sleeps' first period had ended
    and the model server had been idle for a minute. Fourteen runs were
    made and ten are called calm: the load average of the machine, which
    has 18 cores, had a median under 8 through their 12 minutes, a cut
    set after the sixth run with six runs' figures in view. Other work
    loaded the machine during the other four. Eight calm runs were on
    the broker, four a build, in pairs back to back, two pairs in each
    order:
    - Extraction ended 38 to 44 thoughts with the yield and 24 to 29
      before it, and the two brains' sweeps ended 6 calls of the judge
      model where they had ended 8, in every calm run. Of the 12 loads
      of the judge model the broker granted with the yield, after each
      run's first, 11 were asked for 9 to 60 s after the sweep's last
      call ended; before the yield all 14 were asked for at once.
      Consolidation had no pair to judge in these runs, so the pass that
      yielded is the sweep.
    - A search took 4.9 to 12.0 s at the median with the yield and 9.3
      to 18.1 s before it: less with the yield in each pair, by 2.6 to
      6.1 s, though the two ranges overlap. A tenth of a run's searches
      took longer than 66 to 88 s, on either build.
    - None of the probe's searches was answered by exact matches alone
      and none of its metadata calls failed, on either build. From
      minute 12 all 120 timed captures were saved with their vector and
      tags with the yield, and 114 of 120 before it.

    That gain is of runs that all began one way. A fifth run with the
    yield ended 25 thoughts in its 12 minutes, as runs before the yield
    did, with a search at 20.6 s at the median. Loading the notes is a
    live write, and in that run the pause cut off a call one brain's
    sweep had in hand. The brain asked for the judge model again the
    moment its sleep resumed, and the run's turns ran about two minutes
    out of step with the other four from there. Four minutes in it had
    ended 2 thoughts where they had ended 11 to 14, and ten minutes in
    25 where they had ended 28 to 31; the 12-minute mark then fell after
    one of its judge-model turns and one of their extraction turns.
    Other work also made the machine busy from the run's sixth minute (a
    load average of up to 15; hence not calm). The run was behind before
    that, and from minute 4 the brain whose call was cut off ended 8
    thoughts and the other 15. A capture's pause cuts off a call that
    has held its slot for over a minute, however short the pause, a
    sweep's or consolidation's no more than three times an hour: the
    sixth bullet has runs with captures arriving. A run before the yield
    under a load average of 26 to 88 had a search at 112.4 s at the
    median, 24 of 48 answered by exact matches alone and 12 of 24
    metadata calls timed out. Two earlier runs with the yield (PR 3c-4),
    on the usual server and a machine at a load average of 3 to 18, had
    searches at 51.2 and 22.4 s at the median, 12 and 4 of 48 answered
    by exact matches alone, and 17 and 40 thoughts where the run before
    the yield there had 27. Which condition made each of those figures
    is not shown. In those two earlier runs the 30 notes that go in
    before a run's 150 took six to nine times as long to load as they
    had before the yield. With no note going in before both sleeps'
    first period had ended, they loaded in 75 to 104 s, every note with
    its vector and tags, in all fourteen runs on either build.
  - **Under fixed shares on two models, with no capture arriving, one
    side went without in every run.** With the yield, on a calm machine,
    the metadata model was listed for all 720 s and the judge model for
    none: Ollama decided the judge model's load 20 s in and began it
    over 18 minutes later. Extraction ended 83 thoughts, the metadata
    call took 3.3 s, and the sweeps ended no call: each one's single
    call timed out after 15 minutes. Before the yield, on a calm
    machine, it was the other way: the judge model's load began 22 s
    after it was decided and the model was listed for 673 s, 22 of 24
    metadata calls timed out at 120 s, extraction ended 4 thoughts, and
    the notes' own load before the run took half as long again as with
    the yield, with 8 of each brain's 150 saved without a vector or
    without tags against 4. A second run of each, on a busy machine,
    went the same way. The embedder went unlisted either way, so 44 to
    46 of 48 searches were answered by exact matches alone. Counting two
    runs on the usual server, the table's third row and one with the
    yield (PR 3c-4): with the yield the metadata model kept the server
    in three runs of three, and before it the judge model did in two of
    three. In these runs the judge model's load began only at an instant
    with no call on the metadata model: both brains between calls and
    the probe's call not running. Before the yield such an instant came
    42 s into one run and 47 s into the other, the two brains, which
    hold the same notes, ending a thought within 11 ms of each other.
    With the yield it first came 16 minutes into one run; in the other
    none came until the first capture paused both sleeps, and the load
    began 19 minutes in. The two sleeps had resumed within 0.2 s of each
    other before the yield and 0.8 and 2.5 s apart with it, by the same
    code. Nothing shows the yield setting when such an instant comes,
    brains that hold different notes were not tried, and a brain taking
    captures calls the metadata model too.
  - **With captures arriving, most captures waited for a model.** Six
    more runs had a capture and a search reach each brain every 60 s
    through the run's 20 minutes, the second brain 30 s after the first.
    They were held as the calm runs above were: the two builds, a model
    server no other caller used, the background of this Mac's other
    brains stopped, and a calm machine at the start. The probe's
    searches and metadata call ran on beside the captures to the end. A
    capture with no background at work took 2.7 s at the median on the
    usual server. The figures are of the 20 minutes:
    - On the broker, two runs a build: a capture took 30.1 and 27.3 s at
      the median with the yield and 26.4 and 47.7 s before it, in each
      run a tenth took 93 s or more, and 157 of the 160 were saved with
      their vector and tags. By the code a live call passes its brain's
      shares and the broker at once; the wait was at the model server. A
      capture sent with the metadata model and the embedder listed took
      about 4 s at the median. One sent with the judge model listed
      alone, as over half were, took about a minute at the median: it
      waited until that model's call ended and the server changed
      models. The broker's lines also show live calls queued for the
      server's three slots 12 to 14 times a run, mostly embedding calls
      for an embedder not loaded, and 2 to 3 times beside extraction
      calls the broker had granted with a capture's own load of the
      metadata model.
    - The yield, on the broker: extraction ended 50 and 54 thoughts with
      it and 37 and 37 before it, and the sweeps got answers to 10 and
      12 calls against 12 and 14. With the yield the sweep no longer
      asked for the judge model as its call ended: none of 11 asks came
      then, where 11 of 12 had before the yield. Two runs a build do not
      size what extraction gained. One run with the yield was level with
      one before it at 12 minutes (28 and 28 thoughts), the two brains
      of a run differed by more than the builds did (43 and 11 in one
      run), and the probe's searches were no quicker, though those sent
      with the captures were (5.5 and 1.3 s at the median against 9.0
      and 12.6). Captures' pauses cut off 12 to 15 calls a run, nearly
      all of them extraction's, on either build.
    - Under fixed shares, one run a build, the run with the yield first
      in each pair of figures: both chat models were listed, the
      metadata model for 1,093 and 804 s of the 1,200 and the judge
      model for 232 and 381 s, though the sweeps got answers to only 1
      and 4 calls and had 6 and 4 cut off. The embedder was listed for
      108 and 48 s. So 13 and 16 of each run's 40 captures were saved
      without a vector, each after 120 s; a capture took 89.0 and 98.3 s
      at the median; and 24 and 34 of the probe's 80 searches were
      answered by exact matches alone (5 of its 320 on the broker).
      Extraction ended 125 and 97 thoughts.

    One rate of captures was tried, on a model server nothing else
    called, and under fixed shares one run a build was made. One model
    with captures arriving, and a server that keeps all three models
    loaded, were not tried.
  - **Fixed shares bound the slots a brain's background takes, not which
    models stay loaded.** Three models were in use here, the embedder
    with the two the background asked for, on a server that did not keep
    all three loaded: its limit was two, and it also put models out for
    memory, so a higher limit alone may not keep all three. Brains whose
    calls between them, live and background, use more models than the
    server keeps loaded belong on the broker with `ps`. The case for the
    broker is the live calls. Before any capture, under fixed shares 44
    to 46 of 48 searches were answered by exact matches alone, in six
    runs of six; on the broker no search was answered that way on a calm
    machine with a model server of its own, and up to 24 of 48 were on a
    busy machine or the usual server. Before any capture, fixed shares
    also let one chat model's work run and gave the other's nothing.
    Where the metadata model kept the server, in all three runs with the
    yield and one of three before it, the metadata call took 3.2 to 3.9
    s and extraction did about twice the broker's, with no judge-model
    work and nearly no search embedding; from minute 12 in those runs
    the harness could time no capture for five to eight minutes, in the
    three where that was read. Where the judge model kept it, in two
    runs before the yield, 22 of 24 metadata calls timed out. Nothing
    here shows which side a given pair of brains will get. With captures
    arriving, under fixed shares 24 and 34 of 80 searches were answered
    by exact matches alone and 13 and 16 of 40 captures were saved
    without a vector; on the broker 5 of 320 searches were, and 157 of
    160 captures were saved with their vector and tags. The broker's
    price against fixed shares is extraction: with captures arriving
    extraction on the broker ended 37 to 54 thoughts in the 20 minutes
    where under fixed shares it ended 125 and 97, though the broker's
    sweeps got answers to 10 to 14 calls where the sweeps under fixed
    shares got 1 and 4. Neither setup kept a capture quick: 26 to 48 s
    at the median on the broker, a tenth of a run's captures at 93 s or
    more, and 89 and 98 s under fixed shares, where a capture with no
    background at work takes 2.7 s. Not tried: a server that keeps all
    three models loaded, one model for both passes with captures
    arriving, and a raised `OB1_SLEEP_MAX_WAIT` with two brains. That
    setting cost live calls least in the runs above with one brain
    backlogged, before the yield; since the yield it also caps how long
    a brain's judge-model passes wait behind its own extraction, so
    raising it changes two things.

**A brain asks it through its coordinator** (SMD-3379 PR 3b), with
`OB1_SLOT_BROKER_URL` and `OB1_SLOT_BROKER_KEY` set in its `deploy/.env`: the
coordinator holds the brain's one connection, and its passes ask through it,
as does the api where `OB1_SLOT_RELAY_KEY` is set (below).
While the broker is away, a call waits a few seconds for it, then runs on the
brain's own share (`OB1_BACKGROUND_SLOTS`), counted at the broker once it is
back. The URL is `ws://host.containers.internal:<broker.port>/v1/slots`
(`host.docker.internal` under Docker Engine on Linux).

- **One coordinator per key.** A second coordinator on the same key — one run
  by hand from a checkout with the brain's environment, say — makes the
  broker log "two relays speak on its key at once", and each reconnect may
  count a call twice for a moment.
- **Where to look.** The coordinator's `slot relay:` lines say when the broker
  answers, is lost, or refused the key (a 401, naming `OB1_SLOT_BROKER_KEY`);
  the broker's log says each brain's connections, a socket ended for not
  answering, and a server over its slots.
- **The api's calls** (SMD-3379 PR 3b-2) join with `OB1_SLOT_RELAY_KEY` set
  in the same `deploy/.env` (16 printable ASCII characters or more, no
  spaces: `openssl rand -hex 32`), then `up -d api coordinator`. The api
  reads the key, and so does the coordinator, which hands it to no pass. The
  coordinator then listens at `coordinator:8096`, published nowhere. The api
  reaches it on the brain's `data` network, and the services on its `egress`
  network can reach the port too, so it refuses any socket without the key.
  The api asks it for every model call:
  - **A live call** (a capture's, a search's) is counted at the broker as it
    runs and never waits.
  - **A background call** (the vector mender's, a detached job's) waits its
    turn, as a pass's does.

  When the api's socket is lost (a link cut, a coordinator recreated), and
  at its start, its waiting calls wait 2 s for the next socket and are asked
  again there, then take the api's own share. Within those 2 s the api dials
  every tenth of a second, then every second, and counts its calls still
  running once a socket is back. A coordinator that stays keeps the api's
  running calls counted 5 s after its socket closes, for the next socket to
  take back. A recreated coordinator leaves them counted at the broker until
  the api's socket is back, so their slots aren't handed to another brain
  while they run. The broker keeps them 5 s from the old coordinator's
  close, so this holds for a recreate that brings the new one up within
  about 4 s. A slower one hands their slots on until the api is back, within
  a second of the new coordinator listening. With the key set and no
  coordinator listening, the api dials every second for 10 s, then every
  5 s. Without the key, only each server's `reserve` keeps room for live
  calls.
- **Checking it.** Preflight's `slot relay` row reads the key beside the
  coordinator's row: whether the coordinator listens for the api, and since
  when the broker has answered or been away. `brain_info`'s tasks say the
  same on the coordinator's line. The api's `background slots:` lines say
  when it reaches the coordinator, loses it, or is refused: a key that
  differs between the two (one of them recreated alone) is a 401, naming
  `OB1_SLOT_RELAY_KEY`.

The broker is a compose project of its own, `ob1-federated`
(`deploy/federated/`), as the edge is. It joins no brain's network: a brain's
container reaches it at the host alias, as it reaches the host's Ollama, and
its port is published only where that alias lands (below).

```bash
cp deploy/federated/federation.example.yaml deploy/federated/federation.local.yaml   # ignored by git
bun deploy/federated/federated.ts key --brain stable    # a key, shown once (stable's deploy/.env: OB1_SLOT_BROKER_KEY), and its registry line
# deploy/federated/federation.local.yaml: the shared servers (their bases, slots, reserve), each brain's key hash
bun --no-env-file deploy/federated/federated.ts check   # the registry, the runtime, the port; starts nothing
bun --no-env-file deploy/federated/federated.ts up
bun --no-env-file deploy/federated/federated.ts down
```

- **The registry holds each brain's key hash, never the key.** The broker
  reads the registry as an unprivileged user, so it must be readable by
  others (`chmod 644`), and so must `broker.ts`. `federated.ts` refuses
  either otherwise.
- **`slots` is the server's parallel setting.** For Ollama this is
  `OLLAMA_NUM_PARALLEL`, which applies per model, so the broker counts each
  model on the server apart. A server whose slots are its own whatever the
  model, such as a decide tier answering one call at a time, takes
  `per_model: false`, and its slots are counted together. `reserve` (1 unless
  set) is kept for live calls, but background keeps at least one slot, so with
  `slots: 1` background and live share it.
- **`ps` is where the server lists its loaded models**, read by the broker's
  own container: `http://host.containers.internal:11434/api/ps` for the
  host's Ollama (`host.docker.internal` under Docker Engine on Linux).
  Optional, and for a `per_model` server only.
  - **It is the broker that dials it,** from inside its container, so
    write the address a brain reaches the server by, not the host's own
    `127.0.0.1`. `check` and `up` warn about a loopback address, a host
    that is none of the server's `bases`, a `ps` that is one of the bases,
    and a path that isn't `/api/ps`.
  - **Under podman machine** an Ollama listening on the host's loopback
    answers at `host.containers.internal`. **Under Docker Engine on Linux**
    Ollama must listen on the bridge's address (see "Local models"), and a
    firewall must let the `ob1-federated` network reach its port. `up`
    doesn't test this: the broker's log says within seconds whether the
    list read.
  - **What it must answer:** a 200 with `{"models": [{"name": …}, …]}`,
    each entry a `name` or a `model`, as Ollama's `/api/ps` does. Ollama's
    `/api/tags` has the same shape and lists every model on disk, which
    would make every model look loaded.
  - **The rule takes the list to name a model only once it has loaded.**
    Ollama 0.33.3 does (probed, SMD-3379 PR 3c-2): over 187 loads on one
    Mac, read every 15 ms, the list first named the model within 0.7 s of
    Ollama logging `loaded runners`, 13 ms after at the median, and never
    while it loaded. A model put out for another is gone from the list as
    the other begins to load, so the list can be empty for a whole load.
    The broker doesn't take that for a server with nothing loaded: it
    grants background to no other model while a load it counts is under
    way, and begins no other load even once that load is past its 120 s
    bound. A load by a caller it doesn't count (a brain not keyed to it,
    another client of the server) does read that way while the list is
    empty. None of 254,000 reads during loads and evictions failed; the
    slowest took 0.7 s, while a 22 GiB model was put out, inside the
    broker's 2 s limit on a read. A server that lists a model from the
    start of its load ends the hold on the others early, counts `stay_s`
    from the load's start, and has its failed loads go unpaced. A server
    that doesn't answer during a load reads as unreadable: past 10 s the
    rule is off until the load ends.
  - The broker reads it every 3 s, and every second while a model loads.
    Unreadable for 10 s, the server has no residency rule until it reads
    again. The log says `its loaded models could not be read (<why>): no
    residency rule there until they can` when that begins and each hour
    it lasts. The reasons are `no answer`, `no answer in 2 s`, `HTTP
    <status>`, `a redirect, not followed`, `a list over 1 MiB` and `not a
    list of models`.
  - A model's name is matched as Ollama lists it: lower-cased, with
    `:latest` where a brain names no tag. Where the two spellings differ
    the log gives both: `ollama/Foo (foo:latest)`.
- **`stay_s` is how long a model that background loaded stays** before
  background loads another on that server (60 unset, 0 to 86400, fractions
  allowed, with `ps` only), busy or idle. 0 means no stay. A turn costs a
  load, so set it to several times the slowest model's load time. A
  brain's `max_wait_s` decides when its own ask is due. `stay_s` is the
  host's, so one brain asking with a small `max_wait_s` can't shorten
  another brain's turn. A live call's load doesn't count: it is never held
  back, and begins no stay.
- **`max_wait_s` is each brain's own,** not the registry's: the sleep
  scheduler's `OB1_SLEEP_MAX_WAIT` (60 s unset; the api's background calls
  use 60). On a server with `ps` it is how long that brain's background
  ask for a model that isn't loaded waits before the broker drains for
  it. To keep one brain's background from putting out models another
  brain's live calls use, raise the first brain's `OB1_SLEEP_MAX_WAIT`: its
  sleep's loads then wait until the server has had no background call for
  5 s and no live call for two minutes, or until the ask is that old.
  Then they wait for a moment with no live call running, and for the
  running background calls to end: 607 and 611 s in the run at 600 s
  under "Measured" above, which also says what it cost that brain. While
  live calls overlap without a gap they don't go at all. That brain's
  board-sync and api background still ask with 60 s. The setting also
  orders that brain's own passes: see `OB1_SLEEP_MAX_WAIT` under the
  sleep's settings. No registry setting protects a model that only live
  calls loaded, beyond the two-minute quiet.
- **`bases` lists every base URL a brain reaches the server by**, such as
  `http://host.containers.internal:11434/v1` (`host.docker.internal` for a
  brain under Docker Engine on Linux). A call to any other base isn't
  brokered: it runs on the brain's own share, unsaid.
- **Two runtimes are measured, a shape each** (SMD-3379 PR 3b-3a):
  - **podman machine (macOS, rootful):** a container dials
    `host.containers.internal:<port>`, which reaches the host's loopback, so
    the port is published on `127.0.0.1`.
  - **Docker Engine on Linux (rootful):** a container dials
    `host.docker.internal:<port>`, the default bridge's gateway, which a
    loopback port doesn't answer (Docker documents a port published on
    `127.0.0.1` as reached from the host alone). So the port is published on
    that gateway address, read from Docker at each `check` and `up`. The host
    and its containers reach it, and so can a machine beside the host that
    routes the bridge's subnet through it (Docker's own caveat), so the brain
    keys are the guard there: an unknown key is refused before any upgrade.
    `up` then has a container on the default bridge dial the broker at the
    alias, and fails naming why where none answers: a firewall dropping the
    bridge's traffic to the host, a daemon whose `host-gateway-ip` isn't the
    bridge's gateway, or an alias that resolves to IPv6 first. A brain dials
    from its own network, which a firewall may treat apart (a rule for
    `docker0` alone), so allow the brains' bridges too. CI measures this
    shape: the stack's own coordinator container is granted a slot there. A
    daemon of another host (a `DOCKER_HOST` or a Docker context pointing
    elsewhere) is refused: it names another host, or its gateway is no address
    of this host's. So is `federated.ts` run in a container. A daemon
    restarted with another bridge address leaves the broker's old address
    unbound: run `up` again. Where podman is installed beside Docker, pass
    `--runtime docker` to each command: `federated.ts` takes podman first.

  `federated.ts` refuses any other runtime: Docker Desktop, rootless podman
  or Docker, podman on Linux.
- **The broker keeps nothing across a restart.** A brain re-registers the
  slots it holds when it reconnects. For `warm_s` (10 unless set) after a
  start, background calls wait while that happens.
- **A registry change, a brain removed or a key rotated** is an edit and
  another `up`, which recreates the broker: every brain's slots are dropped and
  re-registered within `warm_s`. A brain no longer listed is refused at its
  next connection.
- **Is it working:** `curl -s 127.0.0.1:8095/health` answers `ok`, and the
  broker's log (`bun --no-env-file deploy/federated/federated.ts logs`) says
  each brain's connections, and any server over its slots, at most once a
  minute. `logs` shows each line's time. For a server with `ps`, the start
  line says where its loaded models are to be read, and the broker says
  `its loaded models read (N loaded): the residency rule is on` once they
  read (`read again` after a failure, the broker starting before the model
  server included). It says each load at most once a minute a brain:
  - `not loaded, and brain <name>'s ask is N s old` as a drain begins that
    has running background to wait for;
  - `not loaded, and granted to brain <name> after N s` as background's
    load is granted. A wait behind another model's turn shows only here,
    in the N;
  - `brain <name>'s live call to a model not loaded` for a live call;
  - `re-registers a call to a model not loaded` for one a brain says it
    already holds.

  Once a minute a server it says `given up` for a drain not done in 120 s,
  with the brain and model of the oldest call it waited on, and `listed
  now, and under the residency rule again`. A line said once a minute
  names one model. The next time it is said, a minute or more later, it
  counts the ones it left unsaid (`and N more since the last said`).
  Three lines are worth a look:
  - `loads of it have ended and the server's loaded models never named
    it`: the model's name in a brain's settings differs from the server's,
    or the server doesn't know the model. The line names any model the
    server lists that no brain asks for. Until the name is fixed each call
    to it waits its turn as a load, so the line, said at the model's third
    load, can take several minutes to appear.
  - `left out of the residency rule 120 s`: a load waited two minutes on a
    model that calls kept busy, or a call to it was never given back.
  - `a model that does not load`: its load ended with a model that a brain
    was using gone from the list, named in the line, and itself never
    listed. The server may lack the memory for it. A call never given
    back, taken back at `lease_s`, can print it too, where idle models
    unloaded meanwhile.

## What is reachable from where

Compose binds an address-less `"8000:8000"` to `0.0.0.0`, every interface, so the
first stack Daemonic Brain ran on (podman on macOS) offered the database
superuser and the MCP server to the whole LAN on a password and a key over plain
HTTP. Since SMD-1844 every published port names its address, the default is
loopback, and the database and Ollama are not published at all. `compose …` in
this section stands for `podman compose -f deploy/compose.yaml …` (or `docker
compose`) from the repo root, with whatever `-f` files the stack was started
with.

Inside the stack, each service is on the networks it needs and no other
(SMD-2583; the ADR's "Two networks", `docs/operator-surface-tiers.md`), and
nothing is on compose's default network:
- `mesh`, internal: the proxy, the MCP server, the REST core, the
  authorization server and the observability profile's collector, each called
  by its `*.ob1.internal` name. No other project joins it: a canary runs on
  networks of its own (SMD-2874).
- `data`, internal: Postgres, and only what connects to it — the migrator,
  the two servers, board-sync, the workers, the sleep scheduler, the import
  runner and its role's one-shot, and the observability profile's exporter
  and its role's one-shot. No other project joins it.
- `egress`, outward: whatever calls a model provider or a vendor (the two
  servers, board-sync, the workers, the sleep scheduler, the import runner,
  n8n), and the stack's
  own Ollama and Jev, which fetch their weights there and are called there by
  name.
- `auth-egress`, outward: the authorization server's alone.
- `front`, internal: the forwarder, the break-glass listener and the proxy
  alone, where each reaches the proxy as `proxy.ob1.internal`.
- `runs`, internal: the REST core and n8n alone, for run calls. The REST
  core's run listener answers there alone, as `run.ob1.internal:8001`, and
  its main listener refuses run calls, so a run call is n8n's (SMD-5670).
- `telemetry`, internal: the observability profile's collector and its
  Postgres exporter alone, where the collector scrapes it as
  `pg-exporter.ob1.internal` (SMD-1849 PR 3b).
- `edge`, outward: the forwarder's and the break-glass listener's alone,
  where their ports are published. The proxy is on internal networks alone (`front` and `mesh`),
  so a name it looks up that nothing holds is never asked of the host's
  resolvers.

An internal network has no route out, and a container on internal networks
alone publishes no port, so `compose.host-ports.yaml` gives Postgres one more
network of its own, `postgres-port`, for its loopback port, and
`compose.grafana-port.yaml` the observability profile's Grafana one,
`grafana-port`; each reaches out.

| Service | On the stack's networks | On the host | From another machine |
| --- | --- | --- | --- |
| `forwarder` | Listens on 8000, on `edge`, and dials the proxy alone, as `proxy.ob1.internal` on `front`, at an address on `front` and no other; it opens each connection with the PROXY protocol's line naming the client (SMD-2583) | `127.0.0.1:${SERVER_PORT:-8000}` — the stack's only published port but the break-glass port under the `auth` profile and n8n's under `--profile orchestration`; the MCP server is `/mcp` on it ("One origin" below) | Through a TLS proxy or tunnel. One on this host dials `127.0.0.1` and needs no knob; only a proxy on another machine needs `SERVER_BIND=0.0.0.0` in `deploy/.env`, and then the key rides every request in clear until the proxy |
| `breakglass` (`--profile auth`) | Listens on 8001, on `edge`, and dials the proxy's `breakglass` entrypoint alone, `proxy.ob1.internal:8001` on `front`, as the forwarder dials `web` — the forwarder's script, `--port 8001`. That entrypoint routes `/dashboard` alone, marked `X-OB1-Listener: breakglass`, which the `web` entrypoint deletes from every request on the origin (SMD-3307) | `127.0.0.1:${BREAKGLASS_PORT:-8001}`, a literal loopback with no `_BIND` knob: the operator GUI's key sign-in while the stack is configured, the authorization server up or down (`dashboard/README.md`, "Signing in") | Never: no tunnel or proxy points at it, and the operator signs in on the brain's machine |
| `proxy` | `proxy.ob1.internal:8000` on `front`, which the forwarder dials, and `proxy:8000` on `mesh`; its break-glass entrypoint listens on 8001 on both, which the break-glass listener dials on `front` (the mesh's servers reach it too, as they reach the GUI itself); it dials every backend on the `mesh` network, by a name resolved with no search domains: the MCP server (`mcp`) as `mcp.ob1.internal:8000`, the operator GUI (`app`) as `app.ob1.internal:8000`, `auth.ob1.internal:3000`, and — with `compose.api-public.yaml` named — `api.ob1.internal:8000`, and with `compose.grafana-public.yaml` `lgtm.ob1.internal:3000` | Nothing of its own: the forwarder's port, and under the `auth` profile the break-glass port | Through the forwarder, or on this machine the break-glass listener |
| `mcp` | `mcp.ob1.internal:8000` on the `mesh` network alone — the proxy. It dials the REST core as `api.ob1.internal:8000` and, on a stack configured with the authorization server, `auth.ob1.internal:3000` to trade a token, both on the mesh: no Postgres, no model provider, nothing outward (SMD-2287) | Nothing of its own: `/mcp`, `/health` and the protected-resource document on the proxy's port | Through the proxy |
| `app` | `app.ob1.internal:8000` on the `mesh` network alone — the proxy. It dials the REST core as `api.ob1.internal:8000` with each visitor's own key: no Postgres, no model provider, nothing outward (SMD-2280) | Nothing of its own: `/dashboard` on the proxy's port, and under the `auth` profile on the break-glass port. With `OB1_PUBLIC_ORIGIN` set, sign-in through the proxy works at that origin only, not here, nor through the edge proxy's host for the brain | Through the proxy; behind TLS, set `OB1_PUBLIC_ORIGIN`, or its sign-in form is refused, its origin not the one the GUI reads (`dashboard/README.md`, "The origin") |
| `api` | `api.ob1.internal:8000` on the `mesh` network, and `api:8000` on `data` and `egress`, which every container there can reach — a key is still required for anything but `/health` and `/openapi.json`. Its run listener, `run.ob1.internal:8001`, is on `runs` alone, where n8n makes run calls; the main listener refuses them (SMD-5670). It dials `postgres:5432` and the model provider as the server does | Nothing of its own: `/api` on the proxy's port, only with `compose.api-public.yaml` named ("The REST core" below) | Through the proxy, as the server, when `/api` is on |
| `postgres` | `postgres:5432` on `data` alone — the migrator, the REST core, the coordinator's passes and the import runner; from `egress` the name does not resolve and its address does not answer (CI's "Postgres answers on the data network alone") | Nothing. `compose exec postgres psql -U postgres openbrain` for psql, `compose exec -T postgres pg_dump -U postgres openbrain > dump.sql` for a backup. A tool run from a checkout (`db/reembed.ts`, `db/extract-entities.ts`, `db/consolidate.ts`, the evals) adds `-f deploy/compose.host-ports.yaml`, which publishes it on `127.0.0.1:${POSTGRES_PORT:-5432}` — choose that when the stack comes up: adding or dropping the file later recreates `postgres` and, through `depends_on`, `api` | Never. `POSTGRES_BIND` exists for a firewalled host you have looked at; it is the superuser on the whole brain |
| `ollama` (`--profile local-models`) | `ollama:11434` on `egress` — the server and `ollama-pull` | Nothing. `compose exec ollama ollama pull <model>`; the host-ports file publishes it on `127.0.0.1:${OLLAMA_PORT:-11434}` for an eval run from a checkout | Not intended; an unauthenticated model API |
| `jev` (`--profile jev`) | `jev:8020` on `egress` — the server's preflight, and a spike run in a container | Nothing. The host-ports file publishes it on `127.0.0.1:${JEV_PORT:-8020}` for a spike run from a checkout (`OB1_JEV_BASE_URL=http://127.0.0.1:8020`) | Not intended; an unauthenticated model API, as Ollama's is |
| `coordinator` | Listens on nothing by default; its passes (`OB1_PASSES`: board-sync, the workers, the sleep scheduler) dial `postgres:5432` on `data`, and the model provider and Linear's API on `egress`. With `OB1_SLOT_RELAY_KEY` set it listens at `coordinator:8096` for the api's slot asks, and with `OB1_DISPATCH_KEY` set, and the two keys it wants beside it, at `coordinator:8097` for the REST core's requests to start a plugin workflow's run (SMD-5504), each on `data` and `egress` and each refused without its key; the dispatch dials `n8n:5678` on `egress` and the api's `/v1/run-end` | Nothing | Nothing |
| `n8n` (`--profile orchestration`) | `n8n:5678` on `egress`, which nothing in the stack dials but the coordinator's dispatch, where `OB1_DISPATCH_KEY` is set (SMD-5504); n8n dials `orchestration-runner:8090` and the vendors its workflows name, and its brain calls go to the REST core as `api:8000` (SMD-2295), all on `egress`. A run's calls go to the REST core's run listener, `run.ob1.internal:8001`, on `runs`, which it and the REST core alone join (SMD-5670). Not the mesh, where every backend the proxy reaches is (a tier of another project joined it, its server `server` too, from SMD-2294 to SMD-2874) | `127.0.0.1:${N8N_PORT:-5678}`: the editor, the public API (`/api/v1`), webhooks (`/webhook/…`) and MCP endpoints (`/mcp/…`), behind the owner's password and the keys provisioning stores | Through a TLS proxy, as the server. `N8N_BIND=0.0.0.0` only for a proxy on another machine, and then its keys ride every request in clear until the proxy |
| `orchestration-runner` (`--profile orchestration`) | `orchestration-runner:8090` on `egress`, which n8n's import templates dial with `OB1_RUNNER_KEY`; it dials `postgres:5432` on `data` as its own role, `ob1_orchestration_runner`, and the model provider, and for a live-API emitter the hosts its pipeline names. Its emitters dial nothing (SMD-2289) | Nothing | Nothing |
| `lgtm` (`--profile observability`) | `lgtm.ob1.internal` on the `mesh` network: the MCP server and the REST core send their OTLP to `:4318` there, and with `compose.grafana-public.yaml` the proxy dials its Grafana at `:3000` for `/grafana`. On the internal `telemetry` network its collector scrapes `pg-exporter` every 30 s. Its Prometheus, Tempo, Loki and Pyroscope listen on its own loopback. It dials nothing else by itself — a data source its admin adds reaches any name on `mesh` or `telemetry` ("The observability profile" below) — and shares no network with Postgres or the model providers | Nothing by default. `compose.grafana-port.yaml` publishes its Grafana on `${GRAFANA_BIND:-127.0.0.1}:${GRAFANA_PORT:-3000}`, an origin of its own; `compose.grafana-public.yaml` routes `/grafana` on the proxy's port | Grafana's own sign-in, anonymous access off: through a TLS proxy to the loopback port (`GRAFANA_ORIGIN` its https origin), or at `/grafana` with `compose.grafana-public.yaml`, which shares the stack's origin ("The observability profile" below) |
| `pg-exporter` (`--profile observability`) | `pg-exporter.ob1.internal:9187` on the internal `telemetry` network, where lgtm's collector scrapes it at `/cgi-bin/metrics`, the one path that answers; nothing on `data` reaches that port, and the exporter itself listens on the container's loopback (SMD-3023). It dials `postgres:5432` on `data` as `ob1_monitor` (a member of `pg_monitor` alone). It shares no network with the model providers or the mesh | Nothing | Nothing |
| `auth` (`--profile auth`) | `auth.ob1.internal:3000` on the `mesh` network, which the proxy dials for `/auth` and the discovery paths ("One origin" below), and the MCP server for its `/healthz` probe (SMD-2382); its admin listener, `auth.ob1.internal:3001`, which the operator GUI's page of grants dials and no proxy rule routes to (SMD-3307 PR 3), and which the MCP server asks of ended grants, once a minute while a listen stream names one (SMD-4493); it dials client metadata documents outward on `auth-egress`, its own, through its fetch guard. It shares no network with Postgres, Ollama, Jev, n8n or the workers, and holds no Postgres credential | Nothing of its own: `/auth` and the discovery paths on the proxy's port. `compose exec auth …` for the backup below | Through the proxy, as the server |

A canary stood beside this
stack (`deploy/canary.sh`, "A canary beside the stack" below) is this file
again under the project `open-brain-canary`: the same rows on its own networks,
its forwarder on a loopback port of its own (SMD-2874). It joins none of this
stack's networks.

`docker compose -f deploy/compose.yaml config` renders each mapping with
`host_ip: 127.0.0.1`, and `scripts/check-consistency.ts` check 13 parses
every `compose*.yaml` under `deploy/` and refuses a mapping that drops the
address, a service that reaches outside the file (`extends`, `include`) or onto
the host without a port (`network_mode`), and holds an inventory of which
service publishes from which file — the forwarder and the profile's n8n from
`compose.yaml`, the database, Ollama and Jev from the host-ports file and Grafana from `compose.grafana-port.yaml` — so a new published port is
named there deliberately, with its row in the table above; the "Full stack, no
Supabase" CI job reads the rendered config the same way.

On podman machine and Docker Desktop the listener you can see is the VM's
proxy (`gvproxy`, `vpnkit`), not the container, so the check is on the Mac:

```bash
lsof -nP -iTCP -sTCP:LISTEN | grep -E ":(5432|8000|11434) "
```

(with your `SERVER_PORT` from `deploy/.env` in place of 8000 if you set one —
the shell does not read that file; and the trailing space anchors the port,
since without it a Supabase CLI stack on 54321 and 54322 matches `5432` and
reads as the database leaking)

shows `127.0.0.1:<port>` for the forwarder, and for 5432 nothing without the
host-ports file and `127.0.0.1:5432` with it; a line on 11434 is a
host-installed Ollama (SETUP.md's macOS path), not the stack's — `127.0.0.1` is
its own default and enough, since `host.containers.internal` reaches the host's
loopback from the VM (measured); `*:11434` there means someone set
`OLLAMA_HOST=0.0.0.0` and an unauthenticated model API is on the LAN. `ss`
inside the VM does not answer the
question. Measured on podman 5 (libkrun machine, macOS): gvproxy
honours the address — with `SERVER_BIND=0.0.0.0` it listens on `*:8000` and a
connection to the Mac's LAN address succeeds; with the default it listens on
`127.0.0.1:8000` and the same connection gets nothing. "Nothing" is a timeout,
not a refusal, when the macOS application firewall's stealth mode is on (it
drops a probe of a closed port), so read `lsof`, not the error's wording.

## One origin: the proxy and its paths

The stack's one origin is the `proxy` service (Traefik, pinned by digest), behind
the one port the stack publishes for its clients (the forwarder's, below), and each service is a
path on it rather than a port of its own (SMD-1846). The
paths today:

| Path | Answered by |
| --- | --- |
| `/auth` and everything under it, `/.well-known/oauth-authorization-server/auth`, `/.well-known/openid-configuration/auth`, the bare `/.well-known/oauth-authorization-server` | `auth` (`--profile auth`), as `auth.ob1.internal` on the `mesh` network — the issuer, sign-in, registration and the three discovery documents outside the issuer's path (the bare one is the only one Claude Code reads). Only while it answers: with the profile off, the server stopped or still starting, the proxy's own bodiless 404, so an origin without it says "no OAuth here" as before. Its own answers pass through untouched, the registration cap's 503 and `Retry-After` included |
| `/api` and everything under it | the proxy's bodiless 404 by default. With `compose.api-public.yaml` named (below), `api` — the REST core, as `api.ob1.internal` on the `mesh` network — with `/api` stripped: `/api/v1/stats` reaches it as `/v1/stats`, and the links it answers carry `/api` back. The one exception is the next row's path |
| `/api/v1/run-input` and everything under it | the proxy's bodiless 404, whether `compose.api-public.yaml` is named or not: its router leaves this path out. It is the fetch of a run's input, which the REST core serves inside the stack only (SMD-5497; the route is SMD-5501's) |
| `/hooks` and everything under it | the proxy's bodiless 404 by default. With `compose.hooks-public.yaml` named ("Plugins' webhooks" below), `api` — the REST core — path kept: `/hooks/<plugin>/<name>` is a plugin's inbound webhook, served only for a plugin `OB1_HOOKS` names (SMD-2310) |
| `/mcp` and everything under it | `mcp` — the MCP server built on the REST core (SMD-2287), as `mcp.ob1.internal` on the `mesh` network: the MCP endpoint (POST), `GET /mcp/health`, `/mcp/worker-status`, `/mcp/jobs/<id>`; `GET /mcp` is its 405. Every tool is a call on the REST core, the caller's key beside this server's own forward key |
| `/dashboard` and everything under it | `app` — the operator GUI (SMD-2280), as `app.ob1.internal` on the `mesh` network, path kept: sign in with a read or write access key, then the brain's counts and newest thoughts, every thought a page at a time by its filters, search by meaning or by exact text, what changed, supersession proposals, settled parts, the worker queue and the query log, its status (`brain_info`), any thought and an enabled plugin's pages, each read from the REST core under that key. Key sign-in is off here while `COMPOSE_PROFILES` names `auth`, and on only at the break-glass port (`dashboard/README.md`). While `app` is stopped or starting, the proxy's own 502 |
| `/grafana` and everything under it | the proxy's bodiless 404 by default. With `compose.grafana-public.yaml` named ("The observability profile" below), `lgtm` (`--profile observability`), as `lgtm.ob1.internal` on the `mesh` network — its Grafana, serving from `/grafana`, path kept, behind its own sign-in. With the profile off, or the container stopped or still starting, the proxy's bodiless 404 too, and so is a 502 of Grafana's own (a data source it cannot reach) |
| every path starting with `/canary` or `/working`, in any letter case | the proxy's own 404 (SMD-2874: a canary or a working tier is a brain of its own on its own port, and this stack routes none; from SMD-2294 to v2.0.0 a tier answered at `/canary/mcp` here, deprecated by SMD-3057 for a release before it went). No router matches them, so a client still given a tier's URL here reaches nothing; until v2.0.0 `tier-off` kept them off the legacy route, and went with it (SMD-2532) |
| `GET`/`HEAD`/`OPTIONS /health` | `mcp` — liveness for a GET-only probe at the origin root: `ok`, or the brain's record with a read key; OPTIONS for a browser's CORS preflight |
| `/.well-known/oauth-protected-resource/mcp` | `mcp` — the MCP server's protected-resource document while it advertises OAuth: the `auth` profile on, the request at the origin's `Host`, and the authorization server answering the server's probe on the mesh. Otherwise the server's 404, and a server that is down is the proxy's 404, never a 502 (SMD-2382). A claude.ai connector at `https://host/mcp` asks this at the origin root before it uses its key, and proceeds on the key only on a 404 (SMD-1246) |
| `/register`, `/authorize`, `/token` | the proxy's bodiless 404: where an MCP client that found the document but no authorization-server metadata would register and sign in, at the issuer's root. A router of its own since SMD-2382, when the legacy route would have handed the POST to the MCP server. The authorization server's own are under `/auth` |
| `/.well-known` and everything else under it | the proxy: a 404. It carries none of the server's CORS headers; the MCP SDK's discovery reads a CORS failure as a 404 and goes on |
| anything else | the proxy's own 404 (body `404 page not found`), the origin root included: `POST /?key=…`, `GET /`, `/worker-status`, `/jobs/<id>`. Until v2.0.0 the **legacy** route sent these to `server`, which nothing here routes to now, so every client configured before SMD-1846 kept working, each answer deprecated (SMD-2306); SMD-2532 removed it. A client given the root moves to `/mcp` ("Moving a client to /mcp" below) |

Every backend is dialled by its name on the `mesh` network — the MCP server as
`mcp.ob1.internal`, never `mcp`, because compose gives every container its service
name on each network it joins, and a tier's container on this mesh was a
`server` too (SMD-2294). A name nothing on the networks holds — a tier that
is not up, the authorization server with its profile off, this stack's own
server while it is stopped or recreated — stays in the stack: the proxy is
on internal networks alone, `front` and `mesh`, and an internal network
forwards no name it does not hold to the host's resolvers (measured on podman
6; CI's "The proxy asks nothing outside the stack…" holds it on Docker). So a
resolver that answers `*.ob1.internal` itself (a split-horizon DNS serving
`.internal`, a hostile network's) is never asked (SMD-2583).

A container on internal networks alone publishes no port, so the port is the
**forwarder**'s: a small TCP forwarder on `edge` and `front`, its script
inline in `compose.yaml` (`x-forwarder`, which `deploy/forwarder.ts` holds and
check 28 holds the two equal). It terminates nothing and reads nothing:
per connection it looks the proxy up as `proxy.ob1.internal.` and dials it
only at an address on `front` — the interface no default route leaves by —
since its own lookup reaches the host's resolvers while the proxy is down: a
resolver answering that name gets nothing, and the forwarder logs that it
refused. It opens each connection with the PROXY protocol's line naming the
client, which the proxy trusts from the private ranges, so the access log and
`X-Forwarded-For` name each client rather than the forwarder (and what may write
that line other than the forwarder is under "Abuse limits" below).

The path reaches the server as it came, prefix and all: the server answers POST
at every path and `/health` under any prefix, so `/mcp` needs no setting there.
The routes are `x-proxy-routes` at the top of `compose.yaml`, which compose
hands the proxy as an inline config (`routes.yaml` in the directory Traefik's
file provider reads), so a release's `compose.yaml` carries them and there is no
second file to fetch; an overlay may add a file beside it, as
`compose.api-public.yaml` does. Such a file is a `ROUTE_FILES` entry with its
table built in `scripts/check-consistency.ts` (check 28); no compose
file defines a config that is not a route table (SMD-2658) but compose.yaml's
forwarder script and the observability profile's dashboard and its provider
(check 28's `BASE_CONFIGS`, check 37). Every overlay is
an `OVERLAYS` entry there, naming the keys it sets on each service, and a
combination in CI's "The proxy loads only the held route tables", whose
`declared()` names the paths it may change in a render: that step holds each
combination equal to `compose.yaml` alone but for those paths, the proxy and
the configs, so an overlay cannot add an alias, a service or a namespace beside
what it says it does (SMD-2685). The same text is a label on the proxy, so
an `up` after a route changed recreates it: compose does not recreate a
container for a changed inline config alone (docker/compose#11900, measured on
5.5).

**Upgrading a stack, and what a connected client sees of it** (SMD-4347). The
MCP server holds the listen stream of each connected client that asks for
one, as Claude Code does, and a stream's end is what has a client list its
tools again. Claude Code asks for its stream again 6, 8 and 12 seconds after
the end and then stops asking (measured): an MCP server that is back, with
the REST core serving behind it, inside those seconds is listed again with
no reconnect, and one that is not leaves the session with the list it had,
its calls still served, for as long as one was watched (160 seconds at the
most); a new session lists afresh. So the schema is migrated first, and the
servers are replaced once it is ready.

What follows is for an upgrade between two releases that each have `api`,
`mcp` and `coordinator`. The paragraphs after it are each for one past
change, to a stack from before one of those services, and each keeps its own
commands: such a stack's MCP server holds no stream, and what reads and
writes its database goes by other names. The upgrade onto the first release
whose MCP server holds streams is as upgrades were for a connected session:
it holds no stream on the old server, and keeps the list it had until it
next connects.

What it costs: everything the REST core serves fails from the REST core's
stop, in the second command, until the last command has it back. That is
tool calls, the GUI, and `/api` and webhook deliveries where their overlays
are on, for the length of the migration. The second command can itself take
up to 120 seconds where the coordinator is in a pass, which is what compose
gives it to end one; the REST core is stopped after it. The last command
also takes `/mcp` away for the seconds between the MCP server's stop and its
start, and recreates the GUI, which signs its visitors out. One command, `up
-d --build`, upgrades the stack too, with calls failing as long, and takes
the MCP server away for the whole of the migration: with a migration of 20
seconds it was away 23, Claude Code's three attempts were each answered 502,
and the session kept the list it had (measured once, in SMD-4347's PR 2b-1,
on a server the suite's switch had hold streams, and not run again since
the server holds them by itself: `docs/mcp-client-refresh.md`).

Before the commands:

- **A backup, where a way back is wanted.** This page gives no way back from
  a migration that fails part of the way (step 3), and describes no restore.
  `deploy/backup.sh run` takes a checked one ("Backups"). By hand, the
  `postgres` row of "What is reachable from where" has a dump's command:
  write it outside the checkout, to a new name, under `umask 077`, with the
  stack's `-p` and env file, and check its exit status. A backup taken
  before the second command lacks what is written until the REST core stops;
  one taken after it lengthens the outage by its own time.
- **What else writes to the database.** The second command stops the two
  services that do, on a stack with no profile on. Any other writer is
  stopped before the third command:
  - with `--profile orchestration`, `orchestration-runner`, the import
    runner, which has a login of its own: name it on the second command.
    `deploy/canary.sh` refuses to migrate the canary while it runs, and no
    upgrade was run with that profile on;
  - a one-off of the coordinator (`compose run … coordinator …`, as this page
    starts a backlog's extraction), which `stop` does not reach: stop it by
    its container's name. The last command does not bring it back;
  - whatever else is connected to the database: a tool on the host through
    the host-ports file, a `psql` left open in the `postgres` container, a
    canary's refresh or a tier's run copying from this stack. A lock one
    holds on a table a migration changes fails the migrator after 10 seconds.

  The observability profile's `pg-exporter` only reads, and was left running
  in the upgrades measured, whose migration changed no table.
- **With `--profile jev`,** the REST core's start waits for `jev` to be
  healthy, and the MCP server's for the REST core's container. Where a
  release changes `jev`, the last command replaces it with the rest, and its
  start, a model's load, is inside the client's 12 seconds: expect a
  connected session to keep the list it had.
- **With `--profile auth`,** a token caller's stream, asked for again, needs
  the authorization server too, which the last command replaces where the
  build changed it. Not measured.

From the new checkout, in `deploy/`, each command with the `-f` files, the
profiles, the env file and the `-p` the stack was started with. (A release
install has no checkout: the new tag's `compose.yaml` and
`compose.release.yaml` are downloaded over the old ones first, "Pinning a
release", above, and `pull` stands where `build` does; that was not run.)
Run them one at a time, and stop at the first that fails:

```bash
OB1_GIT_SHA=$(git describe --always --dirty --abbrev=8) docker compose build
docker compose stop api coordinator
docker compose run --rm --no-deps migrate
docker compose up -d --wait
```

1. `build` makes the new images, and replaces no container.
2. `stop api coordinator` stops the REST core, which is the servers' one door
   to the database, and the coordinator, which runs the passes, so that no
   server of the old release meets the new schema. The MCP server stays up
   and keeps its streams. A request at `/mcp` from here until the last
   command has the REST core back is answered 500: the MCP server
   cannot reach the REST core, and its log says so, at most once
   a minute (`POST a route failed`, with the REST core's address).
   Claude Code gave such a call as failed, "Error POSTing to endpoint:
   Internal Server Error", and its calls after the upgrade were served
   (measured). A keyed `/health` is answered 200 with no record, its
   line `error`, `FAILED`, and the log's line for it is `the caller
   could not be found`. Where the MCP server's once-a-minute pass
   falls in that time, it writes its line that the REST core was not
   reached, and ends no stream for it. With the observability profile on, the
   MCP server is up to report what an upgrade in one command hides: a
   migration of more than three minutes, with a stream held, can raise "The
   listen pass is not answered" (pending once its gauge has passed 180 s,
   firing two minutes on), and each failed call counts toward "The server
   failed requests", as each keyed `/health` reading in that time may, its
   line being `error` too. Neither rule's state was read in the upgrade
   measured.
3. `run --rm --no-deps migrate` applies the new migrations with the new
   migrator, which the `build` before it made: with no image built, `run`
   uses the old one. A migrator that fails leaves the REST core and the
   coordinator stopped, and every call failing: mend what its output names,
   and run it again. The migrations before the one that failed stay applied,
   each file being its own transaction. So do not start the old servers
   (`start api coordinator`) on that schema, part of the way to the new one,
   which nothing here has run: the old servers are for a database restored
   from a backup.
4. `up -d --wait` recreates what the new images and the env file change: the
   migrator, the REST core, the MCP server, the GUI and the coordinator (and,
   with the observability profile on, its one-shot `pg-monitor-role`). It
   stops every one of them before it starts any, on each run here; compose's
   documentation promises the replacing and not the order. The MCP server's
   stop sends each stream its closing frame, and the client's 12 seconds run
   from that frame. What has to fit inside them, or the session keeps the
   list it had: the replacing of any other container that outlasts the MCP
   server's, the migrator's second run, which has nothing left to apply, and
   the REST core's start. The MCP server starts as soon as the REST core's
   container has, beside the REST core's preflight and not after it, so a
   listen that arrives before the REST core serves is answered 500, and uses
   up one of the three attempts. No commit is named on this command: the
   image the `build` made carries it. Where the release changes a route,
   this command recreates the proxy too; what a connected client meets
   then was not measured ("What the servers log" has the proxy recreated by
   itself). Where the REST core's preflight refuses a setting, the command
   ends with exit 1 about 10 seconds after it began and names the container
   (`container …-api-1 exited (1)`), with a `--wait-timeout` and with none
   (measured once each, under podman, on a stack whose MCP server the
   command did not replace): `logs api` has the preflight's row, which says
   why, and compose restarts the REST core over and over until the setting
   is put right and the command run again. A container that starts and
   never comes healthy was not run. Every upgrade measured gave the command
   `--wait-timeout 300`, which bounds its wait and may be given here.
   Where the upgrade also replaces the observability profile's collector, as
   one that changes the dashboard or a rule does, compose stops it at the
   same time as the MCP server: that server's stop then waits out its flush,
   5 seconds, before it closes the streams, and its count of streams stands
   for five minutes beside the new server's (measured; "As a metric", under
   "What the servers log").

Measured once, with a migration that only sleeps 20 seconds and changes no
table, on a scratch stack under podman, whose brain was empty and whose
model endpoint was a stub (SMD-4347, `docs/mcp-client-refresh.md`): the
session's stream was held through the build and the migrator's 21 seconds,
and ended with its closing frame as the `up` began; the new MCP process
started 1.1 seconds after that end; and Claude Code opened its stream again
6.05 seconds after it, and listed. The REST core's start, its preflight
included, is inside those 12 seconds. On the two brains this project runs
for itself, each with more than five thousand thoughts and a local model
server, the REST core was 1.3 and 2.9 seconds from its container's start to
its serving line, read once each from their logs. Replacing the REST core by
itself before the last command (`up -d --wait --no-deps api`) takes it out
of those 12 seconds, and was measured once too: it is not among the steps,
because from then to the last command an old MCP server stands in front of
a new REST core, and this stack otherwise keeps its servers on one build
(`docs/mcp-listen-streams.md`, "As built in PR 2b-2"). Each upgrade is one
of a client's reopens in the hour ("A listen refused at a bound", under
"What the servers log", has what five of them cost).

**Upgrading a stack from before SMD-2287 PR 5b**, where `/mcp` moves to the
`mcp` service: first mint the MCP server's forward key and give it to the
stack's env file — its hash line added to `MCP_ACCESS_KEYS` and the raw key as
`OB1_FORWARDER_KEY=`. From a checkout, `bun server-portable/keygen.ts --name
mcp-forwarder --scope forward`; on a release install, which has no checkout,
the release's image mints it: `docker run --rm --entrypoint bun
ghcr.io/mharris-sgymd/ob1-server:<X.Y.Z> keygen.ts --name mcp-forwarder
--scope forward`. Then the stack's own `up`: `compose up -d --build` from a
checkout, or, on a release install, the new tag's `compose.yaml` and
`compose.release.yaml` downloaded over the old ones and its `pull` and
`up -d --wait` ("Pinning a release"), with its `-f` files and profiles. Without the key compose refuses every command on the
stack, `ps`, `logs` and `down` among them, naming it, before anything changes:
inspect or stop the old stack with the old `compose.yaml`, or hand one command
`OB1_FORWARDER_KEY=x` in the shell. The `up` creates `mcp` and recreates
the proxy, which waits on the MCP server and the REST core; from a checkout or
a release since SMD-2287 PR 6b, take its upgrade below with it, `--remove-orphans`
included. On a stack running the observability profile, the `ob1-server-silent`
alert fires for up to a day after it: `server` stops sending its series as it
goes, which the alert reads as a server gone quiet. Then
check the key took: `curl -s -H "x-brain-key: <a read or write
key>" <origin>/mcp/health` answers the brain's JSON record. A bare `ok` there
is a key the brain did not take: yours (unknown, revoked, out of scope) or,
when `compose logs mcp` says this server is misconfigured, its own forward key
— a hash line missing or mistyped, which leaves `mcp` healthy and every tool
call a 500, and which that line names (`deploy/smoke.sh <origin>/mcp <key>` from a checkout
checks the same and more). A canary gets its own key from `canary.sh up`. **Rolling back** to a `compose.yaml` from before
it needs `up -d --remove-orphans`, or `mcp`, an orphan, keeps the
`mcp.ob1.internal` alias and answers part of `/mcp` beside the old server; a
canary rolled back with an older `canary.sh` needs `docker rm -f
<canary>-mcp-1` for the same reason.

**Upgrading a stack from before SMD-2287 PR 6b**, where `server` retires:
`server-portable/index.ts`, the MCP server it ran, is gone, and the REST core
builds the server image. Run the stack's own `up` with `--remove-orphans`
(`compose up -d --build --remove-orphans` from a checkout; on a release
install its `pull`, then `up -d --wait --remove-orphans`), with its `-f`
files and profiles: without it the old `server` container keeps running beside
the stack, an orphan holding connections to its database. The REST core's
first start marks lost any job the old server left running (door
`open-brain`). A raw key holding a character past U+00FF, which `?key=`
carried to `index.ts`, reaches no server now: no header carries it to the REST
core (`rest-client/README.md`), and `/mcp` has refused it since PR 5b. Mint
its client a new key (`keygen.ts`) and drop the old one from
`MCP_ACCESS_KEYS`. `canary.sh down` removes a canary's old `server` container
(its `--remove-orphans`). **Rolling back** to a release from before it is
the old `compose.yaml`, which builds and runs `server` again.

**Upgrading a stack from before SMD-2583's forwarder** is one plain `compose
up -d` (with its `-f` files and profiles): compose recreates the proxy without
its port, then creates the forwarder, which waits for it, on the port. On
that first `up`, name the forwarder wherever you name the proxy (`up -d
--build api proxy forwarder`): `up proxy` alone frees the port and never
creates the forwarder. **Rolling back** to a `compose.yaml` from before it
needs `up -d --remove-orphans`, or the forwarder, an orphan, keeps the port.

**Upgrading a stack from before SMD-1846** is one plain `compose up -d --build`
(with the `-f` files and profiles it runs with): compose recreates the server
without its port, then starts the proxy on it — about 1.5 s with no answer on
the port, measured on podman. The last
30–100 ms of it is the proxy's own 404, between its start and its routes
loading; an SDK client connected across it saw one 404 and went on (measured).
A client still configured at the root stops working there from v2.0.0: move it
to `/mcp` first ("Moving a client to /mcp").
On that first `up` name the proxy and the forwarder wherever you name the REST
core (`up -d --build api proxy forwarder`): `up api` alone never creates either.
Once they run, recreating the REST core alone is fine — the forwarder keeps the
port and the proxy finds the new container by name — but a rebuild names the
proxy too, which depends on the MCP server and the operator GUI as well ("The
REST core", below): they run the image `api` builds, and a container keeps the
image it started on. (Until SMD-2287 PR 6b the server image's builder was
`server`, the MCP server `server-portable/index.ts` was.) **Rolling back** to
a `compose.yaml` from before it needs `up -d --remove-orphans`: without it the
proxy, now an orphan, keeps the port and the old server cannot bind it
(measured: "address already in use", the stack down).

**Adding a service** is two edits in `compose.yaml`: the service, with no
`ports:`, and a router for its path in `x-proxy-routes`, at a priority that
orders it among the others. The same router, and its backend under `services:`, go in
`PROXY_ROUTE_TABLE` in `scripts/check-consistency.ts`, whose check 28
holds the table byte for byte. A note on a route goes in the YAML comments
above the block, never in it: Traefik renders a route file as a Go template
before it reads the YAML, so a comment line in the table is not inert
(SMD-2658). The service's networks — the mesh, and the one name it answers to
there; `data` only if it connects to Postgres; `egress` if it calls out — go
in its `networks:` and in the same check's `SERVICE_NETWORKS`, since a service
that names none lands on compose's default network, which nothing else joins
(SMD-2583): only a backend answers to its
own mesh name, since two containers under one alias leave the proxy sending
every request to whichever registered first (SMD-2685, measured). Its keys are
`SERVICE_KEYS`, which act inside its own container; a capability is a
`CONFINEMENT` entry, its mounts and build are `SERVICE_MOUNTS` and
`SERVICE_BUILDS` entries, a named volume it adds is in `COMPOSE_VOLUMES`, and
nothing joins another service's namespaces. Not container labels: Traefik's
label-driven registry reads them
through the container engine's socket, which is root on the host, and the
proxy is the one process a client on the network reaches —
`docs/orchestration-tool.md` declined the same socket for n8n. The
authorization server came this way (the `auth` router) and the REST core's
`api-off`, and the operator GUI's `dashboard` (SMD-2280). A service under a profile gets the `auth`
router's shape: an `errors` middleware that turns Traefik's 502 for a name
that does not resolve into a 404, so its paths answer only while it runs, and
the service's own 5xx pass through. The service also joins a network the
proxy is on (`mesh`, for the authorization server).

**What the proxy does not do.** No authentication: the key travels to the
server untouched, as `x-brain-key` or `?key=`, and the server checks it. No TLS:
a remote client still comes through a tunnel or a TLS proxy on the host, which
dials `127.0.0.1:${SERVER_PORT}` (step 4); TLS at this proxy, once the stack has
a public origin, is SMD-2382's. It keeps `Host` as the client sent it — the one `Host` the MCP server advertises OAuth at is the public origin's (SMD-2382) — deletes a
header spelled with `_` or `.` that aliases another (`X_Brain_Key`), and passes
an SSE stream through as it is written — the server's keepalive frame (every
5 s on a long tool call, SMD-1864) reaches the client when it is sent.

**No rate limits on `/mcp`, by design (SMD-2309).** A wrong key costs the
server a SHA-256 or two per key form presented, no query, and a read of at
most 64 KiB of the body for the refusal's JSON-RPC id. What a limit could
hold off is guessing, and a key `keygen.ts` mints is 32 random bytes: out of
reach at any rate. A limit cannot slow guessing without refusing before the key is
checked, which refuses the right key from the same place too; delaying only
wrong answers does not help, since a guesser opens connections in parallel.
Per address that is a lockout anyone can set off from a platform's shared
egress (a claude.ai or ChatGPT connector reaches `/mcp` from the platform's
addresses, every user's alike); across addresses, from anywhere. So the key
is the defence: mint it with `keygen.ts`, and never hash a chosen word into
`MCP_ACCESS_KEYS`, since the server holds only the digest and cannot tell how
strong the key was. A raw `MCP_ACCESS_KEY`, the one key it sees in plain, is
refused under 32 characters by preflight, the image's entrypoint. Compose
passes the server no raw key, so this holds only for a compose file edited to
pass one; the vendored servers run no preflight, so give them a 32-byte key
yourself. The REST core
(`server-portable/rest/`, SMD-2284) checks the same keys, from headers alone,
and refuses a wrong one before reading the body; it takes the same position,
and the proxy does not route `/api` yet. The proxy
sets none either: an MCP client keeps its connection through a JSON-RPC
refusal, and Traefik's limit answers a plain-text 429 instead; by default it
also keys every client behind a tunnel to one address. The authorization
server's sign-in is a password, not a key, and limits itself ("Authorization
server", "Abuse limits").

**Its access log never holds a query string.** A connector carries its key in
`?key=`, and an OAuth redirect will carry its code and state there; a log line
with the query would put on disk the key `keygen.ts` shows once. Traefik logs
one JSON line per request with the query parameters, every header and the
userinfo of an absolute-form target (`ClientUsername`) dropped: `compose logs
proxy` shows the method, the path, the status and the timings. CI's "Full
stack, no Supabase" job greps that log for the smoke key after calls carrying
it in a query string and as userinfo. The log is bounded as every service's
is ("What the servers log", below).

**Podman.** Nothing here needs the engine's socket, so there is no socket path
to find and no SELinux label to relax. On podman machine (macOS), while
SMD-1846 was built, the stack's published port was met unforwarded on the Mac
while the proxy answered inside the VM (`podman machine ssh -- curl
http://127.0.0.1:<port>/health` answered, the Mac's `curl` got nothing), and so
was any container's port on that compose network; recreating the network
(`compose down` then `up`) restored it where restarting or recreating the proxy
did not. The eval kit's auth stack meets a similar race (`evals/eval-auth.ts`).

## The REST core and its opt-in `/api`

The `api` service is the REST core (SMD-2284): every operation the MCP tools
expose, as JSON, over the same core — the server's image run as `bun api.ts`,
with the server's environment and its preflight
(`server-portable/README.md`, "The REST core"). It publishes no port. On the
`mesh` network it is `api.ob1.internal:8000`, for a client on the mesh (the
operator GUI, when it comes; nothing dials it there today); it is on `data`
and `egress` too, where Postgres and
the model providers are (SMD-2583), and every container on those reaches it
as `api:8000`, with a key.
It builds the server image, which the MCP server and the operator GUI run by
name (`server` built it until SMD-2287 PR 6b), so name it with `--build` to
rebuild all three.

```bash
# from a container on the mesh — the proxy is one:
docker compose -f compose.yaml exec proxy wget -qO- --header "x-brain-key: $KEY" http://api.ob1.internal.:8000/v1/whoami
```

**Public only where you turn it on.** Without the overlay the proxy answers
`/api` with its bodiless 404. Naming it routes `/api` to the REST core:

```bash
docker compose -f compose.yaml -f compose.api-public.yaml up -d
curl -H "x-brain-key: $KEY" http://127.0.0.1:${SERVER_PORT:-8000}/api/v1/whoami
curl http://127.0.0.1:${SERVER_PORT:-8000}/api/openapi.json        # the contract, no key
```

Keep naming the file on every later `up` that names the proxy, or names no
service (with the other `-f` files and profiles), the rebuild below included:
such an `up` without it recreates the proxy without the route, and `/api` is the
404 again — which is also how to turn it off; an `up` of other services alone
leaves the proxy, and `/api`, as they were. With the file named and the REST
core down or starting, `/api` answers the proxy's 502. The REST core takes its key
from a header (`x-brain-key`, `x-access-key` or `Authorization: Bearer`, which on
a stack with the `auth` profile also carries the authorization server's tokens:
"Tokens at the REST core", SMD-2286), never from `?key=`, so a client of `/api` needs a header; a URL-only connector stays
on `/mcp`. The proxy deletes `x-brain-forwarder` on the way in: a request's
carrier (SMD-2284) is named only from inside the stack, where the MCP server
names itself when it forwards a key (SMD-2287's `mcp-server/`). For the same
reason the one route a forwarder's key reaches alone,
`POST /v1/callers/standing` (SMD-4493), is not reached through `/api`: it
reads that header. Inside the stack whoever holds the forwarder's key can ask
it of any key's digest whether that key is revoked or still listed, and of any
caller's name whether, and when, an operator has ordered that name's listen
streams ended, so the forwarder's key is guarded as the stack's env file is.
The proxy also deletes `x-brain-run`, a run's id, and does not route
`/api/v1/run-input`, the fetch of a run's input: both stay inside the stack,
where n8n presents the one and makes the other (SMD-5497).
`POST /v1/run-end`, where the coordinator reports a run's end with its
`coordinate` key (SMD-5501), stays inside the stack too: the proxy routes
`/api/v1/run-end` to the REST core as any path under `/api`, and the REST core
answers a request that came that way `NO_ROUTE`, as it does a webhook's.
The REST core also sweeps: every 5 s it closes each run of a plugin workflow
past its deadline that nothing else closed, and it deletes closed runs' rows
after `OB1_RUN_RETENTION_DAYS` (`server-portable/README.md`, "The run sweep",
has what it logs and what to do about each line).
The REST core's writes record their door as `open-brain-api`
(`thought_audit.origin`), the MCP server's at `/mcp` among them, carried by it,
and the jobs it
starts are its own (migration 078): its start marks its own unfinished jobs
lost, and those of `open-brain`, the MCP server `index.ts` was until SMD-2287
PR 6b retired it. A job is read by the key that started it through either
server; its stream, from the server that did not run it, is the job's state
as recorded, then ends.

Measured on this stack (CI's "Full stack, no Supabase" job holds each): off,
`/api` is a 404 and a POST there never reaches the MCP server; on the mesh
`api.ob1.internal` answers; on, `/api/v1/whoami` answers, a key in `?key=` alone
is a 401, a scan's poll link reads `/api/v1/jobs/…`; dropped again, a 404. The
REST core's log is one JSON line per request — method, route template, operation,
key name, status, an error's code, time ("What the servers log", below) — and
neither its log nor the proxy's holds a key.

## Plugins' webhooks at `/hooks`

A plugin can declare inbound webhooks: a capture source's endpoint, which a
service such as Slack, Telegram or Readwise POSTs to (SMD-2310,
`plugins/README.md`). The REST core serves one at `/hooks/<plugin>/<name>` only
for a plugin named in `OB1_HOOKS`, which must also be enabled in
`OB1_PLUGINS`; any other path under `/hooks` is its 404. The proxy answers
`/hooks` with its bodiless 404 until you name the overlay:

```bash
# deploy/.env: OB1_PLUGINS=example, OB1_PLUGIN_DB_PASSWORD=…, OB1_HOOKS=example,
#              OB1_HOOK_SECRETS=example=<openssl rand -hex 32>
docker compose -f compose.yaml -f compose.hooks-public.yaml up -d
docker compose -f compose.yaml -f compose.hooks-public.yaml up -d --force-recreate --no-deps app
```

The second line gives the GUI the recreated REST core's address at once
(signing everyone out of it: its sessions live in its memory).

Keep every other `-f` the stack already runs with on the same command —
`compose.release.yaml`, `compose.api-public.yaml` — or the proxy is recreated
without them, and `/api` turns off. `/api` does not open `/hooks`: a delivery
sent to `/api/hooks/…` is the REST core's 404.

- **Keys and secrets.** A webhook takes no brain key, because its sender holds
  none. Each handler verifies a delivery against the secret `OB1_HOOK_SECRETS`
  gives its plugin, and refuses one it cannot verify, or one signed more than
  its tolerance ago (five minutes by default), so a recorded delivery cannot
  be resent later (`plugins/README.md`, "Replays", SMD-2755). Preflight's
  `plugin webhooks` row says which plugins are served and warns of one with no
  secret.
- **What a hook may do.** It runs as `hook:<plugin>`, a caller of capture
  scope alone: it may add a thought, and the audit row names it as the writer,
  but nothing it is sent can read, change or delete one.
- **The request.** Its body is counted as it arrives and cut at 1 MiB (413),
  chunked or not, and handed to the handler as the bytes sent, since a
  signature is over the bytes. It takes POST alone. A plugin with no secret
  set is answered 503 before its handler runs, and a handler's fault is
  `FAILED` to the sender, its message in the REST core's log alone.
- **The proxy.** It deletes `x-brain-forwarder` and `x-brain-run` on the way
  in, as `/api`'s route does. The path is kept, so nothing under `/hooks`
  reaches the fetch of a run's input (SMD-5497).
- **No rate limit.** Nothing limits the rate of deliveries: a sender that
  floods a webhook is the plugin's to refuse.
- **Turning it off.** Keep naming the file on every `up` that names the proxy,
  as with `/api`; dropping it recreates the proxy without the route.

Measured on this stack (CI's "Full stack, no Supabase" job holds each, with the
example plugin turned on for the step alone):
- off, `/hooks` is a 404;
- on, a delivery signed with another secret is the plugin's 401, and a signed
  one captures a thought the REST core reads back on the mesh;
- a plugin it does not serve is a 404, and a GET is a 405;
- dropped again, a 404.

## Moving a client to /mcp

Before SMD-1846 the server answered at the origin root, so every client was
given the root: `http://127.0.0.1:8000/?key=…`, or `https://host/?key=…`
through a tunnel. From SMD-1846 to v2.0.0 the proxy's legacy route kept the
root answering, for a window (SMD-2306). **From v2.0.0 the window is closed**:
the root is the proxy's own 404 (body `404 page not found`), and a client still
on it stops working (SMD-2532). The port does
not change: the forwarder publishes the same `SERVER_PORT` the proxy did. Only the path
changes: add `/mcp`.

**On a stack from v1.6.0 to v1.9.0,** still in the window, every answer
through the legacy route carries two headers:

```
Deprecation: @1790899200
Link: <https://github.com/MHarris-SgyMd/OB1/blob/main/deploy/README.md#moving-a-client-to-mcp>; rel="deprecation"; type="text/html"
```

The server also logs a line the first time each key name reaches it there,
from an MCP client or a keyed REST call (`/worker-status`, the worker actions,
`/jobs/<id>`) alike:

```
key "session-hook" reached the brain at the old root URL (POST "/") through the proxy's legacy route — move its client to /mcp; …
```

**Finding the clients still on the root.** On such a stack, run
`compose logs -t server | grep 'old root URL'` (with the `-f` files the stack
runs with). Each line names a key from `MCP_ACCESS_KEYS`, which is where a key
per client pays off: the single-key form, `MCP_ACCESS_KEY`, is named
`MCP_ACCESS_KEY` for every client, so its line says only that some client is
on the root. A name is logged the first time it is seen in a server
process, so a line says the client was on the root at that time, not that it
still is. Restart the server after moving clients, and a name that comes back
is still on the root. The proxy's access log has a line for every such
request, with `"RouterName":"legacy@file"`, the path, and the client's address
but no key; a keyless request is only there. On podman for macOS that address
is the VM's gateway, not the client. `smoke.sh` run with no URL probes the root
without a key, so it adds no name: run that stack's own `smoke.sh`, from a
v1.x checkout. A v2.0.0 checkout's check 11 expects the proxy's own 404 there
and fails on an older stack's deprecated 200. On v2.0.0 neither log has a
line for them, no legacy router and no server line: a client still on the
root reports that 404 itself.

| Client | Before | After |
| --- | --- | --- |
| Claude Code (`claude mcp add`) | `http://127.0.0.1:<SERVER_PORT>/` | `claude mcp get open-brain` names the scope (and prints the key); then `claude mcp remove open-brain -s <scope>` and `claude mcp add --transport http --scope <scope> open-brain http://127.0.0.1:<SERVER_PORT>/mcp --header "x-brain-key: <key>"`. Without `--transport http` the add makes a stdio entry. A project-scope entry is the `url` in `.mcp.json`: edit it there |
| Claude Desktop or claude.ai custom connector | `https://host/?key=…` | `https://host/mcp?key=…`: remove the connector and add it with the new URL |
| The session-capture hook | `"url": "http://127.0.0.1:<port>/"` in `~/.config/open-brain/session-capture.json` (or the file `OB1_SESSION_CAPTURE_CONFIG` names) | `"url": "http://127.0.0.1:<port>/mcp"`, then `bun recipes/session-capture-hook/session-capture.mjs --check`, which warns while the url answers through a pre-v2.0.0 stack's legacy route, and from v2.0.0 names the root as not the endpoint. `OB1_BRAIN_URL` in the hook's environment overrides the file: move it too |
| `db/tier.ts --compare` (`db/brain-compare.ts`) | `http://127.0.0.1:<port>/`, or a connector name it reads with `claude mcp get` | `http://127.0.0.1:<port>/mcp`; a connector name follows the Claude Code row |
| curl, a script, a monitor | `/worker-status`, `/jobs/<id>`, `POST /worker-retry-failed`, `/worker-release-leases`, `/worker-run`, `/health` at the root | the same under `/mcp` (`/mcp/worker-status`, …). `GET /health` at the root stays: it has a route of its own. A `scan_thoughts` handle's links are now under the endpoint the call came to |
| n8n | `http://server:8000/` in an MCP Client node you built | an HTTP Request node against the REST core, `http://api:8000/v1/…` with the key in `x-brain-key`, on the `egress` network and not through the proxy (SMD-2295). Nothing answers at `server` since SMD-2287 PR 6b retired it, and the profile's brain credential is pinned to `api` since SMD-2295 |
| any other client: Codex or Cursor, an `mcp-remote` or `supergateway` bridge | the root, with or without `?key=` | put `/mcp` before `?key=` (`https://host/mcp?key=…`), or at the end of a URL without one |

Two more things belong here, though neither applies until the stack has a
public origin and the `auth` profile on (SMD-2382):

- **A configured stack asks a claude.ai connector to sign in, key or no
  key.** claude.ai asks for the protected-resource document before it uses a
  connector's key, and the MCP server serves it at the public origin while
  the authorization server answers. So a `?key=` connector at `/mcp` opens an
  OAuth sign-in first — the operator's, at `/auth`. Once through, its key
  still rides the URL and authenticates before the token, so it is served as
  before. A connector with no key is served once signed in: `/mcp` is
  `mcp-server/`'s since SMD-2287 PR 5b, which trades its token at the hop
  (SMD-2286). The server itself never sends a key client to sign in: a
  bad key, in any form, still gets the 200 carrying a JSON-RPC refusal.
- **Changing the public origin later costs a re-enrolment.** Every passkey has
  to be enrolled again and every connector registered again.

The compose side of the upgrade is in "Upgrading a stack from before
SMD-1846" above: name `proxy` beside `api` on the first `up`, and roll back
with `--remove-orphans`.

## Expected outcome

`migrate` exits 0 having applied every migration under `db/migrations/` (its image,
`db/Dockerfile`, carries the runner and the migrations and installs nothing —
`migrate.ts` imports only Bun and `node:` built-ins, and the db/ modules the image
copies beside it). `api` logs `preflight OK`
followed by `Started server`, and `proxy` turns healthy. `smoke.sh` ends with
`0 failed` and exits 0 (its checks are the numbered comments in the script; the
summary line counts them).

Point an HTTP liveness probe at **`GET <base>/health`** (200, no key) —
`http://127.0.0.1:8000/health` at the origin root or `…/mcp/health` under the
endpoint, or whatever URL you configure outside the proxy; the exact match rule
is `server-portable/mcp-edge.ts`'s `HEALTH_PATH` and the comment above it
(FORK.md change 75).
The MCP endpoint serves POST only: `GET /mcp` answers 405 (and `GET /` is the
proxy's own 404 since v2.0.0, SMD-2532), so a platform-default probe aimed at
`/` marks a healthy server down. The image's own `HEALTHCHECK` is that keyless `GET /health` too —
not a POST to the endpoint, which the request log would write as a refusal every
30 s (SMD-1849). Opening the connector URL in a browser shows `Method Not Allowed`,
which is expected.

With a read or write key, the same `GET <base>/health` answers what the brain is,
as JSON — version, commit, store, tier, the Postgres and pgvector versions, the
ledger's highest migration against the server's own, counts, size and HNSW
parameters (the `brain_info` tool's record; `server-portable/README.md` has the
fields). A probe with no key still gets `ok`. `smoke.sh` prints the version, the
commit and the highest migration from it, and asserts the version is the
checkout's:

```bash
curl -s -H "x-brain-key: $KEY" "http://127.0.0.1:${SERVER_PORT:-8000}/health" | jq '{version, commit, ledgerStatus, highest: .database.highestMigration}'
```

**The commit is a build argument.** `server-portable/Dockerfile` bakes
`OB1_GIT_SHA` into the image, and compose passes the variable of the same name to
the server image's build, `api`'s. Set it from the shell, on the
command that builds — not in `deploy/.env`, where a value written once is baked
into every later build — with `--dirty`, so an image built from uncommitted
changes says so. Compose never forwards it at runtime; a runtime variable of that
name added to a service's `environment:` overrides the baked one, so add none.
Unset at build, the image reports `unknown`. Rebuild with it:

```bash
OB1_GIT_SHA=$(git describe --always --dirty --abbrev=8) docker compose up -d --build api proxy forwarder
```

The REST core builds the server image, the MCP server at `/mcp` and the
operator GUI at `/dashboard` run it by name, and the proxy depends on all
three, so this rebuilds and recreates them too. The first such `up` after the GUI arrived
(SMD-2280) also creates `app` and recreates the proxy, its route table having
changed, so the whole origin answers nothing until the servers are back; later
upgrades leave the proxy running. Add
`-f compose.api-public.yaml` where `/api` is on.

`proxy` and `forwarder` named beside `api`: the proxy waits on the servers and
the forwarder on the proxy, and nothing waits on the forwarder, so `up api`
alone on a stack from before SMD-1846 never creates the forwarder that takes
the published port over (SMD-2583).

The release images carry the tagged commit — the cut's merge commit, in full
(`.github/workflows/release-steps.yml`) — which is not `releases.json`'s `server` field
(the cut's first commit; the server tree is the same).

## Why the server runs preflight before serving

The data layer is built lazily on first use. Without a gate, a server with a wrong
`DATABASE_URL` starts cleanly and passes any HTTP liveness probe — then fails when a user captures
their first thought, with the real error buried inside a tool response.

The settings the server needs come from the env file by hand (the database
password from which compose builds `DATABASE_URL`, the access keys, the model
provider's endpoint and key), so any of them can be wrong.

So the container's entrypoint runs `bun preflight.ts` and, only if it passes, `exec bun api.ts`, the image's default command (`index.ts` until SMD-2287 PR 6b); the MCP server and the operator GUI run their own entries from the image without it, as they read no store. A
misconfigured deployment crashloops, which is visible, instead of looking healthy,
which is not. `preflight.ts --json` suits a pipeline gate; `--deep` also calls
the configured model providers and checks the embedding width still matches the schema.

One check that matters most on a database brought from a managed provider (a
restored dump, say): `vector extension`. If pgvector sits in a schema off the
connection's `search_path` (some providers install it in `extensions`), the bare `vector` type does not resolve and every
capture and search would fail with `type "vector" does not exist` on a database
that has pgvector. Preflight fails with the schema it found and the exact
statement to run: the login role's `ALTER ROLE … IN DATABASE … SET search_path`,
its own path kept and the schema added — or, where the connection string sets
the path, the `options=` value to put there instead — see `FORK.md` change 43
and SMD-2238.

## After a reboot

What comes back after the host, the Docker daemon or a podman machine
restarts is each container's restart policy; compose is not involved. In
`compose.yaml` what serves is `unless-stopped`: Postgres, the three servers and the operator GUI,
the proxy, the forwarder that publishes its port, Ollama, n8n, the
orchestration runner, the authorization server and the observability
profile's `lgtm` and `pg-exporter` — and, since SMD-3214, the core passes
and `jev`; since SMD-3476 the passes are one service, the coordinator. What
runs once is `"no"`: the migrator,
`ollama-pull`, the runner's role job and the exporter's.

The four followers and `jev` were `on-failure:3`, so that a configuration a restart does
not fix stopped them rather than looped; but neither runtime starts that
policy at boot, so every reboot left a brain serving and not sleeping (on
2026-10-22 both dogfood brains' `sleep` and stable's `board-sync` stayed down
until started by hand). Each is now a child of the coordinator
(`db/coordinator.ts`), which runs the passes `OB1_PASSES` names, each through
`db/supervise.ts`, and, when one ends on its own — a refusal (exit 2), a crash — runs it
again after 1, 2, 4, 8, then every 15 minutes, its heartbeat ended with when;
the sleep scheduler that ends on a migration (exit 75) it runs again at once
(SMD-3379 PR 1c-1).
The container never exits, so the runtime has nothing to restart in a loop. A
fix outside `deploy/.env` (a model pulled, the migrations applied) is met at
the next try; one in `deploy/.env` needs the coordinator recreated, which
`up -d` does when its environment changes. No `OB1_WORKER_KEY`, or a setting
that is not digits, holds that pass until that recreate, the follower never
started. Preflight's `workers` and `sleep` rows say a held pass is held, its
cause and its next try, rather than "start it again".

The coordinator stamps a row of its own, `heartbeat:coordinator`: the passes
`OB1_PASSES` asks for and each child's state, every minute and on each
change (SMD-3476 PR 3). The status surface reads it beside the passes' own
rows: `task_status` (`GET /v1/status`, a read key) says each task in one word —
running, idle, starting, restarting, refused, failed, stale, stopped, or
missing when the coordinator started a pass that has written no heartbeat —
and preflight's `tasks` row and `brain_info` read the same states. After a
reboot, `task_status` is the one read that says whether everything came back.
The row is one coordinator's: a second started beside it (`compose run
coordinator`, a checkout's run) writes nothing over it and says so in its log —
two coordinators run their passes twice.

A pass whose model server or decision tier does not answer waits for it and
does nothing meanwhile, while every container reads healthy. The coordinator
reads the passes' rows every minute, and once a pass has waited
`OB1_OUTAGE_NOTICE_MINUTES` (15; whole minutes to 1440, 0 for never) it opens
an item in the brain to say so: one for the outage, which the agenda shows,
naming the passes that wait and since when. It closes the item once the pass is
back and has not been seen waiting for five minutes. The pass says so itself:
its row marks when its provider last answered a probe and refused nothing
(`answered`), at a start or as a wait ended, and a newer mark than the one it
had waiting is the pass back, and stays so until the pass is seen waiting
again, whatever its row shows later (a coordinator recreated inside the five
minutes writes rows with no mark). One pause shorter than the set time opens
nothing; an outage's waits add up until its passes have been back for five
minutes. The time is the pass's own wait, not its provider's outage: a waiting
pass asks again at growing pauses, five minutes apart at most, so it can wait
up to that much longer than the provider was out, and a provider out ten
minutes or more can open an item.

The item says a pass waits, not on which of the two: preflight's rows dial each
and say. A provider that comes back with a refusal (a key revoked, a model
unserved) is not back, whether the pass then stops or the scheduler holds it
for a retry: the item stays open, and preflight says the refusal. An item you
settled yourself is left as you set it, and one whose passes never say they are
back is closed after a day, saying so. That can happen with the provider
mended: a coordinator recreated after the mend marks a pass back only when a
period next starts it, and a follower stopped while it waited says nothing
until it is started again. If preflight reads ok and the item is still open,
settle it yourself. A close the database refuses or times out is asked again
each minute, for a day from the first time it was asked, then the item is left
open and the log says so. With the setting at 0 no watch runs, so an item open
from before stays open until you settle it.

Not seen: a `workers` follower waiting at its start, which writes no row until
its first pass; and re-embed under the sleep scheduler, which the scheduler
sets down (at once where its endpoint is down, after two minutes at most where
it suspects a thought) and holds out until a rescan, so an outage of the
embedding server alone opens no item there (preflight's `sleep` row says the
hold). The scheduler's other start waits and mid-pass waits are seen. A worker
killed while it waits, with no coordinator left to end its row, reads as
waiting until the row is stale (three of its intervals). A brain holding more
than 500 heartbeat rows has only the first 500 read, which the log says once.
The role the coordinator connects as needs the `items` and `capture` grant
groups, which a plain `db/migrate.ts --grant` gives; without them the log says
once that no item could be opened. The item is opened as `coordinator`, a name
the coordinator classifies nowhere: it stands at no trust until you give the
name a kind (`SELECT set_agent_kind('coordinator', 'agent')`). The count is
kept in `ob1_config` (`outage-notice`), so a coordinator restarted mid-outage
goes on from it (`db/outage-notice.ts`, SMD-5704). A tier refresh drops the
source's notice in the copy, and with it the one item that notice names.

`jev` is `unless-stopped` as well, and needs no supervisor: serving, it
never exits on its own. A fetch that fails or hashes wrong, an engine that does
not load and a port taken are tried again on the same clock, the service
unhealthy meanwhile; a bad `JEV_THREADS` holds it until a recreate. The servers
can need it — with `OB1_JEV_BASE_URL` naming the `jev` service, their preflight
fails ("The jev service is not running") until it serves — and after a reboot
it now comes back without a hand start (SMD-2834). Check 32
of `scripts/check-consistency.ts` holds every service's policy, and that
each follower runs through the supervisor. Postgres
had none until SMD-2760, so on Docker a reboot would bring the servers back
without their database. A canary (`canary.sh`) takes the same policies.

- **Docker** starts its `unless-stopped` containers when the daemon starts,
  except one stopped by hand. That needs the daemon itself to start at boot:
  Docker's packages enable it on Debian and Ubuntu, and elsewhere it is
  `sudo systemctl enable docker.service containerd.service`. Rootless Docker
  needs `systemctl --user enable docker` plus linger, and Docker Desktop
  needs its start-at-sign-in setting.
- **Podman** has no daemon. At boot only `podman-restart.service` applies
  the policies, and only once it is enabled. It starts the containers that
  `podman ps -a --filter should-start-on-boot=true` lists: those on `always`
  or `unless-stopped`, less any stopped by hand (measured for
  `unless-stopped`). On a podman machine on macOS (podman 6.0.2) it was
  disabled at both scopes, and the stack stayed down after the machine
  restarted until it was started by hand 47 minutes later (SMD-2760). Enable
  it in the scope the containers run in:

  ```bash
  podman machine inspect --format '{{.Rootful}}'     # true: the containers are root's
  podman machine ssh -- sudo systemctl enable podman-restart.service
  # false: the machine user's unit, inside the machine (not measured here)
  podman machine ssh -- systemctl --user enable podman-restart.service
  ```

  On a Linux host where podman runs as root, it is
  `sudo systemctl enable podman-restart.service`. For rootless podman (not
  measured here), run `systemctl --user enable podman-restart.service` and
  `sudo loginctl enable-linger "$USER"`, so that the user's units start
  without a login session.

  Before enabling it, list what it will start: every such container, not
  this stack's alone. On the Mac above that included a days-old scratch
  stack's server and proxy. Remove what should stay down, or stop it, which
  takes it off the list:

  ```bash
  podman ps -a --filter should-start-on-boot=true --format '{{.Names}} {{.Status}}'
  ```

**Order is not kept.** Compose is not running at boot, so nothing waits on
`depends_on`'s conditions (Postgres healthy, the migrator done), and a server
can start before Postgres answers. Its preflight then fails and the
container exits (preflight does not wait), and `unless-stopped` starts it
again until Postgres answers, which takes seconds. Under podman that loop
has no backoff (SMD-2043). A model provider that is not up yet does not
restart it: an Ollama on the host that starts after the stack is a preflight warning,
and the server serves degraded until it answers (SMD-2890). A database the server cannot use keeps it
restarting; for example, after a lost volume Postgres comes back empty, and
the migrator does not run at boot. `compose logs api` says why. With the
schema in place the migrator is not needed at boot; the `up` after an
upgrade runs it.

**A stack from before SMD-2760**, a canary's included, keeps its Postgres
(and its Ollama, where the profile is on) at `no` until each is recreated
from this `compose.yaml`. Its servers are already `unless-stopped`, so an
enabled unit would bring them back without their database. An `up -d`
recreates them, with a short outage. Or set the policy on each running
container in place: under podman that kept the same container running, and
it joined the boot list at once (measured). `podman update` takes one
container at a time; `docker update --restart unless-stopped` takes several.

```bash
# the default project's names; another brain's are <project>-… ("One env file is one brain")
podman update --restart unless-stopped open-brain-postgres-1
podman update --restart unless-stopped open-brain-canary-postgres-1   # a canary's (deploy/canary.sh)
podman update --restart unless-stopped open-brain-ollama-1            # with --profile local-models
```

**To check after a reboot**, list the stack with the `-f` files and profiles
it was brought up with: `postgres`, `api`, `mcp`, `app`, `proxy` and
`forwarder` should be `Up`, and `/health` should answer 200. Whatever is still down, the same
`up -d` the stack was brought up with starts in order.

```bash
podman compose -f deploy/compose.yaml ps -a
curl -fsS "http://127.0.0.1:${SERVER_PORT:-8000}/health"
```

## A fresh network that forwards nothing (podman machine)

On a podman machine, a compose network made fresh can come up unable to
reach the host and with its published ports answering nothing, while `up -d`
exits 0 and every container is healthy inside. The server's preflight then
warns ("nothing answers at … yet") and it starts degraded: keyed `/health`
says the provider is unreachable. The proxy's port gives no answer. Networks
that have stood for weeks are not affected, which is why it shows after an
upgrade that adds a network, and on scratch stacks.

**The cause** is netavark's
([netavark#1497](https://github.com/containers/netavark/issues/1497), open;
measured here on netavark 2.0.0, SMD-2929). For an internal network it
writes `/run/sysctl.d/10-netavark-<bridge>.conf` with `forwarding = 0`, and
leaves the file behind when the network is removed. A later outward network
that is given the same bridge name (`podmanN`) inherits it. Every `down` of
this stack leaks a file for each of its internal networks. `/run` is a
tmpfs, so left alone one goes at a restart of the machine, or when an
outward network that took its name is torn down. netavark's main branch
removes an internal network's file at teardown (its pull request 1522); no
release holds that as of v2.1.0. The issue has the fault on rootful Linux
hosts too; the script below reads a podman machine and nothing else. Docker
Engine on Linux has not shown the fault.

`scripts/podman-forwarding.ts` reads the fault and mends it. Run it from the
repository's root, as yourself and not under `sudo` (root has no podman
machine):

```bash
bun scripts/podman-forwarding.ts check --project open-brain   # reads only
bun scripts/podman-forwarding.ts clean --dry-run              # what clean would do
bun scripts/podman-forwarding.ts clean                        # writes inside the machine
bun scripts/podman-forwarding.ts before-up                    # what a launcher runs before its up
bun scripts/podman-forwarding.ts after-up --project open-brain  # and after it
bun scripts/podman-forwarding.ts probe --project open-brain \
  --image open-brain-server --reach host.containers.internal:11434 --port 8000  # what the stack sees
```

- **`check`** lists each outward bridge network (of the compose project
  `--project` names, or every one), its bridge and whether it forwards. It
  exits 1 naming a network whose bridge does not, and one not yet up whose
  bridge name carries a no-forwarding file. An internal network is not
  listed: 0 is right for it. A project name no network carries is exit 1
  too, with the projects there are (a canary's is `<stable's>-canary`), so a
  misspelt name is no pass.
- **`clean`** removes the netavark files of bridge names no network holds.
  On a bridge that outward networks alone name it removes a no-forwarding
  file, and where the bridge is up and does not forward it sets forwarding
  back to 1. By what it read, it touches neither the file nor the forwarding
  of a bridge an internal network names. It writes as root inside the
  machine, which every stack on it shares, then reads again and exits 1 if
  anything is left: what it meant to do, an outward network that still does
  not forward, or a file another stack's `down` has leaked since its read.
  Where the read after the write finds that an internal network has taken a
  bridge whose forwarding this run set to 1, and it reads 1 still, a second
  write sets it back to 0: exit 1. Exit 1 means run it again, unless it
  names a bridge an internal network names too (one of the two networks has
  to go) or a file that will not go. A dry run is exit 0 whatever it names.
- **What it reads** is the machine's own: the networks, the files and each
  bridge's forwarding, whatever connection the host's podman is set to. The
  machine is podman's default one, or the one `--machine NAME` names. The
  script is written for podman 5.5 and later: before it a rootful machine
  can be taken for a rootless one.
- **When:** `clean` before an `up` that makes a network (a first `up`, an
  upgrade that adds one, any `up` after a `down`), and `check` after it.
  Where the check fails after an `up`, `clean` and check again. Setting the
  bridge back by hand has brought a running stack's reach to the host back
  at once, with nothing taken down. On a machine several stacks share, run
  `clean` again while it exits 1, a few times at most: where stacks come and
  go all the time it may not settle, and a file can leak between the last
  `clean` and the `up` in any case. So it is the `check` that holds. A
  network whose bridge is not up yet passes it unless a leaked file sits on
  that name, so run it once the stack's containers are up.
- **`before-up` and `after-up --project NAME`** are that rule as two
  commands, for a launcher. `before-up` is `clean`, run again while it exits
  1, three times at most. `after-up` is `check` for the stack just brought
  up and, where it fails, one `clean` and the check again, whatever the
  clean's own status. That second check decides. Where it passes, exit 0.
  Where it does not, exit 3: a network of that stack still forwards
  nothing, or the check could not be made (the machine not read, nothing
  there to read any more, the stack's networks gone) and the first one
  stands. That is 3 and not 1, which is also what bun gives a script it
  could not run. Where the first check could not be made it is exit 2, and
  so too where it finds no network on the machine carrying NAME, the stack
  being on another engine than that machine's: it says so and writes
  nothing.
- **`probe --project NAME`** is what the stack itself would see, beside the
  read: a network can read as forwarding and still not carry a packet. With
  `--image IMAGE --reach HOST:PORT`, a throwaway container on each outward
  network of the project, from an image the machine already holds (the
  stack's own server image, which has `bun`), opens one connection to
  HOST:PORT. A connection that opens reaches. One refused at once passes
  too, and so does one told that the host can't be reached, so a provider
  that is down, or its machine off, fails no probe: a network that forwards
  nothing gives no answer at all. Five seconds with no answer says the
  network does not reach. Where the container has no route to the address
  the network was not probed, since a sound network can be made with no
  default route: bun 1.5 gives that its own code, and bun 1.4.3 a refusal's,
  so at a refusal the container reads its own route table too. A
  name the container could not look up says nothing of the network either:
  that probe was not made. HOST is one outside the container: `localhost`
  and the 127 addresses are refused. With
  `--port N`, this host asks `127.0.0.1:N` for a byte, three times at most:
  a port that takes the connection and sends nothing back in seven seconds
  is what a published port gives where its network forwards nothing (seven:
  past either five-second deadline of `deploy/forwarder.ts`, and short of
  the ten at which a podman machine gives a connection up). Each of the two
  is made whatever became of the other. Exit 1 where a network does not
  reach or the port is silent; exit 2 where a probe could not be made and
  none failed (the image is not there, a name did not resolve, nothing
  listens on the port yet).
  The script writes nothing: each container is removed as it ends, and the
  engine makes and removes what a run needs (the bridge of a network not
  yet up, and its file). `after-up` takes the same options and probes once
  a check has read the stack's networks forwarding: a probe that fails is
  its exit 3 too, and one that could not be made is said and is no stop.
  Where its check had nothing to read, it makes no probe.
- **Who runs them:** `deploy/canary.sh up` (through `deploy/forwarding.sh`)
  and the eval kit's `--up`, where their engine is podman's: podman itself,
  under its own name or as a `docker` that lists podman's machines (a link
  to it, or a shim), or the docker CLI pointed at a podman machine. The
  canary's `up` goes on whatever `before-up` finds. Where `after-up` exits
  3 it stops the canary's servers and exits 1, before its wait for the
  canary's answer, which would give up after minutes. A transient failure of
  the machine at the check after the clean also stops a canary whose network
  was mended, and the lines above the stop say which it was. A first check
  that was not made is said, and that wait is what holds. Both hand
  `after-up` a probe: the stack's server image, the host, and the stack's
  published port. `canary.sh` reaches for the host as its REST core dials
  it: the provider's own port where the provider is on the host, a port
  nothing listens on where it is elsewhere, since a provider out on the
  internet is no measure of the network. The eval kit reaches for
  `host.docker.internal:11434`, as its own env file is first written. A
  probe that fails stops the run as the check does. Neither launcher can
  name a machine: where podman's default one is stopped and another runs, each
  run says so and makes no check. A stack brought up by hand, stable's
  included, has the two run by hand.

Every verb exits 0, saying why, where there is nothing for it to read:
podman is not installed, podman is run as root, the machine is neither
running nor starting, or its login is not root and it holds no netavark file
(netavark writes none for a rootless engine). For the check
`after-up` makes after its clean, nothing to read is no pass: the
check before it read a network that failed. Podman or the machine
failing is exit 2 at any point of a run (3 from `after-up` once its
first check has failed), never a pass: a call that fails, or is
killed for giving no answer in two minutes; a machine that stops after the
write; a machine podman calls starting that is not up yet; the default
machine stopped while another runs (name the one to read). A network list
the script cannot place is refused: exit 2 too, as are a usage error and a
fault of the script's own. One exception: the probe `after-up` makes once
its check has passed. Podman or the machine failing there, or a fault of
the script's own, is a probe not made, which is said and is no stop. And
the verb `probe` asks its port of this host whatever became of the machine.

## Using smoke.sh against a real deployment

It only needs a URL and a key, so the same check covers every target:

```bash
./deploy/smoke.sh https://ob1.internal.example.com/mcp "$MCP_ACCESS_KEY"
```

Read-only — it never captures a thought, so it is safe against production. Exit 0
if the deployment serves correctly, 1 otherwise.

Give it the URL a connector would be given, without its `?key=` — the key is the
second argument, and a query string is refused. Check 2 probes the **origin root**,
which is where claude.ai looks for OAuth discovery before it will open a custom
connector (with the server's path as a suffix, when the URL carries one). A server
behind a path prefix needs its proxy to route `/.well-known/` to it, or to 404 it
there, for that check to pass — this stack's proxy routes the authorization
server's three discovery documents to it and the protected-resource document to
the server, whose 404 it is unless OAuth is advertised, and 404s the rest of
`/.well-known/` ("One origin" above).
Where OAuth is advertised at the URL's origin, the document decides (SMD-2382):
for a URL at `<origin>/mcp` or the origin root, a document naming exactly
`<origin>/mcp` must come with the challenge on a keyless request there, a 404
at the root form, and the authorization server's metadata at
`<origin>/.well-known/oauth-authorization-server/auth` naming the issuer
`<origin>/auth` — a front that routes `/mcp` but not `/auth` fails here. The
server's keyed `/health` is read for one verdict: when it says it advertises at
exactly this origin and the document reached smoke as a 404, the tunnel or proxy
in front does not keep the origin's `Host`, or does not route the document;
with a key it does not show that record to, the pass line says this could not
be judged. A URL spelled otherwise than the server's origin (`:443`, upper
case), or a document naming another origin (`http` in front of an `https`
tunnel), fails with the URL to use instead. A URL under another
path is asked at its own path form and the root form only. A server whose authorization server flips between up and
down inside one run (its probe's 30 s) can fail it once; run it again.

## What the servers log

Each server writes one JSON line to stdout per request — the MCP server at `/mcp` and the REST core — every route of each
(SMD-1849, `server-portable/telemetry.ts`) — the MCP endpoint, the MCP
server's keyed `/health`, worker mirrors and `/jobs/`, its 405s, CORS
preflights and `/.well-known/` answers, and every REST route — when the
request ends: as its answer goes, or for a stream (an MCP answer, a job
stream) at the stream's end. A listen stream the MCP server holds open is the
one exception: its line is written as the stream opens, and its end has a
line of its own (`listen_end`, below). A request in flight when the stop cuts it is
written then, as `cut` (or `abandoned`, its client already gone), before the
process exits. A request Bun's own HTTP parser refuses — a path past its
limit (431), `OPTIONS *`, a method it does not know — never reaches a route
and has no line; the proxy's access log has it. The one request not
written is the liveness probe's (below): on the MCP server a GET or HEAD at a
health path that presents no key, on the REST core a GET or HEAD of `/health`
— known as it arrives, and not written whatever it answers.

```
{"ts":"2026-10-08T16:36:17.603Z","door":"mcp","method":"POST","rpc":"tools/call","rev":"2026-07-28","tool":"capture_thought","agent":"laptop","status":200,"outcome":"ok","ms":7480,"bytes":612}
```

These keys, and no other, each held to its rule as the line is written — a
value that fails its rule is `?`, and a key with nothing to say is left out:

| Key | What it holds |
| -- | -- |
| `ts` | when the line was written, UTC |
| `door` | `mcp` (the MCP server) or `api` (the REST core) |
| `method` | the HTTP method |
| `route` | the route as a template, never the path it was given: the REST core's (`/v1/thoughts/:id`), or an MCP server mirror's (`/health`, `/worker-status`, `/worker-run`, `/jobs/:id/stream` — under whatever prefix it came); the MCP endpoint, the MCP server's preflights, `/.well-known/` answers and 405s, the REST core's 404s and 405s, and an unmatched path have none |
| `rpc` | the MCP JSON-RPC method (`tools/call`), or `batch` for a body of several messages; one outside the 2025-06-18 schema's client methods and the 2026-07-28 revision's `server/discover` and `subscriptions/listen` is `other` — so another newer method (2025-11-25's `tasks/*`) is too |
| `rev` | the MCP revision a request to the MCP endpoint named: its 2026-07-28 envelope's, else what an `initialize` offers, else its `MCP-Protocol-Version` header's; `unnamed` where it named none (a request with no such header that is no `initialize`: a client on 2025-03-26 or earlier sending what its revision defines, which is no header, though the SDK's client sends the revision it negotiated whichever that is; a later client that omits it; a batch, or a body unread or not JSON, with no header); `other` for a string that is no revision this server serves. What the request said, not what the server did: a refused request has it too, one refused at its key among them, which is answered 200 and may name any revision; and an offer negotiated down is the offer. So to count the clients on a revision, count the `agent`s of its lines with `status` 200, an `outcome` other than `refused` and an `rpc` other than `initialize`; a client that sends no header shows its revision on its `initialize` line alone. Absent on every other route, and on a request gone before the route read it or whose key check threw (SMD-4363) |
| `tool` | the tool an MCP tool call names, a REST route runs or a mirror mirrors (the job routes' is `job_status`), from the manifest (`tools.ts`); a batch names none |
| `agent` | the configured name of the key that authenticated — never the key; the single legacy `MCP_ACCESS_KEY` is named `MCP_ACCESS_KEY` |
| `status` | the HTTP status (an MCP tool call is a 200 whatever the tool said). At the MCP endpoint, 0 when the client left before there was an answer — during the key check, the registry's answer, the body read or the transport's parse — and 408 when it was gone before the route ran; on an `abandoned` line from anywhere else, the status of the answer no one received (a REST body read the client cut off is the 500 it became), or 0 when the stop came before any answer |
| `outcome` | on every request's line. A request the MCP server refuses at its key is `refused`, whatever its method and status — at its MCP endpoint with the refusal's code, at a keyed mirror (a 200 that shows the caller nothing — the keyless probe at `/health` aside, which is not logged) with `REVOKED` or `BUSY` where the registry said which, and none for a key missing, wrong or out of scope. An MCP tool call says the tool's: `ok`; `refused` (a refusal as a value); `error` (the tool threw, or the route did — a 500 — or its refusal is the brain's own embedding provider failing, `EMBEDDING_PROVIDER_ERROR`, SMD-2892); `unrun` (a call that never ran to an end — the transport refused the request, the SDK its input, the key's scope does not hold the tool, or it was sent as a notification, with no `id`); a batch its worst call's (error, refused, unrun, ok). Any other request, and every REST request, says its answer's: `error` for a fault (a 5xx `FAILED`, `STORE_UNAVAILABLE` or `EMBEDDING_PROVIDER_ERROR`, or one with no code), `refused` for any other 4xx or 5xx (a 503 `BUSY` is a refusal for now, on both doors), else `ok` — so a JSON-RPC error inside a 200, an unknown method, is `ok` (but a listen refused at a bound or for its grant, on a server that holds listen streams, is `refused` with its code, though it too is a 200, or the 202 of a notification). A key whose scope lacks the tool, or an input the schema refuses, is `unrun` with no code on the MCP server, where the tool is not registered or the SDK refuses it, and `refused` with `FORBIDDEN` or `REFUSED_INPUT` on the REST core. `abandoned` is a client gone before a stream ended (an MCP answer, either job stream) — by its abort, or by letting go of the body — or before any other answer was handed over (one that leaves after keeps that answer's outcome); `cut` is a request the stop closed while its client was still there, on either server (status 0 where no answer had begun, 200 for a stream the server had begun — Bun sends its status line with the stream's first bytes, so a client cut before them received nothing), and one whose client had already left is `abandoned`; on the MCP server `cut` is also a request that arrived once the stop's drain had ended and was never served, with no `agent`, its key never checked; `stalled` a stream still running at the keepalive's ten minutes — written then, and its own end writes no second line. A listen stream the MCP server holds open is none of the three: its line was written `ok` as it opened, and how it ended is its end's own line (`listen_end`, below). An abandoned or stalled call runs on to its end; whether a capture landed is `thought_audit`'s to say |
| `code` | a refusal's or a fault's code (`NOT_FOUND`, `FAILED`) — the MCP server's from the tool's reply, from a worker action's refusal (`RUN_WORKER_DRAIN_NOT_AVAILABLE`, `REFUSED_EMPTY_WORK_TYPE`), from a mirror's store fault (`FAILED`), or at the key, `UNAUTHORIZED`, `REVOKED`, `BUSY` or `AUTH_UNREACHABLE` (at a keyed mirror, `REVOKED` or `BUSY` where the registry said which), or at a bound on listen streams, `LISTEN_SERVER_FULL` or `LISTEN_CALLER_FULL`, or for a listen under a grant that has ended, `LISTEN_GRANT_ENDED` (each the MCP server's, which holds them: SMD-4347); the REST core's from its 4xx or 5xx answer |
| `ms` | milliseconds from arrival to the line: a stream (an MCP answer, either server's job stream) to its end, including the time a slow reader takes to drain it; any other answer to its handing over, before its body is sent. A listen stream a server holds open is written at its opening: its `ms` is the time to open it, it has no `bytes`, and its end's line has `held_ms` (below) |
| `bytes` | the bytes of a stream that ran to its end — an MCP answer's, either server's job stream's — the server's own keepalive frames apart (the MCP SDK transport's, every 15 s of a long call, are in the stream it writes, and counted) |
| `trace` | the W3C trace id of the request's span (below): its own, or with `OB1_OTEL_TRUST_TRACEPARENT=1` — or at the REST core, for a request its forwarder carried — an incoming `traceparent`'s, continued — and with no collector set, a trusted incoming `traceparent`'s alone, so a line can still be found beside a trusted proxy's; absent otherwise. 32 hex digits, checked like any value |

A line never holds the URL, its query string, a header (but an incoming
`traceparent`'s trace id, the `trace` key; an `MCP-Protocol-Version` naming a
revision served, the `rev` key), a key, a body, a tool's arguments
or a thought's or a search's text. Search text has its own
home, the query log (migration 034), behind its own switch and retention; this
is not a second copy. `test-server.ts` [21] sends a key in `?key=`, planted
search text and a tool name carrying a line break and planted text through the
server and looks for each, and holds a key's name with a line break and JSON in
it to printable ASCII in a unit check (`JSON.stringify` escapes a line break
anyway, so no line is forged either way); `test-rest.ts` [8] does the same with
a key, an id and query text. The liveness checks are not logged: the image's `HEALTHCHECK` is a
keyless `GET /health`, which no server writes a line for — its 200, or the
500 of an environment that will not seed, is the healthcheck's to read. On the MCP server a keyed `/health` (smoke.sh's, an operator's curl) is
logged with its key's name when the key reaches `brain_info`; a wrong key or
one out of scope is shown `ok` as the probe is, but logged, `refused` — a key
that does not answer is a guess worth seeing — so only a request that
presented no key goes unlogged. The REST core writes no line for a GET or
HEAD of `/health` at all, keyed or not: its answer never reads a key. A keyed
HEAD at an MCP mirror is `ok` by the key's name, revoked or not: it answers
liveness before the registry is asked, and shows the caller nothing.
Every keyed mirror alike, a HEAD whose key authenticates aside: one that shows a caller nothing answers `ok`, a 200,
and its line is `refused`: with no key named when the key is missing (at a
mirror other than `/health`), wrong or out of scope, and by the key's name,
when the registry has not cleared it, with `REVOKED` or `BUSY` where it said
which (none when it did not answer in time). The lines in words beside them —
the MCP server's (a client that left, a stop that cut a call, a stalled
stream) and the REST core's job stream at its ceiling — go
to stderr, as before; their method and tool are the caller's strings, cut to
64 printable characters. Stdout carries lines that are not JSON as well —
preflight's report at every start (each check, then `preflight OK`), Bun's
`Started server: …`, and a stop's `SIGTERM: …` or `SIGINT: …` lines (two, and one more for each further signal) — so select
the JSON lines before handing them to `jq`. And one kind of JSON line is no
request's: a listen stream's end, which has `event` where a request's line has
`outcome` (below, under "Traces, metrics and log records", after the count of
open streams, though the line needs no telemetry).

The `agent` is a key's name as the operator wrote it in `MCP_ACCESS_KEYS`: name
keys after the client or device they are for (`laptop`, `claude-desktop`), not
after a person, so the log stays free of names and addresses.

```bash
# every request that did not end `ok`, on each server (the default project's
# containers; another brain's are <project>-mcp-1 and -api-1): /mcp's in the
# MCP server's; the REST core's own, n8n's among them, in the REST core's.
# `has("outcome")` keeps to requests: a listen stream's end is a line with none
docker logs open-brain-mcp-1 2>/dev/null | grep '^{"ts"' | jq -c 'select(has("outcome") and .outcome != "ok")'
docker logs open-brain-api-1 2>/dev/null | grep '^{"ts"' | jq -c 'select(has("outcome") and .outcome != "ok")'
# the listen streams that ended, on a server that holds them
docker logs open-brain-mcp-1 2>/dev/null | grep '^{"ts"' | jq -c 'select(.event == "listen_end")'
# the same, counted by caller and by how they ended, with when the first and
# the last were and the shortest, the median and the longest hold
docker logs open-brain-mcp-1 2>/dev/null | grep '^{"ts"' | jq -sc 'map(select(.event == "listen_end")) | group_by([.agent, .end])[] | {agent: .[0].agent, end: .[0].end, ends: length, first: .[0].ts, last: .[-1].ts, shortest_ms: (map(.held_ms) | min), median_ms: (map(.held_ms) | sort | .[length / 2 | floor]), longest_ms: (map(.held_ms) | max)}'
# every `subscriptions/listen` request: the openings, and beside them the
# listens that opened nothing (one refused at a bound is `refused`, with its
# code; one the SDK refused inside a 200 reads `ok`, like an opening)
docker logs open-brain-mcp-1 2>/dev/null | grep '^{"ts"' | jq -c 'select(.rpc == "subscriptions/listen")'
# the server's starts and stops in order, which the filters above drop: a
# start with no stop since the start before it is a life that ended without one
docker logs open-brain-mcp-1 2>/dev/null | grep -E '^(Started server:|SIG(TERM|INT): )'
```

**Every service in `deploy/`'s stacks has a bounded log**: the json-file driver,
rotated at 10 MB with three files kept (`x-logging` in `compose.yaml`; check 29
of `scripts/check-consistency.ts` refuses a service there without it). Podman takes the same keys
and keeps one file, truncated at the bound rather than rotated: every line
goes at once, so it holds anywhere from nothing to 10 MB (measured on podman
6.0.2). The driver is named per service, so it
replaces an engine-wide default an operator has set (journald, a log shipper's
driver); to keep one, set each service's `logging:` in a second `-f` file
(an anchor is read within its own file, so an `x-logging` there changes
nothing here).

### Traces, metrics and log records

Each request is also an OpenTelemetry span, and each tool call (an MCP
`tools/call`, a REST operation, a plugin's) a span under it (SMD-1849 PR 2b);
each request is also a point on the request-duration histogram and a log
record (PR 2c); each provider call and store operation a span under the work
that made it and a point of its own, and a job's body and a webhook's deferred
work a trace of their own (PR 2d). All three signals are recorded and sent
only when the server's environment names a collector. `OTEL_EXPORTER_OTLP_ENDPOINT` sends all three,
the key's name among a log record's fields; `OTEL_METRICS_EXPORTER=none` and
`OTEL_LOGS_EXPORTER=none` keep it to traces — for a collector that takes only
traces, which would refuse the rest and have their losses said every minute.

| Variable | What it does |
| -- | -- |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | the collector's OTLP/HTTP base URL (`http://lgtm.ob1.internal.:4318`, the observability profile's): spans go to `<it>/v1/traces`, metrics to `<it>/v1/metrics` and log records to `<it>/v1/logs`, as JSON. With none of these endpoint variables set — the default — nothing is recorded or sent, and a request's span and point cost the server well under a microsecond. Each endpoint is read trimmed. One that is no http(s) URL, holds whitespace, or has a query string or a fragment (which `/v1/…` would follow), sends nothing, and the server says so at start |
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, `…_METRICS_ENDPOINT`, `…_LOGS_ENDPOINT` | one signal's URL itself, used as given (a query string kept), over the base: set alone, only that signal is sent |
| `OTEL_TRACES_EXPORTER=none`, `OTEL_METRICS_EXPORTER=none`, `OTEL_LOGS_EXPORTER=none` | that signal off, the others still sent; said at start. Only `otlp` and `none` are read, and a list that names `none` is off: another value (`console`, `prometheus`) is said at start, and the signal goes over OTLP all the same |
| `OTEL_EXPORTER_OTLP_PROTOCOL` (or a signal's own) | not read: every signal goes as OTLP/HTTP JSON, which a collector's port 4318 takes; a value other than `http/json` is said at start |
| `OTEL_SDK_DISABLED=true` | all of them off, with an endpoint set; said at start |
| `OTEL_EXPORTER_OTLP_HEADERS` | headers for the collector (`authorization=Bearer …`) |
| `OTEL_EXPORTER_OTLP_TIMEOUT`, `OTEL_EXPORTER_OTLP_TRACES_TIMEOUT`, `…_METRICS_TIMEOUT`, `…_LOGS_TIMEOUT` | each export's timeout in milliseconds, the signal's own over the shared one; 10 s by default, and held to 1,073,740,823 (about 12.4 days), so that twice it plus 2 s still fits a timer. A value that is no finite number above 0 is ignored: a signal's own falls to the shared one, the shared one to 10 s. Either is said at start (SMD-3277) |
| `OTEL_EXPORTER_OTLP_CERTIFICATE` | the path to a PEM CA certificate, for an https collector with its own; never `NODE_TLS_REJECT_UNAUTHORIZED=0`, which turns off every certificate check the server makes |
| `OB1_OTEL_TRUST_TRACEPARENT=1` | continue a caller's `traceparent`, for a deployment whose proxy sets it. Unset — the default — a request starts its own trace and links the caller's: a caller chooses its `traceparent`, and continued it would choose the request's trace (joining any trace it knows, colliding with another request's line) and, under a ratio, its sampling. The REST core continues one its forwarder carried whatever this says — a forward-scope key in `x-brain-forwarder`, the MCP server's tool call (SMD-2287) |
| `OTEL_BSP_MAX_QUEUE_SIZE`, `OTEL_BLRP_MAX_QUEUE_SIZE` | the span batch's queue and the log batch's, 2,048 by default and 65,536 at most (said at start when held): each item waiting holds memory (a span 1–2 KB measured) |
| `OTEL_BSP_MAX_EXPORT_BATCH_SIZE`, `OTEL_BLRP_MAX_EXPORT_BATCH_SIZE` | the items in one export, 512 by default and the queue at most; a value that is no whole number of at least 1 is ignored, and either is said at start |
| `OTEL_BSP_SCHEDULE_DELAY`, `OTEL_BLRP_SCHEDULE_DELAY`, `OTEL_BSP_EXPORT_TIMEOUT`, `OTEL_BLRP_EXPORT_TIMEOUT` | each batch's delay (5 s for spans, 1 s for log records; 0 sends each as it comes) and export timeout (30 s), each held to 2,147,483,647 ms, past which a timer fires at once |
| `OTEL_METRIC_EXPORT_INTERVAL`, `OTEL_METRIC_EXPORT_TIMEOUT` | how often the metrics are sent (60 s; a value under 1 s is ignored for the 60 s, one past 2,147,483,647 ms held there) and each export's timeout (30 s, at most the interval) |
| `OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE` | cumulative by default; `delta` for a backend that wants it |
| `OTEL_SERVICE_NAME` | the service's name; by default `open-brain-mcp` (the MCP server at `/mcp`, `mcp-server/`, SMD-2287) or `open-brain-api` (the REST core) |
| `OTEL_RESOURCE_ATTRIBUTES` | more of the resource (`deployment.environment.name=home` on a plain brain; a `service.namespace` would make Prometheus's `job` `<namespace>/<name>`); a key it names wins, `service.version` included — but not over a pipeline tier's `deployment.environment.name`, which a canary's env file would otherwise take from stable's |
| `OTEL_TRACES_SAMPLER` | the SDK's sampler; by default `parentbased_always_on`. A request's own trace is a root, so a caller decides nothing — unless its `traceparent` is trusted, when the `parentbased_` samplers follow its sampled flag and `traceidratio` reads its trace id; the REST core trusts its forwarder's, so it samples the MCP server's tool calls as the MCP server does. Under `always_off` a line names a trace no span was exported for |

A timeout, batch or metric setting above that is ignored or held is said at start,
and in `preflight --deep`'s telemetry row, by its name and the value used,
never the value set: it may be a secret pasted into the wrong variable, even
one of digits alone, which parses as a number. Where the value used is a
queue, interval or shared timeout the operator set, that variable is named
instead (SMD-3235, SMD-3277).

In `deploy/`'s compose stacks the MCP server at `/mcp` and the REST core take
`OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_HEADERS`,
`OTEL_RESOURCE_ATTRIBUTES`, the three `OTEL_*_EXPORTER` switches,
`OTEL_SDK_DISABLED`, `OTEL_TRACES_SAMPLER` and its `_ARG`, and
`OTEL_METRIC_EXPORT_INTERVAL` from `deploy/.env` (`x-otel-env`), each empty
— read as unset — where the file names none; the workers take none. Not
`OTEL_SERVICE_NAME`, which would give both one name, nor the per-signal
endpoints, the exports' timeouts, the batch and protocol settings or
`OB1_OTEL_TRUST_TRACEPARENT` (no proxy in the stack sets a `traceparent`): name
those in a second `-f` file.
The `observability` profile below is a collector for them on the stack's own
machine. A pipeline tier's brain (`OB1_TIER`, SMD-1806) adds
`deployment.environment.name` with its tier to its resource, so a canary that
sends to stable's collector is told apart by name.

At start the server says where each signal goes — the variable, the
endpoint's origin and the service's name (held to printable ASCII), so a
credential in the URL stays out of the log — and why any goes nowhere. What is
not sent — an export that failed, one its collector never finished answering,
what a partial success rejected, or what a batch's full queue dropped — is
said on stderr at most once a minute for each signal: how many (`spans`,
`log records`, or `metric exports` — under cumulative temporality, the default,
the next export carries what a failed one held), the origin and the kind (`HTTP 400`,
`ECONNREFUSED`, `DEPTH_ZERO_SELF_SIGNED_CERT`, `timed out`,
`retryable status, retries spent`, `too many exports at once`, `queue full`,
`no answer in time`, `rejected by the collector`, `partly rejected by the collector`) — each kind with its count when a
minute held more than one, five at most and the rest as `others` — never the
error's message or a header. A count held inside a minute is said when the
minute ends; at the stop, what is still unsaid is said, the stop's own
flush's failures included when the flush ends inside its bound, and the full
queues' drops counted exactly. A flush cut at its bound says, by signal, how
many spans, log records and metric exports were on their way or still
batched (`telemetry: 12 spans not sent to http://… (on its way or batched
when the flush's 5000 ms ran out) (SMD-1849)`): a collector that is down is
retried until then, and one that hangs waited on, so that is all that is
known. Metrics count by export: a reading waiting behind an export on its
way at the stop is not counted. An export still unanswered at twice the
exporter's own timeout (`OTEL_EXPORTER_OTLP_TIMEOUT`, 10 s, or the signal's
own) plus 2 s is `no answer in time`, and no longer waited on: its batch moves
on and a flush leaves it. That timeout is an idle one, which a collector
trickling its answer more often than it never lets fire; an export the SDK
retries, after a backoff or a `Retry-After`, ends inside twice it (SMD-2902
PR 2). The SDK still holds such an export's request, in one of the 30 its
exporter allows each signal at once, so under a trickle that never ends every
export after 30 of them is `too many exports at once` until they end. What a
collector answers 200 but rejects (an OTLP partial success) is `rejected by
the collector`, by the count it gives — a metric export partly rejected as
one, `partly rejected by the collector` — and counts that export as failed, so
a stop that meets one since its signal says `not all sent`; the collector's
own message is never said. A throw while the SDK loads leaves the server
serving, said by the error's name alone. The stop sends what is still batched
and the metrics' last reading, and waits for what is on its way, beside
closing its pool, and says which on its own: `; telemetry sent`,
`; telemetry not all sent` (an export of some signal failed since the signal),
`; no telemetry left to send` (nothing exported, or on its way, since the
signal), or `; telemetry not all sent within N ms` (or `: a second signal`) —
never as the pool's. The word is the stop's own, counted from its signal: an
export lost while the stop drains its requests, or in its flush, makes it
`not all sent`; one lost before the signal, such as `no answer in time`, is
said on its own line — at once, when its minute ends, or at the stop with what
is still unsaid — and never in the word, so a stop after one can still say
`sent` (SMD-3297). A span or log record a full queue drops is said as
`queue full`, never in the word, and a stop while the SDK is still loading
counts from its flush. With a metrics endpoint a stop is never
`no telemetry left to send`: the uptime gauge (SMD-3050) is read at every
flush, under either temporality.
The flush has a bound of its own (SMD-2902): 5 s at most, inside what
`OB1_STOP_GRACE` leaves less a second before the kill, and never less than the
pool's (a second, a quarter of one after a cut); a second signal during the
drain gives it the pool's alone, and one after the drain ends it. A collector
that answers in a second or two gets the stop's telemetry when the drain has
left the time (a drain cut at its bound leaves about a second; an export
already on its way can need its answer time twice: the log batch and the
metric reader wait for it first); one that is down adds at most 5 s to the
stop, which then says what it did not send. Where the MCP server has a
listen stream open as its drain finishes, 0.2 s of what the grace leaves the
flush is kept back, for closing the streams after it (SMD-4347): at an
`OB1_STOP_GRACE` of 3 the flush has 1.8 s where it would have 2. Nothing orders
the observability profile's collector after the servers, so a `compose down`
or an upgrade can stop it first.

A span holds the line's values and nothing else: its name (`tools/call
capture_thought`, `GET /v1/thoughts/:id`), `http.request.method` (`_OTHER` for
a method outside the known set), `http.route`, `http.response.status_code`
(only for an answer the client was handed — none for an `abandoned` or a `cut`
request), `http.response.body.size`, `mcp.method.name` (with
`gen_ai.operation.name` and `gen_ai.tool.name` for a `tools/call` of a known
tool that ran — not one refused at its key, nor one that never ran), and
`ob1.door`, `ob1.tool`, `ob1.agent`, `ob1.outcome` and `ob1.code` as the line
has them, `ob1.rpc` only for what `mcp.method.name` cannot say (`batch`, or a
method the `rpc` field writes `other`), and the line's `rev` as
`mcp.protocol.version` where it is a revision, as `ob1.rev` where it is
`unnamed` or `other`, and as neither for a request refused at its key, which
used no revision and may name any (what the request named, as on the line: the
revision used where it was served, the one asked for on a 400 or an
`initialize`; on the span alone: the duration histogram carries
neither, so its series are not multiplied by the revisions served). No `url.*`: the path is a key's or an id's, and
behind the proxy the scheme is not the server's to know. A tool call's span is
`execute_tool <tool>` with `gen_ai.tool.name`, its outcome and its code — the
operation's name is its request's alone, so a backend counts a single MCP call once (a REST operation's and a batch's calls carry none). A
request's span is an ERROR for a 5xx it answered (a 503 `BUSY` refusal
included, as the HTTP conventions have it) or an `error`, `stalled` or `cut`
request, a tool call's for an `error` or a `cut`; `error.type` is its code, else
its outcome. A refusal answered below 500 — a 4xx, or a refusal as a value
inside an MCP 200 — is not an ERROR: the request was served, and `ob1.outcome`
and `ob1.code` say it was refused. A fault — what a tool call throws, on its
span; a webhook's or a worker mirror's, on its request's, which has no tool
span — is an `exception` event with `exception.type` (the error's `name`,
`TypeError`, `PostgresError`) and `ob1.fault.code` where it carries a code
spelled as one (a Postgres error's SQLSTATE, which Bun's SQL keeps in `errno`;
else its `code`, `ECONNREFUSED`): never `exception.message` or a
stack, which can hold a URL, a key or a thought's text. A webhook's message
still goes to the REST core's stderr as its `api hook … fault:` line. Of a
caller's W3C headers only `traceparent` is read — a `tracestate`, its text, is
left behind — and it is a link on the request's span (its trace and span ids,
as the caller sent them), not its parent, unless trusted.

The request-duration histogram is `http.server.request.duration`, in seconds
— to the answer, or to a stream's end — on the HTTP conventions' bounds and on
past ten seconds (30, 60, 300, 600), since a capture through a local model
takes several and a stream can take minutes, to the keepalive's 600 s ceiling. Its labels are the span's
`http.request.method`, `http.route`, `http.response.status_code`,
`error.type`, `mcp.method.name`, `ob1.door`, `ob1.rpc`, `ob1.tool` and
`ob1.outcome`, each from a set the server's own words bound: never
`ob1.agent` or `ob1.code`, an `error.type` that is a fault's code (`FAILED`,
`STORE_UNAVAILABLE`, `EMBEDDING_PROVIDER_ERROR`) or else the outcome, and no `ob1.tool` for a request
refused at its key on either door — that refusal is the key's, not the
tool's — so a backend holds a series per route, tool and outcome, not per
key, and a keyless caller cannot raise a tool's refusal rate. A request's
log record is the line's fields as its body — the same fields stdout's line
has, its `ts` the record's own time — named `ob1.request`, at `INFO` for an
`ok` request, `WARN` for another that is no ERROR, `ERROR` where its span is
one, and carrying its span's trace and span ids, so a collector has the line
without reading a container's log. stdout's line is written all the same.

Inside a tool call, each call to the embedding or chat provider is a client
span under the GenAI conventions' names — `embeddings <model>` or
`chat <model>`, with `gen_ai.operation.name`, `gen_ai.request.model`, the
endpoint's `server.address` and `server.port` (never its userinfo or path),
and `gen_ai.usage.input_tokens` and `gen_ai.usage.output_tokens` where the
answer says them; no `gen_ai.provider.name`, since an OpenAI-compatible
endpoint does not say whose it is — and a point on
`gen_ai.client.operation.duration`, in seconds on the conventions' bounds and
on to 327.68 s, labelled with the operation, the model, the host and port and,
for a call that failed, its `error.type`: the provider's status (`503`;
`_OTHER` outside 300–599, so a provider cannot mint a series per status),
`timeout`, `invalid_body` (a 2xx that is no JSON), or the runtime's code
(`ECONNREFUSED`). A call the egress gate refuses is never made, and has none.
The decide tier's calls are client spans the same way, `decide <model>` with
`gen_ai.operation.name` `decide` (SMD-3379 PR 2b-2a), the model `?` unless
`OB1_JEV_MODEL` names it. They are the REST core's: its genre classifier asks
the tier live on a capture where `OB1_JEV_BASE_URL` names one, while the
workers' calls export nothing and preflight dials the tier after its telemetry
is sent. Every one of these points also carries `ob1.call.class`, `live`
inside a request and `background` outside one. The provider alert leaves the
decide tier's out ("Alerts" below).

Every model call through the seam, whatever makes it, is also one point on
`ob1.model.call.duration` where telemetry runs (SMD-3379 PR 2b-2a): its own
time from when its exchange starts, a wait for a slot not in it, in seconds on
the same bounds, labelled `ob1.model.type` (`embed`, `chat`, `decide`), the
model, the host and port, `ob1.call.class`, `ob1.call.purpose` (`capture`,
`extraction`, `judge`, `writer`, `decision`, `probe` and the like), `ob1.pass`
where a worker's pass made it, and how it failed, in the provider point's
words (a status, `timeout`, `invalid_body`, the runtime's code). Extraction's,
the judge's and the writer's calls throw their own errors, so theirs read
`TimeoutError` for their own deadline and, for a body that is no JSON,
`SyntaxError` (the judge's, the writer's) or `Error` (extraction's stream,
read empty). In the servers the point stands beside the provider's own, adding
the purpose; it also counts the calls no `gen_ai` point counts — extraction's,
the judge's and the writer's — in any process that runs telemetry, which today
none does, so theirs are on the pass stamps below.

Each background call's ask for a slot under `OB1_BACKGROUND_SLOTS` is a point
on `ob1.model.slot.wait.duration`, whether it waited or not: its time in
seconds from a millisecond to five minutes, by type, model, host and port,
pass, `ob1.slot.outcome` — `held` (a slot taken), `open` (the semaphore's
database did not answer, so it ran without one) or `stopped` — and
`ob1.slot.waited`, false for a slot taken at once. These points are recorded
where telemetry runs: the servers, where a collector is named
(`OTEL_EXPORTER_OTLP_ENDPOINT`). The claim engines under `--follow`, the sleep
scheduler and board-sync under `--trigger` run none, so each one's pass stamp
carries its tallies instead (`models` on `heartbeat:*`): its calls by pass and
class, how many failed, their own time, and their asks for a slot by how each
ended and how many waited, which `brain_info`'s Model calls row says. The
servers' own background calls (the vector mender, the provider reprobe, a
detached job) are in the metrics alone, and without a collector nowhere; a run
that stamps nothing — a claim engine's one-shot run, the weekly digest, the
evals — is measured nowhere.

Each operation the core calls on the store is a client span named for the
operation (`matchThoughts`, `captureThought`) — one span per operation, not
per query: no query's text is read, so a span cannot name its SQL, and
`pg_stat_statements` times each SQL statement (the observability profile's
exporter, below) — with `db.system.name`
(`postgresql`), `db.operation.name` and `ob1.store` (`sql` or `postgrest`),
and a point on `db.client.operation.duration` labelled with the same, on
bounds finer than the conventions advise and on to 60 s. On the SQL store a
fault's SQLSTATE is its `error.type` and `db.response.status_code`
(any other fault's code or kind its `error.type`), and its time includes the
pool's wait. No query or parameter is on it. A plugin's transaction is an
internal span, `pluginTx`, with `ob1.plugin`, and no point: its time is the
plugin's own code and SQL, and the operations it calls are spans and points
of their own. The key's registry lookup (`resolveAgent`) runs before
any tool call, so its span is under the request's.

A job's body (`scan_thoughts`) starts a trace of its own, `job <kind>`, linked
to the tool call that started it rather than under it, since it runs on for
minutes after that call has answered; its provider calls and store operations
are its children. A job its timer fails ends its span then, an error with the
job's code (`JOB_TIMEOUT`). Each job is one point on `ob1.job.duration`, in
seconds to an hour, by `ob1.job.kind` and how it failed. A webhook's deferred
work, which runs after its answer, is a trace of its own the same way:
`defer <plugin>`, linked to its delivery's request, with `ob1.defer` (`work`);
a failed delivery's undoing of it (`discard`) runs before its 500, so it is
that request's child. The stop ends whatever of these is still open as `cut`,
with its request — after a drain that finished too, for work the drain does
not count (a store call outside any request). The pool's connections in use
are not counted here: Bun's client does not say them, and the observability
profile's Postgres exporter reads them from the database
(`pg_stat_activity_count` by state). Nor is the workers' traffic: `db/`'s
passes (entity extraction, the consolidation judge, the re-embeds) make the
heaviest provider and database calls, and install no OpenTelemetry, so a
provider-latency panel shows the servers' calls alone (SMD-2910).

A server that holds listen streams (the MCP server, since SMD-4347's last PR
turned them on) says how many are open, in two places (SMD-4458).
A server that holds none, as the REST core, sends no such series and has no
such field. A stream
is open from the answer that holds it until its connection ends, the server
stops, or the server ends it: because its caller no longer stands, because an
operator orders its caller's streams ended, because the grant its caller's
token was issued under has ended, or because that token named no grant and
has lapsed, once `auth` issues tokens that name one (each below).
Whether its client still reads it is not asked. A client that is frozen keeps
its place. A client that has vanished keeps it until whatever faces it gives
up on it: a quarter of an hour where that was a Linux kernel or a podman
machine's network proxy, and not measured for a tunnel or a TLS proxy (below).

Whether each caller that holds a stream still stands is asked once a minute
(SMD-4493), on a server that holds streams: the MCP server asks the REST core,
under its own forwarder key, by each caller's name and a digest of its key. A
caller whose key the agent registry has revoked (`revoke_agent_key`), whose
line has gone from `MCP_ACCESS_KEYS`, or whose key was rotated has the streams
opened under that key ended at the next pass: a minute at most, and that
pass's requests, which have ten seconds each. A pass is one request, unless the
callers' names are long enough to need more; the streams are ended once
every request of the pass has its answer or its ten seconds. Each stream is
sent a closing frame, its place comes back, and its end is `revoked` (below).
A token caller's streams are ended when the registry revokes it, or when the
grant its token was issued under ends (the pass's second question, below),
and not when its token lapses, but for a stream whose token named no grant
(below). A caller renamed, or one whose scope changed, keeps its
streams, and so its client keeps the list of tools it had (measured with
Claude Code, SMD-4347: a session held 67 tools where its key's new scope
listed 35). Its calls are held to the new scope all the same: the MCP server
reads a key's scope from the REST core at each request, by the code.
Recreating `mcp` after such an edit (`up -d --force-recreate --no-deps mcp`,
with the `-f` files, the profiles, the env file and the `-p` the stack was
started with) ends every stream with its closing frame, and a connected
Claude Code session listed again 6 seconds on (one session, once), one of its
reopens in the hour (below). An operator's order on that one name
(`end_listen_streams`, below) ends that caller's streams alone, and Claude
Code opened its stream again and listed after one; an order was not run for a
scope edit. A caller whose streams were ended and that asks again is refused,
but for two cases in which it is admitted once more and ended at the pass
after: a lookup of its key already in flight, and a registry that cannot be
reached at that request. A key's line dropped by mistake and put back ends
that caller's streams all the same, where a pass was answered while it was
gone; and a client that is then refused its
stream might not ask again (Claude Code asks three times and no more,
measured): a caller refused by mistake has no stream until its session
restarts.

With no answer no stream is ended as a revoked caller's or under an
operator's order. What the pass's second question ends, below, it ends all
the same.
The MCP server writes one line as that begins, on its stderr (`docker logs` of
`mcp`), and none while it lasts:

```
listen pass: the REST core did not say which callers stand (<cause>): no listen stream is ended as a revoked caller's or under an operator's order meanwhile, and it is asked again every 60 s
```

and one as it ends, `listen pass: answered again, N s after it first had no
answer`. The cause is one of:

| `<cause>` | What it is, and what to do |
| -- | -- |
| `the REST core was not reached`, `no answer within 10 s` | `api` is away, starting or slow: its own log says why |
| `503: the agent registry not read` | The database is away, or the registry's tables are held by a lock. Behind a pooler in statement mode the read never answers, being a transaction: give `api` a pooler in session or transaction mode, or none |
| `401: the forwarder's key refused, …` | `OB1_FORWARDER_KEY` is no forward key of `api`'s `MCP_ACCESS_KEYS`, or was revoked in the registry. Every caller's request is refused meanwhile too: mend the key |
| `404: this REST core has no such route, …` | `api` is a release from before SMD-4493: upgrade it with `mcp` |
| `413: …`, or `a 200 that does not give each caller asked back with its standing` | Not the stack's own answer to this server: something between `mcp` and `api`. A 413 is also one caller's name past the route's bound on a body, and that caller's streams are never ended by a pass |
| a bare status, as `500` | `api`'s own answer of that status. A 500 is a fault in `api`, an unreadable key list among them: its log says which. A 400, 403 or 405 is a request the route does not take, as `mcp` and `api` of two releases may make |

Each of these lines is also a log record where log records are sent:
`ob1.listen_pass`, at `WARN`, and at `INFO` for the line that says a pass was
answered again; under no span. Its body is the line as `message` and what it
says as fields: `door`, `event` (`listen_pass`), `state`, and, by the state,
`cause`, `requests` and `unanswered`, or `after_s`, or `streams`, or `error`.
The two lines of an operator's orders unread (below) are such records too:
`state` is `orders_unread`, with `cause`, `requests` and `unread`, and
`orders_read`, at `INFO`, with `after_s`.
So are the four lines of the pass's second question (below):
`grants_unanswered`, with `cause`, `requests` and `unanswered`;
`grants_answered`, at `INFO`, with `after_s`; `ungranted`, with `streams`;
and `grant_listed`, at `INFO`, with `grant` and `streams`.
Loki carries no label for a record's name, so the body's
`"event":"listen_pass"` is what finds one. On the container's own stderr a
line is lost when the container is recreated.

An outage lasts until a pass is answered whole, every request of it: one
answered in part keeps it open. Its cause is the first one met, and
is not said again if it changes, so the cause named may no longer be the
cause. While one is open the server goes on asking once a minute even when no
stream is held (then of no caller), so that the outage ends when the REST core
answers again and not whenever a stream is next held. That asking has no end
of its own: where the cause does not clear, it goes on for as long as `mcp`
runs, until the cause is mended or `mcp` is restarted, which then holds no
stream and no outage. Of `api`'s own answers to it, a 503 whose code is
`STORE_UNAVAILABLE` (the read of the callers failed) is a failed request,
`error` by its outcome, and counts toward the REST core's failed requests
("Alerts", below); a 503 `BUSY` (the forwarder's own key could not be looked
up), a 401 and a 404 are refusals, and do not. The server's line gives both
503s the one cause. With the database stopped, each of the route's 25 answers
was `STORE_UNAVAILABLE`, and the REST core's own rule fired some 8 minutes in
(measured on a scratch stack); which of the two a lock on the registry's
tables answers was not read. `listen`'s `pass` says since when (below), where
keyed `/health` shows `listen` at all: with the REST core away, or the
forwarder's key refused, it answers `ok` with no record.

Where the server sends metrics, one says how long in every case:
`ob1.mcp.listen_pass.unanswered`, a gauge in seconds with no label
(`ob1_mcp_listen_pass_unanswered_seconds` in the profile's Prometheus,
measured on a scratch stack). It is the outage's age, counted from the pass
that first had no answer, and read while a caller holds a stream. It reads 0
once a pass is answered whole, while no caller holds a stream (one held for a
caller with no digest is not asked of, and does not count), and from the end
of the stop's drain; a server restarted while the REST core is away holds no
stream, and reads 0. It is not one stream's age: a stream opened late in an
outage reads the whole of it, and one opened in the minute after the REST
core is well again reads it until the next pass is answered. A server that
ends without a last export, a killed one among them, leaves its last reading
for Prometheus's lookback, five minutes, as its stream count is left
(below). A pass that throws is said by its line and its record, and not by
the gauge. An alert rule reads it ("Alerts", below), and a panel of the
dashboard's Requests row shows it.

Where a pass asks in more than one request and only some have no answer, the
line says so: `listen pass: the REST core did not say whether some callers
stand, in N of its M requests (<cause>): none of their listen streams is
ended as a revoked caller's or under an operator's order meanwhile, …`. Another line, `listen pass: failed, <an error's name>; made
again in 60 s`, is a fault of this server's own, written at each pass that
throws. A stream held for a caller that the REST core's `whoami` gave no
digest for, as a REST core from before SMD-4493 gives none, is never asked of
the REST core, and is not ended as a revoked caller's or under an order: one
line says so, written once for as long as any is held (`listen pass: N listen
streams held for a caller …`). Where its token names a grant, the second
question (below) is asked of that grant all the same. Each of these lines is a
log record too, as the outage's own two
are.

The same pass asks a second question, of the authorization server: which of
the grants its listen streams were opened under have ended (SMD-4493). It is
asked where the stack runs that server (`--profile auth`). A stream opened
under an OAuth token
keeps the grant that token names ("Authorization server", below). The MCP
server asks the authorization server's admin listener, `POST /ended-grants`
on port 3001 of the mesh, as the `mcp` client (`OB1_AUTH_SECRET_MCP`). It asks
of the grants its streams name, in one request: the server holds 256 streams
at most and the route takes 256 grants. The route takes a tier's credentials
too (`mcp-canary`, `mcp-working`), and no MCP server asks under them. While no
stream names a grant nothing is asked, but for a time with no answer (below).
So against an `auth` built before SMD-4493, whose tokens name no grant, the
question is never asked, and the line to look for is the one for streams whose
token named no grant (below).

A grant the authorization server lists as ended has its streams ended at
the pass that is told of it: each is sent a closing frame, its place comes
back, and its end is `grant_ended` (below). When a grant is listed depends
on how it ended:

| How the grant ended | When its streams are ended |
| -- | -- |
| You revoked it on the GUI's page of grants | At the next pass: a minute at most, and that pass's requests, which have ten seconds each |
| The authorization server ended it, for a refresh token or an authorization code used twice | The same |
| Its client signed out of it | At the first pass 600 s or more after the sign-out, when the grant is listed and its last token has lapsed |

The pass writes a line for each grant it is told is listed, by the grant's
digest ("The line for a listed grant", below).

The two questions are sent side by side, and the pass ends streams once both
have their answers or their ten seconds. Neither depends on the other's
answer: with the REST core away a listed grant's streams are ended all the
same, and with the authorization server away a revoked caller's are. With
either away, that pass's ends come up to ten seconds later. A stream whose
caller is revoked and whose grant is listed at one pass is ended `revoked`.

**What the server remembers.** For 11 minutes after it is told that a grant
is listed, a minute past the ten an access token lasts, the MCP server
refuses a listen under a token of that grant, `LISTEN_GRANT_ENDED` (below),
and asks of the grant no more. It learns only at a pass, and only of a grant
that a held stream names; it does not ask as a listen arrives. So a listen
under a grant that ended since the last pass is admitted, and its stream
ended at the next. `mcp` restarted has forgotten what it was told, so a token
of an ended grant, still good, opens a stream once more, which the
next pass ends (seen twice on a scratch stack). It remembers 1,024 grants at
most, the one told longest ago forgotten first, and a grant forgotten is
asked of again where a stream names it.

**With no answer from the authorization server,** no stream is ended for its
grant. The MCP server writes one line as that begins, and none while it
lasts:

```
listen pass: the authorization server did not say which grants have ended (<cause>): no listen stream is ended for its grant meanwhile, and it is asked again every 60 s
```

and one as it ends, `listen pass: the authorization server says again which
grants have ended, N s after it first did not`. The cause is one of:

| `<cause>` | What it is, and what to do |
| -- | -- |
| `the authorization server was not reached`, `no answer within 10 s` | `auth` is away, starting or slow: its own log says why |
| `503: the list of ended grants not read` | The authorization server could not read its list of ended grants. Its log has a line for each such answer, `the list of ended grants could not be read for the admin listener: …`, which names what failed. A revocation on the page of grants and a client's sign-out fail with it, each `grant <id> was not ended: …`; with the list alone damaged, sign-ins and refreshes went on (run in process, SMD-4493). Mend the store ("Custody and backups", below) |
| `401: this server's credentials refused there, …` | `auth` holds another `OB1_AUTH_SECRET_MCP` than `mcp` was started with, as when the secret changed in `deploy/.env` and `auth` alone was recreated. The trade of a caller's token is made with the same secret, so token callers' requests fail too, each once the trade kept for its token has lapsed: recreate `mcp` and `auth` from the one env file. Or `auth` was rolled back to a build with no such route while streams name grants: rebuild it ("Upgrades", under "Authorization server" below) |
| `429: this server's address turned away for a while, …` | The admin listener turns an address away for the rest of 15 minutes after twenty requests whose credentials it refused. A pass a minute makes fifteen in that time, so a wrong secret alone reads 401 at every pass and never this (40 passes, run in process): for a 429, something else at `mcp`'s address was refused there too |
| `400: …` or `413: …` | A question the route does not take: `mcp` and `auth` of two builds |
| `a 200 that does not give each grant asked back, listed or not` | Not the authorization server's own answer to this question: something between `mcp` and `auth`, or the two of two builds |
| a bare status, as `500` | The authorization server's own answer of that status, whose log says why; or a redirect's, which is not its own, and which this server does not follow |

This outage and the REST core's are two: each has its own lines, and either
may be open without the other. This one lasts until its question is answered
whole. Its cause is the first one met, and is not said again if it changes.
While it is open the server goes on asking once a minute, of no grant where
no stream names one, so that it ends when the authorization server answers
again; `mcp` restarted holds no outage. A grant that ends meanwhile is listed
all the same: its streams are ended at the first pass that is answered, and
until then `end_listen_streams` ends them, by their caller's name.
Where the server sends metrics, two series of their own tell of this
outage (SMD-5037). The first is a gauge of how long:
`ob1.mcp.listen_pass.grants_unanswered`, in seconds with no label. It is
this outage's age, counted from the pass that first had no answer. It
reads 0 once this question is answered whole at a pass, and from the end
of the stop's drain. Unlike the gauge above, it reads on whether or not a
held stream names a grant (the maintainer's choice of 2026-12-15). Such an
outage can only begin while one does; once the last has gone the server
asks on, of no grant, and the gauge reads until that is answered. The
second is a count of the streams that such an answer could end:
`ob1.mcp.listen_streams.granted`, how many held streams name a grant, an
up-down counter with no label, and a part of the count of all the streams
(below). Two streams of one grant are two. A key caller's stream, and one
under a token that names no grant, are none. The count reads 0 from the end
of the stop's drain too. So this gauge, when it is above 0, says that the
authorization server is not answering this server, and the count above 0
beside it says that streams are kept meanwhile that an answer might end.
In the profile's Prometheus the two are
`ob1_mcp_listen_pass_grants_unanswered_seconds` and
`ob1_mcp_listen_streams_granted`, each with its server's `job` and
`instance` (read on a scratch stack, SMD-5037). A server that ends without
a last export leaves its last readings for Prometheus's lookback, five
minutes (measured: a server killed in an outage, its gauge at 675 s and
its count at 1, was read so until between 296 and 301 s after the kill). A
server restarted while the authorization server is away reads 0 until a pass
of its own has no answer, which needs a stream that names a grant: where it
can trade no token, `auth` unreachable or refusing its secret, none opens, and
it reads 0 for the rest of the outage. A pass that throws is said by its line
and its record, and not by the gauge: one that throws before it has kept all of
its answers, or as it writes the line that says an outage is over, can
leave an outage open by the gauge while passes throw, whatever the
authorization server answered. With the machine's clock set back past the
outage's start, this gauge reads 0 until the clock passes that start
again, as the gauge above does of its own. A server that trades no OAuth
token has no such question, and sends neither series.
`listen`'s `pass` on keyed `/health` says since when, under `grants`
(below). An alert rule reads the two together ("Alerts", below), and the
dashboard shows each in its Requests row: the count as **Listen streams
naming a grant**, and the gauge beside it as **Listen pass unanswered by
the authorization server**. With `auth` stopped for four and a half
minutes on a scratch stack, the cause read `no answer within 10 s`, every
stream was kept, and the line that ended it read 300 s (measured once,
SMD-4493). Stopped for eight minutes with one stream held under a grant,
the first pass with no answer began 23 s after the stop, `grants`'
`unanswered_since` was that pass's start, the gauge read above 0 at the
export after it, and the line at the outage's end read 480 s (measured once,
SMD-5037). With `auth` away no token is traded anew: one traded before is
served until it lapses; a listen under a token that had lapsed was
answered 503, and no stream opened (measured once, 640 s into such an
outage). With the list alone unreadable a sign-in went through, and its
stream was counted.

**Ended grants that no listing reaches.** For each of these the question is
answered, "not listed": the streams are kept, and no line says so.
`end_listen_streams` ends them, by their caller's name.
- A grant that lapses at its 30 days is not listed.
- A grant ended while `auth` was a build with no list is not listed after the
  rebuild either.
- A grant whose end the list could not be written for ("Authorization
  server", below: `grant <id> was not ended: …`) is not listed until you
  revoke it on the page of grants.
- After the store is wiped, no grant is listed, and every grant is gone: a
  client's token is good for no more than its ten minutes, and its stream
  stays.
- After the store is restored from a copy, a grant ended since the copy was
  taken is live again, and no longer listed: revoke it on the page of grants,
  which lists it and ends its streams. A grant made since the copy is gone,
  and not listed.

A restore has one case the other way. A grant it brings back live, whose end
this server had been told of, is refused its listens for what is left of the
11 minutes, each a `LISTEN_GRANT_ENDED` line; its client, refused three
times, may ask no more until its session restarts.

**The line for a listed grant.** At each pass that is told a grant is listed,
the MCP server writes one line for that grant (`1 listen stream` where N is
1):

```
listen pass: the authorization server lists grant <digest> as ended: N listen streams ended for it
```

The digest is the one in the authorization server's own line for the grant's
end ("Authorization server", below: `(digest <digest>)`), and it is what joins
the two logs: from this line, the digest leads to the grant's id, its client
and how it ended. N is how many streams were ended for that grant at that
pass. It is 0 where none was left to end for it: its caller was revoked too,
and the stream ended `revoked` at that pass; or its client closed it while
the pass waited for its answers. No other line of the MCP server's names a
grant. This one puts a grant's digest in the MCP server's log, and in the log
records sent to the collector, for whoever reads either.

The line is on `mcp`'s stderr, straight after the end lines of its pass,
which are on `mcp`'s stdout. It carries no time of its own:
`docker logs -t open-brain-mcp-1` gives it the container's, beside the
ends', and its log record has one, found by `"state":"grant_listed"` or by
the digest.

The line joins a grant to a count, and not each end to its grant. It names no
caller and no stream, and a `grant_ended` end's line names no grant:

- **One grant listed at a pass:** the `grant_ended` ends of that pass are its
  streams, but for the last case here.
- **Grants of different clients listed at one pass:** each line's digest
  leads to its client, in the authorization server's line, and each end
  names its caller by that client.
- **Two grants of one client listed at one pass:** the lines say how many
  streams each grant lost, and not which stream was whose. The ends name the
  one caller for both.
- **A `grant_ended` end with no such line at its pass:** a stream found under
  a grant the server still remembers. The line is at the earlier pass that
  was told of the grant. The server refuses a listen under a remembered
  grant, so no such stream should come to be held.

No line for a grant that ended means that no pass was told of it. The pass
asks only of the grants its held streams name, so the usual reason is that no
stream was held under the grant. The others:

- the authorization server gave no answer, which has its own line (above);
- the grant is one that no listing reaches (above);
- the stream's token named no grant (below);
- its client signed out, and the ten minutes are not up;
- `mcp` was restarted or recreated before its next pass: its streams ended
  with it, and a recreated container's log is gone.

The line is written again where the server is told of a grant again: a
stream names it after the server has forgotten it. Its count is then of the
streams opened since.

**A stream whose token named no grant.** An `auth` built before SMD-4493
issues tokens that name no grant. A stream opened under one has no grant to
ask of, and no grant's end reaches it. The MCP server says so in one line,
written once for as long as any such stream is held: `listen pass: N listen
streams held under a token that names no grant, …`. It counts them and names
no caller. What to do is rebuild `auth` ("Upgrades", under "Authorization
server" below). Once `auth` issues tokens that name a grant, the MCP server
ends such a stream itself, `ungranted` (below), at the first pass at which
two things hold: the stream's own token has lapsed, and a token that names a
grant, any caller's, has been traded since the stream was opened. Its
client's token has lapsed by then: a request under it is refused, and a
client that refreshes first has none refused. Claude Code had none refused
in two runs at 2.1.345, headless: idle in one, it refreshed as it went to
ask again; in the other it had refreshed for a call 13 seconds before.
Each time its stream was open again 6 seconds after the end. The stream it
then opens names its grant.
- Until `auth` is rebuilt no such token is traded, and no stream is ended so:
  `end_listen_streams` ends one, by its caller's name. Keyed `/health` names
  the callers that hold streams (`listen`'s `callers`, below), a token
  caller as `oauth:…`. It does not say which of them holds such a stream:
  until the rebuild, every token caller's is one.
- After the rebuild, a stream whose client asks nothing more is kept until
  some token caller's token is next traded, as at a sign-in or at the first
  request under a refreshed token. On a server whose one session is idle,
  that may be never.
- If `auth` alone is rolled back to a build before SMD-4493, tokens that
  name a grant are still traded for up to ten minutes. A stream opened under
  a token that names none, before the last such trade, is ended once, at its
  token's lapse, and the one its client opens next names no grant either.

A key caller's stream is under no token, and is none of these.

An operator can order one caller's streams ended (SMD-4493): the lever short
of restarting `mcp`,
for streams whose clients are gone. It is the REST core's
`end_listen_streams`, a tool and `POST /v1/listen-streams/orders`, for a key
classified `operator` alone, with the caller's whole name as `listen` shows it
on keyed `/health` (below) and a reason; `server-portable/README.md` has the
operation whole.

In short, with a caller at its bound and its clients gone: read the caller's
name under `listen` on keyed `/health`, and call the tool with the operator's
key, from an MCP client that holds it or by hand:

```bash
curl -s -H "x-brain-key: $KEY" -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"end_listen_streams","arguments":{"name":"<the name under listen>","reason":"<why>"}}}' \
  http://127.0.0.1:${SERVER_PORT:-8000}/mcp
```

Within about a minute `mcp` writes a `listen_end` line whose `end` is
`ordered` for each stream it ended, and the caller's count under `listen`
falls. If nothing has happened two minutes on: hold the name against `listen`,
letter for letter; look in `mcp`'s log for a `listen pass:` line; and the
restart is the other lever. What follows is each of those at length.

The order is a row in the database. The MCP server reads it on the same
once-a-minute asking, and ends the streams held under that name that were
opened before the order, whatever key each was opened under: a minute at most,
and that pass's requests. A caller whose streams are all held under no digest,
as a REST core from before SMD-4493 gives none, is not asked of, and no order
reaches it. Each stream the order ends is sent a closing frame, its place
comes back, and its end is `ordered` (below). That end is the one record that
an order was applied: the operation's answer says the order was made, not what
it ended, and an order for a name that holds no stream ends none. A stream the
caller opens after the order is kept, a clock set back aside (below). The
order keeps no caller out: a client that is still there opens its stream again
at once, one of its reopens in the hour, and to keep a caller out its key is
revoked.

What an order costs: the caller's live streams go with the dead, and each live
client opens its stream again, one of the five reopens in an hour after which
Claude Code's documentation has it wait about six hours for a new list of
tools, its calls going on meanwhile (below). So a second order on one name is
refused for 20 minutes, which holds a name to four in any hour. Any key
classified `operator` can give the order against any caller, whose name every
key that may call `brain_info` reads on keyed `/health`; a default install's
one key is the coding client's and is of that kind (`docs/work-claims.md`,
"Keys", has the steps that give sessions a key of the agent's kind).

Each order is applied once. The server remembers the order it last applied to
a name, and places an order in time by its age as the database read it,
counted back from when the pass asked. That is no later than it was made, so a
stream opened after an order is not ended by it. One opened in the moment
before it, less than the pass's request took, can be missed, and the order is
then spent: the next may be made once the 20 minutes have passed, and the
restart is the other lever. The machine's clock set back around an order, or
set either way while a pass is asking, can misplace the order by up to what
it was set: a stream opened after the order is ended, or one opened before
it is missed (`docs/mcp-listen-streams.md`, decision 4, "Why
that clock", has each case). An order made before `mcp` last started ends
nothing: every stream that server holds was opened after it. A caller that no
longer stands and is ordered too has the streams under its key ended as
`revoked`, and any other under its name as `ordered`.

An order reaches `mcp` only on a pass that is answered. While the REST core
does not say which callers stand (above), no order is applied, and the lever
is the restart again. Where an answer says that and does not give the
orders, a revoked caller's streams are ended all the same, no order is
applied from that answer, and the server writes one line as that begins:

```
listen pass: the REST core said which callers stand and not which an operator has ordered ended, in N of the pass's M requests (<cause>): an order ends no listen stream meanwhile, and is applied by the first pass that reads it
```

and one as it ends, `listen pass: an operator's orders are read again, N s
after an answer first gave none`. The cause is one of:

| `<cause>` | What it is, and what to do |
| -- | -- |
| `the REST core could not read them` | `api` could not read the orders, and its own log has a line for it (`callers/standing: an operator's orders to end listen streams could not be read (…)`): the database away for that read, the orders' table held by a lock, or migration 160 not applied |
| `its answer says nothing of them, …` | `api` is a release from before the orders: upgrade it with `mcp` |
| `an order that is not of the route's shape` | Not the stack's own answer to this server: something between `mcp` and `api`, or the two of different releases |

Both lines are log records, as the pass's others are. No metric and no alert
reads them, and keyed `/health` does not say them: an order that has ended
nothing two minutes on is looked for in `mcp`'s log. The cause named is the
first one met, and is not said again if it changes. With no stream held
nothing is asked for the orders' sake, where through an outage the server goes
on asking. A time of orders unread is over, with no line, at a pass that has
no caller to ask of: no stream held, or only streams held under no digest. The
first line is written again if a caller is asked of again and the orders are
still not given. So the second line, where there is one, counts a time through
which a caller was asked of at every pass.

An order that was read and ended nothing writes nothing at all: no `ordered`
end, and neither of the two lines. The name is taken as given, so a name
mistyped, or one that holds no stream opened before the order, reads the same
in the log as an order made a moment ago. `listen` on keyed `/health` has
each name whole, to hold the order's against.

No operation lists the orders. They are read in the database:

```bash
podman compose -f deploy/compose.yaml exec postgres psql -U postgres openbrain -c "SELECT id, name, ordered_by, ordered_at FROM listen_stream_orders ORDER BY ordered_at DESC LIMIT 5"
```

An `ordered` end whose name and time fit no row there (a line's `agent` is
the name's first 64 characters) is not the stack's own doing: whatever
answers `mcp` in `api`'s place, at its `OB1_REST_URL`, can end streams by
name, as it could already by saying `revoked` of a caller.

As a metric, `ob1.mcp.listen_streams`: the total, with no label of its own, an
up-down counter, `ob1_mcp_listen_streams` in the profile's Prometheus (measured
on its image). It carries neither bound: `listen`, below, says both. It is a
sample: the first one export interval after the start, then at each export
(every 60 s unless `OTEL_METRIC_EXPORT_INTERVAL` says), and once more at the
stop's flush. From the end of the stop's drain it reads 0, so that the series
ends on 0: the stop then serves nothing new and is about to close every stream,
after its flush where the drain finished, which a collector that is slow to
answer can make 5 s. Each start is a new series, told from the last by
`service.instance.id` (and, across an upgrade, the version). Three things
follow. After a restart a sum over servers reads 0 until the new server's first
export, though its clients may be back in seconds. A server that stops inside
its first interval sends that 0 and nothing else, so one that restarts more
often than it exports reads 0, or nothing, however many streams each life held.
And a stop whose flush does not get its last export out (a collector that does
not answer, or is still answering the export before it when the flush's bound
runs out; a kill) leaves the count before it as its series' last. Prometheus
goes on reading that for its lookback, five minutes unless set otherwise, and a
sum over servers is too high for as long (measured on the image: three streams
open at a kill were still counted beside the next server's one 286 s on, and no
longer at 302 s; and at an upgrade that changed the dashboard, where compose
replaced the collector along with the MCP server, two streams the old server had
closed were still counted beside the new server's one 296 s on, and no longer
at 317 s, SMD-4347). The observability profile's dashboard shows that sum, as
**Listen streams open** in its Requests row (below), and the panel's
description says the same.

On its keyed `/health`, as `listen`, read as the route answers: `open`, the two
bounds (`max` for the server and `perCaller` for one caller) and `callers`, one
`{ name, open }` for each caller that holds a stream, the most first and equal
counts in name order; `open` is their sum. And `pass`, of the asking above:
`answered`, when the REST core last answered a request of a pass, and
`unanswered_since`, when the pass was made that first had a request with no
answer, set until a pass is answered whole. `answered` is null until a pass
has been answered, which a server that has held no stream has never had, and
`unanswered_since` whenever no outage is open.
It stands through a time with no stream held, the REST core still
being asked then, of no caller. Where the server trades OAuth
tokens, `pass` has `grants` too (SMD-5037): the same two, of the pass's
second question ("The same pass asks a second question", above). There
`answered` is when the authorization server last answered a request of that
question, and `unanswered_since` when the pass was made that first had one
with no answer. A pass with no grant to ask of and no such outage open asks
nothing, and leaves both as they were, so `answered` is null on a server
none of whose streams has named a grant. A server that trades none has no
`grants`. `listen` rides on the brain's record,
so where the route answers `ok` there is no count, and the metric is the only
reading: with the REST core away (that request's line is `error`, `FAILED`),
with the key not cleared within the deadline, and for a key that may not read
the record (each of those a line `refused`, with no code). Any key that may
call `brain_info`, a read key included, sees every caller's name. A token is
shown `ok` there and never the record, and so is a capture key, whose own
streams are listed all the same. A caller is a name, and every session of one
key is one caller: a key's is the name it has in `MCP_ACCESS_KEYS`; a token's is
`oauth:` and its subject, with `+` and its client where it signed in through
one, and that client may be an https URL. A line's `agent` is that name as a
log line carries one, its first 64 characters with anything outside printable
ASCII as `?`, so a long name is matched by its start.

A listen refused at a bound is a line whose `outcome` is `refused` and whose
`code` is `LISTEN_SERVER_FULL` or `LISTEN_CALLER_FULL`. A request's client was
told "Subscription limit reached" in a JSON-RPC error; a notification's was
told nothing, its answer a 202. The server's bound is asked first, so a caller
at its own bound on a full server is `LISTEN_SERVER_FULL`. `listen` is what to
read the line against, as it is when asked, not as it was at the refusal. No
setting changes the bounds. A place comes back when a client closes its
stream, its connection ends, or the server ends the stream, of a caller
that no longer stands, under an operator's order, of a grant that has
ended or under a lapsed token that named no grant, and not before: a
caller at its bound has that many streams open, or left open. Recreating
`mcp` (`up -d --force-recreate --no-deps mcp`) ends every stream, and is no
lever to pull twice. What a client
does when its stream ends is its own: Claude Code
asks again 6, 8 and 12 seconds on and then stops asking (measured, SMD-4347),
its documentation says five reopens in an hour make it wait about six hours,
and no other client has been measured. Of what the documentation says,
measured against a probe (SMD-4493): with its stream ended every 15 seconds,
and in another session every 20, Claude Code opened a stream again five
times, and after the sixth end made no attempt in the 75 and the 90 seconds
watched. The six hours were not watched.

A listen refused for its grant is a line whose `outcome` is `refused` and
whose `code` is `LISTEN_GRANT_ENDED` (SMD-4493): its caller came by an OAuth
token, and the grant that token was issued under has ended at the
authorization server. A request's client was told so in a JSON-RPC error,
with the code a refused key has (-32001), and to sign in again; a
notification's was told nothing, its answer a 202. The grant is asked before
either bound, so a listen refused for it keeps no place, and its line's code
is the same at a bound. The refusal is of the listen alone: the same token's
calls are served until the token lapses, where its client still sends it
(below, of what Claude Code does). The server knows a grant as ended
from its pass, and only of a grant a held stream names (the pass's second
question, above): a listen under a grant that ended while no stream named it
is admitted, and its stream ended at the first pass that finds it held. A
holder that closes its streams before each pass is not learned of ("For a
leaked token", under "Authorization server", below).

On a server that holds listen streams, a stream's end writes a line of its own
(SMD-4459), where the request lines go:

```
{"ts":"2026-11-21T09:12:44.118Z","door":"mcp","event":"listen_end","agent":"laptop","end":"client","held_ms":8043117,"trace":"5b8aa5a2d2c872e8321cf37308d69df2"}
```

It is no request's line. It has `event`, and no `method`, `status` or
`outcome`: a filter for requests asks that a line have an `outcome`, as the
one above does, since `jq` takes a missing key for one that is not `ok`. The
stream's request has its own line, `ok`, written when the stream opened.
`agent` is the caller's name as that line has it, and `trace` that line's
`trace`, where it has one, so the two are found together. A line has a `trace`
where the server sends spans or trusts a proxy's `traceparent`; a default
install does neither, and there an end's opening is the `subscriptions/listen`
line under its `agent` whose `ts` is the end's `ts` less `held_ms`, to a few
milliseconds (2 at the most, in each run measured). So it is ambiguous only
between streams one name opened in the same few milliseconds, as a key's
sessions do when they ask again after a restart. `held_ms` is the milliseconds
from the stream's opening to its end. `end` says how it ended.

| `end` | What ended the stream |
| -- | -- |
| `client` | Its client's side went: its client closed it, or its connection dropped. The server is told the same of both (measured on Bun 1.4.3 on macOS and in a Linux container, on loopback: a request aborted, its reader's cancel, the client's exit, its kill, and a socket half-closed, destroyed or reset each reach the server as "The connection was closed"), so they are one kind here. That was measured with the client at the server. Through the stack's published port from the machine it runs on (the engine's own port relay, a podman machine's, then the forwarder and the proxy), a client's close and a killed client's leaving each reached the server within 0.2 s; from a container on the forwarder's own network, 7 ms and within 0.2 s; through a quick tunnel, 40 ms and within 0.2 s (measured, each once, SMD-4493). That tunnel ran as a container on the forwarder's network; on the host, as `docs/01-getting-started.md` runs it, it dials the published port, and that path whole was not run. The proxy's access log, which writes a line for a request at `/mcp`, was not measured: what that line holds for a stream held open, and of how it ended |
| `stop` | The server's stop closed it, or was about to: a stream still open as the stop's drain ends is the stop's, though its client may leave in the moment before it is closed. The line is written as the stop's drain ends, before its flush, so that a collector has it; the stream itself is closed after that flush where the drain finished. So `held_ms` is short of the real close by the flush: milliseconds as a rule, and up to 5 s where a collector is slow to answer |
| `server` | The server ended it itself: a listen that asks for nothing this server sends is acknowledged and closed at once |
| `revoked` | The server ended it because its caller no longer stands (SMD-4493): its key revoked in the registry, its line gone from the key list, or the key rotated, as the once-a-minute asking found. It is sent a closing frame, as at a stop, and ended. What its client does next is its own: refused when it asks again, Claude Code stops asking. |
| `ordered` | The server ended it because an operator ordered its caller's streams ended (`end_listen_streams`, SMD-4493), and it was opened before that order, as the once-a-minute asking read it. It is sent a closing frame and ended, as a `revoked` one is. Its caller may stand, and its client then opens a stream again at once, one of its reopens in the hour. This end is the one record that an order was applied. |
| `grant_ended` | The server ended it because the grant its caller's token was issued under has ended at the authorization server (SMD-4493): a stream opened under an OAuth token keeps the grant that token names, for as long as it is held. It is sent a closing frame and ended, as a `revoked` one is. Its caller stands: its calls are served until its token lapses, where its client still sends the token, and a sign-in again is a new grant. A listen it asks for under a token of the ended grant is refused, `LISTEN_GRANT_ENDED`. |
| `ungranted` | The server ended it because it was opened under an OAuth token that named no grant, that token has lapsed, and the server has since traded a token that names one (SMD-4493): an authorization server built before the claim issued its token, and has been rebuilt since. It is sent a closing frame and ended, as a `revoked` one is. Its caller stands, and its client's next stream names its grant, where `auth` is still the rebuilt one. |

None of the seven says a failure by itself, and none is in the alert for
failed requests ("Alerts" below): a `client` end is a client done and a
connection dropped alike, and what follows it tells which.

A stream that keeps dropping (a tunnel that cuts streams, a proxy's timeout, a
client that reopens in a loop) is `client` ends under one name, each a short
`held_ms` after an `ok` line, for as long as its client asks again, where the
drop reaches the server (a client's close and its kill do, above, and so did
a quick tunnel taken down, once; a proxy's timeout was not measured); a healthy
stream is held until its client goes or the server restarts. Sessions that
come and go on one key are `client` ends under one name too, and a line has no
session to tell them by. What marks a cut on a timer is `held_ms` near one
value, the counting filter's `shortest_ms`, `median_ms` and `longest_ms` close
together, with an `ok` line the client's wait after each end: a stream cut
every 1.5 s read 1471, 1499 and 1504 where two sessions opening and closing
by hand read 517, 3959 and 7078. A drop that keeps no rhythm cannot be told
from sessions ending.

A connection that goes silent, with no close and no reset, ends late, so an
end's `held_ms` can run past its client's leaving (measured, SMD-4493). A
client that vanishes (its machine asleep, its network gone) acknowledges
nothing, and its stream ends when whatever faces it gives up retransmitting.
A Linux kernel at its default took 16 minutes (16 min 0 s with the client on
the forwarder's network, 16 min 4 s on the MCP server's), and the network
proxy of a podman machine's VM 13 min 28 s. What faces a real client is
seldom the stack: a client on the stack's machine cannot vanish apart from
it, and a remote one is faced by the TLS proxy or the tunnel in front, whose
own time decides. A tunnel vendor's was not measured. Nothing in the stack
shortens it: a vanished client is accepted, as a frozen one is. A client that
is frozen still acknowledges what it is sent, and has no end while it is
frozen: one was still held after 21 min, and when thawed it read its stream
again, still held.

Until such a stream ends it keeps its place: at most 32 for each caller's
name, and the server's 256 across names. Nothing on the server tells it from
a live stream that is idle, and a healthy caller's count in `listen` does not
fall either while its sessions are open. What tells is a count above the
sessions that caller is known to have, or a count that climbs to its bound, as
follows. A caller whose sessions vanish and ask again by another path
holds an old stream's place beside each new one, and at its bound is
refused: `ok` lines under one name with no end between them, `listen`'s
count for that name climbing, then a `LISTEN_CALLER_FULL` for each further
ask. With a relay that hid a client's leaving from the server altogether, a
caller reached its bound of 32 in 22 s (SMD-4459's third review); a close
and a kill were hidden by none of a podman machine's port relay, the stack's
forwarder, its proxy and a quick tunnel, each tried once. There are two
levers. An operator's order ends that one caller's streams, the live with the
dead (above), and is refused a second time on that name for 20 minutes; it
needs the REST core, its registry and its database answering, and a pass that
is answered. Recreating `mcp` ends every stream and needs none of them: each
session's client is left to open its stream again, one of its reopens in the
hour, and it is no lever to pull twice (above).

A client that has stopped asking (above) leaves a `client` end with no
`subscriptions/listen` line after it under its name, where its key has one
session; another session of that key asks under the same name. A client that
closed its stream and left reads the same, and its other requests tell the
two apart: one that gave up and works on still writes lines under its name
with no listen among them, and one that left writes none. Two cases of a
caller whose grant ended read otherwise (below). A session of Claude Code
that has cleared its tokens works on under no name: its requests are 401
lines that nothing joins to it. And one that answers its own tool calls,
sending the server nothing, writes no line at all, though it is still
there: its last lines are the 401 lines by which it came to that state.
Against a probe,
the requests a client that had given up went on sending were its
`tools/call`s, and no `tools/list` (measured, SMD-4493).

A caller whose streams the server ended (SMD-4493) leaves another picture: a
`revoked` end for each stream; then, if its client asks again, listen lines
whose `outcome` is `refused`, three at most from Claude Code and none after;
and its other requests refused the same way. A caller refused by mistake
reads the same, and has no stream until its session restarts. A caller an
operator ordered ended leaves an `ordered` end for each stream it had opened
before the order; then, where its client is still there, an `ok` listen line
as it opens its stream again; and its other requests go on as they were. A
caller whose grant you revoked, or the authorization server ended, leaves a
`grant_ended` end for each stream opened under that grant; then, if its
client asks again under a token of it, listen lines whose `outcome` is
`refused` and whose `code` is `LISTEN_GRANT_ENDED`; and its other requests
served until that token lapses, where its client still sends it.

What Claude Code does then was measured headless, at 2.1.345 and 2.1.346
(`../docs/mcp-client-refresh.md`, its section of 2026-12-11, which has how
the client comes to each picture below). An interactive session, and what
its `/mcp` does, was not run. Whichever picture below a session leaves,
tell its user the same: sign in again with `claude mcp login`, completing
it within five minutes, and then start a new session. A sign-in again made
before any call was refused was not run.

What a session leaves after the `grant_ended` end, by how long its token
had left at that end:

| The token at the stream's end | The session's listens after it | Its calls |
| --- | --- | --- |
| Eight minutes or more left (four sessions) | Three, refused, `LISTEN_GRANT_ENDED`, under its name, and none after | Served, under its name, while more than five minutes are left on the token (two sessions). The first call after that is served too where the token is still good, and each later one is a 401 under no name (one session). Where the token has lapsed by that call, it is a 401 under no name, and the session sends no call after it (two sessions; below) |
| Under five minutes left (one session) | One refused, `LISTEN_GRANT_ENDED`, under its name, then two answered 401, under no name | Each a 401 under no name from the stream's end on, though the token is still good |
| Lapsed: an idle session does not refresh (one session) | Three answered 401, under no name, and no `LISTEN_GRANT_ENDED` line | Each a 401 under no name |

A token with between five and eight minutes left at the end was not run.
How long a session's token had left is not in any line: which row a
session is in is told by the lines it leaves. A 401 line under no name has
nothing that joins it to a caller, and with more than one client it is
placed by its time alone.

After a sign-in again from another terminal, a session whose calls were
401 lines had them served again, under its name, and had no stream (three
sessions, and a fourth whose tokens a sign-in had cleared); a call sent
within some seconds of its last refused one was still refused. One case
did not come back while watched, as in the first row's last case. It is
where a session sends nothing in its token's last five minutes, and its first
request after the lapse is a tool call, which then finds the client's own
request for a new token refused. From then on the session answers its
calls itself, "needs authentication", and sends the server nothing: three
sessions, one of them watched 21 minutes after the sign-in again. The last
lines such a session writes are a `tools/call` answered 401 and a
`server/discover` answered 401, each followed by a `GET` line with no
`rpc` answered 200, the four within a tenth of a second and under no name.
That state is not this refusal's doing: a revoked grant's session came to
it against a server that holds no stream (once). A new session, after the
sign-in again, had its stream at once (four sessions) and its call served
(two): none that followed a session in that state, on a server that holds
streams, was sent a call.

A `claude mcp login` leaves lines of its own as it starts, under no name:
from an install with no token stored, a `server/discover` answered 401 and
three `GET` lines with no `rpc` answered 200; from one still signed in,
two such `GET` lines (seen once). They are no refusal of the sign-in. Left
open five minutes, that login gave up (seen once, with `--no-browser`),
having signed out as it began: the install is then signed out, and the
sign-in's pages, completed later, sign nobody in and leave a row on the
page of grants that no client holds.

A caller whose client signed out
leaves its `grant_ended` ends ten minutes on, and no refusal for the grant:
its last token has lapsed by then, and a listen under it is refused as any
lapsed token is, a 401. A session started after a sign-in again opens its
stream under the new grant, an `ok` line. None of these lines names the
grant. The
pass's line for the listing does, by its digest. It is written at
the pass that was told of the grant, which is the pass of those ends
unless the server already remembered the grant ("The
same pass asks a second question", above); the authorization server's own
line for the grant's end has the same digest, with the grant's id, its client
and how it ended ("Authorization server", below). A caller whose stream was
ended `ungranted` leaves that end. Its token has lapsed by then, so a
request under it is refused as a lapsed token's is (a probe's listen so
refused, a 401, was seen once on a scratch stack). Claude Code left no
refused line in two runs, holding a refreshed token each time: the stream
it opened, 6 seconds after the end, is an `ok` line. All of that was
measured on scratch stacks, before SMD-4347's last pull request had any
server hold a stream.

A stop writes a `stop` line for each stream that was open, in the log of the
container that stopped; its own two lines count them too, as it began ("N
streams held open, not waited on") and as it ended ("N held streams closed").
That is a stop of `mcp` itself: `stop mcp`, a recreating (`up -d
--force-recreate --no-deps mcp`), an upgrade's `up`. A `restart` of the
container is another thing: under podman it was seen to end the held
streams with no closing frame, and with no line of the stop in the log
(SMD-5034). A stop of the whole stack reads otherwise too (measured,
SMD-4347; a `down` stops in the same order, and was not run): compose
stops the forwarder and the proxy before the MCP server, each stream is
dropped with no closing frame within a second, and the server records
each as `client`, with no stream left to count at its own stop. The
proxy recreated by itself, as an overlay's route added or dropped has
it, drops the streams the same way, about 10 seconds after the command,
and Claude Code asked again a second after (measured once).
`docker logs` reads the container that is there: an upgrade's `up -d`
recreates the container, and the old one's log goes with it, so after an
upgrade those lines are a collector's or no one's.

A server that is killed, or dies some other way, writes no line for the streams
it drops, and no `SIGTERM:` line. That is its sign, in the log read whole: a
`Started server:` line with no `SIGTERM: …` or `SIGINT: …` line since the one
before it (the last filter above). The streams it dropped are that life's
`subscriptions/listen` lines that are `ok`, with `status` 200, `rev`
`2026-07-28` and no `bytes`, and have no end before the next
`Started server:`. Their count is a ceiling: a listen the SDK refuses inside
a 200 for its filter reads the same and never has an end. Other `ok` listens
open nothing and are told apart: one sent as a notification is a 202; one on
an older revision, or naming none, has its `rev`, and `bytes`; and on a server
that holds no streams, as every MCP server was before SMD-4347's last pull
request, every listen has `bytes` and
none has an end. The last life in the log is the running one, with no stop
yet. A log that has lost its beginning to its bound shows ends with no
opening, and hides what a kill before that dropped.

Where the server sends telemetry, an end is also a log record named
`ob1.listen_end`, at `INFO`, its body the line's fields, under no span (the
stream's request ended its span when the stream opened); and one point on
`ob1.mcp.listen_stream.duration`, a histogram of the seconds held, from one
second to a day, labelled `ob1.end` and nothing else. Its count is the ends,
by how they ended. An end adds nothing that alert counts, and nothing to
`http.server.request.duration`, which has the stream's request once, at its
opening. The stop's ends are sent by its flush; where that flush
does not get out, stdout has them alone. A kill sends nothing: the points of
every end since the last export (the export interval, 60 s unless set
otherwise) and the records of its last second or so are on stdout alone (seen:
of two ends 4.9 s and 0.17 s before a kill, the collector had the first's
record, not the second's, and neither's point). No panel of the dashboard
reads either yet.

`bun preflight.ts --deep` makes each provider probe a span and a point under
the same names, marked `ob1.probe` (`preflight`) so a backend tells them from
the server's calls — a probe's time is to the answer's headers, its error the
status or, where no answer came, the runtime's code, and it carries no token
counts — and sends them before it reports, as `open-brain-preflight` unless
`OTEL_SERVICE_NAME` (or a `service.name` in `OTEL_RESOURCE_ATTRIBUTES`) names
it. Its `telemetry` row says, within 5 s, whether they went: `ok` with where,
naming spans, points or both by what is sent; a warning for an export not
sent, an endpoint that is no URL or has a query string, an SDK that would not
start, or a setting held to its bound or not read and its default used (the
server would share each); a skip when no collector is named, when spans and
points are both turned off or the SDK is disabled, or when no probe ran —
run it in `api`, which holds the OTEL settings. A plain preflight, the one each container start runs, starts no telemetry, so a
stack no one has used yet has a first point only from `--deep`.

Never the URL, a query string, another header, a key, a body, an argument or
any text — `test-server.ts` [22] sends each and looks for it in every span's
name, attributes, events, status, trace state and resource, and a real
`bun index.ts` looks for the key, the query string and the text in all it
exports; [25] looks for a planted query string in every point's labels and
log record, and for a key's name on any point; [26] sends planted text to a
provider and a store and a base's userinfo, and looks in every span and point;
`test-plugins.ts` [16] looks for a deferred fault's message;
`test-preflight.ts` [11] looks in what `--deep` sends; `test-rest.ts` [12]
sends a key, query strings (one a `query=` at `/v1/search`) and a fault's
message and looks in each span's name, attributes, events and status, and in
what a real `bun api.ts` exports.

Where the signals go is the operator's decision: the brain is personal data,
and a collector off this machine is a place it then goes; the `observability`
profile below keeps them on it. What leaves is usage metadata:
per request `http.request.method`, `http.route`, `http.response.status_code`,
`http.response.body.size`, `mcp.method.name`, `mcp.protocol.version`,
`gen_ai.operation.name`, `gen_ai.tool.name`, `ob1.door`, `ob1.rpc`, `ob1.rev`, `ob1.tool`, `ob1.agent`,
`ob1.outcome`, `ob1.code` and `error.type`, a fault's `exception.type` and
`ob1.fault.code`, and the line's fields again in its log record; per tool call
`gen_ai.tool.name`, `ob1.outcome`, `ob1.code` and `error.type`; per provider
call the model, the provider's host and port, its token counts and how it
failed; per store operation its name, the store's kind and a SQLSTATE; per
plugin transaction and deferred work its plugin's name (and `ob1.defer`); per
job its kind; on each of these `db.system.name` where it is the store's, its
`ob1.outcome` and `error.type`, and a fault's `exception.type` and
`ob1.fault.code`; the histograms' points by the labels above; the trace, span
and linked ids, each span's name, kind and status, its parent's id and a
link's flags, timestamps to the nanosecond, and a resource of `service.name`,
`service.version`, `service.instance.id` (a UUID fresh at each start, so the
MCP server and the REST core under one name, or two tiers, are two series;
each start so begins new series, and `OTEL_RESOURCE_ATTRIBUTES=service.instance.id=<name>`
pins one), a pipeline tier's `deployment.environment.name` (`OB1_TIER`)
and `telemetry.sdk.*` (no host, no process) with whatever
`OTEL_RESOURCE_ATTRIBUTES` adds. Together they are a timeline of which client
called which tool, when, and how much came back — so name keys after clients,
not people (`ob1.agent`), before pointing at a collector elsewhere.

A request the server did not accept — no key, one it refused (revoked, busy,
outside the door's scopes), a webhook delivery whose sender its plugin did not
verify, a 2xx included (readwise's 200 to an empty body, SMD-4083) — sends its
span and log record within 60 a minute per server; past that, its point on
`http.server.request.duration` and its line still count it, the line naming a
trace that was not sent, and one line says how many sent neither: at the
minute's end, by the next minute's first, or at the stop — whether its span
was sampled or not; one begun before the SDK loaded sends neither. Only the
request's own span is held: work it ran under it (a refused key's registry
lookup, a capture a plugin refused after) still sends its spans, without their
parent. A keyless flood otherwise put about 1 KB a request on a collector's
disk (measured on the profile below before the budget: 5,000 in under a
second, about 5 MB; with it, Loki took 28 KB for the same 5,000 and Tempo held
60 of their traces), and its Loki and Tempo expire by age alone. A key
accepted, or a delivery whose sender its plugin verified (`verified: true` on
its answer, whatever the status), is never held to it. A keyed
client can still fill a batch's queue (a 100-call batch, 101 spans), and while
the collector lags what is past it is dropped — said as `queue full` — though
every line is still written.

### The observability profile

The `observability` profile (SMD-1849 PR 3a) runs two more containers and a
one-shot: `lgtm`, Grafana's otel-lgtm image, pinned by digest — an
OpenTelemetry collector taking OTLP on 4318, and Prometheus, Tempo, Loki,
Pyroscope and Grafana behind it — on the stack's machine, on the internal
`mesh` network and the internal `telemetry` one; `pg-exporter`, which reads
Postgres's own numbers into it; and `pg-monitor-role`, the one-shot that sets
its role (PR 3b). Four lines in `deploy/.env` turn it on:

```
COMPOSE_PROFILES=observability      # beside any already there on this one line (auth,observability): a second line replaces the first
GRAFANA_ADMIN_PASSWORD=<openssl rand -hex 24>
OB1_MONITOR_DB_PASSWORD=<openssl rand -hex 32>
OTEL_EXPORTER_OTLP_ENDPOINT=http://lgtm.ob1.internal.:4318
```

and one more `-f` file, on every command, is where Grafana is reached
(below) — from a release, beside `compose.release.yaml`:

```bash
docker compose -f compose.yaml -f compose.grafana-port.yaml up -d      # Grafana on http://127.0.0.1:3000/grafana/
```

`COMPOSE_PROFILES` counts only when no `--profile` is on the command line
(measured: with `--profile local-models` there, `lgtm` is not run), so name
every profile in that one line. A hex password needs no quoting; one with a
`$` goes in single quotes, which docker compose otherwise reads as a variable
and cuts short. Spans reach Tempo within seconds of a request, metrics within
a minute (`OTEL_METRIC_EXPORT_INTERVAL`). The profile alone runs a collector
nothing sends to; the endpoint alone sends to a name nothing holds, which each
server says on stderr, a line a minute per signal (`ENOTFOUND`, measured) —
and asks the host's resolvers for it, since the servers are on `egress`. An
`OTEL_*` variable set in the shell compose runs from wins over
`deploy/.env`'s, as every variable does.

Grafana signs in `admin` with `GRAFANA_ADMIN_PASSWORD`. Anonymous access is
off — the image's own default would sign anyone in as Admin — and the
container refuses to start, at every start, with that password under 12
characters (spaces aside) or `admin` (in any case), saying why in its log and
exiting 30 s later, so its restart policy retries at that pace. Grafana keeps
the password it first started with in its database, on the volume: changing
the variable later changes nothing until the operator changes it in Grafana —
its profile page, or from a file holding the new one, kept off the command
line, and deleted after: `compose exec -T -e GF_PATHS_DATA=/data/grafana/data
lgtm /otel-lgtm/grafana/bin/grafana cli --homepath /otel-lgtm/grafana admin
reset-admin-password --password-from-stdin < new-password` (measured). Keep no
credential in a Grafana data source: Grafana encrypts one under its default
key, on the volume.

Where Grafana is reached is the operator's choice, and by default it is
nowhere:
- **On loopback, an origin of its own** — `-f compose.grafana-port.yaml`, a
  release asset: `http://127.0.0.1:3000/grafana/` (`GRAFANA_BIND`,
  `GRAFANA_PORT`), on a network of its own beside `mesh`, which reaches out
  (below). Grafana's root URL is that port, so its links name it and its
  cookie is not `Secure` over the plain http; behind a TLS proxy or tunnel to
  the port, `GRAFANA_ORIGIN` names its https origin instead. Browse to the
  address the root URL names: Grafana Live (Explore's live tail, dashboards'
  live updates) refuses a page from any other (measured: `localhost:3000`
  refused, `127.0.0.1:3000` open). Its own origin keeps Grafana's scripts
  from the stack's pages, not from its cookies: a browser sends a cookie of
  `127.0.0.1`'s to every port there, so with `/auth` used on the stack's
  loopback origin a script in a Grafana page could still send requests that
  carry `/auth`'s session (it could not read their answers). Naming it
  recreates `lgtm` alone.
- **At `/grafana` on the stack's origin** — `-f compose.grafana-public.yaml`,
  reached wherever the stack is: the LAN under `SERVER_BIND`, a tunnel to
  `OB1_PUBLIC_ORIGIN`. Grafana's root URL is then `OB1_PUBLIC_ORIGIN` (unset,
  the stack's loopback origin, so a link Grafana writes to itself names
  127.0.0.1, and Grafana Live refuses a page from any other address; its
  redirects are paths, measured) at `/grafana/`, its cookie `Secure` where
  that is https: over a tunnel, set it to the tunnel's https origin (an http
  one must be loopback, as the authorization server holds it), and name this
  file without the loopback one, whose origin wins when both are named.
  Grafana then shares the origin with `/auth`, the authorization server's
  sign-in and consent, and with `/mcp`: a script that ran in one of Grafana's
  pages would run as the origin, and while the operator's `/auth` session
  lasted it could consent a client of its own, which would then read and write
  the brain. So it is not the default. Without the file `/grafana` is the
  proxy's 404.

Either way Grafana's cookie is `Path=/grafana` (measured), and it sends its
Content-Security-Policy, which narrows which scripts a page runs, not what one
that runs can do.

What it holds, from the servers (the workers send nothing, SMD-2910):
- **Traces** in Tempo: one per request, `tools/call capture_thought` and the
  like, under `service.name` `open-brain-mcp` (the MCP server at `/mcp`, its
  tool call the parent of the REST core's operation, one trace) or
  `open-brain-api` (the REST core), with each tool
  call, provider call and store operation beneath it, and each job's body a
  trace of its own.
- **Metrics** in Prometheus, under this pin's OTLP names, underscored with
  their unit: `http_server_request_duration_seconds`,
  `gen_ai_client_operation_duration_seconds`,
  `db_client_operation_duration_seconds`, `ob1_job_duration_seconds`,
  `ob1_model_call_duration_seconds` and `ob1_model_slot_wait_duration_seconds`, each
  a classic histogram (`_bucket`, `_count`, `_sum`), each label the attribute
  underscored (`ob1_tool`, `gen_ai_request_model`, `error_type`); `job` is the
  service's name, `instance` its `service.instance.id`, new at each start, and
  a pipeline tier's `deployment_environment_name` its tier. Five more are
  single series with no label of their own: `process_uptime_seconds`, which
  every server sends from its start; `ob1_mcp_listen_streams`, which a
  server sends only where it holds listen streams, as the MCP server does
  (SMD-4458, SMD-4347); `ob1_mcp_listen_pass_unanswered_seconds`, which such a
  server sends too (SMD-4493), its name measured on a scratch stack; and
  `ob1_mcp_listen_pass_grants_unanswered_seconds` and
  `ob1_mcp_listen_streams_granted`, which such a server sends where it
  trades OAuth tokens (SMD-5037), their names read on a scratch stack. A
  server that holds listen streams
  also sends one more histogram (`ob1.mcp.listen_stream.duration`,
  SMD-4459), the seconds each stream was held, by how it ended. Neither its
  name here nor its label's was measured: by the rule the six above follow,
  and as check 37 reads the name, `ob1_mcp_listen_stream_duration_seconds`
  and `ob1_end`.
- **Log records** in Loki: each request's, its body the line's fields, under
  `service_name`; and, from a server that holds listen streams, each stream's
  end (`ob1.listen_end`) and each line of its pass (`ob1.listen_pass`,
  SMD-4493). Neither has an `outcome`, so the dashboard's panel of records
  that are not `ok` shows neither.
- **The database's own numbers** in Prometheus under `job` `postgres`, from
  `pg-exporter` (postgres_exporter, pinned by digest) every 30 s:
  `pg_stat_statements_calls_total`, `_seconds_total`, `_rows_total` and the
  block read and write seconds for the 100 statements that took the most time
  (of those above the tenth percentile of total time: the exporter's own query
  leaves out the rest), each by `queryid`, `user` and `datname`, with
  `pg_stat_statements_query_id_total` naming each `queryid`'s normalized text
  cut to 120 characters (constants are `$1`, `$2`; `SELECT count(*)::int AS c
  FROM match_thoughts($1 ::vector, …)`, measured); connections by state,
  `pg_stat_activity_count` by database and state — the servers' pool among
  them, which their client cannot count — and the exporter's default
  collectors (`pg_up`, locks, database sizes, the WAL). The statements are the
  server's, the workers' and the migrator's alike; the exporter's own are left
  out. Postgres starts with `pg_stat_statements` preloaded on every stack and
  tier, with utility statements untracked, so an `ALTER ROLE … PASSWORD` is
  never recorded with its text, and with `track_io_timing` on, which the block
  times need (CI's "Postgres counts the brain's statements" holds all three).
  Those are `-c` flags on Postgres's command, which outrank `postgresql.conf`
  and `ALTER SYSTEM`: a library of your own to preload goes in
  `POSTGRES_PRELOAD_LIBRARIES` in `deploy/.env`, beside `pg_stat_statements`,
  which the list must keep
  (`POSTGRES_PRELOAD_LIBRARIES=pg_stat_statements,auto_explain`). The image
  ships Postgres's contrib modules (`auto_explain` among them) and pgvector,
  not `pg_cron` or another extension: a library it does not have stops
  Postgres at its start, on every tier that copies the setting. Migration 096
  creates the extension only as a superuser may: a migrator that is not one
  leaves it out and says so. Its views are `pg_monitor`'s alone, and each
  plain migrate run takes back a grant to `PUBLIC` that a restore without
  privileges gives back (a tier refresh's). `pg-exporter` reads as
  `ob1_monitor`, a member of Postgres's read-only `pg_monitor` alone, which
  `pg-monitor-role` sets from `OB1_MONITOR_DB_PASSWORD` (24 or more of A–Z a–z
  0–9 _ -) at each `up`: unset or short, `up -d` fails naming
  `pg-monitor-role`, whose log (`compose logs pg-monitor-role`) says what to
  set, and `pg-exporter` is created but never started; the rest of the stack
  comes up (measured). It is on `data`, where Postgres is, and on the internal
  `telemetry`, where the collector scrapes it; it publishes nothing, is
  read-only, holds no capability. The exporter listens on the container's
  loopback alone (SMD-3023): its `/probe`, which postgres_exporter cannot turn
  off, dials whatever Postgres target and credentials its caller names, so a
  caller that reached it could try passwords against Postgres. On port 9187
  the image's busybox `httpd` answers instead, on the container's `telemetry`
  address alone, so no container on `data` reaches it, and with one path,
  `/cgi-bin/metrics`: a script that makes its own request to the exporter's
  `/metrics`; every other path, `/probe` among them, is a 404. If the
  exporter or `httpd` stops, the container exits within 35 s and restarts
  (measured on podman: 37 s from `httpd`'s kill to the new start, 35 s from
  the exporter's; while the exporter is down a scrape is a 502).

Grafana opens on the stack's own dashboard, **Daemonic Brain**, provisioned at
each start as `/grafana/d/ob1` in a folder of that name (its home page is the
same file, at `/grafana/d/default-home-dashboard/daemonic-brain`; the image's own
dashboards are under Dashboards) from `deploy/observability/dashboard.json`,
which compose.yaml carries inline as the `grafana-dashboard` config (check 37
holds the copy to the file, and every Prometheus name and label its queries
read to one the stack writes; CI's "The observability profile's dashboard
reads every series it names" runs each query on the pinned images). `lgtm`
carries the file's sha256 as a label, so an `up -d` after the dashboard
changed recreates it: compose recreates a container for a changed label, not
for a changed inline config alone, and recreating it restarts Prometheus, Loki
and Tempo, which replay their write-ahead logs while the servers' sends fail
for those seconds. Grafana's home is the dashboard only where no user or
organisation has picked a home of its own. Prometheus ingests a zero at the
start of each of the servers' series (`created-timestamp-zero-ingestion`):
their counters are born at their first count, which a rate otherwise never
counts, so one failure would read 0 (measured); series already stored are as
they were. The series the collector scrapes — pg-exporter's and its own — get
no such zero, so its losses have totals beside their rate. Its rows, each
panel saying what it counts:
- **Requests**, every server: per second by door and the tool each ran (an
  MCP tool call's, a REST route's operation, a mirror's; a keyed `/health` is
  `brain_info`'s), latency p50 and p99 by tool, by outcome, the share the
  server failed (`error`, `stalled`, `cut`; a refusal is the caller's),
  those failures by fault code or outcome, and the listen streams the MCP
  server holds open (`ob1_mcp_listen_streams`, summed over the servers picked;
  SMD-4458). That last panel reads no data where no server picked sends the
  count: the REST core never does, and an MCP server does from the release
  that has it hold streams (SMD-4347). So its 0 is a server's own word that
  it holds none, and an MCP server of that release or later that shows
  nothing has not reported. What the count is, and when a sum of
  it is too high or too low, is under "Traces, metrics and log records" above.
  Beside it, how long that server's pass has had no answer
  (`ob1_mcp_listen_pass_unanswered_seconds`, the most over the servers
  picked; SMD-4493), which reads no data in the same case, and 0 while the
  pass is answered. And, since
  SMD-5037, a line of two more under those, for the pass's second question:
  how many of the open streams name a grant
  (`ob1_mcp_listen_streams_granted`), and how long the authorization server
  has left that question without an answer
  (`ob1_mcp_listen_pass_grants_unanswered_seconds`, the most over the
  servers picked). Each reads 0 where no server picked sends it, which an MCP
  server does only where it trades OAuth tokens.
- **Model provider**: calls per second by model, latency p50 and p99 by
  operation, and failures by status or kind.
- **Store**: operations per second and p99 by the store's method, and its
  errors split into refusals (SQLSTATE classes 22, 23, P0 and the brain's own
  OB), faults (every other code: the database's, and the driver's or the
  network's where the store cannot reach it) and operations a stop cut. A
  method (`matchThoughts`) is not a statement, so this row and Postgres's are
  read side by side, not joined.
- **Jobs**: by kind, with their error type and p99.
- **Postgres**, this stack's own whatever the tier: the statements that took
  the most time over the range, with their text, calls and mean — among the
  100 the exporter reads, those with the most time since Postgres's statistics
  were reset, so one that grew costly lately but is not among them is missing;
  the brain's own SQL functions' mean time per call (`match_thoughts` beside
  the bench numbers); connections by role and state, the servers' pools among
  them; the buffer cache's hit ratio, the databases' sizes, and whether the
  collector reaches pg-exporter and it Postgres.
- **Requests not ok, and the telemetry itself**: the request records whose
  outcome was not ok and the traces that ended in error, by server alone (a
  path-mode canary's are among them whatever the tier), and the spans, points
  and records the collector refused or could not store, per second and in
  total since `lgtm` started.

Its variables pick the server (`open-brain-mcp`, `open-brain-api`, each server's
own `service.name`), a pipeline tier (for the request, provider, store and job
rows; a stack that is no tier sends none, so All takes a path-mode canary's
beside stable's and stable alone cannot be picked) and the database (All takes
every one but Postgres's templates, the brain's being `openbrain`). Grafana
will not save a change made to it — it is provisioned (measured) — so save a
copy, in a folder of your own, to keep one (the removal under "Alerts" deletes
the Daemonic Brain folder's contents); to change the stack's own, export the copy's JSON (not "for
sharing externally", which writes `${DS_…}` placeholders) over
`deploy/observability/dashboard.json`, put back its uid `ob1`, its title
`Daemonic Brain` and `"editable": false` (a saved copy has its own of each;
check 37 says so), and run `bun scripts/inline-grafana.ts`, which writes
compose.yaml's inline copy and `lgtm`'s labels. Loki refused every record with
the disk under `lgtm-data` 92% full (measured on a podman machine; its
write-ahead log's threshold is 90%), answering the collector "Ingester is
shutting down": only `lgtm`'s own log and the dashboard's last two panels say
so. The records sent meanwhile are lost; free room (`compose exec lgtm sh -c
'du -sh /data/*'` says what each backend holds), then `compose restart lgtm`
(whether Loki takes records again by itself once under 90% is unmeasured).
Nothing on the dashboard shows the disk itself.

**Alerts** (SMD-3050): Grafana also loads seven alert rules from
`deploy/observability/alert-rules.yaml` at each start, into the Daemonic Brain
folder, each evaluated every 30 s:
- **A server stopped sending metrics**: a server that sent `process.uptime`
  in the last day and nothing in the last 10 minutes, for 2 more minutes (a
  host waking from sleep catches up inside them): stopped, or not reaching the
  collector. The servers, and `mcp-server/` where it runs, send that gauge at
  every metric export from their start, called or not; `preflight.ts --deep`
  sends none. It reads a 10-minute window, so it needs
  `OTEL_METRIC_EXPORT_INTERVAL` well under 10 minutes (the default is 60 s).
  Until a day has passed it also fires for a server stopped on purpose (a
  path-mode canary sending here, taken down, among them) and, under the old
  name, for one whose `OTEL_SERVICE_NAME` or `deployment.environment.name` (in
  `OTEL_RESOURCE_ATTRIBUTES`) changes. Measured: the REST core stopped, pending
  10.5 minutes on and firing at 12.5; normal 30 s after it started again.
- **The server failed requests**: over 5% of a server's requests over 10
  minutes `error`, `stalled` or `cut`, about three or more of them, for 5
  minutes. "About": Prometheus estimates a count over a window from its
  samples, so this rule's and the next one's threshold, 2.5, is not an exact
  line between two and three.
- **The model provider failed calls**: about three or more of a server's
  failed provider calls of one operation and error type over 10 minutes, for 5
  minutes; `preflight.ts --deep`'s probes are not counted (it says how they
  went itself), nor the decide tier's calls, whose failure leaves a capture's
  genre `other` (SMD-3379 PR 2b-2a) — though a tier that hangs holds each
  capture its 30 s timeout first, which no rule here alerts on; the
  dashboard's Provider latency p50 and p99 shows it.
- **The exporter does not reach Postgres**: the collector reads pg-exporter
  `up` 0, or pg-exporter reads Postgres `pg_up` 0, or either series is gone,
  for a minute (measured: pg-exporter stopped, pending in 26 s and firing in
  89 s; normal 27 s after it started again).
- **The collector is losing telemetry**: spans, points or records refused,
  dropped from a full queue or not stored (Loki refusing records past 90% full
  among them), for 10 minutes. The collector retries an export for some
  minutes before it counts it as failed, so this is pending about 7 minutes
  after the loss begins and firing 10 after that (measured: Loki stopped, the
  first failure counted 4.6 minutes on, the rule pending 2.7 minutes after
  that).
- **The listen pass is not answered** (SMD-4493): a server's pass has had
  no answer from the REST core for more than 3 minutes and a stream is held,
  at each reading for 2 minutes. The streams of the callers it had no answer
  for are not ended as a revoked caller's or under an operator's order
  meanwhile; the server's own line names the cause ("Traces, metrics and log
  records" above), and until the REST core answers, what ends one is its
  client's leaving, a restart of `mcp`, or the pass's second question, which
  ends a listed grant's streams and those whose token named no grant as it
  does at any pass ("The same pass asks a second question", above). The
  rule's own description in Grafana, and the panel's, say the same since
  SMD-5037 (they had said such streams "are kept meanwhile"). It fires about 5
  minutes into an outage with a stream held throughout, and in one already
  past 3 minutes, 2 minutes after a stream is held. A reading of 0, which is
  every reading while no stream is held, starts the 2 minutes again: streams
  each held under about 2 minutes do not fire it, however long the outage,
  and the server's line and its record are then the only word of it. It is
  normal at the first reading after a pass is answered. It reads the gauge as
  last exported (`OTEL_METRIC_EXPORT_INTERVAL`, a minute as it comes): with
  exports more than about 2 minutes apart one reading stands long enough to
  fire it, and past 5 minutes apart it reads nothing. A server killed in an
  outage leaves its last reading for 5 minutes, and the rule can fire on that
  for a server that holds no stream. Measured on scratch stacks that exported
  every 5 s. With the registry's key table held under a lock for 7 minutes
  and a stream held throughout: pending when the gauge read between 200 and 215 s,
  firing between 320 and 335 s, and normal again within about 40 s of the
  pass that was answered. With a stream opened a second after a lock of
  255 s was let go, none having been held through most of it: six readings
  of the gauge from 200 to 230 s over 33 s before the next pass, the rule
  pending at the last three of them, its summary "… has had no answer for
  3m 40s", and once more 6 s after that pass was answered, normal 24 s after
  it, and never firing. With the database stopped for 25 minutes, so that
  streams still opened: a stream held four minutes fired it between 112 and
  140 s after it was opened, twice, and each time it was normal again within
  about 30 s of the stream's end; streams held 105 and 108 s left it
  pending, and one held 128 s fired it. At a minute's export each can come a
  minute later. Where no server sends the gauge, as with the MCP server
  stopped, the rule reads normal. A rollback to the release before this rule leaves it
  in Grafana, as any rule taken out of the file is left (below).
- **The listen pass's question of ended grants is not answered**
  (SMD-5037): a server's pass has had no answer from the authorization
  server for more than 3 minutes while it holds a stream that names a grant,
  at each reading for 2 minutes.
  - **What it means.** Until the question is answered, no listen stream is
    ended because its grant ended. Revoked callers' streams, and those under an
    operator's order, are ended as ever: they are the first question's. What a
    revocation on the page of grants does meanwhile depends on the cause ("With
    no answer from the authorization server", above). Where `mcp`'s secret
    is refused, the revocation is made, and the grant's streams are kept
    until the question is answered (measured once: kept through three
    passes, and ended, `grant_ended`, at the first that was answered).
    Where the list of ended grants cannot be read, the revocation itself
    fails: make it again once the list is read. Where `auth` is stopped,
    the page of grants cannot reach it to make one.
  - **What it does not see.** A stream under a token that names no grant is
    not counted. So with an `auth` built before SMD-4493, whose tokens name
    none, the count is 0 and this rule cannot fire, though no grant's end
    reaches those streams ("A stream whose token named no grant", above:
    rebuild `auth`).
  - **What to do.** Read the cause in `mcp`'s own line, `listen pass: the
    authorization server did not say …`, and mend it by the table of causes
    under that line, above: the alert clears once a pass is answered. To end a
    revoked grant's streams sooner, wait ten minutes after the revocation,
    so that no token of the grant is still good, then order them ended with
    `end_listen_streams`, by their caller's name as keyed `/health` gives
    it under `listen` (above). The order ends every stream under that name,
    at the next pass that the REST core answers. Made sooner, it is
    answered by a client that is still there opening another stream under
    its token, and a second order on that name is refused for 20 minutes.
    A restart of `mcp` ends every stream too, and forgets the outage. It has
    a cost where `auth` cannot be reached, or refuses `mcp`'s secret: the
    restarted server can trade no token, so every token caller is refused
    at once and until that is mended, where without the restart each is
    served until the trade kept for its token lapses; and with no stream
    naming a grant this alert clears while the cause stands.
  - **When it fires and clears.**
    - It fires 5 to about 7.5 minutes after the authorization server stops
      answering, with a stream that names a grant held throughout: up to a
      minute to the pass that first has no answer, 3 minutes of the gauge, an
      export and an evaluation, and its 2 minutes. The summary's time is the
      gauge's, counted from that pass.
    - It is normal within about an export and an evaluation of the end of
      the pass that is answered: 35 s where exports are 5 s apart, 90 s at
      a minute's. That pass is up to a minute after the authorization
      server answers again, and one made just after it is back can still
      have no answer (measured once, 9 s after `auth` was healthy again;
      why is not known).
    - It also clears, the question still unanswered, when the last stream
      that names a grant goes, within about an export and an evaluation.
      The rule reads the gauge only where the same server's count of such
      streams is above 0, the two paired by `job` and `instance`; with none
      it reads nothing, however long the gauge has read. A reading that
      catches the count at 0 starts the 2 minutes again.
    - A stream that names a grant, opened with the gauge already past 3
      minutes, makes the rule pending within about an export and an
      evaluation, and firing 2 minutes on.
    - A server that ends without a last export, killed or stopped while the
      collector is away, leaves its last readings of both series for 5
      minutes. Where it held a stream that names a grant, and its gauge was
      past 3 minutes, the rule can fire, or go on firing, for a server that is
      gone. A server started after it is read by its own two series alone.
    - It reads both series as last exported, as the rule above reads its
      gauge: the times above hold for exports a minute apart or less, and what
      that rule's entry says of exports minutes apart holds of this rule too.
  - **Measured** on scratch stacks, one stream held under a grant, seven
    runs, each a single case of the times above. Exporting every 5 s, five
    runs, each with `auth` stopped, or its list of ended grants unreadable, or
    `auth` holding another secret for `mcp`: pending at a reading of the gauge
    between 185 and 196 s, firing between 305 and 316 s, which was 5.3 to
    6.1 minutes after the outage was made, and normal 7 to 18 s after the
    answered pass in the three that had one. Exporting every minute, as a
    server does unless set otherwise, one run: pending at 180.1 s, firing
    at 300.1 s, which was 329 to 335 s after the outage was made, its
    summary "… has had no answer for 5m 0s", and normal 61 to 67 s after
    the answered pass. The last such stream closed in an outage: normal
    within 7 s once and between 24 and 30 s once, the gauge reading on, to
    875 s. A new sign-in's stream opened with the gauge at 466 s: pending
    23 to 29 s after, firing about 2 minutes on. `mcp` killed while the
    rule fired: firing until 324 to 330 s after the kill. `mcp` killed with
    its gauge at 295 s and no such stream, and started at once with a new
    sign-in's stream: for the 4 minutes 45 s that the old server's readings
    stood beside the new one's, the rule read the new server's own gauge,
    from 0, and was pending only when that passed 3 minutes; the same
    query paired by `job` alone read 295 s throughout. Not run: an order
    in an outage, a restart of `mcp` where no token trades, a server
    killed before the rule fired, a rollback.
  - **Upgrade and rollback.** The release that adds this rule changes the
    dashboard and the rules' file, so the upgrade to it recreates `lgtm`.
    A rollback to the release before leaves the rule in Grafana, still
    evaluating, as any rule taken out of the file is left (below). Either
    remove every rule by the folder command (below) before the rollback's
    `up -d`, so that the older file's six load as `lgtm` is recreated; or,
    after it, take this one out as "below" says of any rule: name
    `ob1-listen-pass-grants-unanswered` under `deleteRules:` in that
    release's file, run `bun scripts/inline-grafana.ts` and `up -d`, and
    then take the entry out again.

No contact point ships, so nothing leaves the machine: Grafana 13's default
notification policy sends to `empty`, which has none, and a rule that fires
shows only in Grafana's own lists (Alerting → Alert rules, and Alert groups).
To be told, add one: Alerting → Notification configuration → Contact points →
New contact point (a webhook, Slack or another chat needs only its own
settings; email needs Grafana's SMTP settings, which this stack does not set),
then the Notification policies tab → Default policy → ⋯ → Edit → Default
contact point. Grafana keeps both in its database on `lgtm-data`, so they
outlast an upgrade, and a secret the contact point holds — a webhook URL with
its token — is in that volume. Each notification carries the following, and
no key or thought's text (measured on a webhook's delivery):
- the rule's title (as `alertname`), its uid, the folder (`grafana_folder`)
  and Grafana's version;
- the labels its result keeps — `service_name`, `deployment_environment_name`,
  `gen_ai_operation_name`, `error_type` at most (check 38 holds each rule to
  these) — or, where a rule has no data to read (the Postgres rule with no
  `up` series), `datasource_uid` and `ref_id`. An `error_type` is an HTTP
  status, a kind (`timeout`), or an error's code or name, never its message;
  `service_name` and the tier are the servers' own names unless
  `OTEL_SERVICE_NAME` or `OTEL_RESOURCE_ATTRIBUTES` sets them, and then carry
  what you wrote there;
- its annotations, the query's value, and links back to Grafana at its root
  URL — `/grafana/` on `LGTM_ORIGIN`, which is the stack's own origin unless
  `compose.grafana-port.yaml` gives Grafana its own.

Where a rule's query fails (Prometheus down), Grafana sends a
`DatasourceError` alert instead, naming the rule (`rulename`, with
`datasource_uid` and `ref_id`) and carrying Grafana's error text, which names
Prometheus's address inside `lgtm` (`127.0.0.1:9090`); its summary reads
`[no value]` where it names a label (measured).

The rules are provisioned: Grafana shows them so and will not save a change to
one (measured). To change one, edit the file, run `bun scripts/inline-grafana.ts`
(it writes compose.yaml's `grafana-alert-rules` copy and `lgtm`'s sha256
label, as for the dashboard; check 38 holds the copy, and each query's names
and labels as check 37 holds a panel's) and `compose up -d`, which recreates
`lgtm`. A file Grafana cannot load stops `lgtm` at its start (measured: an
interval of 15 s, a 41-character uid), so `compose ps lgtm` says whether it
came up. A rule taken out of the file stays in Grafana, still evaluating and
notifying, until the file names it under a top-level `deleteRules:`
(`- orgId: 1` with `uid: <its uid>`); Grafana's rule API refuses to delete it
(measured). Take the entry out once `up -d` has removed the rule: while it
stands, a rule of that uid in the file loads nothing, without a word
(measured; check 38 refuses both in one file).

To remove every rule at once (rolling back, say), delete the dashboard's
folder with its rules forced. That also deletes anything else saved in that
folder, a copy of the dashboard among them, so move those out first. From
`deploy/`, with the `-f` files the stack was started with, `podman compose`
the same:

```bash
docker compose -f compose.yaml exec lgtm bash -c 'a="admin:$GF_SECURITY_ADMIN_PASSWORD"; g=http://127.0.0.1:3000/grafana; u=$(curl -fsS -u "$a" "$g/api/dashboards/uid/ob1" | grep -o "\"folderUid\":\"[^\"]*\"" | head -1 | cut -d\" -f4); test -n "$u" || { echo "no Daemonic Brain dashboard, so no folder to delete" >&2; exit 1; }; curl -fsS -u "$a" -X DELETE "$g/api/folders/$u?forceDeleteRules=true"'
```

The dashboard is back within seconds, its provider reading the file again,
and the rules still in the file come back at `lgtm`'s next start (measured).

An install upgraded from a release whose dashboard was named Open Brain
(before SMD-3769) keeps that folder, empty: Grafana provisions the dashboard
and the rules into a new Daemonic Brain folder and leaves the old one behind
(measured on the pinned image, on its `lgtm-data`). Once Grafana opens on
Daemonic Brain after the upgrade's `up -d`, delete the old folder once, from
`deploy/` as above. The command deletes it only when no dashboard is left in
it (the rules moved with the dashboard, measured), says so when there is no
such folder, and fails, deleting nothing, when Grafana does not answer:

```bash
docker compose -f compose.yaml exec lgtm bash -c 'a="admin:$GF_SECURITY_ADMIN_PASSWORD"; g=http://127.0.0.1:3000/grafana; f=$(curl -fsS -u "$a" "$g/api/folders") || { echo "Grafana did not list its folders: wait until it opens, and check its admin password"; exit 1; }; u=$(printf "%s" "$f" | tr "{" "\n" | grep "\"title\":\"Open Brain\"" | grep -o "\"uid\":\"[^\"]*\"" | cut -d\" -f4); test -n "$u" || { echo "no Open Brain folder"; exit 0; }; s=$(curl -fsS -u "$a" "$g/api/search?folderUIDs=$u") || { echo "Grafana did not list the Open Brain folder"; exit 1; }; test "$s" = "[]" || { echo "the Open Brain folder still holds a dashboard: run this once Grafana opens on Daemonic Brain, and move out any dashboard of your own first"; exit 1; }; curl -fsS -u "$a" -X DELETE "$g/api/folders/$u" > /dev/null && echo "deleted the empty Open Brain folder"'
```

The servers send Pyroscope no profiles; it keeps about 70 MB of its own state.
All of it is in one volume, `lgtm-data`: Prometheus keeps 15 days, Tempo 14
and Loki 14 (its retention switched on: the image's default keeps every record
for ever), each read back from the running backend. A keyless request is
about 1 KB there, and a request the server did not accept is held to 60 a
minute per server ("Traces, metrics and log records" above): at most about
1.2 GB per server over the 14 days. `compose exec lgtm sh -c 'du -sh /data/*'`
says what each backend holds. Its health is each backend's own ready URL:
one that dies leaves `lgtm` unhealthy in `compose ps` (measured: Loki killed,
unhealthy within a minute), not restarted, since neither Docker nor Podman
restarts an unhealthy container by default — `compose restart lgtm` brings it
back. Idle, the container held 463 MiB of memory and
was ready 4 s after it started (measured on podman 6, macOS); its image is
2.6 GB on disk.

It calls out to nothing by itself: what it would call is off — Grafana's
plugin fetches, signing keys and preinstalled apps (so no Drilldown apps),
usage reports, update checks, news feed, gravatars, cloud migration and
external snapshots, and the backends' usage reports. On `mesh` and
`telemetry`, both internal, it has no outward network; with
`compose.grafana-port.yaml` its port's network reaches out, as Postgres's does in `compose.host-ports.yaml` (measured), and the
switches are what keep it quiet. Snapshots, public dashboards and Grafana's
own `/metrics` are off: each would show data without a sign-in. On `mesh` only
Grafana (3000), the collector's OTLP (4317, 4318) and its health check (13133,
which says only that it is up) answer: Prometheus, Tempo, Loki and Pyroscope
listen on the container's own loopback, server, gRPC and gossip ports alike
(each port probed from the mesh). Grafana's data-source proxy is held to those
four, but a data source's own queries are not: Grafana's admin reaches every
name on `mesh` — the MCP server, the REST core, the authorization server, a joined tier
(measured: a data source at the REST core) — where the servers ask for a key
and the authorization server for the operator's password, its discovery and
registration aside — and on `telemetry`, `pg-exporter`'s `/cgi-bin/metrics`
alone (SMD-3023); with `compose.grafana-port.yaml`, the LAN and the host
too, through the port's network — on Docker Desktop and a podman machine by
`host.docker.internal`, its loopback ports included (a host Ollama, Postgres's
port with the host-ports file); on Linux the host's other listeners, by the
network's gateway. The image's own sample dashboards (RED metrics, JVM) read
other names; this stack's is Daemonic Brain, above.

A canary (`deploy/canary.sh`) is not on stable's `mesh` (SMD-2874), and its
env file is made from stable's at its first `up`: with the endpoint in
stable's by then, its servers say `ENOTFOUND` for `lgtm.ob1.internal` until
the endpoint is out of its file (`OTEL_EXPORTER_OTLP_ENDPOINT=
deploy/canary.sh up`, an empty one in the shell, keeps it out of the canary's
servers without an edit); `up` says so. `GRAFANA_*` and `OB1_MONITOR_*` are never carried.

**Turning it off**: take `observability` and the endpoint out of
`deploy/.env` and `compose up -d` without the Grafana `-f` files, then
`compose rm -sf lgtm pg-exporter pg-monitor-role` (measured: it takes `lgtm`
with the profile no longer named, and the role step's exited container;
`ob1_monitor` stays, a login with no grant but `pg_monitor`,
`DROP ROLE ob1_monitor` to remove it) — `up` leaves a service of a profile no longer named running, as it
does the workers' — and `docker network rm
<project>_grafana-port <project>_telemetry`, which outlive the file and the
services (measured); remove its volume
by its exact name
when its data should go too, `docker volume rm <project>_lgtm-data` (never a
prune), which takes Grafana's password with it: the next start reads
`GRAFANA_ADMIN_PASSWORD` afresh, the way to start over from a forgotten one.
Kept, the volume keeps any contact point too, so notifications resume at the
profile's next start.
**Rolling back** to a release from before it needs `up -d --remove-orphans`,
or `lgtm` and `pg-exporter` run on as orphans, `lgtm` on `mesh` and its port,
`pg-exporter` on `data` signed in to Postgres; `ob1_monitor` stays either way
(`DROP ROLE ob1_monitor`, as above). Rolling back to a release with the profile
but before its alert rules (SMD-3050) leaves the seven rules in `lgtm-data`,
still evaluating and sending to any contact point, with no file to delete them
from (measured): remove them first, or after, with the folder command under
"Alerts" above.

## Keeping the board in the brain

The maintainer's own brain holds the project's Linear board — every issue in the
Open Brain initiative's projects as one thought, in the shape the hand captures
used. Until SMD-1954 that was a paste per ticket, and a ticket that moved to
Done kept reading Backlog until someone pasted it again, which made a second
row. The coordinator's `board-sync` pass is that sweep, unattended:

```bash
# deploy/.env: LINEAR_API_KEY=lin_api_…  (and OB1_LINEAR_INITIATIVE when the
# initiative is not "Open Brain"), and board-sync in OB1_PASSES
podman compose -f deploy/compose.yaml up -d coordinator
podman compose -f deploy/compose.yaml logs -f coordinator
```

Each pass stamps a heartbeat, `heartbeat:board-sync` in `ob1_config`
(SMD-2261). Preflight's `workers` row, the keyed `/health` body and `brain_info`
read it. The row warns at once when it says it stopped (`compose stop coordinator`)
or its supervisor holds it — a refusal, which it tries again on its own, the
row saying when and which: no `LINEAR_API_KEY`, an initiative that is not one
board, an interval or findings cap it does not take, an endpoint the egress
policy refuses wholesale, each with its remedy (SMD-3214) — and once the
heartbeat is older than three intervals: the coordinator stopped or removed. It names `up -d --no-deps
--force-recreate coordinator`, with the `-f` files and `-p` the stack was started with. Just after `up`, the server's
preflight can read the row a `down` left before board-sync's first pass stamps
it; such a warning in the start-up log clears on the next `bun preflight.ts`.
`db/README.md`, "Long-running workers report their liveness", has the row's
shape.

Every `OB1_BOARD_SYNC_INTERVAL` seconds (300), on the coordinator's clock
(SMD-3476; the tool's own `--loop` is retired), `bun db/sync-linear.ts
--trigger`, which the coordinator starts and signals, runs a pass: a few
requests list every issue's identifier, last-updated time and names (a hundred
a page), one query reads the brain's ticket rows, and the difference is the
work — a new issue is captured (vector, tags, and the facets Linear knows:
project, status, priority, labels, parent), a moved or edited one is updated in
place with a fresh vector, an unchanged one costs nothing. There is no state file: the brain
is the state, so a pass that dies is finished by the next one. The same command
runs from a checkout against any brain (`bun db/sync-linear.ts --url … --audit`
is the lockstep census alone; `db/README.md`, "The board in the brain"). The
scheduled form is the one built here; a Linear webhook is exact and immediate
but needs an inbound route — a router on the proxy (SMD-1846) and a public
origin a vendor can reach (SMD-2382) — and the handler's shape (signature, replay window, loop guard) is SMD-1862's.

**What a pass costs, and Linear's rate limit** (SMD-4133). Linear allows one
user 2,500 requests an hour, and a complexity budget beside it, refilled as the
hour goes. Every brain, agent runner and tool whose key belongs to that user
spends the same hour, and a refused request counts too. A quiet pass is one
request for the initiative plus one per hundred issues on the board; each fifty
moved tickets add one. The findings step below spends its own, under the comment
key's user and outside the pass's count: each finding read costs two (its two
tickets), and one told a third (the comment). Each pass's log line ends
with its count (`done (… ms, 15 Linear requests)`). Measured 2026-11-11 on a
board of 1,315 issues, a quiet pass was 15 requests. So, per user, per hour:

| Interval | One brain | Two brains |
|---|---|---|
| 300 s (the default) | 12 passes × 15 = 180 | 360 |
| 120 s | 30 × 15 = 450 | 900 |
| 30 s | 120 × 15 = 1,800 | 3,600: over the 2,500 |

Two brains at 30 s under one user were what failed every pass on 2026-11-06.
Keep the sum well under the 2,500, leaving room for the user's own use and
tools such as the agent runner; or give each brain a Linear user of its own.
When Linear refuses a request for its limit — HTTP 429, or an answer coded
`RATELIMITED` — board-sync makes no further request until the time Linear sends
with it (`X-RateLimit-Requests-Reset`, `X-RateLimit-Complexity-Reset` or
`Retry-After`; an hour at most). If Linear sends none, it backs off: two
intervals, then four, doubling up to an hour. The coordinator's triggers run no
pass meanwhile. Its heartbeat says `rate-limited by Linear … until <time>`, not
just "failed", and preflight's `workers` row warns with the hold, the 2,500 and a
pointer here. It passes again on its own; a restart forgets the hold and asks
once. A held pass runs none of its steps, the release of closed tickets' claims
and the tickets' priorities among them: they wait for the hold, an hour at most.

**Telling the board what consolidation found** (SMD-2681). Set
`LINEAR_COMMENT_API_KEY` in `deploy/.env` — a Linear key of its own that can
comment, not `LINEAR_API_KEY` — and, under the default egress policy, add
`type:board-finding` to `OB1_EGRESS_ALLOW`.
Each pass then ends by posting a consolidation finding between two tickets the
board does not link (a pending `outdates` proposal, or a standing `related`,
`evolves` or `duplicate` relation) as one comment on the newer ticket: what the
judge found and how to act on it. It proposes only, never adding a link or
moving a status. At most `OB1_FINDINGS_POST_CAP` (5) comments go out in any 24
hours, and a ticket pair is told once per finding word. Without the term the
start-up log says the step is off; `bun db/board-findings.ts --url … --dry-run`
prints what it would post. `db/README.md`, "What it tells the board", has the
rules.

## Extraction and consolidation as passes

Once extraction has run on a brain, each capture is queued for it as it
lands, and an extracted thought joins consolidation's pool, but nothing does
the work until a worker runs. The coordinator's `workers` pass runs both,
each a child of its own: `db/extract-entities.ts --follow` as `extract` and
`db/consolidate.ts --follow` as `consolidate`. Each drains its pool, then
polls for new work.

**Two passes, pick one.** `workers` runs both followers always, at low
concurrency, beside live traffic. `sleep` runs the same two
passes, and re-embed when the brain has vectors to re-embed, in work periods
that begin once there is work and no live call has landed for 20 s, and run
until their pools drain, pausing within seconds of each live call ("The
`sleep` pass instead", below). They are alternatives,
not companions: `OB1_PASSES` naming both runs `sleep` alone, and the log says
so (SMD-3476). The scheduler itself will not run beside a follower run outside
it — by hand, or an old stack's container — it refuses at its start, and when
one starts later it ends (exit 2) before its next period begins, or within a
poll if in one; its supervisor then tries it again every few minutes, so it
starts on its own once the followers stop. The rest of this section is the
`workers` pass.

**The cost comes first.** Extraction makes a model call per thought (per
window of a long one), and consolidation up to three, one per judged pair. On
a local model that is GPU time: the dogfood brain takes 50 to 90 thoughts a
day, and on `qwen2.5:7b` a thought's extraction took 37 s at the median (two
workers), so a follower is idle most of the day. On a hosted provider it is
money per call, and each thought's text goes to the provider under the egress
policy. Decide before you enable it.

The first start drains a backlog — every thought already in the brain — so
extraction runs alone first, a one-off that does the backlog and exits, and
`workers` is named once the backlog is done ("Extraction alone on a
backlog", below). Mint the worker key, append the line keygen prints to
`MCP_ACCESS_KEYS` (comma-separated), set the raw key as `OB1_WORKER_KEY` in
`deploy/.env`, and run extraction, detached, as a one-off of the
coordinator's — the extract pass's script, as its user with its settings
(`db/coordinator.ts run <pass> [args…]`):

```bash
(cd server-portable && bun keygen.ts --name workers --scope capture)
podman compose -f deploy/compose.yaml run -d --rm --no-deps coordinator db/coordinator.ts run extract --workers 1
```

Then read where it stands, as often as you like:

```bash
podman compose -f deploy/compose.yaml run --rm --no-deps coordinator db/coordinator.ts run extract --status
```

Its `status:` line counts the pool. The backlog is done when it reads `0 in
flight, 0 pending, 0 not yet in the pool`. "0 pending" alone is not enough:
the last thought may still be in flight, and until the follower's first pass
the backlog is "not yet in the pool". If it also reads `N failed`, retry
those now, while no newer thought has been judged without them, and wait for
the line again:

```bash
podman compose -f deploy/compose.yaml run --rm --no-deps coordinator db/coordinator.ts run extract --retry-failed --workers 1
```

Then name `workers` in `OB1_PASSES` in `deploy/.env` and recreate the
coordinator, which starts both followers:

```bash
podman compose -f deploy/compose.yaml up -d coordinator
podman compose -f deploy/compose.yaml logs -f coordinator
```

From then on the stack's `up -d` brings both back, and a plain `down` stops
them with the rest: the coordinator is one of the stack's default services.

**What each one is:**
- **Identity.** Both need a worker key, and are held, never started, without
  one, so what they write carries its agent id. A key the database cannot
  resolve at start is a warning, as for a run from a checkout.
- **Settings.** `OB1_EXTRACT_FOLLOW` and `OB1_CONSOLIDATE_FOLLOW` set the poll
  interval in seconds (unset, 15). `OB1_EXTRACT_WORKERS` and
  `OB1_CONSOLIDATE_WORKERS` set the worker count (unset, 1, not the CLI's 2).
  A worker holds one model call at a time. On a local model server the
  background slots hold every background call, these workers' and
  `board-sync`'s among them, to `OB1_MODEL_SLOTS` less one per model (SMD-3379
  PR 2b-2b), so a capture finds a slot whatever the counts — where the server
  answers `OB1_MODEL_SLOTS` calls at once (a host Ollama's own
  `OLLAMA_NUM_PARALLEL` is 1 unset in current releases: raise it to
  `OB1_MODEL_SLOTS`, 2 or more) and no other brain shares it (two brains each
  take their share: per model, their chat and embed shares together below the
  server's slots, `OB1_BACKGROUND_SLOTS=chat=1,embed=1` on each of two on a
  server of 4);
  on a remote provider, set `OB1_BACKGROUND_SLOTS` to hold them. Digits only: anything else
  is refused naming the variable, and a number the CLI then refuses (`0`,
  more digits than it reads exactly) is refused naming its flag, `--follow`
  or `--workers`. Everything else is the server's environment: the model, the
  endpoints, the egress policy, the extraction window and the escalation
  model.
- **Code.** The coordinator runs the server image, which carries `db/`'s
  passes since SMD-3476, so they are the release's own and a stack with no
  checkout runs them too. A changed `db/` reaches them when the image is
  rebuilt and the coordinator recreated (`up -d --build`), as the servers'
  code does.
- **Stopping.** `stop coordinator` lets each worker finish the thought it
  holds: the coordinator passes the signal on to every pass. Its grace period
  is 120 s (a thought's extraction took 121 s at p90 on the stable brain).
  Inside it the coordinator exits 0; past it the container is killed (137). Either way it stays stopped, and
  a thought still held is not lost: its lease lapses after 900 s and the next
  run takes it (a thought whose lease lapses three times is recorded failed).
- **Refusals.** A configuration refusal exits 2: no key, a key
  `MCP_ACCESS_KEYS` does not hold, a revoked key or one whose scope is no
  caller's (`forward`, `run`, `coordinate`), a setting that is not a number
  the CLI takes, an egress
  policy that would refuse every call (`OB1_LLM_LOCAL` unset against a host
  Ollama), or (`extract`) a model or prompt version other than the one the
  brain's extraction key records. So does a provider that refuses the
  follower's first call at start — a model it does not serve, a refused key,
  a wrong base URL (SMD-2599). The coordinator does not exit: its supervisor runs
  the follower again after 1, 2, 4, 8, then every 15 minutes, and preflight's
  `workers` row says it is held, the refusal by its kind with the kind's
  remedy, and the next try (SMD-3214).
  No key, or a setting that is not digits, the supervisor refuses itself,
  before the follower starts, and holds until the coordinator is recreated.
- **Outages.** A follower waits out the database going away (it checks
  again after 5 s, doubling to 5 min) and a provider outage — a transient
  error past its pauses, a 404 naming the model while Ollama pulls it, a
  timeout its probe cannot get past — and says so in its log. The thought in
  hand goes back to the pool unrecorded, and the follower probes with a
  one-token call until the provider answers; a thought that fails again
  within 15 minutes of that is recorded failed, as its own fault (SMD-2599).
  An unreachable provider at start is waited for too. None of these exits,
  so none waits on the supervisor's clock.

**Changing the model.** A new `OB1_METADATA_MODEL`, or a checkout whose
extraction prompt version moved (after a pull), is a new extraction key, and
`extract` refuses it until told. Stop both followers BEFORE the change
reaches them:
- a running `extract` keeps extracting under the old key, over what the
  switch writes;
- a `consolidate` recreated under the new key judges every thought against
  the old model's entities, and never judges the new ones.

A plain `up -d` after the change recreates the coordinator, which starts
both, so stop them before you pull or edit — stopping the coordinator, which
stops its other passes too. Then run the switch once — a backlog, so it ends
as the first start does:

```bash
podman compose -f deploy/compose.yaml stop coordinator
# now edit deploy/.env, or move the checkout
podman compose -f deploy/compose.yaml run --rm --no-deps coordinator db/coordinator.ts run extract --switch-key --workers 1
```

Check that it exited 0, read `--status` until the done line, and retry any
`N failed` (the first start's two commands, above) before consolidation
comes back. Then bring the followers back with the REST core, whose
capture-time tagging reads the same `OB1_METADATA_MODEL`:

```bash
podman compose -f deploy/compose.yaml up -d api coordinator
```

The switch re-extracts every thought that has no row under the new key — all
of them, for a key the brain has never used. Going back to a model or prompt
version used before returns the rows that key cannot vouch for to the pool as
it records the key (SMD-2607): the failed ones, the leases no worker holds,
the thoughts the other key read since, and the thoughts edited meanwhile or
whose reading named nothing. The run says how many, and `--status` and
`--dry-run` under that key count them first. A thought the other key never
read keeps its row, so a trial over a few thoughts sends only those again.
Even so, judge a new model on a working copy (`db/tier.ts`) rather than
switching the brain to it and back: the trial's thoughts are read twice more.

A brain whose key was moved back before this rule, or by hand, holds the
other model's entities under rows that read done. Its next run returns the
finished rows another key's pool read since, with no flag and behind what is
pending; `--status` counts them. A thought another model was run over
outside the pools is not among them: its entities stand until a
`--switch-key` (SMD-4579).

Consolidation's key follows its judge model (`OB1_JUDGE_MODEL`, else the
metadata model) and prompt version, with no switch to refuse: a new one is a
new pool. The follower takes every thought with entities again and judges
each pair not already proposed — up to three calls a thought, unattended.
With `OB1_JUDGE_MODEL` set, a new metadata model leaves consolidation's key
as it was, so thoughts already judged are not judged again against the new
entities.

**Extraction alone on a backlog.** A pair is judged once, from its newer
side, against older thoughts that share an entity, have a vector and were
captured on an earlier UTC date. If the older one had no entities or no
vector yet, the pair is never judged. For captures beside a running `extract`
that almost never happens: their neighbours were extracted long before. The
exception is two captures either side of 00:00 UTC with the earlier still
being extracted. One extract worker finishes it first, since it claims in
queue order; with `OB1_EXTRACT_WORKERS` above 1 it can still be held. A
backlog is different: a first run or a `--switch-key` queues every thought at
one instant, and they are taken in no order, so a thought can be judged
before an older neighbour is extracted. Hence the first-start order above.
Once newer thoughts have been judged, three cases miss their pairs however
the passes are run (`db/README.md`, "Consolidation: proposing which thoughts
supersede which"):
- an older thought whose extraction failed (`--retry-failed` extracts it);
- an older thought whose embedding failed (the servers' vector mender embeds
  it once the provider answers and the gate allows, SMD-2889; `db/reembed.ts`
  does a whole brain);
- an import dated older than thoughts already judged.

**Consolidation applies no proposal.** Each proposal waits for a
reviewer: a person, or an agent's write key through the
`review_supersession_proposal` tool (SMD-3338), the proposal recording
the key (its kind too, once you classify it). One whose text moved under
it, or that an operator asked for with `consolidate.ts --rejudge <id>`
(a stale row), is judged again by the next pass, which settles it
unless the conflict still stands, when it waits for a reviewer again
(067). `--list` shows the queue. `--accept <id>` or `--reject <id>`
decides one, with `--note` giving your reason; the tool takes the same
over MCP or REST (`POST /v1/proposals/{id}/review`). When the listing
says the judge did not state which thought is current, an accept needs
`--direction newer` or `--direction older`.

Since migration 084 the pass also stores its related, evolves and duplicate
verdicts as `relation` facets on the newer thought — edges, not proposals,
nothing to review (`--list relations` lists them) — and since 102 a pair it
calls unrelated as a `distinct` one, two near neighbours kept apart (`--status`
counts them; SMD-3117). The pass connects as the
superuser, so it stores them. A brain that ran the pass before 084 has none for
the thoughts judged then: `--status` counts them and prints the `DELETE FROM
thought_work_claims …` that has the next pass judge exactly those again (their
model calls again), run with `podman compose -f deploy/compose.yaml exec
postgres psql -U postgres openbrain -c "…"` (`db/README.md`, "Consolidation:
proposing which thoughts supersede which").

```bash
podman compose -f deploy/compose.yaml run --rm --no-deps coordinator db/coordinator.ts run consolidate --list
```

A decision, accept or reject, is recorded under the agent of the key in
`OB1_WORKER_KEY` — on the proposal's row since migration 114, and in
`thought_audit` too when it writes or clears a pointer — which in this
container is the workers' key. To have it recorded as yours, give your
own key, a `capture` or `write` one `MCP_ACCESS_KEYS` holds (a `read` key is
refused, exit 2), to that one command: set before it on the same line, it reaches neither your shell nor the next command, and the
bare `-e` passes it into the container without putting it on the command
line:

```bash
OB1_WORKER_KEY="$(cat ~/.config/ob1/my-key)" podman compose -f deploy/compose.yaml run --rm --no-deps -e OB1_WORKER_KEY coordinator db/coordinator.ts run consolidate --accept <id> --note "…"
```

The run prints `agent: <name>` first; check it names your key. Do not
`export OB1_WORKER_KEY`: compose reads the shell before `deploy/.env`, so
every later compose command in that shell — an `up -d` included — would
start the followers under your key. Without the prefix, the decision is the
workers' key's.

The decision then prints `decided by: <your key's name>, <its kind>`, and
`--list accepted` or `--list rejected` shows the same line on each row
(SMD-2608). The `list_supersession_proposals` tool names the decider on a
`decided by:` line of its own, and `GET /v1/proposals` gives it as each
proposal's `reviewer` (SMD-3338); the GUI's `/dashboard/proposals` does not
show it yet (SMD-3322). The kind is the one the registry
held for the key when it decided: classify your key and the workers' key first
(`SELECT set_agent_kind('<key name>', 'operator')`, as `SETUP.md` says, and
`'agent'` for the workers' key), or the line reads "a key the
registry has not classified", and a kind given later reads "classified after it
decided". A decision under the workers' key — yours without the prefix, or the
pass settling a stale row it no longer finds in conflict (067) — reads
`decided by: <the workers' key's name>, …` either way; the pass's settle carries a note beginning
`settled by the pass:`. A row decided before migration 114 reads "not
recorded" unless its decision wrote or cleared a pointer, whose audit row names
the key. Accepting unattended waits on a judge that can tell conflicts apart
(SMD-1873).

### The `sleep` pass instead

`sleep` in `OB1_PASSES` runs `db/sleep.ts --follow`, the sleep scheduler
(SMD-1794, SMD-2678), as the coordinator's child. It runs the `workers`
pass's two followers' work, re-embed and re-tag, in work periods: a period
begins once a pass has work and no live call has landed for
`OB1_SLEEP_CAPTURE` seconds (unset, 20), and runs the re-derive sweep, then
re-embed when the brain has
vectors not at `OB1_EMBEDDING_MODEL`, or thoughts with none (SMD-2679; none
on a brain the server embeds at its own model, so no embedding call) — alone
until its pool drains, or for `OB1_SLEEP_REEMBED_SHARE` seconds while
extraction or consolidation has work (unset, 120; SMD-4384), the two then
taking turns in the period as long each — then
extraction, and
consolidation beside it once the thoughts captured before the period began are
extracted, so the backlog order above is built in: a thought captured since is
judged against neighbours captured on an earlier UTC date, and every one of
them not yet extracted is in that backlog, except across 00:00 UTC. Writes
that pause nothing (an `ingested` key's, board-sync's among them) no longer
keep consolidation out of a period for as long as they come, as they did while
it waited for extraction's whole pool to drain (SMD-4468). Board-sync's
observation of the day, dated 00:00 UTC, and a ticket it re-renders (which
keeps its entities until it is extracted again) hold nothing back. A ticket
created on an earlier day that it first writes during the period is backlog
until extracted, as it should be — if it lands before consolidation joins; one
landing after is judged without a wait, and a thought judged before it misses
its pair with it. A backlog thought a pause has taken goes behind the newer
writes, and the join waits until extraction reaches it, which, while writes
outpace extraction, comes only once they slow, as before. A thought whose
entities are only an older extraction key's, after a model's switch, holds the
join too, until extraction re-extracts it. Consolidation's judge calls now run
while such writes arrive. Where they would take extraction's turn — on a local
model server the judge's model (`OB1_JUDGE_MODEL`) is not extraction's, so
each turn between them can load the other model, or extraction's background
share of its model is one slot (on a local server `OB1_MODEL_SLOTS` 1 or 2;
on any, `OB1_BACKGROUND_SLOTS`'s `chat=1` or an override for its model) —
consolidation and a model subject sweep yield to extraction from the start of
either to the period's end (SMD-4495): they wait between calls while an
extraction call is asked for or running, and a second after,
`OB1_SLEEP_MAX_WAIT` at most in one stretch of extraction's calls (calls less
than a second apart), then go on for a second before waiting again. The start
says `yield:` and why, and the period says so as the yield first holds them
back. On one Ollama, a 7B extracting and a 27B judging under a capture every
6 s: extraction's median wait 23 s against 122 s without it, consolidation's
599 s against 394 s. There is no switch of its own: one judge model with
extraction's and a share of two or more turns it off. With one model, or on a
hosted provider, and slots to spare, the judge runs beside extraction. The
rule reads the brain's own count: an Ollama on the host answering one call at
a time per model (its `OLLAMA_NUM_PARALLEL` unset) while the brain counts four
is not seen — raise the host's to `OB1_MODEL_SLOTS`, 2 or more, as above.
Under a steady inflow the period can run on until the writes stop.
Beside consolidation runs the subject sweep
(`extract-entities.ts --subjects`'s following run, SMD-3306 PR 6b-2), each
thought in the subject pool given its own subject, the rules' or the judge
model's: started once a period, once extraction's whole pool has drained or
been joined past (not the backlog consolidation joins on, SMD-4468), its
claims bounded by the period's start plus 30 days, so a thought it sets back
waits for a later period. On a brain with
no pool named, the first period names one and pools every thought with no
current subject, the rules keying what they can and the judge model asked the
rest, one call at a time — a median of 71 s for the 27B with its reasoning
on, at most about 1,200 a day, so weeks on a brain of tens of thousands of
thoughts. **Upgrading to the release that brings it** — from a stack running
`sleep`, from 1.9.0, where `sleep` was a service of its own, from the
`workers` pass, or at a first start: settle what the first period asks before
the scheduler runs on the release. Leave `sleep` out of `OB1_PASSES` in
`deploy/.env` — from 1.9.0, name the other passes there as its upgrade says,
but not `sleep` yet; take `workers` out too, whose followers would run the
claim passes unpaused meanwhile — and bring the stack up on the release, its
migrations applied and no scheduler running (where it ran before, preflight's
`sleep` row warns it stopped meanwhile, as expected); set `OB1_SUBJECT_REASONING` as wanted first
(off is about 8x faster a call), since the count's pool and limit follow it;
count the first pooling in the stack, `podman compose -f deploy/compose.yaml
run --rm --no-deps coordinator db/coordinator.ts run extract --subjects
--dry-run`, with the -f files and -p the stack was started with; on a brain
whose judge model is not yet measured on the question, name the rules' pool
with the same one-off and `--subjects rules --limit 1`, which the scheduler
then follows, asking no model; then put `sleep` in `OB1_PASSES` and recreate
the coordinator. Where the scheduler named the judge model's pool first,
`--subjects rules --switch-key --limit 1` moves it to the rules' once the
judge call in hand ends, its answer dropped, what the judge recorded meanwhile
standing. A hand run that asks the judge model (`--subjects --switch-key`,
`--judge-checked`) lengthens no limit of the scheduler's: on a model server of
one slot, run it while preflight's `sleep` row reads idle, or retry the claims
consolidation failed beside it after. The scheduler never
switches a pool: another one named — a rule's, the question's or
`OB1_SUBJECT_REASONING`'s change — holds the sweep until `--subjects
--switch-key` is run by hand in the stack, and a garbage-judge alarm's trip
holds it until a `--judge-checked` run by hand; preflight's `sleep` row gives
each command. Anything else that ends the sweep sets it down for the period
alone, said on `heartbeat:sleep`, the other passes running on. While its run
asks the judge model, consolidation's judge calls each get their own 120 s and
one of the sweep's calls (1,020 s, or 420 s with the reasoning off), read as
each call starts: on a model server of one slot a call of consolidation's
waits out the sweep's call in hand, which its 120 s alone could time out. So a
hung judgement takes that long a pair to notice, and a hung provider up to
twice that, the probe after the call getting the same, until SMD-3379 PR 2b
keeps a slot's wait out of the limit.
Beside them runs re-tag (`db/retag.ts`'s following run, SMD-2298): each
thought whose tags are behind its text or the recorded key's recipe is tagged
again as a capture is, one call to `OB1_METADATA_MODEL` a thought. It starts
where the subject sweep does, once a period, and yields to extraction's calls
where the judge's passes do; where the judge's model is another on one local
model server, it also waits while a judge call is in flight, so the two
models take turns rather than each loading the other. The period stays open
until what is behind is re-tagged. **Upgrading to the release that brings
it:** where `ob1_config.retag_key` records no key, the first period records
this stack's (the metadata model and the tree's tag prompt version) and
re-tags the corpus behind it — on a brain tagged at capture under that model,
the thoughts tagged before migration 061 and the captures that fell back.
Count it first in the stack: `podman compose -f deploy/compose.yaml run --rm
--no-deps coordinator db/coordinator.ts run sleep --dry-run`, with the -f files
and -p the stack was started with, whose `retag` line is the number. A
`retag.ts --follow` run by hand keeps the scheduler down while it runs re-tag,
as a re-embed follower does: stop it and retire its row as preflight's
`workers` row says, or set `OB1_SLEEP_RETAG=off` (below) to keep running it by
hand. The scheduler never switches a key: while `ob1_config.retag_key` records
another — `OB1_METADATA_MODEL` changed, a new tag prompt version — re-tag is
held (`key`), the other passes running on, and its log and preflight's `sleep`
row give the ways out: `cd db && OB1_METADATA_MODEL=<the stack's model> bun
retag.ts --url $DATABASE_URL --switch-key --limit 1` from a checkout at the
stack's release, the scheduler's runs taking the rest; or, where the recorded
key is another model's at this prompt version, that model set back in
`deploy/.env` and `api` and the coordinator recreated (`up -d api
coordinator`), since the api tags each capture under it too. A key recorded
while re-tag runs stops it after the thought in hand. Anything else that ends
it sets it down for the period alone, said on `heartbeat:sleep`, the others
running on. `OB1_SLEEP_RETAG=off` keeps re-tag out of the scheduler, as does a
metadata model name its row cannot carry; a `db/retag.ts` run by hand is then
its runner. A
migration run beside the scheduler — `migrate.ts`' lock held
at two polls, or the ledger moved — stops its passes and ends it with exit
75, and the coordinator starts it again at once to wait the migration out
(SMD-3379 PR 1c-1, `db/README.md`'s "A migration"). Anything that refuses
re-embed — the embedding key, credit, the model not served — or its endpoint
down sets it down for
that period, said in its log and on `heartbeat:sleep`, and the other passes
run on; the next period tries again, an outage's sooner at the end of
extraction and consolidation's turn (`OB1_SLEEP_REEMBED_SHARE`, below).
**Upgrading a
brain from before migration 021:** its unlabelled vectors are re-embedded and
labelled by the first periods, one embedding call a row,
`OB1_SLEEP_REEMBED_SHARE` (120 s) at a time in turns with extraction while it
has work (0 re-embeds them all first); `bun db/reembed.ts --dry-run` says how
many first. A brain recording another
embedding model than the stack's sets re-embed aside, said in its log and on
`heartbeat:sleep` (preflight's `sleep` row says it, with both ways out where
it can print the model names), and the others run on: run
`bun db/reembed.ts --switch-model` (db/README.md's re-embed section), or put
`OB1_EMBEDDING_MODEL` (and `OB1_EMBEDDING_DIM`) back and recreate `api` and
the coordinator, which read them once. On the next live call it pauses them
within `OB1_SLEEP_POLL` seconds (unset, 5): they wait between thoughts and go
on once `OB1_SLEEP_CAPTURE` seconds pass with no live call, a model call in
hand longer than `OB1_SLEEP_ABORT_AFTER` seconds (unset, 60) aborted meanwhile,
its thought set back (SMD-3379 PR 1c-3b) — consolidation's and the subject
sweep's at most three a period's hour, their later calls run to their end. A
live call during the re-derive sweep ends the period
there (its call in hand given 2 s, then cancelled). A period ends once its
pools drain, however long that takes (SMD-3379 PR 1c-4b), and the next begins
once there is work again: a capture's claim, read each poll, or what the
idle scheduler finds reading its work whole every `OB1_SLEEP_RESCAN` seconds
(unset, 3600), and within about a minute and a poll of a vector arriving —
the vector mender's, say, which gives consolidation a thought to judge
(SMD-3379 PR 1d). Each pass's cost is the same as under `workers`, the
subject sweep's as its hand run's, spent while nobody is writing to the
brain but for the calls in hand a pause lets run.
`db/README.md`, "Sleep", has the full rules.

**What pauses it.** A live write: one through a key that is not classified
`ingested` (board-sync's sync writes are; the servers' vector mender's are
marked background and pause nothing either). That is the "live call" these
sections name. A search is not one, whatever `OB1_QUERY_LOG` says: a
running pass costs a search 24–33 ms, so its passes go on through a session of
searches (SMD-3315). Preflight's `sleep` row says whether it is working,
paused or idle, with its last period.

**First start.** The same worker key as the `workers` pass (`OB1_WORKER_KEY`,
its line in `MCP_ACCESS_KEYS`), and `sleep` in `OB1_PASSES` — once the subject
sweep's first pool is settled ("Upgrading to the release that brings it",
above) — then:

```bash
podman compose -f deploy/compose.yaml up -d coordinator
podman compose -f deploy/compose.yaml logs -f coordinator
```

The log says `working:` when a period begins, `extraction drained — consolidating
beside it` (or `extraction has done the thoughts captured before the period
began — consolidating beside it while it extracts the writes since` while
newer writes keep coming, SMD-4468), `consolidation and a model subject sweep
now yield to extraction's calls, for the rest of the period` as the yield first
holds them back (SMD-4495), `paused:` with the live call that paused
it and `resumed:` once the capture has passed, and
`the pools drained — the period ends`; `share:`
at its start names the turns, `re-embed has had its share — 120 s alone — N
thought(s) left for its next turn …` when re-embed gives way to extraction,
and `the claim passes have had their turn — 120 s — with N thought(s) waiting
for re-embed: they wait between thoughts while re-embed runs alone again`
when it takes its next turn — `caught up` in place of `had its share` or
`had their turn` when a side hands over sooner, and `re-embed, set down
earlier in this period (outage), is tried again at the claim passes' turn's
end` (SMD-4384); `budget:`
at its start names the session settings in force, and a statement past its
timeout says `<pass>: a statement passed the pass's statement_timeout (300 s)`
and `<pass> held until a restart`; re-tag's hold says `re-tag held (key):`
with its ways out, and a set-down `re-tag set down … (<kind>)` with its cause.
Each period begins with the re-derive
sweep, which says `re-derive: N orphaned lineage row(s) swept` when it deletes
any. A period that says `working:` and no consolidating line while writes keep
arriving still has backlog to extract: a thought captured before the period
began that extraction has not reached, such as one a pause took, behind the
newer writes. `extract-entities.ts --status` counts extraction's whole pool,
not that backlog: while writes arrive faster than extraction takes them it
grows, and the join waits until they slow (the limit above). `sleep.ts
--dry-run` names a thought held back across stops.
The settings go out as startup parameters, which a transaction pooler
(PgBouncer, a managed host's pooled endpoint) refuses: the scheduler connects to
Postgres directly, as the stack's own does. `extract-entities.ts
--status` (the command above) reads its progress, and a status read is not a
live call. The coordinator is a default service and `unless-stopped`, so the
stack's `up -d` and a reboot bring it back ("After a reboot", above), and a
plain `down` stops it with the rest.

**From the `workers` pass.** Settle the subject sweep's first pool first
("Upgrading to the release that brings it", above). Then name `sleep` in
`OB1_PASSES` in place of `workers` and recreate the coordinator: it stops the
followers and starts the
scheduler, never both at once. Then delete the followers' rows, or
preflight's `workers` row asks for them back. A follower run outside the
coordinator — by hand, or an old stack's `extract` and `consolidate`
containers, which `up -d --remove-orphans` removes — still keeps the
scheduler down: it refuses to run (exit 2, its log naming them) while a
follower's heartbeat is fresh, at its start or when a poll, idle or in a
period, finds one, since a follower does not yield to a live call. A follower
stopped cleanly marks its row ended, so the refusal lifts at once; one killed
past its grace leaves its row fresh for up to three of its intervals (3 min).
The coordinator does not exit on the refusal: its supervisor tries again
after 1, 2, 4, 8, then every 15 minutes (SMD-3214), and preflight's `sleep`
row says it is held and names the followers keeping it down.

```bash
# deploy/.env: OB1_PASSES=sleep (in place of workers)
podman compose -f deploy/compose.yaml up -d coordinator
# delete the followers' rows the log or preflight names, e.g.
podman compose -f deploy/compose.yaml exec postgres psql -U postgres openbrain -c "DELETE FROM ob1_config WHERE key LIKE 'heartbeat:extract:%' OR key LIKE 'heartbeat:consolidate:%'"
```

**Settings.** `OB1_SLEEP_CAPTURE` (1–86400, unset 20: the time after the
newest live call before a period begins or paused passes go on),
`OB1_SLEEP_RESCAN` (60–86400, unset 3600: how often the idle scheduler reads
its work whole, beside the claims each poll reads), `OB1_SLEEP_ABORT_AFTER`
(60–86400, unset 60: how long a model call in hand may have run, counted from
its start, when a pause aborts it, its thought set back; at least
extraction's stall floor, so each abort counts as a long stop),
`OB1_SLEEP_REEMBED_SHARE` (0–86400, unset 120: each turn's length as re-embed
and extraction with consolidation take turns in a period — re-embed alone
first, at most this long while they have work, then they run as long while
re-embed has work, waiting between thoughts in its turns as at a live call's
pause, either side handing over sooner once caught up, after the followers'
15 s poll — a pause and re-embed's isolation of an outage not counted; a
re-embed set down in the period for an outage is tried again at their whole
turn's end; the period ends, as before, once extraction and consolidation
drain, and what re-embed left, if they drained within 15 s of its
giving way, begins the next once the brain is quiet. Under a steady inflow of
thoughts with no vector — an egress policy keeping captures from a remote
embedding provider, a slow provider, a bulk import — neither pool drains:
without the share nothing was extracted, and with a share one way only no
vector came until the inflow stopped. A backlog longer than the share, a
model switch's, is re-embedded across turns, consolidation judging some
neighbours on the old vectors meanwhile. Raise it, or set 0 — no share, no
turns, re-embed alone until its pool drains, as before — to finish a model
switch before consolidation judges on the new vectors; lower it to start
extraction sooner under such an inflow; SMD-4384), `OB1_SLEEP_MAX_WAIT`
(1–86400, unset 60: among the scheduler's own calls
waiting for a share of a model server's slots, consolidation's go first, and
one queued this long goes first at the next turn — as the call ahead of it
takes its slot — after older ones that go first; not a timeout. It orders, and
each pass's slots are the same; the order matters once the scheduler's calls queue —
consolidation's workers two or more past its slots hold the other passes to
about a call a worker a max-wait — and a lower value gives them more turns;
SMD-3379 PR 2c-2. Where the host's slot broker reads a model server's loaded
models (its registry's `ps`, PR 3c-1) it also decides when one of these calls
for a model that isn't loaded is due a drain of the server: sooner where the
server is idle, later while another model's stay runs, and a higher value
leaves the loaded models to other brains for longer. It is also the most one
stretch of extraction's calls holds consolidation and a model subject sweep
back where they yield to it, SMD-4495: there a lower value gives the judge
more turns, at extraction's expense),
`OB1_SLEEP_POLL` (1–60, the most a pass goes on claiming beside a live call
before it pauses; a call in hand runs on, to that bound once paused) and
`OB1_SLEEP_WORKERS` (each claim pass's workers, unset 1; the subject sweep
runs one),
digits only (`deploy/.env.example`). The budget (SMD-2679), each pass's
session settings:
`OB1_SLEEP_STATEMENT_TIMEOUT` in seconds (0–86400, unset 300; 0 leaves the
role's or the database's own: a statement past it holds its pass until a
restart, the others going on), `OB1_SLEEP_WORK_MEM` and
`OB1_SLEEP_MAINTENANCE_WORK_MEM` in MB
(1–2097151, unset 4 and 64). Preflight's `sleep` row says the budget and any
pass a statement holds. `OB1_SLEEP_RETAG` (`on` or `off`, unset on; SMD-2298)
keeps re-tag in the periods or out of them; any other word the scheduler
refuses at its start (exit 2) and runs no pass at all, which preflight's
`sleep` row warns of. **Upgrading to 2.0.0:** `OB1_SLEEP_QUIET` and
`OB1_SLEEP_BUDGET` were removed — the coordinator no longer reads them, so
delete them from `deploy/.env`. A period now begins on work rather than after
a quiet, and runs until its pools drain rather than to a clock, so a backlog
drains in one period, paused by each live call (`db/README.md`, "Upgrading to
2.0.0"). It also runs the subject sweep, whose first period names its pool:
settle that pool before the scheduler runs on 2.0.0, with `sleep` out of
`OB1_PASSES` meanwhile, as "The `sleep` pass instead" above says. The scheduler reads its
environment once, so recreate the coordinator after changing any of them, the
key or the model: `podman compose -f deploy/compose.yaml up -d coordinator`.
A `restart` keeps the values it was created with.

**Reading a pass pair by pair** (SMD-3203). With
`OB1_SLEEP_DUMP_DIR=/var/lib/ob1/sleep-dumps`, where the coordinator mounts its
`sleep-dumps` volume, each consolidation pass appends every verdict to one
JSONL file per pass key there, as `db/consolidate.ts --dump` writes them. That
includes decide mode's link step, when it was asked and whether it capped the
pair, which a capped pair that stores no relation leaves nowhere else. Copy
them out while the coordinator runs, to a directory outside any checkout:
`podman compose -f deploy/compose.yaml cp coordinator:/var/lib/ob1/sleep-dumps <dir>`.
From a stopped container podman's copy says it copied and puts the files
elsewhere or nowhere. They hold the brain's text, each file created 0600, and
a copy keeps that mode; unset, nothing is written and the volume stays empty.

**Changing the model** is the `workers` pass's procedure above: stop the
coordinator before the change reaches it, run the switch, then bring back
`api coordinator`. The switch extracts the backlog
itself, in the foreground and beside any live traffic, as it does under
`workers`; only consolidation's new pool — the thoughts re-pooled under the
new key — is the scheduler's first period once the coordinator is back,
its start reading the work whole. An embedding model change
(`OB1_EMBEDDING_MODEL`) is `reembed.ts --switch-model`'s, run the same way:
until it records the new model, `sleep` sets its re-embed pass aside and says
so, and once it has, the periods re-embed whatever the switch left unfinished
(SMD-2679), `OB1_SLEEP_REEMBED_SHARE` (120 s) at a time in turns with
extraction and consolidation while they have work (SMD-4384), so consolidation
judges some neighbours on the old model's vectors until the backlog is done;
`OB1_SLEEP_REEMBED_SHARE=0` re-embeds it all first. A new name its heartbeat
row cannot carry (ASCII letters, digits and `. _ : @ / + -`, `<name>@<width>`
at most 120 characters) keeps re-embed out of sleep: then `reembed.ts` run by
hand finishes it (SMD-3486). A new `OB1_METADATA_MODEL` names another re-tag
key as well: once the coordinator is back, the scheduler holds re-tag (`key`)
until `retag.ts --switch-key --limit 1`, under the new model, records it, its
periods then re-tagging the rest, one call a thought (the re-tag paragraph
above).

Since SMD-2752 it checks each claim pass's start
once, before its first period — not re-embed's, which each period with work
starts and whatever refuses it sets down for that period (SMD-2679), nor
re-tag's, whose refusal at the check or a period's start sets it down for that
period alone (SMD-2298): a bad
`OB1_WORKER_KEY`, a model not served (the judge's too) or an extraction key
recorded under another model ends each
start at once (exit 2, `heartbeat:sleep` ended failed), and its supervisor
tries again after 1, 2, 4, 8, then every 15 minutes, each try refused the same
way until the cause is mended (SMD-3214), so the coordinator's log names
the cause within seconds of the first start, not at the first period, and
preflight's `sleep` row gives it and the next try. As with the `workers`
pass, a model `ollama-pull` is still pulling at a first boot is refused the
same way, and met at a later try once the pull is done. A worker key revoked
later, or the key moved by a `--switch-key` run elsewhere, ends it at the next
period, held the same way — the moved key's captures queue under it, which the
scheduler's claim reads do not see, so that period begins at the next rescan.
Each pass's banner is said once there, not at every period; progress lines
(`pool:`, `before:`) still come with each period's work.

## Refreshing a tier

`db/tier.ts` builds the canary and working tiers from stable (`db/README.md`,
"The canary and working tiers"). Its `--refresh` runs under Bun and shells to
`pg_dump` / `pg_restore`, `pg_dump` at least both servers' major (it reads
`--to` too, to show it reaches it before the reset), and no image here
carries both. `tier.sh` is the runnable form. It builds `db/tier.Dockerfile`
(`oven/bun:1.5.0-alpine` plus `postgresql16-client`, the major of the postgres
service) as `<project>-tier:latest`, the `--to` side's project, and runs this
checkout's `tier.ts` in it as two halves, each in a container of its own
(SMD-2875). Neither mounts the checkout: each is handed, by `cp`, every file git
tracks under `db`, `evals`, `scripts`, `server-portable` and `plugins`, and an
untracked one there only when it is code (`.ts`, `.mjs`, `.sql`: a migration not
yet added), never a name an env file has nor a directory whole. So no env file
is in either container, and `tier.sh` runs from a git checkout.
- **the source half**, on the `--from` side's `data` network alone, with
  `--from`'s password alone: a refresh's facts and its dump, or a promote's
  read of the canary;
- **the target half**, on the `--to` side's `data` network alone, with `--to`'s
  password and the settings `migrate.ts` reads: the guards, the restore, the
  settings, the migration and the stamps, or a promote's stamp on stable.

The source half's hand-off (the facts and the dump) passes to the target's
container through the runtime's CLI, `cp` piped to `cp`, and is never a file
on the host. No container joins both brains' networks or holds both their
passwords. Each half is still the superuser of its own brain, inside its own
project. The dump runs as `pg_read_all_data` when the login may take that role,
so it reads every table and sequence and can write nothing. `--replay` and
`--diff` need no container: they reach each brain over HTTP.

```bash
# stable (this stack's postgres) into a working copy, a scratch database on the
# same server, created first; from a branch worktree, name the running stack's
# env file (deploy/.env is gitignored)
docker compose --env-file ~/OB1/deploy/.env -f deploy/compose.yaml exec postgres createdb -U postgres openbrain_working
deploy/tier.sh --env-file ~/OB1/deploy/.env --refresh --from postgres --to postgres/openbrain_working --tier working
# replay stable's logged searches on stable and on the canary deploy/canary.sh
# stood up, each over HTTP with a read key, and diff the ids. Each brain is a
# connector name (its key is the connector's x-brain-key; canary.sh up --connect
# registers the canary's) or an http(s):// URL; a URL's key is --from-key /
# --to-key, else its ?key=, else OB1_COMPARE_KEY, which then goes to both
# brains. The variable or the connector keeps a key off the command line.
bun --no-env-file db/tier.ts --diff --from open-brain --to open-brain-canary --since 2026-01-01
bun --no-env-file db/tier.ts --diff \
  --from http://127.0.0.1:8000/mcp --to http://127.0.0.1:8011/mcp   # a key for each: no key opens both (SMD-2874)
# stable into the canary deploy/canary.sh stood up (canary.sh runs this itself):
# each side a `postgres` on its own network, --env-file the canary's file and
# --from-env-file stable's; --project names the canary's project, which a
# canary file from before SMD-2873 does not (tier.sh refuses both sides on one
# network)
deploy/tier.sh --env-file ~/OB1/deploy/.env.canary.local --from-env-file ~/OB1/deploy/.env \
  --project open-brain-canary --refresh --from postgres --to postgres --tier canary
# after a soak, the canary's version onto stable: the sides swap, so --env-file
# is stable's and --from-env-file the canary's
deploy/tier.sh --env-file ~/OB1/deploy/.env --from-env-file ~/OB1/deploy/.env.canary.local \
  --from-project open-brain-canary --promote --from postgres --to postgres
```

A working copy on stable's server is a scratch database for a branch's
migration, reset at will. It shares stable's memory and WAL as a canary must
not, since the canary is the tier that takes the risky rebuilds ("A canary
beside the stack", below).

A `--diff` or `--replay` replays what stable logged on both brains, so:
- stable must run with `OB1_QUERY_LOG=on`, which is off by default;
- the window is the most recent searches stable logged after `--since` (or at
  all), at most a page of them (`list_logged_searches`, 200);
- stable lists every key's searches only to a key it classifies `operator`, and
  any other key's own alone (SMD-5056): read with an agent key, as a connector's
  usually is, the report says "this key's own searches only", in its source and
  under the counts. To replay every key's, pass the operator's key as
  `--from-key`;
- each brain embeds its own query, so every arm replays with no model here.
  A search both brains refuse is skipped; one that only one brain fails, the
  other answering, fails the run (exit 1 on both verbs), naming that brain;
- the canary is diffed against stable as it answers now, so a thought stable
  gained since the refresh can read as a move (the report's id-set line counts
  them). Until SMD-2875 the diff read both databases from one container on
  both brains' networks, against the ids stable had logged;
- the replays are real searches, which a brain running with
  `OB1_QUERY_LOG=on` logs.

Both print the window and how many searches were replayed and skipped. A
`--diff` that replayed none says `nothing to compare` and exits 3, where a
pass is 0, a moved ranking or a failed step 1 (a refusal such as a missing
key included), and a malformed command line 2, a `postgres://` side included
(SMD-2182).

### Compare two live brains

`--diff`/`--replay` is the merge-time gate over the searches stable logged, and
prints this report above its verdict. To ask instead "are these two running
brains telling me the same thing, and if not why?" in one step, point them at
each other with `--compare` (SMD-2109):

```bash
# each brain is a connector name (claude mcp get resolves the URL + key) or an
# http(s):// URL with its key in --a-key/--b-key, OB1_COMPARE_KEY, or ?key=
bun db/tier.ts --compare open-brain open-brain-canary
# replay a supplied query set…
bun db/tier.ts --compare open-brain open-brain-canary --replay --hybrid \
  --query "highest value open ticket" --queries-file deploy/compare-queries.txt --json
# …or replay what a brain actually searched, from its own query_log
bun db/tier.ts --compare open-brain open-brain-canary --replay \
  --from-log open-brain --since 2026-09-24T00:00:00Z
```

It reads each brain as a client — the keyed `GET /health` record (version,
commit, tier, the tree's latest migration against the ledger's highest, schema
version, embedding, counts, and the **board-sync watermark**: the newest Linear
`updatedAt` any thought reflects, SMD-2261); the **exact id-set difference** (which thoughts one
brain holds and the other does not, via `list_thought_ids`, SMD-2244); and, with
`--replay`, the two search tools over a query set that is either supplied
(`--query`/`--queries-file`) or drawn from a brain's own `query_log`
(`--from-log`, SMD-2245 — each logged search replayed on the arm that ran it).
`--from-log` reads the log with that brain's own key, its connector's or a
URL's `?key=` (else `OB1_COMPARE_KEY`), and takes no key flag of its own. A
brain lists every key's searches only to a key it classifies `operator`, and
any other key's own alone, which the report then says (SMD-5056). To replay
every key's, name the brain by a URL that carries the operator's key.
The vector arm needs no local model — each brain embeds its own query. It never
prints a key and prints a one-line verdict ("current with each other" / "canary
is 1 migration behind; 407 vs 597 thoughts"), and exits non-zero when anything
differs, a search one brain fails and the other answers included (an id-set
read that failed is not counted). The default compare writes nothing; `--replay` issues real searches,
which a brain running `OB1_QUERY_LOG=on` records in `query_log` (telemetry,
migration 034, never the thoughts corpus), as any client search does. Until
SMD-2037 lands, a refreshed brain runs at pgvector's default HNSW settings, so a
hybrid-arm difference can be GUC-induced — the retrieval section says so.

The board-sync watermark is the one freshness signal a missed day of board moves
changes: a status move rewrites a ticket's thought, so the count, the newest
capture and the ledger all stay the same. The Freshness section prints
`board sync: a=…  b=…`, and watermarks half a day or more apart, or one brain
holding no usable one, are a delta the verdict names ("open-brain-canary's
board-sync watermark is 1 day older") and the exit code counts. A brain older
than SMD-2261 reads `unread` there and is not called older. A brain that has the
field but did not read it (a read that timed out or failed — it is the last the
keyed `/health` deadline reaches), or sent a malformed value, makes a verdict with no other delta "not
certain" rather than "current", exit 0 as for any unread axis, and the line says
why. A value more than an hour past the brain's database clock is passed over:
if that clock runs more than an hour slow, a fresh board move is passed over and
the watermark lags until the clock catches up. The gap is between the newest board
move each brain reflects, not how long one has been stale: a canary refreshed
after a quiet week reads a week older the hour the board next moves, and a pass
that synced one stale ticket of fifty moves the watermark as far as all fifty
would. It moves when the board does, so it says nothing of whether a sync is
alive.

`--from` and `--to` name a database on its side's network as `HOST[:PORT][/DB]`
(port 5432 and database `openbrain` by default). The wrapper builds the URL as
the services here do, with that side's `POSTGRES_PASSWORD`. A full
`postgres://` URL is used as given. Each side is a project:
- **`--to`'s** is the one `--env-file` names, `COMPOSE_PROJECT_NAME` as compose
  reads it, else `open-brain`, or `--project NAME` (SMD-2873). It names the
  image, `<project>-tier`, so a second brain's or a scratch run never re-tags
  the image another brain's runs use, and the network, `<project>_data`,
  unless `--network NAME` names it (a stack from before SMD-2583 has one
  network, `<project>_default`).
- **`--from`'s** is `--from-env-file`'s, when `--from` is another stack's with a
  password of its own (the canary's refresh names stable's; SMD-2583), or
  `--from-project NAME`, and `--from-network NAME` names its network. With none
  of these, `--from` is on the `--to` side's network. Only the password and
  the project are read from `--from-env-file`. A short-form `--from` on
  another network with no `--from-env-file` is refused, since the only
  password to build its URL from would be `--to`'s. So is a
  `COMPOSE_PROJECT_NAME` in the shell beside `--from-env-file`, where it would
  name one project for both sides, unless `--project` and `--from-project`
  (or the networks) name them.

Each of `--network` and `--from-network` is one network: a list is refused,
since a container on two would reach both brains. `--promote`'s `--from` is the
canary and its `--to` stable, so there `--env-file` is stable's. `--runtime` is
`docker` or `podman` (docker when it is on the PATH). Anything else goes to
both halves' `tier.ts` as given, so a flag it refuses is refused before
anything is dumped; `--handoff` is the wrapper's own. A wrapper flag given
twice is refused.

The env file (`--env-file`, default `deploy/.env`) is read by compose itself,
through `compose config --environment`. So a quoted value, an inline comment,
an `export` line, CRLF line endings or a byte-order mark read here as they do
for the stack. A variable set in the shell wins over the file, as it does
there. Only what `tier.ts` and `migrate.ts` read is handed to the target half,
by name, and the source half gets its URL alone:
- the knobs `migrate.ts` and `db/config.mjs` read on a refresh:
  `OB1_EMBEDDING_MODEL`, `OB1_EMBEDDING_DIM`, `OB1_EMBEDDING_DIMENSIONS`,
  `OB1_TRGM_INDEX`, `OB1_BACKFILL_LIMIT`, `OB1_CHUNK_CONTEXT`, `OB1_PLUGINS`
  and the plugin logins' secret `OB1_PLUGIN_DB_PASSWORD`, and `OB1_TIER`;
- `POSTGRES_PASSWORD`.

Every other `OB1_*` setting stays behind: the provider and worker keys,
`OB1_COMPARE_KEY` (which `tier.ts --diff` reads from the shell, and compose's
reading would carry) and the authorization server's `OB1_AUTH_*` settings. So
do access keys, `OPENROUTER_API_KEY` (a replay's embed fell back to it until
the replay moved onto HTTP, SMD-2875), `LINEAR_API_KEY` and `OLLAMA_BASE`. The values travel in a temporary
env file per half (mode 600, removed as soon as that half's container is
made), so they are not on the
wrapper's command line or the runtime's. They are in each half's container
environment, which `inspect` shows while it runs, and its URL is on the
argument lists of bun and `migrate.ts` inside it, which a Linux host's `ps`
shows (SMD-2119). The hand-off holds the source's whole dump: it is in the
source half's container until the hand-off is passed (that container is
removed then), on the CLI's pipe, and in the target's container until the
wrapper removes it. A `--handoff` given to `tier.ts` itself must not exist yet:
it is made mode 700. No `.env` file reaches a half: each is handed the code
(above), not the checkout (until review pass 4 the checkout was mounted
read-only, and both brains' env files with it). `OB1_ENV_FILES=off` and
`bun --no-env-file`, run from a working directory outside the code, stay, so
nothing would load one anyway. So only the half's own environment reaches
`tier.ts`. A failure of compose's to read an env file is named with the
command that shows compose's own words, which can quote a value of the file.

From a container every database is remote, so a short-form `--to` gets
`OB1_ALLOW_REMOTE_DB=1`. A `--to` given as a URL does not, so export
`OB1_ALLOW_REMOTE_DB=1` to reset one, as with `tier.ts` itself. In place of the
loopback check, `tier.ts` guards `--to` two ways:

- **It is not the `--from` database.** Each half reads where its database is,
  as the server says: the cluster's `system_identifier`, when that cluster's
  postmaster started, and the database's name. The source half hands its
  reading over, and the target half compares it with its own, since neither
  reaches the other's database. So `postgres` and `open-brain-postgres-1` are
  one database, and a canary copied from stable's volume, which shares its
  `system_identifier` but started at another time, is still another.
- **It is a tier a refresh can own.** That means one of:
  - a database an earlier refresh marked. Before resetting, each refresh sets
    `ob1.refresh_target` on the database, where the reset and the restore
    cannot reach it, so a refresh that failed partway can simply be re-run;
  - one stamped `canary` or `working`;
  - one whose public schema holds nothing but what extensions own;
  - a Daemonic Brain schema (`schema_migrations`, `ob1_config` and `thoughts`)
    holding no thoughts. `schema_migrations` alone is not enough, since Rails,
    Ecto, golang-migrate and dbmate use that name too.

  A `--to` stamped `stable`, a brain holding thoughts under no tier stamp,
  and another application's database are refused. The first two are most
  often `--from` and `--to` the wrong way round, and the third a name one off.
  The refusal names no override, because marking such a target by hand
  disarms the guard for it for good.

**The mark.** The mark is only ever read from the database's own setting (in
`pg_db_role_setting`), and only `canary` or `working` counts. A value set for
a role, for the server or on a connection does not count, and neither does a
`stable` or `off` set there by hand. Setting it needs a superuser, or
`GRANT SET ON PARAMETER ob1.refresh_target` (PG15+). Restoring pgvector needs
a superuser in the default install anyway, and a refresh that cannot set the
mark stops before touching anything. The mark lasts until it is cleared, and a
database restored from a canary's dump with `--create` brings it along:

```sql
-- make a database a refresh target on purpose (a new tier's database, say)
ALTER DATABASE openbrain SET ob1.refresh_target = 'canary';
-- clear it before a database that was a tier becomes the record
ALTER DATABASE openbrain RESET ob1.refresh_target;
```

`--promote` refuses a marked `--to` and prints the `RESET` for it.

Each half's container runs with `--init`, so Ctrl-C stops a refresh, and
`tier.sh` then exits with that container's status (130), so a script calling
it stops too. A half that fails ends the run there: the target half never
starts after a failed source half. Neither publishes anything. The client's major has to be at least the source
server's, and `refreshToolsReady` refuses the refresh otherwise, so a
Postgres bump in the compose files means bumping the package in
`db/tier.Dockerfile` with it. On
every PR, the deploy-stack-brains CI job seeds one thought and one logged search, then
runs through this script: a refresh, its refusal of a `--diff`, a retry over a
copy left stamped `stable` (as a refresh that died after its restore leaves
it), both refusals, a run for another project that builds that project's image
and leaves `open-brain-tier:latest` where it was, and the refusal of a list of
networks. Through the canary's first refresh, the canary step samples the
tier halves' containers: none is on both brains' data networks, and neither
holds the other side's password. The canary step then diffs the canary against stable
over HTTP (`tier.ts --diff`, exit 0), and over a window after every search
(exit 3).

The dump carries no database-level settings (`ALTER DATABASE … SET`), so the
refresh copies `--from`'s onto `--to` itself before migrating it, and resets
any `--to` has that `--from` lacks, the refresh mark aside (SMD-2037). That is
how migration 014's HNSW bounds reach the copy: without them a broad filtered
search on it walks at pgvector's defaults and returns short. Only the
database's own settings travel. Where stable's bounds come from the server's
configuration instead (`postgresql.conf`, `ALTER SYSTEM`, and 014 then seeds
none), a copy on another server has whatever that server says. A server already
running on the refreshed database keeps its old pool until it is recreated.
Grants are not carried either (the restore runs with `--no-privileges`), so a
server that connects to the copy as a role other than `postgres` needs
`bun db/migrate.ts --url <copy> --grant <role>` first. Since migration 054 a
key used recently on stable is not written on its next lookup, so a missing
grant can surface minutes after a start that looked healthy.

## A canary beside the stack

A stack that is already running holds a brain of its own, and SMD-1806 makes
it stable, the record. `canary.sh` stands the canary beside it, and takes it down again
(SMD-2038):

```bash
# from a branch worktree, name the running stack's env file (deploy/.env is gitignored)
# the canary mints its own key: no key of stable's is needed, or opens it
deploy/canary.sh --env-file ~/OB1/deploy/.env --port 8011 up --connect   # the first up names its port, and stands it up from stable
deploy/canary.sh --env-file ~/OB1/deploy/.env up                         # later ones bring it level in place, keeping its own rows
deploy/canary.sh --env-file ~/OB1/deploy/.env up --refresh               # replace its database with stable's: its own rows go
deploy/canary.sh --env-file ~/OB1/deploy/.env down --volumes
```

A plain `up` keeps the canary's database and brings it level in place
(SMD-3155; SMD-3154 made the path, then behind `--no-refresh`). Since
SMD-3314 a canary holds rows no other brain has: its own captures, edits and
keys, its own ingests and its passes' proposals. `up` mends its env file and
keys, runs this checkout's `migrate` on the canary's own database, and
recreates the servers, its proxy and forwarder on its own networks. Only
`up --refresh` replaces that database with stable's, and its own rows with
it. A canary with no database to keep (no volume, or a running one holding
no relations) is stood up from stable by a plain `up` or `--refresh`, said. A database stamped
other than `canary` in `ob1_config` is refused, naming `--refresh`: a
refresh that died before its last step leaves stable's copy, which an
in-place migration would keep as the canary's. `--no-refresh` is still
accepted: it keeps, as a plain `up` does, and is refused on a canary with no
database to keep (no volume, changing nothing; or one whose database holds
no relations), where a plain `up` would stand one up. Either form
builds its images while the canary serves, then, before its Postgres is
touched, stops its writers: its servers and its coordinator (SMD-3476). Once
the smoke has passed it recreates the coordinator on the new build, running
the passes its env file's `OB1_PASSES` names (the canary's own, never
stable's), board-sync as step 5 below says; a `sleep` or `workers` pass with
no `OB1_WORKER_KEY` in the file is held, and `up` says so and exits 1. A run
that fails after the stop says what it left stopped and how to go on. A
running writer of another profile (the import runner, the database monitor)
is refused before anything changes: stop it first.

The canary is `compose.yaml` again under the project `<stable>-canary` (SMD-2873):
`open-brain-canary` beside the default stable, `ob1b-canary` beside a brain whose
env file names `COMPOSE_PROJECT_NAME=ob1b`. Stable's project is the one its env
file names, as compose reads it, unless `--stable-project` names another.
`canary.sh names` prints stable's project, the canary's, the connector and the
canary's env file, and changes nothing. A read compose fails is refused
without compose's words, which can quote a value of the file, a password among
them (SMD-3033): the refusal names the `compose --env-file … config --quiet`
command that shows them in your own terminal, as `tier.sh`'s does. So does
`up`'s read of the canary's configuration, and so does `down`, which first
renders the canary's `compose.yaml`, so a value in the file that compose
cannot use (a `POSTGRES_SHM_SIZE`, an `OB1_STOP_GRACE`) is refused without
being quoted. Such a file is refused even where compose would still have gone
down, falling back to the project the file names. That fallback ignores `-p`,
so `down` also names the canary's project in its own shell, which compose
takes over the file's, and the fallback lands on the canary. The read of
stable's project sees
`COMPOSE_PROJECT_NAME` (the env file's, or the shell's, which wins); a stable
brought up with `-p`, or with a `COMPOSE_FILE` overlay carrying a `name:` of
its own, needs
`--stable-project`. A canary stood beside such a stable before SMD-2873 is
`open-brain-canary`, whatever `--stable-project` said: take it down first with
`--stable-project open-brain down`, since the next `up` stands `<stable>-canary`
beside it; the old canary's
`.env.canary.local` is then no canary's, and can be deleted. The
canary has its own Postgres, volume, networks and images, `OB1_TIER=canary`, and two
servers: the MCP server and the REST core. It needs Docker Compose v2
(`config --format json`, `up --wait`), which is what `docker compose` is and
what `podman compose` runs when it is installed; the Python podman-compose is
not enough.

It runs on an env file of its own (SMD-2583): `.env.<canary>.local` beside
stable's, named for the canary's project so two brains' canaries in one
directory stay apart (SMD-2873), and `.env.canary.local` for
`open-brain-canary`, the name it had before (`--canary-env-file` names
another, never stable's own file). The
root `.gitignore` has ignored `.env.*.local` since before this, so stable's
checkout ignores it whatever its age, and the temporary file it is written
in, `.env.canary-<pid>-<n>.local`, which is removed however `up` ends. The
first `up` writes it from stable's file as compose reads it, mode 600: every
setting, each with the value compose read, quoted afresh, but for these:
- **the database password**, which is a fresh one of the canary's;
- **the secrets of the profiles the canary never runs**: the authorization
  server's `OB1_AUTH_*`, n8n's `N8N_*`, the import runner's `OB1_RUNNER_*`,
  the workers' `OB1_WORKER_KEY`, and every Linear key, `LINEAR_*` in any
  letter case (`LINEAR_COMMENT_API_KEY` can comment; SMD-2882). The canary's
  own board-sync reads with a `LINEAR_API_KEY` of its own, never stable's
  (step 5, SMD-3312);
- **stable's keys and the secrets that go with them** (SMD-2874, SMD-3032):
  its `MCP_ACCESS_KEYS` (and the legacy `MCP_ACCESS_KEY`), the forwarder's
  `OB1_FORWARDER_KEY`, the plugins' webhook secrets `OB1_HOOK_SECRETS`, and
  their login roles' secret `OB1_PLUGIN_DB_PASSWORD`. And the two
  provisioning puts into n8n for plugins' workflows, `OB1_RUN_KEYS` and
  `OB1_TRIGGER_KEY` (SMD-5502), with the coordinator's two for its dispatch,
  `OB1_DISPATCH_KEY` and `OB1_COORDINATE_KEY`, the second a brain key of
  stable's in the clear (SMD-5504): a file made from here on takes none of
  the four from stable's, one made before keeps what it has, and none starts
  anything in a canary, which runs no n8n (one that kept the trigger key and
  the coordinator's two has its coordinator listen, and nothing asks it). In
  the other secrets' place the
  canary gets keys of its own (below) and, where stable sets one, a plugin
  secret of its own, from which every `up` derives each plugin login role's
  password and sets it, where the canary's Postgres has one (migrate.ts
  makes each role once and never changes its password, SMD-2756);
- **stable's `COMPOSE_PROJECT_NAME`**: the file names the canary's own
  project instead, `COMPOSE_PROJECT_NAME="<canary>"`, so compose given that file
  alone acts on the canary, never on stable (SMD-2873);
- **stable's port, address, tier and profiles**: the file holds the canary's
  own, `SERVER_PORT` its `--port`, `SERVER_BIND="127.0.0.1"`,
  `OB1_TIER="canary"` and `COMPOSE_PROFILES=""` (SMD-2874), which canary.sh
  also hands compose in the shell on every call, with an empty
  `OB1_PUBLIC_ORIGIN`: the canary is loopback alone, and stable's origin would
  have its operator GUI refuse sign-in, its origin not the canary's (SMD-2280). A file written
  since carries none; one written before may hold stable's, which canary.sh's own
  calls override, but compose run by hand with that file does not: delete the
  line;
- **nothing else**: the file is kept only if compose reads every value in it
  as stable's file reads it, less those, and no value carries stable's
  database password (a `DATABASE_URL` holding it, say, is refused, naming the
  setting; a password under 12 characters is not looked for, as it would
  match ordinary text). Stable's comments are not carried.

A value stable's file builds from a shell variable (`X=${SOMETHING}`) is
refused, naming it, rather than written as it read at that moment: write the
canary's file yourself then. The container runtime's own variables (`HOME`,
`PATH`, `USER`, `TMPDIR`, `XDG_*`, `DOCKER_*`, `PODMAN_*`, `CONTAINER(S)_*`)
are read as they are when `up` runs, and written as values. A file that is
not UTF-8 is refused too. Each of these refusals comes before stable is
stamped or anything else changes. And every `up` that finds the file checks
it first, before anything else, as an edit can undo it: a password of its
own (not built from the shell, on one line) and nothing of stable's.

**One way.** Once a canary.sh with this file has run, the canary's database
takes the canary's password, and a canary.sh from before SMD-2583 (an older
release's checkout, a branch not yet merged with it) builds the canary's URL
from stable's: its `up` stops the canary's servers, then fails the refresh
(at the canary's login, or sooner, at a stable network that no longer
exists), and the canary stays down until this script's `up` runs again, or
`down --volumes` starts the canary afresh.

From then on the file is the canary's own:
- **The password.** Every `up` sets the canary database's password to the
  file's, so a canary stood up before SMD-2583, whose database was made on
  stable's password, takes its own at its next `up`. Neither password opens
  the other stack's database, and the canary's servers hold no database
  credential of stable's. They do hold stable's other settings, its provider
  keys among them, as the canary always has.
- **The keys.** See "Its own keys", below. A file made before SMD-2874 holds
  stable's access keys, and one made before SMD-3032 stable's plugin role
  password: the next `up` takes stable's keys out (by count), mints the
  canary's, clears any raw key or webhook secret of stable's, gives the
  plugin role a password of its own, and says each by name.
- **Stable's changes.** A setting stable gains or changes later does not reach
  the canary, and `up` names each one that differs (the name, never the
  value; the port, address, tier, profiles and public origin canary.sh sets are not named).
  Edit `.env.canary.local` to carry one across, or delete it and the next
  `up` makes it again. `down --volumes` leaves it, and a canary stood up again
  makes its database on it.

**Its own keys** (SMD-2874). No key of stable's opens the canary, and no key
of the canary's opens stable. Its `MCP_ACCESS_KEYS` holds a write key `up`
mints, named for the canary's project (`open-brain-canary:write:<sha256>`,
or `open-brain-canary-2` and on when an entry of the canary's holds that name),
and the raw key is the file's `OB1_CANARY_KEY`, which `up` smokes and
registers the connector with and which no container is handed. Beside it
`up` mints a forward key, `open-brain-canary-mcp-forwarder:forward:<sha256>`, the
raw key in the file's `OB1_FORWARDER_KEY`: the MCP server's own for its calls
on the canary's REST core (SMD-2287), never stable's, and refused as a caller
like any forward key. A canary made before it gets one at its next `up`, which
rewrites `MCP_ACCESS_KEYS` for it once: its other entries kept, comments in it
dropped, and one written across lines refused until it is on one line. Any
entry of stable's forward key goes with stable's keys, listed in stable's
`MCP_ACCESS_KEYS` or not, and a re-mint takes out the forward entries an
earlier one made (`open-brain-canary-mcp-forwarder`, `-2` and on), whose raw
key is gone. For another
client, mint a key with `bun server-portable/keygen.ts --name <client>
--scope read|write` and add the line it prints to the canary's
`MCP_ACCESS_KEYS`; `up` keeps any entry that is not stable's. A refresh copies
stable's `ob1_agents` and `ob1_agent_keys` rows into the canary, but those
grant nothing: a key is accepted by `MCP_ACCESS_KEYS` alone, and those rows
can only refuse one (`revoke_agent_key`). The canary's key registers its own
agent at its first request. `up` writes these settings with
`deploy/env-file.ts` (one line a setting, through a symlink), so it needs
`bun` on PATH; a setting it must rewrite that spans lines is refused (write it on one
line, entries separated by commas), and comments inside `MCP_ACCESS_KEYS` are
not kept when `up` rewrites it. Of `OB1_HOOK_SECRETS`, stable's pairs are
taken out and the canary's own kept. Stable's keys are those its env file holds now: a key stable rotated out
before this canary's file was mended reads as the canary's own, so take it
out of the file by hand. Stable's keys set in the shell are unset
for the run, as its database password is, so they never reach the canary.

The tier and the compose profiles (none) are the canary's own. Each tier has its own Postgres server, never a second
database on stable's: a canary exists to absorb the risky migration, reembed
or index rebuild, and a shared server would share its memory, its WAL and its
crashes with the record.

It answers at `/mcp` on a port of its own, behind its own proxy and
forwarder: `http://127.0.0.1:N/mcp`, on loopback whatever `SERVER_BIND` says
for stable (SMD-2874; docs/one-brain-per-stack.md). The first `up` needs
`--port N`, which it writes to the canary's env file as `SERVER_PORT`; later
ones read it there. A `--port` that differs is the canary's port from then
on: `up` writes it to the file, one line a setting, its old line removed and
the new one at the file's end
(`deploy/env-file.ts`), reads it back through compose, and says so. It does the same for the address, tier and
profiles when the file holds others than the canary's own, as one made
before SMD-2874 does (stable's). Stable's port (its env file's
`SERVER_PORT`, else 8000, or the port its forwarder publishes) is refused.
The file's port is read only from a file holding the canary's own tier
(`OB1_TIER="canary"`, which `up` writes with the port): one made before
SMD-2874 holds stable's tier and the port stable had then, so the first `up`
on it needs `--port`.

Its networks are its own project's: it joins none of stable's, so it cannot
reach stable's database, stable's servers, or a service a compose profile
runs there, and no name inside it resolves to stable. The refresh runs one
half on each project's database network (SMD-2875): stable's `data`
(SMD-2583), which its Postgres container must be on.
Stable's half takes stable's password from stable's env file, and the
canary's half the canary's from the canary's (`tier.sh --from-env-file`);
neither holds the other's. With no profiles the canary advertises no OAuth.

From SMD-2294 to SMD-2874 a canary could answer at `/canary/mcp` on stable's
own origin instead, its two servers on stable's `mesh` network
(`compose.canary.yaml`, now gone). Such a canary moves at its next
`up --port N`: its servers are recreated on its own networks alone, on the
same volume, behind its own proxy on `N`, and its env file, whose
`SERVER_PORT` was stable's, takes `N` and the canary's own address, tier and
profiles (their old lines removed and the new ones at the file's end, the
rest of the file as it was). A connector left at `/canary/mcp`
is stable's URL, not the canary's: `up` names it, `up --connect` refuses to
replace it until it is removed (`claude mcp remove --scope user
open-brain-canary`), and `down` leaves it alone. That same `up` takes
stable's keys out of the file and mints the canary's own (SMD-2874 PR 2): a
key of the canary's own in `MCP_ACCESS_KEYS` is kept, as is an
`OB1_WORKER_KEY` whose hash is the canary's (one of stable's is cleared), so a
canary's sleep pass keeps its key; `--connect` registers the connector with
the new key, and an `up` without it says the connector holds one the canary
no longer takes. `COMPOSE_PROFILES` becomes `""`: a profile's service the
canary runs is started by naming the profile on the command line, as it
always was beside canary.sh's empty one; its passes are its `OB1_PASSES`.

`up` can be re-run, and re-running it is how the canary catches up after
stable is redeployed:

1. It refuses, with exit 2 and nothing changed, when:
   - the canary's server would dial a bare hostname for a model endpoint
     (`OB1_LLM_BASE_URL`, `OB1_CHAT_BASE_URL`, `OB1_JEV_BASE_URL`). Stable's
     compose services are on stable's `egress` network, which the canary
     never joins: `OB1_LLM_BASE_URL` unset falls
     back to the `local-models` profile's `ollama`, and the jev profile's
     setup is `http://jev:8020`. Name an endpoint the canary can reach for
     the canary alone, in the shell, which wins over the env file for the
     canary and leaves stable as it is (or in the canary's env file, once `up`
     has made it):
     `OB1_LLM_BASE_URL=http://host.docker.internal:11434/v1 deploy/canary.sh
     … up` for an Ollama on the host, or a host's full name for one on the
     LAN. It must serve the brain's embedding model. A remote provider also
     needs `OB1_LLM_LOCAL=` cleared there, or the egress gate takes it for
     local. A stack whose only model server is the `local-models` profile
     needs an Ollama on the host for its canary;
   - it has no port: no `--port`, and no env file of its own, or one made
     before SMD-2874 (stable's tier), or one naming stable's port; or the
     port is stable's;
   - its port is taken. For another container's, pass another
     `--port`; if that container is a canary stood up by hand, remove it
     instead: a canary with no database of this project's is stood up from
     stable, and nothing is lost that stable does not hold. A process on the host listening there is
     refused too;
   - `--connect` finds another connector under the name (below);
   - stable's project cannot be read from its env file, or is not a compose
     project name, or ends in `-canary`: that is a canary's own project, so a
     brain named so has no canary of its own (SMD-2873);
   - stable's Postgres, found by its compose labels (stable's project), is
     stamped `canary` or `working`, or carries a
     refresh's mark (`canary`, `working`): that is a copy, not the record.
     A mark of `stable` or `off`, an operator's protection, is not one;
   - stable's Postgres is not on `<stable>_data`, where the refresh would
     reach it (SMD-2583);
   - the canary's env file, when it has one, holds no `POSTGRES_PASSWORD` of
     its own, or one built from the shell or spanning lines, or holds
     stable's database password anywhere (above), or names a project other
     than the canary's (SMD-2873). One that names none, made before SMD-2873,
     is let through with a note to add `COMPOSE_PROJECT_NAME=<canary>`.

   Stable with no tier stamp is stamped `tier=stable`. When stable's server
   runs without `OB1_TIER=stable` it says so; set that in the env file and
   recreate the REST core (`up -d api`).
2. It writes the canary's env file if there is none (above), or writes to it
   the canary's own port, address, tier and profiles where it holds others (a
   `--port` that differs, a file from before SMD-2874), and starts the canary's
   Postgres. Once standing servers are stopped (3), it sets the
   canary database's password to that file's. Then, on a canary with a
   database, it runs this checkout's `migrate` on it in place (SMD-3155).
   With `--refresh`, or on a canary with no database to keep, it refreshes it
   from stable through `tier.sh` instead, one half on each project's database
   network: the dump, the settings, a migration with this checkout, the stamp
   and the mark ("Refreshing a tier", above). Stable's password comes from stable's env
   file alone and the canary's from its own: a password set only in the
   shell is not used, since canary.sh unsets it (compose would let it win
   over the canary's file) and tier.sh refuses one beside
   `--from-env-file`.
3. It builds the server image from this checkout (as `api`) and recreates the
   REST core, so its pool opens on the migrated or refreshed database, then the MCP server at `/mcp` (SMD-2287), on the same image and
   the file's own forward key, and starts its own proxy and forwarder,
   recreated only when their port changed. It waits for the keyed `/health` to
   be the REST core's record, which the MCP server answers only once the REST
   core behind it does. Standing servers are stopped before the refresh, so
   nothing serves the copy mid-restore through the connector, or writes rows
   the restore then collides with. `OB1_GIT_SHA` is the checkout's
   `git describe`, unless the shell sets it.
4. It smoke-tests the canary with its own key, `OB1_CANARY_KEY`. The keyed `/health` must
   say `tier` `canary`, and `smoke.sh` must pass. Then the vector arm, which
   `smoke.sh` leaves out. A candidate thought is searched for by its own text, with
   every literal that search matches exactly taken out: SMD keys, dates,
   paths and identifiers, as `extract_search_needles` finds them. It must
   come back as Result 1, at 50% or more. Up to five candidates are tried,
   and the first that passes decides.
   - Taking the literals out matters. `search_thoughts` is hybrid, and it
     scores a keyword hit by cosine too, so a probe holding an identifier was
     found by the keyword arm at 0.2% under a provider answering random
     vectors.
   - The floor is what a thought scores against its own text. On the
     dogfood's brain that was 78–94%, and about 0 under the random provider
     or another model.
   - Five candidates, because with the literals out two session summaries of
     one template are nearly one text, and the vector arm rightly ranks a
     sibling first. On the dogfood's brain that happened to 10 of the 30 newest
     candidates, with at most two misses in a row. From any of the 26
     starting points the first five held a pass, and a broken provider or
     index fails all five.
   - Candidates are the newest thoughts embedded with the brain's model
     whose opening, digits aside, no other thought shares.
   - A canary with no such thought is not checked, and says so, unless stable
     had one before the refresh: then a migration emptied the vectors, or the
     model changed without a reembed, and the smoke fails.

   `--no-smoke` skips the smoke.
5. Its coordinator runs board-sync on the new build when the canary's env
   file's `OB1_PASSES` names it and the file holds a `LINEAR_API_KEY` of its
   own (SMD-3312, SMD-3476). A canary
   upgraded in place (a plain `up`) is never refreshed, and a refresh was
   what brought it stable's ticket rows, so without its own board-sync its
   copy of the board stays as it was at its last refresh. The coordinator
   stops with the other writers before the canary's Postgres is touched (3).
   - **The key is the canary's alone:** a Linear personal API key made for it
     with Read access alone, one line in its env file (`.env.canary.local`
     beside stable's for open-brain-canary):

     ```bash
     LINEAR_API_KEY=lin_api_…   # the canary's own, Read access alone
     ```

     Never stable's: a personal key can write unless it was made read-only,
     and board-sync runs an unreleased build's `db/` on the canary (the
     canary's server image, built from the tree `up` ran from). **Making the key read-only is what keeps the canary off
     the board's writes**; canary.sh cannot tell a key's access, and what it
     checks guards against accidents, not against a write key it has never
     seen:
     - the file never gets stable's;
     - every `up` clears from it a `LINEAR_API_KEY` that is one of stable's
       Linear keys (its comment key included, stable's file read with and
       without the shell's variables, and any exported in canary.sh's own
       shell), said;
     - it refuses a key set on two lines with a value each (compose reads only
       the last), and one that reads otherwise with the shell's variables
       (`${X:-…}`);
     - canary.sh unsets every Linear key from its own shell, so a shell
       exporting stable's does not reach the canary.
   - **It never posts a finding to the board.** Every `up` clears any other
     Linear key from the file (`LINEAR_COMMENT_API_KEY` pasted in, say), and
     canary.sh holds `LINEAR_COMMENT_API_KEY` empty for every compose call it
     makes besides.
   - **Turning it on** in a canary that holds rows of its own: set the file's
     `LINEAR_API_KEY` line (one line; a clearing leaves it as
     `LINEAR_API_KEY=`, to fill in) and name `board-sync` in its
     `OB1_PASSES`, then `up` (`up --refresh` would replace
     those rows with stable's). **Checking it syncs:** the
     canary's `brain_info` shows a `heartbeat:board-sync` alive and a
     board-sync watermark that keeps up with stable's.
   - **Turning it off:** take `board-sync` out of `OB1_PASSES`, or empty
     the key's line, and re-run `up`: the coordinator comes back without it,
     said, and the run says the canary runs no board-sync.
6. With `--connect` it registers the Claude Code connector named for the
   canary's project, `open-brain-canary` beside the default stable (`--name`
   names another), at user scope, under the canary's own key; a new
   session sees its tools. The URL is the canary's: `/mcp` on its port.

`down` removes the canary's containers, its coordinator among them, and its
own networks. It
deregisters the connector only when `claude` has it at user scope and at a
URL of the canary's: one of its ports on loopback (`127.0.0.1`,
`localhost`), with any path and any `?key=`. A connector on stable's port
at `127.0.0.1` or `localhost`, whatever its path (stable's own `/mcp`, or
`/canary/mcp`), is never the canary's, and `down` names it as stable's. An
`up` that moves the canary to another port without `--connect` leaves the
connector where it was, and says how to move it: that old port is no longer
the canary's from the next run, so remove the connector first, then
`up --connect`.
One at the root of the canary's port, the URL from before `/mcp`, is one
the canary no longer answers since v2.0.0, when the root became the proxy's
404 (SMD-2532); `up` says so, and `--connect` moves it to `/mcp`.
The canary's ports are `--port`, its env file's `SERVER_PORT`, and the one
its forwarder publishes, read from the container running or stopped (a
reboot can leave it stopped: "After a reboot" above).
`claude mcp get` shows the
entry that wins for the current directory, so a local entry by the name
hides a user one behind it. One by that name anywhere else, or in local or
project scope, is left alone with a line saying so, and `up --connect`
refuses to replace it. `--volumes` also deletes the canary's database, and
only once it says it is a canary: stamped `canary`, marked by a refresh, or
holding nothing, which is what a first refresh that died before its mark
leaves. A refusal puts the canary's Postgres back as it found it. The volume
is looked for by name (`<stable>-canary_pgdata`, `open-brain-canary_pgdata`
beside the default stable), which is how `compose down --volumes` removes it.
With none there is nothing to delete, and nothing is started to find out.
The canary's sleep dumps (its `sleep-dumps` volume, SMD-3203) go with the
database: the coordinator that mounts it is a default service, so compose
counts the volume.
Neither touches stable: `down` acts on the canary's project alone.

On every PR, the deploy-stack-brains CI job runs `canary.sh` beside its stack, in
two steps. The first is every refusal above, each with exit 2 and nothing
started, stamped or registered: no port, a canary file naming stable's port,
stable's port given, an empty `--port`, a `--stable-project` no project
could be named, a stable env file compose cannot read and a canary one at
`down` (the value compose's error would quote printed nowhere), and a connector
left at `/canary/mcp` among them. The second is the canary's life, in four
`up`s:
- `up --port 8011 --connect` over a stable carrying the protective mark
  `stable`. The canary must answer at `127.0.0.1:8011/mcp` with tier
  `canary` and OAuth not configured, its env file must hold its own port,
  address, tier and profiles, and its own minted key alone in
  `MCP_ACCESS_KEYS` (no key hash of stable's, a plugin role password of its
  own, no webhook secret of stable's), every canary container must be on the
  canary's own networks alone, and stable's mesh must hold none. Stable's
  smoke key must list nothing at the canary and the canary's nothing at
  stable, each listing at its own; its probe must pass on a thought whose text
  holds literals, searched for without them;
- a second `up`, `--refresh` (a plain `up` keeps since SMD-3155), with no `--port` (its env file's) under
  `SERVER_BIND=0.0.0.0`, against a provider stub serving another model. The
  canary's forwarder must stay on loopback and stable's `/canary/mcp` be the
  proxy's 404; the thought put on stable just before it must reach the
  canary, and the smoke must fail on the floor;
- a third `up`, with a connector at the port's root: named as one the
  canary no longer answers, and the root the proxy's own 404 with no
  `Deprecation` header (SMD-2532);
- a fourth `up`, a plain one on `--port 8012`, which keeps the canary's
  database (a canary-only row survives, no tier half runs); then a database
  stamped `stable` refused, running and stopped; the port written to the canary's env file (written
  mode 600, compose reading 8012), its forwarder moved, 8011 free, and a
  connector left at 8011 named, one `SERVER_PORT` line left; then 8013
  edited into the file by hand with stable's keys added back to
  `MCP_ACCESS_KEYS`, and an `up` with no `--port` moves there, names the
  connector left at 8012, and takes stable's keys out by count, keeping the
  canary's own key and one `MCP_ACCESS_KEYS` line;
- `down --volumes` refused on a canary stamped `working`, an empty canary
  deleted, and nothing to delete once the volume is gone (a local-scope
  connector left alone);
- a volume by the canary's name that compose did not make, holding a table,
  refused with nothing left running;
- connectors at stable's own `/mcp` and at `/canary/mcp` left alone, and a
  last `down` that removes the canary's, by its env file's port.

Afterwards the stack's Postgres container, its thoughts and its server are
checked unchanged. A stand-in `claude` on PATH answers `mcp get` there. The
provider stub embeds by bag of words, and the probe thoughts are seeded with
its vectors, so a thought is near its own text and far from the others. Its
wrong-model mode scores a thought's own text at about 30%.

### Upgrading the canary to a newer commit of main

A plain `up` brings the canary level with the checkout it is run from. When
that checkout is to be a newer commit of main, `canary-upgrade.sh` (SMD-4605)
does what goes around the `up`:

```bash
deploy/canary-upgrade.sh --env-file ~/OB1/deploy/.env --plan main      # read and say only: what main's head brings
deploy/canary-upgrade.sh --env-file ~/OB1/deploy/.env 9ba376633        # upgrade to that commit
deploy/canary-upgrade.sh --env-file ~/OB1/deploy/.env --from 0d9509268 9ba376633   # …only if the canary runs 0d9509268 now
deploy/canary-upgrade.sh --env-file ~/OB1/deploy/.env --redo 9ba376633 # run that commit's up again, after one that failed
```

In order. Steps 1 to 3 fetch main's remote, and otherwise make nothing and
change nothing; a refusal there says "nothing was changed", meaning the
canary, the trees and the dumps, and exits 2:

1. **Finds the canary** as `canary.sh names` gives it for the env file, reads
   what it runs (its api's commit stamp), fetches main's remote and resolves
   the target: a sha, any name git resolves in the script's checkout, or
   `main` for main's head as fetched. Where the api, the MCP server, the
   coordinator and the GUI (where the canary has one) all run the target from
   a clean tree, there is nothing to upgrade: step 7's checks are made of it,
   and that is all. An api at the target beside a service that is not, or
   that is stopped, is an upgrade that did not finish, and is gone on with.
2. **Refuses** a target that does not contain the commit the api's stamp
   names, or any other service's (a rollback; a service other than the api
   whose stamp names no commit there is not held), one that `origin/main`
   does not contain (`--main` names another branch), and, with `--from`, a
   canary that runs something else. `--from` takes the canary's
   commit (a sha, full or short, or a tag on it) or its whole stamp, and is
   for a command written at one time and run at another: on a host where
   several sessions work, the canary may have moved between the two. A
   canary whose api already runs a clean build of the target is taken for
   that command's own work, and is not held to it.
3. **Says what the target brings** (the first-parent commits between the
   two, the migrations added, how much changed under `deploy/`) and reads
   what the upgrade needs. A tree already there for the target must be this
   repository's worktree at the target, without changes, and readable by
   others in all that git does not ignore. The canary's Postgres must
   answer, and its ledger must not be past the target's last migration:
   `canary.sh` migrates before it recreates the api, so an upgrade to a
   newer commit that failed between the two leaves the api's stamp old and
   the database new, and the older tree would run on the newer schema.
   `--plan` ends here, at the first refusal or with none, and runs no census.
4. **Makes the tree** the canary is built from: a detached worktree at the
   target, `canary-<first 7 of the commit>`, beside the tree the canary runs
   from now (`--trees DIR` names another place). It is made under umask 022
   whatever the caller's, since the images copy its modes and their
   processes read it as another user.
5. **Dumps the canary's database** (`pg_dump -Fc`, mode 0600) to
   `~/.local/share/open-brain/backups` (`--backups DIR`, or under
   `XDG_DATA_HOME` where that is set); a directory this makes for it is
   0700, and one already there keeps its mode. The canary still serves then:
   what it writes between the dump and `canary.sh` stopping its writers is
   not in the dump. Then the canary's stamp is read again, and a canary
   another session moved meanwhile is left alone.
6. **Runs that tree's `canary.sh up --no-refresh`** with the env file, under
   umask 022: the canary's own rows are kept. The shell's `OB1_GIT_SHA` is
   not handed on, so the stamp is the tree's own.
7. **Checks:** the api, the MCP server, the coordinator and the GUI (where
   the canary has one) are each in the running state, which a container
   between two restarts is not, each built from the target's clean tree; the
   ledger's highest migration is the target's last; there are no fewer
   thoughts than before; and the coordinator has stamped its row
   (`heartbeat:coordinator`) as this container. Where that row says it holds
   a relay to the host's slot broker, the broker must answer it. The row is
   one not ended and under three minutes old, past which the brain itself
   calls it stale, read up to thirty times two seconds apart, and once where
   the canary was already there or the `up` failed. A canary already there
   has no earlier count of thoughts to compare.

- **Where it stops, it says what it left.** From step 4 until the `up`, a
  stop (git will not make the tree, the dump fails, the canary moved) says
  "This run changed nothing of the canary's", names a tree this run made
  and a dump it wrote, and exits 1; a dump that failed or came out empty is
  removed. A check of step 7 that does not hold is named, and the exit is 1:
  of a canary already there too, with `--plan` or without.
- **A `canary.sh up` that fails** is said with its status, the tree and the
  dump. Step 7's checks still run, to say where the canary stands, and the
  exit is 1 whatever `canary.sh`'s was (130 aside). `canary.sh`'s own lines
  say how to go on. Where they say to re-run `up`, that is this command with
  `--redo` and the same commit as the target (`main` may have moved since).
  With `--redo` the tree is checked and the database dumped again first, so
  the canary's api container must still be there and its Postgres up;
  without them, the way is the target tree's own `canary.sh up --no-refresh`,
  with the same `--env-file`, under umask 022. Without `--redo`, a canary
  whose services already run the target has nothing to upgrade.
- **A Ctrl-C, a TERM or a HUP** is said, before and during the `up` with the
  tree and the dump this run left, and exits 130. Before the `up` this run
  has changed nothing of the canary's, and a dump half written is removed.
  During the `up`, `canary.sh` answers a Ctrl-C itself and its lines say
  what it left; no check is made after. During the checks, they are cut
  short, and the message says whether the `up` had ended well. The script
  answers once the command in hand has ended: for a signal sent to the
  script alone, not to its process group as a terminal's Ctrl-C is, that is
  the end of a whole `canary.sh up`, and the message says whether it ended
  well. Where it did, the same command again makes the checks.
- **A census.** `--sql FILE` runs FILE on the canary's database before the
  upgrade and after it, and shows its output: the rows this upgrade's
  migration or pass touches, counted. `--sql-var NAME=VALUE` hands it a psql
  variable. The session is read-only (`default_transaction_read_only`), which
  FILE itself could turn off. A census that fails says so and stops nothing.
  None is run for a plan, or of a canary already there.
- **The canary is `canary.sh`'s.** Its project comes from `canary.sh names`.
  `--runtime` is handed on, and so are `--stable-project` and
  `--canary-env-file`, for a canary stood up with them. Its containers are
  found by `deploy/lib.sh`'s `containers_of`: a stopped one too, and never a
  one-off `compose run`. Of a container's environment the script prints the
  commit stamp alone.
- **One upgrade at a time.** `canary.sh up` holds no lock: two sessions that
  upgrade one canary at once are not kept apart by this script either, past
  the second read of the stamp in step 5.
- **Left to each upgrade:** the census, and a look at `.env.example` between
  the two commits for a setting the canary's own env file should gain. Step 3
  says whether `deploy/` changed.
- **The tree the canary ran from before is left where it is.** Where it is a
  worktree made for the canary, remove it with `git worktree remove` once
  nothing uses it; a tree deleted by hand stays registered until
  `git worktree prune`.

`deploy/test-canary-upgrade.ts` runs it against a stub runtime, in two
parts. With a stub git that answers only calls of the exact shape it knows:
the refusals of steps 1 to 3 with nothing made, the stops after them with
exactly what was left, the tree's and the dump's modes under a caller's
umask of 077 and of 022, the order of the fetch, the reads, the tree, the
dump and the `up`, a `canary.sh up` that fails and a re-run after it, a
signal during the fetch, while git makes the tree, during the dump, during
the `up` (to the process group, and to the script alone) and during the
checks, and each check after. With the git on PATH, on a scratch
repository made there: a stamp of seven digits, a stamp that is a bare tag,
a migration renamed between the two commits, a side branch, a plain
directory inside the repository's own checkout where the tree would be, a
tree reached by a link, a tree git refuses to make. The real
`canary.sh names` runs in every run past the argument checks but one, and
in the first case the real `canary.sh` is handed the arguments the script
gives the target tree's.

## The typed-decision tier

The Jev spikes — a reranker, a question router, extraction gates — each need a
model that answers a bounded question ("is this true of this text?", "which of
these options?") with a calibrated probability in one forward pass. Ollama
cannot serve one (its API exposes no option logits), so the `jev` profile runs
[`jev/serve.ts`](../jev/README.md) — Verdict v1.4 on onnxruntime's CPU
provider — beside the stack (SMD-2050):

```bash
# deploy/.env: OB1_JEV_BASE_URL=http://jev:8020 and OB1_JEV_LOCAL=1
podman compose -f deploy/compose.yaml --profile jev up -d
podman compose -f deploy/compose.yaml --profile jev logs -f jev
```

The first start fetches the pinned weights (606 MB, about 20 s here) into the
`jev-models` volume — on a link slower than ~1 MB/s that outlasts the
healthcheck's ten-minute start period and the server, which waits for a
healthy `jev`, does not start: pre-pull with
`podman compose -f deploy/compose.yaml --profile jev run --rm jev --fetch-only`; every start verifies each file's sha256 and replaces one
that does not match (a verify-only restart serves in about a second). A
fetch that fails — no network yet after a reboot, the hub down, a file that
hashes wrong — does not end the service: it is tried again after 1, 2, 4, 8,
then every 15 minutes, `jev` unhealthy meanwhile, and a bad `JEV_THREADS`
holds it until a recreate (SMD-3214); `--fetch-only` still exits on either. About
1 GB resident, outside Ollama's scheduler. With `OB1_JEV_BASE_URL` set the
server's preflight dials the tier and fails the start when it does not answer,
so set the knob with the profile, not before it; with the profile the server
waits for `jev` to be healthy (`depends_on … required: false`), so the first
start's fetch does not crashloop it. `compose restart api` does not start
what the server depends on: with `jev` stopped the server's preflight fails
and restarts it until `compose --profile jev up -d` brings the tier back
(preflight's remedy says so). The tier answers one request at a time, and with
`OB1_JEV_LOCAL=1`, as the profile's tier is declared, the background slots'
defaults hold its background calls to one (SMD-3379 PR 2b-2b), so a capture's
live genre call waits at most the one background call in hand: measured against a stub tier of 300 ms a call, about 200 ms, the rest
of the call it arrived behind. A full batch of 64 decisions is ~25 s in the
container; `JEV_THREADS` (and `JEV_HUB`, a mirror for the weights) in
`deploy/.env` reach the service. A spike run from a checkout
adds `-f deploy/compose.host-ports.yaml` and reaches it at
`http://127.0.0.1:8020`; without compose, `bun jev/serve.ts` on the host serves
the same contract on the same port.

## Orchestration

Daemonic Brain's orchestration tool is n8n (`../docs/orchestration-tool.md`,
SMD-1863). It runs workflows that need state — a schedule, a trigger, a retry,
a cursor. The `orchestration` profile runs it beside the stack (SMD-2210).
The image is n8n's, pinned by digest and never vendored.

n8n itself reaches the brain only through the REST core, `http://api:8000`
on `egress` with the key in `x-brain-key` (SMD-2295, under SMD-2282's
decision 1), with a capture-scope key, and holds no write key. A plugin's
workflow, where provisioning loads one (below), calls the REST core's run
listener instead, `http://run.ob1.internal:8001` on `runs`, with its
plugin's `run` key (SMD-5502). A capture
is `POST http://api:8000/v1/thoughts`; the REST core's contract is
`GET http://api:8000/openapi.json`, which needs no key. The one exception is
the profile's import runner (SMD-2212, below). It writes brain tables
directly, the way the pipeline does from a checkout, and a workflow holding
its key can cause those writes. That is the ADR's decision 4, amended, and
the runner's key is bounded by its allowlist. OB1's part is the provisioning
step in `orchestration/`, the templates it loads from
`orchestration/templates/`, and the runner.

Below, `compose` stands for `podman compose -f deploy/compose.yaml --profile
orchestration`, or docker compose.

```bash
bun deploy/orchestration/provision.ts --init   # once: the profile's secrets into deploy/.env (it never replaces one)
podman compose -f deploy/compose.yaml --profile orchestration up -d
bun deploy/orchestration/provision.ts        # --env-file for another file; --rotate for a new API key
# Optional, for a template that captures into the brain (none ships yet): a CAPTURE key
cd server-portable && bun keygen.ts --name n8n --scope capture && cd ..
#   the key into deploy/.env as N8N_BRAIN_CAPTURE_KEY, the line it prints into MCP_ACCESS_KEYS,
#   then recreate the REST core, which reads the list, and provision again (compose up -d api;
#   a restart keeps the old keys)
```

**A plugin's workflows** (SMD-5502) load in the same run: those of the
plugins `OB1_PLUGINS` names, from `plugins/<name>/workflows/` in the
checkout, each read first against the rules check 31 reads
([plugins/README.md](../plugins/README.md), "Loading into n8n", which has
the operator's part). They need two kinds of key that `--init` does not write
and nothing mints yet (SMD-5675): `OB1_TRIGGER_KEY`, one random value
(`openssl rand -hex 32`), and in `OB1_RUN_KEYS` a `run`-scope brain key for
each such plugin, as `plugin=key` pairs separated by spaces (`bun keygen.ts
--name run-<plugin> --scope run`, its line into `MCP_ACCESS_KEYS`, then
recreate the REST core, which reads the list: `compose up -d api`). A
release from before the `run` scope does not start with such a line, so
take it out before rolling back to one ([SETUP.md](../SETUP.md), "Access
keys and scopes"). List one for a plugin whose workflows you load, and for
no other. A plugin
with a workflow file and no key refuses the run; a brain with no plugin
workflow needs neither. Provision again after `OB1_PLUGINS` changes: a
plugin taken out of it keeps its workflows published in n8n until then.
A run refused before it writes, for a rule or a key, unloads nothing. The
plugins' part comes last, so a run that fails there has loaded and
unloaded the templates as before. It goes on past each failure it can and
names them all at its end with what it unloaded. Where anything before
its last step failed it deletes no plugin's credential: the next run
with no such failure does. With no plugin workflow at all, two
things still change: provisioning reads `OB1_PLUGINS`, from the env file
alone, and refuses a name that is no plugin of the checkout or is given
twice, and the n8n credential names
`OB1 run trigger`, `OB1 run — <plugin>` and `OB1 plugin <plugin> — <id>`
are its own, so a credential of yours under one is deleted at the next
run and a published workflow that names it unpublished.
Nothing asks for a plugin's workflow to be started yet (SMD-5503).

`--url` names n8n's origin where it is not `http://127.0.0.1:$N8N_PORT`. A
user and password in it (`http://user:pass@host`, for a front before n8n)
are sent as Basic on every request, beside n8n's own key or session, on any
Bun, and printed as `***@` (SMD-2894).

`--init` writes `N8N_ENCRYPTION_KEY`, `N8N_OWNER_PASSWORD` and its bcrypt
hash `N8N_OWNER_PASSWORD_HASH` (single-quoted, since compose would read its
`$`s as variables), `N8N_MCP_KEY`, `N8N_WEBHOOK_KEY`, the import runner's
`OB1_RUNNER_KEY`, and `OB1_RUNNER_DB_PASSWORD`, its database role's (SMD-2289),
where the file has none. A stack provisioned before SMD-2289 runs `--init`
once more to gain the password, then `compose --profile orchestration up -d
--build`, so the migrator's image carries `login-role.ts`. Without the
password, `compose --profile orchestration up -d` fails naming `orchestration-runner-role`, whose log (`compose logs
orchestration-runner-role`) says to run `--init`, and the runner is not
started, the one already running included. n8n sets its owner from the email and the hash at every start
(`N8N_INSTANCE_OWNER_MANAGED_BY_ENV`). So the owner exists from the first
boot, and nobody who reaches the port before provisioning can claim the
instance. To change the password, edit it, run `--init` again, and recreate
n8n: `compose up -d n8n`. A `compose restart` keeps the environment the
container was created with, and so the old hash. `--init` re-derives a hash that no longer matches, and rewrites one
whose line is not single-quoted. Keep the password within 72 bytes: bcrypt
reads no further, and `--init` refuses a longer one. Without the key or the
hash, the container exits at once with the reason in its log, and `ps` shows
it restarting. The step reads `deploy/.env` alone. A shell variable of the
same name overrides the file for compose, so an exported `N8N_OWNER_EMAIL`
or `N8N_PORT` would split the two, and an `OB1_PLUGINS` exported and not
in the file would have this step unload the plugins' workflows the
servers run.

The provisioning step runs from a checkout against the loopback port. It
signs in as the owner and keeps n8n's API key in `deploy/.env` with its id,
its scopes and the file's tag (`N8N_API_KEY`, `_ID`, `_SCOPES`, `_TAG`), all
written at once. The key carries ten of n8n's 106 scopes, the credential
and workflow calls the step makes, and it expires after `N8N_API_KEY_DAYS`
(90). A run mints a new key when that one has less than a week left, or on
`--rotate`. Every run deletes every other key this env file minted, and
n8n answers a deleted key with 401. A key an interrupted run left behind
goes on the next run. A second env file provisioning the same n8n keeps its
own key: each file tags its keys, and a tag counts only beside a fingerprint
of the machine (its stable id, not its network hostname) and the file's
real path (`N8N_API_KEY_TAG_OF`). That holds for another machine's checkout
provisioning this n8n, and for a copy of `deploy/.env`, which mints under a
tag of its own on its first run and revokes nothing. A moved file does the
same. The step names the tag it left, with its live keys, and `--adopt`
revokes them. A symlinked `deploy/.env` is written through, and stays a
link. Then the step creates or patches each
credential from `orchestration/credentials.template.json` with values from
the env file, and creates or replaces each template. A replaced workflow
loses edits made in the editor: the template is the source. A setting the
file does not give is kept: n8n holds it through a write (measured on
2.40.6). Run it again
after changing a key in `deploy/.env` or a template. Before it writes
anything, it refuses:
- a brain key at write scope, or one `MCP_ACCESS_KEYS` does not list,
  wherever in a credential it sits: a header, `Bearer <key>`, a URL's `?key=`;
- a key whose scope is not the one its credential declares (`brainScope`);
- one of OB1's own keys (the inbound keys, the runner's) in any other
  credential, a vendor's included, or inside a longer value: each does one
  job;
- a template naming a credential no template declares, or a workflow
  (`ob1wf:<template>`) no template is;
- a credential under a name provisioning gives the credentials it makes
  for plugins' workflows (`OB1 run trigger`, `OB1 run — …`,
  `OB1 plugin … — …`).

A credential marked `optional` whose value is unset is skipped, and so is
every workflow that needs it. Without `N8N_LINEAR_API_KEY` the act tool is
not loaded, and the run says so. A run also unloads what it no longer
produces:
- a workflow skipped that way, and an import instance whose pipeline left
  `pipelines.json`, are unpublished (their endpoint, webhook and schedule
  stop; the workflow stays, with its history);
- a skipped optional credential is deleted, with the key it held;
- a plugin's workflows and credentials that the run no longer loads
  (SMD-5502), told another way:
  [plugins/README.md](../plugins/README.md), "Loading into n8n".

A workflow counts as a template's when its name fits the template's and it
carries one of the template's node ids. So a workflow of your own is never
touched as a template's, but a copy of an OB1 workflow renamed to an instance's name counts
as that instance.

No secret sits in n8n's environment but the encryption key and the owner's
hash, and no workflow can read one from there
(`N8N_BLOCK_ENV_ACCESS_IN_NODE`). n8n rate-limits sign-in to five a minute,
so several runs in a row can meet a 429. The step says so.

**An AI client** connects to an MCP endpoint a template publishes, at
`http://127.0.0.1:5678/mcp/<path>` (the port is `N8N_PORT`) with the header `x-n8n-key: $N8N_MCP_KEY`
(Claude Code: `claude mcp add --transport http n8n <url> --header
"x-n8n-key: …"`). What that endpoint exposes is workflow-shaped: an act tool
that is a multi-step flow, or a trigger an agent may pull. The brain's own
tools stay on the brain's endpoint, under the client's own key (decision 7).
**An on-demand run** is a POST to `/webhook/<path>` with the header
`x-n8n-run-key: $N8N_WEBHOOK_KEY`. The two keys are separate: the MCP key
starts no run, and the run key opens no MCP endpoint (both measured).

**The act tool** (`templates/act-mcp.json`). `/mcp/ob1-act` lists one tool,
`linear_file_issue`. It is a multi-step flow in its own workflow
(`templates/act-linear-file-issue.json`):
1. find the team by its key, and the label by its name;
2. create the label if the team lacks it;
3. create the issue, and answer its identifier and URL.

It holds a Linear key of its own, `N8N_LINEAR_API_KEY`, which needs write
access and is pinned to `api.linear.app`. Everything the AI client passes is
sent to Linear, and n8n keeps a copy in its run history for the window
below. Leave the key unset and the endpoint is not loaded, or is unloaded on
the next run if it was.

**Imports** (`templates/import.per-pipeline.json` and
`import-on-demand.per-pipeline.json`, the runner `orchestration/runner.ts`).
An import recipe converted to an emitter of ingestion-contract items
(SMD-2147–2150, SMD-2021) runs as one instance of the import template, one
per line of `orchestration/pipelines.json`. That file holds the four export
importers (SMD-2493): `grok`, `instagram`, `blogger` and `x-twitter`, each
reading `imports/<name>/` weekly. Until an export is put in its folder, a run
writes nothing and succeeds: an absent folder through the emitter's
`--if-present`, an empty one by having nothing to read. What goes in each
folder, and what fails a run, is in `deploy/imports/README.md`. An emitter
killed by something other than the runner (exit 137: the container's
`mem_limit`, 2 GB, run out) fails the run saying so; an export that large is
imported from a checkout.
Each pipeline owns one source (its `system`): two lines naming the same one
are refused. Rows the runner writes carry its own name,
`orchestration-runner`. Classify it once, as `postgres`, before the first
export goes in (`SELECT set_agent_kind('orchestration-runner', 'ingested');`),
so they read `trust: ingested`. Rows written before that keep no trust until
`SELECT backfill_thought_actors();` restamps them.
- **The schedule.** Each instance runs on a schedule of the pipeline's own,
  `everyHours`: 1 to 23 hours, or whole days (24, 48, … 168), since n8n
  counts an hourly schedule within one day. An hourly 24 ran once and never
  again (measured in n8n 2.40.6's own code). n8n counts days of the year, so
  a weekly run can come a day late at the end of a leap year.
- **On demand**, an instance runs through a POST to
  `/webhook/ob1-import-<pipeline>` with the run key. The door is a workflow
  of its own that saves no runs. It drops the request, headers and all, and
  calls the import, so the run key never lands in n8n's saved runs. It answers
  the report with 200, or the runner's reason with the runner's status (409
  when a run of that pipeline is already going, 422 refused, 500 failed).
  It answers 502 when the runner did not answer, or refused the door itself:
  a runner key out of step with n8n's copy, or a pipeline the runner lacks.
- **The runner.** n8n's image has neither Bun nor python3, so the import asks
  the runner, `orchestration-runner`, over the `egress` network, with
  `OB1_RUNNER_KEY`. The runner publishes no port, and it:
  1. runs the pipeline's emitter over `deploy/imports/<pipeline>/`, mounted
     read-only (`IMPORTS_DIR` moves it). Each pipeline's emitter runs as a
     uid of its own, derived from the pipeline's name (so a renamed pipeline
     has a new one), with no database URL or key in its environment. Its
     HOME is `/`, which it cannot write, and Python's user site is off.
     - It cannot read the runner's, the ingester's or another emitter's
       environment, or reach another emitter's process.
     - Whatever it leaves running is killed when it finishes.
     - A parser an export exploits holds no secret, and cannot plant code
       for, or lines into, another pipeline's emitter.
     - The export must be readable by the pipeline's uid. A directory it
       cannot read is refused as that (422, naming the uid and the path),
       not taken for an empty export.
     - It has no network (SMD-2289), unless its pipeline names hosts:
       - Nothing is reachable: no DNS, not the host's Ollama, not Postgres,
         n8n or the brain, not the internet or a cloud metadata endpoint,
         not the runner's own port. The runner's command sets these rules
         as the container starts, keyed on the emitter uids (nft), and then
         drops the capability to change them. The runner refuses to start
         if an emitter uid can reach a port of its on loopback (asked before
         it listens), or if it still holds that capability. A connect
         fails at once; a name lookup waits out the resolver's timeout
         (about 5 s) before it fails. The engine's kernel needs nf_tables
         (measured on podman, and in CI on Docker); without it the runner
         refuses to start, and says why, every 30 s. So does an engine whose
         user namespace does not map uids 20000–59999.
       - Never run the runner on the host's network (`--network host`, or a
         pod sharing the host's): its rules would go into the host's own
         ruleset and outlive the container, and its port and proxies would
         be open to every process on the host. compose.yaml never does.
       - A live-API emitter's pipeline names the hosts it needs:
         `"network": ["api.readwise.io"]` (port 443), or `"host:port"`.
         How the vendor's credential reaches the emitter is not decided
         yet (it is, with the first live-API recipe converted: SMD-2149,
         SMD-2021): the emitter's environment holds none. Do not put one in
         the emitter's argv (every uid in the container can read another's
         command line) or in a file under the imports directory (every
         emitter can read a world-readable one).
         The emitter reaches them only through a proxy the runner keeps
         for that pipeline, at `HTTPS_PROXY` in its environment, which
         Python's urllib and requests and Bun's fetch read. The proxy
         tunnels TLS (CONNECT) to a named host on its named port, and the
         tunnel's first bytes must be a ClientHello whose server name is
         that host, with no encrypted inner hello (ECH). A CDN that routes
         by server name then takes the tunnel to that vendor alone. What
         travels inside TLS is not read: a CDN that honours an HTTP Host
         unlike the server name (domain fronting, which the large CDNs
         refuse) could still carry it to another of its sites. Anything
         else is refused, and the run's report lists what was under
         `egress`, with the connections closed for 30 s of quiet before
         their tunnel opened and those past the proxy's 64 at once. An open
         tunnel lasts while both sides are open, and 30 s of quiet after
         either ends. `true` is refused: a pipeline cannot ask for the whole
         network. So is a host that names or resolves to a loopback,
         link-local or cloud metadata address (every address it resolves
         to is read); a private address is not refused, since a compose
         service has one. A named host must speak TLS: a plain-HTTP one
         (the host's Ollama, say) is cut off at its first bytes. The hosts
         are the operator's to choose; nothing reviews them yet (SMD-2211's
         checkpoint covers n8n's credentials, not these).
       - The ingester and reembed run as `bun` and keep the runner's
         network: Postgres and the model provider.
       - The container's init process keeps the two capabilities, which
         no emitter can reach. A `compose exec` as root gets the
         container's configured set, the two included, so an operator
         there can change the rules; the rules are set afresh each time
         the container starts.
     - A limit: every emitter can read every pipeline's exports that are
       world-readable. `deploy/imports/README.md` has how to keep one
       pipeline's to its own uid, on a host that enforces file modes.
       Docker Desktop and podman-machine do not. The runner is bounded to
       512 processes and 2 GB;
  2. refuses the whole batch if any line is not the pipeline's one source
     and scope;
  3. runs `db/ingest-records.ts --source items --items -` under the actor
     `orchestration-runner`, then `db/reembed.ts`, both as `bun`, without
     the runner's key.
     - reembed embeds every row the brain holds without a vector at its
       model, oldest first, not only this run's. That is normally just this
       run's. After a model switch it is the whole brain, and imports then
       run to their deadline for as long as that takes.
     - The servers' vector mender (SMD-2889) embeds the same rows too, 8 a
       tick per server, within a sweep of their landing. Neither writes over the other's
       newer text — each write carries the stamp it read — but a row both
       reach may be embedded and written twice; `OB1_VECTOR_MEND_INTERVAL=off`
       leaves imports to the runner alone.
- **Success** means every row of the pipeline's source has a vector.
  reembed's own exit code (1 for any failed row in its job, or another
  pass's leases) does not decide it.
  - A row still pending is embedded by the next run.
  - A row the provider refused waits for a retry, run in the runner:
    `compose exec orchestration-runner su-exec bun bun db/reembed.ts
    --retry-failed`.
  - A row it refuses every time is an item to fix or remove in the export,
    and then its thought to delete.
  - When reembed refuses to run at all, the report quotes reembed's reason,
    and says which kind of refusal it is:
    - a model switch it was not told of, a width that does not match, or
      an egress policy refusing everything: no run embeds anything until
      that is fixed;
    - a provider that did not answer, or a start that met another claimer:
      the next run tries again.
  - The runner takes the server's model and egress settings when it is
    created. After changing them, recreate it with the REST core: `compose up
    -d --force-recreate api orchestration-runner`.
- **The deadline.** One run, emitter to reembed, is bounded by
  `OB1_RUNNER_TIMEOUT_S` (3600), the wait for another pipeline's reembed
  included. n8n waits that long and a minute more. The runner reads the
  knob at start, and provisioning reads it from `deploy/.env`. After
  changing it, recreate the runner (`compose up -d orchestration-runner`),
  then provision. A step past the deadline, or running when the runner is
  stopped or recreated, gets two SIGTERMs and then SIGKILL, so reembed hands
  back the rows it was holding.

The run's answer is the ingester's count line and the items it named
(skipped, stale, held). A URL's password in anything a step printed is
masked. With the runner classified (above), drop an export into the
pipeline's directory and the next run ingests it, and a rerun writes
nothing. The export never passes through
n8n. The request names the pipeline and nothing else, so n8n's run history
holds the report, not the export. The report does name items by identity,
and a refusal can quote the value it refused. A failed run's notes are the
end of the emitter's stderr, which names the export's files and folders (an
Instagram thread's folder is named after the other person); the four
importers never quote a record's text there.

The runner's key is a write capability bounded by the allowlist (the ADR's
decision 4, amended), and not a brain key. To change it, edit
`OB1_RUNNER_KEY`, recreate the runner (`compose up -d orchestration-runner`),
and provision, which patches n8n's copy.

**The runner's status row** (SMD-3476 PR 3b). The runner stamps
`heartbeat:orchestration-runner` in `ob1_config` at its start, at each run's
start and end, every minute, and once more at its stop: the pipelines it
holds, those running, and how its last run ended. The brain's status surface
reads it — `task_status` (`GET /v1/status`), preflight's `tasks` row and
`brain_info` — so the runner shows there as running, idle, stale or stopped
beside the coordinator's passes, its last run in words. A runner stopped with
its profile (`compose stop`, an `up` without `--profile orchestration`) ends its
row and is said, not warned on; one that went stale — it died, or lost the
database — is, its fix `compose --profile orchestration up -d
orchestration-runner`, or for a profile retired for good `DELETE FROM ob1_config
WHERE key = 'heartbeat:orchestration-runner'`. Its role's worker
group writes the row, so the grants below are unchanged.

**The runner's database role** (SMD-2289). The runner reaches Postgres as
`ob1_orchestration_runner`, not the superuser. It is a LOGIN role that is not
a superuser and owns nothing. It holds the grant groups its ingester and
reembed run, and no more: capture, worker, structure and extraction
(db/README.md, "Grants for a capturing role"). Not the server group, whose
writes to `ob1_agent_keys` could clear a key's revocation. It is a member of
no other role.
- The `orchestration-runner-role` step makes it, on the migrator's image and
  as the migrator connects, before the runner starts, on every `up`:
  `db/login-role.ts` creates the role or resets its password to
  `OB1_RUNNER_DB_PASSWORD` and clears an existing one's settings in every
  database, then `migrate.ts --grant --groups … --exact` replaces what its
  grants hold here with the groups' privileges (schema USAGE, CONNECT and
  TEMP stay) in one transaction, so a runner already running never meets a
  moment without them. A role neither will take is refused by name: a
  superuser, a member of another role, an owner, one with a schema of its
  name, or one holding a privilege a revoke there does not reach (a default
  privilege naming it, a grant in another database). `login-role.ts` commits
  first, so when `--exact` refuses, the new password is already set and the
  runner, if its config changed, is left created and not started.
- The step runs `migrate`'s image, by the name `migrate` gives it
  (`<project>-migrate`, never pulled), and never pulls or builds its own, so the build that brings a new migration (`up
  --build api` included) brings its grants to the step's next run; a
  release overlay pins it to the release's migrator. To rotate the password,
  edit `OB1_RUNNER_DB_PASSWORD` and start the profile again
  (`compose --profile orchestration up -d`).
- The runner's environment holds what its ingester and reembed read: the
  tier, the embedding, chunk and chat-blurb knobs, the provider's endpoints
  and credentials, the timeout and the egress gate. It does not hold the
  server's key material or its other knobs.

**Adding a pipeline.** A pipeline is a line in `pipelines.json` plus its
emitter, and the emitter has to be in the runner's image. For a converted
recipe, its conversion ships the pieces (SMD-2147–2150, SMD-2021):
1. the emitter under `recipes/<recipe>/`;
2. a `COPY` of it in `orchestration/runner.Dockerfile`, beside its pinned
   packages (the file shows the lines);
3. a `!recipes/<recipe>/<emitter>` line in the repo root's `.dockerignore`,
   which otherwise keeps `recipes/` out of every image;
4. its line in `pipelines.json`.

Then rebuild the runner (`compose up -d --build orchestration-runner`),
classify the runner if it is not yet (above), provision, and put the
export in `imports/<pipeline>/`. A `COPY` of a file `.dockerignore` keeps
out (step 2 without step 3) fails that build, and
`scripts/check-consistency.ts` check 63 reports it in a checkout. A line
whose emitter the image lacks fails the build too, naming the two files. An
image started with such a line refuses to start, which stops every
pipeline, not just that one: every door answers 502 until it is fixed.

**Removing a pipeline.** Take its line out, recreate the runner (`compose up
-d --force-recreate orchestration-runner`; a plain `up -d` sees no change
in a mounted file), and provision, which unpublishes its instance.

**Custody and backups.**
- **The owner password** is the profile's standing secret, stronger than the
  API key, since every mint signs in with it.
- **`N8N_ENCRYPTION_KEY`** encrypts every stored credential: lose it and they
  are unreadable. n8n also writes it into its volume
  (`/home/node/.n8n/config`), so a copy of the whole volume carries the key
  beside the credentials it protects. The copy below is the database alone.
  Keep the password, the key and the hash with `deploy/.env`.
- **n8n's store** needs keeping as well. The workflows are the templates, and
  an API-key credential comes back from `deploy/.env`. But an OAuth
  credential's refresh token (Gmail's) and each polling workflow's cursor
  live only in n8n's store.

The store is one SQLite file, and it can be copied while n8n runs. Here
`compose` stands for `podman compose -f deploy/compose.yaml --profile
orchestration`, or docker compose:

```bash
umask 077   # the copy holds run history (a capture's text) in the clear
compose exec -T n8n sh -c "rm -f /home/node/.n8n/backup.sqlite && node -e \"new (require('node:sqlite').DatabaseSync)('/home/node/.n8n/database.sqlite').exec(\\\"VACUUM INTO '/home/node/.n8n/backup.sqlite'\\\")\""
compose exec -T n8n sh -c 'cat /home/node/.n8n/backup.sqlite && rm /home/node/.n8n/backup.sqlite' > n8n-backup.sqlite
# restore: stop n8n first (compose stop n8n), then write the file as the image's
# own user, removing the old WAL, which SQLite would otherwise replay onto the copy
compose run --rm --no-deps -T --entrypoint sh n8n -c 'rm -f /home/node/.n8n/database.sqlite-wal /home/node/.n8n/database.sqlite-shm && cat > /home/node/.n8n/database.sqlite' < n8n-backup.sqlite
compose up -d --no-deps n8n
bun deploy/orchestration/provision.ts --rotate   # the copy brings back keys and credentials as they were then
```

Both shapes were measured, with the same `N8N_ENCRYPTION_KEY`: a restore
into a fresh volume, and one over a stopped n8n. The workflows and
credentials come back. So does every API key n8n held when the copy was
taken, including one revoked since, and every credential as it was then.
That is why the restore ends with a `--rotate` provisioning run: it revokes
the file's old keys and patches the credentials to the env file's current
keys. Two ways to lose the store: `compose cp` writes the file root-owned,
and n8n then opens it read-only; and a restore that leaves the old WAL in
place came back as "database disk image is malformed" (measured).

**After a compromise** (a leaked owner password or API key), a password
change revokes nothing by itself. Delete every key in n8n's Settings → n8n
API, change the password, run `--init`, recreate n8n (`compose up -d n8n`),
and provision with `--rotate`.

**Run history.** Each run's data is a copy of what the run carried: a
capture's text, an act tool's arguments. It sits outside `delete_thought`
and the brain's retention. The profile keeps it 24 hours or 1,000 runs
(`N8N_EXECUTIONS_MAX_AGE`, `N8N_EXECUTIONS_MAX_COUNT`); n8n's defaults are 14
days and 10,000. n8n marks runs past the window hourly, and deletes a marked
run's rows at its first 15-minute sweep an hour after that. So a run's rows
can outlive the window by up to about two and a quarter hours. Rows, not
bytes: SQLite may keep a deleted row's text in the file's free pages until
they are reused or the file is vacuumed, and a backup keeps whatever it
copied. The eval kit's P check proves the rows gone.

**Upgrades.** Take a backup (above) first: n8n migrates its store on the new
image, and nothing reverses that. Bump the digest deliberately, and re-run
the eval kit against the new image in two cycles. First
`bun evals/eval-orchestration.ts --up n8n`, then `--verify n8n
--wait-schedule`, then `--down n8n`. Then `--up n8n --with sealed`, then
`--verify n8n`, then `--down n8n`. The second is the egress probe, and the
one that catches a new image calling out. The endpoints that mint the key
and the run data the kit counts are not n8n's published contract. The kit
runs this profile as it ships (`../evals/README.md`, "The orchestration
profile (SMD-2210)").

**Licences** (Daemonic Brain's reading, not legal advice; the ADR's Gate 1). n8n
is under its Sustainable Use License, OB1 under FSL-1.1-MIT, and an operator
running the profile is running two non-OSI licences side by side.
Installing an OB1 brain with the profile on a client's own infrastructure is
inside both: n8n's FAQ permits consulting and installing on a client's
server. Hosting the profile for others is outside n8n's licence. A
commercial product built on OB1 that competes with it is outside OB1's.

## Authorization server

OAuth for the brain (SMD-2285; `../docs/operator-surface-tiers.md`, decisions
13–16): oidc-provider 9.12.2 in a small Bun service of Daemonic Brain's own
(`auth/server.ts`), which won the proof of concept (`../evals/README.md`). The
`auth` profile runs it. It publishes no port: the proxy routes `/auth` and
the three discovery paths outside it to it while it answers, and answers them
404 itself while it does not ("One origin", above). The REST core accepts
its tokens (SMD-2286, "Tokens at the REST core" below). `mcp-server/` is
its client: it trades each OAuth token sent to `/mcp` for the REST core's,
as the `mcp` client (SMD-2286), and serves `/mcp` as the `mcp` service
since SMD-2287 PR 5b; the operator GUI signs the operator in through it as
the confidential `gui` client, code and PKCE with a refresh token, with
`OB1_AUTH_SECRET_GUI` (SMD-3307, `dashboard/README.md`), and lists and
revokes grants on its page of grants through the server's admin listener:
port 3001 on the mesh, which no proxy rule routes to, taking the `gui`
client's credentials and no other's for the page's two routes
(`auth/admin.ts`). The listener has one more route, which takes the MCP
server's credentials instead: the question of ended grants, below. The
MCP server sends clients to it (SMD-2382): at the public origin, while
this server answers its probe on the mesh, it serves the protected-resource
document and answers a keyless `/mcp` with the 401 challenge naming it.

Each access token the authorization server issues for an MCP server under a
grant names that grant in a claim, `ob1_grant`: a digest of the grant's id,
the same in a first token and in each refreshed one (SMD-4493,
`auth/layout.ts`). A token for a REST core carries none. No setting governs
the claim. It is there once `auth` is rebuilt ("Upgrades", below), and a
token issued before that names no grant for its ten minutes. The MCP server
reads the claim, and keeps it with a listen stream opened under the token, so
that the grant's end ends the stream: once a minute, on a server that holds
streams, it asks which of the grants it keeps are listed as ended (below;
"The same pass asks a second question", above). A stream opened under a
token that names no grant names none for as long as it is held, and no
grant's end reaches it. The MCP server says in one line that such a stream
is held, and ends it itself, `ungranted`, at a pass once its token has
lapsed, where it has traded a token that names a grant since the stream
was opened: against an `auth` that is not rebuilt it ends none, and
`end_listen_streams` ends one, by its caller's name. An order made
within ten minutes of `auth`'s rebuild can be answered by a stream opened
again under such a token, and a second order on that name is refused for 20
minutes; that stream is the pass's to end, once its token has lapsed and a
token that names a grant has been traded since it was opened
(`../docs/mcp-listen-streams.md`, decision 5).

The server keeps a list of ended grants in its store, each under that digest
(SMD-4493, `auth/store.ts`). Four things end a grant, and it is listed for
each:
- you revoke it on the GUI's page of grants;
- its client signs out of it, which is the client revoking its refresh token;
- the server ends it for a refresh token used twice;
- the server ends it for an authorization code used twice.

A grant stays listed 30 days. A signed-out grant is listed 600 s after its
sign-out, when the last access token issued under it has lapsed, and the
others at once. Each end is one line in the server's log, naming the grant's id,
its client and the digest:

```text
grant <id> of client "<client>" revoked on the operator's page of grants; listed as ended (digest <digest>)
grant <id> of client "<client>" ended by its client's sign-out; listed as ended from <time> (digest <digest>)
grant <id> of client "<client>" ended by the server: a refresh token of it was used twice; listed as ended (digest <digest>)
grant <id> of client "<client>" ended by the server: an authorization code of it was used twice; listed as ended (digest <digest>)
```

The MCP server's line for a grant it is told is listed gives the same digest
("The same pass asks a second question", above): it joins the two logs.
The operator GUI's own sign-outs are listed as any client's are. A grant that
lapses at its 30 days is not listed, and neither is one ended while an `auth`
built before the list ran. No setting governs the list.

The admin listener answers one question of the list (SMD-4493,
`auth/admin.ts`): `POST /ended-grants`, with a JSON body `{"digests": [...]}`
of up to 256 digests, says of each whether its grant is listed now:
`{"grants": [{"digest": "…", "listed": true}, …]}`. It says listed or not, and
nothing of how a grant ended, when, or whose it was. A grant that was never
ended, one signed out of less than 600 s ago, and one whose 30 days are over
are all not listed. The route only reads. It takes the credentials of a
tier's MCP server and no other's: the `mcp` client's, with
`OB1_AUTH_SECRET_MCP`, and `mcp-canary`'s and `mcp-working`'s where
`OB1_AUTH_TIERS` names those tiers. The GUI's credentials are refused there,
as the MCP server's are on the page of grants' routes. A request the
listener refuses for its credentials, one that carries none included, counts
toward its limit, twenty failures from one address in 15 minutes, after
which that address is answered 429 for the rest of them; a question it
refuses for its shape (400, or 413 past 16 KiB) does not. No setting governs
the route. The MCP server asks it once a minute, where it holds listen
streams, of the grants they are held under. It ends a listed grant's streams
and refuses a listen under one ("The same pass asks a second question", above;
`../docs/mcp-listen-streams.md`, decision 5).

If the list cannot be written as a grant ends (the store's disk full, or its
file damaged), the log says so with the grant's id:
`grant <id> was not ended: …`. Your own revocation is then answered 500 and
has changed nothing. A client's sign-out, or an end of the server's own,
leaves the grant's row on the page of grants with its refresh tokens gone,
and a client that signs out again is answered as done. Once the store can be
written, revoke that grant on the page of grants, which lists it.

Below, `compose` stands for `podman compose -f deploy/compose.yaml --profile
auth`, or docker compose, with whatever other `-f` files the stack was
started with. It assumes the stack of step 1: compose reads the whole of
`deploy/.env` for every service, so `POSTGRES_PASSWORD`, `MCP_ACCESS_KEYS` and
`OB1_FORWARDER_KEY` must be set even to start this one.

```bash
# deploy/.env: OB1_PUBLIC_ORIGIN=https://brain.example.com (yours; --init does not write it)
#              COMPOSE_PROFILES=auth   (with any other profiles, comma-separated)
bun deploy/auth/provision.ts --init   # once: the profile's secrets into deploy/.env (it keeps every value it finds)
bun deploy/auth/provision.ts          # what the server would refuse, read from deploy/.env
compose up -d --wait --wait-timeout 60 auth api mcp app proxy breakglass   # builds and starts it, recreates the REST core, the MCP server and the GUI on the new .env (each reads the switch; the GUI signs in through it, and its sessions start again; the MCP server's recreating ends every listen stream it holds, and a client that finds it back within 12 seconds lists again; not run for this command), starts the GUI's break-glass port on 127.0.0.1:${BREAKGLASS_PORT:-8001}, and waits
```

`COMPOSE_PROFILES=auth` in `deploy/.env` is the switch (ADR decision 16): the
server refuses to start without it, exit 2 naming it, so `--profile auth` on
the command line alone never puts it on the public origin. With it, every
`up` of the stack starts it. Two compose rules bear on that:
- a `COMPOSE_PROFILES` set in the shell beats the file's, both ways (the
  server reads what compose interpolated);
- a `--profile` on the command line replaces `COMPOSE_PROFILES` for that
  command, so `--profile local-models up` alone does not start this server.
  List every profile there instead (`--profile local-models --profile auth`).

`proxy` is named because a proxy from before SMD-1846's PR 2 has no `/auth`
route and is not on the mesh, and `up auth` alone would leave it so, with
`/auth` still answered by the MCP server; on a current stack it is a no-op.

`--wait` matters: a server that refuses its settings says why, exits 2 after
30 s and is restarted (the import runner's pattern: one restart each 30 s, not
a hot loop), and `up` without it returns 0 all the same. With it, `up` fails
at its `--wait-timeout` (measured: `application not healthy after 1m0s`, one
restart in that minute); the log names the setting. Stop the refusing one
with `compose stop auth` until it is fixed. It needs Docker Compose v2 or `podman
compose` backed by it, as the canary's section says; the Python
podman-compose has no `--wait`.

`--init` writes the signing key `OB1_AUTH_JWKS` (one P-256 key), two cookie
keys `OB1_AUTH_COOKIE_KEYS`, the operator's password
`OB1_AUTH_OPERATOR_PASSWORD` and its argon2id hash
`OB1_AUTH_OPERATOR_PASSWORD_HASH` (single-quoted, since compose would read
its `$`s as variables), and a secret `OB1_AUTH_SECRET_<ID>` for each static
client: the GUI's, each tier's MCP server's and each service's. It writes
only what the file lacks, so run it again after adding a tier to
`OB1_AUTH_TIERS` or a service to `OB1_AUTH_SERVICES`. Once the hash is
written you may keep the password elsewhere and remove its line: `--init`
then keeps the hash. It warns when anyone but you may read or write
`deploy/.env` (`chmod 600` it). A password holding `#` or `$` goes on a single-quoted
line (`OB1_AUTH_OPERATOR_PASSWORD='…'`), and no password may hold a `'`, which
compose cannot read inside single quotes (and then reads none of the file).
Unquoted, the script that hashes it
keeps a ` # note` as part of the password, and compose reads every `$` in
the file as a variable, so `--init` and the check refuse such a line. The container is given
the hash, never the password, and none of the rest of `deploy/.env`. To
change the password, edit it, run `--init` (which re-derives a hash that no
longer matches), and recreate the service with `compose up -d --wait auth`; a
`compose restart` keeps the old hash.

The server checks every setting at start and, if any is missing or
malformed, exits 2 naming them all; the restart policy brings it back and
its log (`compose logs auth`) says why each time. `OB1_PUBLIC_ORIGIN` must be
an origin alone, `https://`, or `http://` on a loopback host. A service
client named in `OB1_AUTH_SERVICES` needs its secret's line added to the
`auth` service's environment in `deploy/compose.yaml`, since compose cannot
pass a variable it does not name: `provision.ts` says which line. A service's
id may not be `operator`, the account every sign-in's token names, and its
scopes must be one access key's: `brain:read+brain:capture` without
`brain:write` is refused, as `brain:write` already reads and captures. Either
stops the server starting, so change such a service before upgrading: split a
read+capture one into two services, one scope each (like for like:
`brain:write` would also let it change and delete), and give a renamed one
its new secret (`--init` writes it) and its line in `deploy/compose.yaml`.

A service gets its token from `<origin>/auth/token` by client credentials,
with its secret (`OB1_AUTH_SECRET_<ID>` in `deploy/.env`), naming the REST
core and its scope, and sends it as `Authorization: Bearer` to `/api`:

```bash
curl -s -u "runner:$OB1_AUTH_SECRET_RUNNER" -d grant_type=client_credentials \
  -d resource=https://brain.example.com/api -d scope=brain:capture \
  https://brain.example.com/auth/token
```

A request without a scope gets a token with none, which the REST core refuses.

**Tokens at the REST core** (SMD-2286). On a configured stack the REST core
accepts a bearer token this server issued for it: issuer `<origin>/auth`,
audience exactly `<origin>/api`, ES256, unexpired. A token for `/mcp` is
refused there; it reaches the REST core only exchanged by the MCP server.
- **Scopes:** `brain:write` acts as a write key, `brain:read` as a read
  key, `brain:capture` as a capture key; the consent page words them so. A
  token holding none of them, or `brain:read` with `brain:capture` and no
  `brain:write`, is answered 403 `insufficient_scope`.
- **The caller** is the operator and the client it signed in through,
  one name per client (SMD-3064): `oauth:operator+gui` for the operator
  GUI, `oauth:operator+<client>` for a connector reached through `/mcp`
  (a registered client's id, or a metadata document's URL, such as
  `oauth:operator+https://claude.ai/oauth/claude-code-client-metadata`),
  and `oauth:<id>` alone for a service. That name is what egress terms
  (`actor:oauth:operator+gui` in `OB1_EGRESS_ALLOW` or `OB1_EGRESS_DENY`),
  the search tools' actor filter and the audit row see; an exchanged
  token's audit row names the MCP service as `act`. The registry lists the
  names it has seen: `SELECT label, kind FROM ob1_agents WHERE label LIKE
  'oauth:%'`.
- **Classify each** as you would a key, or its writes carry no kind and a
  `said_by` filter misses them. The GUI is you; a connector is usually an
  agent:
  `compose exec -T postgres psql -U postgres -d openbrain -c "SELECT set_agent_kind('oauth:operator+gui', 'operator'), set_agent_kind('oauth:operator+<client>', 'agent')"`,
  then `SELECT backfill_thought_actors()` so the thoughts it wrote before
  carry the kind `said_by` reads (and `SELECT backfill_thought_audit_events()`
  for their audit rows). A name can be classified before its first sign-in.
  A client registered afresh is a new name, unclassified until you classify
  it. Until the GUI's name is classified `operator`, its query-log page lists
  only the searches made through it (SMD-5056).
- **Revoking one in the registry bans that client for good.** Its digest
  is fixed, so no new sign-in through that client escapes it: every token
  of it is refused 401 `REVOKED` (`credential: "token"`), and there is no
  function to undo it. The GUI and the other clients go on. (The digest is
  of the issuer too, so changing `OB1_PUBLIC_ORIGIN` gives each name a new
  one, and lifts the ban with it.) To ban one on purpose, by its label:
  `SELECT revoke_agent_key(k.key_hash, 'why') FROM ob1_agent_keys k JOIN
  ob1_agents a USING (canonical_agent_id) WHERE a.label =
  'oauth:operator+<client>'`.
  For a leaked token, act at this server instead. An access token dies
  within ten minutes on its own. A client can revoke its own refresh token
  (RFC 7009, `<origin>/auth/token/revocation`), which revokes its grant, as
  the GUI's sign-out does its own. The operator revokes any client's on the
  GUI's page of grants (`/dashboard/grants`, SMD-3307 PR 3): its refresh
  tokens are refused at once, and the access token it holds lapses within
  ten minutes (the maintainer's choice of 2026-10-26: no revocation list for
  calls). A listen stream held under the grant is ended by the MCP server,
  on a server that holds streams (SMD-4493; "The same pass asks a second
  question", above). After your revocation that is at its next pass, a
  minute and that pass's requests at most, before the token lapses. After a
  client's own it is at the pass after the grant is listed, ten minutes on,
  when its last token has lapsed. A listen under a grant you revoked is
  refused, `LISTEN_GRANT_ENDED`, from the pass that ended a stream of it,
  while its token is good; where no stream of the grant is held at a pass,
  a listen under it is admitted, and its stream ended at the first pass
  that finds it held. So a holder of the token that closes its streams
  before each pass is not learned of, and can go on opening them until the
  token lapses, up to its name's 32 places, which the sessions you have
  signed in with that client share; and a restart of `mcp` forgets what a
  pass had learned (by the code, and not run). After a
  client's own, a listen under a token still good, in the ten minutes
  before the listing, is admitted, and its stream ended with the rest at
  that pass; by then no token of the grant is good, and a listen under
  one is refused as a lapsed token is, a 401.
  The compromise steps under "Custody and backups" below end every grant.
- **Upgrading past SMD-3064:** the one name `oauth:operator` is gone, and
  nothing that named it binds a client now. A ban on it in the registry no
  longer refuses anyone: ban each client by its own name. An egress term
  naming it no longer matches, so name each client in its place: an
  `OB1_EGRESS_DENY` term `actor:oauth:operator` stops refusing, and an
  `OB1_EGRESS_ALLOW` term stops admitting, so text the GUI and connectors
  send no longer leaves for a provider that the allow list gated.
  A classification of it, and a search's `actor` filter, match only the
  rows written before. A connector named by a metadata document URL the
  brain cannot name (a query, `HTTPS://`, `+` or `:` in its path, no path,
  over 180 characters) is refused from now on, at its sign-in and its
  refresh.
- **The keys:** it reads this server's signing keys on the mesh and keeps
  them ten minutes, the tokens' lifetime, reading again after that or for a
  key it lacks, at most once in 30 s. Once the keys are stale and reads fail,
  the keys it read last go on serving for ten minutes from then, so a token
  issued before an outage works to its end. With no keys at all, a token gets
  503 with `Retry-After: 30`. Not configured, a token is an unknown key.
- **Lifetimes:** an access token lasts 600 s. A client that asked for
  `offline_access` gets a refresh token that lasts 14 days unused. Each use
  replaces it with a new one, and no chain outlives the 30-day grant behind
  it, so a connector signs in again at least monthly. A replaced token used
  again within 10 s is honoured, as often as it comes, since MCP clients
  refresh several times at once; each use gets a new token. Used again
  later, it is taken as stolen: the grant is revoked, with a line in the
  server's log, and the client signs in again. The price of the 10 s: a
  stolen token replayed inside them forks the chain undetected.

**Its state** — sessions, grants, the list of ended grants, refresh tokens and
dynamically registered clients — is one SQLite file in the `auth-data` volume,
so a restart keeps it, and so does an upgrade, which rebuilds and recreates
the container. The server holds no Postgres credential and shares no network
with Postgres (SMD-2583). On a stop it finishes what is in flight, closes the
store and exits. The library's in-memory store, which the proof of concept
first ran on, forgot all of it at every restart.

**Registration** is open, as MCP clients expect: claude.ai and Claude Code
register themselves before anyone signs in. It is bounded two ways:
- **A cap.** The store holds at most `OB1_AUTH_MAX_CLIENTS` registered clients
  (200 unless set), counting registrations still under way. Past it, a
  registration is answered 503 `temporarily_unavailable` until room frees,
  however its path is spelled (the library takes any case and a trailing
  slash). The static clients (the GUI,
  the MCP servers, the services) are configuration, not rows, and a client
  named by a metadata document is never stored, so neither counts.
- **A purge**, once the server is listening and then hourly. A registered
  client goes once it is a day old and nothing of its own (a grant, a code, a
  refresh token, a sign-in under way) has been alive for a day: an abandoned
  sign-in's, or one registered for the sake of it. Rows that expired go a
  day after. The log says what each pass removed. A pass over 100,000
  clients and 300,000 grants took under half a second on an Apple M5 Pro,
  with the server answering nothing meanwhile (`bun:sqlite` is synchronous);
  a slower host or larger rows take longer.

A sign-in's grant lasts 30 days from consent, used or not, and a refresh
token at most 14; the registration stays while any grant or refresh token of
the client is alive, and a day after. A client then finds its `client_id`
unknown, and what it does next is the client's. The MCP TypeScript SDK
registers again when a refresh is answered `invalid_client` and the app
around it supports forgetting its client; a client with no refresh token
meets an unknown-client page at sign-in, and its app must forget the client
to register afresh.

**Abuse limits** (SMD-2309), kept in memory (a restart forgets them), in
two layers. Each refusal is a 429 (the cap above keeps its 503), with
`Retry-After` where waiting helps (a spent sign-in starts again instead).

Always on, and safe when every client looks like one address, as behind a
host tunnel:
- **Password checks** across every client: ten at once, then one a second.
  A right password gives its check back, so only wrong ones spend it. Past
  it the sign-in page asks for a moment. A guesser gets about 3,600 tries an
  hour, but a flood of them holds the right password off too while it lasts:
  nothing outlasts the flood, and the loopback sign-in that answers one is
  SMD-2280's.
- **Each sign-in** takes five wrong passwords, then must start again from the
  app.
- **Registration** has the cap and the idle purge above.

Per address, only with `OB1_AUTH_TRUSTED_PROXY` set to the proxy in front (a
host name or address). A request from that proxy is the client whose
`X-Forwarded-For` entry sits `OB1_AUTH_FORWARDED_HOPS` from the right (1
unless set); a request from anyone else is its own connection's address, so
no header can pick one. A request with no such entry gets only the limits
above, and an IPv6 address counts by its /64. An address that wins password
checks in a flood is locked out after six, so one address cannot hold them.
- **Sign-in:** five wrong passwords are free; each one after locks the address
  out for a minute, doubling, at most fifteen. The right password clears it.
- **The token and revocation endpoints:** twenty failed authentications of
  one client from one address in fifteen minutes refuse that client from
  there until the oldest falls out; another client from the same address is
  untouched, so one connector failing behind a platform's shared egress
  refuses no other. Only a request that presented a secret or an assertion,
  for a client that exists and holds a secret, counts.
- **Registration:** `OB1_AUTH_REGISTRATIONS_PER_HOUR` clients an hour (30
  unless set), so no one address fills the cap. A platform that registers
  from a shared egress shares its hour too: thirty registrations there stop
  your next connect through it until the oldest is an hour old.

While the name does not resolve, the per-address limits are off and the log
says so every five minutes. Compose's `proxy` shares `mesh` with `auth`, so
`OB1_AUTH_TRUSTED_PROXY=proxy` resolves.

Leave `OB1_AUTH_TRUSTED_PROXY` unset unless the proxy's entry is each
client's own. Compose's proxy trusts no forwarded header; it takes the
client's address from the forwarder's PROXY protocol line (SMD-2583), so with
one hop the entry is the address the forwarder's port saw: each client's
when the published port faces clients directly (a Linux host's port
forwarding keeps the source), but one address for everyone behind a host
tunnel (cloudflared, `tailscale funnel`, caddy) or a port forwarder that
rewrites the source (rootless podman on macOS showed every client as its
gateway, measured). A lockout there is everyone's. The proxy trusts that line
from the private ranges, so anything inside the stack that reaches its port —
the mesh's servers and the authorization server — could name another
address, and so could a process on a Linux host itself: an internal network's
gateway is a bridge address on the host, inside the private ranges, and the host
dials a container on one from it though no port is published (rootful podman,
measured). Only these per-address limits read it. Two hops need the tunnel to write its client into
`X-Forwarded-For` and the proxy to trust that header (Traefik's
`forwardedHeaders.trustedIPs`, which compose does not set); a tunnel that
passes the header through unwritten lets the client name entry 2. A password from `--init`, or one of 12 characters
or more, is what holds against many addresses guessing; a lockout's way in is the
GUI's loopback break-glass port (`breakglass`, `127.0.0.1:${BREAKGLASS_PORT:-8001}`),
which takes an access key whatever the server's state (SMD-3307). The proxy in front sets no rate limit of
its own, by design ("No rate limits on `/mcp`, by design" above).

**Custody and backups.**
- **The signing key** signs every token the server issues: a new key
  invalidates them all, and a lost one cannot be recovered.
- **The client secrets** are shared with each client; a new one locks out
  every client holding the old one.
- **The password** is the operator's sign-in on the public origin.

Keep all of them with `POSTGRES_PASSWORD` in `deploy/.env`'s backup. The
store is worth keeping too, but losing it costs a sign-in, not data: every
client registers and asks for consent again, and nothing in the brain
changes. It can be copied while the server runs:

```bash
umask 077   # the copy holds refresh tokens and sessions
compose exec -T auth bun -e "const { Database } = require('bun:sqlite'); require('node:fs').rmSync('/data/backup.sqlite', { force: true }); new Database('/data/auth.sqlite').exec(\"VACUUM INTO '/data/backup.sqlite'\")"
compose exec -T auth sh -c 'cat /data/backup.sqlite && rm /data/backup.sqlite' > auth-backup.sqlite
# restore: stop the server first (compose stop auth), then write the file as the
# image's own user, removing the old WAL, which SQLite would otherwise replay onto the copy
compose run --rm --no-deps -T --entrypoint sh auth -c 'rm -f /data/auth.sqlite-wal /data/auth.sqlite-shm && cat > /data/auth.sqlite' < auth-backup.sqlite
compose up -d --wait --no-deps auth
```

A restored store brings back every grant and refresh token as it was when
the copy was taken, including any revoked since. The list of ended grants is
in the same file and comes back as it was then too: a grant ended since the
copy is live again, and not listed, and a grant made since the copy is gone,
and not listed either. After a compromise, remove
every `OB1_AUTH_*` line from `deploy/.env` but `OB1_AUTH_TIERS` and
`OB1_AUTH_SERVICES` (the signing key, the cookie keys, the password, its hash
and the client secrets; a kept password would be hashed again as it was),
run `--init` for new ones, hand each client its new secret, and drop the store
(`compose rm -sf auth`, then `podman volume rm <project>_auth-data`, or
`docker volume rm`; `open-brain_auth-data` for the stack of step 1) before
`compose up -d --wait auth api mcp app`, which ends every listen stream the
MCP server holds as it recreates `mcp` ("Upgrading a stack, and what a
connected client sees of it", above; not run for this command), hands the MCP server and the
GUI their new secrets (without them every GUI sign-in is refused, the GUI's
log saying `invalid_client`) and has the REST core drop the old signing key at
once (it keeps a key set ten minutes, and ten more while the AS is away):
every client signs in again. Both shapes were measured:
the backup above restored into a fresh volume brings a registered client back
with its registration token, and the fresh volume alone does not.

**Upgrades.** The service is built from the checkout, so after pulling a new
one rebuild it: `compose up -d --build --wait auth`. A plain `up` keeps the
old image. The MCP server holds listen streams (SMD-4347), so rebuild
`auth` no later than `mcp` is upgraded to a release with SMD-4493's second
question. With that rebuild first, only tokens the old build issued in its
last ten minutes name no grant. With `mcp` upgraded first, every token
caller's stream names no grant until `auth` is rebuilt, and is then ended
once, `ungranted`, when a token that names a grant is next traded and its own
has lapsed ("The same pass asks a second question", above). A release's own
steps move `mcp` and not `auth`, which ships as source: on a brain that runs a
release, `mcp` first is what happens unless you rebuild `auth` before.
oidc-provider is pinned exactly (`auth/package.json`). A bump
re-runs the proof of concept against the new image
(`bun evals/eval-auth.ts --up oidc-provider`, then `--verify`); CI's auth-poc
job does the same.

**Who can sign in.** With the profile on, the MCP server advertises OAuth
at the public origin, and a claude.ai connector at `/mcp` is asked to sign
in here, `?key=` ones included. A `?key=` connector is served once through,
since its key authenticates before the token; one with no key is served on
its token, which `mcp-server/`, serving `/mcp` since SMD-2287 PR 5b, trades
at the hop for the REST core's (SMD-2286) with `OB1_AUTH_SECRET_MCP`, which
`provision.ts --init` writes into `deploy/.env`. Only the operator can sign
in today, so leave the profile off where others' claude.ai connectors must
keep working; turning it off again makes the document a 404, and they
proceed on the key.
Not yet: passkey sign-in, which needs the public origin (SMD-2382,
SMD-2286). The release overlay does not pin an image for it yet,
so the profile builds from a checkout.

## Backups

`deploy/backup.sh` keeps a brain's database safe from the loss of its disk
(SMD-5685). Each run takes a dump on this machine and checks it. It then
uploads an encrypted copy to a bucket off the machine and says when either
copy has gone stale. Without it, a stack's only dumps are the ones an upgrade
takes, kept on the same disk as the database. And with WAL archiving off, a
dump is the only way back.

```bash
bash deploy/backup.sh --env-file deploy/.env --runtime podman run      # a backup now
bash deploy/backup.sh --env-file deploy/.env --runtime podman status   # how old each copy is; exit 1 when stale
bash deploy/backup.sh --env-file deploy/.env --runtime podman install  # the nightly run, as a macOS LaunchAgent
bash deploy/backup.sh --env-file deploy/.env --runtime podman restore-test  # restore the newest copy into a scratch postgres
```

`--help` gives every option. `--runtime` names what runs the stack. Without
it the script takes docker wherever docker's CLI is on `PATH`, and on a Mac
whose stack runs on podman that run fails. It needs bash, perl (for its lock)
and the runtime. The copy off the machine also needs `age`, the `aws` CLI and,
on macOS, `security`; the brain's item (step 8), `curl` and perl's
`JSON::PP` and `Encode` (core on macOS; `perl-JSON-PP` and `perl-Encode` on
Fedora).

**What a run does.**
- **The lock.** Each brain has one lock, an `flock` the kernel drops when
  the run ends, however it ends, so two runs of a brain never overlap and no
  lock outlives its run. A run that finds the lock held asks again a second
  later, then takes no backup. It still warns when the dump or the copy is
  stale, so a stuck run can't silence the job.
- **Waiting for the runtime.** A run at login waits up to 10 minutes, by the
  clock, for compose to read the project, the runtime to answer and the
  brain's postgres to take connections (`--wait-runtime`).
- **Time limits.** The run waits on the runtime, `security`, `age` and
  `aws`. Each is sent TERM after an hour (`--step-timeout`), and KILL ten
  seconds on, and the run fails. `pg_dump`, `pg_restore` and `psql` run under
  the container's own `timeout`, at the same hour. `pg_dump` and `psql` are
  sent INT, so each cancels its query, and neither waits more than a minute
  for a lock.
- **A signal** (stopping the run by hand, or launchd's) ends the run at once.
  It stops the runtime's client, but not the command inside the container.
  A `pg_dump` still writing then ends within seconds, when its output breaks.
  One waiting on a lock gives up within the minute.
- **The dump.** It runs `pg_dump -Fc` into a new file of its own, mode 0600,
  in `~/.local/share/open-brain/backups/nightly/` (`--backups`), on a local
  disk: the lock doesn't hold on a network mount. The file is renamed into
  place only after two checks: `pg_restore --list` must list the thoughts
  table's data, and `pg_restore` must read it to its end. A failed or empty
  dump never replaces a good one.
- **Free space.** A run takes no dump when the disk can't hold twice the
  last dump plus 2 GiB (`--reserve-mb`). On a first run it needs the
  database's size instead, which a dump and its copy together rarely pass.
  A dump never fills the disk the database is on.
- **Counts.** The thoughts and audit events are counted before and after the
  dump and recorded in `<project>.status` beside it.
- **Local retention.** It keeps the newest dump of each of the 7 most recent
  days that have one, of the 4 most recent ISO weeks and of the 6 most recent
  months. Only `<project>-nightly-<UTC time>.dump` files in `nightly/` are ever
  removed. Upgrade dumps, the canary's dumps and env copies stay where they
  are.
- **The copy off the machine.** The dump is encrypted with `age` to a public
  key, so this machine can't read the copy back, unless the restore test is
  set up with the private key (step 7). It is uploaded to
  `<PREFIX>/<project>/daily/` in the bucket with a CRC32 checksum, which a
  bucket under Object Lock requires, and its stored size is checked. The
  month's first copy also goes to `<PREFIX>/<project>/monthly/`.
  - **Not yet tried with a real provider.** Over https the CLI sends that
    checksum as a trailer. It has been tried only against a local S3 server,
    not against AWS, B2 or R2. If your provider refuses the upload, set
    `UPLOAD_CHECKSUM=none`; a bucket under Object Lock on AWS then refuses it.
- **A copy that failed** is made good by the next run. One that takes a new
  dump uploads that dump's copy; one with `--if-due` that takes none, as at
  login, uploads the copy owed.
- **Nothing remote is deleted by the job.** The bucket's own rules keep and
  expire the copies.
- **Each copy carries its dump's counts** as its metadata (`thoughts`,
  `audit`), so a restore of it can be checked without this machine's status
  file. A dump counted before this was added carries none, even if its upload
  comes later.
- **The restore test, once a month,** where it is set up (step 7 below, and
  "The restore test").

**Setting it up.** Each step is the operator's. The settings name no secret.

1. **The tools and the key.**
   - Install them: `brew install age awscli`.
   - Run `age-keygen -o backup-key.txt`. It prints the public key for the
     settings below: `age1pq1…`, a long post-quantum key, from age 1.4 on.
     Older versions make an `age1…` key, and the script takes either, but
     age has said it will stop encrypting to those.
   - Put the file's `AGE-SECRET-KEY-…` line in your password manager. That is
     the copy that survives the machine, and no copy can be decrypted without
     it.
   - Then remove the file. The key never goes in the repo, a log or the
     bucket.
2. **The bucket.** An account of your own, on AWS, Backblaze B2 or Cloudflare
   R2 (any S3 API serves). Its rules are what keep the copies, so set them
   before the first upload.
   - **The upload key** lists, reads and writes the bucket:
     - **AWS:** a policy with `s3:ListBucket` on the bucket's ARN, and
       `s3:GetObject` and `s3:PutObject` on `<bucket ARN>/*`.
     - **B2:** an application key with `listFiles`, `readFiles` and
       `writeFiles`, restricted to the bucket. The web console's presets
       don't make it; the `b2` CLI does:
       `b2 key create --bucket <bucket> <key name> listFiles,readFiles,writeFiles`.
     - **R2:** an "Object Read & Write" token for the bucket.
   - **What a stolen key can do.** On B2 and R2, none of those keys can be
     kept from overwriting or hiding a copy: writing serves for both, and R2's
     token can also delete. On AWS a bucket policy can refuse a write without
     `If-None-Match`, but the job doesn't send it yet, so such a policy would
     refuse its uploads too. A lock is what keeps the copies:
     - **AWS and B2:** turn on Object Lock, governance or compliance mode, with
       a default retention of 35 days. A bucket has one default retention and
       it can't differ by prefix, so every copy is locked for its first 35
       days. A monthly copy then stays the full 400 days only because nothing
       expires it sooner. SMD-5726 would have the job lock each monthly copy
       for its 400 days.
     - **R2** keeps no versions and has no Object Lock. Use bucket lock
       rules instead, which do go by prefix: 35 days on
       `<PREFIX>/<project>/daily/` and 400 on `<PREFIX>/<project>/monthly/`.
       Its endpoint is `https://<account id>.r2.cloudflarestorage.com`, with
       `REGION=auto`.
   - **Expiry.** Copies under `<PREFIX>/<project>/daily/` expire after 35
     days, and those under `<PREFIX>/<project>/monthly/` after 400. With the
     defaults the prefixes are `open-brain/open-brain/daily/` and
     `open-brain/open-brain/monthly/`; a rule on a bare `daily/` matches
     nothing.
     - **AWS:** in a versioned bucket, an expiry only hides a copy behind a
       delete marker. Add `NoncurrentVersionExpiration` of 35 days, so an
       expired copy is deleted once its lock allows. Fewer days would undo the
       lock against a stolen key: a copy it overwrites becomes a replaced
       version, and once that version is past its lock, a short rule deletes
       it. Add a rule that aborts incomplete multipart uploads after 7 days.
     - **B2:** `daysFromUploadingToHiding` (35, and 400 for `monthly/`) and
       `daysFromHidingToDeleting` of 35 days, for the same reason: a stolen
       key's `writeFiles` can hide a copy. Its rule for unfinished large files
       may stand in one rule of the bucket only.
     - **R2:** an object lifecycle rule per prefix; the lock keeps a copy
       until its rule allows.
3. **The settings**, in `~/.config/open-brain/backup.conf` (`--config`).
   `KEY=value` lines; the file is read, never run:

   ```
   BUCKET=my-brain-backups
   ENDPOINT=https://s3.us-west-004.backblazeb2.com
   REGION=us-west-004
   PREFIX=open-brain
   KEY_ID=<the upload key's id>
   SECRET_KEYCHAIN=open-brain-backup
   AGE_RECIPIENT=age1pq1…
   ```

   Leave out `ENDPOINT` for AWS itself.
4. **The upload key's secret.**
   - **On macOS,** in the Keychain:
     `security add-generic-password -s open-brain-backup -a <KEY_ID> -w`
     prompts for it twice, so it never reaches a command line. To replace the
     secret of the same key, add `-U`.
   - **Make the item with `security` only.** Then `security` can read it back
     at 03:30 with no dialog. An item made in Keychain Access asks first, and
     a run held at that dialog is stopped by `--step-timeout`.
   - **Elsewhere,** put the secret alone in a file of mode 0600, with no
     access list, and name it with `SECRET_FILE=` in place of
     `SECRET_KEYCHAIN=`.
   - **How a run uses it:** each run writes the secret into a credentials
     file of its own, mode 0600, removed when it ends, or by the next run
     where one was killed. The secret is never an argument or an environment
     variable. The `aws` CLI runs with an environment of the script's own,
     so no profile, role, endpoint or config file of yours reaches it.
5. **A first run**, by hand:
   `bash deploy/backup.sh --env-file deploy/.env --runtime podman run`.
   Its last line says `done:`, and `status` then says nothing is stale.
6. **The schedule.**
   - **On macOS,** from the checkout the stack runs from:

     ```bash
     bash deploy/backup.sh --env-file deploy/.env --runtime podman install
     ```

     `install` writes the LaunchAgent to a file of its own, checks it, then
     unloads any agent installed before, puts the new one in place and loads
     it. It waits up to 30 seconds and says how the run at load exited. Run
     it again after changing an option: it replaces the agent the same way.
     It refuses where it can't find the project's running postgres, and then
     leaves the agent already installed as it was.
   - **Where to run it from:** the agent runs the script by its path, so use
     the long-lived checkout, not a git worktree you will remove (`install`
     says so if it is run from one). Keep that checkout out of
     `~/Documents`, `~/Desktop`, `~/Downloads` and iCloud Drive, which a
     LaunchAgent can't read without Full Disk Access.
   - **When the agent runs:** `run --if-due` at 03:30 (`--at`), at each
     login, and once as it is loaded. A night the Mac slept through runs
     when it wakes. A night it was switched off for runs at the next login.
   - **What `--if-due` does:** it takes no dump when the newest good one is
     under 20 hours old, but uploads one whose copy is owed, and checks
     staleness either way.
   - **Its output** goes to `~/Library/Logs/open-brain-backup-<project>.log`.
   - **To remove the agent,** `bash deploy/backup.sh --env-file deploy/.env
     --runtime podman uninstall`. It unloads the agent and deletes its file,
     and leaves the backups, the status file and the settings as they are.
   - **To see the agent itself,** `plist` prints what `install` writes.
   - **Elsewhere,** cron or a systemd timer runs the same command. Cron's
     `PATH` is short, so set one that holds the runtime, perl, `aws` and
     `age`:

     ```
     PATH=/usr/local/bin:/usr/bin:/bin
     30 3 * * * bash /path/to/deploy/backup.sh --env-file /path/to/deploy/.env --runtime podman --if-due run
     ```
7. **The restore test.** It needs the age private key on this machine, so
   setting it up is a choice. Without it, this machine holds only the public
   key and can't read a copy. With it:
   - **Any process running as you can read the key.** `security` makes an item
     that trusts `security` itself, so no dialog guards it.
   - **The key and the upload key together read every copy the bucket keeps:**
     35 days of daily copies and 400 days of monthly ones, thoughts deleted or
     forgotten since included.
   - **A stolen Mac:** whoever gets into your session has all of that, not only
     the live brain.

   To set it up:
   - **On macOS,** in the Keychain, with `security` alone, as the upload key's
     secret:
     `security add-generic-password -s open-brain-backup-age -a age -w`
     prompts for it twice: paste the `AGE-SECRET-KEY-…` line from your password
     manager. To replace it, add `-U`. Then add
     `AGE_IDENTITY_KEYCHAIN=open-brain-backup-age` to the settings.
   - **Elsewhere,** the key's file, mode 0600 and no access list, named with
     `AGE_IDENTITY_FILE=`.
   - **Then run it once by hand** (`restore-test`). Its last line says
     `restore test passed:`, and `status` names the copy it restored. From
     then on the nightly run takes one each month.
8. **The brain's item** (optional). With it, a run that warns also opens an
   item in the brain, so the warning reaches you wherever you read the brain,
   not only on this Mac's screen. It needs the REST core on the proxy's port
   (`compose.api-public.yaml`, in "The REST core and its opt-in `/api`"
   above). That puts the whole REST core at the proxy's origin, and at any
   TLS proxy or tunnel in front of it, behind its keys. It also needs a key
   of its own:
   - **The key:** `bun server-portable/keygen.ts --name backup-<project>
     --scope capture`. Add the line it prints to `MCP_ACCESS_KEYS` in
     `deploy/.env`. Then run the stack's `up -d` again, with the same `-f`
     files it runs with, `compose.api-public.yaml` among them: a `restart`
     keeps the environment the servers started with, and an `up` without
     that file takes `/api` away. Then classify the key, so preflight doesn't
     count it unknown:
     `SELECT set_agent_kind('backup-<project>', 'agent');` in the stack's
     psql.
   - **What it can do:** a capture key adds thoughts, states priorities on
     them, and opens items, and it changes only what it opened. It can't
     search or read the brain. A leak of it can add things every reader
     sees, not read what is there.
   - **On macOS,** the key in the Keychain, with `security` alone:
     `security add-generic-password -s open-brain-backup-brain -a brain -w`
     prompts for it twice; add `-U` to replace it. As with the age key, any
     process running as you can read an item `security` made. Elsewhere, the
     key alone in a file of mode 0600 with no access list, named with
     `BRAIN_KEY_FILE=` in place of `BRAIN_KEY_KEYCHAIN=`.
   - **The settings:**

     ```
     BRAIN_URL=http://127.0.0.1:8000/api
     BRAIN_KEY_KEYCHAIN=open-brain-backup-brain
     ```

     The port is the stack's (`SERVER_PORT`). Plain http is taken only on
     127.0.0.1 or localhost; a brain on another machine is `https://`. A
     second stack on this machine, the canary's among them, takes its own
     `--config`: these settings open items in the brain they name.
   - **To check it,** ask the REST core who the key is. The key goes to curl
     on a file descriptor, never on a command line:

     ```bash
     curl -sS -K <(printf 'header = "x-brain-key: %s"\n' "$(security find-generic-password -s open-brain-backup-brain -a brain -w)") http://127.0.0.1:8000/api/v1/whoami
     ```

     It names `backup-<project>`, scope `capture`. A 404 means `/api` isn't
     routed, and a 401 means the servers haven't read the key.
   - **To replace the key,** keep its name: the item the job opened belongs
     to the name's agent, and a key under a new name can't close it.

**The warning.** A run warns in six cases:
- a step fails;
- it can't start (no env file, no runtime, a project compose can't read);
- the newest good dump or the newest off-machine copy is over 48 hours old
  (`--stale-hours`), or was never made;
- the restore test is set up, and it fails, or none has passed in 35 days;
- another run holds the lock and the backup is stale;
- it stops on anything unforeseen, saying its exit status.

The warning is a macOS notification and a line beginning `backup: WARNING` on
stderr. The notification comes first, so a log that can't be written, as on a
full disk, doesn't stop it. macOS shows notifications sent with `osascript` as
Script Editor's, and allows them only once Script Editor has asked: open
Script Editor, run `display notification "test"`, and click Allow. Then check
that Script Editor's notifications are on in System Settings. Under cron,
stderr reaches you only as cron's mail. A failure leaves every earlier good
dump in place and records its reason in the status file. `status` reads that
file and exits 1 when something is stale.

**The brain's item** (step 8). A run or `restore-test` that warns while it
holds the lock opens an item in the brain, owned by "the operator" and due at
once, so the agenda reads it overdue. It names the `status` command as the job
runs it and the job's log, then the warning's own words, last, so a long one
is cut there. It opens one at a time, and keeps its id in the status file,
where `status` names it with what is failing now.
- **A later run that warns** asks whether the item is still open: it sends
  the item's owner again, which changes nothing while the item stands as
  opened, and gives it this warning's words.
- **Closed, dropped or edited by you:** a key can change only an item no
  other key has changed since. So the brain answers that the item is no
  longer the job's, and the run opens another. An item you edited, say with
  a due time or more words, is then yours to close.
- **Closing it.** A run that exits 0 closes the item as done once nothing is
  failing or stale, by the status file, whatever the brain heard at the
  time, and by the order of its records, not the clock. A failed step, or a
  run stopped on something unforeseen, marks the backup failing until a backup
  is taken (a dump and its copy, or a copy owed uploaded); a failed test marks
  the restore test failing, where one is set up, until a test passes. A test
  stopped by a signal or killed marks and clears nothing, so a failure before
  it stands, and `status` still names that failure's reason. So a run at login that skips the dump (`--if-due`),
  or a `restore-test` by hand, closes no item while the backup's failure
  stands, and nothing closes one while a test's failure stands, until a test
  passes. Every run that exits 0 asks again, so a close the brain didn't take
  is taken by the next. A `--local-only` run counts no copy: one run so
  closes an item a failed upload opened, and the next run that uploads opens
  another if the upload still fails.
- **A brain that doesn't answer,** or a key it refuses, is said in the log
  and changes nothing else. The notification is still the warning, and the
  next run tries again. The brain down is a likely cause of a failed backup,
  so the notification is the one that always comes.
- **No item** for a run that can't start, one stopped by a signal, one that
  finds the lock held, or one whose own directory can't be made or written,
  as on a full disk: they hold no lock or no place for the key, or are the
  operator's own stop. The notification still comes.
- **The item's words** are the warning's, which can carry a tool's own error
  line (an S3 refusal can name the bucket or the account), and every key
  that reads the brain reads them.
- **Removing the settings,** or leaving them in part, leaves an open item open: `status` says so, and
  it is yours to close.

`--local-only` keeps the dump on the machine alone and doesn't count a
missing off-machine copy as stale. Use it where the directory is copied off
the machine some other way.

**The restore test** (`restore-test`, and once a month in the nightly run
where step 7 is done). It shows that the newest copy off the machine can be
read, decrypted and restored, and holds what the dump did.
- **The lock.** It takes the brain's lock, so it never runs beside a backup.
  Where another run holds it, `restore-test` takes no test and exits 1: run
  it again. A test by hand that is still running at 03:30 holds that night's
  backup back until the next login or night.
- **The copy.** It downloads the newest copy under
  `<PREFIX>/<project>/daily/`, by its name, into a directory of the run's own,
  and checks its size. The stored checksum is checked where the provider gives
  one for the whole object. `age` authenticates what it decrypts, so a copy cut
  short or changed fails the test either way.
- **The counts it must hold:** the copy's own metadata, which must agree with
  the status file where that names the same dump. A copy that carries none
  uses the status file's. A copy with neither is refused.
- **The key.** It is read from the Keychain only once the copy is down,
  into a file of mode 0600 in that directory, and removed as soon as `age` is
  done with it. It is never an argument, an environment variable or printed.
- **The scratch postgres:**
  - a container named `<project>-restore-test-<UTC time>`;
  - the image the brain's running postgres runs, by its id, so exactly what
    runs and nothing to pull; or, with the brain down, the one its compose
    file names;
  - on no network, with the stack's 1 GiB of `/dev/shm`;
  - its data on a volume of its own.

  It is never the live brain. The dump goes in with `pg_restore --no-owner
  --no-privileges --exit-on-error`, so any error fails the test.
- **What it checks:**
  - the audit events lie within the counts the dump recorded;
  - the thoughts differ from those counts by no more than the audit events
    written between each count and the dump, since every change to a thought
    through the brain appends one. A `TRUNCATE`, or a write with the audit
    trigger turned off, can fail a good copy, never pass a bad one. For a
    copy that carries no counts, only the count after the dump bounds the
    thoughts;
  - the vector search (`match_thoughts`), given a thought's own embedding,
    finds a hit at similarity 1;
  - the keyword search (`search_thoughts_keyword`) finds a word of that
    thought's.
- **What it leaves:** nothing. The age key, the upload key's credentials
  file and the decrypted dump go first, however the run ends short of a
  KILL, then the container and its volume, by name. A test killed outright
  leaves its files and its container for the next run, backup or test, which
  removes them: only containers carrying the test's labels for this brain and
  these backups, and its name. `status` reads such a test as `started, then
  stopped …`.
- **Disk:**
  - **The restored database** is taken as four times the copy, or the live
    database's size where that is larger and the brain is up to say it.
  - **On this machine's disk:** the copy, its decrypted dump and the restored
    database at once, plus the reserve. On a Mac the podman machine's disk is
    a file on this disk, and it grows as the restore writes.
  - **In the runtime's own storage,** which the live brain's data shares: the
    restored database, plus the reserve. That is the podman machine's disk
    on a Mac, and `/var/lib/docker` under Docker Engine. Below that, the test
    refuses rather than fill the disk the live brain writes to.
- **Its record:** `status` says when the last test ran, which copy it tested,
  what it counted and which searches ran. A failed test warns and is tried
  again a day later, however recent the last pass, and never marks the
  backup itself as failed.
- **`status`'s exit:** it exits 1 for a restore test only when none has passed
  in 35 days. A monitor that reads only the exit code sees a failed test only
  that late; the nightly run warns at once.

**Reading a copy back by hand**, on a machine without the test:
1. Download the copy with the provider's web console, or its CLI under a key
   of your own. The job's key lives only inside its runs.
2. Put the key back in a file from your password manager, then run
   `age -d -i backup-key.txt <file>.age > brain.dump`. Remove the key's file
   afterwards.
3. Read the dump to its end with the stack's own `pg_restore`, as the host may
   have none: `podman exec -i <the stack's postgres container> pg_restore -f /dev/null < brain.dump`.
   It exits 0 for a whole dump.
   (`podman ps --filter label=com.docker.compose.service=postgres` names the
   container; `--list` reads only the table of contents, so it passes a dump
   that is cut short.)

`pg_restore` brings a dump into a database, best a scratch one: never restore
over a live brain.

**What a dump doesn't hold**, and where each is kept:
- **`deploy/.env`:** the keys, `POSTGRES_PASSWORD` and every other setting.
  Keep a copy in your password manager. The `env-*` and `stable-env-*`
  copies in `backups/` are on the same disk.
- **The `auth` profile's store:** its signing key, clients and grants
  ("Authorization server", "Custody and backups").
- **n8n's store:** credentials, refresh tokens and cursors ("Orchestration",
  "Custody and backups").
- **The models:** Ollama's models and the decider's weights are pulled again.
- **Files on the host:** the operator key file
  (`~/.config/open-brain/operator.key`) and the session hook's state.

**Forgotten text stays in older copies.** A dump taken before a thought was
forgotten still holds its text, and restoring that dump brings the text back
(SMD-3935). With the periods above, that lasts up to six months in the local
dumps and up to 400 days in the bucket's monthly copies.

## What this does not cover

- **TLS, resource limits, log shipping.** Reference topology only. Backups
  are `deploy/backup.sh`'s, once you set it up ("Backups").
  Postgres's command sets three things on every stack and tier:
  `pg_stat_statements` preloaded (`POSTGRES_PRELOAD_LIBRARIES`), utility
  statements untracked, I/O timed ("The observability profile"). One
  limit is set because the stack met it: the postgres service's `shm_size`
  (`POSTGRES_SHM_SIZE`, 1 GB), since a parallel HNSW index build keeps its whole
  graph in `/dev/shm` and a container's default 64 MB fails the rebuild after a
  bulk load of a few hundred thousand rows. Raise it with `maintenance_work_mem`
  before rebuilding a large index, or build with
  `max_parallel_maintenance_workers = 0` (`db/README.md`, "Caveats"). Migration
  039 is such a rebuild on every brain it reaches — both HNSW indexes over
  `embedding::halfvec`, in the migrate service's session, which has the server's
  64 MB unless the role was given more: set `maintenance_work_mem` on the
  migrating role to about 2.5 KB per vector across `thoughts` and
  `thought_chunks` (250 MB per 100,000, 2.5 GB per million) and
  `POSTGRES_SHM_SIZE` at least that, before the stack runs it; the migrator
  prints the vector count and the setting in force just before 039. On a brain
  past a million rows build the two staging indexes `CONCURRENTLY` first, as
  the migration's header says, and let it adopt them.
- **Memory for the brain's size** (SMD-1499). The postgres service runs on the
  image's `shared_buffers` (128MB) and `work_mem` (4MB). Preflight's `vector
  index memory` row warns when the HNSW indexes outgrow `shared_buffers` — at
  ten million rows, sizing it to the indexes gave about three times the
  throughput at ten connections — and prints the size to set: `ALTER SYSTEM
  SET shared_buffers` and a restart of postgres, where the host has the memory
  (`deploy/.env.example` has the commands, and the way back if postgres then
  will not start). Preflight's `filter bitmap memory` row is information only: what a
  filter's bitmap needs against `work_mem`, with no recommendation until
  SMD-1464 settles `match_thoughts`' plan mode.
- **Scheduled jobs.** One recipe (`recipes/editorial-policy`) uses `pg_cron` and
  `pg_net` to call an endpoint on a schedule, which the stack's Postgres does not
  ship. Here that becomes an ordinary cron job or a scheduled workflow (the `orchestration` profile's n8n). Not ported here.
- **Data migration.** `pg_dump --data-only` from a brain you are moving onto the stack, plus a full
  re-embed if the embedding model family changes — `db/reembed.ts`, run from a
  checkout with the provider reachable, not from this stack. A checkout reaches
  this stack's database only with `-f deploy/compose.host-ports.yaml` ("What is
  reachable from where", above); the same goes for the two workers below.
- **Entity extraction.** `db/extract-entities.ts --follow` is a long-running
  worker with a per-thought model cost, so the coordinator runs it only when
  `OB1_PASSES` asks: the `workers` pass runs it and `db/consolidate.ts
  --follow`, the pass that proposes supersessions from the entities it
  extracts, or the `sleep` pass runs both in work periods, pausing for live
  calls ("Extraction and consolidation as passes", above). Decide on the cost
  before you ask for either.
  A follower exits 0 when stopped, so watch its log: it says there when the
  model looks at fault, after each pass drains the pool. A follower started on
  a backlog says nothing until the backlog is done, so try a new model on a
  working copy with `--limit 48` first (SMD-2266, `db/README.md`; on the brain
  itself a new model is a new key, "Changing the model" above). It waits out
  a database restart, a provider outage or a model being pulled, and says so
  in its log, rather than exiting or failing the thoughts it holds
  (SMD-2599); a model the provider does not serve at start is refused with
  exit 2. Reviewing what consolidation proposes stays a person's job.
- **Auth.** Without the `auth` profile, each client holds a static key of its
  own, named and scoped in `MCP_ACCESS_KEYS` and sent in a header or `?key=`.
  A key that leaks works until it is revoked: `revoke_agent_key` takes effect
  within a minute, with no restart (`SETUP.md`), or it can be taken out of the
  list. With the profile, MCP clients sign in through the authorization server
  and hold tokens that last 600 s, and a client's grant is revoked on the
  operator GUI's page of grants. (Upstream's one shared key,
  [issue #216](https://github.com/NateBJones-Projects/OB1/issues/216), is what
  the named keys replaced.)
  The `auth` profile's authorization server runs behind the proxy's `/auth`;
  the MCP server at `/mcp` is its client (SMD-2287), and only the operator
  signs in there, with no passkey yet ("Authorization server", above).

## Related

- `../db/` — the schema and its migration runner
- `../server-portable/` — the server, and `preflight.ts`
- `../MAINTAINING.md` — the version scheme, cutting a release, CI and its checks
- `../FORK.md` — the fork era: where Daemonic Brain came from
