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
# Bun with auto-install off, as the server's image has it and for its reason
# (SMD-4872; check 60): deploy/auth/'s three modules have no node_modules
# directory above them here, so Bun would fetch from npm a package one of them
# came to import. The build's resolve step below runs under it too.
ENV BUN_OPTIONS=--no-install
WORKDIR /app/evals/auth
ENV NODE_ENV=production
COPY --from=deps /app/evals/auth/node_modules ./node_modules
# Each module by its name, not evals/auth/*.ts: a COPY of a wildcard takes what
# the context holds, and one of a name fails for a file the root .dockerignore
# keeps out, where each has its `!` line (SMD-2435 PR 3c-3). These are the
# four this image's containers are started on (better-auth.ts, cimd.ts,
# proxy.ts, resources.ts) and policy.ts, which each of them imports. The
# POC's other modules run only on the host, from evals/eval-auth.ts, and are
# not here (SMD-4628).
COPY evals/auth/better-auth.ts evals/auth/cimd.ts evals/auth/policy.ts evals/auth/proxy.ts evals/auth/resources.ts \
     evals/auth/package.json ./
COPY deploy/auth/layout.ts deploy/auth/pages.ts deploy/auth/fetch-guard.ts /app/deploy/auth/
# The imports of each .ts module that the COPY of evals/auth's five brought
# are resolved here (SMD-4628), as the import runner's Dockerfile resolves its
# own: a module one of them imports and this file does not copy, or a package
# the lockfile does not install, fails the build and is named, not a container
# that dies at its start. The `./*.ts` is the shell's, of the image's own
# folder and not of the context. Its `./` makes a module whose name begins
# with a dash a file to the bundler: bare, such a name is read as a flag, and
# by the name the module is left out with its imports unresolved, the build
# fails without naming a module, or the flag takes effect on the other
# modules (SMD-4873). The runtime reads such a name as a flag too, so a
# container is started on one as `bun ./<name>`. A module of another
# extension, in a subfolder, or with a name that begins with a dot is resolved
# only where a module the step takes imports it. Not resolved: a computed
# import, a file opened by its path, and a package's files the bundler skips
# as unused. A package that a dependency imports lazily, outside a try, and
# that the lockfile leaves out fails here though the container would run:
# name that package with --external.
RUN bun build ./*.ts --target=bun --outdir=/tmp/resolve \
 && rm -rf /tmp/resolve
USER bun
