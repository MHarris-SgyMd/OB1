/**
 * github.ts — the runner's GitHub client, as a GitHub App (SMD-4087 cut 3b-1; docs/agent-runner.md decision 13, as the
 * maintainer amended it 2026-11-24). The App is installed on this repo alone. publish.ts's `GitHubClient` is the seam
 * this module fills: push the one branch, open the draft PR. Step 0's reconcile (reconcile.ts `PublishedGitHub`, cut
 * 3b-3b) adds the branch's deletion once its PR has closed, and the reads of a published run's PR (`prReads`), which
 * are a public repository's reads made as the dry run's are, never with the App's token.
 *
 * How it authenticates. The App's private key (`github-app.pem`, 0600, beside the runner's other secrets) signs a
 * nine-minute JWT, and the JWT buys an installation token that lasts an hour. Each token is asked for with the least
 * the publish needs: this repo alone, `contents: write` (the push) and `pull_requests: write` (the PR), and nothing
 * else. GitHub grants a narrowed token only what was asked, so what the App itself holds is `setup.ts
 * check-github-app`'s to check; the client checks the answer all the same, and a token that comes back with more,
 * with less, or for another repository is revoked and refused unused. Every token is revoked once its step is done,
 * so none outlives the step by its hour.
 *
 * What the App can't do, by GitHub's own rules and not this code's: it holds no `workflows` permission, so a push that
 * touches `.github/workflows/` is refused; a tag ruleset (`.github/rulesets/tags.json`) keeps `v*` tags, and so
 * `release.yml`, the maintainer's; and a ruleset locking `main` to repository admins (`main-merge.json`) keeps a merge
 * the maintainer's whatever approvals the App holds. Those three are the design's prerequisites for the first live
 * publish, checked by `setup.ts check-github-app`. The bare repository's config, every scope git reads, is checked
 * against an allowlist before each push, so a proxy, TLS or URL-rewrite setting there can't redirect the token.
 *
 * What this code adds:
 *   - only a branch under the runner's prefix (`agent/smd-<n>-<slug>`) is pushed, by an explicit refspec, with no tags,
 *     no hooks and no force, so a branch already on GitHub at a commit this one doesn't descend from is a refusal,
 *     never an overwrite (one at an ancestor is fast-forwarded); a rework round's push (SMD-5327 PR 2b) is leased on
 *     the head the round read instead (pushRoundCommand), and pushed only once its head is checked to descend from it
 *     (`appClient` `pushRound`);
 *   - the token never sits in a URL or an argument: git reads it from its environment as an `http.extraheader`, scoped
 *     to `https://github.com/`, and every word that comes back is scrubbed of it before it is returned;
 *   - opening the PR is idempotent: an open PR from this branch, opened by the App, is answered as the PR.
 *
 * Every dependency is injected (the fetch, the clock, the git spawn), so the self-check (github-check.ts) runs it all
 * offline: a stand-in GitHub API, and a real push into a local bare repository.
 */

import { createPrivateKey, createSign } from "node:crypto";
import { GIT_SAFE, NOT_JSON, SAFE_REQUEST, TIME_LIMITS, gitEnv, jsonOf, type Fetch } from "./facts.ts";
import type { GitHubClient } from "./publish.ts";
import type { PublishedGitHub } from "./reconcile.ts";
import { shownText } from "./guard.ts";
import { ROUND_GIT } from "./round.ts";

/** The App's private key, beside the runner's other secrets. Not in dry-run.ts's KEY_FILES: it is several lines, and only the publish and `setup.ts check-github-app` read it. */
export const APP_KEY_FILE = "github-app.pem";
/** A private key as GitHub hands it out (PKCS#1) or as openssl converts it (PKCS#8): the armour, then base64 lines. */
export const PEM_SHAPE = /^-----BEGIN (RSA )?PRIVATE KEY-----\n(?:[A-Za-z0-9+/=]{1,80}\n)+-----END (RSA )?PRIVATE KEY-----$/;
/** The only branches the runner pushes: record.ts `branchFor`'s shape. */
export const PUSH_BRANCH = /^agent\/smd-[1-9][0-9]{0,6}-[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** The permissions an installation token is asked for. It may come back with these and `metadata: read` alone (APP_PERMISSIONS). */
export const TOKEN_PERMISSIONS = { contents: "write", pull_requests: "write" } as const;
/** All decision 13's App may hold: the two writes, and the metadata read GitHub gives every App. setup.ts checks the App against it. */
export const APP_PERMISSIONS: Record<string, string> = { ...TOKEN_PERMISSIONS, metadata: "read" };
/** The login the App's PRs carry. */
export const botLogin = (slug: string): string => `${slug}[bot]`;
/**
 * The commit identity the sessions use once the App is configured: its bot user's login and the noreply address GitHub
 * attributes to that user (`<user id>+<slug>[bot]@users.noreply.github.com`), so the commits the App pushes show as its
 * own. The user id is the bot user's (GET /users/<slug>[bot]), not the App's id; `setup.ts check-github-app` checks it.
 */
export const botIdentity = (slug: string, botUserId: string): { name: string; email: string } => ({ name: botLogin(slug), email: `${botUserId}+${botLogin(slug)}@users.noreply.github.com` });
/**
 * An installation token's shape, read as an opaque string: `ghs_` and what follows. Since 2026 GitHub mints the
 * stateless `ghs_<app id>_<JWT>` form, about 520 characters with `_`, `.` and `-` in it, and says to treat it as
 * opaque; the legacy form was 40. Bounded, and with nothing that could end a header line.
 */
export const INSTALLATION_TOKEN = /^ghs_[A-Za-z0-9._-]{36,4096}$/;
const API = "https://api.github.com";

/** The App, as the runner's config names it: its id, its installation on this repo, and the repo (owner/name). */
export type App = { appId: string; installationId: string; repo: string };

/** Base64url of bytes, as a JWT's parts are written. */
const b64url = (b: Buffer): string => b.toString("base64").replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");

/**
 * The App's JWT (RS256): issued a minute in the past for clock drift, good for nine minutes after that (GitHub's
 * ceiling is ten), with the App's id as its issuer.
 */
export function appJwt(appId: string, pem: string, nowMs: number): string {
  const iat = Math.floor(nowMs / 1000) - 60;
  const head = b64url(Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })));
  const claims = b64url(Buffer.from(JSON.stringify({ iat, exp: iat + 540, iss: appId })));
  const signer = createSign("RSA-SHA256");
  signer.update(`${head}.${claims}`);
  return `${head}.${claims}.${b64url(signer.sign(pem))}`;
}

/**
 * Whether a PEM is an RSA private key of 2048 bits or more that can sign a JWT (RS256), so a key that fits the shape but
 * not the maths, isn't RSA, or is short, is caught at install, and by live-run.ts before a publish. Whether it is this
 * App's key, only check-github-app can tell.
 */
