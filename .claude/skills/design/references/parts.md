# The shared parts

Everything is in `components/marketing/`. Good pages to copy from: `app/one-to-one/` for an offer, `app/use-cases/early-career/` for a goal with an interactive section, `app/(pages)/pricing/` for figures from the server, `app/enterprise/_components/business.tsx` for a family of pages.

A page folder holds `page.tsx` (layout), `data.ts` (words) and `_components/` (the part people use).

| Part                                            | Use it for                                                                                                                                                                          |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Shell`                                         | Wraps every page: colours, headline font, the phone's sticky button                                                                                                                 |
| `Hero`                                          | The headline, one or two sentences, an optional note, one button                                                                                                                    |
| `Stage`, `Screen`                               | The band under the hero, and a real product screen on it                                                                                                                            |
| `Section`                                       | Every other block. `tone` is `plain`, `soft` or `deep`; `split` puts the heading beside the content; `flush` removes the top padding when the section above has the same background |
| `HEADING`, `SUBHEADING`, `LEAD`, `WRAP`         | The text sizes and page width, from `Section.tsx`, for anything built by hand                                                                                                       |
| `PickerTabs`                                    | A choice between a few options                                                                                                                                                      |
| `CheckList`, `BringList`                        | Things to prepare or bring                                                                                                                                                          |
| `RefundSlider`                                  | One-to-one refunds only. Say so in the heading                                                                                                                                      |
| `Trust`                                         | "You're in good hands", for pages that sell                                                                                                                                         |
| `Experts`, `ProgramListings`, `ProductListings` | Live listings. They show nothing when there is nothing to show                                                                                                                      |
| `OfferCompare`, `MoreWays`                      | The five offers side by side, and links to the others                                                                                                                               |
| `Faqs`                                          | "Good to know", with the search-engine data. Answers are plain text, so put links in a section                                                                                      |
| `Closing`                                       | The last deep band: one line and one button                                                                                                                                         |

## Rules that are easy to miss

- **An empty catalogue says "Opening soon"** with `components/explore/OpeningSoon.tsx` and a next step. It is only for a whole catalogue with nothing in it: filters that match nothing offer to clear them, and a failed read uses `LoadFailed`.
- **Vary the bands.** Two sections with the same background in a row need `flush` on the second. Do not end white text on a white footer edge.
- **Shared card, shared cost.** `components/explore/ExpertMiniCard.tsx` is also used on the homepage and the explore pages. Check those pages after changing it.
- **A changed shape of cached data needs a new cache key** in `lib/data/`, or the old shape is served after the release.
- **Adding or moving a page** also means `lib/navigation/public-nav.ts`, `components/Footer.tsx`, `app/sitemap.ts`, their tests, and a permanent redirect in `next.config.mjs` for an old address.
- **A page with a light top must not be listed** in `lib/navigation/public-chrome.ts`, or the navigation bar prints white on white.
- **The loading screen has the shape and background of the page.** A dark one before a light page flashes.
- **Client parts get plain values from the server:** pass the fee rate in, do not read it in the browser.
