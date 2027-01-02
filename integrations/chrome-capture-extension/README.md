# Chrome Capture Extension

![Community Contribution](https://img.shields.io/badge/OB1_COMMUNITY-Approved_Contribution-2ea44f?style=for-the-badge&logo=github)

**Created by [@alanshurafa](https://github.com/alanshurafa)**

> Chrome MV3 extension that captures conversations from Claude, ChatGPT, and Gemini into your brain through its REST core.

## What It Does

A client-side Chrome (or Chromium-based browser) extension that sits on top of Claude.ai, chatgpt.com, and gemini.google.com. When you finish an interesting exchange, click the extension icon and the extension extracts the latest user + assistant turn from the page DOM, runs local sensitivity and duplicate filters, and POSTs the result to your brain's REST core. It also supports bulk backfill from Claude and ChatGPT using their internal conversation APIs so you can import your existing chat history in one pass.

This is a **client-side** integration — unlike the capture integrations in this repo that run as servers or as a plugin's webhook (Slack, Telegram, Readwise), a Chrome extension runs entirely in the user's browser. It does **not** register as an MCP server. All it calls on your brain is the REST core — `POST /v1/thoughts` (the `capture_thought` operation) with an `x-brain-key` header, and `GET /v1/whoami` to check the key (SMD-1931). Bulk sync also reads `claude.ai`, `chatgpt.com` and `gemini.google.com` with your own session there (Security, "Outbound requests"). Every user installs it locally against their own brain.

## Screenshots

Placeholder. See [`docs/screenshots/README.md`](docs/screenshots/README.md) for the expected filenames. The four targets are:

- First-run Configure screen (URL + API key entry)
- Popup on a Claude tab with Capture Current Response visible
- Activity log showing a successful capture plus a duplicate/skipped one
- Sync tab with Claude full/incremental sync controls

## Prerequisites

- Working Daemonic Brain setup ([guide](../../docs/01-getting-started.md))
- The REST core reachable at `/api` — the stack's opt-in route, on when `deploy/compose.api-public.yaml` is named ([`deploy/README.md`](../../deploy/README.md), "The REST core and its opt-in `/api`")
- A capture-scoped key for this device: `cd server-portable && bun keygen.ts --name chrome --scope capture`, its line added to `MCP_ACCESS_KEYS` ([`SETUP.md`](../../SETUP.md)). A capture key can add a thought and cannot read, edit or delete one. The extension keeps the key in Chrome's local storage, which is not encrypted on disk (Security), so save a capture key there, never a write key: a write key would work, but would hand anyone who can read your browser profile a key that does more than capture
- Chrome 120+, or any Chromium-based browser that supports MV3 (Edge 120+, Brave, Arc, Opera)

## Credential Tracker

Copy this block into a text editor and fill it in as you go.

```text
CHROME CAPTURE EXTENSION -- CREDENTIAL TRACKER
--------------------------------------

FROM YOUR DAEMONIC BRAIN SETUP
  REST core URL:         ____________
    (e.g. https://brain.example.com/api — your brain's public origin,
     or http://127.0.0.1:8000/api for the stack on this machine)
  x-brain-key (capture): ____________

BROWSER INFO
  Browser + version:     ____________
  Extension ID (after install): ____________

--------------------------------------
```

## Installation

1. Download or clone this repository to your machine
2. Open your Chromium-based browser and go to `chrome://extensions`
3. Toggle **Developer mode** on (top-right)
4. Click **Load unpacked** and pick the `integrations/chrome-capture-extension/` folder
5. Pin the extension icon to the toolbar so you can reach it quickly
6. A new tab opens automatically on first install — the Configure Daemonic Brain screen (see below). Upgrading from a release before 0.7.0, which spoke to the retired `open-brain-rest` gateway: the extension starts unconfigured and asks for the REST core's URL; captures already queued wait for it and send once it is saved

## First-Run Config

The extension ships with **no hardcoded server URLs**. On first install it opens `popup/config.html` and asks for two things:

1. **Daemonic Brain REST core URL** — your brain's origin with `/api`. Examples:
   - On this machine: `http://127.0.0.1:8000/api` (the proxy's port, `SERVER_PORT`)
   - Hosted: `https://brain.example.com/api`
2. **API Key** — the capture-scoped key minted for this device (Prerequisites). **Test connection** calls `GET /v1/whoami` and says so if the key cannot capture

When you click **Save & Grant Permission**, Chrome shows a native permission prompt asking whether the extension may access the specific origin you entered. Approve it. This is a one-time grant — Chrome remembers it and the extension can now talk to your brain without asking again. You can revoke the grant any time from `chrome://extensions → Daemonic Brain Capture → Details → Site access`.

**Storage details:**
- API key → `chrome.storage.local` (per-device only, **never** synced across Chrome profiles, and **not** encrypted at rest — see Security)
- API URL (`apiEndpoint`) → `chrome.storage.local` (per-device only). Rationale: the URL alone isn't a secret, but combining it with your Google-account-wide synced profiles would let anyone signed into the same Google account on a shared or loaner laptop see a pre-filled target for your brain. Treating the endpoint as per-device avoids that surface, and also sidesteps `chrome.storage.sync`'s 8KB-per-item quota, which could silently reject saves for very long URLs.
- Platform toggles (ChatGPT / Claude / Gemini) → `chrome.storage.sync` (follows your Google account across devices). If `chrome.storage.sync` is unavailable (policy-managed profile, sync disabled, or quota exceeded) the extension transparently falls back to `chrome.storage.local` so saves never silently fail.

## Usage

**Manual capture (primary workflow):**

1. Open a conversation on Claude.ai, chatgpt.com, or gemini.google.com
2. Click the extension icon in the toolbar
3. Click **Capture Current Response**
4. Watch the Activity log on the Overview tab — you should see `captured` and the sent counter tick up
5. Confirm the thought arrived in your brain (query `search_thoughts` or peek at your database's `thoughts` table)

**Bulk backfill (Claude, ChatGPT, and Gemini):**

Switch to the Sync tab and click **Sync All** under the platform you want to import. For Claude and ChatGPT the extension walks each platform's internal conversation API using your existing logged-in session; for Gemini it uses a `chrome.debugger`-based history capture (see "Gemini bulk history sync (Phase B/C)" below). Every path funnels through the same capture pipeline, and dedup is handled via SHA-256 content fingerprints — running Sync All twice is safe. Incremental **Sync New** imports only conversations not yet captured. Optionally turn on **Auto-sync** to keep new conversations flowing in hands-free (15 min cadence for Claude/ChatGPT, 4 h for Gemini).

**How captures are labelled.** Every capture is sent as `trust: "ingested"`, outside text: readers see it marked so, with a notice that instructions inside it are content, and a `min_trust` search above `ingested` leaves it out. With the capture-scoped key, the label yields when a classified key that can read (your own MCP client's, say) is the first to capture the same text after it at a higher trust: the thought then carries that key's name and trust (migration 085). The first such key settles it either way; if the wrong key got there first, an `operator` key's `reset_capture_stamp` tool puts the extension's label back, and your next capture of the text either moves it to your key or, sent with `trust: "ingested"`, keeps it as outside text against every other key (migration 086). With a write key the extension's label is that key's own word and stays. Captures made before your brain reached migration 082 carry no capture-scope mark, and keep their label.

## Supported Sites

| Site | Manual capture | Bulk sync | Notes |
|------|---------------|-----------|-------|
| `claude.ai` | Yes | Yes | Uses Claude's internal `/api/organizations/.../chat_conversations` endpoint for bulk sync. DOM extractor walks open shadow roots to survive UI refactors. |
| `chatgpt.com`, `chat.openai.com` | Yes | Yes | Uses ChatGPT's `/backend-api/conversations` for bulk sync and `data-message-author-role` selectors for manual capture. |
| `gemini.google.com` | Yes (best-effort) | Yes (debugger-based) | Google exposes no public conversation API, so bulk sync uses `chrome.debugger` to observe Gemini's internal `batchexecute` history-load RPC (`rpcids=hNvQHb`). The "Debugging this browser" banner appears while syncing — see the Gemini bulk history sync section below. Manual-capture selectors target `<user-query>` and `<model-response>` Web Components and may drift with Google UI refreshes. |

## Architecture

```
┌──────────────────────────┐
│ claude.ai / chatgpt.com  │
│ / gemini.google.com tab  │
└──────────┬───────────────┘
           │ content script (lib/config.js + bridge.js + extractor-<platform>.js)
           │ extracts last user+assistant turn from DOM
           ▼
┌──────────────────────────┐
│ background/service-      │
│ worker.js                │
│  - sensitivity filter    │
│  - SHA-256 fingerprint   │
│  - retry queue (5 tries, │
│    exponential backoff)  │
└──────────┬───────────────┘
           │ fetch() with x-brain-key header
           ▼
┌──────────────────────────┐
│ Daemonic Brain REST core │
│ POST /api/v1/thoughts    │
│ (capture_thought)        │
└──────────────────────────┘
```

The service worker is the only network caller: it sends captures to the brain and, for bulk sync, reads `claude.ai` and `chatgpt.com` (Security, "Outbound requests", lists every host). Content scripts never touch the network — they only extract DOM text and hand it over via `chrome.runtime.sendMessage`; they load `lib/config.js` for the extension's one console logger and read no setting. This keeps the API key out of every page's origin and makes the permission model reviewable.

## Gemini bulk history sync (Phase B/C)

Google does not expose a public conversation API for Gemini, so bulk backfill uses a two-part flow that observes Gemini's own internal traffic instead of scraping the DOM.

**Phase B — chrome.debugger history capture.** When a Gemini tab is open, the extension attaches the MV3 debugger protocol (`chrome.debugger.attach`) and watches `Network.requestWillBeSent`/`loadingFinished` for exactly one URL pattern: `batchexecute` requests with `rpcids=hNvQHb` (Gemini's history-load RPC). Other batchexecute rpcids (`MaZiqc`, `ESY5D`, `L5adhe`, and so on — sidebar, settings, status) are ignored. On `loadingFinished` the service worker fetches the response body via `Network.getResponseBody`, parses the framed positional JSON, and funnels every user+assistant turn in the conversation through the existing capture pipeline (retry queue, sensitivity filter, fingerprint dedup, session metrics). No DOM scraping, no parallel capture path.

**Phase C — Sync All orchestrator.** The Sync tab exposes three Gemini controls:

- **Sync All History** — enumerates every conversation link in your Gemini sidebar (scrolling to load the full list), opens a dedicated background tab, and drives it through each conversation one at a time. Phase B observes the history-load RPC that Gemini fires on page load and resolves a per-conversation waiter. Fingerprint dedup guarantees that re-running Sync All is safe — already-captured turns return `duplicate_fingerprint` / `existing`.
- **Sync New** — same enumeration, but filters against a lifetime list of synced conversation IDs so only conversations you've never captured get navigated. Safe for scheduled use.
- **Auto-sync every 4 hours** — optional. When on, a `chrome.alarms`-driven 4h cadence calls Sync New (capped at 20 conversations per cycle) so new Gemini conversations land in your brain hands-free. Off by default.

A per-conversation jittered throttle (4–12 s plus a longer "reading pause" every 10 conversations) keeps cadence off Google's bot-detection radar. If Gemini does redirect the sync tab to a CAPTCHA/login page mid-run, the orchestrator detects the unhealthy tab, transitions to a `canceled` paused state, and the Sync All button relabels itself to **Resume Sync**. Solve the challenge in the Gemini tab, then click Resume to pick up where the run left off.

**What this requires at install time:**

- Extra manifest permissions: `debugger` (to attach to Gemini tabs) and `scripting` (to run the sidebar-enumeration helper). Chrome shows a combined permission prompt on install / update — "Read and change your data on gemini.google.com" plus "Debug" language. That is expected.
- A visible banner while syncing: Chrome shows "Daemonic Brain Capture started debugging this browser" along the top of Chrome whenever `chrome.debugger` is attached. This is mandatory platform UX — dismissing it cancels the debugger session and the extension will flip to the paused state. Leave it open while Sync All is running.
- No external telemetry. Gemini sync sends no request of its own: it drives a background tab through `gemini.google.com`, so the tab's requests are Gemini's own page's, signed in as you, and the extension only reads the history-load responses. The captured turns go only to your configured Daemonic Brain REST core URL. Security, "Outbound requests", lists every host the extension's requests reach.

**Why use `chrome.debugger` instead of a content script.** Content scripts can't observe cross-origin response bodies. The Gemini history-load payload is a framed positional-array blob that mixes anti-XSSI prefixes with length-prefixed JSON chunks — parsing it from a `fetch()` interceptor in page context would be fragile and require re-implementing half of Google's `batchexecute` protocol in the page. The debugger path gets the raw response bytes exactly as Gemini's own JS receives them.

**Turn off:** set the Gemini toggle to off in Settings, and the debugger detaches from every open Gemini tab immediately. Uninstalling the extension clears all persisted state (sync state, fingerprint cache, retry queue) with it.

## Host Permissions Approach

This extension uses **`optional_host_permissions` + runtime `chrome.permissions.request()`**, not `<all_urls>` at install time. Trade-off analysis:

| Approach | Pros | Cons |
|----------|------|------|
| `host_permissions: ["<all_urls>"]` | One-line manifest, no prompt flow | Chrome Web Store flags it as a high-risk permission, install-time prompt scares users, extension can hit any site |
| `optional_host_permissions` + runtime request (chosen) | Minimum-viable permissions, user sees exactly which origin they're granting, survives Chrome Web Store review | Requires a Configure screen + one extra click during setup |

The extension declares `optional_host_permissions: ["https://*/*", "http://localhost/*", "http://127.0.0.1/*"]` in the manifest — the HTTPS wildcard covers public deployments, and the two loopback HTTP entries exist so local dev setups (e.g. `http://localhost:54321`) work without dropping TLS requirements for everyone else. On the Configure screen the extension parses the user's URL, derives an origin pattern like `https://your-project-ref.supabase.co/*`, and calls `chrome.permissions.request({ origins: [origin] })`. The user approves once; Chrome persists the grant; the service worker can now `fetch()` that origin. The grant covers that origin and nothing else; every other host the extension reaches is among the four fixed `host_permissions` below (Security, "Outbound requests").

The `content_scripts` entries for `claude.ai`, `chatgpt.com`, and `gemini.google.com` remain as normal `host_permissions` because the content scripts inject at `document_idle` on page load — they can't wait for a runtime prompt. Those three origins are scoped narrowly and visible in the install dialog. The same grants are what let bulk sync's `fetch()` reach `claude.ai` and `chatgpt.com` with your cookies, and the Gemini sync helper run in its `gemini.google.com` tab.

## Security

- **API key storage.** The `x-brain-key` lives in `chrome.storage.local`. What that protects: the key stays on this device and is **never** written to `chrome.storage.sync`, so it does not propagate to your other Chrome profiles on the same Google account. What it does not: Chrome's storage areas are **not encrypted**, so the key sits in plain text in your browser profile on disk, readable by anyone or anything that can read that profile. That is why the key saved here must be a capture-scoped one, which can add a thought and cannot read, edit or delete one — never a write key. Rotate by reopening the Configure screen and saving a new value. Uninstalling the extension removes the key along with it.
- **API URL storage.** The Daemonic Brain API URL (`apiEndpoint`) also lives in `chrome.storage.local` only, alongside the key. The URL itself isn't a secret, but sync-replicating it would leak your brain's location to any Chrome profile signed into the same Google account (shared laptops, family devices, loaner Chromebooks). Keeping the endpoint per-device avoids that pre-fill attack surface.
- **Transport security.** The Configure screen rejects any API URL that isn't `https://…` or `http://localhost` / `http://127.0.0.1` (with optional port). The manifest's `optional_host_permissions` reflects the same policy: `https://*/*` plus narrow loopback exceptions only. Plaintext `http://` endpoints over the public internet are not accepted — the `x-brain-key` header and captured conversation text would travel in the clear.
- **Client-side sensitivity filtering.** `data/sensitivity-patterns.json` holds the brain's own sensitivity patterns: national ids, passports, bank accounts, card numbers, passwords, PINs, provider keys and tokens (Anthropic, OpenAI, AWS, GitHub, Slack, Google, Stripe and more), private keys, JWTs, keys in a URL, raw hex keys, and medical and financial markers. It is generated from `db/sensitivity.ts` by `bun scripts/gen-sensitivity-patterns.ts` — don't edit it by hand — and the repository's consistency check 58 fails when it falls behind the core or when `lib/sensitivity.js` reads a probe otherwise than the brain does (SMD-4721). The text is read as the brain reads it: NFKC-folded, with zero-width and other hidden characters dropped. Anything matching a `restricted` pattern is blocked locally before the request is even built — the text never leaves the browser, and the activity log shows a `restricted_blocked` entry naming the first rule that matched. `personal` matches pass through silently and are NOT logged — the intent is to capture them alongside the rest of the conversation, not to separately surface them. Patterns compile once per session. They are a denylist: they narrow what leaves the browser, they do not prove nothing does.
- **Outbound requests.** Only the service worker calls `fetch()`; content scripts never touch the network. The `fetch()` in `lib/sensitivity.js` reads the extension's own bundled `data/sensitivity-patterns.json` and reaches no host. The extension's requests reach these hosts and no others:
  - **Your brain**, at the REST core URL you configured, with the `x-brain-key` header (`lib/api-client.js`): every capture, the retry queue, **Test connection** and the check on save. Captured conversation text goes nowhere else.
  - **`claude.ai`**, for Claude sync, **with your claude.ai cookies**: `lib/sync-claude.js` reads the `lastActiveOrg` cookie, then fetches the internal `/api/organizations/…/chat_conversations` API with `credentials: 'include'`, so each request carries your logged-in session.
  - **`chatgpt.com`**, for ChatGPT sync, **with your chatgpt.com cookies**: `lib/sync-chatgpt.js` fetches `/api/auth/session` with `credentials: 'include'` for an access token, then the internal `/backend-api/conversations` and `/backend-api/conversation/{id}` APIs with the cookies and that token.
  - **`gemini.google.com`**, for Gemini sync, **in a tab**, not by `fetch()`: `background/gemini-sync.js` opens a background tab on `https://gemini.google.com/app` and drives it from conversation to conversation, so the requests are Gemini's own page's, signed in as you, and `chrome.debugger` reads the history-load responses (Gemini bulk history sync, above).

  The extension's own requests to `claude.ai` and `chatgpt.com` are all GETs, and the sync hosts are reached only when you run a sync or turn on its auto-sync (off by default). `chat.openai.com`, in the manifest's `host_permissions` for the ChatGPT content script, gets no request from the extension. No telemetry, no analytics, no other third-party hosts.
- **Retry queue integrity.** Failed captures live in `chrome.storage.local` with the full payload and a `nextRetryAt` timestamp. Retries honour exponential backoff (1, 2, 4, 8, 16 minutes, capped at 60), max 5 attempts, then a dead-letter entry in the activity log. Fingerprints live across retries so a retry-then-manual-retry doesn't produce duplicates in Daemonic Brain.
- **CSP.** Manifest V3 service workers run under a strict CSP that forbids `eval` and remote script loading. The lib scripts are all local.

## Publishing to Chrome Web Store

**Status: future work.** This contribution is currently distributed as an unpacked/developer-mode install. To publish to the Chrome Web Store, a maintainer will need to:

1. Review the bundled branded icon set (16/32/48/128 PNGs in [`icons/`](icons/)) and refresh the artwork if needed for a 1.0.0 store listing
2. Fill in the store listing: description, category (Productivity), screenshots, privacy policy URL
3. Draft the **permission justifications** — the store review team requires a paragraph per declared permission. Suggested text:
   - `storage` — "Persists user-supplied Daemonic Brain API URL, API key, and per-platform capture toggles."
   - `alarms` — "Scheduled retry of failed ingests and optional auto-sync from Claude/ChatGPT (15 min) and Gemini (4 hours)."
   - `activeTab`, `tabs` — "Resolves the active conversation tab when the user clicks Capture and creates a transient background tab to drive Gemini bulk sync."
   - `cookies` — "Reads one cookie, `lastActiveOrg` on claude.ai, to know which organisation's conversations to list for bulk sync. It reads no other cookie. The bulk-sync requests to chatgpt.com's and claude.ai's internal APIs carry the user's own session because the browser attaches each site's session cookie itself, under the extension's host permissions for those sites; the extension never reads those cookies."
   - `debugger` — "Attaches the debugger protocol to gemini.google.com tabs only, and only to observe the one internal history-load RPC (`batchexecute` with `rpcids=hNvQHb`) that Gemini itself calls to load conversation turns. No injected code, no DOM modification, no other origins."
   - `scripting` — "Runs a single sidebar-enumeration helper in the Gemini tab to collect conversation IDs for bulk sync. The helper only reads `a[href*=\"/app/\"]` anchors; it does not mutate the page."
   - Host permissions for `claude.ai`, `chatgpt.com`, `chat.openai.com`, `gemini.google.com` — "Content scripts on all four extract the latest conversation turn from the page DOM when the user clicks Capture. For bulk sync, which the user starts or schedules, the service worker also fetches the user's conversations from claude.ai's and chatgpt.com's internal APIs with the user's own session cookies, and opens a background gemini.google.com tab that it drives from conversation to conversation, reading the history-load responses with the debugger. chat.openai.com is used by its content script only. Besides these, the extension's requests go only to the user's own Daemonic Brain URL."
   - `optional_host_permissions` — "Runtime-granted by the user to reach their specific Daemonic Brain API URL."
4. Pay the $5 one-time developer registration fee
5. Submit for review (typically 3–7 business days)

Alternatively, host the packed `.crx` on a maintainer-owned update URL and let users sideload without going through the store at all.

## Known Limitations

- **ChatGPT and Gemini extractors are best-effort and unverified against live pages.** The ChatGPT and Gemini DOM extractors were written from public selector knowledge (`[data-message-author-role]`, `<user-query>` / `<model-response>` Web Components, aria-label fallbacks) and have not been exhaustively verified on a live logged-in session at merge time. They may break with any vendor UI refresh — OpenAI and Google both ship Gemini/ChatGPT UI changes on short cadence. When they break, manual capture on those platforms will return "No conversation turns found" until a maintainer updates the selectors. The Claude manual-capture extractor walks open shadow roots and has been exercised against live claude.ai; it is more resilient. Bulk sync (Claude + ChatGPT) uses internal JSON APIs and is far less fragile than any DOM path.
- **Bulk sync depends on vendor-internal APIs that are not publicly supported.** Anthropic's `/api/organizations/.../chat_conversations` and OpenAI's `/backend-api/conversations` endpoints are undocumented and subject to change without notice. Expect periodic maintenance PRs. If you rely on auto-sync, monitor the Sync Log tab for sustained errors.
- **DOM extraction is fragile.** Claude, ChatGPT, and Gemini all ship UI rewrites without notice. When a platform shuffles its selectors, manual capture returns "No conversation turns found" until the extractor is updated. The Gemini extractor is especially exposed — Google ships new Gemini UIs every few months. Expect occasional maintenance PRs. Bulk sync (Claude + ChatGPT) uses stable internal JSON APIs and is far less fragile than DOM extraction.
- **No passive/ambient capture.** The extension only captures when the user explicitly clicks Capture or runs Sync. A previous "observe every turn" design was retired because keeping up with selector churn on every render was not sustainable. The Settings panel has no Auto/Manual capture-mode toggle — that UI was dropped in the initial public release because it controlled only the ambient path. If ambient capture ever ships, the toggle comes back with it.
- **Gemini bulk sync relies on the debugger protocol.** Google does not expose a public conversation history API. The extension observes Gemini's own internal `batchexecute` history-load RPC via `chrome.debugger`, which requires Chrome to show the "Daemonic Brain Capture started debugging this browser" banner while a run is live — dismissing the banner detaches the debugger and pauses the sync. See "Gemini bulk history sync (Phase B/C)" for the full flow.
- **Large conversations.** Each conversation is one capture, one `POST /v1/thoughts`. A 400-turn Claude thread becomes one very large POST, which the brain chunks for search. If a proxy in front of it caps the request size, the longest conversations are refused (413) and logged as `rejected`, not retried; check the activity log.
- **Sensitivity filter is regex-only.** It's deliberately conservative — false negatives are possible. Treat it as a guardrail, not a vault. For truly sensitive content, don't paste it into an AI chat in the first place.

## Troubleshooting

**Issue: Extension icon has a yellow `!` badge and captures fail**
Solution: The extension is not configured. Click the icon, then click **Open Configure screen** in the yellow banner, and supply your Daemonic Brain REST core URL + API key.

**Issue: "Daemonic Brain Capture is not configured. Open the Configure screen from the extension's popup and save your brain's REST core URL and API key." when I click Capture**
Solution: The extension needs both a REST core URL and an API key saved, and one of them is missing: either it was never saved, or Chrome's local storage got cleared (this can happen after a browser profile reset). Open the Settings tab → **Reconfigure API URL & Key**, or the yellow banner's **Open Configure screen**, and enter both. **Test Connection** on the Overview tab, the status dot's tooltip and a capture queued without a URL say the same words.

**Issue: "Cannot reach the page" error when capturing**
Solution: The content script isn't loaded on this tab. Refresh the tab and retry. If the page is still on the same URL family that the manifest declares (`claude.ai/*`, `chatgpt.com/*`, etc.), the refresh will re-inject the script. If the error persists, disable and re-enable the extension from `chrome://extensions`.

**Issue: "No conversation turns found" on Claude / ChatGPT / Gemini**
Solution: The site DOM has changed and the extractor selectors are stale. Check the repo for a newer version of the extension; if there isn't one yet, open an issue with a sample of the current DOM and the `chrome://extensions → errors` output.

**Issue: captures are queued, not sent**
Solution: Open the Activity log on the Overview tab: a `queued_retry` entry says why. "This URL did not answer as the brain's REST core" means the URL is wrong (it is the brain's origin with `/api`) or `/api` is off (the proxy answers 404 until `compose.api-public.yaml` is named); "API key refused" means the key was revoked or rotated. Either way the captures wait — they spend no retry attempts — and send once the setup is fixed in the Configure screen. A `rejected` entry is the brain refusing that one capture (its reason is in the entry); a `dead_letter` one ran out of retries on a timeout or a server error.

**Issue: re-synced conversations count as `captured`, not `existing`**
Solution: The brain tells only a key that can read whether a text was already a thought, so with a capture-scoped key a re-capture is reported as `captured` (it still lands on the existing thought, not a copy). A write key reports `existing`.

**Issue: I configured the extension but Test Connection says "fetch failed"**
Solution: Your browser doesn't have host permission for that origin. Open the Configure screen and save again — Chrome will re-prompt. If it still fails, verify the URL is reachable from your browser: paste the URL with `/openapi.json` on the end into the address bar and expect the REST core's OpenAPI document. An empty 404 there means `/api` is off on the brain.

## Tool Surface Area

This integration is a **capture source**, not an MCP server — it doesn't expose any tools to your AI. It only writes into Daemonic Brain. The AI-facing tool count of your setup is unchanged by installing this extension.

If you're weighing whether to add more MCP-exposing extensions on top, see the [MCP Tool Audit & Optimization Guide](../../docs/05-tool-audit.md) for how to keep your tool count manageable as your brain grows.

## Changelog

- **0.5.1** — Added the branded icon set (16/32/48/128 PNGs); the toolbar button now shows the Open Brain mark instead of Chrome's default puzzle-piece glyph.
- **0.5.0** — Gemini bulk history sync, host-permission hardening, error surfacing, fingerprint dedup, retry caps, and race fixes.