export function canSign(pem: string): boolean {
  try {
    const key = createPrivateKey(pem);
    // GitHub's App keys are RSA, and the JWT is RS256: an EC key would sign, and GitHub would refuse what it signed.
    if (key.asymmetricKeyType !== "rsa" || (key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) return false;
    createSign("RSA-SHA256").update("probe").sign(key);
    return true;
  } catch {
    return false;
  }
}

/**
 * GitHub's words, or any value it sent, as one line fit to show: hidden code points (ESC, BEL, bidi controls) as
 * <U+XXXX>, whitespace closed so nothing starts a line of its own, cut at `max`. A value whose String() throws (a hostile
 * object) shows as such, never as a throw.
 */
export function said(value: unknown, max = 160): string {
  const s = rawText(value);
  // Cut far past `max` first, so a huge value isn't expanded whole; shownText then cuts at `max` code points.
  return shownText(s.length > max * 4 + 64 ? s.slice(0, max * 4 + 64) : s, max);
}

/** A value as a string, whole, never a throw: what to scrub before `said` cuts it. */
export function rawText(value: unknown): string {
  try {
    return typeof value === "string" ? value : String(value);
  } catch {
    return "(a value that can't be shown)";
  }
}

/** A thrown value's message, scrubbed of the token whole and then shown on one line. */
function errSaid(e: unknown, token: string | null = null): string {
  let m: unknown;
  try {
    m = (e as Error)?.message ?? e;
  } catch {
    m = e;
  }
  return said(scrubToken(rawText(m), token), 160);
}

/**
 * A text with the token taken out: as itself, its tail past `ghs_`, and in base64, padded or not, alone or in the
 * basic-auth form git sends (`x-access-token:<token>`); and any other GitHub token too. Scrub before cutting a text
 * short: a cut token no longer matches itself.
 */
export function scrubToken(text: string, token: string | null): string {
  let t = text;
  if (token) {
    const forms = [token, token.slice(4)];
    for (const raw of [`x-access-token:${token}`, token]) {
      const b64 = Buffer.from(raw).toString("base64");
      // Padded and unpadded. (Url-safe base64 is the unpadded form here: a token's characters, [A-Za-z0-9._-], never make + or /.)
      forms.push(b64, b64.replace(/=+$/, ""));
    }
    for (const f of forms.filter((x) => x.length >= 16).sort((a, b) => b.length - a.length)) t = t.split(f).join("…");
  }
  // No word boundary first: a token right after a letter or digit (`xghs_…`, a URL-encoded `%3Aghs_…`) is masked too.
  return t.replace(/(gh[pousr]_[A-Za-z0-9._-]{20,}|github_pat_[A-Za-z0-9_]{20,})/g, "gh…");
}

const init = (method: string, bearer: string, body?: unknown): RequestInit => ({
  ...SAFE_REQUEST,
  method,
  headers: {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "agent-runner",
    Authorization: `Bearer ${bearer}`,
    ...(body === undefined ? {} : { "Content-Type": "application/json" }),
  },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  signal: AbortSignal.timeout(TIME_LIMITS.request),
});

/** A refusal's parts: GitHub's `message`, and its `errors[]` messages (where a 422 says what failed validation). */
type Refusal = { text: string; errors: { message: string; field: string | null }[] };

/** GitHub's own words for a refusal, at most a line or two: its `message` and its `errors[]` messages, never the body whole. */
async function refusalOf(res: Response, what: string, token: string | null = null): Promise<Refusal> {
  const body = await jsonOf(res);
  const o = body !== NOT_JSON && body && typeof body === "object" ? (body as { message?: unknown; errors?: unknown }) : {};
  // Scrubbed of the token whole, then shown: a cut token no longer matches itself.
  const shown = (v: string): string => said(scrubToken(v, token), 160);
  const errors = Array.isArray(o.errors)
    ? (o.errors as { message?: unknown; field?: unknown; code?: unknown }[])
        .filter((e) => e && typeof e === "object" && (typeof e.message === "string" || typeof e.field === "string"))
        .slice(0, 3)
        .map((e) => ({ message: shown(typeof e.message === "string" ? e.message : `${String(e.field)} ${typeof e.code === "string" ? e.code : "invalid"}`), field: typeof e.field === "string" ? e.field : null }))
    : [];
  const parts = [typeof o.message === "string" ? shown(o.message) : "", ...errors.map((e) => e.message)].filter(Boolean);
  return { text: `GitHub answered ${res.status} (${what})${parts.length ? `: ${parts.join("; ")}` : ""}`, errors };
}
const refusal = async (res: Response, what: string, token: string | null = null): Promise<string> => (await refusalOf(res, what, token)).text;

/**
 * Whether GitHub's 422 to opening a PR is one no retry mends: no commits between the branch and its base, or a base it
 * won't take. Any other 422 is retried: an abuse limit, or a head GitHub doesn't see yet just after the push.
 */
export function prRefusalFinal(r: Refusal): boolean {
  return r.errors.some((e) => /no commits between/i.test(e.message) || e.field === "base") || /no commits between/i.test(r.text);
}

/** Revoke an installation token (DELETE /installation/token, with the token itself). Best-effort: a failure leaves it to expire within its hour. Never throws. */
export async function revokeToken(fetchImpl: Fetch, token: string): Promise<boolean> {
  try {
    const res = await fetchImpl(`${API}/installation/token`, init("DELETE", token));
    return res.status === 204;
  } catch {
    return false;
  }
}

/**
 * The repositories the installation reaches, for `setup.ts check-github-app`: read with a token minted for the whole
 * installation and `metadata: read` alone (a token narrowed to one repository lists only that one), then revoked.
 */
export async function installationRepos(fetchImpl: Fetch, app: App, pem: string, nowMs: number): Promise<{ ok: true; repos: string[]; revoked: boolean } | { ok: false; detail: string }> {
  let jwt: string;
  try {
    jwt = appJwt(app.appId, pem, nowMs);
  } catch {
    return { ok: false, detail: "the App's private key couldn't sign a JWT" };
  }
  let token: string | null = null;
  const read = async (): Promise<{ ok: true; repos: string[] } | { ok: false; detail: string }> => {
    const res = await fetchImpl(`${API}/app/installations/${app.installationId}/access_tokens`, init("POST", jwt, { permissions: { metadata: "read" } }));
    if (res.status !== 201) return { ok: false, detail: await refusal(res, "minting a metadata token") };
    const body = (await jsonOf(res)) as { token?: unknown } | typeof NOT_JSON;
    if (body === NOT_JSON || !body || typeof body.token !== "string" || !INSTALLATION_TOKEN.test(body.token)) {
      const trimmed = body !== NOT_JSON && body && typeof body.token === "string" ? body.token.trim() : "";
      if (trimmed.startsWith("ghs_") && trimmed.length < 65_536 && !/\s/.test(trimmed)) await revokeToken(fetchImpl, trimmed);
      return { ok: false, detail: "GitHub's answer carried no installation token of the expected shape" };
    }
    token = body.token;
    const repos: string[] = [];
    for (let page = 1; page <= 10; page++) {
      const list = await fetchImpl(`${API}/installation/repositories?per_page=100&page=${page}`, init("GET", token));
      if (!list.ok) return { ok: false, detail: await refusal(list, "listing the installation's repositories", token) };
      const got = (await jsonOf(list)) as { repositories?: { full_name?: unknown }[] } | typeof NOT_JSON;
      if (got === NOT_JSON || !got || !Array.isArray(got.repositories)) return { ok: false, detail: "GitHub answered the repository list with something that isn't one" };
      repos.push(...got.repositories.map((r) => said(r && typeof r === "object" ? r.full_name : r, 200)));
      if (got.repositories.length < 100) return { ok: true, repos };
    }
    return { ok: false, detail: "the installation reaches over 1,000 repositories" };
  };
  let result: { ok: true; repos: string[] } | { ok: false; detail: string };
  try {
    result = await read();
  } catch (e) {
    result = { ok: false, detail: `the repository list failed: ${errSaid(e, token)}` };
  }
  // Revoked once read, whatever the answer; whether the revoke landed is the caller's to say.
  const revoked = token ? await revokeToken(fetchImpl, token) : true;
  return result.ok ? { ...result, revoked } : { ok: false, detail: revoked ? result.detail : `${result.detail}; and its token couldn't be revoked (it expires within the hour)` };
}

export type TokenResult = { ok: true; token: string } | { ok: false; detail: string };

/**
 * An installation token for this repo alone, with `contents: write` and `pull_requests: write` alone. A token that
 * comes back with any other permission, any write beyond those two, without one of them, or for another repository,
 * is refused unused.
 */
export async function installationToken(fetchImpl: Fetch, app: App, pem: string, nowMs: number): Promise<TokenResult> {
  let jwt: string;
  try {
    jwt = appJwt(app.appId, pem, nowMs);
  } catch {
    return { ok: false, detail: "the App's private key couldn't sign a JWT (is github-app.pem the App's key?)" };
  }
  const name = app.repo.split("/")[1];
  let res: Response;
  try {
    res = await fetchImpl(`${API}/app/installations/${app.installationId}/access_tokens`, init("POST", jwt, { repositories: [name], permissions: TOKEN_PERMISSIONS }));
  } catch (e) {
    return { ok: false, detail: `the installation token request failed: ${errSaid(e)}` };
  }
  if (res.status !== 201) return { ok: false, detail: await refusal(res, "minting an installation token") };
  const body = await jsonOf(res);
  if (body === NOT_JSON || !body || typeof body !== "object") return { ok: false, detail: "GitHub answered the token request with a body that isn't a JSON object" };
  const b = body as { token?: unknown; expires_at?: unknown; permissions?: unknown; repositories?: unknown };
  if (typeof b.token !== "string" || !INSTALLATION_TOKEN.test(b.token)) {
    // A token of a shape this code doesn't know is still a live token: revoke it (trimmed of a stray line end) before refusing it.
    const trimmed = typeof b.token === "string" ? b.token.trim() : "";
    if (trimmed.startsWith("ghs_") && trimmed.length < 65_536 && !/\s/.test(trimmed)) await revokeToken(fetchImpl, trimmed);
    return { ok: false, detail: "GitHub's answer carried no installation token of the expected shape" };
  }
  const token = b.token;
  // Every check from here runs on GitHub's own values: one that throws (a hostile toString) must not leave the token live.
  try {
    const perms = b.permissions && typeof b.permissions === "object" && !Array.isArray(b.permissions) ? (b.permissions as Record<string, unknown>) : null;
    const extra = perms === null ? ["(none listed)"] : Object.entries(perms).filter(([k, v]) => APP_PERMISSIONS[k] !== v).map(([k, v]) => `${said(scrubToken(k, token), 60)}: ${said(scrubToken(rawText(v), token), 60)}`);
    const missing = perms === null ? [] : Object.entries(TOKEN_PERMISSIONS).filter(([k, v]) => perms[k] !== v).map(([k]) => k);
    if (extra.length || missing.length) {
      await revokeToken(fetchImpl, token);
      return { ok: false, detail: `the installation token's permissions aren't the publish's (${[...extra.slice(0, 8).map((e) => `more: ${e}`), ...missing.map((m) => `missing: ${m}`)].join(", ")}); refused unused` };
    }
    const repos = Array.isArray(b.repositories) ? (b.repositories as { full_name?: unknown }[]).map((r) => (r && typeof r === "object" ? r.full_name : undefined)) : null;
    if (!repos || repos.length !== 1 || typeof repos[0] !== "string" || repos[0].toLowerCase() !== app.repo.toLowerCase()) {
      await revokeToken(fetchImpl, token);
      return { ok: false, detail: `the installation token isn't for ${app.repo} alone; refused unused` };
    }
    return { ok: true, token };
  } catch {
    await revokeToken(fetchImpl, token);
    return { ok: false, detail: "GitHub's answer to the token request couldn't be read; the token was revoked unused" };
  }
}

/**
 * The config keys the runner's bare repository may carry: what `git init --bare` writes (`extensions.refstorage` with
 * the reftable format, Git 3.0's planned default), the `remote.origin.url` a repository made by `git clone --bare`
 * before SMD-4574 carries until its first sweep removes it (live-run.ts sweepBareRepo; a bare clone writes no
 * `remote.origin.fetch`, so none is allowed), the two run.ts sets, and `git maintenance register`'s strategy. A push
 * reads the repository's config, and a key outside this list (a proxy or TLS setting, a URL rewrite, a remote named by
 * the URL pushed to, an include, a credential helper, a command, an extension such as `worktreeConfig` that brings in
 * another file) could send the token elsewhere or run code. The runner writes none, so one there means tampering. An
 * allowlist, since a denylist missed `config.worktree` and `remote.<url>.url` (review pass 3).
 */
export const REPO_CONFIG_ALLOWED = /^(core\.(repositoryformatversion|filemode|bare|ignorecase|precomposeunicode|logallrefupdates|symlinks)|remote\.origin\.url|gc\.auto|maintenance\.(auto|strategy)|extensions\.(objectformat|refstorage))$/i;

/** The keys of `git config --show-scope --name-only --list` the push may not run with: any outside the allowlist, in any scope but the command line's (this call passes none of its own beyond the self-check's). */
export function repoConfigProblems(listing: string): string[] {
  return listing
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const tab = l.indexOf("\t");
      return tab < 0 ? { scope: "?", key: l } : { scope: l.slice(0, tab), key: l.slice(tab + 1) };
    })
    .filter(({ scope, key }) => scope !== "command" && !(scope === "local" && REPO_CONFIG_ALLOWED.test(key)))
    .map(({ scope, key }) => `${key} (${scope})`);
}

