---
type: explanation
---

# Public pages: how they load, and why one was slow

The landing page and the explore pages show the same thing to every visitor, so most of them are built once and served from the CDN's cache. This page says which pages are cached, how a list reaches the browser, and how to tell a cold start from a slow database.

## Which pages are cached

| Page                                        | How it is served                                                   | Window    |
| ------------------------------------------- | ------------------------------------------------------------------ | --------- |
| Landing (`app/page.tsx`)                    | Built at deploy, then refreshed in the background (ISR)            | 1 hour    |
| `/explore/experts` and an expert's profile  | ISR; a profile is built on its first visit                         | 5 minutes |
| `/explore/programs`                         | ISR                                                                | 2 minutes |
| Class, webinar, consultation and mentorship | Built for each visit, because the page checks who may see the plan | None      |

A write clears the cache sooner than the window: every plan write calls `purgePlanSurfaces()` and every profile or review write its own helper, all in `lib/data/public-cache.ts`. What belongs to the visitor never enters a cached page. On `/explore/programs` the seats a learner holds come from `useMyEventSeats()`, and the "Recommended by" badge from the organisations in their session.

A cached page's reads throw when they fail. An empty row would be stored and shown to everyone until the window ended, while a failed refresh keeps the last good copy. `__tests__/explore/isr-routes-never-fail-open.test.ts` fails a cached page that handles a database timeout itself.

## How a list reaches the browser

The server reads the first page of the list and sends it in the HTML. The filters need the address bar, which a cached page does not know, so the list itself is drawn in the browser from that data, behind a skeleton. No request is made until the visitor filters or scrolls.

```mermaid
sequenceDiagram
  accTitle: How an explore list loads
  accDescr: The CDN answers with cached HTML that holds the first page of the list. The browser draws it without a request and calls the API only for a filter.
  participant B as Browser
  participant C as CDN cache
  participant F as Function (Singapore)
  participant D as Database (Mumbai)
  B->>C: GET /explore/programs
  C-->>B: HTML with the first page of the list
  B->>B: Hydrate, draw the list from that data
  opt The window has ended
    C->>F: Refresh in the background
    F->>D: Read the lists
    F-->>C: New HTML
  end
  B->>F: Only for a filter: GET /api/plans/classes
```

- `useExperts()` and `usePrograms()` take the first page as React Query `initialData`, for the unfiltered list only.
- `useFreshSeed()` (`app/explore/hooks/useFreshSeed.ts`) drops it after two minutes, so a filter cleared later fetches the list again.
- The page and the list routes share one reader (`app/api/plans/shared/plan-lists.ts`), so both send the same fields.

### Why the programs page is cached, not built per visit

**Decided** 24 December 2026. **Enforced by** `export const revalidate` in `app/explore/programs/(index)/page.tsx`.

A page built per visit makes a visitor wait for whatever the function is doing, including starting. The page depended on the visitor for one badge only, and their session already holds it.

| Considered                                     | Why not                                                                             |
| ---------------------------------------------- | ----------------------------------------------------------------------------------- |
| Build it per visit, with the lists in the HTML | The first visit after a quiet spell still waits for the function to start           |
| Leave the list to the browser, as it was       | The list request starts only after the JavaScript has loaded                        |
| Cache the plan detail pages the same way       | They decide who may see an organisation-only plan, so their HTML must not be shared |

**Example.** Measured on 24 December 2026 on deploy previews, from the United States, medians of 7 loads. The headline was painted at 1.1 s when cached and 2.4 s when built per visit. One first request after a quiet spell took 1.8 s against 11.4 s. First requests to a fresh deploy two days earlier took 4.0 s and 5.6 s when built per visit.

**Look again when** the app moves to a host whose functions stay running next to the database, or to Partial Prerendering.

## Find out why a page was slow

1. **Was it cached?** Read the `cache-status` response header. `hit` means a cache answered. `fwd=bypass` means the page was built for this visit.
2. **What did the server do?** A page carries `<meta name="server-timing">` in its HTML (search the page source). The class, webinar and expert lists and the availability grid send an `x-familiarise-timing` header.
3. **Was the function starting?** `GET /api/perf/probe-bare` reports `uptimeAtEntryMs`: a few thousand is a new instance.
4. **Was it the browser?** If the server answered quickly, open the Performance panel, or run the Lighthouse steps in [the playbook](./05-lighthouse-audit-and-cwv-playbook.md).

| Entry          | Meaning                                                                                   |
| -------------- | ----------------------------------------------------------------------------------------- |
| `app-instance` | `cold` on the first timing an instance reports, when its route code was still loading     |
| `app-uptime`   | How long the process had been running when the work began, in milliseconds                |
| `app-db`       | Time with at least one Prisma operation running, and how many ran. Raw SQL is not counted |
| `app-total`    | On a route, the whole handler. On a page, from its first database operation               |
| `app-rendered` | Pages only: when this HTML was built                                                      |

- On a cached page or a cached list, every entry describes the render that filled the cache, not this visit. Read `cache-status` first.
- A refusal or an error carries no timing, because the amount of work can tell a caller why they were refused.
- Content that streams in later, such as plan reviews, is not counted.

`recordDbOperation()` in `lib/observability/server-timing.ts` does the counting, called by the Prisma client for every model operation. To time another page, render `<PageTiming />` (`components/PageTiming.tsx`) after its reads. To time another route, wrap its handler in `withServerTiming()`.

## Deprecated & Superseded Approaches

- **Rendering an empty row when a read timed out.** `/explore/programs` did this while it was built per visit. The helpers are deleted.
- **Fetching the first page of a list from the browser.** Filters still do; the unfiltered list does not.
