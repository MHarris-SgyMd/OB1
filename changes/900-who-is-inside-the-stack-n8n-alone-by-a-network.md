# 900. Who is inside the stack: n8n alone, by a network of its own, PR 2, the network and the run listener built (SMD-5670)

PR 2 of SMD-5670, stacked on PR 1, which recorded the decision. SMD-5501 adds the run routes this listener serves.

**What it adds.**
- **The `runs` network** (`deploy/compose.yaml`), internal. The REST core joins it as `run.ob1.internal`, and n8n joins it beside `egress`.
- **The run listener** (`server-portable/run-listener.ts`, `api.ts`).
  - `OB1_RUN_LISTEN_HOST`, which compose sets to `run.ob1.internal`, must resolve to the container's own addresses on one interface, link-local IPv6 aside: one network (an address the name has on another host is passed over). Where that interface has an IPv4 address and IPv6 ones (a network with IPv6 on), the IPv4 one is taken; the IPv6 ones are not served, so a caller there falls back to IPv4, as Node's and Bun's do. The REST core binds a second `Bun.serve` there, on `OB1_RUN_PORT` (digits, 8001 unless set).
  - A name that does not resolve, an address the host lacks, a port that is no port, or the main listener's own port stops the server before it serves, exit 2, in words that show no value. This matches `OB1_LISTEN_HOST`.
  - The stop drains both listeners.
- **The door** (`rest/app.ts`).
  - A run call is the fetch of a run's input (`RUN_INPUT_PATH`), or any request carrying `x-brain-run`.
  - The main listener answers a run call `RUN_LISTENER_ONLY` (403), before any caller's key is checked. A run-scope key sent alone is refused there by the caller check as no caller: 401, as a wrong key is, so a leaked one learns nothing. At `/health` it gets liveness, as a wrong key does. SMD-5501 admits such a key through the run door alone.
  - The run listener answers anything but a run call or its keyless liveness (a GET or HEAD of `/health`) `RUN_CALLS_ONLY` (404). A run call there goes on to its route, which SMD-5501 builds; until then it is answered as any unbuilt route is.
