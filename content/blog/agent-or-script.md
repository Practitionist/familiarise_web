---
title: When an AI agent is worth building, and when a script is enough
description: A plain test for choosing between fixed code, one model call and an agent loop.
date: 2026-12-23
author: familiarise-team
category: technology
subcategory: ai-agents
tags: [ai, agents]
draft: false
---

An agent is a program in which a language model decides the next step, uses a tool, looks at the result and decides again. That freedom is useful for some work and expensive for the rest.

## Three options, in order of effort

1. **A script.** You know the steps. Code runs them the same way every time.
2. **One model call inside a script.** The steps are fixed, but one of them needs reading or writing ordinary language, such as sorting a support email into a category.
3. **An agent.** You cannot list the steps in advance, because each one depends on what the last one found.

Start at the top and move down only when the option above fails on real examples.

## Questions to ask first

- Can you write the steps as a flowchart? If yes, write the script.
- Can the result be checked by a machine, for example by running tests or matching a total? If not, who will check it, and how long will that take?
- What happens when it is wrong? Reading a file is cheap to get wrong. Sending money or deleting data is not.
- Can you accept a different path, cost and duration on each run?

An agent fits best when the path varies, mistakes can be detected and each step can be undone. Fixing a failing test is a fair example. Running payroll is not.

## What the loop looks like

```mermaid
stateDiagram-v2
  accTitle: Agent loop that plans, acts and checks, with a limit and a person for risky steps
  direction TB
  [*] --> Plan
  Plan --> Approve: risky action
  Plan --> Act: safe action
  Approve --> Act: person agrees
  Approve --> Stop: person refuses
  Act --> Check
  Check --> Plan: not done
  Check --> Done: passes
  Check --> Stop: limit reached
  Done --> [*]
  Stop --> [*]
```

The boxes that matter most are the ones people leave out: a check that does not depend on the model saying it succeeded, a limit on steps or spend, and a person before anything that cannot be undone.

## A worked comparison

Say you want to chase unpaid invoices. A script can find invoices past their due date and send a reminder from a template. That covers most cases, costs almost nothing to run and is easy to explain. You might add one model call to read replies and label them "paid", "disputed" or "needs a person". An agent that negotiates with customers adds a lot of risk for little gain.

## If you do build one

- Give it the fewest tools and permissions the job needs.
- Treat text it reads from web pages, emails and documents as data, never as instructions.
- Log every step, so you can see why it did what it did.
- Collect twenty or so real examples, including awkward ones, and run them after every change.
- Track the cost and time of a successful result, not of a single call.

Before you start, write down what "done" means and how a machine or a person will check it. If you cannot, the problem is not ready for an agent yet. Often the script you write while working that out turns out to be enough.
