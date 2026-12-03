#!/usr/bin/env bun

/**
 * Daemonic Brain — Gmail Pull Script
 *
 * Fetches emails from Gmail via REST API, cleans them, generates embeddings
 * and metadata, and inserts each as a thought into Supabase with SHA-256
 * content fingerprint dedup.
 *
 * Ingestion modes:
 *   Default:              Supabase direct insert (requires SUPABASE_URL,
 *                         SUPABASE_SERVICE_ROLE_KEY, OPENROUTER_API_KEY)
 *   --ingest-endpoint:    Custom endpoint (requires INGEST_URL, INGEST_KEY)
 *
 * Usage:
 *   bun pull-gmail.ts [options]
 *
 * Options:
 *   --window=24h|7d|30d|90d|1y|all  Time window to fetch (default: 24h)
 *   --labels=SENT,STARRED           Comma-separated Gmail labels (default: SENT)
 *   --dry-run                       Parse and show emails without ingesting
 *   --limit=N                       Max emails to process (default: 50)
 *   --list-labels                   List all Gmail labels and exit
 *   --ingest-endpoint               Use INGEST_URL/INGEST_KEY instead of Supabase direct
 */

import {
  authorize, cleanMessageBody, getHeader, getMessage, listLabels, listMessages,
} from "../_shared/gmail.mjs";

// ─── Configuration ───────────────────────────────────────────────────────────

const SCRIPT_DIR = new URL(".", import.meta.url).pathname;
const CREDENTIALS_PATH = `${SCRIPT_DIR}credentials.json`;
const TOKEN_PATH = `${SCRIPT_DIR}token.json`;
const SYNC_LOG_PATH = `${SCRIPT_DIR}sync-log.json`;

// Supabase direct insert (default mode)
const SUPABASE_URL = process.env.SUPABASE_URL || "";
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY || "";

// Edge Function endpoint (--ingest-endpoint mode)
const INGEST_URL = process.env.INGEST_URL || "";
const INGEST_KEY = process.env.INGEST_KEY || "";

const OPENROUTER_BASE = "https://openrouter.ai/api/v1";

// ─── Sync Log (deduplication) ────────────────────────────────────────────────

interface SyncLog {
  ingested_ids: Record<string, string>; // gmail_message_id -> ISO timestamp
  last_sync: string;
}

async function loadSyncLog(): Promise<SyncLog> {
  try {
    const text = await Bun.file(SYNC_LOG_PATH).text();
    return JSON.parse(text);
  } catch {
    return { ingested_ids: {}, last_sync: "" };
  }
}

async function saveSyncLog(log: SyncLog): Promise<void> {
  await Bun.write(SYNC_LOG_PATH, JSON.stringify(log, null, 2));
}

// ─── Content Fingerprint ────────────────────────────────────────────────────

async function sha256(text: string): Promise<string> {
  const data = new TextEncoder().encode(text);
  const hash = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(hash))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

// ─── CLI Argument Parsing ────────────────────────────────────────────────────

interface CliArgs {
  window: string;
  labels: string[];
  dryRun: boolean;
  limit: number;
  listLabels: boolean;
  ingestEndpoint: boolean;
}

function parseArgs(): CliArgs {
  const args: CliArgs = {
    window: "24h",
    labels: ["SENT"],
    dryRun: false,
    limit: 50,
    listLabels: false,
    ingestEndpoint: false,
  };

  for (const arg of Bun.argv.slice(2)) {
    if (arg.startsWith("--window=")) {
      args.window = arg.split("=")[1];
    } else if (arg.startsWith("--labels=")) {
      args.labels = arg.split("=")[1].split(",").map((l) => l.trim().toUpperCase());
    } else if (arg === "--dry-run") {
      args.dryRun = true;
    } else if (arg.startsWith("--limit=")) {
      args.limit = parseInt(arg.split("=")[1], 10);
    } else if (arg === "--list-labels") {
      args.listLabels = true;
    } else if (arg === "--ingest-endpoint") {
      args.ingestEndpoint = true;
    }
  }

  return args;
}

// ─── OAuth2 client ───────────────────────────────────────────────────────────
//
// The token, its refresh, the consent flow and the Gmail API calls are
// recipes/_shared/gmail.mjs, shared with gmail-smart-pull (SMD-4730). This
// recipe's own part is where the client comes from: a credentials.json in this
// folder, as Google Cloud Console's Desktop-app download writes it (the client
// under `installed`), or the client's fields at its top level.

interface OAuthClient {
  client_id: string;
  client_secret: string;
}

interface GmailLabel {
  id: string;
  name: string;
  type: string;
  messagesTotal?: number;
}

