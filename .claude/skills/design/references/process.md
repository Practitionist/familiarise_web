# From an idea to a merged page

## 1. Learn before drawing

- Read the page that exists, the code behind it and `design/screens/` for that page, so you do not offer a look that was already turned down.
- **List everything on the page today before you redesign it:** every section, field, filter, state and dialog, read from the code. Give the list to whoever draws or builds the page, and tick it off at the end. A redesign that looks clean because it lost half the page will be sent back.
- Photograph the page only after scrolling through it with motion on. Sections that ease in, or use `cv-auto`, come out blank otherwise.
- Look at three to five competitors and at pages Indian buyers know. Note what they answer first, not their styling.
- Write down who arrives, what they are worried about and the one thing they should do.

## 2. Mockups before code

- Make static HTML pages with real words. Placeholder text hides the problems.
- Offer two directions that differ in layout, not in colour.
- Publish them as one private page of links and ask with the question tool: two to four options, your recommendation first.
- Check every promise in a mockup against the code now. A false one that the owner has approved is harder to take back.
- When the owner says to skip mockups, build, and let them judge the preview.

## 3. Build

- The lead writes the shared parts and one finished page, then hands out the rest. Workers copy a page that exists far better than they follow a description.
- One worker has one worktree (`scripts/dev/worktree.sh add <branch>`) and its own files. Shared parts, navigation, footer and sitemap stay with the lead.
- A brief holds: the page to copy, the exact headline and sections, the main section's behaviour, the allowed claims, the accessibility rules, and the checks to run. Ask for each claim with the file that proves it.
- Which model does which part: `.claude/skills/workflow/references/model-orchestration.md`.
- Read every line that comes back. Look hardest at refunds, fees and dates.

## 4. Check

- Type check, ESLint and Prettier on changed files, and the navigation, SEO, marketing, explore and enterprise tests.
- When the preview is ready, run `node .claude/skills/design/scripts/page-shots.mjs <preview address> <folder> /pricing /about` and open the pictures.
- A preview's speed score is noisy. Compare it with other previews, not with production.
- Pull requests over 100 files get no CodeRabbit review. Split them.

## 5. Save the old page

Do this before the first change, in a pull request of its own when it is large. Copy the source to `design/screens/<page>/before-redesign/src/` with `.txt` on the end of each name, add a short README and screenshots, and add it to that page's README and to `design/screens/README.md`. Mockups are saved as `mockup.html.txt`, because SonarCloud scans `.html`.
