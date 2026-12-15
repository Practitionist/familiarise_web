# Explore organisations: pr-1750

> Folder named after the pull request until it is renamed to the model that generated this design.

The organisation directory on the shared hero, organisation cards without empty banners, and a tabbed organisation profile (`OrgProfileTabs`).

From [#1750](https://github.com/Practitionist/familiarise_web/pull/1750), "Explore redesign: unified heroes, Recommended sort, tabbed org profiles, collapsed program rails": branch `hotfix/unified-explore-cards` at `4a3ae1fb6`, built on dev `1a9bddc34` (2026-09-19). Names predate the expert and learner renames and the UUIDv7 cutover, so this code does not compile against today's dev.

Files under `src/` keep their repository paths and end in `.txt`, so the build, linter, type checker and knip skip them. A `.css.diff.txt` file holds only the PR's change to that stylesheet. Tests, API routes, data loaders and PDF code stayed on the branch.

| File                                                                        | What it is                   |
| --------------------------------------------------------------------------- | ---------------------------- |
| `src/app/explore/enterprise/organisations/OrgCard.tsx.txt`                  | changed by the PR, 157 lines |
| `src/app/explore/enterprise/organisations/[orgSlug]/OrgProfileTabs.tsx.txt` | new in the PR, 268 lines     |
| `src/app/explore/enterprise/organisations/[orgSlug]/page.tsx.txt`           | changed by the PR, 436 lines |
| `src/app/explore/enterprise/organisations/page.tsx.txt`                     | changed by the PR, 109 lines |
