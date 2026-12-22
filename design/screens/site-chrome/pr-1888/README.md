# Site chrome: pr-1888

> Folder named after the pull request until it is renamed to the model that generated this design.

The Familiarise logo component and brand kit (`brand/`: wordmarks, symbols, favicon, Apple icon, social image), navbar and footer, dialog primitive, and error and maintenance pages.

From [#1888](https://github.com/Practitionist/familiarise_web/pull/1888), "Modernize Explore, pricing, booking, and landing UI": branch `ui/explore-booking-refresh` at `0a33bd0c0`, built on dev `55ad19948` (2026-10-13). Names predate the expert and learner renames and the UUIDv7 cutover, so this code does not compile against today's dev.

Files under `src/` keep their repository paths and end in `.txt`, so the build, linter, type checker and knip skip them. A `.css.diff.txt` file holds only the PR's change to that stylesheet. Tests, API routes, data loaders and PDF code stayed on the branch.

| File                                           | What it is                                                                           |
| ---------------------------------------------- | ------------------------------------------------------------------------------------ |
| `brand/`                                       | The brand kit the PR added under `public/brand/` (the zip pack stayed on the branch) |
| `src/app/error.tsx.txt`                        | changed by the PR, 138 lines                                                         |
| `src/app/layout.tsx.txt`                       | changed by the PR, 113 lines                                                         |
| `src/app/maintenance/page.tsx.txt`             | changed by the PR, 100 lines                                                         |
| `src/components/Footer.tsx.txt`                | changed by the PR, 401 lines                                                         |
| `src/components/Navbar.tsx.txt`                | changed by the PR, 949 lines                                                         |
| `src/components/brand/FamiliariseLogo.tsx.txt` | new in the PR, 32 lines                                                              |
| `src/components/ui/dialog.tsx.txt`             | changed by the PR, 123 lines                                                         |
| `src/lib/brand.ts.txt`                         | new in the PR, 5 lines                                                               |
