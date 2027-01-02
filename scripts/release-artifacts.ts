#!/usr/bin/env bun
/**
 * release-artifacts.ts — what the release job reads and renders (SMD-1860).
 *
 * A release is cut on `main` by scripts/assemble-release.ts and named by a tag,
 * `v<MAJOR.MINOR.PATCH>`; .github/workflows/release.yml runs on that tag and
 * publishes the runnable half — the ob1-server and ob1-migrate images, a compose
 * overlay pinning them and Ollama by digest, the cut's change files and the
 * review yield as a GitHub release. This script is the job's reader and
 * renderer, so the workflow's bash carries no rule of its own:
 *
 *   facts    what this tag releases, checked against the tree — the tag names
 *            releases.json's last entry and BRAIN_VERSION equals it; the entry's
 *            range closes every migration on disk and no fragment sits in
 *            changes/ (nothing landed between the cut and the tag); the entry's
 *            change files exist; the tagged commit is on origin/main; Ollama is
 *            pinned to a tag in deploy/compose.yaml — written as key=value for
 *            GITHUB_OUTPUT, or refused with every problem named
 *   compose  the release's compose overlay: the two images by tag and digest,
 *            Ollama by the digest its pinned tag resolved to
 *   notes    the release notes: the CHANGELOG section, how to run it, the
 *            images with their digests, the change files, the yield table
 *
 * `--rehearsal` in place of `--tag` is the same run with nothing published: on a
 * pull request and on workflow_dispatch the job builds the images, renders the
 * overlay against them and brings the stack up from them, so the shape is
 * exercised before a tag ever is. The version is then BRAIN_VERSION and the
 * image tag `rehearsal`; the release checks that need a release are skipped.
 *
 *   bun scripts/release-artifacts.ts facts --tag v1.0.0 --out "$GITHUB_OUTPUT"
 *   bun scripts/release-artifacts.ts facts --rehearsal --out "$GITHUB_OUTPUT"
 *   bun scripts/release-artifacts.ts compose --tag v1.0.0 --ollama-digest sha256:… --server-digest sha256:… --migrate-digest sha256:…
 *   bun scripts/release-artifacts.ts notes --tag v1.0.0 --yield mechanism-yield.txt [--server-digest … --migrate-digest … --ollama-digest …]
 *   bun scripts/release-artifacts.ts --self-check
 *
 * Exit 0; 1 when facts finds a problem or a command's input is missing; 2 for
 * usage. The rules are pure functions over the tree's texts, probed by
 * --self-check, which the job runs first.
 */

