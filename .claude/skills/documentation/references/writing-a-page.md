# Writing a page

## One question, one type

A page answers one question, written in its first paragraph, and has one [Diátaxis](https://diataxis.fr/) type in its frontmatter (`type:`).

| Type          | Answers                     | Examples                                   |
| ------------- | --------------------------- | ------------------------------------------ |
| `explanation` | Why is it built this way?   | Overviews, designs, the decisions in them  |
| `tutorial`    | Show me one flow end to end | Worked examples                            |
| `how-to`      | How do I fix or do X?       | Runbooks, local setup                      |
| `reference`   | What exactly are the rules? | States, limits, permissions, API contracts |

A decision may sit in any type, under the part it explains. A small domain kept in one page is an `explanation`. When a page mixes types, split it the next time you change it.

## The phone test

Someone reading on a phone, with no code, understands what happens, who can do it and what can go wrong. If they need the code beside the page, rewrite the page.

## Keep and cut

A page has the right length when removing any part would lose a rule, a reason, an example or a way to recover.

| Keep, even when it is long                     | Cut                                                       |
| ---------------------------------------------- | --------------------------------------------------------- |
| A rule, and what enforces it                   | What the reader sees by opening the code                  |
| Why it is so, and what was rejected            | Dated logs, audits, finished plans, "we then changed X"   |
| One worked example per flow, with real numbers | A second example that teaches nothing new                 |
| What can go wrong, and how to recover          | The same fact on a second page: link to the first         |
| A number someone measured, with its date       | A general guide to a vendor's product: link to the vendor |

| Page                   | Guide size                |
| ---------------------- | ------------------------- |
| Overview (HLD)         | 150 to 250 lines          |
| Detailed design, flows | 200 to 400 lines          |
| One decision           | 15 to 40 lines            |
| Runbook                | 50 to 150 lines           |
| Reference tables       | As long as the facts need |

Over about 3,000 words, split the page by question.

## Writing

- **Prose for reasons, tables for lookups, diagrams for flow.** Never write a chain of arrows as a sentence.
- **Every rule names its enforcer.** "Two confirmed sessions can never overlap for one expert; the database refuses it (`constraint_name`)." The reader learns where to look without having to look.
- **Worked example:** the people and the setup, numbered steps with times and a zone, the state after each step, the money in full, then two or three "what if" cases (a race, a retry, a cancellation).
- **Finding numbers, wave names and pull request lists** belong in the issue tracker, not on a page.

## Templates

- **Overview:** what it is, in one paragraph → the picture → the parts and what each does → the rules that always hold → decisions → links to the other pages.
- **Domain page:** what it is → rules (rule, enforcer, test, repair) → states → flows with their failures → decisions → where in code.
- **Runbook:** symptom → how to confirm it (the exact query or command) → impact → fix, in order → how to know it worked → how to prevent it. Say what a success message does **not** prove.
- **Every page ends with** `## Where in code`, then `## Deprecated & Superseded Approaches`: one line for each old approach someone may still find in the code. At most 15 % of the page.
