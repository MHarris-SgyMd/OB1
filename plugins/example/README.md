# Example Plugin

The template a plugin starts from (SMD-2310). It shows both halves of a plugin:

- **The core, as the caller.** `recent` lists the newest thoughts through the core's `list_thoughts`, which it declares in its `calls`. `ctx.call` is the only way a plugin reaches the brain's thoughts, and only for the calls an operation or a hook declares.
- **A table of its own.** `add_note` and `list_notes` keep notes pinned to thoughts in `plugin_example.notes`, made by `migrations/001_notes.sql`.
- **A webhook.** `capture` takes a signed POST and captures its text as a thought, as a Slack or Telegram plugin's would. It refuses a delivery signed more than five minutes from the server's clock, either way, and runs a delivery it has seen once (`plugin_example.deliveries`, made by `migrations/002_deliveries.sql`).

## What it does

| Operation | MCP tool | REST route | Scope | Input | Output |
|---|---|---|---|---|---|
| Recent thought ids | `example_recent` | `GET /v1/plugins/example/recent` | `read` | `limit`, 1 to 20, default 5 | `{ thoughts: [{ id, type, created_at }] }` |
| Pin a note to a thought | `example_add_note` | `POST /v1/plugins/example/notes` | `write` | `thought_id`, `note` (1 to 2000 characters) | `{ note: { id, thought_id, note, written_by, created_at } }` |
| A thought's notes | `example_list_notes` | `GET /v1/plugins/example/notes` | `read` | `thought_id` | `{ notes: [...] }`, oldest first |

**The webhook**, `POST /hooks/example/capture`, takes `{"text": "…"}`, and an `"id"` (1 to 200 printable ASCII characters, no spaces) if the sender names its deliveries. It is signed over the time and the body. `x-example-timestamp` is the Unix time in seconds, and `x-example-signature` is the hex HMAC-SHA256 of `<timestamp>.<body>` (the raw body) under the secret `OB1_HOOK_SECRETS` gives the example.

- **Signed within five minutes** of the server's clock, it captures the text through the core as `hook:example` (trust `ingested`, source `example-hook`) and answers 202 with the thought's id.
- **Unsigned, mis-signed or with no timestamp**, it answers 401 (`BAD_SIGNATURE`, `NO_TIMESTAMP`). Signed but more than five minutes off, it answers 401 `STALE_DELIVERY`, so a recorded delivery cannot be resent later (SMD-2755).
- **An id it has captured** is answered 200 with that thought's id and `"duplicate": true`, and runs nothing. One whose first delivery is still being captured is answered 409 `IN_FLIGHT`. A capture that fails gives the id back, so the sender's retry runs, and the claim of one that never finished (the server stopped mid-capture) lapses for the same reason after a lease: one capture's model calls under the brain's settings and a minute — three minutes as shipped, five with `OB1_CHUNK_CONTEXT` on, and longer or shorter as `OB1_LLM_TIMEOUT` is (never under 91 s with a genre tier set, whose deadline is 31 s). Ids are kept eleven minutes, twice the tolerance and a minute, and an unfinished claim as long as its lease if that is longer. By then a resend of the same bytes is stale, but a retry the sender signs afresh with the same id is captured again.
- **A capture the core refuses** is answered 422 `CORE_REFUSED`, with the core's code as `refused`. It is 503 when the core says the refusal is worth retrying (`retryable: true`), and 503 `EMBEDDING_PROVIDER_REFUSED` when the brain's embedding provider refuses the call (`EMBEDDING_PROVIDER_ERROR`, any status, SMD-2892), for the sender to send again once an operator mends it. The id is given back either way.
- **Text with a NUL character**, which Postgres will not store, is answered 400 `BAD_TEXT` before any model call; a malformed id, 400 `BAD_ID`.
- **With no secret configured**, it answers 503 `HOOK_NOT_CONFIGURED`.

