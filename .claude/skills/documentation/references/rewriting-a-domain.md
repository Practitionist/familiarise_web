# Rewriting a domain without losing a fact

Use this for more than about five pages, or when deleting old ones. It was worked out on several domains and catches both lost facts and invented ones.

```mermaid
flowchart LR
  accTitle: Rewriting a domain
  accDescr: One agent plans, up to three write, a fresh reader looks for lost facts, the writers put them back, and the lead updates links and opens the pull request.
  P[Plan:<br/>every page gets a verdict] --> W[Write:<br/>up to three writers,<br/>no shared page]
  W --> L[Loss check:<br/>a fresh reader compares<br/>old text with new]
  L -->|facts missing| W
  L -->|clean| F[Lead: delete old pages,<br/>fix links and indexes]
  F --> R[Checks and<br/>pull request]
```

## 1. Plan

List every page and decision record with its size and one verdict:

| Verdict     | When                                                                               |
| ----------- | ---------------------------------------------------------------------------------- |
| **Keep**    | Current, and in the right place                                                    |
| **Rewrite** | Right subject, but wrong, too long or missing its diagram                          |
| **Merge**   | Says what another page says; name the page that stays                              |
| **Fold**    | A decision still in force                                                          |
| **Delete**  | A dated log, a finished plan, a superseded decision, a guide to a vendor's product |

Then list each planned page with its one question, target size and diagrams; the code its writer must read; **every old statement the code contradicts**, with both places; everything that links to a page that will go; and questions only the owner can answer, each with a recommendation. The contradictions are the most valuable part.

## 2. Write

- At most three writers at once, never two on one page. One writes the overview first and hands the others its terms.
- Each writer checks every claim in the code, and reads the old page section by section against the new one before finishing.
- The report lists each fact left out and why: wrong in the code, owned by a named page, or history.
- **Nobody but the lead edits a shared index, link or list.** That is where nearly all merge conflicts come from.

## 3. Loss check

Give the old text and the new pages to a reader who wrote neither. Ask for two lists:

1. each rule, limit, number, reason, rejected option, failure or operator step that is on no page now, and whether the code still does it;
2. each new statement the code contradicts.

Ask them to search the neighbouring pages before calling a fact lost. The writer who knows the page puts facts back. A page that shrank by more than two thirds gets a reader of its own.

## 4. Finish

1. Delete the replaced pages and records. Repoint every link: docs, code comments, tests, agent files, and citations by number.
2. A file that someone else's open pull request changes stays as it is. If it links to a record, keep that record and say so.
3. Check that every code name on the pages exists, every section link resolves and every diagram renders.
4. The pull request holds the table of what became of each page, the corrections, the faults seen in the code, and what was not verified.

## Several domains at once

Three at a time works well. More brings conflicts in the indexes and too much to check. One branch per domain; the branch is the lock.
