# Slack Capture Integration

## What It Does

Adds Slack as a quick-capture interface for your brain. Type a thought in a Slack channel, it gets automatically embedded, classified, and stored — with a threaded confirmation reply showing how your message was categorized.

> **In Daemonic Brain (SMD-3216):** the sample is a client of the brain's REST core: it sends each message to `capture_thought` through the repository's REST client (`rest-client/`) under a brain access key of its own, and the brain embeds, tags and stores it as it does any capture, at whatever model and width it runs. Its thoughts are that key's in the audit. Until SMD-3216 it wrote Postgres through the SQL shim, which retired; it embedded at 1536 itself. SMD-2101 will make it a plugin of the brain.

## Prerequisites

- A working Daemonic Brain setup (the [Getting Started guide](../../docs/01-getting-started.md)), its REST core reachable at `/api` (`deploy/compose.api-public.yaml` named on the stack's `up`; [deploy/README.md](../../deploy/README.md), "The REST core and its opt-in `/api`"), and [Bun](https://bun.sh) 1.4+ with a checkout of this repository
- A brain access key for the bot: `capture` scope is enough (Step 3)
- A Slack workspace (free tier works)

## Cost

Slack is free. The brain embeds and tags each message as it does any capture, on its own model provider: the cost is your brain's, a few cents a month for 20 thoughts a day on a hosted provider, nothing on a local one.

---

## Credential Tracker

Copy this block into a text editor and fill it in as you go.

```text
SLACK CAPTURE -- CREDENTIAL TRACKER
--------------------------------------

FROM YOUR DAEMONIC BRAIN SETUP
  Brain URL (its /api):  ____________
  Bot's brain key:       ____________

SLACK WORKSPACE INFO
  Workspace name/URL:    ____________

GENERATED DURING SETUP
  Channel name:          ____________
  Channel ID (Step 1):   C____________
  Bot OAuth Token:       xoxb-____________
  Capture URL:           https://____________  (the HTTPS proxy or tunnel in front of the server)

--------------------------------------
```

---

## Step 1: Create Your Slack Capture Channel

1. If you don't have a Slack workspace, create one at slack.com (free tier works)
2. Click the **+** next to Channels → **Create new channel**
3. Name it "capture" (or brain, inbox, whatever feels natural)
4. Make it **Private** (recommended — this is personal)
5. Get the Channel ID: right-click channel → View channel details → scroll to bottom (starts with C)
6. Save the Channel ID — you'll need it in Step 3

---

## Step 2: Create the Slack App

This is the bridge between Slack and your database.

### Create the App

1. Go to api.slack.com/apps → **Create New App** → **From scratch**
2. App Name: "Daemonic Brain", select your workspace
3. Click **Create App**

### Set Permissions

1. Left sidebar → **OAuth & Permissions**
2. Scroll to **Scopes → Bot Token Scopes**
3. Add: `channels:history`, `groups:history`, `chat:write`
4. Scroll up → **Install to Workspace** → Allow
5. Copy the **Bot User OAuth Token** (starts with `xoxb-`) — save it for Step 3

### Add App to Channel

In Slack, open your capture channel and type: `/invite @Daemonic Brain`

> Don't set up Event Subscriptions yet — you need the Capture URL first (Step 3).

---

## Step 3: Run the Capture Server

This is the brains of the operation. One HTTP server receives messages from Slack, captures each through the brain's REST core, which embeds, tags and stores it, and replies with a confirmation. It runs under [Bun](https://bun.sh) from a checkout of this repository — one HTTP process, as every server here is ([Run a Vendored Server](../../primitives/deploy-remote-mcp/) walks the same steps).

> **New to the terminal?** The "terminal" is the text-based command line on your computer. On Mac, open the app called **Terminal** (search for it in Spotlight). On Windows, open **PowerShell**. Everything below gets typed there, not in your browser.

### Verify Bun

```bash
bun --version
```

If that fails, install it from [bun.sh](https://bun.sh) first.

### Save the Server File

Create `integrations/slack-capture/index.ts` in your checkout of this repository — it imports the repository's REST client by relative path, so it lives in the tree — with the contents below:

```typescript
import { createRestClient } from "../../rest-client/index.ts"; // the brain's REST core
import { listenOn } from "../_shared/auth.ts"; // OB1_LISTEN_HOST: one IP address to listen on, every address unset

const BRAIN_URL = process.env.BRAIN_URL!; // the brain's REST core, https://<brain-host>/api
const BRAIN_KEY = process.env.BRAIN_KEY!; // the bot's own brain key: capture scope is enough
const SLACK_BOT_TOKEN = process.env.SLACK_BOT_TOKEN!;
const SLACK_CAPTURE_CHANNEL = process.env.SLACK_CAPTURE_CHANNEL!;

const brain = createRestClient({ baseUrl: BRAIN_URL, timeoutMs: 60_000 });

async function replyInSlack(channel: string, threadTs: string, text: string): Promise<void> {
  const r = await fetch("https://slack.com/api/chat.postMessage", {
    method: "POST",
    headers: { "Authorization": `Bearer ${SLACK_BOT_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({ channel, thread_ts: threadTs, text }),
  });
  const d = await r.json().catch(() => ({ ok: false, error: `HTTP ${r.status}` }));
  if (!d.ok) console.error(`chat.postMessage: ${d.error}`);
}