/** git's own words for a config file it cannot parse, the repository's or one it includes: `fatal: bad config line 3 in file /x` (git 2.54, under gitEnv's LANG=C). */
export const BAD_CONFIG = /\bbad config line \d+ in file\b/i;

/** One git invocation's result. */
export type GitOut = { code: number; stdout: string; stderr: string };
/** Run git with argv and env, from no repository's working directory; injected so the self-check can push to a local bare repository. */
export type GitSpawn = (argv: string[], env: Record<string, string>) => Promise<GitOut>;

/** The real spawn: /usr/bin/git, from `/`, ended at the request time limit's triple. */
export const realGitSpawn: GitSpawn = async (argv, env) => {
  const p = Bun.spawn(["/usr/bin/git", ...argv], { cwd: "/", env, stdout: "pipe", stderr: "pipe", timeout: TIME_LIMITS.request * 3 });
  const [stdout, stderr] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  return { code: (await p.exited) ?? -1, stdout, stderr };
};

/**
 * The push's argv and environment. The token rides in the environment as an `http.extraheader` scoped to
 * `https://github.com/` (git ≥ 2.31's GIT_CONFIG_COUNT), so it is in no URL git could echo and in no argument. The
 * environment is readable to this user's own processes (`ps eww`), which can read the key file anyway. The source is
 * the gated commit, not the branch's ref, so a ref moved after the gate pushes nothing the gate didn't check.
 * GIT_SAFE: https only, no credential helper, no redirect. Hooks off; no tags; no force; one explicit refspec.
 */
export function pushCommand(opts: { bareRepo: string; remote: string; branch: string; commit: string; token: string; home: string }): { argv: string[]; env: Record<string, string> } {
  const ref = `refs/heads/${opts.branch}`;
  return { argv: [...PUSH_ARGS(opts.bareRepo), opts.remote, `${opts.commit}:${ref}`], env: tokenEnv(opts.home, opts.token) };
}

/** git push's fixed words: GIT_SAFE, hooks off, no tags, no signing, from the bare repository, porcelain output. */
const PUSH_ARGS = (bareRepo: string): string[] => [...GIT_SAFE, "-c", "core.hooksPath=/dev/null", "-c", "push.followTags=false", "-c", "push.gpgSign=false", "-C", bareRepo, "push", "--porcelain", "--no-verify", "--no-follow-tags"];