import { existsSync, readFileSync, readdirSync, appendFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { BRAIN_VERSION, REPO_URL, UPSTREAM_PIN, highestReleasedMigration, readReleases, type Release } from "../db/version.mjs";
import { pad3, readChanges, type ClassifiedChanges } from "./changes-index.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
/** The images the job publishes, by their short names; the registry path comes from imageNames. */
export const IMAGES = ["server", "migrate"] as const;
export type ImageKind = (typeof IMAGES)[number];
/** Where each image builds from — the Dockerfile the job passes to buildx, context the repo root. */
export const DOCKERFILES: Record<ImageKind, string> = { server: "server-portable/Dockerfile", migrate: "db/Dockerfile" };
/** The release's file assets, published name → path in the tree (the overlay is written there by the job); the notes' download lines and the job's copy loop read this one list. */
export const ASSETS: Record<string, string> = { "compose.yaml": "deploy/compose.yaml", "compose.release.yaml": "deploy/compose.release.yaml", "env.example": "deploy/.env.example", "compose.api-public.yaml": "deploy/compose.api-public.yaml", "compose.hooks-public.yaml": "deploy/compose.hooks-public.yaml", "compose.grafana-port.yaml": "deploy/compose.grafana-port.yaml", "compose.grafana-public.yaml": "deploy/compose.grafana-public.yaml" };
/** The yield table's asset name; the job writes mechanism-yield.ts's output there. */
export const YIELD_ASSET = "mechanism-yield.txt";
/** The base compose file, whose Ollama pin the job resolves; every other deploy/compose*.yaml that names Ollama carries the same anchor. */
export const BASE_COMPOSE = "compose.yaml";
/** The tag the job runs on — `v` and the version's core, what CHANGELOG.md's compare links name. */
const TAG_RE = /^v(\d+\.\d+\.\d+)$/;
export const REHEARSAL_TAG = "rehearsal";

// ── Pure functions (self-checked) ────────────────────────────────────────────

/** The version's core, build metadata dropped: `1.0.0+upstream.abc` → `1.0.0`. */
export const coreOf = (version: string) => String(version).split("+")[0];
/** The tag a version is released under. */
export const tagFor = (version: string) => `v${coreOf(version)}`;
/** The two images' registry paths. GHCR wants the owner in lower case. */
export function imageNames(owner: string): Record<ImageKind, string> {
  const o = owner.toLowerCase();
  return { server: `ghcr.io/${o}/ob1-server`, migrate: `ghcr.io/${o}/ob1-migrate` };
}

/** The Ollama image deploy/compose.yaml pins — its one `x-ollama-image` anchor — or null when it is absent, not a string, or floating on `latest`. */
export function ollamaImageOf(composeText: string): string | null {
  let doc: unknown;
  try { doc = Bun.YAML.parse(composeText); } catch { return null; }
  const image = (doc as Record<string, unknown> | null)?.["x-ollama-image"];
  if (typeof image !== "string" || !/^ollama\/ollama:(?!latest$)[A-Za-z0-9._-]+$/.test(image)) return null;
  return image;
}

export type FactsInput = {
  mode: "tag" | "rehearsal";
  tag?: string;
  releases: Release[];
  brainVersion: string;
  /** Every db/migrations/NNN_*.sql number on disk. */
  migrationNumbers: number[];
  changes: Pick<ClassifiedChanges, "numbered" | "fragments">;
  /** deploy/compose*.yaml by file name; BASE_COMPOSE must be among them. */
  composeFiles: Record<string, string>;
  owner: string;
  /** Whether HEAD is an ancestor of origin/main; null when that cannot be read. */
  headOnMain: boolean | null;
  /** Whether a tag exists in this checkout — the previous release's tag is the yield window's start only when it does (a cut's own rehearsal runs before its tag exists). */
  tagExists: (tag: string) => boolean;
  head: string;
};
export type Facts = Record<string, string>;

/**
 * What the run releases, and everything wrong with releasing it. In `tag` mode
 * every rule applies; in `rehearsal` the tree is taken as it is and the version
 * is BRAIN_VERSION, the image tag `rehearsal`.
 */
export function releaseFacts(input: FactsInput): { problems: string[]; facts: Facts } {
  const problems: string[] = [];
  const names = imageNames(input.owner);
  const hi = input.migrationNumbers.length ? Math.max(...input.migrationNumbers) : 0;
  const last = input.releases[input.releases.length - 1];
  const previous = input.mode === "tag" ? input.releases[input.releases.length - 2] : last;
  let version = input.brainVersion;
  let imageTag = REHEARSAL_TAG;
  let range: [number, number] = [1, hi];
  let changeFiles: string[] = [];
  let date = "";
  let server = input.head.slice(0, 8);

  if (input.mode === "tag") {
    const tag = input.tag ?? "";
    const m = TAG_RE.exec(tag);
    if (!m) problems.push(`the tag ${JSON.stringify(tag)} is not v<MAJOR.MINOR.PATCH> — release.yml runs on the tags the cut names (CHANGELOG.md's compare links)`);
    if (!last) problems.push(`releases.json records no release — ${tag} names nothing; cut one first (scripts/assemble-release.ts)`);
    else {
      version = last.version;
      imageTag = coreOf(last.version);
      date = last.date;
      server = last.server;
      if (m && tagFor(last.version) !== tag) problems.push(`the tag is ${tag} but releases.json's last release is ${last.version} (tag ${tagFor(last.version)}) — a tag names the cut that is last in the manifest`);
      if (input.brainVersion !== last.version) problems.push(`db/version.mjs's BRAIN_VERSION is ${input.brainVersion} but the release is ${last.version} — the cut did not bump it (check-consistency 17d holds it equal to the schema_version migration)`);
      if (!last.range) problems.push(`release ${last.version} closes no migration range — every cut ships its schema_version migration, so its range is never empty`);
      else {
        range = [last.range[0], last.range[1]];
        if (last.range[1] !== hi) problems.push(`release ${last.version} closes migrations ${pad3(last.range[0])}..${pad3(last.range[1])} but the tree's highest migration is ${pad3(hi)} — a migration landed after the cut; tag the cut's merge commit, or cut again`);
      }
      if (!last.changes) problems.push(`release ${last.version} records no change-file range (\`changes\`) — assemble-release.ts writes it since SMD-1860; cut again`);
      else {
        for (let n = last.changes[0]; n <= last.changes[1]; n++) {
          const file = input.changes.numbered.find((c) => c.n === n);
          if (file) changeFiles.push(file.name);
          else problems.push(`release ${last.version} numbered change ${n} but changes/ has no ${pad3(n)}-*.md`);
        }
      }
    }
    if (input.changes.fragments.length) problems.push(`changes/ still holds ${input.changes.fragments.map((f) => f.name).join(", ")} — a fragment landed after the cut, so this tree is not the release it names; tag the cut's merge commit, or cut again`);
    if (input.headOnMain === false) problems.push("the tagged commit is not on origin/main — a release is cut on main and tagged there");
    if (input.headOnMain === null) problems.push("cannot tell whether the tagged commit is on origin/main (no origin/main ref — a full checkout has one)");
  }
  const ollama = ollamaImageOf(input.composeFiles[BASE_COMPOSE] ?? "");
  if (!ollama) problems.push(`deploy/${BASE_COMPOSE} does not pin Ollama — its \`x-ollama-image\` anchor must be \`ollama/ollama:<tag>\` (a tag the job resolves to a digest; not \`latest\`, not a digest itself)`);
  // Every other compose file under deploy/ that names Ollama pins it the same
  // way: a second value beside the base file's would float or lag with nothing
  // reading it.
  for (const [file, text] of Object.entries(input.composeFiles)) {
    if (file === BASE_COMPOSE || !/ollama\/ollama/.test(text)) continue;
    const pin = ollamaImageOf(text);
    if (pin !== ollama) problems.push(`deploy/${file} names Ollama as ${pin ? `\`${pin}\`` : "something other than an `x-ollama-image` anchor of the form `ollama/ollama:<tag>`"} — deploy/${BASE_COMPOSE} pins \`${ollama ?? "(unpinned)"}\`; the two files carry one value (SMD-1860)`);
  }
  // The row preflight prints for the brain this release's migrator wrote — the
  // job greps the server's log for it. On a tag the ledger ends where the
  // release's range does, the OK row; in a rehearsal on a tree where migrations
  // have landed since the last cut, the brain is past its version's range
  // (caught: a cold read of the first cut, before any post-1.0.0 migration
  // existed) but not past the tree the server was built from, so preflight's
  // OK row names the unreleased tail (SMD-2070).
  // Anchored on both sides so 1.0.0 does not match 1.0.0-rc.
  const releasedHi = highestReleasedMigration(input.releases);
  const escaped = version.replace(/[.+]/g, "\\$&");
  const tail = hi === releasedHi + 1 ? pad3(hi) : `${pad3(releasedHi + 1)}–${pad3(hi)}`;
  const preflightRow = input.mode === "rehearsal" && releasedHi > 0 && hi > releasedHi
    ? `schema version +${escaped} \\+ ${tail} unreleased · highest migration ${pad3(hi)} — this server's tree carries`
    : `schema version +${escaped} · highest migration ${pad3(range[1])}\\b`;

  const core = coreOf(version);
  const facts: Facts = {
    mode: input.mode,
    version,
    core,
    tag: input.mode === "tag" ? tagFor(version) : REHEARSAL_TAG,
    image_tag: imageTag,
    server_image_name: names.server,
    migrate_image_name: names.migrate,
    server_image: `${names.server}:${imageTag}`,
    migrate_image: `${names.migrate}:${imageTag}`,
    server_dockerfile: DOCKERFILES.server,
    migrate_dockerfile: DOCKERFILES.migrate,
    range_lo: pad3(range[0]),
    range_hi: pad3(range[1]),
    ollama_image: ollama ?? "",
    previous_tag: previous && input.tagExists(tagFor(previous.version)) ? tagFor(previous.version) : "",
    change_files: changeFiles.join(" "),
    date,
    server,
    head: input.head.slice(0, 8),
    upstream: UPSTREAM_PIN,
    preflight_row: preflightRow,
    // The file assets, `<path in the tree>=<published name>`, and the yield's name.
    assets: Object.entries(ASSETS).map(([name, path]) => `${path}=${name}`).join(" "),
    yield_asset: YIELD_ASSET,
  };
  return { problems, facts };
}

/** The OCI labels one image is built with, one `key=value` per line (docker/build-push-action's `labels:`). */
export function ociLabels(kind: ImageKind, f: { version: string; head: string; created: string }): string {
  const title = kind === "server" ? "ob1-server" : "ob1-migrate";
  const description = kind === "server"
    ? "Daemonic Brain MCP server (server-portable) with its preflight gate, no Supabase"
    : "Daemonic Brain schema migrator (db/migrate.ts and the migrations)";
  return [
    `org.opencontainers.image.title=${title}`,
    `org.opencontainers.image.description=${description}`,
    `org.opencontainers.image.version=${f.version}`,
    `org.opencontainers.image.revision=${f.head}`,
    `org.opencontainers.image.created=${f.created}`,
    `org.opencontainers.image.source=${REPO_URL}`,
    `org.opencontainers.image.url=${REPO_URL}/blob/main/deploy/README.md`,
    "org.opencontainers.image.licenses=FSL-1.1-MIT",
  ].join("\n");
}