async function loadCredentials(): Promise<OAuthClient> {
  let json: { installed?: OAuthClient } & Partial<OAuthClient>;
  try {
    json = JSON.parse(await Bun.file(CREDENTIALS_PATH).text());
  } catch {
    console.error(`\nNo credentials.json found at: ${CREDENTIALS_PATH}`);
    console.error("\nTo set up Gmail API access:");
    console.error("  1. Go to https://console.cloud.google.com/apis/credentials");
    console.error("  2. Create an OAuth 2.0 Client ID (type: Desktop app)");
    console.error("  3. Download the JSON and save it as credentials.json");
    console.error("  4. Enable the Gmail API at https://console.cloud.google.com/apis/library/gmail.googleapis.com");
    process.exit(1);
  }
  const client = json?.installed ?? json ?? {};
  if (!client.client_id || !client.client_secret) {
    console.error(`\n${CREDENTIALS_PATH} has no client_id and client_secret, at its top level or under "installed".`);
    console.error("Download it again as a Desktop app client.");
    process.exit(1);
  }
  return { client_id: client.client_id, client_secret: client.client_secret };
}

function windowToQuery(window: string): string {
  const now = new Date();
  let after: Date;

  switch (window) {
    case "24h":
      after = new Date(now.getTime() - 24 * 60 * 60 * 1000);
      break;
    case "7d":
      after = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
      break;
    case "30d":
      after = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
      break;
    case "90d":
      after = new Date(now.getTime() - 90 * 24 * 60 * 60 * 1000);
      break;
    case "1y":
      after = new Date(now.getTime() - 365 * 24 * 60 * 60 * 1000);
      break;
    case "all":
      return "";
    default:
      console.error(`Unknown window: ${window}. Use 24h, 7d, 30d, 90d, 1y, or all.`);
      process.exit(1);
  }

  const y = after.getFullYear();
  const m = String(after.getMonth() + 1).padStart(2, "0");
  const d = String(after.getDate()).padStart(2, "0");
  return `after:${y}/${m}/${d}`;
}

interface GmailMessage {
  id: string;
  threadId: string;
  labelIds: string[];
  payload: unknown;
  internalDate: string;
}

// ─── Email Processing ────────────────────────────────────────────────────────

interface ProcessedEmail {
  gmailId: string;
  threadId: string;
  from: string;
  to: string;
  subject: string;
  date: string;
  labels: string[];
  body: string;
  wordCount: number;
}

/** The message as this recipe ingests it, or null when the shared cleaner skips it. Exported for recipes/_shared/test-gmail.mjs. */
export function processEmail(msg: GmailMessage): ProcessedEmail | null {
  const cleaned = cleanMessageBody(msg);
  if (!cleaned.ok) return null;

  return {
    gmailId: msg.id,
    threadId: msg.threadId,
    from: getHeader(msg, "From"),
    to: getHeader(msg, "To"),
    subject: getHeader(msg, "Subject"),
    date: new Date(parseInt(msg.internalDate)).toISOString(),
    labels: msg.labelIds || [],
    body: cleaned.body,
    wordCount: cleaned.wordCount,
  };
}

// ─── Embedding & Metadata (Supabase direct mode) ───────────────────────────

async function getEmbedding(text: string): Promise<number[]> {
  const truncated = text.slice(0, 8000);
  const res = await fetch(`${OPENROUTER_BASE}/embeddings`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${OPENROUTER_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: "openai/text-embedding-3-small",
      input: truncated,
    }),
  });
  if (!res.ok) {
    const msg = await res.text().catch(() => "");
    throw new Error(`Embedding failed: ${res.status} ${msg}`);
  }
  const d = await res.json();
  return d.data[0].embedding;
}

async function extractMetadata(text: string): Promise<Record<string, unknown>> {
  const res = await fetch(`${OPENROUTER_BASE}/chat/completions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${OPENROUTER_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: "openai/gpt-4o-mini",
      response_format: { type: "json_object" },
      messages: [
        {
          role: "system",
          content: `Extract metadata from the user's captured thought. Return JSON with:
- "people": array of people mentioned (empty if none)
- "action_items": array of implied to-dos (empty if none)
- "dates_mentioned": array of dates YYYY-MM-DD (empty if none)
- "topics": array of 1-3 short topic tags (always at least one)
- "type": one of "observation", "task", "idea", "reference", "person_note"
Only extract what's explicitly there.`,
        },
        { role: "user", content: text },
      ],
    }),
  });
  const d = await res.json();
  try {
    return JSON.parse(d.choices[0].message.content);
  } catch {
    return { topics: ["uncategorized"], type: "observation" };
  }
}

// ─── Content Fingerprint (normalized, matches upsert_thought RPC) ───────────

async function contentFingerprint(text: string): Promise<string> {
  const normalized = text.toLowerCase().trim().replace(/\s+/g, " ");
  return await sha256(normalized);
}