/** git's environment with the token as an `http.extraheader` scoped to `https://github.com/` (pushCommand, deleteCommand). */
const tokenEnv = (home: string, token: string): Record<string, string> => ({
  ...gitEnv(home),
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
  GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`,
});

/**
 * The branch's deletion (cut 3b-3b), as pushCommand's push: the token in the environment, hooks off, no tags. It deletes
 * only while the branch is still at `expect`, the PR's head when it closed: git's lease (`--force-with-lease=<ref>:<sha>`)
 * makes GitHub compare and delete as one, so a commit someone pushed to the branch since is never deleted with it. The
 * lease is the delete's whole condition, never a force: a branch elsewhere is left.
 */
export function deleteCommand(opts: { bareRepo: string; remote: string; branch: string; expect: string; token: string; home: string }): { argv: string[]; env: Record<string, string> } {
  const ref = `refs/heads/${opts.branch}`;
  return { argv: [...PUSH_ARGS(opts.bareRepo), `--force-with-lease=${ref}:${opts.expect}`, opts.remote, `:${ref}`], env: tokenEnv(opts.home, opts.token) };
}

/** The branch the runner's PRs go into, whose workflows a run's push is read against (SMD-5306). */
const MAIN_BRANCH = "main";

/**
 * Where the bare repository keeps `main` as GitHub had it when the runner last fetched it (SMD-5327 PR 2b review pass
 * 6; the maintainer's call, 2026-12-18): `appClient` `fetchMain` writes it once FETCH_HEAD is read, and the sweep keeps
 * it (live-run.ts BARE_REFS_KEPT). The bare repository's `refs/heads/main` is the main checkout's `origin/main`,
 * copied with no network (live-run.ts ensureBareRepo), which lags GitHub until that checkout fetches; a round merges
 * GitHub's `main`, so the gate (gate.ts `againstMain`) proves a round's `main` by this ref or by that one. Outside
 * `refs/heads/`, so no clone of `main` (clone.ts CLONE_MAIN) and no branch listing takes it.
 */
export const GITHUB_MAIN_REF = "refs/runner/github-main";

/**
 * The fetch of `main` as GitHub has it now (SMD-5306), into the bare repository's FETCH_HEAD: the fetch writes no ref,
 * and only objects are added. `appClient` `fetchMain` then writes the commit under GITHUB_MAIN_REF, one ref the sweep
 * keeps beside `main` and the runner's `agent/` branches (live-run.ts sweepBareRepo; review pass 6). As pushCommand's
 * push: the token in the environment, GIT_SAFE, hooks off, no tags, no submodules, and no maintenance or commit-graph
 * write started by it.
 */
export function fetchMainCommand(opts: { bareRepo: string; remote: string; token: string; home: string }): { argv: string[]; env: Record<string, string> } {
  return {
    argv: [...GIT_SAFE, "-c", "core.hooksPath=/dev/null", "-c", "fetch.writeCommitGraph=false", "-c", "gc.auto=0", "-C", opts.bareRepo, "fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "--no-auto-maintenance", "--no-write-commit-graph", opts.remote, `refs/heads/${MAIN_BRANCH}`],
    env: tokenEnv(opts.home, opts.token),
  };
}

/**
 * The fetch of one commit, by its full id, as GitHub has it (SMD-5327 PR 2b; docs/agent-runner.md, "Responding to
 * review", "The base"): a rework round fetches the PR's head into the bare repository's FETCH_HEAD alone, as
 * fetchMainCommand fetches `main`: the token in the environment, GIT_SAFE, hooks off, no tags, no submodules, no
 * maintenance or commit-graph write, and no ref written (the id is the one refspec, with no destination). An id that
 * isn't a full commit id is refused here, before any argv is made: a name would fetch whatever the remote calls so.
 *
 * It guarantees only that the object is in the bare repository with FETCH_HEAD at it, NOT that GitHub holds it: where
 * the bare repository already holds the commit, git exits 0 without asking GitHub for it. The caller (round-run.ts
 * `roundBase`, SMD-5327 PR 2c-1) takes the PR's head from GitHub (`branchHead`) and compares it with the head the
 * runner last pushed, before the fetch.
 */
export function fetchCommitCommand(opts: { bareRepo: string; remote: string; commit: string; token: string; home: string }): { argv: string[]; env: Record<string, string> } {
  if (!COMMIT_ID.test(opts.commit)) throw new Error("refusing to fetch: the commit to fetch isn't a full commit id");
  const main = fetchMainCommand(opts);
  // fetchMainCommand's argv ends in `main`'s refspec: the id takes its place, the one refspec.
  return { argv: [...main.argv.slice(0, -1), opts.commit], env: main.env };
}

/**
 * A rework round's push (SMD-5327 PR 2b; docs, "The push"): the round's head to the PR's branch by an explicit refspec
 * (`<commit>:refs/heads/<branch>`, never `+`), with `--force-with-lease=refs/heads/<branch>:<expect>`, the head the
 * round started from, and never `--force`. The lease makes GitHub compare and swap as one: the push lands only over the
 * very head the round read, never over a branch someone moved, reset backwards or deleted since, where a plain push
 * would land on any ancestor. A lease that holds would also let a commit that doesn't descend from it through, so
 * `appClient`'s `pushRound` checks the descent before it runs this. Otherwise as pushCommand.
 */
export function pushRoundCommand(opts: { bareRepo: string; remote: string; branch: string; commit: string; expect: string; token: string; home: string }): { argv: string[]; env: Record<string, string> } {
  const ref = `refs/heads/${opts.branch}`;
  return { argv: [...PUSH_ARGS(opts.bareRepo), `--force-with-lease=${ref}:${opts.expect}`, opts.remote, `${opts.commit}:${ref}`], env: tokenEnv(opts.home, opts.token) };
}

/**
 * Read `git push --porcelain`'s line for a deletion: deleted (`-`), or refused (`!`: the lease found the branch elsewhere
 * or gone, or GitHub refused it), which the caller tells apart by reading where the branch is now. Anything else (git
 * failing before any ref) is retried.
 */
export function deleteOutcome(out: GitOut, branch: string): { deleted: true } | { deleted: false; refused: boolean; passing: boolean; detail: string } {
  const ref = `refs/heads/${branch}`;
  const line = out.stdout.split("\n").find((l) => (l.split("\t")[1] ?? "").endsWith(`:${ref}`));
  const flag = line?.[0];
  if (out.code === 0 && flag === "-") return { deleted: true };
  if (flag === "!") {
    const why = said(line?.split("\t")[2] ?? "rejected", 160);
    // GitHub's passing errors, as pushOutcome reads them, and git's own lease check (`stale info`: the branch wasn't
    // where it was expected when git looked): a retry may mend those.
    const passing = /^\[rejected\] \(stale info\)/.test(why) || /^\[remote failure\]/.test(why) || /internal server error|timed? ?out|try again|temporarily|unavailable|cannot lock ref/i.test(why);
    return { deleted: false, refused: true, passing, detail: `the delete of ${branch} was refused: ${why}` };
  }
  return { deleted: false, refused: false, passing: true, detail: `git push deleting ${branch} exited ${out.code}: ${said(out.stderr || out.stdout, 200)}` };
}

/** GitHub's words refusing a push that would create or update a workflow file without the `workflows` permission, as git's porcelain line gives them (seen 2026-12-14, SMD-5306). */
export const WORKFLOW_REFUSAL = /^\[remote rejected\] \(refusing to allow a GitHub App to create or update workflow\b/;

/**
 * Read `git push --porcelain`'s line for the ref: pushed (`*` a new branch, ` ` a fast-forward) or already there (`=`).
 * A forced update (`+`) is final and marked `overwritten`, whatever git's exit: the branch on GitHub was overwritten
 * with a commit that doesn't descend from where it was. The runner never asks for one (no `--force`, no `+` refspec,
 * and a round's head checked to descend from its lease first), so only a person can sort out what was overwritten
 * (SMD-5327 PR 2b review pass 1; before it, a `+` fell through to a failure to retry).
 * A refusal (`!`) is final when git says `rejected` (the branch is on GitHub at a commit this push doesn't descend
 * from) or `remote rejected` (GitHub refused it: a ruleset, a workflow file the App may not write, a hook), which only a
 * person can sort out, unless GitHub's words say it was passing (an internal error, a timeout, "try again"). A `remote
 * failure` is retried, as is git failing before any ref. A `remote rejected` in GitHub's words for a workflow file the
 * App may not write is final and marked `workflow`, whatever file it names (SMD-5306): the branch touches no `.github/`
 * path (the gate refuses one), so `main` changed a workflow since the run's base, and GitHub reads a new branch against
 * `main` as it is now. git's own `[rejected] (stale info)`, a lease that found the branch elsewhere or gone (a rework
 * round's push, `pushRoundCommand`), is final and marked `stale`, so a round tells a branch someone moved from GitHub
 * refusing the push (a ruleset, a hook) (SMD-5327 PR 2c-3a).
 */
export function pushOutcome(out: GitOut, branch: string): { ok: true } | { ok: false; final: boolean; detail: string; workflow?: true; overwritten?: true; stale?: true } {
  const ref = `refs/heads/${branch}`;
  // The line's middle field is `<source>:<destination>`; the source is the commit pushed, so match on the destination.
  const line = out.stdout.split("\n").find((l) => (l.split("\t")[1] ?? "").endsWith(`:${ref}`));
  const flag = line?.[0];
  if (out.code === 0 && (flag === "*" || flag === " " || flag === "=")) return { ok: true };
  if (flag === "+") return { ok: false, final: true, overwritten: true, detail: `the push of ${branch} was a forced update: the branch on GitHub was overwritten with a commit that doesn't descend from where it was (${said(line?.split("\t")[2] ?? "forced update", 160)})` };
  if (flag === "!") {
    const why = said(line?.split("\t")[2] ?? "rejected", 160);
    // Read first: GitHub's refusal of a workflow file is never a passing error, and the file it names is free text that
    // the passing words below could match (`pr-timeout.yml`).
    if (WORKFLOW_REFUSAL.test(why)) return { ok: false, final: true, detail: `GitHub refused the push of ${branch}: ${why}`, workflow: true };
    // The lease's own refusal, before the passing words below, as git words it alone: never a passing error.
    if (/^\[rejected\] \(stale info\)/.test(why)) return { ok: false, final: true, stale: true, detail: `the push was rejected of ${branch}: ${why}` };
    const passing = /^\[remote failure\]/.test(why) || /internal server error|timed? ?out|try again|temporarily|unavailable/i.test(why);
    const local = /^\[rejected\]/.test(why);
    return { ok: false, final: !passing, detail: `${local ? "the push was rejected" : passing ? "the push failed" : "GitHub refused the push"} of ${branch}: ${why}` };
  }
  return { ok: false, final: false, detail: `git push of ${branch} exited ${out.code}: ${said(out.stderr || out.stdout, 200)}` };
}

type PrRow = { number?: unknown; html_url?: unknown; user?: { login?: unknown } | null; head?: { ref?: unknown; repo?: { full_name?: unknown } | null } | null };

/** A PR row as `{number, url}`, when it is a PR of this repo from `branch` in this repo, opened by the App. */
function ourPr(row: PrRow, app: { repo: string; botLogin: string }, branch: string): { number: number; url: string } | null {
  if (typeof row?.number !== "number" || !Number.isInteger(row.number) || row.number <= 0) return null;
  // The URL whole: this repo's PR page and nothing after its number, which must be the row's own. A URL with a path out,
  // a look-alike character, a line break or markdown in it is not taken (it goes into a Linear comment and a record).
  const url = typeof row.html_url === "string" ? /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/([1-9][0-9]{0,9})$/.exec(row.html_url) : null;
  if (!url || url[1].toLowerCase() !== app.repo.toLowerCase() || Number(url[2]) !== row.number) return null;
  if (row.head?.ref !== branch || typeof row.head?.repo?.full_name !== "string" || row.head.repo.full_name.toLowerCase() !== app.repo.toLowerCase()) return null;
  if (typeof row.user?.login !== "string" || row.user.login.toLowerCase() !== app.botLogin.toLowerCase()) return null;
  return { number: row.number, url: url[0] };
}

/** The open PR from `branch`, opened by the App, if there is one. */
async function findOpenPr(fetchImpl: Fetch, app: App & { botLogin: string }, token: string, branch: string): Promise<{ found: { number: number; url: string } | null } | { error: string }> {
  const owner = app.repo.split("/")[0];
  const res = await fetchImpl(`${API}/repos/${app.repo}/pulls?state=open&per_page=10&head=${encodeURIComponent(`${owner}:${branch}`)}`, init("GET", token));
  if (!res.ok) return { error: await refusal(res, `the open PRs of ${branch}`, token) };
  const body = await jsonOf(res);
  if (!Array.isArray(body)) return { error: "GitHub answered the PR lookup with something that isn't a list" };
  for (const row of body as PrRow[]) {
    const pr = ourPr(row, app, branch);
    if (pr) return { found: pr };
  }
  return { found: null };
}

/** What the App client needs. `botLogin` is `<app slug>[bot]`, the login its PRs carry. */
export type AppClientDeps = {
  app: App & { botLogin: string };
  pem: string;
  fetch: Fetch;
  git: GitSpawn;
  /** The runner's bare repository, the branch's source. */
  bareRepo: string;
  /** An empty directory, git's HOME. */
  home: string;
  /** Where the branch goes; this repo on GitHub unless the self-check points it at a local bare repository. */
  remote?: string;
  now?: () => number;
};

/** A full commit id, SHA-1 or SHA-256. */
const COMMIT_ID = /^([0-9a-f]{40}|[0-9a-f]{64})$/;

/** Where a branch is on GitHub now (GET git/ref, with the App's token): its commit, or null when there is no such branch. */
async function branchAt(fetchImpl: Fetch, repo: string, token: string, branch: string): Promise<{ sha: string | null } | { error: string }> {
  const res = await fetchImpl(`${API}/repos/${repo}/git/ref/heads/${branch}`, init("GET", token));
  if (res.status === 404) return { sha: null };
  if (!res.ok) return { error: await refusal(res, `where ${branch} is`, token) };
  const body = (await jsonOf(res)) as { ref?: unknown; object?: { sha?: unknown } | null } | typeof NOT_JSON;
  if (body === NOT_JSON || !body || typeof body !== "object" || body.ref !== `refs/heads/${branch}` || typeof body.object?.sha !== "string" || !COMMIT_ID.test(body.object.sha)) {
    return { error: `GitHub answered where ${branch} is with something that isn't the branch's ref` };
  }
  return { sha: body.object.sha };
}

/**
 * What a rework round asks of the App (SMD-5327 PR 2b; docs/agent-runner.md, "Responding to review"). run.ts `run`
 * calls `branchHead`, `fetchCommit` and `fetchMain` through round-run.ts (PR 2c-1), and round-push.ts `roundPush` calls
 * `pushRound`, `branchHead` and `fetchMain` (PR 2c-3a); no live run calls any until PR 2d's `live-run --rework`:
 *   - `fetchCommit`: the PR's head, by its id, fetched into the bare repository (fetchCommitCommand), and FETCH_HEAD
 *     checked to be that very commit. That guarantees only the object in the bare repository with FETCH_HEAD at it,
 *     NOT that GitHub holds it: a commit the bare repository already holds is "fetched" with GitHub never asked. The
 *     caller (round-run.ts `roundBase`, PR 2c-1) takes the PR's head from GitHub (`branchHead`) and compares it with
 *     the head the runner last pushed. No ref is written: until the caller holds the commit under a ref the sweep keeps
 *     (live-run.ts BARE_REFS_KEPT), the next sweep may remove it. Never run at once with `fetchMain` on one bare
 *     repository: both fetch into its one FETCH_HEAD (`appClient`);
 *   - `pushRound`: the round's head pushed under a lease on the head the round started from (pushRoundCommand), after
 *     a check in the bare repository that it descends from that head, made before any token is minted;
 *   - `branchHead`: where the branch is on GitHub now, or null when it isn't there.
 * A failure says `final` when no retry mends it; the push's says `unsent` when it stopped before git ran (a refusal of the
 * bare repository's config among them, final), and `stale` when its lease found the branch elsewhere or gone (SMD-5327
 * PR 2c-3a): round-push.ts `roundPush` reads each.
 */
export type RoundGitHub = {
  fetchCommit: (sha: string) => Promise<{ ok: true } | { ok: false; detail: string; final?: true }>;
  pushRound: (opts: { branch: string; commit: string; expect: string }) => Promise<{ ok: true } | { ok: false; detail: string; final?: boolean; unsent?: true; workflow?: true; overwritten?: true; stale?: true }>;
  branchHead: (branch: string) => Promise<{ ok: true; sha: string | null } | { ok: false; detail: string }>;
};

/**
 * publish.ts's GitHubClient over the App, the branch's deletion step 0's reconcile makes once a published run's PR has
 * closed (cut 3b-3b), and a rework round's fetch, push and read of the branch (`RoundGitHub`, SMD-5327 PR 2b). Each call
 * mints its own token and revokes it when the step is done, so no token outlives its step. No call throws, and nothing
 * any returns carries the token.
 *
 * No other fetch into the bare repository may run while `fetchMain` does (SMD-5327 PR 2b review pass 12; widened by its
 * second tidy): every fetch there writes its one FETCH_HEAD, `fetchCommit`'s, a session's bundle imported (bundle.ts),
 * `ensureBareRepo`'s (live-run.ts) and the resume's (run.ts) alike, and while `fetchCommit` checks FETCH_HEAD is the
 * commit it asked for, `fetchMain` can't check which fetch wrote it, and keeps whatever it names as GITHUB_MAIN_REF,
 * the ref the gate proves `main` by. The bare repository's lock (live-run.ts lockBareRepo), held by a run, and a run's
 * calls one after another keep them apart today.
 */
export function appClient(d: AppClientDeps): GitHubClient & Pick<PublishedGitHub, "deleteBranch"> & RoundGitHub {
  const now = d.now ?? Date.now;
  const remote = d.remote ?? `https://github.com/${d.app.repo}.git`;
  const mintToken = () => installationToken(d.fetch, d.app, d.pem, now());
  /** The bare repository's own config is read by a push: one that could redirect the token is refused, before a token is minted. Null when it is safe. */
  const configProblem = async (verb: string): Promise<{ detail: string; final?: true } | null> => {
    let keys: GitOut;
    try {
      // Every scope git would read for the push (local, worktree, and any other), not the local file alone.
      keys = await d.git(["-C", d.bareRepo, "config", "--show-scope", "--name-only", "--list"], gitEnv(d.home));
    } catch (e) {
      return { detail: `reading the bare repository's config threw: ${errSaid(e)}` };
    }
    // A config git cannot parse ("fatal: bad config line 1 in file …") is the repository's own, or a file it includes
    // (include.path): the runner writes neither so, and no retry mends it. Final, as tampering (SMD-4750). Any other
    // failure of the listing stays a retry.
    if (keys.code !== 0 && BAD_CONFIG.test(keys.stderr)) return { final: true, detail: `refusing to ${verb} from a bare repository whose config git cannot read (${said(keys.stderr, 160)}): the runner writes no such config, so it was tampered with` };
    if (keys.code !== 0) {
      // git says other things for what an include can do (a circular one: "exceeded maximum include depth"; a file it
      // cannot open: "unable to access"), so the words are not asked. The repository's own file is listed with its
      // includes not followed: a key outside the allowlist there, `include.path` among them, is tampering whatever the
      // file it names does (review pass 1). Where that listing fails too, or names nothing, the first failure is a retry.
      const retry = { detail: `reading the bare repository's config exited ${keys.code}: ${said(keys.stderr, 160)}` };
      let own: GitOut;
      try {
        // By the file, from no repository: with -C git reads the repository's config, includes followed, before it lists, and dies the same way.
        own = await d.git(["config", "--file", `${d.bareRepo}/config`, "--no-includes", "--name-only", "--list"], gitEnv(d.home));
      } catch {
        return retry;
      }
      if (own.code !== 0) return retry;
      const named = repoConfigProblems(own.stdout.split("\n").filter((l) => l.trim()).map((l) => `local\t${l.trim()}`).join("\n"));
      return named.length ? { final: true, detail: `refusing to ${verb} from a bare repository whose config sets ${named.slice(0, 5).join(", ")}, and git could not read it whole (${said(keys.stderr, 120)}): the runner writes no such key, so it was tampered with` } : retry;
    }
    const risky = repoConfigProblems(keys.stdout);
    return risky.length ? { final: true, detail: `refusing to ${verb} from a bare repository whose config sets ${risky.slice(0, 5).join(", ")}: the runner writes no such key, so it was tampered with` } : null;
  };
  /** A push with a token of its own (pushCommand, pushRoundCommand), read by pushOutcome. No token, no push: nothing can have reached GitHub (`unsent`; live.ts says the branch wasn't pushed). */
  const pushWith = async (branch: string, command: (token: string) => { argv: string[]; env: Record<string, string> }): Promise<{ ok: true } | { ok: false; detail: string; final?: boolean; unsent?: true; workflow?: true; overwritten?: true; stale?: true }> => {
    const t = await mintToken();
    if (!t.ok) return { ok: false, unsent: true, detail: t.detail };
    try {
      const cmd = command(t.token);
      const raw = await d.git(cmd.argv, cmd.env);
      // Scrubbed before pushOutcome cuts anything short: a stateless token runs to about 520 characters, and a cut
      // one no longer matches itself.
      const out = { code: raw.code, stdout: scrubToken(raw.stdout, t.token), stderr: scrubToken(raw.stderr, t.token) };
      return pushOutcome(out, branch);
    } catch (e) {
      return { ok: false, detail: `git push threw: ${errSaid(e, t.token)}` };
    } finally {
      await revokeToken(d.fetch, t.token);
    }
  };
  /** A fetch into the bare repository's FETCH_HEAD alone (fetchMainCommand, fetchCommitCommand), with a token of its own, and the one commit FETCH_HEAD names after it. */
  const fetchHead = async (what: string, command: (token: string) => { argv: string[]; env: Record<string, string> }): Promise<{ ok: true; sha: string } | { ok: false; detail: string; final?: true }> => {
    const problem = await configProblem("fetch");
    if (problem) return { ok: false, detail: problem.detail, ...(problem.final ? { final: true as const } : {}) };
    const t = await mintToken();
    if (!t.ok) return { ok: false, detail: t.detail };
    try {
      const cmd = command(t.token);
      const raw = await d.git(cmd.argv, cmd.env);
      if (raw.code !== 0) return { ok: false, detail: `git fetch of ${what} exited ${raw.code}: ${said(scrubToken(raw.stderr || raw.stdout, t.token), 200)}` };
      // FETCH_HEAD names what this fetch brought: the one ref or commit asked for, so its one commit.
      const at = await d.git(["-C", d.bareRepo, "rev-parse", "--verify", "--end-of-options", "FETCH_HEAD^{commit}"], gitEnv(d.home));
      const sha = at.stdout.trim();
      return at.code === 0 && COMMIT_ID.test(sha) ? { ok: true, sha } : { ok: false, detail: `reading the fetched ${what} failed: ${said(at.stderr, 160) || `exit ${at.code}`}` };
    } catch (e) {
      return { ok: false, detail: `git fetch of ${what} threw: ${errSaid(e, t.token)}` };
    } finally {
      await revokeToken(d.fetch, t.token);
    }
  };
  return {
    async pushBranch({ branch, commit }) {
      if (!COMMIT_ID.test(commit)) return { ok: false, final: true, detail: "refusing to push: the commit to push isn't a full commit id" };
      if (!PUSH_BRANCH.test(branch)) return { ok: false, final: true, detail: `refusing to push ${JSON.stringify(said(branch, 80))}: the runner pushes only agent/smd-<n>-<slug>` };
      const problem = await configProblem("push");
      if (problem) return problem.final ? { ok: false, final: true, detail: problem.detail } : { ok: false, unsent: true, detail: problem.detail };
      return pushWith(branch, (token) => pushCommand({ bareRepo: d.bareRepo, remote, branch, commit, token, home: d.home }));
    },
    async fetchMain() {
      const r = await fetchHead(MAIN_BRANCH, (token) => fetchMainCommand({ bareRepo: d.bareRepo, remote, token, home: d.home }));
      if (!r.ok) return { ok: false, detail: r.detail };
      // Kept under a ref the sweep keeps, so the gate can prove a round's main by it (review pass 6). The runner's git
      // flags (round.ts ROUND_GIT: no hook, no auto gc or maintenance), and --no-deref, so a symbolic ref planted under
      // that name is replaced, never written through to the ref it names. A write that fails (a stale `.lock`, say) still
      // gives the commit FETCH_HEAD named, marked `kept: false` with why (review pass 7): a first run's step 7 reads it as
      // it did before the ref (run.ts ontoMain), so a workflow main changed still moves the commit onto main; a round
      // (round-run.ts `roundBase` and `mainAtStep7`, PR 2c-1) takes `kept: false` as a stop, since its gate can't prove
      // that main by the ref, save at step 7 for the very main the round merged, which the ref holds since the base.
      let kept: GitOut;
      try {
        kept = await d.git([...ROUND_GIT, "-C", d.bareRepo, "update-ref", "--no-deref", GITHUB_MAIN_REF, r.sha], gitEnv(d.home));
      } catch (e) {
        return { ok: true, sha: r.sha, kept: false, detail: `keeping the fetched main as ${GITHUB_MAIN_REF} threw: ${errSaid(e)}` };
      }
      return kept.code === 0 ? { ok: true, sha: r.sha, kept: true } : { ok: true, sha: r.sha, kept: false, detail: `keeping the fetched main ${r.sha.slice(0, 12)} as ${GITHUB_MAIN_REF} failed: ${said(kept.stderr, 160) || `exit ${kept.code}`}` };
    },
    async fetchCommit(sha) {
      if (!COMMIT_ID.test(sha)) return { ok: false, final: true, detail: "refusing to fetch: the commit to fetch isn't a full commit id" };
      const r = await fetchHead(sha.slice(0, 12), (token) => fetchCommitCommand({ bareRepo: d.bareRepo, remote, commit: sha, token, home: d.home }));
      if (!r.ok) return r;
      // FETCH_HEAD must name the very commit asked for: anything else is not the head the round would build on.
      return r.sha === sha ? { ok: true } : { ok: false, final: true, detail: `the fetch of ${sha.slice(0, 12)} left FETCH_HEAD at ${r.sha.slice(0, 12)}, another commit` };
    },
    async pushRound({ branch, commit, expect }) {
      if (!COMMIT_ID.test(commit) || !COMMIT_ID.test(expect)) return { ok: false, final: true, detail: "refusing to push: the commit to push, or the head it must descend from, isn't a full commit id" };
      if (!PUSH_BRANCH.test(branch)) return { ok: false, final: true, detail: `refusing to push ${JSON.stringify(said(branch, 80))}: the runner pushes only agent/smd-<n>-<slug>` };
      // A config that could redirect the token is refused before any token, so nothing reached GitHub: `unsent` too
      // (SMD-5327 PR 2c-3a), which a round reads, with `final`, as a push that ends it short.
      const problem = await configProblem("push");
      if (problem) return problem.final ? { ok: false, final: true, unsent: true, detail: problem.detail } : { ok: false, unsent: true, detail: problem.detail };
      // The descent first, in the bare repository and before any token: the lease alone would let a commit that doesn't
      // descend from the head the round read replace it (exit 0: an ancestor, 1: not one, anything else: git failing).
      let anc: GitOut;
      try {
        anc = await d.git(["-C", d.bareRepo, "merge-base", "--is-ancestor", expect, commit], gitEnv(d.home));
      } catch (e) {
        return { ok: false, unsent: true, detail: `reading whether ${commit.slice(0, 12)} descends from ${expect.slice(0, 12)} threw: ${errSaid(e)}` };
      }
      if (anc.code === 1) return { ok: false, final: true, unsent: true, detail: `refusing to push ${commit.slice(0, 12)} to ${branch}: it doesn't descend from ${expect.slice(0, 12)}, the head the round started from` };
      if (anc.code !== 0) return { ok: false, unsent: true, detail: `reading whether ${commit.slice(0, 12)} descends from ${expect.slice(0, 12)} failed: ${said(anc.stderr, 160) || `exit ${anc.code}`}` };
      // A lease GitHub finds stale (the branch moved, was reset or deleted since) is git's `[rejected] (stale info)`,
      // which pushOutcome reads as final, as it does a push that isn't a fast-forward.
      return pushWith(branch, (token) => pushRoundCommand({ bareRepo: d.bareRepo, remote, branch, commit, expect, token, home: d.home }));
    },
    async branchHead(branch) {
      if (!PUSH_BRANCH.test(branch)) return { ok: false, detail: `refusing to read where ${JSON.stringify(said(branch, 80))} is: the runner reads only its own agent/smd-<n>-<slug> branches` };
      const t = await mintToken();
      if (!t.ok) return { ok: false, detail: t.detail };
      try {
        const at = await branchAt(d.fetch, d.app.repo, t.token, branch);
        return "error" in at ? { ok: false, detail: scrubToken(at.error, t.token) } : { ok: true, sha: at.sha };
      } catch (e) {
        return { ok: false, detail: `reading where ${branch} is failed: ${errSaid(e, t.token)}` };
      } finally {
        await revokeToken(d.fetch, t.token);
      }
    },
    async openDraftPr({ title, head, base, body }) {
      if (!PUSH_BRANCH.test(head)) return { ok: false, final: true, detail: "refusing a PR whose head isn't an agent/smd-<n>-<slug> branch of this repo" };
      const t = await mintToken();
      if (!t.ok) return { ok: false, detail: t.detail };
      try {
        const before = await findOpenPr(d.fetch, d.app, t.token, head);
        if ("error" in before) return { ok: false, detail: scrubToken(before.error, t.token) };
        if (before.found) return { ok: true, ...before.found };
        const res = await d.fetch(`${API}/repos/${d.app.repo}/pulls`, init("POST", t.token, { title, head, base, body, draft: true }));
        if (res.status === 201) {
          const pr = ourPr((await jsonOf(res)) as PrRow, d.app, head);
          return pr ? { ok: true, ...pr } : { ok: false, detail: "GitHub opened a PR but answered with one that isn't the App's from this branch" };
        }
        const refused = await refusalOf(res, "opening the draft PR", t.token);
        const why = scrubToken(refused.text, t.token);
        if (res.status === 422) {
          // A lost answer to an earlier try: the PR exists. No commits between, a base GitHub won't take, or an open PR
          // from the branch that isn't the App's, is final; any other 422 (an abuse limit, a head GitHub doesn't see yet)
          // is retried, and so is a lookup that failed.
          const after = await findOpenPr(d.fetch, d.app, t.token, head);
          if ("error" in after) return { ok: false, detail: `${why}; then the lookup for an open PR failed: ${scrubToken(after.error, t.token)}` };
          if (after.found) return { ok: true, ...after.found };
          // A PR from the branch is open, but not the App's: a person opened one, or githubAppSlug names another App.
          if (refused.errors.some((e) => /already exists/i.test(e.message))) return { ok: false, final: true, detail: `${why}; the open PR from ${head} is not the App's (${d.app.botLogin}): a person opened one, or githubAppSlug is wrong` };
          return prRefusalFinal(refused) ? { ok: false, final: true, detail: why } : { ok: false, detail: why };
        }
        return { ok: false, detail: why };
      } catch (e) {
        return { ok: false, detail: `the PR request failed: ${errSaid(e, t.token)}` };
      } finally {
        await revokeToken(d.fetch, t.token);
      }
    },
    async deleteBranch(branch, expect) {
      if (!COMMIT_ID.test(expect)) return { ok: false, detail: "refusing to delete: the commit the branch should be at isn't a full commit id" };
      if (!PUSH_BRANCH.test(branch)) return { ok: false, left: true, detail: `refusing to delete ${JSON.stringify(said(branch, 80))}: the runner deletes only its own agent/smd-<n>-<slug> branches` };
      const problem = await configProblem("delete a branch");
      if (problem) return { ok: false, detail: problem.detail };
      const t = await mintToken();
      if (!t.ok) return { ok: false, detail: t.detail };
      try {
        const cmd = deleteCommand({ bareRepo: d.bareRepo, remote, branch, expect, token: t.token, home: d.home });
        const raw = await d.git(cmd.argv, cmd.env);
        const out = deleteOutcome({ code: raw.code, stdout: scrubToken(raw.stdout, t.token), stderr: scrubToken(raw.stderr, t.token) }, branch);
        if (out.deleted) return { ok: true, was: "deleted" };
        if (!out.refused) return { ok: false, detail: out.detail };
        // The lease found the branch elsewhere, or gone: which, GitHub says.
        const at = await branchAt(d.fetch, d.app.repo, t.token, branch);
        if ("error" in at) return { ok: false, detail: `${out.detail}; then reading where it is failed: ${scrubToken(at.error, t.token)}` };
        if (at.sha === null) return { ok: true, was: "gone" };
        // Still where its PR left it: refused by GitHub itself (a ruleset, a hook), which no retry mends, unless its words
        // say it was passing or it was git's lease check (the branch moved and came back between the two reads).
        if (at.sha === expect) return out.passing ? { ok: false, detail: `${out.detail} (it is still at ${expect.slice(0, 12)})` } : { ok: false, left: true, detail: `GitHub refused to delete ${branch}, still at ${expect.slice(0, 12)}: ${out.detail}` };
        return { ok: false, left: true, detail: `${branch} is at ${at.sha.slice(0, 12)} now, not ${expect.slice(0, 12)} where its PR closed: someone pushed to it` };
      } catch (e) {
        return { ok: false, detail: `deleting ${branch} failed: ${errSaid(e, t.token)}` };
      } finally {
        await revokeToken(d.fetch, t.token);
      }
    },
  };
}

/** What `prReads` takes: the hermetic fetch, the repo and the App's bot login, and the runner's read token (`github.token`) or null. */
export type ReadDeps = { fetch: Fetch; app: { repo: string; botLogin: string }; token: string | null };

/** A GitHub login, shown only when it is shaped like one (a bot's with its `[bot]`). */
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\[bot\])?$/;
/** A workflow run's conclusions that count as passing. */
const PASSED = new Set(["success", "skipped", "neutral"]);
/** How many pages of reviews or workflow runs a read takes before it says there are more than it reads. */
const READ_PAGES = 5;
/** The most commits GitHub lists for a PR (its REST API's own limit); a PR with as many is said to have more than were read. */
export const PR_COMMITS_LISTED = 250;