export type OverlayInput = {
  version: string;
  tag: string;
  rendered: string;
  images: Record<ImageKind, { ref: string; digest?: string }>;
  ollamaImage: string;
  ollamaDigest: string;
};

/** `name:tag@sha256:…` when the digest is known, `name:tag` otherwise (a rehearsal's image was built, not pulled, and has no registry digest to resolve). */
const pinned = (ref: string, digest?: string) => (digest ? `${ref}@${digest}` : ref);

/**
 * The release's compose overlay: a second -f over compose.yaml from the same
 * tag, naming the published images by tag and digest and Ollama by the digest
 * its pinned tag resolved to at release time. compose.yaml's `build:` stays
 * under it and is used only when asked (`--build`); `pull` and `up` take the
 * images. Ollama is one anchor here as in compose.yaml.
 */
export function renderComposeOverlay(o: OverlayInput): string {
  const rehearsal = o.tag === REHEARSAL_TAG;
  const ollamaRef = `${o.ollamaImage.split(":")[0]}@${o.ollamaDigest}`;
  return [
    `# Daemonic Brain — release ${o.version}${rehearsal ? " (REHEARSAL: images built here, not published)" : ` (tag ${o.tag})`}, rendered ${o.rendered} by`,
    "# .github/workflows/release.yml (SMD-1860). A second -f over compose.yaml from the",
    "# same tag: the images the release published, by tag and digest, and Ollama by",
    "# the digest its pinned tag resolved to at release time. compose.yaml's `build:`",
    "# stays under it and is used only when asked; `pull` and `up` take these.",
    "#",
    "#   docker compose -f compose.yaml -f compose.release.yaml pull",
    "#   docker compose -f compose.yaml -f compose.release.yaml up -d --wait",
    "#",
    "# Add `--profile local-models` to both for the stack's own Ollama (a --profile there silences COMPOSE_PROFILES:",
    "# name the observability profile with it then), and",
    "# `-f compose.api-public.yaml` (a release file too) for the REST core at /api,",
    "# `-f compose.hooks-public.yaml` for the plugins' webhooks at /hooks (SMD-2310),",
    "# `-f compose.grafana-port.yaml` for the observability profile's Grafana on 127.0.0.1:3000, or",
    "# `-f compose.grafana-public.yaml` for it at /grafana on the stack's origin (SMD-1849).",
    "# Secrets and knobs come from deploy/.env as ever (copy .env.example). deploy/README.md,",
    '# "Pinning a release", has the rest.',
    "",
    `x-ollama-image: &ollama-image ${ollamaRef}  # ${o.ollamaImage} at release time`,
    "",
    "services:",
    "  # The REST core, which builds the server image in deploy/compose.yaml (SMD-2284; `server` did until SMD-2287 PR 6b).",
    "  api:",
    `    image: ${pinned(o.images.server.ref, o.images.server.digest)}`,
    "    pull_policy: missing",
    "  # So does the MCP server built on it (SMD-2287).",
    "  mcp:",
    `    image: ${pinned(o.images.server.ref, o.images.server.digest)}`,
    "    pull_policy: missing",
    "  # And the operator GUI at /dashboard (SMD-2280).",
    "  app:",
    `    image: ${pinned(o.images.server.ref, o.images.server.digest)}`,
    "    pull_policy: missing",
    "  # And the coordinator, which runs the core passes from it (SMD-3476).",
    "  coordinator:",
    `    image: ${pinned(o.images.server.ref, o.images.server.digest)}`,
    "    pull_policy: missing",
    "  migrate:",
    `    image: ${pinned(o.images.migrate.ref, o.images.migrate.digest)}`,
    "    pull_policy: missing",
    "  # The orchestration profile's role step runs the migrator's image (deploy/compose.yaml).",
    "  orchestration-runner-role:",
    `    image: ${pinned(o.images.migrate.ref, o.images.migrate.digest)}`,
    "    pull_policy: missing",
    "  # So does the observability profile's (SMD-1849).",
    "  pg-monitor-role:",
    `    image: ${pinned(o.images.migrate.ref, o.images.migrate.digest)}`,
    "    pull_policy: missing",
    "  ollama:",
    "    image: *ollama-image",
    "  ollama-pull:",
    "    image: *ollama-image",
    "",
  ].join("\n");
}

/** The body of CHANGELOG.md's `## [core] - date` section (heading excluded, the compare-link foot that follows the last section cut off), or null when there is none. */
export function changelogSectionFor(changelogText: string, core: string): string | null {
  for (const part of changelogText.split(/^## /m).slice(1)) {
    const title = part.split("\n", 1)[0].trim();
    if (!new RegExp(`^\\[${core.replace(/\./g, "\\.")}\\] - \\d{4}-\\d{2}-\\d{2}$`).test(title)) continue;
    const body = part.slice(part.indexOf("\n") + 1);
    const foot = /^\[[^\]]+\]:\s*\S+/m.exec(body); // the last section runs into the `[X.Y.Z]: url` links
    return (foot ? body.slice(0, foot.index) : body).trim();
  }
  return null;
}

export type NotesInput = {
  facts: Facts;
  changelogSection: string | null;
  digests: Partial<Record<ImageKind | "ollama", string>>;
  yieldText: string;
  yieldWindow: string;
};

/**
 * GitHub's limit on a release's body, in characters (`gh release create` gets
 * HTTP 422 "body is too long" past it), and the budget the notes keep under it.
 * A JavaScript string's length counts UTF-16 units, never fewer than GitHub's
 * characters, so a body within the budget is within the limit. v2.0.0's full
 * notes were 143,644 and its release was refused at the last step (SMD-4130).
 */
export const NOTES_LIMIT = 125_000;
export const NOTES_BUDGET = 120_000;

/**
 * The GitHub release's notes, within NOTES_BUDGET. The full notes when they fit;
 * past it, the yield table becomes a link to its asset; past it still, the list
 * of change files becomes a link to changes/ at the tag (the release attaches
 * both, so nothing is lost but the inline copy); past that, the CHANGELOG
 * section becomes a link to it in CHANGELOG.md at the tag. Throws when even
 * that is over, which the job's first step meets before anything is built or
 * pushed.
 */
export function renderNotes(n: NotesInput): string {
  for (const shape of [
    { changelog: true, changeList: true, yieldTable: true },
    { changelog: true, changeList: true, yieldTable: false },
    { changelog: true, changeList: false, yieldTable: false },
    { changelog: false, changeList: false, yieldTable: false },
  ]) {
    const notes = renderNotesShaped(n, shape);
    if (notes.length <= NOTES_BUDGET) return notes;
  }
  throw new Error(`the release notes are over ${NOTES_BUDGET} characters even with the CHANGELOG section, the change files and the yield table linked, not inlined (GitHub's limit is ${NOTES_LIMIT})`);
}

