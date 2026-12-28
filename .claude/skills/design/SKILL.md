---
name: design
description: How the public pages and the dashboards of Familiarise are designed and built — the product-first look, colours per page, type, the shared parts in components/marketing, one usable main section per page, pictures, phone layout, avoiding the AI-made look, mockups before code, splitting the build between agents, checking the preview at two widths, and archiving the page that was replaced. Use when the user says "redesign", "new page", "landing page", "explore page", "details page", "mockup", "make it look better", "looks like AI", "AI slop", "layout", "colours", "typography" or "UI/UX", "dashboard page", or when editing components/marketing, components/dashboard or any public or dashboard page. Words on the page belong to the copywriting skill.
---

# Designing pages

For a dashboard page (expert, learner, organisation or back office), read `references/dashboards.md` and stop here: everything below is about public pages.

The look is product first: a white page, a very large headline, a real screen of the product on a band of colour, and plain ruled lists. Pages are related, never identical.

Load the `copywriting` skill too. The headline decides the layout, so write it first.

## For this task, read this

| Task                                          | Read                       |
| --------------------------------------------- | -------------------------- |
| A new page or a redesign, from idea to merge  | `references/process.md`    |
| Building or changing a page in code           | `references/parts.md`      |
| A dashboard page                              | `references/dashboards.md` |
| Explore or details pages                      | both, and the rules below  |
| Seeing which looks were tried and turned down | `design/screens/README.md` |

## Rules for every page

1. **Use `components/marketing`.** Do not write a second hero, section, FAQ or closing. Change the shared part when every page needs the change.
2. **One main section per page that no other page has, and that people can use:** move a slider, pick a round, tap a week. It answers the question the visitor came with. If it could sit on any other page, it is the wrong one.
3. **One pair of colours per page:** a deep one that carries white text and a soft tint. Take one from `palettes.ts` or pass a new pair to `Shell`. White text on the deep colour and dark text on the tint must both reach 4.5:1.
4. **Hanken Grotesk extra bold for headlines, Sora for the rest.** Sentence case everywhere.
5. **Rich, not thin.** The owner rejects squeezed pages and also pages that look too simple. Keep the section padding in `Section`, keep the depth of the page you replace, and fold detail away instead of deleting it.
6. **Edge to edge.** Content lines up with the navbar at every screen size: use `WRAP`, never a `max-w-*` on a page or section. Fill wide screens with more columns and bigger headlines. Two things stay narrower: paragraphs and form fields, for reading, and the picture or demo on the hero's `Stage`, which sits at about 980 to 1,120 px in the middle of its full-width band.
7. **Pictures: real screens first, then licensed photos of real places and objects.** Never caption a stock person as a user or an expert. Never invent people, logos, ratings or numbers.
8. **Phone first.** Unprefixed classes are the phone; add `md:` and `lg:`. `max-md:` and the other `max-*` variants do nothing here because the Tailwind config has `raw` screens.
9. **Server components.** Only the part people use is `"use client"`.
10. **A figure on the page is worked out by the code that charges it** (`computeRefundPct`, `prorate`, the active fee schedule), never typed in.

## What makes a page look machine-made

Leave these out: gradients and glows, a small capital label above every heading, icons in tinted squares, rows of three identical cards, a pill badge over the headline, floating statistics, emoji, dark hero with a dot grid, and everything centred.

Do these instead: ruled lists, one very large number or word, uneven columns, a table people can read across, and one picture used big.

## Explore and details pages

These are tools, not adverts. Results or the thing for sale start in the first screen, headlines are smaller, and every filter, sort and field that exists today keeps a place. On a details page the price and the button are always in reach: beside the content on a wide screen, in a bar at the bottom on a phone. Never let that bar cover the end of the page.

## Before you call it done

1. Look at every page yourself at 1920, 1440 and 390 px with `.claude/skills/design/scripts/page-shots.mjs`. Passing tests say nothing about how it looks.
2. Nothing wider than the screen, no broken picture, no price or button text split over two lines.
3. Every slider, tab and link was tried, including its lowest and highest value.
4. One `<h1>`, one `<main>`, a label on every control, visible focus, `aria-live` on a result that changes.
5. The old page is saved in `design/screens/<page>/before-redesign/` and the indexes list it.
