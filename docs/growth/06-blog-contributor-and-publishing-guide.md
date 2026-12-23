---
title: Blog — contributor and publishing guide
type: how-to
status: live
last-reviewed: 2026-12-23
---

# Blog: contributor and publishing guide

The blog is a set of files in this repository. There is no CMS, no admin page and no organisation scoping: an article goes through a pull request, and Git history is the audit trail.

## Who does what

1. An expert sends plain Markdown or a document through an existing channel, such as email. They need no GitHub account.
2. Staff edit it and check facts, author and links. The expert corrects.
3. A maintainer (or Claude) opens a pull request into `dev`. The tests fail on a bad header, a missing image or a stale diagram.
4. The owner reads it on the deploy preview.
5. Setting `draft: false` and releasing to `prod` publishes it.

Look at admin pages again when staff who do not use GitHub publish often enough that waiting for a maintainer is the bottleneck. Admin pages would need a database, permissions, an editor and moderation, and organisation-owned articles would add tenant rules.

## Submission template

Send this to the expert to copy.

```text
Title:
One-sentence description (who it helps and how):
Tags (two or three):
Your name as it should appear, a two-line bio, and your Familiarise profile link:

Body (plain Markdown or a document, about 400 to 800 words):
- the problem, in the reader's words
- the steps or the argument, with one worked example
- what the reader should do next

Sources: a link for every fact, figure or rule.
Images: your own or licensed, each with a one-line description.
I wrote this, I may publish it, and it names no client or employer without permission: yes / no
```

## The file

`content/blog/<slug>.md` (or `.mdx`). The file name is the address, in lower-case kebab-case.

```yaml
---
title: How to price your first offering
description: Work out a starting price from your own time.
date: 2026-12-22
updated: 2027-01-10 # only after a correction
author: familiarise-team # an id in lib/blog/authors.ts
category: using-familiarise # an id in lib/blog/categories.ts
subcategory: for-experts # an id inside that category
tags: [experts, pricing]
cover: { src: /blog/price/cover.webp, alt: A calendar and a notebook } # optional
draft: true
---
```

- Add a new author to `lib/blog/authors.ts` first. With `expertProfileId`, the author card links to that expert's profile; otherwise it links to the expert list.
- Images live in `public/blog/`, have alt text and are at most 4 MB. PNG files are ignored by Git, so use WebP, JPEG or SVG.
- **Plain text from outside stays `.md`.** MDX is compiled code. Use `.mdx` only for text a maintainer wrote or retyped, and only `<Callout>` is allowed in it.

## Categories and headings

Every article has exactly one `category` and `subcategory`; a mismatch fails the load. To add one, add it to `BLOG_CATEGORIES` in `lib/blog/categories.ts`; list order is page order and subcategory ids must be unique. Categories with no visible article are hidden.

"On this page" lists the article's `##` and `###` headings. Their ids come from the heading text, so renaming a heading breaks links to it.

## Diagrams

- **Mermaid:** write a `mermaid` code fence with an `accTitle:` line (it becomes the alt text), then run `npm run blog:diagrams` and commit the SVG under `public/blog/<slug>/`. A changed diagram has a new file name, so a forgotten run fails the tests. The command also removes pictures no article uses.
- **Excalidraw:** export `name.excalidraw.svg` and commit the source `name.excalidraw` beside it.

## Drafts

`draft: true` keeps an article out of production: no page, list entry or sitemap entry. It shows, with a "Draft" badge, on Netlify deploy previews and in local development. Anyone with a preview link can read it.

## Review checklist

- [ ] The author is real, agreed to publication and is listed correctly.
- [ ] Every fact, figure and rule has a source that says it; the links open.
- [ ] Example numbers are labelled as examples and the arithmetic is right.
- [ ] No invented quotes, statistics or case studies.
- [ ] No investment, tax, legal or medical advice.
- [ ] No claim about a Familiarise feature that the product does not do.
- [ ] Read on a phone and on a desktop, including diagrams.

## Publish

1. Set `draft: false` and set `date` to the publication day.
2. Run `npx vitest run __tests__/blog`.
3. With the first published article only, add a "Resources" menu to the navbar (`components/Navbar.tsx`) holding Blog and Help Center, and add Blog to `components/Footer.tsx`. The "no index" rule lifts by itself.
4. Merge and release.

To correct a published article, edit it and set `updated` to that day. Say what changed in the pull request.

## Where the code is

`lib/blog/` (loader, header schema, categories, heading ids, authors, metadata), `components/blog/`, `app/blog/` and `scripts/blog/diagrams.mts`. Pages and `/blog/sitemap.xml` are built once; nothing reads `content/` at run time.

## Deprecated & Superseded Approaches

- **A headless CMS (Directus).** Removed before any article was published: files in the repository need no second service, account or webhook.