/**
 * What a workflow's first go at a commit came to (SMD-4091): `cancelled` apart from `failed`, since a later push to a
 * PR cancels the runs on the commit before it, and a job at its time limit or a person cancels a run too. `rerun`: the
 * run has been re-run since (GitHub lists it at a later attempt).
 */
export type FirstGo = { name: string; result: "passed" | "failed" | "cancelled" | "unfinished"; rerun: boolean };

/**
 * `prReads`' reads: step 0's (reconcile.ts `PublishedGitHub`, its branch deletion aside), and two for a report of a
 * run (SMD-4091, report.ts), the second of which step 0 also makes, to settle a rework round's push (SMD-5327 PR 2a):
 *   - `ciFirst`: what each workflow's first go at a commit came to (its oldest run there that wasn't superseded and
 *     that no person dispatched, at its first attempt, asked for by itself when the run has been re-run), and whether
 *     CI passes on the commit now, by each workflow's newest run;
 *   - `commits`: a PR's commits, oldest first, each by its id and how many parents it has (two or more: a merge);
 *     `more` when the PR has as many as GitHub lists, so some may be missing.
 */
export type PrReads = Omit<PublishedGitHub, "deleteBranch"> & {
  ciFirst: (sha: string) => Promise<{ ok: true; runs: number; first: FirstGo[]; passingNow: boolean } | { ok: false; detail: string }>;
  commits: (n: number) => Promise<{ ok: true; commits: { sha: string; parents: number }[]; more: boolean } | { ok: false; detail: string }>;
};

