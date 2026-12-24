# Where a fact goes

Ask the questions in order and stop at the first yes.

```mermaid
flowchart TD
  accTitle: Choosing the home of a fact
  accDescr: Work to do goes to an issue, private values and reasoning to the wiki while the mechanism continues down the chart, a local reason to a code comment, an instruction for agents to an agent file, and everything about how the system works to docs.
  A{Is it work to do, a plan or a bug?} -->|yes| I[Issue]
  A -->|no| B{Would a competitor gain from it,<br/>or can the owner change it<br/>without a code change?}
  B -->|yes| W[Value and reasoning:<br/>private wiki]
  B -.->|the mechanism and<br/>the setting's name| C
  B -->|no| C{Does it explain only this<br/>line, function or file?}
  C -->|yes| K[Code comment]
  C -->|no| D{Is it an order to agents:<br/>do this, never that?}
  D -->|yes| S[AGENTS.md or a skill]
  D -->|no| E[docs page]
```

## Code comments

- **One or two lines** for the present rule or a constraint the code cannot show. Say why, not what.
- **Up to eight lines at the top of a complicated integration file** (a payment webhook, a video vendor, single sign-on, a job scheduler): what it does, what must never break, and which docs page explains it. No history, no ticket numbers.
- A reason that involves two or more files goes to the docs page, and the comment links to it.

```ts
/**
 * Receives every payment event from the gateway. Events repeat and arrive out of order.
 * Never confirm a payment here directly: handlePaymentSuccess() is the only writer for card captures.
 * A row is stored before it is handled, so a crash is picked up by the sweep.
 * Flow and failure cases: docs/finance/10-money-in/02-capture-confirmation-and-webhooks.md
 */
```

## Docs, or an agent file?

Both readers use `docs/`. An agent file holds only what an agent would get wrong without being told: a banned pattern, the one helper to use, the command that proves the change. If the text explains, it is a docs page and the agent file links to it. Long agent files cost money on every task and make agents worse at it.

## Repository, or private wiki?

- An engineer or agent needs it to build, change or verify the system: repository.
- A competitor would gain from it, or the owner changes it without a code change: wiki.
- Both: the mechanism and the setting's name go in the repository, the value and its reasoning in the wiki, with a pointer.

## Public repositories

Never publish a secret, personal data, a vendor negotiation, or a weakness that is not fixed yet. Report such a weakness privately and write the page once it is fixed.