/** The anchor GitHub gives CHANGELOG.md's `## [X.Y.Z] - date` heading: punctuation but hyphens dropped, spaces to hyphens. */
export function changelogAnchor(core: string, date: string): string {
  return `[${core}] - ${date}`.toLowerCase().replace(/[^a-z0-9 -]/g, "").replace(/ /g, "-");
}

function renderNotesShaped(n: NotesInput, shape: { changelog: boolean; changeList: boolean; yieldTable: boolean }): string {
  const f = n.facts;
  const rehearsal = f.mode === "rehearsal";
  const names = { server: f.server_image, migrate: f.migrate_image };
  const download = (asset: string) => `${REPO_URL}/releases/download/${f.tag}/${asset}`;
  const lines: string[] = [];
  lines.push(`# Daemonic Brain ${f.version}${rehearsal ? " — rehearsal" : ""}`, "");
  if (rehearsal) lines.push("_A rehearsal of the release job: the images below were built on the runner and never published, the overlay names them by tag alone, and nothing here is a release. The shape is what a tag's run does._", "");
  lines.push(`Migrations \`${f.range_lo}..${f.range_hi}\` · commit \`${f.head}\`${rehearsal ? "" : ` (cut from \`${f.server}\`)`} · upstream pin \`${f.upstream}\`${f.date ? ` · cut ${f.date}` : ""}`, "");
  lines.push("## Changes", "");
  if (n.changelogSection && !shape.changelog) {
    const at = rehearsal ? f.head : f.tag;
    lines.push(`This release's changes are too many for GitHub's limit on a release's notes (${NOTES_LIMIT} characters), so they are in [CHANGELOG.md's ${f.core} section](${REPO_URL}/blob/${at}/CHANGELOG.md${f.date ? `#${changelogAnchor(f.core, f.date)}` : ""}), at this ${rehearsal ? "commit" : "tag"}.`, "");
  } else lines.push(n.changelogSection ?? (rehearsal ? "_Nothing released yet — the fragments under `changes/` are what the next cut assembles._" : "_CHANGELOG.md has no section for this version._"), "");
  if (f.change_files && shape.changeList) {
    lines.push("The record of each change, as this release numbered it:", "");
    for (const file of f.change_files.split(" ")) lines.push(`- [\`changes/${file}\`](${REPO_URL}/blob/${f.tag}/changes/${file})`);
    lines.push("");
  } else if (f.change_files) {
    const files = f.change_files.split(" ");
    lines.push(`The record of each change, as this release numbered it — ${files.length} files, \`${files[0]}\` to \`${files[files.length - 1]}\` — is in [\`changes/\`](${REPO_URL}/tree/${rehearsal ? f.head : f.tag}/changes) at this ${rehearsal ? "commit" : "tag"}${rehearsal ? "" : " and attached to this release"}.`, "");
  }
  lines.push("## Run it", "");
  lines.push("On a machine with Docker (or Podman) and nothing else:", "");
  lines.push("```bash");
  if (rehearsal) lines.push("# (a rehearsal publishes no assets — from a checkout at this commit, in deploy/)");
  else {
    for (const name of Object.keys(ASSETS)) lines.push(name === "env.example" ? `curl -fsSL -o .env ${download(name)}    # then set POSTGRES_PASSWORD, MCP_ACCESS_KEYS, OB1_FORWARDER_KEY and a model provider` : name === "compose.api-public.yaml" ? `curl -fsSLO ${download(name)}    # optional: the REST core public at /api, a third -f on both commands` : name === "compose.hooks-public.yaml" ? `curl -fsSLO ${download(name)}    # optional: the plugins' webhooks public at /hooks, another -f on both commands` : name === "compose.grafana-public.yaml" ? `curl -fsSLO ${download(name)}    # optional: the observability profile's Grafana at /grafana on the stack's origin, beside /auth's sign-in (deploy/README.md says what that shares), another -f on every command` : name === "compose.grafana-port.yaml" ? `curl -fsSLO ${download(name)}    # optional: the observability profile's Grafana on 127.0.0.1:3000, an origin of its own (observability in COMPOSE_PROFILES, with GRAFANA_ADMIN_PASSWORD and OB1_MONITOR_DB_PASSWORD), another -f on every command` : `curl -fsSLO ${download(name)}`);
  }
  // The keys .env needs, minted by this release's own image: a release install has no checkout and no Bun (SMD-2287).
  if (!rehearsal) {
    lines.push(`docker run --rm --entrypoint bun ${names.server} keygen.ts --name laptop --scope write          # its line in MCP_ACCESS_KEYS; keep the key`);
    lines.push(`docker run --rm --entrypoint bun ${names.server} keygen.ts --name mcp-forwarder --scope forward   # its line in MCP_ACCESS_KEYS too, the key OB1_FORWARDER_KEY`);
    lines.push("# then put both lines, comma-separated, in .env's MCP_ACCESS_KEYS and the second key in OB1_FORWARDER_KEY, and:");
  }
  lines.push("docker compose -f compose.yaml -f compose.release.yaml pull");
  lines.push("docker compose -f compose.yaml -f compose.release.yaml up -d --wait");
  lines.push("```", "");
  lines.push(`The server's log carries preflight's row for the brain this release's migrator wrote: \`schema version   ${f.version} · highest migration ${f.range_hi}\`. \`deploy/smoke.sh <url> <key>\` checks a running stack over MCP.`, "");
  lines.push("## Images", "");
  lines.push("| Image | Digest |", "| --- | --- |");
  for (const kind of IMAGES) lines.push(`| \`${names[kind]}\` | ${n.digests[kind] ? `\`${n.digests[kind]}\`` : rehearsal ? "_built, not published_" : "_unknown_"} |`);
  lines.push(`| \`${f.ollama_image}\` | ${n.digests.ollama ? `\`${n.digests.ollama}\`` : "_unresolved_"} |`, "");
  lines.push(`Both OB1 images are built from this tag's tree (\`${f.server_dockerfile}\`, \`${f.migrate_dockerfile}\`) for linux/amd64 and linux/arm64; the overlay pins each by digest, and Ollama by the digest its tag (\`${f.ollama_image}\`, deploy/compose.yaml) resolved to when the release ran.`, "");
  lines.push(`## What the review passes caught`, "");
  lines.push(`\`scripts/mechanism-yield.ts\`${n.yieldWindow ? ` ${n.yieldWindow}` : ""}: which mechanism — a cold read, running it, a mutant, a walkthrough, a gate — found each finding recorded in this window's review-pass commits.`, "");
  if (shape.yieldTable) lines.push("<details><summary>The table</summary>", "", "```", n.yieldText.trimEnd(), "```", "", "</details>", "");
  else lines.push(`The table is ${rehearsal ? `\`${f.yield_asset}\` in the run's artifact` : `the release's \`${f.yield_asset}\` ([download](${download(f.yield_asset)}))`}, kept out of these notes for GitHub's limit on their length.`, "");
  return lines.join("\n");
}

