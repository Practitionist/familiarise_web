---
title: Blog — contributor and publishing guide
type: how-to
status: live
last-reviewed: 2026-12-23
---

# Blog: contributor and publishing guide

The blog is a set of files in this repository. There is no CMS, no editor in the app and no organisation scoping: an article goes through a pull request, and Git history is the audit trail. Experts send articles through a form in their dashboard, and staff review them in the console.

## Who does what

1. An approved expert opens **Write for the blog** in their dashboard and sends a title, summary, category and topic, one `.docx` or `.md` file, up to five images, sources and a two-line bio, and ticks the two confirmations. They need no GitHub account.
2. Staff open **Blog submissions** in the console, download the files, check facts, author and links, and request changes, approve or decline.
3. A maintainer (or Claude) turns the approved file into an article and opens a pull request into `dev`. The tests fail on a bad header, a missing image or a stale diagram.
4. The owner reads it on the deploy preview.
5. Setting `draft: false` and releasing to `prod` publishes it.
6. Staff enter the live address in the console, which marks the submission Published and tells the expert.

An article written by the team, or sent by someone who is not an expert on Familiarise, starts at step 3.

## Submissions

| Status            | Meaning                                             | What can happen next                                                |
| ----------------- | --------------------------------------------------- | ------------------------------------------------------------------- |
| In review         | Waiting for staff                                   | Changes requested, approved or declined; the expert may withdraw    |
| Changes requested | The expert has staff's feedback                     | The expert sends a new version or withdraws                         |
| Approved          | Accepted, not yet on the blog                       | Published                                                           |
| Declined          | Refused, with a reason the expert reads             | Nothing                                                             |
| Published         | Live at the recorded `/blog/...` address            | Nothing                                                             |

- An expert may hold three submissions that are In review or Changes requested. Withdrawing deletes the submission and its files.
- After the third answered request for changes, the next decision is to approve or decline.
- Every change except a submission itself sends the expert one bell and one email (`lib/blog-submissions/status-notice.ts`). Both are sent whatever their notification settings say.

### Who may approve

Staff and admins review, request changes, decline and mark published. An article with financial, tax, legal or health advice can be approved only by an admin. The finance category and the expert's "Contains financial, tax, legal or health advice" box set this; staff can set it too, and only an admin can clear it.

### Staff steps from Approved to live

1. In **Blog submissions**, filter by Approved and open the submission.
2. Ask a maintainer, or Claude, to turn it into an article. The procedure is in the growth skill (`.claude/skills/growth/SKILL.md`, "Turn an approved submission into an article").
3. After the release that publishes it, open the article on the live site, copy its path, enter it under **Publish** and press **Mark published**.

### How long files are kept

- A file uploaded and never submitted is deleted after 7 days.
- A declined submission and its files are deleted 180 days after the decision.
- Every other submission stays until the expert withdraws it or erases their account. Both deadlines run in the `sweep-verification` job.
- **Erasing an account deletes its submissions and files, but not a published article**, which is a file in this repository. Remove it with a pull request (the article, its images and the author in `lib/blog/authors.ts`) and release.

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
3. Merge and release.

To correct a published article, edit it and set `updated` to that day. Say what changed in the pull request.

## Where the code is

`lib/blog/` (loader, header schema, categories, heading ids, authors, metadata), `components/blog/`, `app/blog/` and `scripts/blog/diagrams.mts`. Pages and `/blog/sitemap.xml` are built once; nothing reads `content/` at run time.

## Deprecated & Superseded Approaches

- **A headless CMS (Directus).** Removed before any article was published: files in the repository need no second service, account or webhook.
- **Experts emailing their article with a copied template.** Replaced by the dashboard form.