// Text from the extractor, as Slack shows it: `&`, `<` and `>` escaped, so a tag of `<!here>` notifies no one.
const plain = (s: unknown) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

async function handler(req: Request): Promise<Response> {
  try {
    // Slack sends an event again when it heard nothing within 3 seconds: the first delivery is the one captured.
    if (req.headers.get("x-slack-retry-num")) return new Response("ok", { status: 200 });
    const body = await req.json();
    if (body.type === "url_verification") {
      return new Response(JSON.stringify({ challenge: body.challenge }), {
        headers: { "Content-Type": "application/json" },
      });
    }
    const event = body.event;
    if (!event || event.type !== "message" || event.subtype || event.bot_id
        || event.channel !== SLACK_CAPTURE_CHANNEL) {
      return new Response("ok", { status: 200 });
    }
    const messageText: string = event.text;
    const channel: string = event.channel;
    const messageTs: string = event.ts;
    if (!messageText || messageText.trim() === "") return new Response("ok", { status: 200 });

    // The brain embeds and tags the text, and a text it already holds comes back as that thought, not a second.
    // The words are whoever posted in the channel, so the thought declares `ingested` trust (SMD-1724).
    let a;
    try {
      a = await brain.call("capture_thought", {
        content: messageText,
        source: "slack",
        trust: "ingested",
        metadata: { slack_ts: messageTs },
      }, { key: BRAIN_KEY });
    } catch (err) {
      // No answer: Slack's retries are not captured (above), so the message is said lost, to be sent again.
      console.error("capture_thought: the brain did not answer:", err);
      await replyInSlack(channel, messageTs, "Failed to capture: the brain did not answer. Send the message again.");
      return new Response("ok", { status: 200 });
    }

    if (!a.ok) {
      const { code, retryable } = (a.body ?? {}) as { code?: unknown; retryable?: unknown };
      const refusal = `HTTP ${a.status}${typeof code === "string" ? ` ${code}` : ""}`;
      console.error(`capture_thought: ${refusal}`);
      // A refusal a retry can clear (the brain busy) is said so, for the message to be sent again: Slack's retry isn't
      // captured. So is a 5xx with no word of the brain's on it, from something in front of the brain (a proxy's 502
      // or 504).
      const again = retryable === true || (retryable === undefined && a.status >= 500) ? ". Send the message again." : "";
      await replyInSlack(channel, messageTs, `Failed to capture: ${refusal}${again}`);
      return new Response("ok", { status: 200 });
    }

    const captured = (a.body ?? {}) as { id?: unknown; existed?: unknown; tags?: Record<string, unknown> };
    // An answer that names no thought (an empty 200 from a proxy) says nothing of the capture.
    if (typeof captured.id !== "string") {
      await replyInSlack(channel, messageTs, "Failed to capture: the brain's answer named no thought. Send the message again.");
      return new Response("ok", { status: 200 });
    }
    // The extractor's tags come back to a key that can read; a capture-only key is told the capture landed. A text the
    // brain held already is that thought.
    const tags = captured.tags ?? {};
    const prefix = captured.existed === true ? "Already in the brain as" : "Captured as";
    let confirmation = `${prefix} *${typeof tags.type === "string" ? plain(tags.type) : "thought"}*`;
    if (Array.isArray(tags.topics) && tags.topics.length > 0)
      confirmation += ` - ${tags.topics.map(plain).join(", ")}`;
    if (Array.isArray(tags.people) && tags.people.length > 0)
      confirmation += `\nPeople: ${tags.people.map(plain).join(", ")}`;
    if (Array.isArray(tags.action_items) && tags.action_items.length > 0)
      confirmation += `\nAction items: ${tags.action_items.map(plain).join("; ")}`;

    await replyInSlack(channel, messageTs, confirmation);
    return new Response("ok", { status: 200 });
  } catch (err) {
    console.error(`Function error: ${(err as Error).name}: ${(err as Error).message}`);
    return new Response("error", { status: 500 });
  }
}

