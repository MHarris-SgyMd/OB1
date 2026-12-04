# The authorization-server POC's image (SMD-2285): the stand-ins, the CIMD
# host, the bait and the runner-up run `bun <file>` from it. The winner is the
# deploy's own image (deploy/auth/Dockerfile). Built from the REPO ROOT, the
# same Bun as server-portable/Dockerfile, because the runner-up renders the
# deploy's pages and fetches through its guard, and every piece reads the
# deploy's layout: deploy/auth/'s three dependency-free modules sit at the path
# the imports name. The root .dockerignore lets these files in.
FROM oven/bun:1.4.3-alpine AS deps
WORKDIR /app/evals/auth
COPY evals/auth/package.json evals/auth/bun.lock ./
RUN bun install --frozen-lockfile --production

FROM oven/bun:1.4.3-alpine
WORKDIR /app/evals/auth
ENV NODE_ENV=production
COPY --from=deps /app/evals/auth/node_modules ./node_modules
# Each module by its name, not evals/auth/*.ts: a COPY of a wildcard takes what
# the context holds, and one of a name fails for a file the root .dockerignore
# keeps out, where each has its `!` line (SMD-2435 PR 3c-3). The four a
# container is started on (better-auth.ts, cimd.ts, proxy.ts, resources.ts) and
# policy.ts, which each of them imports; the POC's other modules run on the
# host, from evals/eval-auth.ts, and are not here (SMD-4628).
COPY evals/auth/better-auth.ts evals/auth/cimd.ts evals/auth/policy.ts evals/auth/proxy.ts evals/auth/resources.ts \
     evals/auth/package.json ./
COPY deploy/auth/layout.ts deploy/auth/pages.ts deploy/auth/fetch-guard.ts /app/deploy/auth/
# A module one of the four imports and this file does not copy, or a package
# the lockfile does not install, fails the build here and is named, where it
# was a container that died at its start and an eval that timed out: every
# import resolved, as the import runner's Dockerfile does (SMD-4628).
RUN bun build better-auth.ts cimd.ts proxy.ts resources.ts --target=bun --outdir=/tmp/resolve \
 && rm -rf /tmp/resolve
USER bun
