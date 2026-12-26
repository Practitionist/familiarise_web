# Netlify environment variables

Use this to audit the production variables, or after adding a service key. If the user names variables, focus on those and still flag anything broken.

**The local `.env` says which names the app needs. It does not supply production values.** It holds the non-production database and vendor values. Which names differ per context is in [the context table](../../../../docs/deployment/vendor-environment-separation.md#2-the-context-table). A value that differs comes from the owner, never from `.env`.

## Guardrails

- Never modify `.env`, and never copy Netlify values into it.
- Pass `--context production` to every `env:set` and `env:unset` meant for production. Without it `set` writes every context and `unset` removes the name everywhere.
- Report first, and wait for approval before any change.
- Never print a value. List names only; where a value must be described, give a prefix or length (URLs: host only).
- Never put a live secret on the command line, where the process list, shell history and transcript keep it. The owner enters it in the Netlify UI, stored as secret.
- Flag, never fix, what may be deliberate before launch: test payment keys, empty OAuth credentials, per-context values.

## Steps

1. Read the names in `.env`. If it is missing, stop.
2. Check the CLI is signed in (`npx netlify-cli status`; if not, ask the user to run `! npx netlify-cli login`).
3. List production names only:

   ```bash
   npx netlify-cli env:list --context production --json \
     | python3 -c "import sys,json; print('\n'.join(sorted(json.load(sys.stdin))))"
   ```

4. Sort every name:

   | Finding                                                                              | Action                                        |
   | ------------------------------------------------------------------------------------ | --------------------------------------------- |
   | In `.env`, missing in production                                                     | Check the context table, then propose         |
   | A `localhost`, `127.0.0.1` or `http://` value (`BETTER_AUTH_URL`, app URL, origins)  | Propose the production URL                    |
   | Local-only name on production (`SEED_PASSWORD`, `REDIS_URL`: prod uses Upstash REST) | Propose removal                               |
   | `NODE_ENV` not `production`, an empty or truncated value                             | Propose a fix for `NODE_ENV`; flag the others |
   | A secret-looking `NEXT_PUBLIC_*` value (it ships to the browser)                     | Flag as critical                              |
   | On Netlify only (`CI`, `NODE_VERSION`, injected build variables)                     | List, leave alone                             |

5. Check **presence in every context** for each secret a function or route reads at runtime. A name can exist and still be absent where the code runs, which once stopped the production ticker from authenticating:

   ```sh
   for k in CRON_SECRET; do for c in production branch-deploy deploy-preview; do
     printf "%-24s %-15s " "$k" "$c"; netlify env:get "$k" --context "$c" 2>/dev/null | tail -1 | grep -q "No value set" && echo UNSET || echo set
   done; done
   ```

6. Report one table (name, finding, proposed action) and stop for approval.
7. Apply the approved changes, then list names again.

## Netlify specifics

- One name, one value per context. Never two names for one secret, and never a vendor secret on `all`: that is production's value too. Novu is the exception by design: `NOVU_PRODUCTION_KEY` on production only, `NOVU_DEVELOPMENT_KEY` elsewhere (`lib/novu/secret-key.ts`).
- `CRON_SECRET` differs per context, so a preview cannot call production.
- A value held in `all` (for example `EMAIL_ALLOWLIST`) answers 422 to `setEnvVarValue`. Use a full PUT (`netlify api updateEnvVar`): read the key first and send back every existing context value and scope plus your change, because the PUT replaces them all.
- Quote values with `&` or JSON.
- A change takes effect at the **next deploy**. Scheduled functions run only on the published production deploy. Offer to deploy; do not do it unasked.

Finish by reporting what changed, what is still flagged and what you could not fix.
