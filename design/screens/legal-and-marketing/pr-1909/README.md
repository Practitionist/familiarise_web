# Legal and marketing pages: pr-1909

> Folder named after the pull request until it is renamed to the model that generated this design.

`LegalEditorialLayout`: dark hero, policy switcher pills, at-a-glance cards and a sticky contents sidebar for privacy, terms and refund. Also the unsubscribe page and rebuilt pricing, about, contact, blog and support pages.

From [#1909](https://github.com/Practitionist/familiarise_web/pull/1909), "Modernize public pages, global chrome, side panels, dialogs, and guided booking flows": branch `fix/public-pages-modern-ui` at `54b083ac6`, built on dev `55ad19948` (2026-10-13). Names predate the expert and learner renames and the UUIDv7 cutover, so this code does not compile against today's dev.

Files under `src/` keep their repository paths and end in `.txt`, so the build, linter, type checker and knip skip them. A `.css.diff.txt` file holds only the PR's change to that stylesheet. Tests, API routes, data loaders and PDF code stayed on the branch.

| File                                                    | What it is                   |
| ------------------------------------------------------- | ---------------------------- |
| `src/app/(pages)/LegalEditorialLayout.tsx.txt`          | new in the PR, 395 lines     |
| `src/app/(pages)/about/page.tsx.txt`                    | changed by the PR, 281 lines |
| `src/app/(pages)/become-an-expert/page.tsx.txt`         | changed by the PR, 384 lines |
| `src/app/(pages)/contactus/ContactForm.tsx.txt`         | changed by the PR, 306 lines |
| `src/app/(pages)/contactus/page.tsx.txt`                | changed by the PR, 231 lines |
| `src/app/(pages)/email/unsubscribe/page.tsx.txt`        | changed by the PR, 205 lines |
| `src/app/(pages)/pricing/page.tsx.txt`                  | changed by the PR, 428 lines |
| `src/app/(pages)/privacy/page.tsx.txt`                  | changed by the PR, 721 lines |
| `src/app/(pages)/refund/page.tsx.txt`                   | changed by the PR, 829 lines |
| `src/app/(pages)/terms/page.tsx.txt`                    | changed by the PR, 639 lines |
| `src/app/blog/page.tsx.txt`                             | changed by the PR, 306 lines |
| `src/app/support/[category]/[slug]/page.tsx.txt`        | changed by the PR, 294 lines |
| `src/app/support/_components/SupportArticleToc.tsx.txt` | new in the PR, 106 lines     |
| `src/app/support/_components/SupportSearch.tsx.txt`     | changed by the PR, 127 lines |
| `src/components/support/PlatformSupportSheet.tsx.txt`   | changed by the PR, 867 lines |
| `src/hooks/use-scroll-spy.ts.txt`                       | new in the PR, 130 lines     |