// ─── Ingestion ───────────────────────────────────────────────────────────────

interface IngestResult {
  ok: boolean;
  id?: string;
  type?: string;
  topics?: string[];
  error?: string;
  duplicate?: boolean;
}

let fingerprintSupported: boolean | null = null;

async function ingestThoughtDirect(
  content: string,
  source: string,
  extraMetadata?: Record<string, unknown>,
): Promise<IngestResult> {
  const fingerprint = await contentFingerprint(content);

  const [embedding, metadata] = await Promise.all([
    getEmbedding(content),
    extractMetadata(content),
  ]);

  const row: Record<string, unknown> = {
    content,
    embedding,
    metadata: { ...metadata, source, ...extraMetadata },
  };

  if (fingerprintSupported !== false) {
    row.content_fingerprint = fingerprint;
  }

  const res = await fetch(`${SUPABASE_URL}/rest/v1/thoughts`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      apikey: SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
      Prefer: "return=representation",
    },
    body: JSON.stringify(row),
  });

  // 409 = duplicate fingerprint — content already exists, treat as success
  if (res.status === 409) {
    const meta = metadata as Record<string, unknown>;
    return {
      ok: true,
      type: meta.type as string,
      topics: meta.topics as string[],
      duplicate: true,
    };
  }

  // If fingerprint column doesn't exist, retry without it
  if (!res.ok && fingerprintSupported === null) {
    const body = await res.text();
    if (body.includes("content_fingerprint")) {
      fingerprintSupported = false;
      console.log("   (content_fingerprint column not found — inserting without dedup)");
      console.log("   Run the SQL from recipes/content-fingerprint-dedup to enable dedup.\n");
      delete row.content_fingerprint;
      const retry = await fetch(`${SUPABASE_URL}/rest/v1/thoughts`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          apikey: SUPABASE_SERVICE_ROLE_KEY,
          Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
          Prefer: "return=representation",
        },
        body: JSON.stringify(row),
      });
      if (!retry.ok) {
        const retryBody = await retry.text();
        return { ok: false, error: `HTTP ${retry.status}: ${retryBody}` };
      }
      const data = await retry.json();
      const meta = metadata as Record<string, unknown>;
      return {
        ok: true,
        id: Array.isArray(data) ? data[0]?.id : data?.id,
        type: meta.type as string,
        topics: meta.topics as string[],
      };
    }
    return { ok: false, error: `HTTP ${res.status}: ${body}` };
  }

  if (!res.ok) {
    const body = await res.text();
    return { ok: false, error: `HTTP ${res.status}: ${body}` };
  }

  if (fingerprintSupported === null) fingerprintSupported = true;

  const data = await res.json();
  const meta = metadata as Record<string, unknown>;
  return {
    ok: true,
    id: Array.isArray(data) ? data[0]?.id : data?.id,
    type: meta.type as string,
    topics: meta.topics as string[],
  };
}

async function ingestThoughtEndpoint(
  content: string,
  source: string,
  extraMetadata?: Record<string, unknown>,
): Promise<IngestResult> {
  const fingerprint = await sha256(content);

  const body: Record<string, unknown> = {
    content,
    source,
    content_fingerprint: fingerprint,
  };
  if (extraMetadata) body.extra_metadata = extraMetadata;

  const res = await fetch(INGEST_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-ingest-key": INGEST_KEY,
    },
    body: JSON.stringify(body),
  });

  return (await res.json()) as IngestResult;
}

function buildEmailContent(
  emailBody: string,
  from: string,
  subject: string,
  date: string,
): string {
  return `[Email from ${from} | Subject: ${subject} | Date: ${date}]\n\n${emailBody}`;
}

// ─── Main ────────────────────────────────────────────────────────────────────

