# Diagrams

A domain needs these, in this order. A small domain puts them on one page and leaves out what it does not have.

| Page            | Diagram                                                                                   | Mermaid type             |
| --------------- | ----------------------------------------------------------------------------------------- | ------------------------ |
| Overview        | HLD: who uses it, its parts, the vendors and the data that crosses between them           | `flowchart`              |
| Detailed design | LLD: modules and who calls whom; the key tables                                           | `flowchart`, `erDiagram` |
| States          | One per entity with a status, with the function that makes each move                      | `stateDiagram-v2`        |
| Flows           | One per critical path, with its failure branches (vendor down, retry, two people at once) | `sequenceDiagram`        |
| Rules           | A rule with three or more branches, such as a refund tier                                 | `flowchart`              |
| Runbook         | The path from symptom to fix, when it branches                                            | `flowchart`              |

- **About 12 nodes, never more than 15.** Split a larger one.
- **One sentence before it says what to look for.** The diagram gives the shape and the text gives the rule and the reason. Neither repeats the other.
- **After a branching flow, a short table:** each branch, what the person sees, what is written, how it recovers. This replaces paragraphs of edge cases.
- **Name things as the code does,** and check each arrow and state in the code as you would a sentence.
- **`accTitle` and `accDescr` on each one,** for readers who cannot see it. Never carry meaning by colour alone.
- **Do not draw what a three-row table says better.**

## Mistakes that stop a diagram from rendering

- A semicolon inside a sequence message or note ends the statement. Use a comma or "and".
- A label with brackets, quotes or punctuation needs double quotes: `A["cancel (host)"]`.
- An entity in an ER diagram cannot have a reserved word such as `Class` as its name.
- A line break in a label is `<br/>`.