// Bun serves the default export on PORT (8000 unset), on OB1_LISTEN_HOST's address (every address unset).
export default { port: Number(process.env.PORT || 8000), ...listenOn(process.env.OB1_LISTEN_HOST), fetch: handler };
```

### Run It

Mint the bot a brain key of its own, on the machine that runs the brain, from its checkout, as [Getting Started](../../docs/01-getting-started.md) mints the stack's keys:

```bash
bun server-portable/keygen.ts --name slack-capture --scope capture   # a name no key has had
```

Keep the **key** for `BRAIN_KEY`. Add the **line** after a comma in `MCP_ACCESS_KEYS` in `deploy/.env`, then run the stack's `up -d` again, `compose.api-public.yaml` named with the rest: a `restart` keeps the old keys. A `capture` key can write a thought and read nothing; give it `write` instead if you want the confirmation to name the thought's type and topics, which the brain tells only a key that can read.

The values go in the server's environment, on the `bun` command. Install the REST client's packages once:

```bash
(cd rest-client && bun install --frozen-lockfile)
PORT=8789 \
BRAIN_URL='https://<brain-host>/api' \
BRAIN_KEY='<the bot key above>' \
SLACK_BOT_TOKEN='xoxb-your-slack-bot-token-here' \
SLACK_CAPTURE_CHANNEL='C0your-channel-id-here' \
bun --no-install integrations/slack-capture/index.ts
```

Replace the values with:
- Your brain's REST core: `https://<brain-host>/api` through your TLS proxy, or `http://127.0.0.1:8000/api` on the brain's own machine
- The bot's brain key
- Your Slack Bot OAuth Token from Step 2 above
- Your Slack Channel ID from Step 1 above

> **If you ever rotate the bot's brain key:** restart the server with the new value — it reads its environment once, at start. See the [FAQ on key rotation](../../docs/03-faq.md#api-key-rotation) for the full checklist.

### Put It Behind HTTPS

