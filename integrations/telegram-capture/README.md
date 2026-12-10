# Telegram Capture

<div align="center">

![Community Contribution](https://img.shields.io/badge/OB1_COMMUNITY-Approved_Contribution-2ea44f?style=for-the-badge&logo=github)

**Created by [@Reb-Elle-Art](https://github.com/Reb-Elle-Art)**

*Reviewed and merged by the Open Brain maintainer team — thank you for building the future of AI memory!*

</div>

> **Add Telegram as a quick-capture interface for your brain.** Send a message to your bot (DM or a private group) and it's automatically embedded, classified, and stored, with a threaded confirmation back in the chat.

---

## What It Does

Runs one HTTP server under Bun as a Telegram bot webhook. Every text message sent to the configured chat becomes a thought: the server sends it to the brain's REST core (`capture_thought`, through the repository's `rest-client/`) under a brain access key of its own, and the brain embeds, tags and stores it as it does any capture, at whatever model and width it runs. The bot replies in-thread with a confirmation so you know capture succeeded. Each message is captured under a key made from its chat and message ids, so a retried delivery returns the thought it saved rather than a second. Optional `UPDATE_ON_EDIT` support rewrites a thought when its message is edited, through `update_thought`, which finds it by that key. Its thoughts are the bot key's in the audit. (Until SMD-3216 the sample wrote Postgres through the SQL shim, which retired, and embedded at 1536 itself. SMD-2101 will make it a plugin of the brain.)

---

## Prerequisites

- A working Daemonic Brain setup (the [Getting Started guide](../../docs/01-getting-started.md)'s stack), its REST core reachable at `/api` (`deploy/compose.api-public.yaml` named on the stack's `up`; [deploy/README.md](../../deploy/README.md), "The REST core and its opt-in `/api`")
- A Telegram account (the bot is free)
- A `write`-scoped brain access key for the bot (Step 4): a capture keyed by the message, and its edit, need a key that can read
- [Bun](https://bun.sh) 1.4+ and a checkout of this repository — the server runs under Bun ([Run a Vendored Server](../../primitives/deploy-remote-mcp/) walks the same steps)
- Shell access with `curl` and `openssl`

**Cost**: Telegram is free. The brain embeds and tags each message as it does any capture, on its own model provider: a few cents a month for 20 captures a day on a hosted provider, nothing on a local one.

---

## Credential Tracker

Fill these in as you go, you'll need all of them in Step 4:

| Credential | Where it comes from | Value |
|---|---|---|
| `TELEGRAM_BOT_TOKEN` | BotFather (Step 1) | |
| `TELEGRAM_CAPTURE_CHAT_ID` | `getUpdates` (Step 2) | |
| `TELEGRAM_WEBHOOK_SECRET` | Invent one in Step 4 | |
| `BRAIN_URL` | Your brain's REST core: `https://<brain-host>/api`, or `http://127.0.0.1:8000/api` on its own machine | |
| `BRAIN_KEY` | The bot's brain key (Step 4) | |

---

## Steps

### Step 1 — Create a Telegram bot via BotFather

1. Open Telegram and start a chat with [@BotFather](https://t.me/BotFather).
2. Send `/newbot`.
3. Pick a display name, then a username. The username must end in `bot` (e.g. `my_daemonic_brain_bot`).
4. BotFather replies with a token shaped like `123456789:ABCdefGhIJKlmnoPQRstUVwxYZ`.
5. Copy the token into your tracker as `TELEGRAM_BOT_TOKEN`.

> [!WARNING]
> The bot token is a credential. Don't paste it into chats, commits, or screenshots.

✅ **Done when:** You have a bot token and can open your bot's profile in Telegram.

---

### Step 2 — Find your capture `chat_id`

You need the numeric ID of the chat where captures will live. Pick one option below.

> [!WARNING]
> **`chat_id` is not your bot's ID.** If you looked up your bot with @IDBot or @userinfobot *from inside the bot's chat*, that returns the bot's user ID, which is the wrong number. In a DM with your bot, `chat_id` equals **your own** user ID (the human on the other side). For groups, it's the group's ID, a negative number.

**Option A — DM yourself (fastest, recommended)**

1. From your personal Telegram account (not via your bot), start a chat with [@userinfobot](https://t.me/userinfobot) and send any message.
2. @userinfobot replies with your user ID, a positive integer like `987654321`.
3. That number is your `TELEGRAM_CAPTURE_CHAT_ID`. Messages you DM to your bot will come in under this chat ID.

**Option B — Use `getUpdates` (works for DMs or groups)**

1. Open the chat where you want captures to happen (a DM with your bot, or a group the bot's in).
2. Send any message in that chat.
3. In a browser, visit (replace `YOUR_BOT_TOKEN` with your real token, no angle brackets):

   ```
   https://api.telegram.org/botYOUR_BOT_TOKEN/getUpdates
   ```

4. Find the first `"chat": { "id": ... }` block in the JSON. That number is your `TELEGRAM_CAPTURE_CHAT_ID`.
   - DM: positive integer, e.g. `987654321`
   - Group/supergroup: negative integer, e.g. `-1001234567890`

**Option C — Private group setup (if using a group)**

1. Create a Telegram group and add your bot as a member.
2. Disable Privacy Mode so the bot sees all messages, not only ones that @-mention it: message BotFather → `/mybots` → pick your bot → `Bot Settings` → `Group Privacy` → `Turn off`. Remove and re-add the bot afterward for the change to take effect.
3. Use Option B to read the group's `chat_id` from `getUpdates`.

> [!NOTE]
> Supergroup IDs start with `-100`. Keep the minus sign and the `100` — they're part of the value, not a formatting artifact.

✅ **Done when:** You have a numeric chat ID (positive for DM, negative for group) that is *not* the same as your bot's user ID.

---

### Step 3 — Save the server file

From a checkout of this repository, create `integrations/telegram-capture/index.ts` with the contents below — it imports the repository's REST client by relative path, so it lives in the tree:

```typescript
import { createRestClient } from "../../rest-client/index.ts"; // the brain's REST core
import { listenOn } from "../_shared/auth.ts"; // OB1_LISTEN_HOST: one IP address to listen on, every address unset
import { createHash, timingSafeEqual } from "node:crypto";

const BRAIN_URL = process.env.BRAIN_URL!; // the brain's REST core, https://<brain-host>/api
const BRAIN_KEY = process.env.BRAIN_KEY!; // the bot's own brain key, write-scoped
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN!;
const TELEGRAM_CAPTURE_CHAT_ID = process.env.TELEGRAM_CAPTURE_CHAT_ID!;
const TELEGRAM_WEBHOOK_SECRET = process.env.TELEGRAM_WEBHOOK_SECRET;
const UPDATE_ON_EDIT = process.env.UPDATE_ON_EDIT === "true";

const brain = createRestClient({ baseUrl: BRAIN_URL, timeoutMs: 60_000 });

// Whether the secret Telegram echoes is the configured one, compared timing-safe:
// both sides hashed, so the digests are one length, then compared byte for byte
// with the time taken independent of where they differ.
function secretMatches(presented: string | null, expected: string): boolean {
  if (!presented) return false;
  const digest = (s: string) => createHash("sha256").update(s, "utf8").digest();
  return timingSafeEqual(digest(presented), digest(expected));
}

// One thought per Telegram message: its client_key a UUID made from the chat and message ids, so a retried
// delivery returns the thought it saved, and an edit finds it (update_thought takes a client_key as its id).
function messageKey(chatId: number, messageId: number): string {
  const h = createHash("sha256").update(`telegram:${chatId}:${messageId}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

async function replyInTelegram(chatId: number, replyToMessageId: number, text: string): Promise<void> {
  let r: Response;
  try {
    r = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      // Plain text: under parse_mode Markdown an `_` in a code or a tag fails the whole reply (HTTP 400).
      body: JSON.stringify({ chat_id: chatId, reply_to_message_id: replyToMessageId, text }),
    });
  } catch (err) {
    // Said by its name and code alone: the error Bun throws carries the URL, and the URL holds the bot's token.
    const e = err as { name?: string; code?: string };
    console.error(`sendMessage: no answer (${e.name ?? "Error"}${e.code ? ` ${e.code}` : ""})`);
    return;
  }
  if (!r.ok) console.error(`sendMessage: HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
}

function buildConfirmation(tags: Record<string, unknown>, prefix: string): string {
  let line = `${prefix} ${typeof tags.type === "string" ? tags.type : "thought"}`;
  if (Array.isArray(tags.topics) && tags.topics.length > 0)
    line += ` - ${tags.topics.join(", ")}`;
  if (Array.isArray(tags.people) && tags.people.length > 0)
    line += `\nPeople: ${tags.people.join(", ")}`;
  if (Array.isArray(tags.action_items) && tags.action_items.length > 0)
    line += `\nAction items: ${tags.action_items.join("; ")}`;
  return line;
}

// A refusal's words: its status and code, never the key.
function refusal(status: number, body: unknown): string {
  const code = (body as { code?: unknown } | null)?.code;
  return `HTTP ${status}${typeof code === "string" ? ` ${code}` : ""}`;
}

// A refusal the brain says a retry can clear (`retryable: true`: the brain busy, its store away) is answered 500, and
// Telegram retries the update until it lands; so is a 5xx that says nothing of it. Any other refusal is final (a key,
// a scope, the brain's model provider refusing it, `retryable: false`): said once in the chat and answered 200, so
// Telegram does not send it again for a day.
async function failed(verb: string, chatId: number, messageId: number, status: number, body: unknown): Promise<Response> {
  console.error(`${verb}: ${refusal(status, body)}`);
  const retryable = (body as { retryable?: unknown } | null)?.retryable;
  if (retryable === true || (retryable === undefined && status >= 500)) return new Response("error", { status: 500 });
  await replyInTelegram(chatId, messageId, `Failed to ${verb}: ${refusal(status, body)}`);
  return new Response("ok", { status: 200 });
}

async function handler(req: Request): Promise<Response> {
  try {
    // Verify the secret token Telegram echoes in this header. Prevents random
    // internet traffic from hitting the endpoint if anyone discovers the URL.
    if (TELEGRAM_WEBHOOK_SECRET) {
      const secret = req.headers.get("X-Telegram-Bot-Api-Secret-Token");
      if (!secretMatches(secret, TELEGRAM_WEBHOOK_SECRET)) {
        return new Response("unauthorized", { status: 401 });
      }
    }

    const body = await req.json();
    const message = body.message ?? body.edited_message;
    const isEdit = !!body.edited_message;

    // Ignore bots/non-text, and anything outside the configured chat.
    if (!message
        || message.from?.is_bot
        || !message.text
        || String(message.chat.id) !== TELEGRAM_CAPTURE_CHAT_ID) {
      return new Response("ok", { status: 200 });
    }

    const messageText: string = message.text;
    const chatId: number = message.chat.id;
    const messageId: number = message.message_id;
    if (messageText.trim() === "") return new Response("ok", { status: 200 });
    const key = messageKey(chatId, messageId);

    if (isEdit) {
      if (!UPDATE_ON_EDIT) return new Response("ok", { status: 200 });
      // The thought this message was captured as, by its key: the brain re-embeds the new text. A change of text
      // declares its trust afresh, and one declaring none clears it, so the edit says `ingested` again.
      const a = await brain.call("update_thought", {
        id: key,
        content: messageText,
        metadata_patch: { edited: true, trust: "ingested" },
      }, { key: BRAIN_KEY });
      // No thought keeps this message's key: it was never captured (edited before its first delivery, say), or its
      // text was a thought already under another key (`held`, below), which an edit here does not reach.
      if (a.status === 404 && (a.body as { code?: unknown } | null)?.code === "NOT_FOUND") {
        await replyInTelegram(chatId, messageId, "Not updated: no thought in the brain is this message's own");
        return new Response("ok", { status: 200 });
      }
      if (!a.ok) return failed("update", chatId, messageId, a.status, a.body);
      // An answer with no body (an empty 200 from a proxy) says nothing of the update: retried, as an edit is safe
      // to repeat.
      if (a.body === null || typeof a.body !== "object") return new Response("error", { status: 500 });
      await replyInTelegram(chatId, messageId, "Updated the captured thought");
      return new Response("ok", { status: 200 });
    }

    // The brain embeds and tags the text. The words are whoever posted in the chat, so the thought declares
    // `ingested` trust (SMD-1724).
    const a = await brain.call("capture_thought", {
      content: messageText,
      source: "telegram",
      trust: "ingested",
      metadata: { telegram_chat_id: chatId, telegram_message_id: messageId },
      client_key: key,
    }, { key: BRAIN_KEY });

    if (!a.ok) return failed("capture", chatId, messageId, a.status, a.body);
    const captured = (a.body ?? {}) as { id?: unknown; keyed?: unknown; existed?: unknown; tags?: Record<string, unknown> };
    // An answer that names no thought (an empty 200 from a proxy) says nothing of the capture: retried, which the
    // message's key makes safe.
    if (typeof captured.id !== "string") return new Response("error", { status: 500 });
    // A retried delivery: its key names the thought already, which holds this text (`recaptured`) or its edit
    // (`matched`). Nothing new to say.
    if (captured.keyed === "recaptured" || captured.keyed === "matched") return new Response("ok", { status: 200 });
    // The text was a thought already: under another key (`held`), which an edit here won't reach, or under none, which
    // this message's key now names (`recorded`, the thought taken over: its source, writer and trust are the bot's).
    const prefix = captured.existed === true ? "Already in the brain as" : "Captured as";

    await replyInTelegram(chatId, messageId, buildConfirmation(captured.tags ?? {}, prefix));
    return new Response("ok", { status: 200 });
  } catch (err) {
    console.error(`Function error: ${(err as Error).name}: ${(err as Error).message}`);
    return new Response("error", { status: 500 });
  }
}

// Bun serves the default export on PORT (8000 unset), on OB1_LISTEN_HOST's address (every address unset).
export default { port: Number(process.env.PORT || 8000), ...listenOn(process.env.OB1_LISTEN_HOST), fetch: handler };
```

✅ **Done when:** The file exists at `integrations/telegram-capture/index.ts` and saves without TypeScript errors in your editor.

---

### Step 4 — Set environment variables

**4a. Generate your webhook secret and write it down**

Run this to produce a random 64-character hex string:

```bash
openssl rand -hex 32
```

Copy the output into your credential tracker under `TELEGRAM_WEBHOOK_SECRET`. You will paste this exact value twice: once into the server's environment in Step 5, and once into the `setWebhook` call in Step 6. They must match byte-for-byte.

> [!WARNING]
> **Do not use `$(openssl rand -hex 32)` inline in the run command.** The shell will generate a value, pass it to the server, and throw it away — you'll never know what it was, and you'll have no way to tell Telegram what value to match. Always generate first, save the output, then paste it as a literal string.

**4b. Collect the five values**

They go in the server's environment in Step 5 — no angle brackets, real values:

```bash
TELEGRAM_BOT_TOKEN="123456789:ABCdefGhIJKlmnoPQRstUVwxYZ"
TELEGRAM_CAPTURE_CHAT_ID="987654321"
TELEGRAM_WEBHOOK_SECRET="paste_the_hex_string_from_4a_here"
BRAIN_URL="https://<brain-host>/api"
BRAIN_KEY="<the bot's brain key>"
```

Mint the bot's brain key on the machine that runs the brain, from its checkout, as [Getting Started](../../docs/01-getting-started.md) mints the stack's keys: `bun server-portable/keygen.ts --name telegram-capture --scope write` (a name no key has had). Keep the **key** for `BRAIN_KEY`. Add the **line** after a comma in `MCP_ACCESS_KEYS` in `deploy/.env`, then run the stack's `up -d` again, `compose.api-public.yaml` named with the rest: a `restart` keeps the old keys. It needs `write`: a capture keyed by its message, and an edit, need a key that can read.

> [!TIP]
> `TELEGRAM_WEBHOOK_SECRET` isn't something Telegram gives you — it's a value *you* invent and share between the server and Telegram. Telegram echoes it back in the `X-Telegram-Bot-Api-Secret-Token` header on every call, and the function rejects anything that doesn't match. That's how the function knows the request came from Telegram.

**4c. (Optional) Enable edit handling**

Add `UPDATE_ON_EDIT=true` to the run command in Step 5.

When set, editing a captured Telegram message rewrites its thought through `update_thought`, which the brain re-embeds, rather than capturing a second. Two cases to know:
- **A message whose text the brain already held** is that thought, and the bot replies "Already in the brain as …". Held with no key (from another source), the thought takes this message's key and becomes the bot's: its source turns `telegram`, its writer the bot's key, its trust `ingested`, as any re-capture by another key does; an edit here then rewrites it. Held under another key, an edit here is not applied (the bot says so), and a redelivery of the message says "Already in the brain" again.
- **An edit to text another thought already holds** is refused (`HTTP 409 REFUSED_DUPLICATE_CONTENT`), and the bot says so once.

✅ **Done when:** Your tracker holds all five values *and* you still have the hex value from 4a saved somewhere you can copy from.

---

### Step 5 — Run the server

From the checkout, with the values from Step 4 in the environment:

```bash
(cd rest-client && bun install --frozen-lockfile)   # once: the REST client the server imports
PORT=8789 \
BRAIN_URL='https://<brain-host>/api' \
BRAIN_KEY='<the bot key from Step 4>' \
TELEGRAM_BOT_TOKEN='123456789:ABCdefGhIJKlmnoPQRstUVwxYZ' \
TELEGRAM_CAPTURE_CHAT_ID='987654321' \
TELEGRAM_WEBHOOK_SECRET='paste_the_hex_string_from_4a_here' \
bun --no-install integrations/telegram-capture/index.ts
```

Bun prints its start line. Telegram calls this server from its side, so it needs an HTTPS URL that reaches port 8789 — the same TLS proxy or tunnel that fronts the compose stack ([Run a Vendored Server, Step 5](../../primitives/deploy-remote-mcp/README.md#step-5-put-it-behind-https)); with the proxy on this host, add `OB1_LISTEN_HOST=127.0.0.1` to the command above, so the server listens on the loopback alone. Authentication is handled inside the server by the secret-token check from Step 4, so the URL carries no key.

Your capture URL will look like:

```
https://YOUR_HOST/
```

(where `YOUR_HOST` is the proxy's or tunnel's hostname). Keep the full URL handy for Step 6.

✅ **Done when:** The server is up and `curl -X POST https://YOUR_HOST/` answers `401` (the secret check, working).

---

### Step 6 — Register the webhook with Telegram

**6a. Sanity-check your bot token**

Before the full registration, confirm the token itself works:

```bash
curl "https://api.telegram.org/botYOUR_BOT_TOKEN/getMe"
```

Replace `YOUR_BOT_TOKEN` with your real token (no angle brackets, no spaces). A working response looks like:

```json
{"ok":true,"result":{"id":123456789,"is_bot":true,"first_name":"YourBot","username":"your_bot"}}
```

If you get `{"ok":false,"error_code":404,"description":"Not Found"}`, the token is wrong, truncated, or still has placeholder characters in it. Fix that before moving on.

**6b. Call `setWebhook`**

Run this **on one line** (don't reformat with backslashes — those can break depending on your shell):

```bash
curl -X POST "https://api.telegram.org/botYOUR_BOT_TOKEN/setWebhook" -H "Content-Type: application/json" -d '{"url":"https://YOUR_HOST/","secret_token":"YOUR_WEBHOOK_SECRET","allowed_updates":["message","edited_message"]}'
```

> [!IMPORTANT]
> **Three things to replace, everything else stays:**
> - `YOUR_BOT_TOKEN` → your real bot token from BotFather (the whole `123456789:ABC...` string)
> - `YOUR_HOST` → the hostname of your capture URL from Step 5 (the proxy or tunnel in front of the server)
> - `YOUR_WEBHOOK_SECRET` → the hex value you generated in Step 4a and stored as `TELEGRAM_WEBHOOK_SECRET`. Must match exactly.
>
> The field names (`url`, `secret_token`, `allowed_updates`) are what Telegram's API looks for — leave those as written. Only change the *values* between the quotes.

Expected response:

```json
{"ok":true,"result":true,"description":"Webhook was set"}
```

**6c. Verify the webhook registered cleanly**

```bash
curl "https://api.telegram.org/botYOUR_BOT_TOKEN/getWebhookInfo"
```

Check the JSON response:

- `url` should show your full capture URL
- `pending_update_count` should be `0`
- `last_error_message` field should be absent (if it's present, the webhook has been failing — read the message)

**Common errors and what they mean:**

| Response | Likely cause |
|---|---|
| `{"ok":false,"error_code":404,"description":"Not Found"}` | Bot token in the URL is wrong, truncated, or still has `<YOUR_TOKEN>`-style placeholder. |
| `curl: (3) URL rejected: Malformed input to a URL function` | URL contains angle brackets (`<...>`), a newline from a multi-line paste, or smart quotes (`"` vs `"`). |
| `{"ok":false,"error_code":400,"description":"Bad Request: bad webhook: ..."}` | `url` value in the JSON body is malformed or unreachable. Check the host, and that the tunnel or proxy is up. |
| `last_error_message: "Wrong response from the webhook: 401 Unauthorized"` | `secret_token` you sent here doesn't match `TELEGRAM_WEBHOOK_SECRET` in the server's environment. |

✅ **Done when:** `getWebhookInfo` returns your URL with `pending_update_count: 0` and no `last_error_message`.

---

### Step 7 — Send a test message

Open the chat (DM or group) and send:

```
Remind me to follow up with Sam about the pricing draft by Friday
```

Within a couple seconds the bot should reply in-thread with something like:

```
Captured as task - followups, pricing
People: Sam
Action items: follow up with Sam about pricing draft
```

✅ **Done when:** The bot replies in-thread, and the thought is in the brain with your message text and `metadata.source = 'telegram'` (`list_thoughts` with `actor` set to the bot key's name lists it).

---

## Expected Outcome

Text messages sent to your configured chat are captured by the brain, which embeds, tags and stores each, typically within a few seconds. Each captured message gets a threaded confirmation listing its inferred type, topics, people, and action items. A duplicate webhook delivery returns the thought its message was captured as, by its key, and posts no second confirmation (save for a message whose text another key held, 4c, and deliveries of one message that arrive at the same moment, which may each be answered). Each thought the bot captures or takes over is the bot key's, of `ingested` trust. When `UPDATE_ON_EDIT=true`, editing a Telegram message updates its thought in place (save for a text another key held, 4c). Non-text updates (stickers, photos without captions, join events, bot messages) are silently ignored.

---

## Troubleshooting

**Webhook returns 401 "unauthorized"**
The `secret_token` you passed to `setWebhook` doesn't match the `TELEGRAM_WEBHOOK_SECRET` environment variable. Re-run `setWebhook` with the correct value, or restart the server with the matching value.

**No capture, no error, messages are just ignored**
Run `curl "https://api.telegram.org/botYOUR_BOT_TOKEN/getWebhookInfo"` (replace with your actual token, no angle brackets). If `pending_update_count` is climbing or `last_error_message` is populated, the function is erroring. Read the server's output. If the function is invoked but returns `200` without inserting, confirm `String(message.chat.id) === TELEGRAM_CAPTURE_CHAT_ID`. A common mistake is storing `1234567890` when the real group ID is `-1001234567890` (the minus sign and `100` prefix matter).

**Bot can't see messages in a group**
Non-admin bots only see messages that @-mention them. Either promote the bot to admin, or disable Privacy Mode via BotFather → `/mybots` → your bot → `Bot Settings` → `Group Privacy` → `Turn off`. After toggling, remove and re-add the bot for the change to take effect.

**Duplicate rows on every message**
Look at `metadata.telegram_message_id` and `metadata.client_key` on the duplicates. One message keeps one key, so two thoughts with the same message id mean they were captured under different chat ids or before this version of the sample. If the message ids are different, something upstream is replaying messages, which is not Telegram's usual behavior.

**The bot replies "Failed to capture: HTTP …"**
Each of these is final: the bot says it once and answers Telegram 200, so the update is not sent again. `HTTP 401`: the brain doesn't know `BRAIN_KEY` (its line isn't in `MCP_ACCESS_KEYS`, or the stack wasn't brought `up -d` again). `HTTP 403 REFUSED_CLIENT_KEY_SCOPE`: the key is `capture`-scoped; the bot needs `write`. `HTTP 404`: `/api` is off, or `BRAIN_URL` lacks its `/api`. `HTTP 503 EMBEDDING_PROVIDER_ERROR`: the brain's own model provider refused the request — its key or model, which the brain's operator fixes at `OB1_LLM_BASE_URL`'s provider before a resend lands, or the text itself (too long, say), which no resend fixes; the brain's log says which.

**Nothing in the chat, and nothing stored**
The brain didn't answer, answered that a retry may clear it (`BUSY`, `STORE_UNAVAILABLE`: `retryable: true`), or something in front of it answered without the brain's word (a proxy's 502 or 504, an empty answer). The bot answers Telegram 500 and logs it, and Telegram sends the update again until it lands, for up to 24 hours. A brain that is misconfigured (a migration missing, a model width that doesn't match) answers `STORE_UNAVAILABLE` too, every time: if the updates never land, the brain's log says why. A provider that doesn't answer is no refusal: the brain stores the thought without its vector or tags, as for any capture.

---

## Tool Surface Area

This integration **does not register any new MCP tools**. It is a capture-only ingestion path: an inbound webhook that writes to the existing `thoughts` table through one HTTP server under Bun.

| Component | Type | What it does |
|---|---|---|
| `telegram-capture` server | Webhook receiver (not an MCP server) | Receives `message` and `edited_message` updates from Telegram and captures or updates the thought through the brain's REST core, which embeds and tags it. |
| `thoughts` table | Existing Daemonic Brain primitive | No schema changes. Rows written here are consumed by whatever MCP tools (search, retrieval, summarization) you've already installed. |

**External services called:** `api.telegram.org` (webhook callback + send confirmation) and the brain's REST core at `BRAIN_URL`. Both are outbound HTTPS; neither requires opening inbound ports beyond the capture URL itself.

**Auditing:** Because this integration adds no MCP tools, there's no MCP tool surface to audit for it directly. If you're installing this alongside MCP servers that read from the `thoughts` table (such as thought-search tools), audit those servers per the [MCP Tool Audit & Optimization Guide](../../docs/05-tool-audit.md).

---

## Related

- [Slack Capture](../slack-capture/) — same pattern for Slack
- [MCP Tool Audit & Optimization Guide](../../docs/05-tool-audit.md) — recommended reading for any integration contributor
- [Contributing guide](../../CONTRIBUTING.md) — required reading before submitting changes
