---
name: docs-revamp
description: Rewrite docs/ domain by domain, on several machines at once — shorter pages, high-level and detailed design diagrams, state, sequence and flow diagrams, and every decision record folded into the page it explains. Covers claiming a domain, the inventory, what to keep and cut, folding and deleting decision records, link updates, the loss check and the finish lane. Use when the user says "docs revamp", "next docs lane", "fold the ADRs" or "rewrite the docs for a domain". Temporary; the finish lane deletes it.
argument-hint: "[number of lanes] [lane id]"
---

# Docs revamp

Arguments: `$ARGUMENTS` (how many lanes to do, default 1, and optionally one lane id).

Read first: `AGENTS.md`, `docs/AGENTS.md`, `.claude/skills/documentation/SKILL.md` with all its references (how a page is written, its size, its diagrams, how a decision is recorded, how a domain is rewritten without losing a fact) and `.claude/skills/workflow/references/parallel-lanes.md` (claiming, the loop, workers, what is never allowed). This page holds only what is special to the revamp. The programme is `docs`, and one lane is one domain. Its `files` are the pages it owns and its `decisions` are the records it folds in.

`finance` is the model, so it is the first lane and the others wait for it. In every later lane, read its pages on `dev` first and follow their shape.

## A lane, step by step

1. **Inventory.** List every page and decision of the lane with one verdict each, in a table that becomes the pull request's body:

   | Verdict     | When                                                                               |
   | ----------- | ---------------------------------------------------------------------------------- |
   | **Keep**    | Current, and in the right place                                                    |
   | **Rewrite** | Current subject, but wrong, too long or missing its diagram                        |
   | **Merge**   | Says what another page says; name the page that stays                              |
   | **Fold**    | A decision still in force                                                          |
   | **Delete**  | A dated log, a finished plan, a superseded decision, a guide to a vendor's product |

   Unlike other programmes, open the draft pull request now, with this table and the planned page list, before anyone writes. If the lane's `notes` ask for the owner's approval, stop there and report: the owner approves in the session, or in a comment on the pull request from the owner's own account.

2. **Hand out.** At most three `documentation-writer` workers, each with its own pages. One of them owns the overview, and the others start after it is written, so that names and terms agree.

3. **Write from the code.** The old page says what to look for. The code says what is true. A statement you cannot find in the code or a vendor's page is deleted or marked as not verified.

4. **Fold the decisions.** Follow "Decisions live beside what they explain" in the documentation skill. When several records replaced each other, write only the rule in force; the older ones get one line each in the deprecated section, if an agent could still trip over them. A record that is only `Proposed` is not a decision: list it for the owner, who may want it as an issue. When a record names no rejected option, example or trigger, leave that part out and say so in the pull request; never invent one.

5. **Update every link, then delete.** For each file you delete or rename:

   ```bash
   git grep -n '<file name without folder>'
   ```

   Code comments, tests, skills, agents and `prompts/` name these files too. The records in `docs/enterprise/70-design-decisions/` are also cited by number ("ADR 26"): search for that as well, and name the page instead of the number. `docs/stream/` numbers its own records ("ADR-01"), so check which one is meant. A number inside a string the program prints is reported, not changed. Outside your own pages you may change only the link and the words that name it, and in an index page the rows about your decisions. A decision's new link points at its heading.

6. **Loss check.** Give a fresh `Explore` agent (`model: "sonnet"`) the deleted text from `git show origin/dev:<file>` and the new pages. It lists each rule, limit, reason and failure mode that no longer appears anywhere. Put each one back, or say in the pull request why it went.

7. **Check.**

   - `npx tsx scripts/ci/check-docs-drift.ts` passes. Take what you fixed out of `scripts/ci/docs-baseline.json` with `--update-baseline`.
   - Every diagram renders.
   - `git grep` finds no link to a deleted file.
   - The suites that read docs pass. Find them with `git grep -l 'docs/' -- __tests__`.

8. **Pull request.** The title is `docs(<domain>): one set of pages, with diagrams and decisions in place`. The body has the inventory table with where each surviving fact went, lines and diagrams before and after, any page over its guide size and why, code faults seen (reported, not fixed), and what was not verified.

## Limits

- Change no code except a comment's link; only the finish lane also changes the CI step and `scripts/dev/lane.ts`. A wrong comment is reported.
- A file that an open pull request changes stays as it is. `lane.ts files docs <lane>` leaves it out; name it in the pull request. A decision whose page is held this way stays too, and the finish lane folds it.
- The two decision folders are being emptied, so their numbering may have gaps until they are gone. Every other folder is renumbered as usual.
- Business values stay in Notion (documentation skill, `references/this-repo.md`).
- `design/` and `prompts/` are not part of the revamp, apart from links. A domain's skill is trimmed after its docs merge, in a pull request of its own: `references/agent-files.md` of the documentation skill, "Trimming a skill".

## The finish lane

1. Fold what is left in `docs/decisions/` and `docs/enterprise/70-design-decisions/`, then remove both folders.
2. Rebuild `docs/README.md` and the documentation part of the root `README.md`: one line for each domain, in reading order.
3. Fix what is left in `scripts/ci/docs-baseline.json`, until its list of links and paths is empty. Close the gap in the folder numbers of `docs/enterprise/` (`00` is followed by `20`).
4. Remove the lines about the two folders from `docs/AGENTS.md`, `AGENTS.md`, the documentation skill and the `documentation-writer` agent. Then delete this skill, `prompts/programmes/02-docs.md`, and the `docs` entries in `scripts/dev/lane.ts` and `parallel-lanes.md`.