Its 4xx answers suit a sender that reads them. A sender that retries anything but a 2xx (Slack, Telegram) would resend each one, so its plugin answers a 2xx for a delivery it will never capture ([../README.md](../README.md)'s webhooks section).

It is served only while `OB1_HOOKS` names the example, and reachable from outside only with `deploy/compose.hooks-public.yaml`:

```bash
SECRET=<the example's secret in OB1_HOOK_SECRETS>
TS=$(date +%s)
BODY='{"id":"delivery-'"$TS"'","text":"from a webhook"}'   # a new id each run: a resent id within eleven minutes runs nothing
SIG=$(printf %s "$TS.$BODY" | openssl dgst -sha256 -hmac "$SECRET" -hex | sed 's/^.* //')
curl -X POST -H 'content-type: application/json' -H "x-example-timestamp: $TS" -H "x-example-signature: $SIG" -d "$BODY" http://127.0.0.1:8000/hooks/example/capture
```

It declares one GUI page, **Notes** at `/notes`, which `GET /v1/plugins` lists for the operator GUI's nav while the plugin is on. The GUI renders it at `/dashboard/plugins/example/notes`: the newest thoughts through `example_recent`, a thought's notes through `example_list_notes`, and for a write key a form that pins one through `example_add_note`. Through the proxy, where `/api` is on, the routes are under `/api` (`/api/v1/plugins/example/…`). `add_note` looks the thought up through the core as the caller before it writes. A thought the caller cannot read, or one that is not there, is refused with `404 NO_SUCH_THOUGHT`. `written_by` is the name of the key that pinned the note.

## Prerequisites

- A working Daemonic Brain stack (`deploy/compose.yaml`).
- A key with read scope (`bun keygen.ts --name me --scope read` in `server-portable/`), and one with write scope (`--scope write`) to pin notes.

## Turn it on

1. Add the plugin to `deploy/.env`, with the secret each plugin's login role's password is derived from (`ob1_plugins_example` is this plugin's; generate the secret with `openssl rand -hex 32`, and back it up with `POSTGRES_PASSWORD`):

   ```
   OB1_PLUGINS=example
   OB1_PLUGIN_DB_PASSWORD=<the generated secret>
   ```

2. Recreate the migrator and the servers so they read it: `docker compose up -d migrate api mcp` from `deploy/`, then `docker compose up -d --force-recreate --no-deps app`, so the operator GUI reaches the recreated REST core at once, not its old address. Name the stack's other `-f` files in both (`-f compose.yaml -f compose.release.yaml …`), so an overlay's settings on these services (a release's image, Grafana's link) stay. Recreating `app` signs everyone out of the GUI: its sessions live in its memory. Recreating `mcp` ends every listen stream it holds, and that is what shows the plugin's tools to a connected client that holds one, where the servers are back within 12 seconds of the stream's end, the migrator's run among what must fit: a Claude Code session opened its stream again 6 seconds on, listed, and called the plugin's tool with no reconnect (measured, SMD-4347). It is one of a session's reopens in the hour; `deploy/README.md`, "What the servers log", has what five of them cost. The migrator makes the plugin's role and schema and its login role `ob1_plugins_example` (the first time), and applies `001_notes.sql` and `002_deliveries.sql`. The servers wait for it.
3. Check it:
   - preflight's `plugins` row says `example — enabled`, and its `plugin tables` row says the role, schema and migrations are in place;
   - `GET /v1/whoami` lists `example_recent` and `example_list_notes` for a read key, and `example_add_note` too for a write key;
   - `GET /v1/plugins` lists the plugin and its Notes page, and the operator GUI's nav names Notes to a read or write key, once signed in again;
   - an MCP client sees the same tools.
4. For the webhook, add `OB1_HOOKS=example` and `OB1_HOOK_SECRETS=example=<openssl rand -hex 32>` to `deploy/.env`, recreate the REST core and then the GUI (`docker compose up -d api`, then `docker compose up -d --force-recreate --no-deps app`, each with the stack's other `-f` files), and name the overlay with them too: `docker compose -f compose.yaml -f compose.hooks-public.yaml up -d proxy forwarder`. The REST core's preflight `plugin webhooks` row then says `example` is served (the MCP server serves no webhook, and is not given the knobs).

Remove the name from `OB1_PLUGINS` and recreate the same services to turn it off. Its tools, routes and OpenAPI entries are gone. Its table and notes stay, and come back when it is turned on again.

## Start your own plugin

Copy this directory to `plugins/<name>/` when the plugin calls the core, has a GUI page or a webhook, or [extensions/_template/plugin/](../../extensions/_template/plugin/) for a plugin of tables and operations alone, as an extension's is ([AGENT_SPEC.md](../../extensions/_template/AGENT_SPEC.md) says how). Set `name` in `index.ts` to the directory's name. Then import it in `plugins/registry.ts` and add it to `PLUGINS`. See [plugins/README.md](../README.md) for the rules a plugin is held to.

## Troubleshooting

- **The server refuses to start: "OB1_PLUGINS names … which is no plugin in this build".** The name is not in `plugins/registry.ts` in the image that is running. Check the spelling, or rebuild the image after adding a plugin.
- **Preflight's `plugin tables` row says the server "cannot log in as ob1_plugins_example".** `OB1_PLUGIN_DB_PASSWORD` is not the secret the role's password was derived from when it was made: the migrator never changes an existing role's password. Set the variable back, or change both together: in `psql` as the database owner, run `\password ob1_plugins_example` and give it `db/plugin-logins.mjs`'s `pluginLoginPassword(<the new secret>, "example")` when it asks. `\password` sends it hashed, so it lands in no statement or log.
- **Preflight's `plugin tables` row fails with "migration(s) not applied".** The migrator has not run with `OB1_PLUGINS` set. Recreate it as in step 2, or run `OB1_PLUGINS=example OB1_PLUGIN_DB_PASSWORD=… bun migrate.ts --url "$DATABASE_URL"` in `db/`.
- **`403 FORBIDDEN` with `needs: "write"` or `"read"`.** The key's scope does not reach the operation: a read key cannot pin a note, and a capture-only key cannot read.
- **`404 NO_SUCH_THOUGHT`.** The thought is not there, or the key cannot read it.
- **`422 CORE_REFUSED`.** The core refused the `list_thoughts` call `recent` made; the message names the core's code.
- **The webhook answers `401 STALE_DELIVERY`.** The delivery was signed more than five minutes from the server's clock: a resend of an old delivery, or a clock that is off on the sender or the server. A curl run of the recipe above signs the time it runs.