/**
 * The reads step 0's reconcile makes of a published run (cut 3b-3b, reconcile.ts `PublishedGitHub`): the run's PR, who
 * asked for changes on it, the App's PRs from its branch, the open PRs based on its branch, CI's runs on a commit, and
 * the PR's commits (to settle a rework round's push, SMD-5327 PR 2a); and the two a report of the run makes, the
 * commits again and CI's first go at a commit (`PrReads`). They read a public repository as the dry run does
 * (facts.ts): with the runner's read token when it has one, which raises GitHub's rate limit, else unauthenticated;
 * never with the App's token, which holds no read of CI (decision 13). Nothing they return is the agent's text:
 * GitHub's words go through `said`, and a login only when it is shaped like one. None throws.
 */
export function prReads(d: ReadDeps): PrReads {
  const repo = d.app.repo;
  const get = async (path: string, what: string): Promise<{ ok: true; body: unknown } | { ok: false; detail: string }> => {
    try {
      const res = await d.fetch(`${API}/repos/${repo}/${path}`, {
        ...SAFE_REQUEST,
        method: "GET",
        headers: { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "agent-runner", ...(d.token ? { Authorization: `Bearer ${d.token}` } : {}) },
        signal: AbortSignal.timeout(TIME_LIMITS.request),
      });
      // A spent rate limit in the runner's own words (as facts.ts `githubError`): GitHub's name the address asked from.
      if ((res.status === 403 || res.status === 429) && res.headers.get("x-ratelimit-remaining") === "0") return { ok: false, detail: `GitHub's rate limit is spent (${what})${d.token ? "" : ": a read token in the runner's github.token raises it from 60 requests an hour"}` };
      if (!res.ok) return { ok: false, detail: scrubToken(await refusal(res, what, d.token), d.token) };
      const body = await jsonOf(res);
      return body === NOT_JSON ? { ok: false, detail: `GitHub answered ${what} with a body that isn't JSON` } : { ok: true, body };
    } catch (e) {
      return { ok: false, detail: `reading ${what} failed: ${errSaid(e, d.token)}` };
    }
  };
  type CiRun = { id: number | null; name: string; status: string; conclusion: string | null; workflow: string; order: number; attempt: number; event: string };
  /** Every workflow run GitHub lists on a commit, each by its latest attempt. */
  const ciRuns = async (sha: string): Promise<{ ok: true; runs: CiRun[] } | { ok: false; detail: string }> => {
    if (!COMMIT_ID.test(sha)) return { ok: false, detail: "the commit to read CI on isn't a full commit id" };
    const runs: CiRun[] = [];
    for (let page = 1; ; page++) {
      const r = await get(`actions/runs?head_sha=${sha}&per_page=100&page=${page}`, `CI's runs on ${sha.slice(0, 12)}`);
      if (!r.ok) return r;
      const body = (r.body && typeof r.body === "object" ? r.body : {}) as { total_count?: unknown; workflow_runs?: unknown };
      if (!Array.isArray(body.workflow_runs) || typeof body.total_count !== "number") return { ok: false, detail: `GitHub answered CI's runs on ${sha.slice(0, 12)} with something that isn't a list of runs` };
      for (const w of body.workflow_runs as { name?: unknown; status?: unknown; conclusion?: unknown; head_sha?: unknown; workflow_id?: unknown; run_number?: unknown; id?: unknown; run_attempt?: unknown; event?: unknown }[]) {
        if (w?.head_sha !== sha) continue;
        // Scrubbed before the cut: a cut token no longer matches itself.
        const name = typeof w.name === "string" && w.name ? said(scrubToken(w.name, d.token), 80) : "a workflow";
        const order = typeof w.run_number === "number" ? w.run_number : typeof w.id === "number" ? w.id : 0;
        runs.push({ id: typeof w.id === "number" && Number.isSafeInteger(w.id) && w.id > 0 ? w.id : null, name, status: typeof w.status === "string" ? w.status : "", conclusion: typeof w.conclusion === "string" ? w.conclusion : null, workflow: typeof w.workflow_id === "number" || typeof w.workflow_id === "string" ? String(w.workflow_id) : `name:${name}`, order, attempt: typeof w.run_attempt === "number" ? w.run_attempt : 1, event: typeof w.event === "string" ? w.event : "" });
      }
      if (body.workflow_runs.length < 100 || page * 100 >= body.total_count) break;
      if (page === READ_PAGES) return { ok: false, detail: `${sha.slice(0, 12)} has more CI runs than the runner reads (${READ_PAGES * 100})` };
    }
    return { ok: true, runs };
  };
  // A run awaiting approval (`action_required`), one GitHub marked `stale`, or one with no conclusion hasn't finished.
  const done = (w: { status: string; conclusion: string | null }): boolean => w.status === "completed" && w.conclusion !== null && w.conclusion !== "action_required" && w.conclusion !== "stale";
  /** A run left waiting, queued or pending on its first attempt: it never started. */
  const parked = (w: CiRun): boolean => w.attempt <= 1 && ["queued", "waiting", "pending", "requested"].includes(w.status);
  /** How CI stands on a commit now, as step 0 reads it: each workflow's newest run, whether all have finished, and those that didn't pass. */
  const standing = (runs: CiRun[]): { judged: CiRun[]; finished: boolean; failed: string[] } => {
    // Each workflow's newest run alone: an older one cancelled when a newer started on the same commit (the workflows'
    // concurrency) was superseded, not failed.
    const latest = new Map<string, CiRun>();
    for (const w of runs) if ((latest.get(w.workflow)?.order ?? -1) < w.order) latest.set(w.workflow, w);
    const judged = [...latest.values()];
    // A re-run of an older run (a later attempt), or an older run still in progress, is still CI running on the
    // commit; an older run left waiting, queued or pending on its first attempt (superseded, an approval never given)
    // is not (SMD-4087 cut 3b-3b, review passes 3, 4).
    const finished = judged.length > 0 && judged.every(done) && runs.every((w) => w.status === "completed" || parked(w));
    return { judged, finished, failed: finished ? judged.filter((w) => !PASSED.has(w.conclusion as string)).map((w) => w.name) : [] };
  };
  return {
    async pr(n, branch) {
      const r = await get(`pulls/${n}`, `PR #${n}`);
      if (!r.ok) return r;
      const row = (r.body && typeof r.body === "object" ? r.body : {}) as PrRow & { state?: unknown; merged?: unknown; head?: { sha?: unknown } | null };
      if (ourPr(row, d.app, branch)?.number !== n) return { ok: false, detail: `PR #${n} isn't the App's PR from ${branch}` };
      const sha = row.head?.sha;
      if (typeof sha !== "string" || !COMMIT_ID.test(sha)) return { ok: false, detail: `GitHub answered PR #${n} without its head commit` };
      if (row.state === "open") return { ok: true, state: "open", head: sha };
      if (row.state === "closed" && typeof row.merged === "boolean") return { ok: true, state: row.merged ? "merged" : "closed", head: sha };
      return { ok: false, detail: `GitHub answered PR #${n} in a state the runner doesn't read (${said(scrubToken(rawText(row.state), d.token), 40)}, merged ${said(scrubToken(rawText(row.merged), d.token), 20)})` };
    },
    async prsFrom(branch) {
      const owner = repo.split("/")[0];
      const r = await get(`pulls?state=all&per_page=30&head=${encodeURIComponent(`${owner}:${branch}`)}`, `the PRs from ${branch}`);
      if (!r.ok) return r;
      if (!Array.isArray(r.body)) return { ok: false, detail: "GitHub answered the PR lookup with something that isn't a list" };
      const prs: { number: number; url: string; createdAt: string | null }[] = [];
      for (const row of r.body as (PrRow & { created_at?: unknown })[]) {
        const pr = ourPr(row, d.app, branch);
        if (pr) prs.push({ ...pr, createdAt: typeof row.created_at === "string" && Number.isFinite(Date.parse(row.created_at)) ? row.created_at : null });
      }
      return { ok: true, prs: prs.sort((a, b) => b.number - a.number) };
    },
    async basedOn(branch) {
      const r = await get(`pulls?state=open&per_page=10&base=${encodeURIComponent(branch)}`, `the open PRs based on ${branch}`);
      if (!r.ok) return r;
      if (!Array.isArray(r.body)) return { ok: false, detail: "GitHub answered the PR lookup with something that isn't a list" };
      const nums = (r.body as { number?: unknown }[]).map((p) => p?.number).filter((x): x is number => typeof x === "number" && Number.isInteger(x) && x > 0);
      return { ok: true, prs: nums };
    },
    async changesRequested(n) {
      // Each reviewer's latest verdict, in GitHub's order (oldest first): a comment alone changes none.
      const latest = new Map<string, { login: string; state: string }>();
      for (let page = 1; ; page++) {
        const r = await get(`pulls/${n}/reviews?per_page=100&page=${page}`, `PR #${n}'s reviews`);
        if (!r.ok) return r;
        if (!Array.isArray(r.body)) return { ok: false, detail: `GitHub answered PR #${n}'s reviews with something that isn't a list` };
        // A full fifth page may be the end: the sixth read says whether anything follows.
        if (page === READ_PAGES + 1 && r.body.length > 0) return { ok: false, detail: `PR #${n} has more reviews than the runner reads (${READ_PAGES * 100})` };
        for (const rv of r.body as { user?: { login?: unknown } | null; state?: unknown }[]) {
          const login = rv?.user?.login;
          const state = rv?.state;
          if (typeof login !== "string" || typeof state !== "string") continue;
          if (state === "APPROVED" || state === "CHANGES_REQUESTED" || state === "DISMISSED") latest.set(login.toLowerCase(), { login, state });
        }
        if (r.body.length < 100) break;
      }
      const by = [...latest.values()].filter((v) => v.state === "CHANGES_REQUESTED" && v.login.toLowerCase() !== d.app.botLogin.toLowerCase()).map((v) => (LOGIN.test(v.login) ? v.login : "someone"));
      return { ok: true, by };
    },
    async ci(sha) {
      const listed = await ciRuns(sha);
      if (!listed.ok) return listed;
      const now = standing(listed.runs);
      return { ok: true, finished: now.finished, runs: now.judged.length, failed: now.failed };
    },
    async ciFirst(sha) {
      const listed = await ciRuns(sha);
      if (!listed.ok) return listed;
      const now = standing(listed.runs);
      const byWorkflow = new Map<string, CiRun[]>();
      for (const w of listed.runs) byWorkflow.set(w.workflow, [...(byWorkflow.get(w.workflow) ?? []), w]);
      const first: FirstGo[] = [];
      for (const list of byWorkflow.values()) {
        // A run a person dispatched is no first go of a workflow that ran on the commit by itself: a dispatch before
        // the PR's own run would stand in for it (real: PR #61's commit 80b7985256fe, SMD-4091 review pass 4).
        const own = list.filter((x) => x.event !== "workflow_dispatch");
        const inOrder = [...(own.length > 0 ? own : list)].sort((x, y) => x.order - y.order);
        // An older first-attempt run that never ran or was cut off, with a newer run of its workflow after it on the
        // commit, was superseded (cancelled by the workflows' concurrency, left queued, awaiting an approval never
        // given, marked stale): the first go is the run after it. One still going is the first go, and hasn't
        // finished. A run that was re-run is read by its first attempt, whatever it is listed as now.
        const never = (x: CiRun): boolean => parked(x) || (x.attempt <= 1 && x.status === "completed" && ["cancelled", "action_required", "stale"].includes(x.conclusion as string));
        const w = inOrder.find((x, i) => i === inOrder.length - 1 || !never(x)) as CiRun;
        let at: { status: string; conclusion: string | null } = w;
        if (w.attempt > 1) {
          // GitHub lists a run by its latest attempt alone: its first is asked for by itself.
          if (w.id === null) return { ok: false, detail: `GitHub listed a re-run on ${sha.slice(0, 12)} with no id, so its first attempt can't be asked for` };
          const r = await get(`actions/runs/${w.id}/attempts/1`, `the first attempt of CI run ${w.id}`);
          if (!r.ok) return r;
          const body = (r.body && typeof r.body === "object" ? r.body : {}) as { id?: unknown; status?: unknown; conclusion?: unknown; run_attempt?: unknown };
          if (typeof body.status !== "string" || body.run_attempt !== 1 || body.id !== w.id) return { ok: false, detail: `GitHub answered the first attempt of CI run ${w.id} with something that isn't it` };
          at = { status: body.status, conclusion: typeof body.conclusion === "string" ? body.conclusion : null };
        }
        first.push({ name: w.name, result: !done(at) ? "unfinished" : PASSED.has(at.conclusion as string) ? "passed" : at.conclusion === "cancelled" ? "cancelled" : "failed", rerun: w.attempt > 1 });
      }
      return { ok: true, runs: first.length, first, passingNow: now.finished && now.failed.length === 0 };
    },
    async commits(n) {
      const commits: { sha: string; parents: number }[] = [];
      for (let page = 1; page <= Math.ceil(PR_COMMITS_LISTED / 100); page++) {
        const r = await get(`pulls/${n}/commits?per_page=100&page=${page}`, `PR #${n}'s commits`);
        if (!r.ok) return r;
        if (!Array.isArray(r.body)) return { ok: false, detail: `GitHub answered PR #${n}'s commits with something that isn't a list` };
        for (const c of r.body as { sha?: unknown; parents?: unknown }[]) {
          if (typeof c?.sha !== "string" || !COMMIT_ID.test(c.sha) || !Array.isArray(c.parents)) return { ok: false, detail: `GitHub answered PR #${n}'s commits with one that has no id or no parents` };
          commits.push({ sha: c.sha, parents: c.parents.length });
        }
        if (r.body.length < 100) break;
      }
      return { ok: true, commits, more: commits.length >= PR_COMMITS_LISTED };
    },
  };
}