/** `key=value` lines for GITHUB_OUTPUT; a value with a newline uses the delimiter form. */
export function githubOutput(facts: Facts): string {
  let out = "";
  for (const [k, v] of Object.entries(facts)) {
    if (v.includes("\n")) out += `${k}<<__OB1_EOF__\n${v}\n__OB1_EOF__\n`;
    else out += `${k}=${v}\n`;
  }
  return out;
}

// ── I/O ──────────────────────────────────────────────────────────────────────

function git(args: string[]): string | null {
  try { return execFileSync("git", args, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); }
  catch { return null; }
}

function readInput(mode: "tag" | "rehearsal", tag: string | undefined, owner: string): FactsInput {
  const migrationNumbers = readdirSync(join(ROOT, "db", "migrations")).filter((f) => /^\d{3}_.*\.sql$/.test(f)).map((f) => Number(f.slice(0, 3)));
  const head = git(["rev-parse", "HEAD"]) ?? "unknown";
  const onMain = git(["rev-parse", "--verify", "-q", "origin/main"]) === null ? null : git(["merge-base", "--is-ancestor", "HEAD", "origin/main"]) !== null;
  // Every compose file under deploy/ but the job's own overlay, which a
  // previous step of the same run may have written there.
  const composeFiles = Object.fromEntries(readdirSync(join(ROOT, "deploy")).filter((f) => /^compose.*\.ya?ml$/.test(f) && f !== "compose.release.yaml").map((f) => [f, readFileSync(join(ROOT, "deploy", f), "utf8")]));
  return {
    mode, tag, owner, head,
    releases: readReleases(),
    brainVersion: BRAIN_VERSION,
    migrationNumbers,
    changes: readChanges(ROOT),
    composeFiles,
    headOnMain: onMain,
    tagExists: (t) => git(["rev-parse", "--verify", "-q", `refs/tags/${t}`]) !== null,
  };
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const flag = (name: string) => process.argv.includes(`--${name}`);

function usage(): never {
  console.error("usage: bun scripts/release-artifacts.ts facts|compose|notes (--tag vX.Y.Z | --rehearsal) [--out FILE] [--owner OWNER] [--ollama-digest sha256:…] [--server-digest sha256:…] [--migrate-digest sha256:…] [--yield FILE]\n       bun scripts/release-artifacts.ts --self-check");
  process.exit(2);
}

// ── Self-check ───────────────────────────────────────────────────────────────

function selfCheck(): number {
  let bad = 0;
  const ok = (cond: boolean, label: string) => { if (!cond) { console.error(`FAIL ${label}`); bad++; } };
  const composeGood = "x-ollama-image: &o ollama/ollama:0.34.3\nservices:\n  ollama:\n    image: *o\n";
  const release: Release = { version: "1.0.0+upstream.9543c29", range: [1, 48], server: "abcdef12", upstream: "9543c29", date: "2026-09-30", tickets: ["SMD-1"], changes: [104, 105], frozenShas: {} };
  const numbered = (ns: number[]) => ns.map((n) => ({ name: `${pad3(n)}-x.md`, n, heading: { n, title: "x (SMD-1)" }, text: "", lines: 1 }));
  const base: FactsInput = { mode: "tag", tag: "v1.0.0", releases: [release], brainVersion: release.version, migrationNumbers: Array.from({ length: 48 }, (_, i) => i + 1), changes: { numbered: numbered([103, 104, 105]), fragments: [] }, composeFiles: { "compose.yaml": composeGood }, owner: "MHarris-SgyMd", headOnMain: true, head: "abcdef1234567890", tagExists: () => true };

  ok(coreOf("1.2.3+upstream.abc") === "1.2.3" && tagFor("1.2.3+upstream.abc") === "v1.2.3", "core and tag drop the build metadata");
  ok(imageNames("MHarris-SgyMd").server === "ghcr.io/mharris-sgymd/ob1-server" && imageNames("X").migrate === "ghcr.io/x/ob1-migrate", "image names lower-case the owner");
  ok(ollamaImageOf(composeGood) === "ollama/ollama:0.34.3", "the Ollama pin is read from the anchor");
  ok(ollamaImageOf("x-ollama-image: ollama/ollama:latest\n") === null && ollamaImageOf("services: {}\n") === null && ollamaImageOf(": :\n  - [") === null, "latest, no anchor and unparseable YAML are no pin");

  const good = releaseFacts(base);
  ok(good.problems.length === 0, `a matching tag, manifest, tree and pin release cleanly (${good.problems.join("; ")})`);
  ok(good.facts.version === release.version && good.facts.core === "1.0.0" && good.facts.tag === "v1.0.0" && good.facts.image_tag === "1.0.0" && good.facts.server_image === "ghcr.io/mharris-sgymd/ob1-server:1.0.0" && good.facts.range_hi === "048" && good.facts.change_files === "104-x.md 105-x.md" && good.facts.previous_tag === "" && good.facts.server === "abcdef12" && good.facts.date === "2026-09-30", "the facts: version, core, tag, image, range, change files, no previous release, the cut's server and date");
  ok(new RegExp(good.facts.preflight_row).test("  ✓  schema version            1.0.0+upstream.9543c29 · highest migration 048") && !new RegExp(good.facts.preflight_row).test("schema version   1.0.0+upstream.9543c29 · highest migration 0481"), "the preflight row pattern matches the row and not a longer number");
  const mutants: [Partial<FactsInput>, string, string][] = [
    [{ tag: "1.0.0" }, "not v<MAJOR.MINOR.PATCH>", "a tag without the v"],
    [{ tag: "v1.1.0" }, "last release is 1.0.0+upstream.9543c29", "a tag naming another version"],
    [{ releases: [] }, "records no release", "an empty manifest"],
    [{ brainVersion: "0.0.0+upstream.9543c29" }, "BRAIN_VERSION is 0.0.0", "BRAIN_VERSION not bumped"],
    [{ migrationNumbers: Array.from({ length: 49 }, (_, i) => i + 1) }, "highest migration is 049", "a migration past the range"],
    [{ changes: { numbered: numbered([103, 104, 105]), fragments: [{ name: "smd-9.md", ticket: "SMD-9", text: "", lines: 1 }] } }, "still holds smd-9.md", "a fragment left in changes/"],
    [{ changes: { numbered: numbered([103, 104]), fragments: [] } }, "no 105-*.md", "a numbered change file missing"],
    [{ releases: [{ ...release, changes: undefined }] }, "records no change-file range", "an entry without `changes`"],
    [{ releases: [{ ...release, range: null }] }, "closes no migration range", "an entry with no range"],
    [{ headOnMain: false }, "not on origin/main", "a tag off main"],
    [{ headOnMain: null }, "cannot tell", "no origin/main to compare with"],
    [{ composeFiles: { "compose.yaml": "services: {}\n" } }, "does not pin Ollama", "no Ollama pin"],
    [{ composeFiles: { "compose.yaml": composeGood, "compose.other.yaml": "services:\n  ollama:\n    image: ollama/ollama:latest\n" } }, "deploy/compose.other.yaml names Ollama as something other than", "a second compose file naming Ollama without the anchor"],
    [{ composeFiles: { "compose.yaml": composeGood, "compose.other.yaml": "x-ollama-image: &o ollama/ollama:0.34.2\nservices:\n  ollama:\n    image: *o\n" } }, "names Ollama as `ollama/ollama:0.34.2`", "a second compose file pinning another tag"],
  ];
  for (const [over, phrase, why] of mutants) {
    const { problems } = releaseFacts({ ...base, ...over });
    ok(problems.length === 1 && problems[0].includes(phrase), `${why} is one problem naming it (${problems.join(" | ")})`);
  }
  const two = releaseFacts({ ...base, releases: [{ ...release, version: "0.9.0+upstream.9543c29", changes: [100, 103], range: [1, 44] }, release], changes: { numbered: numbered([100, 101, 102, 103, 104, 105]), fragments: [] } });
  ok(two.problems.length === 0 && two.facts.previous_tag === "v0.9.0", "the previous release's tag is the yield window's start");
  // SMD-3317: from 2.0.0 the version is plain, after a last 1.x release that carried the pin as build metadata.
  const plain = releaseFacts({ ...base, tag: "v2.0.0", brainVersion: "2.0.0", releases: [{ ...release, version: "1.9.0+upstream.9543c29", changes: [100, 103], range: [1, 44] }, { ...release, version: "2.0.0" }], changes: { numbered: numbered([100, 101, 102, 103, 104, 105]), fragments: [] } });
  ok(plain.problems.length === 0 && plain.facts.version === "2.0.0" && plain.facts.core === "2.0.0" && plain.facts.tag === "v2.0.0" && plain.facts.image_tag === "2.0.0" && plain.facts.previous_tag === "v1.9.0" && plain.facts.upstream === "9543c29"
    && new RegExp(plain.facts.preflight_row).test("  ✓  schema version            2.0.0 · highest migration 048") && !new RegExp(plain.facts.preflight_row).test("  ✓  schema version            2.0.0-rc.1 · highest migration 048"),
    `a plain 2.0.0 after 1.9.0+upstream.9543c29: its tag, image tag and preflight row, the previous tag v1.9.0, the pin still recorded as data (${plain.problems.join("; ")})`);
  ok(releaseFacts({ ...base, mode: "rehearsal", tag: undefined, tagExists: () => false }).facts.previous_tag === "" && releaseFacts({ ...base, mode: "rehearsal", tag: undefined }).facts.previous_tag === "v1.0.0", "a rehearsal names the last release's tag only when it exists — a cut's own rehearsal runs before its tag does (caught: run-it, the first cut's rehearsal)");
  const rehearsal = releaseFacts({ ...base, mode: "rehearsal", tag: undefined, releases: [], brainVersion: "0.0.0+upstream.9543c29", migrationNumbers: Array.from({ length: 47 }, (_, i) => i + 1), changes: { numbered: numbered([103]), fragments: [{ name: "smd-9.md", ticket: "SMD-9", text: "", lines: 1 }] }, headOnMain: false });
  ok(rehearsal.problems.length === 0 && rehearsal.facts.version === "0.0.0+upstream.9543c29" && rehearsal.facts.tag === REHEARSAL_TAG && rehearsal.facts.image_tag === REHEARSAL_TAG && rehearsal.facts.range_lo === "001" && rehearsal.facts.range_hi === "047" && rehearsal.facts.change_files === "" && rehearsal.facts.previous_tag === "", "a rehearsal on an unreleased tree: BRAIN_VERSION, the rehearsal tag, the whole migration range, no release checks");
  ok(releaseFacts({ ...base, mode: "rehearsal", composeFiles: { "compose.yaml": "services: {}\n" } }).problems.length === 1, "a rehearsal still wants the Ollama pin");
  ok(releaseFacts({ ...base, composeFiles: { "compose.yaml": composeGood, "compose.other.yaml": composeGood, "compose.host-ports.yaml": "services:\n  postgres:\n    ports: []\n" } }).problems.length === 0, "a second file with the same pin, and one naming no Ollama, are fine");
  const past = releaseFacts({ ...base, mode: "rehearsal", tag: undefined, migrationNumbers: Array.from({ length: 50 }, (_, i) => i + 1) });
  ok(past.problems.length === 0 && new RegExp(past.facts.preflight_row).test("  ✓  schema version            1.0.0+upstream.9543c29 + 049–050 unreleased · highest migration 050 — this server's tree carries them")
    && !new RegExp(past.facts.preflight_row).test("  !  schema version            the brain reports 1.0.0+upstream.9543c29 but its ledger reaches migration 050, past this server's tree (048) and that release's range (…048) — migrations applied beyond the version it names"),
    "a rehearsal on a tree two migrations past the last release expects preflight's OK row naming the unreleased tail, not the warning (caught: cold read; SMD-2070)");
  const pastOne = releaseFacts({ ...base, mode: "rehearsal", tag: undefined, migrationNumbers: Array.from({ length: 49 }, (_, i) => i + 1) });
  ok(new RegExp(pastOne.facts.preflight_row).test("  ✓  schema version            1.0.0+upstream.9543c29 + 049 unreleased · highest migration 049 — this server's tree carries it"), "…and one migration past names it alone");
  ok(good.facts.assets === "deploy/compose.yaml=compose.yaml deploy/compose.release.yaml=compose.release.yaml deploy/.env.example=env.example deploy/compose.api-public.yaml=compose.api-public.yaml deploy/compose.hooks-public.yaml=compose.hooks-public.yaml deploy/compose.grafana-port.yaml=compose.grafana-port.yaml deploy/compose.grafana-public.yaml=compose.grafana-public.yaml" && good.facts.yield_asset === "mechanism-yield.txt" && good.facts.head === "abcdef12", "the asset list, the yield name and the tag commit are facts");

  const overlay = renderComposeOverlay({ version: release.version, tag: "v1.0.0", rendered: "2026-09-30", images: { server: { ref: "ghcr.io/x/ob1-server:1.0.0", digest: "sha256:aa" }, migrate: { ref: "ghcr.io/x/ob1-migrate:1.0.0", digest: "sha256:bb" } }, ollamaImage: "ollama/ollama:0.34.3", ollamaDigest: "sha256:cc" });
  const parsed = Bun.YAML.parse(overlay) as { services: Record<string, { image: string; pull_policy?: string }> };
  ok(parsed.services.api.image === "ghcr.io/x/ob1-server:1.0.0@sha256:aa" && parsed.services.migrate.image === "ghcr.io/x/ob1-migrate:1.0.0@sha256:bb", "the overlay pins the two images by tag and digest");
  ok(parsed.services.migrate.pull_policy === "missing", "the overlay pulls the pinned migrator: compose.yaml's migrate is never pulled (SMD-2289 review pass 8)");
  ok(parsed.services.api.pull_policy === "missing" && !("server" in parsed.services), "the overlay pulls the pinned server image: compose.yaml's REST core, which builds it, never pulls it (SMD-2284 review pass 2), and there is no `server` service to pin (SMD-2287 PR 6b: an overlay naming one would add it)");
  ok(parsed.services["orchestration-runner-role"].image === parsed.services.migrate.image, "the orchestration role step runs the release's migrator, not a checkout's build (SMD-2289 review pass 7)");
  // Every service compose.yaml runs the server's or the migrator's checkout build in, read from the file, so the next one-shot on the migrator's image is not missed (SMD-1849 PR 3b review pass 1: pg-monitor-role was).
  const built = Object.entries((Bun.YAML.parse(readFileSync(join(ROOT, "deploy", "compose.yaml"), "utf8")) as { services: Record<string, { image?: string }> }).services).flatMap(([name, svc]) => {
    const kind = /^\$\{COMPOSE_PROJECT_NAME:-open-brain\}-(server|migrate)$/.exec(svc.image ?? "")?.[1] as "server" | "migrate" | undefined;
    return kind ? [[name, kind] as const] : [];
  });
  const unpinned = built.filter(([name, kind]) => parsed.services[name]?.image !== parsed.services[kind === "server" ? "api" : kind].image || parsed.services[name]?.pull_policy !== "missing").map(([name]) => name);
  ok(built.length >= 5 && unpinned.length === 0, `every service compose.yaml runs the server's or the migrator's checkout build in (${built.map(([n]) => n).join(", ")}) runs the release's image, pullable: ${unpinned.join(", ") || "none unpinned"}`);
  ok(parsed.services.api?.image === "ghcr.io/x/ob1-server:1.0.0@sha256:aa" && parsed.services.api?.pull_policy === "missing", "the REST core runs the release's server image, pullable — a release install has no checkout to build it from (SMD-2284 review pass 1)");
  ok(parsed.services.mcp?.image === parsed.services.api.image && parsed.services.mcp?.pull_policy === "missing", "the MCP server built on the REST core runs the release's server image, pullable (SMD-2287)");
  ok(parsed.services.ollama.image === "ollama/ollama@sha256:cc" && parsed.services["ollama-pull"].image === "ollama/ollama@sha256:cc" && overlay.includes("ollama/ollama:0.34.3 at release time"), "Ollama is pinned by digest for both services, the tag it came from beside it");
  ok(overlay.startsWith("# Daemonic Brain — release 1.0.0+upstream.9543c29 (tag v1.0.0)"), "the overlay's header names the release");
  // What the overlay sets beside the images and their pull policy, on any service but the proxy and its forwarder (SMD-2583), which carry every client's bytes: nothing. The workflows hold the same of a render, each on its own terms (SMD-2685), so a list here cannot widen them.
  const strays = (text: string) => { const d = Bun.YAML.parse(text) as Record<string, unknown> & { services: Record<string, Record<string, unknown>> }; return [...Object.keys(d).filter((k) => !k.startsWith("x-") && k !== "services"), ...Object.entries(d.services).flatMap(([s, v]) => Object.keys(v).filter((k) => s === "proxy" || s === "forwarder" || !["image", "pull_policy"].includes(k)).map((k) => `${s}.${k}`))]; };

  const dry = renderComposeOverlay({ version: "0.0.0+upstream.x", tag: REHEARSAL_TAG, rendered: "d", images: { server: { ref: "s:rehearsal" }, migrate: { ref: "m:rehearsal" } }, ollamaImage: "ollama/ollama:1", ollamaDigest: "sha256:cc" });
  ok((Bun.YAML.parse(dry) as { services: Record<string, { image: string }> }).services.api.image === "s:rehearsal" && dry.includes("REHEARSAL"), "a rehearsal overlay names the images by tag alone and says so");
  ok(strays(overlay).length === 0 && strays(dry).length === 0, `the overlay, a tag's and a rehearsal's, sets only images and their pull policy, and nothing on the proxy or its forwarder (SMD-2685, SMD-2583): ${[...strays(overlay), ...strays(dry)].join(", ")}`);

  const cl = "# Changelog\n\n## [Unreleased]\n\n_x_\n\n## [1.0.0] - 2026-09-30\n\n### Added\n- a thing (SMD-1)\n\n## [0.9.0] - 2026-09-01\n\n### Fixed\n- b\n\n[Unreleased]: u\n";
  ok(changelogSectionFor(cl, "1.0.0") === "### Added\n- a thing (SMD-1)" && changelogSectionFor(cl, "0.9.0") === "### Fixed\n- b" && changelogSectionFor(cl, "1.1.0") === null, "the changelog section for a version, and null for none");
  ok(changelogSectionFor("## [1.0.0] - 2026-09-30\n- x\n## [1.0.0-rc.1] - 2026-09-01\n- y\n", "1.0.0") === "- x", "1.0.0 does not read 1.0.0-rc.1's section");

  const notes = renderNotes({ facts: good.facts, changelogSection: "### Added\n- a thing (SMD-1)", digests: { server: "sha256:aa", migrate: "sha256:bb", ollama: "sha256:cc" }, yieldText: "== table ==\n", yieldWindow: "over the whole log" });
  ok(notes.includes("# Daemonic Brain 1.0.0+upstream.9543c29\n") && notes.includes("- a thing (SMD-1)") && notes.includes("releases/download/v1.0.0/compose.release.yaml") && notes.includes("`ghcr.io/mharris-sgymd/ob1-server:1.0.0` | `sha256:aa`") && notes.includes("`ollama/ollama:0.34.3` | `sha256:cc`") && notes.includes("/blob/v1.0.0/changes/") && notes.includes("104-x.md") && notes.includes("== table ==") && notes.includes("highest migration 048"), "the notes carry the changelog, the download lines, the digests, the change files, the yield and the preflight row");
  ok(["compose.api-public.yaml    # optional: the REST core", "compose.hooks-public.yaml    # optional: the plugins' webhooks", "compose.grafana-public.yaml    # optional: the observability profile's Grafana at /grafana on the stack's origin, beside /auth's sign-in", "compose.grafana-port.yaml    # optional: the observability profile's Grafana on 127.0.0.1:3000, an origin of its own (observability in COMPOSE_PROFILES, with GRAFANA_ADMIN_PASSWORD and OB1_MONITOR_DB_PASSWORD)"].every((line) => notes.includes(line)), "each optional overlay's download line says it is optional, Grafana's two what they need");
  ok(notes.includes("docker run --rm --entrypoint bun ghcr.io/mharris-sgymd/ob1-server:1.0.0 keygen.ts --name laptop --scope write") && notes.includes("docker run --rm --entrypoint bun ghcr.io/mharris-sgymd/ob1-server:1.0.0 keygen.ts --name mcp-forwarder --scope forward") && notes.includes("the key OB1_FORWARDER_KEY"), "the notes mint the keys with the release's own image, the MCP server's forward key among them: a release install has no checkout (SMD-2287)");
  const rn = renderNotes({ facts: rehearsal.facts, changelogSection: null, digests: {}, yieldText: "t", yieldWindow: "" });
  ok(!rn.includes("keygen.ts"), "a rehearsal's notes mint no key: they publish no image to mint it with");
  ok(rn.includes("— rehearsal") && rn.includes("_built, not published_") && !rn.includes("releases/download"), "rehearsal notes say what they are and offer no downloads");
  // SMD-4130: GitHub refuses a release body past NOTES_LIMIT; v2.0.0's was 143,644 characters.
  ok(NOTES_BUDGET < NOTES_LIMIT && changelogAnchor("2.0.0", "2026-11-06") === "200---2026-11-06", "the budget sits under GitHub's limit, and the anchor is the one GitHub gives `## [2.0.0] - 2026-11-06`");
  ok(notes.length <= NOTES_BUDGET && notes.includes("<details><summary>The table</summary>") && !notes.includes("too many for GitHub's limit"), "notes that fit keep the CHANGELOG section and the yield table inline");
  const bigYield = renderNotes({ facts: good.facts, changelogSection: "### Added\n- a thing (SMD-1)", digests: {}, yieldText: "y".repeat(NOTES_LIMIT), yieldWindow: "" });
  ok(bigYield.length <= NOTES_BUDGET && bigYield.includes("- a thing (SMD-1)") && !bigYield.includes("yyyy") && bigYield.includes("releases/download/v1.0.0/mechanism-yield.txt"), "a yield table past the budget becomes a link to its asset, and the CHANGELOG section stays");
  const bigLog = renderNotes({ facts: good.facts, changelogSection: `### Added\n- ${"c".repeat(NOTES_LIMIT)}`, digests: {}, yieldText: "== table ==\n", yieldWindow: "" });
  ok(bigLog.length <= NOTES_BUDGET && !bigLog.includes("cccc") && bigLog.includes(`/blob/v1.0.0/CHANGELOG.md${good.facts.date ? `#${changelogAnchor("1.0.0", good.facts.date)}` : ""}`) && bigLog.includes("releases/download/v1.0.0/mechanism-yield.txt"), "a CHANGELOG section past the budget becomes a link to it in CHANGELOG.md at the tag, the yield table linked too");
  const manyFiles = Array.from({ length: 2000 }, (_, i) => `${String(i).padStart(4, "0")}-${"x".repeat(60)}.md`).join(" ");
  const bigList = renderNotes({ facts: { ...good.facts, change_files: manyFiles }, changelogSection: "### Added\n- a thing (SMD-1)", digests: {}, yieldText: "== table ==\n", yieldWindow: "" });
  ok(bigList.length <= NOTES_BUDGET && bigList.includes("- a thing (SMD-1)") && !bigList.includes("/blob/v1.0.0/changes/0001-") && bigList.includes("2000 files, `0000-") && bigList.includes("/tree/v1.0.0/changes") && bigList.includes("attached to this release"), "a change-file list past the budget becomes a link to changes/ at the tag, before the CHANGELOG section is linked");
  let threw = false;
  try { renderNotes({ facts: { ...good.facts, server_image: "x".repeat(NOTES_LIMIT) }, changelogSection: "- a", digests: {}, yieldText: "t", yieldWindow: "" }); } catch { threw = true; }
  ok(threw, "notes still over the budget with everything linked are refused, not truncated");

  ok(githubOutput({ a: "1", b: "x\ny" }) === "a=1\nb<<__OB1_EOF__\nx\ny\n__OB1_EOF__\n", "GITHUB_OUTPUT lines, the delimiter form for a multi-line value");
  ok(ociLabels("server", { version: "1.0.0+upstream.x", head: "h", created: "c" }).split("\n").every((l) => /^org\.opencontainers\.image\.[a-z]+=.+$/.test(l)) && ociLabels("migrate", { version: "v", head: "h", created: "c" }).includes("title=ob1-migrate"), "OCI labels are key=value lines, the title per image");

  if (bad === 0) console.log("release-artifacts.ts self-check PASS");
  return bad === 0 ? 0 : 1;
}

// ── Entry ────────────────────────────────────────────────────────────────────

if (import.meta.main) {
  if (flag("self-check")) process.exit(selfCheck());
  const command = process.argv[2];
  if (!["facts", "compose", "notes"].includes(command ?? "")) usage();
  const rehearsal = flag("rehearsal");
  const tag = arg("tag");
  if (rehearsal === Boolean(tag)) usage(); // one of the two, not both, not neither
  const owner = arg("owner") ?? process.env.GITHUB_REPOSITORY_OWNER ?? "MHarris-SgyMd";
  const input = readInput(rehearsal ? "rehearsal" : "tag", tag, owner);
  const { problems, facts } = releaseFacts(input);
  if (problems.length) {
    console.error(`release-artifacts: ${rehearsal ? "this tree" : `${tag}`} cannot be released:\n`);
    for (const p of problems) console.error(`  - ${p}`);
    process.exit(1);
  }
  const digests = { server: arg("server-digest"), migrate: arg("migrate-digest"), ollama: arg("ollama-digest") };
  if (command === "facts") {
    const created = new Date().toISOString();
    for (const kind of IMAGES) facts[`${kind}_labels`] = ociLabels(kind, { version: facts.version, head: input.head, created });
    const text = githubOutput(facts);
    const out = arg("out");
    if (out) appendFileSync(out, text);
    process.stdout.write(text);
  } else if (command === "compose") {
    if (!digests.ollama) { console.error("compose needs --ollama-digest sha256:… (docker buildx imagetools inspect <image> --format '{{.Manifest.Digest}}')"); process.exit(1); }
    process.stdout.write(renderComposeOverlay({
      version: facts.version, tag: facts.tag, rendered: new Date().toISOString().slice(0, 10),
      images: { server: { ref: facts.server_image, digest: digests.server }, migrate: { ref: facts.migrate_image, digest: digests.migrate } },
      ollamaImage: facts.ollama_image, ollamaDigest: digests.ollama,
    }));
  } else {
    const yieldFile = arg("yield");
    if (!yieldFile || !existsSync(yieldFile)) { console.error("notes needs --yield <file> (scripts/mechanism-yield.ts's output)"); process.exit(1); }
    process.stdout.write(renderNotes({
      facts,
      changelogSection: changelogSectionFor(readFileSync(join(ROOT, "CHANGELOG.md"), "utf8"), facts.core),
      digests,
      yieldText: readFileSync(yieldFile, "utf8"),
      yieldWindow: facts.previous_tag ? `since ${facts.previous_tag}` : "over the whole log",
    }));
  }
}