- **The workflow lint's brain origin** (`deploy/orchestration/workflow-rules.ts`, SMD-5502 PR 1, merged while this was under review): every call a workflow makes with its `run` credential is a run call, which the main listener now refuses. So its rule 10 holds those calls, and rule 3 the fetch, to the run listener, `http://run.ob1.internal:8001`, where it held them to `http://api:8000`. A planted case sends the run credential to `api:8000` and is refused. `plugins/README.md` and the record's rule 10 say the same.
- **Check 28** holds `runs` among compose.yaml's networks, the REST core's alias there, and n8n on it. The REST core's two new imports are listed among `api.ts`'s, with their reasons. `root.ts` declares both knobs, and `deploy/.env.example` documents them.
- **CI.** The rendered config holds `runs` internal, with the REST core and n8n alone on it. A live step shows:
  - a container on `runs`, from the server image, served by name, and a run call it makes (a sound key and a run's id) served past the run door;
  - the coordinator on `egress`, which reaches the main listener, refused at the run port, the run name and the REST core's address on `runs` (an address a container on `runs` reaches);
  - the proxy on `mesh` refused at all three;
  - the main listener answering a run call 403;
  - the REST core saying its run listener started.

**Rehearsed on podman** (an internal `runs` network and another, first internal, then outward as `egress` is; a container on both runs the real `runListenFrom`):
- the `runs` alias resolved to the container's own address there, the one of its addresses chosen;
- a container on `runs` reached the run listener by name;
- one on the other network was refused at the run port, could not resolve the name, and still reached the main listener;
- one on the other network could not reach the run listener at its address on `runs` either: unreachable from an internal network, and timed out from an outward one, so no route between the networks carries it;
- with the REST core on four networks, as compose puts it (four nameservers in its resolv.conf), the `runs` alias still resolved to its address there, and a container on `mesh` could not resolve it.

**Tests.** test-rest [17]: 34 rows.
- In process:
  - the two doors' refusals; the run door's keyless liveness and pass-through;
  - a run-scope key sent alone refused as a wrong key is, in each header a key rides;
  - where `runListenFrom` listens for a dual-stack name on one interface, addresses on two interfaces (two IPv4 ones, or an IPv4 and an IPv6 one), one IPv6 address, two IPv6 addresses on one interface, a literal IPv6 address in another spelling, link-local IPv6, another host's address beside this one's, and ports that are not digits;
  - a keyless HEAD /health answered, and a keyless POST /health and a keyless call that is no run call refused, on the run listener.
- A real `bun api.ts`:
  - each listener's answers;
  - the run listener on the one address named;
  - the stop counting a run-listener call in flight;
  - four ways a run listener cannot serve, each exit 2 in words.

Nine mutants each fail [17]. One, "the stop ignores the run listener", first survived; the in-flight row was added for it. Review pass 1's four more (keyed liveness admitted, the dual-stack choice, link-local admitted, any number a port), pass 2's two (one interface not required, liveness by any method) and pass 3's three (liveness by GET alone, a literal spelt as given, several addresses on one interface said as two networks) each fail it too.

**Review passes.**

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | Nothing tried the run listener at its address on `runs` from another network: CI and the rehearsal asked by name, and at the REST core's address on the asking network, where nothing listens | cold-read | rehearsed from an internal and an outward network (unreachable; timed out); CI dials the address `docker inspect` gives from `egress` and `mesh`, beside a control the coordinator reaches |
| 1 | On a network with IPv6 on, the alias resolves to an IPv4 and an IPv6 address of one network, and the REST core refused to start | run-it | the IPv4 one is taken; a row |
| 1 | The run listener served a keyed /health, the brain's record, where it serves its liveness alone | cold-read | its keyless liveness alone; a row |
| 1 | The decision says the main listener refuses a run-scope key; the door checked the path and the header alone | cold-read | the caller check already refuses one as no caller (401); a door code for it would tell a leaked key's holder it is one, so a row holds the 401 instead, and SMD-5501 must admit such a key through the run door alone |
| 1 | A link-local IPv6 address, and ports like `0x1F41`, passed the run listener's checks | run-it | refused; rows |
| 1 | `.env.example` said a blank OB1_RUN_LISTEN_HOST means no run listener, where compose's `:-` puts its default in for a blank; and nothing warned an operator off naming an address on `mesh` or `egress` | cold-read | both said there, and in run-listener.ts |
| 1 | CI's container on `runs` asked for liveness alone, which is no run call | cold-read | it also makes a run call, served past the run door |
| 2 | Pass 1's IPv4 preference took the one IPv4 address of a name whatever its IPv6 ones, so a name with an IPv4 address on `mesh` and an IPv6 one on `runs` bound the `mesh` one, where the build had refused | run-it | the addresses must all be on one interface (`networkInterfaces` names each), then its IPv4 one; a row |
| 2 | The run listener's liveness exemption took any method, where the request line's takes GET and HEAD | cold-read | GET and HEAD alone; a row |
| 2 | Nothing showed `$runs_ip` was the run listener's address, so the refusals there could pass on a wrong one | cold-read | a container on `runs` reaches the run listener at it first |
| 2 | Stale words: root.ts's Env on more than one address; "before any key is read" (the forwarder slot is read first); the Upgrading line left out n8n's recreate; the 401 claim left out `/health`'s liveness | cold-read | each corrected |
| 2 | Whether the alias resolves for a container on four networks on podman, which writes a nameserver for each | cold-read | rehearsed: it does |
| 3 | Nothing tested a HEAD /health on the run listener: a mutant admitting GET alone passed | mutant | a row |
| 3 | Several addresses on one interface with no one IPv4 address among them were refused as "more than one network" | run-it | refused in words of their own; a row |
| 3 | A literal IPv6 address in another spelling (upper case, uncompressed) was refused as no address of this host, where OB1_LISTEN_HOST's reading spells both sides alike | run-it | spelt as this host spells it first; a row |
| 3 | "One interface" stands for "one network" because Docker and podman give each network its own interface, which nothing said | cold-read | the docblock says so, and that an address of another host is passed over (another replica's, were the REST core scaled) |
