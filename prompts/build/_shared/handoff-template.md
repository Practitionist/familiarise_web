# Hand-off template

Each session copies this structure into `.claude/audits/build-train/<NN>-handoff.md` (gitignored) before it ends. The next session, and the final reconciliation, read every hand-off before they start.

```markdown
# <NN> <subsystem> hand-off

- Session date:
- Artifact directory of the full report:
- Prompt run: prompts/build/<NN>-<slug>/productionize.md

## Top risks

| Priority | Bucket | Risk | Evidence label | Draft issue title |
| --- | --- | --- | --- | --- |

## Decisions made

| Decision | Chosen option | Revisit trigger |
| --- | --- | --- |

## Seam notes for later prompts

| For prompt | What it must check or decide | Why |
| --- | --- | --- |

## Seam notes resolved from earlier prompts

| From prompt | Note | Resolution |
| --- | --- | --- |

## Switch candidates

| Slot | Current tool | Alternative | Evidence | Migration effort |
| --- | --- | --- | --- | --- |

## QA suite

- Paths created or updated:
- Cases marked stale:
- Coverage gaps still open:

## Draft issues (not filed)

- P0:
- P1:
- P2:
- P3:

## Open questions for the owner

## Evidence index

| Fact | Label | Tool or source |
| --- | --- | --- |
```
