## What changes

Three test-file header comments named a ticket number. The comment-archaeology guard (`scripts/ci/check-comment-archaeology.ts`) rejects that in any comment line added since `prod`, so the guard failed on `dev` itself and would stop the next release check.

The comments now state what the suites check, with no ticket number. No code or test logic changes.

- `__tests__/data/cf-join-loading.test.ts`
- `__tests__/payments/e-join-loading.test.ts`
- `__tests__/stream/stream-join-loading.test.ts`

## Verification

`tsx scripts/ci/check-comment-archaeology.ts origin/prod` exits 0 on this head (it exits 1 on `dev`). Prettier passes on the three files.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
