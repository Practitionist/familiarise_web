# Site chrome: pr-1909

> Folder named after the pull request until it is renamed to the model that generated this design.

Navbar "Find an expert" button, dropdown overflow fix and phone drawer as a dialog; footer link dedupe; glass cookie bar; one overlay style across dialog, sheet and modal primitives; in-app back navigation; error, not-found and maintenance cards.

From [#1909](https://github.com/Practitionist/familiarise_web/pull/1909), "Modernize public pages, global chrome, side panels, dialogs, and guided booking flows": branch `fix/public-pages-modern-ui` at `54b083ac6`, built on dev `55ad19948` (2026-10-13). Names predate the expert and learner renames and the UUIDv7 cutover, so this code does not compile against today's dev.

Files under `src/` keep their repository paths and end in `.txt`, so the build, linter, type checker and knip skip them. A `.css.diff.txt` file holds only the PR's change to that stylesheet. Tests, API routes, data loaders and PDF code stayed on the branch.

| File                                                     | What it is                    |
| -------------------------------------------------------- | ----------------------------- |
| `src/app/error.tsx.txt`                                  | changed by the PR, 149 lines  |
| `src/app/globals.css.diff.txt`                           | changed by the PR, 121 lines  |
| `src/app/layout.tsx.txt`                                 | changed by the PR, 101 lines  |
| `src/app/maintenance/page.tsx.txt`                       | changed by the PR, 110 lines  |
| `src/app/not-found.tsx.txt`                              | changed by the PR, 33 lines   |
| `src/components/AnnouncementBar.tsx.txt`                 | changed by the PR, 125 lines  |
| `src/components/CookieConsent.tsx.txt`                   | changed by the PR, 198 lines  |
| `src/components/Footer.tsx.txt`                          | changed by the PR, 406 lines  |
| `src/components/Navbar.tsx.txt`                          | changed by the PR, 1073 lines |
| `src/components/navigation/BackNavigationButton.tsx.txt` | new in the PR, 59 lines       |
| `src/components/navigation/InAppHistoryTracker.tsx.txt`  | new in the PR, 19 lines       |
| `src/components/ui/alert-dialog.tsx.txt`                 | changed by the PR, 136 lines  |
| `src/components/ui/dialog.tsx.txt`                       | changed by the PR, 121 lines  |
| `src/components/ui/dropdown-menu.tsx.txt`                | changed by the PR, 201 lines  |
| `src/components/ui/popover.tsx.txt`                      | changed by the PR, 35 lines   |
| `src/components/ui/responsive-modal.tsx.txt`             | changed by the PR, 71 lines   |
| `src/components/ui/sheet.tsx.txt`                        | changed by the PR, 147 lines  |
| `src/components/ui/tabs.tsx.txt`                         | changed by the PR, 55 lines   |
| `src/lib/navigation/in-app-history.ts.txt`               | new in the PR, 110 lines      |
| `src/lib/navigation/public-chrome.ts.txt`                | changed by the PR, 94 lines   |
