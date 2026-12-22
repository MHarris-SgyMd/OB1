# Build Your Daemonic Brain

This is the core of Daemonic Brain — the foundation everything else builds on. Once this is running, you'll have a personal knowledge system that any AI can read from and write to. Every extension, recipe, and integration in this repo starts here.

> **Have an AI coding tool?** Copy the [Setup Wizard prompt](04-ai-assisted-setup.md) into Claude Code, Cursor, Codex, or any similar tool. It interviews you, trims this guide down to just your path, runs the terminal steps for you, and verifies each checkpoint as you go.

> **Run servers for a living?** [`SETUP.md`](../SETUP.md) is the same stack as an operator's reference — which models, which vector width, what leaves the box, where to run it for real. This guide is the beginner's walk through it.

About 30 minutes. Zero coding experience. Nothing to sign up for: the whole system runs on your own machine, in containers, and the models that read your thoughts run there too. Three tools to install (four on Windows), one folder to download, one file to fill in.

- **[Podman](https://podman.io) or [Docker](https://www.docker.com/products/docker-desktop/)** — runs the containers (free)
- **[Bun](https://bun.sh)** — makes your access key and runs the checks (free)
- **[Git](https://git-scm.com)** — downloads the code (free)

> [!NOTE]
> **Prefer hosted models?** If your machine is short on memory or disk, or you'd rather not download about 7 GB of models, an [OpenRouter](https://openrouter.ai) key (~$5 in credits, lasts months) replaces the local models. Step 3 has the six lines. Everything else is the same.

---

## 📋 Credential Tracker

You'll generate a password, an access key, and a few URLs, and you'll need them at specific steps later. Don't trust your memory.

> [!CAUTION]
> Open a text file now and keep it open. Every time this guide says **save this**, paste the value there. The access key in particular **cannot be recovered** once it scrolls off your screen — the server keeps only its hash.

Copy the block below into that file. It is the whole tracker; there is no spreadsheet version to download.

```text
DAEMONIC BRAIN -- CREDENTIAL TRACKER
--------------------------------------

Project folder:             ____________  (where you cloned the code, Step 2)
POSTGRES_PASSWORD:          ____________  (Step 3)
MCP Access Key (the KEY):   ____________  (Step 3 — goes in your Connection URL)
MCP_ACCESS_KEYS line:       ____________  (Step 3 — name:scope:hash, goes in deploy/.env)
OB1_FORWARDER_KEY:          ____________  (Step 3 — the MCP server's own key, goes in deploy/.env)
OpenRouter API key:         ____________  (Step 3, only if you chose hosted models)

MCP Server URL:             http://127.0.0.1:8000/mcp
MCP Connection URL:         http://127.0.0.1:8000/mcp?key=____________
Public HTTPS URL:           ____________  (Step 6, only for Claude Desktop / claude.ai / ChatGPT)

--------------------------------------
```

---

![Step 1](https://img.shields.io/badge/Step_1-Install_the_Tools-E53935?style=for-the-badge)

Three installs — four on Windows. Each is a download-and-click, or one line in a terminal.

> [!TIP]
> **New to the terminal?** The "terminal" is the text-based command line on your computer. On Mac, open the app called **Terminal** (search for it in Spotlight). On Windows, use **Git Bash** (installed in 1.3 below) for every `bash` block — PowerShell is for the one `powershell` block. Everything in a `bash` block gets typed there, not in your browser.

<details>
<summary>🟩 <strong>Step 1 — Mac / Linux</strong> (click to expand)</summary>

**1.1 A container runtime.** Install [Podman Desktop](https://podman-desktop.io) or [Docker Desktop](https://www.docker.com/products/docker-desktop/), open it once, and let it finish starting (Podman Desktop offers to install its Compose provider during setup — say yes; `podman compose` needs it). On Linux, your distribution's `podman` or `docker` package with the compose plugin is enough.

**1.2 Bun.**

```bash
curl -fsSL https://bun.sh/install | bash
```

Close and reopen the terminal, then check:

```bash
bun --version
```

**1.3 Git.** Macs have it already (run `git --version`; if macOS offers to install developer tools, say yes). On Linux, `sudo apt install git` or your distribution's equivalent.

</details>

<details>
<summary>🟦 <strong>Step 1 — Windows</strong> (click to expand)</summary>

**1.1 A container runtime.** Install [Docker Desktop](https://www.docker.com/products/docker-desktop/) or [Podman Desktop](https://podman-desktop.io), open it once, and let it finish starting (both use WSL 2 under the hood and will offer to set it up).

**1.2 Bun.** In PowerShell:

```powershell
powershell -c "irm bun.sh/install.ps1 | iex"
```

Close and reopen PowerShell, then check with `bun --version`.

**1.3 Git and Python.** Install [Git for Windows](https://git-scm.com/download/win) with its defaults. It brings **Git Bash**, the terminal every `bash` block below runs in (it has `openssl` and `curl`). The check script in Step 5 calls `python3` by that name. The Microsoft Store build of Python provides it (the python.org installer provides `python` alone): install Python from the Store, then check `python3 --version` in Git Bash before Step 5.

</details>

> [!NOTE]
> The commands below say `podman compose`. If you installed Docker, type `docker compose` instead — everything else is identical.

✅ **Done when:** `podman --version` (or `docker --version`), `bun --version` and `git --version` each print a version.

---

![Step 2](https://img.shields.io/badge/Step_2-Get_the_Code-F4511E?style=for-the-badge)

Pick a folder for your projects and download this repository into it:

```bash
git clone https://github.com/MHarris-SgyMd/OB1.git
cd OB1
```

Save the folder's path in your tracker — every later command runs from inside it.

> [!TIP]
> Not sure where you are? Run `pwd` (Mac/Linux) or `Get-Location` (Windows). It should end in `OB1`.

✅ **Done when:** `ls -a deploy/` lists `compose.yaml`, `.env.example` and `smoke.sh`.

---

![Step 3](https://img.shields.io/badge/Step_3-Configure-FB8C00?style=for-the-badge)

One file holds every setting: `deploy/.env`. Copy the example, then fill in four lines.

![3.1](https://img.shields.io/badge/3.1-Copy_the_Example-555?style=for-the-badge&labelColor=FB8C00)

```bash
cp deploy/.env.example deploy/.env
```

`deploy/.env` is yours and stays out of Git. Open it in any text editor.

![3.2](https://img.shields.io/badge/3.2-Database_Password-555?style=for-the-badge&labelColor=FB8C00)

Generate one and paste it after `POSTGRES_PASSWORD=`:

```bash
openssl rand -hex 24
```

(Without `openssl`, `bun -e "console.log(require('node:crypto').randomBytes(24).toString('hex'))"` prints one.) Save it in your tracker.

![3.3](https://img.shields.io/badge/3.3-Mint_Your_Access_Key-555?style=for-the-badge&labelColor=FB8C00)

Your MCP server is an HTTP URL, so every request carries a key it checks. Keys are **named** and **scoped** — `write` can capture, `read` can only search — and the server stores only the key's **hash**, so a leaked `.env` reveals no key. Mint one:

```bash
bun server-portable/keygen.ts --name laptop --scope write
```

It prints two things once:

- the **key** — a 64-character string. Save it in your tracker as **MCP Access Key**. This is what goes in your Connection URL.
- the **line** — `laptop:write:<64 hex characters>`. Paste it after `MCP_ACCESS_KEYS=` in `deploy/.env`.

> [!IMPORTANT]
> The key cannot be recovered from the hash. If you lose it, mint another one and replace the line. Several keys are separated by commas — mint a `read` one later for anything that only searches, or a client whose URL might end up in a log.

Then mint one more, the MCP server's own **forward key**. The server at `/mcp` hands every tool call to the brain's core with your key beside this one; the forward key calls no tool on its own, and the stack refuses to start without it:

```bash
bun server-portable/keygen.ts --name mcp-forwarder --scope forward
```

Add its **line** to `MCP_ACCESS_KEYS` after a comma (`laptop:write:…,mcp-forwarder:forward:…`), and paste its **key** after `OB1_FORWARDER_KEY=` in `deploy/.env`. Save it in your tracker too.

![3.4](https://img.shields.io/badge/3.4-Say_the_Models_Are_Local-555?style=for-the-badge&labelColor=FB8C00)

The shipped defaults run the models on your machine: `qwen3-embedding:4b` turns each thought into a vector, `qwen2.5:7b` tags it. Nothing to install — the stack downloads them on first start. One line tells the server so; add it to `deploy/.env` on a line of its own (the example carries it commented, with a note after it):

```text
OB1_LLM_LOCAL=1
```

Why it matters: by default the server refuses to send a thought's text to any endpoint it hasn't been told is local — a thought captured without this line lands with no vector and a reply saying why. The line is the declaration.

> [!NOTE]
> **On a Mac**, the containers run in a small VM with no GPU, so the 7 GB of models load slowly there. [`SETUP.md`](../SETUP.md), "On macOS, install Ollama natively instead", is faster and lighter: install Ollama on the Mac itself, set `OB1_LLM_BASE_URL=http://host.containers.internal:11434/v1` in `deploy/.env` (Option B in the example; with Docker Desktop the host's name is `host.docker.internal`), keep `OB1_LLM_LOCAL=1`, and leave `--profile local-models` off the Step 4 command.

<details>
<summary>☁️ <strong>Prefer hosted models instead? (OpenRouter)</strong></summary>

Skip 3.4's line and set these six in `deploy/.env` instead (the first five sit together under "Option C", the last under "What may leave the box"):

```text
OB1_LLM_BASE_URL=https://openrouter.ai/api/v1
OPENROUTER_API_KEY=sk-or-v1-your-key
OB1_EMBEDDING_MODEL=openai/text-embedding-3-small
OB1_EMBEDDING_DIM=1536
OB1_METADATA_MODEL=openai/gpt-4o-mini
OB1_EGRESS_POLICY=allow
```

Get the key at [openrouter.ai/keys](https://openrouter.ai/keys) (create one named `open-brain`, add $5 in credits) and save it in your tracker. Set all of them, not the key alone: the URL says where to send the calls, the models change as a pair with it, and the last line opens the gate — by default the server refuses to send a thought's text anywhere it hasn't been told is local, so without it every capture would land with no vector and a reply saying why. In Step 4, leave off the `--profile local-models` part. With `allow` set, every captured thought's text leaves your machine for OpenRouter — fine for most notes, not for anything you'd call sensitive ([`SETUP.md`](../SETUP.md), "What may leave the box", has the finer-grained terms).

</details>

✅ **Done when:** `deploy/.env` has `POSTGRES_PASSWORD`, `MCP_ACCESS_KEYS` (both lines), `OB1_FORWARDER_KEY` and `OB1_LLM_LOCAL=1` (or the six OpenRouter lines) filled in, and your tracker has the key.

---

![Step 4](https://img.shields.io/badge/Step_4-Bring_It_Up-43A047?style=for-the-badge)

From the `OB1` folder:

```bash
bun --no-env-file deploy/instance.ts check -f deploy/compose.yaml --profile local-models &&
  podman compose -f deploy/compose.yaml --profile local-models up --build
```

(The check says whether each host port is free and the env file this brain's own; `up` runs only when it passes — `deploy/README.md`, step 2. Docker: `docker compose …`. The profile adds the two model containers; with hosted models, leave `--profile local-models` off. `--build` builds the server image from your checkout, so a later `git pull` takes effect on the next start with it.)

Nine containers start in order (seven with hosted models — no Ollama and no pull): Postgres with pgvector, a one-shot job that applies the schema and exits, the models' runtime and a one-shot job that pulls the two models, then the REST core (internal unless you turn it on: `deploy/README.md`, "The REST core"), the MCP server at `/mcp`, which hands every tool call to the REST core, the operator GUI at `/dashboard`, and the proxy in front of them with the forwarder that publishes its port. The first run downloads the images and about 7 GB of models (SETUP.md has the sizes), so give it a while; every later start is seconds.

The server checks its own configuration before it serves anything. Watch for two lines from `api`, the REST core:

```text
preflight OK
Started server
```

If instead it prints `preflight FAILED` and stops, read the row it names — it says which setting is wrong and how to fix it. Fix `deploy/.env`, then run the same command again.

Leave this terminal running and open a second one for the next steps. (To run it in the background instead, add `-d`; `podman compose -f deploy/compose.yaml logs -f api` shows the REST core's log.)

✅ **Done when:** the log shows `preflight OK` and `Started server`, with no `!  provider endpoint` row above them — or, if there is one (nothing answered at the model endpoint yet, so the server started degraded, capturing without vectors), a later `provider: … answers again` line, which needs no restart (or no line at all, if it came up before the server's own first probe — then a keyed `/health`, Step 5, says `"status":"answering"` under `provider`; with `-d`, `logs -f api mcp` shows both servers' lines) — and the `ollama-pull` container has exited — `podman compose -f deploy/compose.yaml ps -a` shows it `Exited (0)`. The server does not wait for the pull, so a capture before that fails on a model that is not there yet.

---

![Step 5](https://img.shields.io/badge/Step_5-Verify-00897B?style=for-the-badge)

In the second terminal, from the `OB1` folder, with your access key:

🟩 **Mac/Linux:**

```bash
OB1_SMOKE_KEY=your-access-key ./deploy/smoke.sh
```

🟦 **Windows** — in **Git Bash**, `cd` to the folder and run the same line (the script needs `python3`, from Step 1.3).

Every check should pass: the server answers, the key is enforced, the database is reachable and the tool list is the full set. The script is read-only — it captures nothing — so the models get their first real test in Step 8. Then look at what you built:

```bash
curl -H "x-brain-key: your-access-key" http://127.0.0.1:8000/health
```

The JSON names the server's version, the migration it is at, the store and the embedding model — `brain_info`, the same record your AI can ask for. A key the server does not know gets a bare `ok` instead, so a plain `ok` here means the key is wrong.

✅ **Done when:** `smoke.sh` reports every check passed.

---

![Step 6](https://img.shields.io/badge/Step_6-Your_URLs-1E88E5?style=for-the-badge)

Your **MCP Server URL** is:

```text
http://127.0.0.1:8000/mcp
```

and your **MCP Connection URL** adds the key — save both in your tracker:

```text
http://127.0.0.1:8000/mcp?key=your-access-key
```

That URL works from this machine and nowhere else, on purpose: the port in front of the stack's proxy is the only one it publishes by default, with the server at `/mcp` on it, and it listens on your machine's loopback address. (A client set up before the proxy, at `http://127.0.0.1:8000/?key=…`, stopped working at v2.0.0; [`deploy/README.md`](../deploy/README.md), "Moving a client to /mcp", says how to move it.) Clients that run on this machine — Claude Code, Cursor, Codex — take it as is. Skip to Step 7 for those.

<details>
<summary>🌐 <strong>6.1 — Reaching it from Claude Desktop, claude.ai or ChatGPT</strong> (click to expand)</summary>

Those connectors dial your server from the vendor's side, so they need a public **HTTPS** URL. A tunnel gives you one in a minute without opening any port on your router:

```bash
# Cloudflare's quick tunnel (install: brew install cloudflared, or cloudflare.com/…/downloads)
cloudflared tunnel --url http://127.0.0.1:8000
```

It prints a `https://….trycloudflare.com` URL. That plus `/mcp?key=your-access-key` is your **Public HTTPS URL** — save it. The quick tunnel changes its name each time it starts, so for something permanent use a named Cloudflare tunnel, [Tailscale Funnel](https://tailscale.com/kb/1223/funnel) (`tailscale funnel 8000`), or a reverse proxy such as caddy on a machine you own; all of them dial `127.0.0.1:8000` themselves, and the proxy keeps listening on the loopback ([`deploy/README.md`](../deploy/README.md), "What is reachable from where"). claude.ai connects only to a name with a public IPv4 (`A`) address, and refuses one that resolves to a private or CGNAT address ([its troubleshooting page](https://claude.com/docs/connectors/building/troubleshooting#hostname-resolves-to-a-private-ip)). So `tailscale serve`, which publishes only on your tailnet, never works for it; Funnel does.

Each of these tunnels works with a key in the URL, the quick one included. OAuth sign-in is different. The optional `auth` profile ([`deploy/README.md`](../deploy/README.md), "Authorization server") binds everything it issues to one origin, set as `OB1_PUBLIC_ORIGIN`. So it needs a name that stays put: a named Cloudflare tunnel, Tailscale Funnel, or your own domain. The quick tunnel, whose name changes on each start, stays key-only. The tunnel must also pass on the `Host` a client sends, because the server advertises OAuth only at its origin's name. Funnel and a named Cloudflare tunnel do so by default, so don't override it (cloudflared's `httpHostHeader`, say). Once the profile is on, `./deploy/smoke.sh https://<your-origin>/mcp your-access-key` checks it (its check 2).

A tunnel must also carry a long-lived event stream. The brain keeps one open for each connected client that asks for one, as Claude Code does, so that a client lists its tools again when the brain's MCP server restarts (after an upgrade, or when you enable a plugin). Cloudflare's documentation says its quick tunnel does not carry event streams. Measured here with a test client, a quick tunnel carried four for under a minute each, and held one for 50 minutes before it ended for a cause not shown; a real client was not run through one, and the other tunnels were not measured. If a tunnel cuts the stream, the client opens it again: your tool calls are separate requests, and only a changed tool list may arrive late. [`SETUP.md`](../SETUP.md), "Connect a client", has the figures.

> [!WARNING]
> Anyone with that URL and your key can read and write your brain. Give the URL a `read`-scoped key where you can (Step 3.3), keep the tunnel running only while you use it, and rotate the key by replacing its line in `deploy/.env` and running Step 4's command again with `-d`: that recreates the REST core, which reads the keys (a `restart` keeps the old ones). The MCP server asks the REST core about each key, so it needs no restart for a key that is new, removed or rotated. A key whose scope you change is the one case: a client already connected keeps the tool list it had until the MCP server is recreated (`deploy/README.md`, "A caller renamed, or one whose scope changed").

</details>

✅ **Done when:** Your tracker has the **MCP Connection URL** — and the **Public HTTPS URL**, if you'll connect a hosted client.

---

![Step 7](https://img.shields.io/badge/Step_7-Connect_to_Your_AI-5C6BC0?style=for-the-badge)

Every client below is pointed at a URL: no config file that spawns a process, no local bridge unless your client can speak only stdio. [Remote MCP Connection](../primitives/remote-mcp/) has each client's steps in one place, with which tools each key's scope shows and troubleshooting. Pick yours:

<details>
<summary>🤖 <strong>7.1 — Claude Desktop</strong></summary>

> [!NOTE]
> These steps are for Anthropic's official Claude Desktop app on macOS and Windows. Linux/community ports vary and aren't officially covered by this Connectors UI flow. No JSON config files. No Node.js. No terminal. This is the simplest connection method — and it needs the **Public HTTPS URL** from Step 6.1, since the connector dials from Anthropic's side.

1. Open Claude Desktop → **Settings** → **Connectors**
2. Click **Add custom connector**
3. Name: `Daemonic Brain`
4. Remote MCP server URL: paste your **Public HTTPS URL** (the one ending in `?key=your-access-key`)
5. Click **Add**

That's it. Start a new conversation, and Claude will have access to your Daemonic Brain tools. You can enable or disable it per conversation via the "+" button → Connectors. The same connector works at claude.ai.

</details>

<details>
<summary>🤖 <strong>7.2 — ChatGPT</strong></summary>

> [!WARNING]
> Requires a paid ChatGPT plan (Plus, Pro, Business, Enterprise, or Edu). Works on the web at [chatgpt.com](https://chatgpt.com) only — not available on mobile — and needs the **Public HTTPS URL** from Step 6.1.
>
> ChatGPT's custom MCP support is still beta, plan-sensitive, and sometimes model-sensitive. As of May 2026, OpenAI's docs list Developer Mode for Plus, Pro, Business, Enterprise, and Edu, while workspace app publishing and action controls are documented mainly for Business, Enterprise, and Edu. In practice, some Pro model variants expose fewer custom tools than thinking models.

**Enable Developer Mode (one-time setup):**

1. Go to [chatgpt.com](https://chatgpt.com) → click your profile icon → **Settings**
2. Navigate to **Apps & Connectors** → **Advanced settings**
3. Toggle **Developer mode** ON

> [!CAUTION]
> Enabling Developer Mode disables ChatGPT's built-in Memory feature. Yes, that's ironic for a brain tool. Your brain replaces that functionality anyway — and it works across every AI, not just ChatGPT.

**Add the connector:**

1. In Settings → **Apps & Connectors**, click **Create**
2. Name: `Daemonic Brain`
3. Description: `Personal knowledge base with semantic search` (or whatever you want — this is just for your reference)
4. MCP endpoint URL: paste your **Public HTTPS URL** (the one ending in `?key=your-access-key`)
5. Authentication: select **No Authentication** (your access key is embedded in the URL)
6. Click **Create**

> [!TIP]
> ChatGPT is less intuitive than Claude at picking the right MCP tool automatically. If it doesn't use your brain on its own, be explicit: "Use the Daemonic Brain search_thoughts tool to find my notes about project planning." After it gets the pattern once or twice in a conversation, it usually picks up the habit.
>
> If ChatGPT says a Daemonic Brain tool is unavailable and the MCP server's log (`podman compose -f deploy/compose.yaml logs mcp api`) shows no request arriving, the connector did not reach your server. Refresh or recreate the ChatGPT app, start a fresh chat, select the Daemonic Brain app in Developer Mode, and try a thinking model. On restricted Pro sessions, expect read tools, especially `search` and `fetch`, to be more reliable than the write tool (`capture_thought`).

</details>

<details>
<summary>🤖 <strong>7.3 — Claude Code</strong></summary>

One command, at user scope so every project sees it:

```bash
claude mcp add --transport http --scope user open-brain \
  http://127.0.0.1:8000/mcp \
  --header "x-brain-key: your-access-key"
```

</details>

<details>
<summary>🤖 <strong>7.4 — OpenAI Codex</strong></summary>

Codex uses `mcp-remote` to bridge to remote MCP servers. Add the following to your `~/.codex/config.toml`:

```toml
[mcp_servers.open-brain]
command = "npx"
args = [
  "-y",
  "mcp-remote",
  "http://127.0.0.1:8000/mcp?key=your-access-key"
]
startup_timeout_sec = 30
```

> [!CAUTION]
> The `startup_timeout_sec = 30` line is required. Without it, Codex times out after 10 seconds while `npx` fetches `mcp-remote` on first use. If you see `MCP client for open-brain timed out after 10 seconds`, add or increase this value.

Restart Codex and the Daemonic Brain tools should be available immediately.

</details>

<details>
<summary>🤖 <strong>7.5 — Other Clients (Cursor, VS Code Copilot, Windsurf)</strong></summary>

Every MCP client handles remote servers slightly differently. The server accepts your access key two ways — pick whichever your client supports. Cursor takes Option A in its `~/.cursor/mcp.json` `url` field; do not bridge it.

**Option A: URL with key (easiest).** If your client has a field for a remote MCP server URL, paste the full MCP Connection URL including `?key=your-access-key`. This works for any client that supports remote MCP without requiring headers.

**Option B: supergateway bridge (recommended).** If your client only supports local stdio servers (configured via a JSON config file), use `supergateway` to bridge to the remote server. This requires Node.js installed.

```json
{
  "mcpServers": {
    "open-brain": {
      "command": "npx",
      "args": [
        "-y",
        "supergateway",
        "--streamableHttp",
        "http://127.0.0.1:8000/mcp?key=your-access-key"
      ]
    }
  }
}
```

**Option C: mcp-remote bridge (alternative).** `mcp-remote` also works. Set a generous startup timeout (30+ seconds) in clients that support it — `npx` fetches the bridge on first use — and pass the key in the URL, the simplest form and the one every `mcp-remote` version sends on each request. The server never answers a request that carries a key with the OAuth challenge. A stack with the `auth` profile on does answer a keyless request at its public `/mcp` with the challenge, which starts a sign-in in the bridge.

```json
{
  "mcpServers": {
    "open-brain": {
      "command": "npx",
      "args": [
        "-y",
        "mcp-remote",
        "http://127.0.0.1:8000/mcp?key=your-access-key"
      ]
    }
  }
}
```

> [!NOTE]
> The bridge is a process on your machine, but it is only a bridge: the server it reaches is still the stack's `/mcp` from Step 4, by its URL.

</details>

✅ **Done when:** You can start a conversation in your AI client and it has access to Daemonic Brain tools: every tool for a write key (`search_thoughts`, `list_thoughts`, `thought_stats`, `capture_thought`, `update_thought`, `delete_thought` and more), the tools that read for a read key. `server-portable/tools.ts` lists each tool with the scope that unlocks it, and a plugin's tools follow the same rule. Two of the core tools, `search` and `fetch`, are ChatGPT-shaped compatibility tools that a read key and a write key both see.

---

![Step 8](https://img.shields.io/badge/Step_8-Use_It-8E24AA?style=for-the-badge)

Ask your AI naturally. It picks the right tool automatically:

| Prompt | Tool Used |
| ------ | --------- |
| "Save this: decided to move the launch to March 15 because of the QA blockers" | 🔖 Capture thought |
| "Remember that Marcus wants to move to the platform team" | 🔖 Capture thought |
| "What did I capture about career changes?" | 🔗 Semantic search |
| "What did I capture this week?" | 🔗 Browse recent |
| "How many thoughts do I have?" | 🔗 Stats overview |
| "Find my notes about the API redesign" | 🔗 Semantic search |
| "Show me my recent ideas" | 🔗 Browse + filter |
| "Who do I mention most?" | 🔗 Stats |

Start by capturing a test thought. In your connected AI, say:

```text
Remember this: Sarah mentioned she's thinking about leaving her job to start a consulting business
```

Wait a few seconds — the first capture after a start loads the models into memory, so it takes longer than the rest. Your AI should confirm the capture and show you the extracted metadata (type, topics, people, action items). Then ask "How many thoughts do I have?" — the stats tool counts the row you just wrote.

Now try searching:

```text
What did I capture about Sarah?
```

Your AI should retrieve the thought you just saved.

> [!TIP]
> The capture tool works from any MCP-connected AI — Claude Desktop, ChatGPT, Claude Code, Cursor. Wherever you're working, you can save a thought without switching apps.

✅ **Done when:** You've captured a test thought and successfully searched for it.

---

<details>
<summary>❓ <strong>Troubleshooting</strong></summary>

> [!TIP]
> The servers' logs are the first place to look, whatever the symptom: `podman compose -f deploy/compose.yaml logs mcp api` — the MCP server at `/mcp`, which logs every request, and the REST core behind it, which does the work. A refused request and a failed capture say why there; a misconfiguration says so in `logs api` (preflight).

**❌ `preflight FAILED` and the server stops**

Read the row it names. Each row is one setting — the database, the access keys, the model endpoint, the vector width — and the message says what to change in `deploy/.env`. A `provider endpoint` row saying `ollama` does not resolve means you left off `--profile local-models` without naming another provider; its hint lists the ways out.

**❌ Starting over**

A retry after a half-finished attempt: `podman compose -f deploy/compose.yaml down -v` removes the containers and both volumes — the database (every thought in it) and the pulled models, which download again (about 7 GB). To keep the models, run `podman compose -f deploy/compose.yaml down` and then remove the database volume alone (`podman volume ls` names it, `<project>_pgdata`; `podman volume rm` removes it). Step 4 then builds a fresh brain. Keep `deploy/.env`.

**❌ Port 8000 is already in use**

Something on your machine holds it. Set `SERVER_PORT=8001` (any free port) in `deploy/.env`, run Step 4's command again (with `-d`; a `restart` keeps the old port), and use that port in every URL — `smoke.sh` follows it.

**❌ Claude Desktop or ChatGPT tools don't appear**

Those connectors dial from the vendor's side: they need the Public HTTPS URL from Step 6.1, and the tunnel must be running. With the URL right, make sure the connector is enabled for your conversation — click the "+" button at the bottom of the chat, then Connectors, and check that Daemonic Brain is toggled on. If it was added but tools still don't show, remove and re-add it with the same URL.

**❌ ChatGPT doesn't use the Daemonic Brain tools**

First, confirm Developer Mode is enabled (Settings → Apps & Connectors → Advanced settings). Without it, ChatGPT only exposes limited MCP functionality that won't cover Daemonic Brain's full toolset. Next, check that the connector is active for your current conversation — look for it in the tools/apps panel. If it's connected but ChatGPT ignores it, be direct: "Use the Daemonic Brain search_thoughts tool to search for [topic]."

**❌ ChatGPT says a Daemonic Brain tool is unavailable**

Check the MCP server's log (`podman compose -f deploy/compose.yaml logs mcp api`). If no request appears when ChatGPT fails, your server is not the problem — ChatGPT did not expose that tool to the current chat. Refresh or recreate the ChatGPT app so it pulls updated tool metadata, start a fresh chat, and try a thinking model. On Pro, the read-only `search`/`fetch` compatibility tools may work where `capture_thought` is hidden or blocked because full MCP/write access is plan-dependent.

**❌ Getting 401 errors**

The key in your URL or header is not one whose hash is in `MCP_ACCESS_KEYS`. The URL carries the **key**; `deploy/.env` holds the **line** with its hash — check you didn't paste the line into the URL. If you're using the header approach (Claude Code), the header is `x-brain-key` (lowercase, with the dash). A changed `deploy/.env` takes effect when Step 4's command runs again (with `-d`), which recreates the containers that read it; a `restart` keeps the old values.

**❌ A capture, search or edit says "Refused: … the embedding provider … answered 401" (`EMBEDDING_PROVIDER_ERROR`)**

That 401 is not your brain key: the brain's own **model provider** refused the brain's call. The refusal names what to check (its `check` field lists the settings): for a 401 or 403 the provider key (`OB1_LLM_API_KEY`, or `OPENROUTER_API_KEY`); for a 402 that key's account credit; for a 404 the embedding model (`OB1_EMBEDDING_MODEL`, and for Ollama whether it is pulled); for a 400, 413 or 422 the model or its width (`OB1_EMBEDDING_MODEL`, `OB1_EMBEDDING_DIM`), or the text itself; for a redirect, `OB1_LLM_BASE_URL`, set where it points. The REST core's log has the provider's own words (`podman compose -f deploy/compose.yaml logs api`). Nothing was saved; mend `deploy/.env`, run Step 4's command again (with `-d`), and send it again. The session hook keeps a summary refused this way and sends it once the provider takes it (SMD-2892).

**❌ The capture landed but says it has no vector**

`OB1_LLM_LOCAL=1` is missing from `deploy/.env` (Step 3.4) — or, with the OpenRouter lines, `OB1_EGRESS_POLICY=allow` is: the server refused to send the text to a model endpoint it wasn't told is local or allowed. Add the line and run Step 4's command again (with `-d`; a `restart` keeps the old values): the server then gives such thoughts their vector by itself, up to 8 a minute per server (`brain_info`'s `Vectors` row counts down the ones that wait) — or capture the thought again, which gives it one at once. (Thousands of rows at once of such rows is `db/reembed.ts`'s job, which needs the database published to the host: `db/README.md`, "Re-embedding", and `deploy/README.md`, "What is reachable from where".)

If the note says the embedding provider at some address **was unavailable**, the model endpoint didn't answer — the stack's `ollama` container is stopped, an Ollama on the host isn't running, or a hosted provider is down. The thought is saved and keyword search finds it. Bring the provider back — run Step 4's command again (with `-d`) for the stack's own `ollama`, or `ollama serve` for one on the host — and the server gives the thought its vector by itself, up to 8 a minute per server (one that waited through a long outage may take some minutes more); `brain_info`'s `Vectors` row says how many still wait.

**❌ Search returns no results**

Make sure you've captured at least one thought first (see Step 8). Try asking the AI to "search with threshold 0.3" for a wider net. If that still returns nothing, check the REST core's log for a model error (`podman compose -f deploy/compose.yaml logs mcp api`).

**❌ Tools work but responses are slow**

The first capture or search after a start loads the models into memory — seconds once, then fast. A machine without a GPU embeds slowly under load; hosted models (the OpenRouter option in Step 3) are the way out on a small laptop.

**❌ Capture tool saves but metadata is wrong**

The metadata extraction is best-effort — the LLM is making its best guess with limited context. The embedding is what powers semantic search, and that works regardless of how the metadata gets classified. If you consistently want a specific classification, use the capture templates from the prompt kit to give the LLM clearer signals.

</details>

<details>
<summary>🔍 <strong>How It Works Under the Hood</strong></summary>

**When you capture from any AI via MCP:** your AI client sends the text to the `capture_thought` tool → the MCP server at `/mcp` hands the call to the REST core → the REST core asks the embedding model for a vector of its meaning (1024 numbers, with the local default) AND asks the chat model for metadata, in parallel → both get stored as a single row in Postgres, in one statement → confirmation returned to your AI.

**When you search your brain:** your AI client sends the query to the MCP server → the REST core behind it embeds your question → Postgres (pgvector) matches it against every stored thought by vector similarity → results come back ranked by meaning, not keywords.

The embedding is what makes retrieval powerful. "Sarah's thinking about leaving" and "What did I note about career changes?" match semantically even though they share zero keywords. The metadata is a bonus layer for structured filtering on top.

**Where it all lives:** one Postgres database in a container volume on your machine. `podman compose -f deploy/compose.yaml exec -T postgres pg_dump -U postgres openbrain > brain.sql` is a full backup; [`deploy/README.md`](../deploy/README.md) has the rest.

### Swapping Models Later

The models are two lines in `deploy/.env` — `OB1_EMBEDDING_MODEL` and `OB1_METADATA_MODEL` — and [`SETUP.md`](../SETUP.md) says how the defaults were chosen and what a change costs. The embedding model and its width (`OB1_EMBEDDING_DIM`) change as a pair, and a brain with thoughts in it needs a re-embed pass (`db/reembed.ts`) afterwards, since a vector from one model means nothing to another.

</details>

<details>
<summary>➕ <strong>Optional: Add Capture Sources</strong></summary>

Your MCP server handles both reading and writing. But if you want a quick-capture channel outside your AI tools:

- **[Slack Capture](../integrations/slack-capture/)** — Type thoughts in a Slack channel, automatically embedded and stored
- **[Telegram Capture](../integrations/telegram-capture/)** — Message a bot, get a thought
- More integrations in [`/integrations`](../integrations/)

Each one is a small server of its own that runs beside the stack — [Run a Vendored Server](../primitives/deploy-remote-mcp/) is the pattern.

</details>

<details>
<summary>🎉 <strong>What You Just Built — And What You Can Build Next</strong></summary>

You just used three free tools, one command and one settings file to build a personal knowledge system with semantic search, an open write protocol, and an open read protocol — on your own machine, with the models on your own machine. No CS degree. No account with anyone. No monthly SaaS fee.

Here's the thing worth noticing: every piece of it is ordinary infrastructure you can read. The schema is `db/migrations/`. The MCP server is `mcp-server/`, and the REST core it calls is `server-portable/`. The models are two names in a settings file. Want to add a new capture source? [`primitives/deploy-remote-mcp/`](../primitives/deploy-remote-mcp/) is the shape, and the [integrations](../integrations/) are worked examples. Want to add a field to your thoughts? [`db/README.md`](../db/README.md) explains the migrations. Want to share your brain with someone? Give them a key of their own: [SETUP.md](../SETUP.md#giving-someone-else-access) says what each scope lets them see and do.

You just built AI infrastructure using AI. That pattern doesn't stop here.

Got stuck or want to share what you've built? Join the [Open Brain Discord](https://discord.gg/Cgh9WJEkeG) — there's a `#help` channel for troubleshooting and a `#show-and-tell` channel for showing off.

</details>

---

## ➡️ Your Next Step

Your brain is live. Now make it work for you. The **[Companion Prompts](02-companion-prompts.md)** cover the full lifecycle from here:

- ✅ **Memory Migration** — Pull everything your AI already knows about you into your brain so every tool starts with context instead of zero
- ✅ **Second Brain Migration** — Bring your existing notes from Notion, Obsidian, or any other system into your brain without starting over
- ✅ **Daemonic Brain Spark** — Personalized use case discovery based on your actual workflow, not generic examples
- ✅ **Quick Capture Templates** — Five patterns optimized for clean metadata extraction so your brain tags and retrieves accurately
- ✅ **The Weekly Review** — A Friday ritual that surfaces themes, forgotten action items, and connections you missed

Start with the Memory Migration. If you have an existing second brain, run the Second Brain Migration next. Then use the Spark to figure out what to capture going forward. The templates build the daily habit. The weekly review closes the loop.

### Then start importing your data

The companion prompts pull out what your AI already knows. **Recipes** go further — they connect directly to your existing services and bulk-import real data.

| Recipe | What It Does | Time |
| ------ | ------------ | ---- |
| [Email History Import](../recipes/email-history-import/) | Pull your Gmail archive into searchable thoughts | 30 min |
| [ChatGPT Conversation Import](../recipes/chatgpt-conversation-import/) | Ingest your full ChatGPT data export | 30 min |

Browse all recipes in [`/recipes`](../recipes/).

---

*Daemonic Brain grew out of [Open Brain](https://github.com/NateBJones-Projects/OB1), created by Nate B. Jones; this guide is Daemonic Brain's, for the stack in [`SETUP.md`](../SETUP.md).*
