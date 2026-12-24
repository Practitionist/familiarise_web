# Netlify build memory runbook

Date: 2026-12-24.

## The one-paragraph version

`next build --turbopack` needs most of what a Netlify build machine has. Turbopack's memory is native, so `NODE_OPTIONS=--max-old-space-size` does not bound it, and source maps are the largest part that configuration can remove. Builds that upload no maps (deploy previews, branch deploys and `CI_LEAN_BUILD`) therefore turn Turbopack's source maps off as well as Sentry's, and Netlify's builds tell Turbopack's allocator to return freed memory at once. **A production build with source maps on still needs about 9.2 GiB**, which is not sure to fit; the choices are below.

## The machine

Netlify's [support guide](https://answers.netlify.com/t/support-guide-making-sure-your-builds-use-appropriate-resources-for-netlifys-build-system/5349) (reviewed July 2025) gives 8 GiB and 3 CPUs on Free and Starter, and "up to" 11 GiB and 6 CPUs on Pro. This has not been verified for this site: the build command prints `free -m` and `nproc` so that a build log shows it.

## Tell the deaths apart

| Signal in the log                                                                                                 | Phase             | What ran out                           |
| ----------------------------------------------------------------------------------------------------------------- | ----------------- | -------------------------------------- |
| `Next.js build worker exited with code: null and signal: SIGKILL` during `Creating an optimized production build` | Turbopack compile | The machine. Turbopack's native memory |
| `Killed`, exit 137, during `Generating static pages (N/M)`, no stack trace                                        | Prerender         | The machine. Lower the parallelism     |
| `FATAL ERROR: Reached heap limit`, exit 134, with a JavaScript stack                                              | Any Node process  | One V8 heap. Raise that cap            |

## What holds the peak down

| Setting                                                                                           | Where             | Effect                                                                                |
| ------------------------------------------------------------------------------------------------- | ----------------- | ------------------------------------------------------------------------------------- |
| `experimental.turbopackSourceMaps: false` when no maps are uploaded                               | `next.config.mjs` | About 2.5 GiB. Turbopack writes server maps in a production build unless this is off  |
| `MIMALLOC_PURGE_DELAY=0`                                                                          | `netlify.toml`    | About 0.8 GiB with maps on, 0.1 GiB with maps off. A setting of mimalloc, not Next.js |
| `staticGenerationMaxConcurrency: 2`, `cpus: 1`, `enablePrerenderSourceMaps: false` (Netlify only) | `next.config.mjs` | Bound the prerender phase. They do not change Turbopack's compile                     |

`turbopackSourceMaps` covers server and client maps together. No setting keeps the client maps and drops the server maps, and the server maps are what cost: client maps add about 0.2 GiB to them.

## Measured (2026-12-24)

GitHub Actions `ubuntu-latest` (4 vCPU, 16 GB), `npm run build` in a memory cgroup with swap off. The figure is anonymous plus kernel memory, so file cache is left out. One process, the Turbopack build worker, holds almost all of it.

| Build                                         | Peak             | Under an 8 GiB limit | Seconds    |
| --------------------------------------------- | ---------------- | -------------------- | ---------- |
| Preview with Turbopack maps on                | 9.78 to 9.81 GiB | Killed               | 171 to 271 |
| Preview, as configured                        | 7.19 to 7.23 GiB | Passes, 3 of 3       | 181 to 229 |
| Production with `CI_LEAN_BUILD=true`          | 7.17 to 7.22 GiB | Passes, 3 of 3       | 185 to 222 |
| Production with maps, without the purge delay | 9.99 GiB         | Killed               | 251        |
| Production with maps, as configured           | 9.21 to 9.27 GiB | Killed               | 225 to 303 |

Compare rows with each other rather than with one limit, since the builder's own is "up to" a figure.

These did not lower the peak with maps on: a V8 heap of 4096 or 3072 MB, two CPUs (`taskset -c 0,1`), `TOKIO_WORKER_THREADS` with `RAYON_NUM_THREADS`, `turbopackMemoryLimit`, `turbopackScopeHoisting: false`, `turbopackRemoveUnusedExports: false` and `next build --no-mangling`. `turbopackTreeShaking: true` fails the build with a Turbopack internal error. `turbopackMinify: false` reaches 7.69 GiB with the purge delay, but ships unminified browser code.

## Production with source maps

`CI_LEAN_BUILD=true` in Netlify's production context builds production without maps and without a Sentry release, at the cost of minified stack traces. It is the sure way to fit. Keeping maps needs more memory than the maps-off build, so it is one of the owner's choices:

- rely on the machine's size once a build log shows it;
- a Netlify build machine with more memory;
- building production on a GitHub Actions runner (16 GB on a public repository) and deploying the output to Netlify, which needs deploy, database and Sentry credentials there;
- Next.js 16: a trial build with maps peaked at 5.13 to 5.21 GiB and passed an 8 GiB limit, 3 of 3. Only the build was tried. It rejects `appDocumentPreloading`, which the cold-start guard sets, and deprecates `middleware.ts` and React 18.

Building the maps on one machine and deploying the build of another does not work: a build with maps off names its client chunks differently from one with maps on. Two builds of one commit with maps on match only when the build id and `NEXT_SERVER_ACTIONS_ENCRYPTION_KEY` are fixed.

## How to measure

Never run `next build` on a shared development machine. Use a temporary workflow on a branch of its own, with the `Build` job's placeholder environment and no secret, `NETLIFY=true` and the `CONTEXT` being tested. Make a cgroup, set `memory.max` and `memory.swap.max`, move the build's shell into it, and read `memory.stat` once a second and `memory.peak` at the end. Block Sentry's hosts in `/etc/hosts`. Repeat a result three times before relying on it.

The `Build` job in `ci.yaml` prints the largest process's peak in its summary and warns above 8000 MiB; the lean build read 7535 MiB when the line was added. It builds without maps and only on release runs, so read it as a growth signal.

## If it runs out of memory again, in order

1. Find the phase in the table above before changing anything.
2. Read the machine's size at the top of the build log.
3. Compare the `Build` job's figure with earlier releases. A rise means the module graph grew.
4. In the compile phase, check that the build is not generating maps it never uploads, then measure.
5. In the prerender phase, render the heaviest database-backed routes on demand (no `generateStaticParams`, with `revalidate`).
6. Otherwise take one of the production choices above.

## References

- `netlify.toml` and the `experimental` block of `next.config.mjs`
- `docs/decisions/2026-11-05-turbopack-production-build-for-source-maps.md`
- vercel/next.js#95744 (prerender workers drop `--max-old-space-size`)

## Deprecated & Superseded Approaches

- **webpack builds.** Compile ran in the parent process under the V8 heap cap, and lowering the cap from 6144 to 4096 MB made it fail earlier. Source-map tuning under webpack did not fit; see the decision record.
- **Treating every build OOM as prerender parallelism.** The static-phase settings fixed the webpack-era exit 137 and remain, but they do not touch the Turbopack compile.
- **Disabling only Sentry's source maps off production.** Turbopack still generated server maps, so previews paid for maps nobody received.