async function main() {
  const args = parseArgs();
  const creds = await loadCredentials();
  const accessToken = await authorize(creds, { tokenPath: TOKEN_PATH });

  // --list-labels mode
  if (args.listLabels) {
    const labels = await listLabels(accessToken);
    console.log("\nGmail Labels:\n");
    const sorted = labels.sort((a, b) => a.name.localeCompare(b.name));
    for (const label of sorted) {
      const count = label.messagesTotal !== undefined ? ` (${label.messagesTotal} messages)` : "";
      console.log(`  ${label.id.padEnd(25)} ${label.name}${count}`);
    }
    return;
  }

  // Build label ID -> name map for metadata
  const allLabels = await listLabels(accessToken);
  const labelMap = new Map<string, string>();
  for (const l of allLabels) {
    labelMap.set(l.id, l.name);
  }

  // Determine ingestion mode
  const useEndpoint = args.ingestEndpoint;
  const ingestMode = args.dryRun ? "DRY RUN" : useEndpoint ? "Edge Function endpoint" : "Supabase direct insert";

  // Normal pull mode
  const query = windowToQuery(args.window);
  console.log(`\nFetching emails...`);
  console.log(`  Labels: ${args.labels.join(", ")}`);
  console.log(`  Window: ${args.window}${query ? ` (${query})` : ""}`);
  console.log(`  Limit:  ${args.limit}`);
  console.log(`  Mode:   ${ingestMode}`);

  if (!args.dryRun) {
    if (useEndpoint) {
      if (!INGEST_URL || !INGEST_KEY) {
        console.error("\nINGEST_URL and INGEST_KEY are required with --ingest-endpoint.");
        console.error("Example: export INGEST_URL=https://YOUR_REF.supabase.co/functions/v1/ingest-thought");
        process.exit(1);
      }
    } else {
      if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
        console.error("\nSUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required for live mode.");
        console.error("Example: export SUPABASE_URL=https://YOUR_REF.supabase.co");
        process.exit(1);
      }
      if (!OPENROUTER_API_KEY) {
        console.error("\nOPENROUTER_API_KEY is required for embedding + metadata extraction.");
        process.exit(1);
      }
    }
  }

  const syncLog = await loadSyncLog();
  const messageRefs = await listMessages(accessToken, args.labels, query, args.limit);
  console.log(`\nFound ${messageRefs.length} messages.\n`);

  if (messageRefs.length === 0) return;

  let processed = 0;
  let skipped = 0;
  let alreadyIngested = 0;
  let ingested = 0;
  let errors = 0;
  let totalWords = 0;

  for (const ref of messageRefs) {
    if (syncLog.ingested_ids[ref.id]) {
      alreadyIngested++;
      continue;
    }

    const msg = await getMessage(accessToken, ref.id);
    const email = processEmail(msg);

    if (!email) {
      skipped++;
      continue;
    }

    processed++;
    totalWords += email.wordCount;

    const readableLabels = email.labels
      .map((id) => labelMap.get(id) || id)
      .filter((name) => !name.startsWith("CATEGORY_"));

    console.log(`${processed}. ${email.subject || "(no subject)"}`);
    console.log(
      `   From: ${email.from} | ${email.wordCount} words | ${new Date(email.date).toLocaleDateString()}`,
    );
    console.log(`   Labels: ${readableLabels.join(", ")}`);

    if (args.dryRun) {
      console.log(`   "${email.body.slice(0, 120)}..."`);
      console.log();
      continue;
    }

    const gmailLabels = email.labels
      .map((id) => labelMap.get(id) || id)
      .filter((name) => !name.startsWith("CATEGORY_"));

    const emailMeta: Record<string, unknown> = {
      gmail_labels: gmailLabels,
      gmail_id: email.gmailId,
      gmail_thread_id: email.threadId,
    };

    const content = buildEmailContent(email.body, email.from, email.subject, email.date);
    const result = useEndpoint
      ? await ingestThoughtEndpoint(content, "gmail", emailMeta)
      : await ingestThoughtDirect(content, "gmail", emailMeta);

    if (result.ok) {
      ingested++;
      syncLog.ingested_ids[ref.id] = new Date().toISOString();
      const dupTag = result.duplicate ? " (duplicate — skipped)" : "";
      console.log(`   -> Ingested: ${result.type} — ${(result.topics || []).join(", ")}${dupTag}`);
    } else {
      errors++;
      console.error(`   -> ERROR: ${result.error}`);
    }

    console.log();
    await new Promise((r) => setTimeout(r, 200));
  }

  // Save sync log
  if (!args.dryRun) {
    syncLog.last_sync = new Date().toISOString();
    await saveSyncLog(syncLog);
  }

  // Summary
  console.log("\u2500".repeat(60));
  console.log("Summary:");
  console.log(`  Emails found:     ${messageRefs.length}`);
  if (alreadyIngested > 0) {
    console.log(`  Already ingested: ${alreadyIngested} (skipped)`);
  }
  console.log(`  Processed:        ${processed}`);
  console.log(`  Skipped (noise):  ${skipped}`);
  console.log(`  Total words:      ${totalWords.toLocaleString()}`);
  if (!args.dryRun) {
    console.log(`  Ingested:         ${ingested}`);
    console.log(`  Errors:           ${errors}`);
  }

  const estimatedCost = (totalWords / 750) * 0.00002 + (processed * 0.00015);
  console.log(`  Est. API cost:    $${estimatedCost.toFixed(4)}`);
}

// Run only as the entry script: recipes/_shared/test-gmail.mjs imports processEmail.
if (import.meta.main) {
  main().catch((err) => {
    console.error("Fatal error:", err);
    process.exit(1);
  });
}
