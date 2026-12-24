# Writing for agents: AGENTS.md, skills and prompts

An agent reads the code anyway. Tell it only what it would get wrong: the banned pattern, the one helper to use, where things live, and the command that proves the change.

- **`AGENTS.md` is loaded for every task,** so every line must earn its place. Test: would an agent make a mistake without this line? If not, delete it. Rules for one folder go in that folder's `AGENTS.md`.
- **A skill is loaded when its description matches the task.** The description lists the topics and the words people use.
- **Orders, not explanations.** "Use `deliver()`; never call the vendor directly." The reason is on the docs page the rule links to.
- **Never state a constraint, trigger, job or function without searching for it first.** Agents take these files as law, and a wrong one is repeated in every change.
- **No history, dates or ticket numbers,** unless the rule is about them.
- When a code change alters a rule, change the skill line in the same pull request.

## Shape of a skill

```text
<skill>/
  SKILL.md         under about 1,500 words: when to use it, the rules, what to read next, how to verify
  references/      one topic per file, named for its topic, read only when needed
  scripts/         commands an agent runs instead of writing them again
```

- `SKILL.md` has a table: "for this task, read this file". A reference nothing points to is never read.
- A reference is under about 3,000 words. A folder of references for one vendor or tool is fine; do not nest deeper than that.
- **Text the docs already hold becomes a link.** What stays is the order to the agent.

## Trimming a skill

1. Mark each paragraph: order, explanation, history or repeat.
2. Keep the orders. Check each against the code.
3. Move an explanation to its docs page if it is not there yet, then link to it.
4. Delete history and repeats.
5. A reader who did not trim it compares old and new: no order may disappear unless the code no longer needs it.
