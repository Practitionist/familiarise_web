# Handoff: Sentry review and the first two fixes

Written 2026-12-22. It covers one session only: the Sentry review and the two fixes below. Other sessions have their own handoff files. Temporary working note: delete it before the pull request for this branch merges.

## Goal

1. Go through the Sentry issues of the last 2 to 3 months and say which are fixed and which are pending.
2. Fix the most useful pending ones, one small pull request each, into `dev`.

## Where the work is

| Branch                                             | Fixes                | State                       |
| -------------------------------------------------- | -------------------- | --------------------------- |
| `fix/2611-unreadable-two-factor-secret` (this one) | #2611, Sentry WEB-CE | Pushed, no pull request yet |
| `fix/3163-wallet-key-reuse-expected`               | #3163, item 1 only   | Pushed, no pull request yet |

Both start from `dev` at `798e4d013`.

## Done

**Review.** Sentry could not be read, so this comes from GitHub issues, pull requests, earlier sweep notes and the code. "Fixed" means the code is in place, not that Sentry shows the errors have stopped.

| State                           | Items                                                                         |
| ------------------------------- | ----------------------------------------------------------------------------- |
| Fixed, on production            | WEB-75, 1G, AG, 99, AJ, 9W, AH, 9J, 4D, 7Z, CD, CF, CG                        |
| Fix in an open pull request     | #3775: WEB-73, 9T, A5, AK, A9, 1R, AF                                         |
| Merged to `dev` on 2026-12-22   | #3777, part of #3687                                                          |
| Fixed on the two branches above | WEB-CE (#2611), #3163 item 1                                                  |
| Pending                         | WEB-C9 (#3440), #2853, #3441 (18 slow-query issues), the rest of #2776, #3021 |

**Two-factor fix (this branch).** When a stored two-factor secret, or the backup codes, can't be decrypted with the current `BETTER_AUTH_SECRET`, verifying a code now answers 422 `TWO_FACTOR_SECRET_UNREADABLE` and tells the person to ask another administrator for a reset. Before, it was an empty 500 and "We couldn't reach the sign-in service".

- The check is in `lib/auth/two-factor-policy.ts` and runs from the existing `hooks.before`.
- `app/api/user/reauthenticate/route.ts` handles the code before counting a failure. Otherwise the new refusal would lock the account.
- One Sentry report per process, with a fixed fingerprint.

**Wallet fix (other branch).** A wallet adjustment key reused with a different amount still answers 409, but is reported as expected (`info`) instead of as an error. One option passed in `lib/api/organizations/wallet.ts`.

**Checks.**

| Check                                           | Two-factor                             | Wallet          |
| ----------------------------------------------- | -------------------------------------- | --------------- |
| New tests fail on the old code, pass on the new | Yes                                    | Yes             |
| Related suites                                  | 51 of 51 passed                        | 84 of 84 passed |
| ESLint, Prettier                                | Clean                                  | Clean           |
| `npx tsc --noEmit`                              | Started, no result yet; CI runs it too | Not run         |
| Full suite, preview QA                          | Not run                                | Not run         |

`__tests__/auth/config-pin.test.ts` has one failing case on the Windows machine used here ("boots a production runtime without keys"). It fails the same way on the wallet branch, which has no auth change. The cause was not looked into.

## Left to do

1. Get a clean `npx tsc --noEmit` on both branches, locally or from CI.
2. Open the two pull requests into `dev`: "Closes #2611" and "Part of #3163". Let CI run the full suite.
3. Preview QA of the two-factor page. It needs a throwaway operator account whose stored secret is made unreadable. Changing that row on `familiarise-dev` needs the owner's OK first. Without it, the real-instance test is the proof, and the pull request should say so.
4. Test Netlify skew protection, so a tab left open across a release keeps working.
   - It looks off today: pages on production and on a preview carry no `?dpl=` id.
   - The owner sets `NETLIFY_NEXT_SKEW_PROTECTION=true` for deploy previews only.
   - Then open a page with a server action, redeploy the same preview, and submit from the old tab.
5. Get read access to the company's Sentry organisation: an invite, or a token with `org:read`, `project:read` and `event:read`. The token in the local `.env` answers 401.
6. With access, list every issue seen in the last 90 days. Check that the "fixed" rows are quiet, count the lock races of #2853, check the `not-held` findings of #3440, and look for errors that have no GitHub issue.

## Key decisions

Decided by the owner:

- Build #2611 and #3163 item 1 first.
- Leave the checkout lock race (#2853) until Sentry shows how often it happens. It is payment code.
- Try skew protection on previews. Production is a separate decision.

Decided while building:

- The hook suggested in #2611, `onAPIError.onError`, is not used. In Better Auth 1.7.30 it can't change the response. A before-hook can, although the issue says otherwise.
- Only the decrypt call is inside the `try`, and no error message is matched, so a database failure still answers 500.
- A missing challenge, an unfinished setup and a lockout keep Better Auth's own answers. No attempt is spent on an unreadable secret.
- The copy doesn't suggest a backup code, because backup codes use the same key and normally fail too.
- `app/auth/two-factor/page.tsx` is unchanged, so the recovery panel in draft #3638 stays visible.

## Known limits

- An administrator with no other working administrator has nobody to ask until #3638 (recovery by email link) merges. The copy should mention that link once it does.
- A two-factor sign-in does about two more database reads.
- #3638 also edits `docs/authentication/errors.md` and `lib/labels/auth-errors.ts`, so expect a small conflict.
