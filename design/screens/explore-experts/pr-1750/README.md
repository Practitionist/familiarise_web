# Explore experts listing: pr-1750

> Folder named after the pull request until it is renamed to the model that generated this design.

One shared `ExploreHero` for all three Explore surfaces, Recommended (rating) as the default sort, the affiliation control as a real filter chip, and a slimmer expert card.

From [#1750](https://github.com/Practitionist/familiarise_web/pull/1750), "Explore redesign: unified heroes, Recommended sort, tabbed org profiles, collapsed program rails": branch `hotfix/unified-explore-cards` at `4a3ae1fb6`, built on dev `1a9bddc34` (2026-09-19). Names predate the expert and learner renames and the UUIDv7 cutover, so this code does not compile against today's dev.

Files under `src/` keep their repository paths and end in `.txt`, so the build, linter, type checker and knip skip them. A `.css.diff.txt` file holds only the PR's change to that stylesheet. Tests, API routes, data loaders and PDF code stayed on the branch.

| File                                                        | What it is                   |
| ----------------------------------------------------------- | ---------------------------- |
| `src/app/explore/experts/ExpertsInteractiveContent.tsx.txt` | changed by the PR, 234 lines |
| `src/app/explore/experts/components/ConsultantCard.tsx.txt` | changed by the PR, 479 lines |
| `src/app/explore/experts/components/SearchBar.tsx.txt`      | changed by the PR, 115 lines |
| `src/app/explore/experts/hooks/useExpertFilterChips.ts.txt` | changed by the PR, 267 lines |
| `src/app/explore/experts/page.tsx.txt`                      | changed by the PR, 112 lines |
| `src/app/explore/experts/utils.ts.txt`                      | changed by the PR, 172 lines |
