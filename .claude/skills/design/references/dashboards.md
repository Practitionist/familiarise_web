# Dashboard pages

For the expert, learner, organisation and back-office dashboards. The look of the public pages does not apply here: no marketing headlines, no bands of colour. The frame (sidebar, header, phone bar) is one component, `DashboardShell`, shared by every dashboard; a page changes only what is inside it.

## What the owner chose

1. **One column.** Lists are full width. No two-column list and detail: a row opens a drawer at the side, or its own page.
2. **Each thing once.** A booking or request appears in one place on a page. No summary block that repeats the list under it.
3. **Every row leads somewhere.** A row opens that item's own page, and a panel's heading opens the full list.
4. **Lists open as a list.** Other views (table, grid, calendar) are a switch at the top right, kept in the address as `?view=`; list is the default.
5. **A switch must change something people need.** By appointment or By type was removed because recordings and files always belong to a booking, and the type chips already filter.
6. **People can narrow every long list:** type chips, search, sort, dates and pages, applied by the server across all pages.
7. **Say what tells two similar rows apart.** Two batches of one class show their dates, their size and Not started, Running or Finished. A recording used by a second batch says which batch it came from.
8. **Different people, different cards.** Requests to answer are one white card per person on a tinted tray for each deadline, amber for today. White cards sit on the grey page or a tray, never border only.
9. **What needs the person comes first,** in one "Needs you" list, and it is absent when nothing does.
10. **One way of saving:** switches save themselves; forms use the one save bar, which warns before unsaved work is left.
11. **Plain words.** Sentence case, no invented numbers, and an empty list says what will appear there.

## Sizes

| Part                          | Size                                                                |
| ----------------------------- | ------------------------------------------------------------------- |
| Sidebar on a computer         | 224 px wide (56 px closed), 32 px rows, 16 px icons, 13 px words    |
| Phone menu                    | 40 px rows, 20 px icons, 14 px words, because fingers need the room |
| Page title                    | `DashboardHeader`                                                   |
| Panel heading, row title      | 16 px semibold, 14 px medium                                        |
| Body text, second line        | 14 px, 13 px muted                                                  |
| Buttons and fields on a phone | At least 40 px high                                                 |

Make the frame smaller without making the page's text smaller: 14 px is the smallest comfortable size for reading and forms.

## Shared parts

Use these before writing anything. All are in `components/dashboard/` unless a path is given.

| Part                                                         | Use it for                                                         |
| ------------------------------------------------------------ | ------------------------------------------------------------------ |
| `PageScaffold` (`DashboardHeader`, `DashboardContent`)       | The title, one line under it, and the page's main button           |
| `Panel`, `PanelRows`, `PanelRow`, `PanelLink`                | Every bordered block and the ruled rows inside it                  |
| `Segmented`                                                  | Two to four views or statuses of the same list                     |
| `FilterChips`                                                | Filtering by type                                                  |
| `FilterBar`, `DateRangeMenu`, `TablePagination`              | Search, selects, dates and pages, with `hooks/useListParams.ts`    |
| `StatusBadge`, `KindChip`, `RunPhaseBadge`                   | A state, a booking's type, and where a batch is in its run         |
| `EmptyState`, `NoResults`, `ErrorState`                      | Nothing yet, nothing matches, could not load                       |
| `PanelSkeleton`                                              | Loading, in the shape of the page                                  |
| `ConfirmDialog`                                              | Before anything that cannot be undone                              |
| `SettingsLayout`, `SettingsSaveBar`                          | Settings front page, section pages and saving                      |
| `home/` (`NextSession`, `NeedsList`, `ComingDays`, `Figure`) | A Home page                                                        |
| `library/LibraryBrowser`                                     | Recordings and session documents, for every dashboard              |
| `components/appointments/`                                   | Appointments, the drawer and the booking page, for every dashboard |

A second page that needs a part made for the first one moves it here; it never copies it.

## How a page is changed

1. Read the API route, its reader in `lib/data/` and the Prisma models first, and design from what they return.
2. Draw the page inside the real `DashboardShell` with sample data, and let the owner choose.
3. Save the old page in `design/screens/dashboard-<page>/before-redesign/`.
4. Look at it at 390, 768, 1440 and 1920 px, busy and empty, and run an accessibility check.
5. Update `docs/dashboard/` in the same pull request.