Slack calls this server from its side, so it needs an HTTPS URL that reaches port 8789 — the same TLS proxy or tunnel that fronts the compose stack ([Run a Vendored Server, Step 5](../../primitives/deploy-remote-mcp/README.md#step-5-put-it-behind-https)); with the proxy on this host, add `OB1_LISTEN_HOST=127.0.0.1` to the command above, so the server listens on the loopback alone. That URL is your **Capture URL**. The sample checks no Slack signature — anyone who learns the URL can post an event shaped like Slack's and store a thought — so keep the URL private, or add Slack's signing-secret check before exposing it for long.

Save this URL — you'll need it in Step 4.

---

## Step 4: Connect Slack to the Capture Server

1. Go to api.slack.com/apps → select your Daemonic Brain app
2. Left sidebar → **Event Subscriptions** → toggle **Enable Events ON**
3. Paste your Capture URL in the **Request URL** field
4. Wait for the green checkmark — Verified
5. Under **Subscribe to bot events**, add both: `message.channels` and `message.groups`
6. Click **Save Changes** (reinstall if prompted)

> **You need both events.** Slack treats public and private channels as separate entity types. Public channels fire `message.channels`, private channels fire `message.groups`. If you only add one, messages in the other channel type will silently fail — no error, just nothing happens. Add both so you're covered regardless of how your capture channel is configured.

---

## Step 5: Test It

Go to your capture channel in Slack and type:

```text
Sarah mentioned she's thinking about leaving her job to start a consulting business
```

Wait 5–10 seconds. You should see a threaded reply. Under a `capture` key, which reads nothing back:

```text
Captured as *thought*
```

Under a `write` key, the brain's tags too:

```text
Captured as *person_note* - career, consulting
People: Sarah
Action items: Check in with Sarah about consulting plans
```

Then find the thought from any MCP-connected AI, or with `list_thoughts` and `actor` set to the bot key's name: your message, with `metadata.source = 'slack'` and its `slack_ts`.

---

## Expected Outcome

Every message you post in your Slack capture channel is captured by the brain, which:
- Embeds it for semantic search, at the brain's own model and width
- Classifies it by type (observation, task, idea, reference, person_note)
- Tags it with topics, people, action items, and dates (where applicable)
- Stores it as a thought of the bot key's, of `ingested` trust

The server confirms each message with a threaded reply, naming the type and topics when the bot's key can read.

You can now search for these thoughts using any MCP-connected AI (Claude Desktop, ChatGPT, Claude Code, etc.) via the Daemonic Brain MCP server from the main guide.

---

## Troubleshooting

### Slack says "Request URL not verified"

The server isn't running, or the HTTPS URL doesn't reach its port. Check the terminal the `bun` command runs in, and the proxy or tunnel in front of it.

### Messages aren't triggering the function

Check Event Subscriptions — make sure both `message.channels` and `message.groups` are listed (public channels use the first, private channels use the second — you need both). Verify the app is invited to the channel. Confirm the channel ID in the server's environment matches the actual channel.

### Slack creates duplicate database entries

Slack retries webhook delivery if it doesn't get a response within 3 seconds. The server answers a retry (`X-Slack-Retry-Num`) without capturing it, and the brain keeps one thought for a text it already holds. If you're still seeing duplicates, make sure you're on the latest version of the code (see Step 3) and have restarted it.

### The server answers but nothing lands in the database

Read the server's output and the reply in Slack: `Failed to capture: the brain did not answer` means nothing answered at `BRAIN_URL` (send the message again once it does); `HTTP 401` means the brain doesn't know `BRAIN_KEY` (its line isn't in `MCP_ACCESS_KEYS`, or the stack wasn't brought `up -d` again); `HTTP 404` means `/api` is off or `BRAIN_URL` lacks its `/api`; `HTTP 503 BUSY … Send the message again` means the brain was busy, and a resend will land; `HTTP 502 …` or `HTTP 504 …`, each with `Send the message again`, means something in front of the brain (its proxy, a tunnel) answered for it; `HTTP 503 EMBEDDING_PROVIDER_ERROR` means the brain's own model provider refused the request — its key or model, which the brain's operator fixes at `OB1_LLM_BASE_URL`'s provider before a resend lands, or the text itself (too long, say), which no resend fixes; the brain's log says which. A thought the brain stored without its vector or tags is its model provider's or egress policy's matter, as for any capture.

### No confirmation reply in Slack

The bot token might be wrong, or `chat:write` scope wasn't added. Go to your Slack app → OAuth & Permissions and verify. If you added the scope after installing, you need to reinstall the app.

### Metadata extraction seems off

That's normal — the brain's extractor is making its best guess with limited context. The tags are a convenience layer on top of semantic search, not the primary retrieval mechanism. The embedding handles fuzzy matching regardless.

---

## What You Just Built

You now have a Slack channel that acts as a direct write path into your brain. Type anything — meeting notes, random ideas, observations, reminders — and it's automatically embedded, classified, and searchable from any AI tool connected to your MCP server.

This is one of many possible capture interfaces. Your Daemonic Brain MCP server also includes a `capture_thought` tool, which means any MCP-connected AI (Claude Desktop, ChatGPT, Claude Code, Cursor) can write directly to your brain without switching apps. Slack is just the dedicated inbox.

---

*Built by Nate B. Jones — part of the [Open Brain project](https://github.com/NateBJones-Projects/OB1)*
