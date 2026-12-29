# 899. Who is inside the stack: n8n alone, by a network of its own, PR 1, the decision recorded (SMD-5670)

PR 1 of SMD-5670, a child of SMD-3477. PR 2 builds it.

**Why.** The coordinator's record, row 16, decided that the fetch of a run's input is served inside the stack only. SMD-5497 kept it and the run's id off every public route. Its review found that "inside the stack" still meant any container that reaches the REST core. On main that is three networks, `data`, `egress` and `mesh`, and n8n itself reaches the REST core on `egress`, beside the coordinator, the import runner, Ollama, its weights' pull and Jev. A leaked `run` key would then work from any of them.

**What the maintainer decided (2026-12-23).**
- **Choice (b) of three:** n8n alone, enforced by network. Declined: (a), inside the stack as built, with the `run` key as the only guard; and (c), n8n alone by the caller's address.
- **The mechanism.**
  - A new internal network, `runs`, joined by the REST core and n8n alone.
  - A second listener, which the REST core binds to its own address on `runs`. It serves run calls alone.
  - The main listener refuses every run credential: a run-scope key, `x-brain-run`, and the fetch's route.
  - Declined: one listener refusing a run call by its source address. It needs the subnet pinned, which collides between stacks, and it is a check where a second listener is a closed door.
- **When:** built now, as SMD-5670's second PR, ahead of SMD-5501. SMD-5501 then serves its run routes on the run listener.

**What changes.** `docs/brain-coordinator.md`:
- row 16's decided and declined columns;
- a new "Identity" bullet, "Inside the stack means n8n alone";
- the workflow's run calls go to the run listener;
- "Networks";
- "What a run must hold";
- the build plan's "Runs" item;
- a twelfth answered question.

**Review passes.**

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | The record put the MCP server on `egress` beside n8n; it is on `mesh` alone (check 28's SERVICE_NETWORKS, CI's rendered `egress` list) | cold-read | the record named `egress`'s and `mesh`'s members apart |
| 2 | Pass 1's fix still left `data` out, and the proxy, the authorization server and Ollama's pull: the list a leaked run key reaches from was not whole | cold-read | every member of each network, from CI's rendered lists |
