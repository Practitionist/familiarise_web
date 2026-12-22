# Auth pages: pr-1909

> Folder named after the pull request until it is renamed to the model that generated this design.

A phone brand header and dark-glass sign-in provider buttons across sign in, sign up, reset and verify, and the organisation invite page on semantic tokens.

From [#1909](https://github.com/Practitionist/familiarise_web/pull/1909), "Modernize public pages, global chrome, side panels, dialogs, and guided booking flows": branch `fix/public-pages-modern-ui` at `54b083ac6`, built on dev `55ad19948` (2026-10-13). Names predate the expert and learner renames and the UUIDv7 cutover, so this code does not compile against today's dev.

Files under `src/` keep their repository paths and end in `.txt`, so the build, linter, type checker and knip skip them. A `.css.diff.txt` file holds only the PR's change to that stylesheet. Tests, API routes, data loaders and PDF code stayed on the branch.

| File                                                                | What it is                   |
| ------------------------------------------------------------------- | ---------------------------- |
| `src/app/auth/AuthCardSkeleton.tsx.txt`                             | changed by the PR, 14 lines  |
| `src/app/auth/AuthFormSkeleton.tsx.txt`                             | changed by the PR, 18 lines  |
| `src/app/auth/forgot-password/page.tsx.txt`                         | changed by the PR, 193 lines |
| `src/app/auth/reset-password/page.tsx.txt`                          | changed by the PR, 260 lines |
| `src/app/auth/signin/page.tsx.txt`                                  | changed by the PR, 583 lines |
| `src/app/auth/signup/page.tsx.txt`                                  | changed by the PR, 580 lines |
| `src/app/auth/verify-email/page.tsx.txt`                            | changed by the PR, 317 lines |
| `src/app/organizations/invite/[token]/InviteAcceptSkeleton.tsx.txt` | changed by the PR, 23 lines  |
| `src/app/organizations/invite/[token]/page.tsx.txt`                 | changed by the PR, 539 lines |
| `src/components/auth/social-login-buttons.tsx.txt`                  | changed by the PR, 102 lines |
| `src/lib/auth-providers.ts.txt`                                     | changed by the PR, 25 lines  |
