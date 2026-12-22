---
name: model-orchestration
description: Choose which Claude tier runs which part of a large multi-agent effort — the advisor/teacher/student split, the rule that Opus builds only the hard code and Sonnet builds the rest, current model prices and context windows, what each effort level does, per-role effort, how to brief Fable 5.2, session-budget economics, running a fleet on one machine (plan mode, heavy-command queue, memory reaper, worktrees, git stash), and the resume-from-worktree pattern for surviving usage limits. Load when planning any fleet of subagents, when a session keeps hitting usage walls, or when deciding between Fable/Opus/Sonnet/Haiku for a task.
---

# Model orchestration: advisor, teacher, student

One model tier does not fit a whole engineering campaign. Split the work by the kind of thinking it needs, not by who happened to start the session. The advisor writes specs and verifies claims, the teacher builds and triages the code where a mistake is expensive, and the student does everything else: mechanical breadth, UI, docs and small low-risk PRs. This page also holds the rules for running several agents at once on one machine.

## 1. The current family (researched 2026-12-21)

Figures come from Anthropic's official pages (links in Sources). Prices are USD per million tokens (MTok) on the Claude API. Re-check the pricing page before quoting a number in a budget decision, because prices and defaults change between model generations.

| Model             | API ID              | Input / output   | Cache read (hit) | Context | Max output | Reliable knowledge cutoff | Default effort (API) | Default effort (Claude Code) |
| ----------------- | ------------------- | ---------------- | ---------------- | ------- | ---------- | ------------------------- | -------------------- | ---------------------------- |
| Claude Fable 5.2  | `claude-fable-5-2`  | $8 / $40         | $0.20            | 1M      | 128K       | Jun 2026                  | high                 | medium                       |
| Claude Opus 5.6   | `claude-opus-5-6`   | $4 / $20         | $0.20            | 1M      | 128K       | Oct 2026                  | medium               | medium                       |
| Claude Sonnet 5.6 | `claude-sonnet-5-6` | $2 / $10         | $0.10            | 1M      | 128K       | Oct 2026                  | medium               | medium                       |
| Claude Haiku 5.5  | `claude-haiku-5-5`  | $0.10 / $0.50 \* | $0.01 \*         | 1M      | 128K       | Jun 2026                  | medium               | medium                       |

\* Haiku 5.5 is priced by prompt length. A request whose prompt is over 100,000 tokens (cache reads and writes count) pays $0.50 input, $2.50 output and $0.05 cache read. The other three models include the full 1M window at standard pricing.

Facts that matter for budgeting:

- Fable 5.2 costs 2× Opus 5.6 per input and output token ($8/$40 against $4/$20), and 4× Sonnet 5.6. Opus 5.6 and Sonnet 5.6 cost exactly what Opus 5.5 and Sonnet 5.5 did, with the same cache and batch rates, so moving to 5.6 changes no price. Every advisor token spent re-reading files an executor could read is still waste.
- Anthropic says Sonnet 5.6 pulls more tools into its context and costs around 10% more than Sonnet 5.5 at default levels in Claude Code, so a Sonnet fleet is cheaper than an Opus fleet but not free.
- Cache reads are 0.025× the input price on Fable 5.2 and 0.05× on Opus 5.6 and Sonnet 5.6 (0.1× on Haiku 5.5). A cached token therefore costs the same $0.20 on Fable 5.2 as on Opus 5.6, so a long, stable advisor prefix is cheap; fresh reads and output are where Fable's price shows.
- Batch API requests are 50% off. Cache writes cost 1.25× input (5-minute) or 2× input (1-hour).
- Fast mode costs 2× the standard price: $16/$80 on Fable 5.2 and $8/$40 on Opus 5.5. A fast Opus session costs as much per token as a standard Fable session. On the Anthropic API, fast mode is not generally available for Opus 5.6: with fast mode on, Claude Code starts new sessions on Opus 5.5 at fast-mode pricing, and a session that selects Opus 5.6 runs at standard speed even though `/fast` shows ON. Turn fast mode off in any session that is meant to run Opus 5.6.
- Opus 5.6 and Sonnet 5.6 were released on 2026-12-21 and Fable 5.2 on 2026-11-09. Anthropic reports output on Fable 5.2 up to 30% faster than Fable 5.1 and about 55% fewer safeguard blocks. A blocked request comes back with `stop_reason: "refusal"` and a refusal category. Opus 5.6 and Sonnet 5.6 add classifiers for biology, cryptanalysis and, on Opus 5.6, work that could speed up frontier LLM development; server-side fallback can retry a refused request on Opus 5.5 or Sonnet 5.5, and on the API Fable cyber refusals can fall back to Opus 4.8 and biology refusals to Opus 5.
- Opus 5.6 requires 30-day data retention unless the organisation is eligible for zero data retention; on the API a request that does not meet this returns a 400 error. Opus 5.5 has no such requirement.
- Reliable knowledge cutoff is October 2026 on Opus 5.6 and Sonnet 5.6 and June 2026 on Fable 5.2 and Haiku 5.5. Adaptive thinking is always on for Fable 5.2, Opus 5.6 and Sonnet 5.6 (Haiku 5.5 is adaptive but not forced), so effort is the control for how much they reason and what a request costs.
- Thinking blocks are tied to the model that wrote them, and the API drops, without error or charge, any block the next model cannot read. Fable 5.2's blocks are read by Fable 5.2, Mythos 5.2 and Opus 5.6 only. Opus 5.6's blocks are read by Opus 5.6 only, and Sonnet 5.6's by Sonnet 5.6 and Opus 5.6. So a switch from Fable to Opus 5.6 keeps the reasoning, and a switch from Fable or Opus 5.6 to Sonnet 5.6 or to any 5.5 model drops it. Hand work down by launching a fresh agent with a written spec, not by switching `/model` mid-thought.
- Claude Mythos 5.2 is priced like Fable 5.2 but is limited-availability (verified organisations only), so do not plan a fleet around it.
- Claude Code resolves the aliases `fable`, `opus`, `sonnet` and `haiku` to Fable 5.2, Opus 5.6, Sonnet 5.6 and Haiku 5.5 on the Anthropic API. Opus 5.6 and Sonnet 5.6 need Claude Code v2.1.354 or later (run `claude update`), Fable 5.2 needs v2.1.321 and Haiku 5.5 v2.1.293. `best` resolves to the same model as `opus`. An alias can still give an earlier model in these cases:
  - **Enterprise plans.** The default Opus is Opus 5.5 until the organisation allows Opus 5.6 under Organization settings > Models; an organisation restriction that disables a model has the same effect on its alias.
  - **Fast mode.** A saved `opus` alias with fast mode on starts on Opus 5.5 (see the fast-mode bullet above).
  - **A subagent of the same family.** A subagent whose `model` is a family alias such as `opus` runs on its parent conversation's model when the parent is the same family, so a fleet launched from a session pinned to `claude-opus-5-5` stays on Opus 5.5. Start the orchestrator on the `opus` alias, or set a full ID in the definition.
  - **Other providers.** On Amazon Bedrock (Mantle, or a region that keeps an older version), in Claude apps gateway sessions until the gateway offers the 5.6 models, and on older Claude Code versions, the aliases can resolve to older models. In a Claude apps gateway session `fable` still resolves to Fable 5 unless `ANTHROPIC_DEFAULT_FABLE_MODEL` overrides it. Pin a full ID such as `claude-opus-5-6` when the exact model matters, and check the resolved model in `/model`. For an agent that has already run, the `"model"` field in its transcript (`~/.claude/projects/<project>/<session>/subagents/agent-<id>.jsonl`) shows the model it was really sent to.
  - **A session started before the release.** Observed on 2026-12-21 with Claude Code 2.1.354: in a cloud session started on 2026-12-19 under a Fable 5.2 orchestrator, a newly launched agent with `model: sonnet` was sent as `claude-sonnet-5-5` and resumed `model: opus` agents as `claude-opus-5-5`. Agent definitions are read once at session start (a definition file added mid-session was not found), and the likely, unconfirmed cause is that the session resolved its aliases at start. Neither an alias move nor a new pin reaches a running session, so start a new session to put workers on a new model.

## 2. Effort levels

Effort (`low | medium | high | xhigh | max`) is a second, independent lever, often bigger than the model choice. It is a behavioural signal, not a token budget. The scale is calibrated per model, so the same name means a different amount of thinking on different models, and Anthropic says a level on Opus 5.6 or Sonnet 5.6 does not think as much as the same level on its 5.5 predecessor. Anthropic reports that Fable 5.2 at `low` scores close to Fable 5.1 at higher levels. Run a small sweep on your own checks before copying a level from one model or generation to another.

| Level    | What it does (Anthropic's wording, condensed)                                                                                                       | Use it for                                                                   |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `low`    | Most efficient. Large token savings with some capability loss. May skip a check or stop early in a long agent prompt.                               | Simple, high-volume work and subagents where you review each result.         |
| `medium` | Balanced, with moderate token savings. The API default on Opus 5.6, Sonnet 5.6 and Haiku 5.5, and Claude Code's default on all four current models. | Day-to-day engineering with a clear scope, such as implementing a feature.   |
| `high`   | Spends as many tokens as the task needs for excellent results. The API default on Fable 5.2. Most of Fable 5.2's gain is here.                      | Work where verification matters or edge cases are likely, such as bug fixes. |
| `xhigh`  | Extended capability for long-horizon work at higher token spend. Gains over `high` are uneven and task-dependent.                                   | Long agentic or coding runs (over 30 minutes) where a gain has been seen.    |
| `max`    | No constraint on token spending. Slower and costlier than `xhigh` for a small gain. Anthropic reserves it for measuring the model's ceiling.        | A ceiling measurement, or a rare open-ended problem where time is no object. |

All four current models accept all five levels. A model that does not support a level falls back to the highest supported level at or below it. Claude Code and the API disagree on one default: Claude Code starts Fable 5.2 at `medium`, while the API starts it at `high`. Set `effort:` explicitly in every agent definition and every advisor session so the default never decides.

In a subagent definition, `effort:` overrides the session level while that agent runs, but `CLAUDE_CODE_EFFORT_LEVEL` in the environment overrides both. The orchestrator can also pass `effort` per invocation (Claude Code v2.1.292 or later), and that value persists when the agent is resumed. A subagent on a different model than the session does not inherit the session effort, so always set the field.

## 3. The three roles

**Advisor (Fable 5.2).** Owns judgment, not keystrokes: audit synthesis across dozens of sources, architecture and doctrine decisions, money-path code review, and adversarial verification of other agents' claims. The advisor writes specs so complete that a cheaper model can execute them without judgment calls. That spec-writing is its highest-leverage work. Anthropic positions Fable 5.2 for demanding reasoning and long-horizon agentic work, names it as a planner and orchestrator for smaller models, and says to reach for it when Opus 5.6 at higher effort still falls short on your evals.

**Teacher (Opus 5.6).** Executes complex, well-specified work in the code where a mistake is expensive, and teaches the codebase back: builds a whole PR from a numbered spec, triages review comments by verifying each claim against current code, and writes tests that pin semantics. Opus is reserved for money, state, access-control and concurrency code and for the independent second-look reviewer (section 5.1). Anthropic names Opus 5.6 the model to start with for most workloads, and this repository narrows that on purpose because the weekly Opus limit is the scarce resource.

**Student (Sonnet 5.6, Haiku 5.5 for the smallest jobs).** Everything that is not the teacher's code: UI, docs, merging the base branch into a PR, the final check runs, small low-risk PRs, and mechanical breadth such as regenerating a reference doc, sweeping unused imports or applying a decided rename. Anthropic positions Sonnet 5.6 for well-scoped coding and agent work. Haiku 5.5 is for classification, extraction and routing, where its price and latency win. The orchestrator reads every diff a Sonnet builder produces before the PR is called ready.

Escalate on evidence, not vibes. When a student or teacher report contradicts the spec, the advisor re-verifies the claim in code before acting (see section 6, rule g).

### 3.1 Who builds what

Take the first row that fits.

| The work                                                                                    | Who                       |
| ------------------------------------------------------------------------------------------- | ------------------------- |
| A script or codemod can make the change                                                     | Run it; no builder        |
| Mechanical: a decided rename, a base-branch merge, a doc from a written verdict, check runs | Sonnet, `low` or `medium` |
| UI, docs, tooling, tests that need judgment, other small low-risk PRs                       | Sonnet, `high`            |
| Money, state, access-control or concurrency code, and only that                             | Opus, `high`              |

### 3.2 Role table

| Role                                                            | Model           | Effort | Why                                                                                                                                                                                                                                                                                       |
| --------------------------------------------------------------- | --------------- | ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Advisor session (audit or design day)                           | fable           | xhigh  | Long-horizon synthesis. Above `high` the gain is task-dependent, so stop at `xhigh`.                                                                                                                                                                                                      |
| Main session on a shipping effort                               | fable           | medium | Reads every diff, decides, briefs, merges and keeps the tracker (owner decision, 2026-12-22).                                                                                                                                                                                             |
| Advisor ceiling run (rare)                                      | fable           | max    | Only to measure the ceiling on one hard question, with the owner's go-ahead.                                                                                                                                                                                                              |
| Teacher: build a PR in money, state, access or concurrency code | opus            | high   | Multi-file coherence and test writing. See `.claude/agents/pr-builder.md`.                                                                                                                                                                                                                |
| Teacher: triage review comments on that code                    | opus            | high   | Claim-versus-code verification needs care; `pr-builder` does it, and `pr-triager` leaves such threads as needs-decision.                                                                                                                                                                  |
| Teacher: independent second-look review                         | opus            | high   | Only when the owner asks for it; see `.claude/agents/independent-reviewer.md`.                                                                                                                                                                                                            |
| Teacher: edit Razorpay money code                               | opus            | high   | `razorpay-webhook`, `razorpay-one-time-payment`, `razorpay-invoice`, `razorpay-subscription` and `razorpay-db-schema` pin `opus` at `high`. `razorpay-code-audit` pins `sonnet` at `high`; `razorpay-setup`, `razorpay-test-webhook` and `razorpay-diagnostics` pin `sonnet` at `medium`. |
| Student: small low-risk PR                                      | sonnet          | high   | Launch `pr-builder` with `model: "sonnet"` (the per-invocation model wins). The orchestrator reads the whole diff.                                                                                                                                                                        |
| Student: triage review comments on other PRs                    | sonnet          | medium | Non-money triage; see `.claude/agents/pr-triager.md`. Money, state and access threads go to `pr-builder`.                                                                                                                                                                                 |
| Student: UI, labels, accessibility                              | sonnet          | high   | Visible quality matters more than token savings.                                                                                                                                                                                                                                          |
| Student: docs that verify claims in code                        | sonnet          | high   | Stale docs mislead the agents that read them; see `.claude/agents/documentation-writer.md`.                                                                                                                                                                                               |
| Student: E2E scenarios, lean preview re-checks                  | sonnet          | medium | Breadth over depth; see `.claude/agents/sweeper.md`.                                                                                                                                                                                                                                      |
| Student: preview QA                                             | sonnet          | xhigh  | Full rounds on state or money: many cases and long runs; see `.claude/agents/qa-preview.md`.                                                                                                                                                                                              |
| Student: rename or lint sweep                                   | sonnet or haiku | low    | Mechanical.                                                                                                                                                                                                                                                                               |
| Student: merge the base branch into a PR                        | sonnet          | low    | Mechanical; see `.claude/agents/mechanic.md`. A conflict inside money, state, access or concurrency code goes back to the Opus builder that owns the PR.                                                                                                                                  |
| Student: a release from `dev` to `prod`                         | sonnet          | medium | Opens, waits, merges on the owner's go-ahead and checks production read-only; see `merge-protocol.md`.                                                                                                                                                                                    |
| Student: final check runs                                       | sonnet          | low    | Numbers and failures only; see `.claude/agents/check-runner.md`.                                                                                                                                                                                                                          |

Choose the lowest effort that passes your checks. It is the biggest cost lever you control.

### 3.3 Briefing Fable 5.2

Anthropic's Fable 5.2 prompting guide reports four behaviours that change how an advisor session and its briefs should be written.

1. **It stops early at low and medium effort.** On long tasks it may end a turn with a list of what remains or an offer to continue. A main session at `medium` needs the finish clause from section 5, rule 3, in every long brief, and so does the session itself on a long task.
2. **It delegates readily when prompts invite it.** At `xhigh` and `max` it also starts subagents to review its own work. An unpinned subagent (`general-purpose`, `Plan`, a fork) runs on the session's model, so from a Fable session it bills at Fable rates. Pass `model` on every ad-hoc launch, and prefer the pinned role agents in `.claude/agents/`. The built-in `Explore` agent already runs on Opus under a Fable session on a subscription or Console account.
3. **Stacked cautions make it hold back routine work.** It follows "never" rules, notes and reviewer conditions closely, and in multi-agent setups it may ask for approvals it does not need. Do not add blanket "never" lines to briefs. Give each rule its scope and reason, and name the steps that need no approval, for example read-only Supabase queries, re-running a failed `tsc` or `jest`, and retrying a timed-out read. Keep the owner's confirmation step for merges, database writes, deletions and any push the brief does not authorise. A role agent whose brief says to deliver a draft PR (`pr-builder`, `sweeper`) pushes it without asking; the orchestrator still pauses before pushing its own work.
4. **What the brief says about ownership changes the diff.** A sentence that calls the code its own makes it merge duplicates and fix nearby problems, at about 1.5× output tokens and with changes nobody asked for. This repository's rules want small, scoped diffs, so leave that sentence out of builder briefs and state the file scope instead.

Two smaller points: a line telling it to "answer directly without deliberating" no longer reduces its thinking at `medium` or above, so lower the effort instead; and it follows style rules literally, so a hard word limit per sentence makes its prose choppy.

## 4. Mechanics in this repo

Subagent definitions live in `.claude/agents/*.md`, and the index is `.claude/agents/README.md`. The frontmatter carries the contract:

```yaml
---
name: pr-builder
description: Build one PR from a numbered spec produced by the orchestrator.
model: opus # sonnet | opus | haiku | fable | full id such as claude-opus-5-6 | inherit
effort: high # low | medium | high | xhigh | max
---
```

Model resolution order for a subagent: the per-invocation `model` parameter (aliases only), then the definition's `model`, then `CLAUDE_CODE_SUBAGENT_MODEL`, then the main conversation's model. A fork always inherits the parent model, so an advisor cannot fork itself into a cheaper executor. Launch a fresh agent with the spec inline instead. Workflow scripts take per-call `{model, effort}` on `agent()`.

The definitions use the aliases `opus` and `sonnet`, so they follow the alias to a new generation when Claude Code does, and no definition needs editing. To move to the next generation: run `claude update`, read the version-history table on the model-config page for the version at which `opus` and `sonnet` change, confirm in `/model` that the orchestrator session resolved to the new model (a subagent of the same family follows its parent, section 1), then update the model table and prices in section 1 and the effort calibration in section 2. Pin a full ID in a definition only when the exact model matters, such as holding an agent on an older model on purpose or running a newer model than a same-family parent, and note why next to the pin.

## 5. Session-budget economics

Every subagent draws on the same session usage pool, weighted by its model's cost. A Fable orchestrator that launches six Fable executors in parallel multiplies its own burn rate about sevenfold and hits the wall mid-write. Agents die after the expensive read phase and before the cheap write phase. Depending on the plan and seat tier, Fable can also bill to usage credits instead of the included limits (the `/model` picker then marks it "Requires usage credits", and `-p` or Agent SDK runs bill without asking), so a Fable fleet can cost real money outside the shared pool. Anthropic's launch note says Fable counts for up to 50% of weekly usage limits on Pro and standard Team seats. Rules:

1. **Executors run on cheaper tiers than the orchestrator.** That is the point of the split.
2. **Serialize when the pool is uncertain.** Two agents that finish beat six that die at 80%.
3. **Every long-running agent prompt carries a finish-and-limit clause**: "Finish the whole brief. Do not stop to list what remains or to offer to continue while doable work is left. Diagnose ordinary obstacles (a failed command, a timeout, a busy lock, an empty result) and work through them. Stop only at a deliberate blocker or a decision that is the owner's, and say plainly what you found. If you approach a session limit, commit what is consistent. If this brief authorises a draft PR, push and open it marking unfinished items; otherwise leave the commit local. Report the branch, the commit and the unfinished items." An agent that dies silently strands its work in a dirty worktree.
4. **Resume, never restart.** A dead agent's worktree keeps its uncommitted edits. The relaunch prompt says: `cd` into the worktree path, run `git status` and `git diff`, keep coherent edits, finish incoherent ones, and it carries the dead agent's last progress note.
5. **State lives in one tracker comment**, edited in place on the tracking issue and read first after a context summary: the owner's decisions newest first, the latest state, and each branch and pull request with its next step. Any later session, on any model, can pick up from it. The repository is public, so a fault that is not fixed and released is never written there.

### 5.1 Which tier builds what

The weekly Opus limit is the scarce resource of a fleet, so the split of builders between Opus and Sonnet is a rule, not a preference. In December 2026 a fleet of six to ten Opus builders exhausted the weekly Opus limit twice within three days, and each stop cost most of a day. Opus 5.6 and Sonnet 5.6 cost the same as their 5.5 predecessors ($4/$20 and $2/$10), so the lever is which tier does what, not price.

1. **Opus builds only the hard code.** Opus 5.6 builds and triages money, state, access-control and concurrency code, and runs the independent second-look reviewer. Nothing else defaults to Opus.
2. **Sonnet builds the rest.** Sonnet 5.6 takes UI, docs, merging the base branch into a PR, the final check runs, and small low-risk PRs. The orchestrator reads every Sonnet-built diff before the PR is called ready, because the cheaper tier is the one that gets the second look.
3. **As many builders as have disjoint file sets and as the plan's Opus allowance permits, with at most four Opus builders at once.** Four is a quota rule, not a machine limit; how many heavy commands run together is decided by `scripts/dev/heavy.sh` (section 6, rule b).
4. **All builders of one effort run in one session** (the owner's rule), because coordination is lost across sessions. Use a separate session only for work that shares no file and needs no coordination, such as converting tests.
5. **A builder keeps its model for the task.** A builder that is mid-task finishes on the model it started on, and new work starts on the new model. This matches the rule against switching `/model` mid-thought (section 1): a switch can drop the builder's reasoning, so the change of model waits for the next task.

Settings to decide per campaign:

- Advisor, teacher and student models (defaults: fable for the advisor, opus for money, state, access-control and concurrency code, sonnet for everything else).
- Session effort default (the main session at `medium`, Opus builders at `high`, other agents as their definitions pin; `xhigh` for audit or design days; `max` only for a ceiling run).
- Parallel Opus builder cap (the owner's quota rule is four, section 5.1).
- The finish-and-limit clause pasted into every agent prompt.
- Which findings force advisor re-verification (suggest anything touching payments, locks, auth or data deletion).

## 6. Running a fleet on one machine

Machines differ, so read this one when you start: `scripts/dev/heavy.sh --machine` prints its memory, free memory and cores. Agents share it, one browser profile and one `git stash`. These rules come from the 2026-11-08 multi-agent session.

a. **Plan mode.** Background subagents launched while the main session is in plan mode inherit plan mode and only plan. Exit plan mode before launching builders and QA agents, or resume them with a message afterwards.

b. **Heavy commands queue for memory.** Run `tsc`, a wide `jest` run and `eslint` over many files through the queue, with `--mem` set to the command's expected peak in MB (1024 when omitted; the type check peaks near 7168):

```bash
scripts/dev/heavy.sh --mem 7168 --label tsc -- env NODE_OPTIONS=--max-old-space-size=8192 node_modules/.bin/tsc --noEmit
```

Every worktree on the machine shares the queue. A job starts, first come first served, when its peak fits beside what running jobs have reserved and not yet used, with a margin, and one job per two cores at most; on an idle machine it always starts. The reservation ends with the command, and a killed job's is cleared by the next in line. The two repo-owned scripts queue each heavy step themselves, so never wrap them: `scripts/dev/pre-push-checks.sh <log-dir>` (every pre-push step, see c below) and `scripts/dev/db-tier-local.sh [--log-statements] <log-file> [jest args…]` (the database tier on a disposable Postgres, `.claude/skills/booking/references/verification.md` section 11). The `check-runner` agent runs them and returns only the numbers and the failures.

c. **Memory reaper.** Claude Code's low-memory reaper can kill idle background shells, and a repo-wide `jest --changedSince` was killed that way. Run a targeted suite list: the tests the branch touched, committed or not (`git diff --name-only origin/dev -- '__tests__/*'` covers commits plus staged and unstaged edits; add `git ls-files --others --exclude-standard -- __tests__` for new untracked suites) plus the suites that import the changed modules. CI runs the whole suite (section 7). Where the whole suite has to run locally, use `scripts/dev/pre-push-checks.sh <log-dir>`, detached with `nohup`, which survives the reaper. It takes one jest worker per two cores (fewer when memory is short) and `--workerIdleMemoryLimit=1200MB`: jest checks a worker's memory after each suite and replaces one found above the limit, so it is not a cap on a single suite. A UI suite that times out at 5 seconds while Chrome or a second jest is running is re-run alone before it is called a failure.

d. **Separate worktrees.** Parallel builders get separate worktrees and branches with disjoint file sets. Give them a rule for shared files, for example each builder adds its own block in a shared label file instead of editing common lines. The orchestrator merges the branches afterwards with `git merge --no-ff`. Create each with `scripts/dev/worktree.sh add <branch> [base]`, which gives it its own `node_modules` (AGENTS.md section 3).

e. **No `git stash`.** The stash is shared across all worktrees, so one builder's stash can be popped by another. Builders commit work in progress instead of stashing.

f. **Who gets what.**

- Money work (`lib/payments/`, tax) and other state, access-control and concurrency code go to Opus at high effort.
- UI, labels and accessibility go to Sonnet at high effort. So do small low-risk PRs, and the orchestrator reads each Sonnet-built diff (section 5.1).
- Docs go to Sonnet at high effort (`documentation-writer`); a doc regenerated from a written verdict goes to Sonnet at low effort (`mechanic`).
- A full preview QA round goes to Sonnet at extra-high effort (`qa-preview`); a lean re-check of a few cases goes to Sonnet at medium effort (`sweeper`).
- Merging the base branch into a PR goes to Sonnet at low effort (`mechanic`), and the final check runs go to Sonnet at low effort (`check-runner`).

g. **Verify the brief.** A builder's report can disprove the orchestrator's premises. In the 2026-11-08 session, two of the three claims in a money brief were wrong. The orchestrator re-checks any contradicted claim in code before acting on it, and corrects the brief before relaunching anyone.

h. **A QA run pins the head.** While a preview QA run is in progress, nobody pushes to that branch: the builder waits for the orchestrator's message, never for a report file to appear, and the QA agent writes its report once, at the end, with the head recorded at the start and the end. A push in the middle of a run made one round describe two builds.

The hold is enforced by a hook, not only by this rule. `qa-preview` (and `sweeper` on a preview re-check) takes the hold with `scripts/dev/qa-hold.sh take <branch> <PR> <head>` before the first case. That writes `/tmp/fw-qa-hold/<key>` (the branch with `%` as `%25` and `/` as `%2F`) holding `<PR> <head> <UTC ISO time>`, never overwrites another run's fresh hold, and prints the line. The agent releases it with `scripts/dev/qa-hold.sh release <branch> "<line>"` when the run ends, which removes the file only if the file still holds that line. `.claude/hooks/qa-push-hold.sh`, a `PreToolUse` hook on every Bash call, blocks a `git push` to a held branch with a message naming the PR, the head and the hold's age, ending "wait for the QA run to end, or for the orchestrator to remove the hold file". That message means a QA run is still reading the preview: do not retry or work around it; wait for the orchestrator. The rule is deliberately conservative, because a false block is cheap and a missed one is not. The hook checks the branch checked out in every directory the command involves (the call's cwd and each absolute `cd` or `-C` directory, quoted or not) and every plain word after any `push`, and it blocks on `--all`, `--mirror`, `--branches`, `--repo`, a `*` refspec, a bare `:` or any relative `cd` or `-C` directory while any fresh hold exists. A push of another branch from a held checkout is therefore blocked too: run it from another worktree, or ask the orchestrator. A hold older than 3 hours is stale and lets the push through with a note, and any error inside the hook allows the push. It is a guard, not a boundary. Its known limits are `remote.*.push` and `push.default` configuration, git aliases, and shell functions and variables that hide the word push; a quoted string that merely contains `git push` is blocked, harmlessly. A QA agent that died without cleaning up leaves its hold behind: the orchestrator removes it with `rm -f` once it knows the run is over. With no hold directory the hook exits before reading its input, so it costs every other Bash call about 2 ms.

i. **How many at once.** Builders by disjoint files and quota (section 5.1), heavy commands by the queue (rule b). A QA agent in the browser is not in the queue, so expect UI test timeouts while it runs.

j. **Reports go to files.** Each agent writes its result to a named file under `temp/` and returns a short summary. The orchestrator's context is summarised in a long session, and a result that lived only in a notification is lost with it.

k. **Fix the class, not the line.** Clean suites and passing previews have missed what a fresh reader found. After a fix in access or money code, the builder sweeps the same class (every caller, every path that can throw between a write and its check) before the next review pass. Which reviews run, and when an outside one is worth it, is in `pr-comment-triage.md`, "Which reviews a pull request gets".

## 7. Keeping many workers moving

- A builder runs only the affected suites, eslint, Prettier and the few database suites that prove its fix, then pushes, because CI runs the whole unit suite, a cold type check and, when the change can break it, the database tier on every ready pull request in about 8 minutes; the full local scripts are for a machine without CI or for finding out why CI failed.
- Add workers only while their files do not overlap, because after that the limits are the Opus quota, merge conflicts and reading the diffs.
- Keep pull requests small and merge each once it is green and read, because finished work that waits for a bigger bundle goes stale.
- A reviewed pull request that waits only for CI may use auto-merge once the required check is on (`pulls/{n}/ccr/auto_merge` from a cloud session), so nobody has to watch it; never before review, never on `prod`, never with a migration the owner has not agreed to.
- Batch questions and approvals for the owner, because each interruption stalls the work behind it. Research each one first, put the recommendation first, and give its size and priority; record the answer in the tracker, and act on no more than it covers.
- Never merge past a red check, and never cut a test that fails first, database tests for money code, reading each diff or the owner's approval of migrations, because speed is worth nothing on a broken `dev`.
- Set each worker's effort on purpose: an agent type with its own `effort:` uses that and a general-purpose worker takes the session's, so choose the agent type, or name the effort when the owner asks for one.

## Sources

Fetched 2026-12-21 unless a line says 2026-11-11.

- [Models overview](https://platform.claude.com/docs/en/about-claude/models/overview): IDs, prices, context windows, max output, default effort, knowledge cutoffs, retirement dates.
- [Pricing](https://platform.claude.com/docs/en/about-claude/pricing): cache write and read prices, fast mode, batch, the Haiku 5.5 prompt-length tiers.
- [Claude Opus 5.6](https://platform.claude.com/docs/en/models/opus-5-6/overview) and [Claude Sonnet 5.6](https://platform.claude.com/docs/en/models/sonnet-5-6/overview): release date, IDs, specifications.
- [What's new in Claude Opus 5.6](https://platform.claude.com/docs/en/models/opus-5-6/whats-new-opus-5-6) and [What's new in Claude Sonnet 5.6](https://platform.claude.com/docs/en/models/sonnet-5-6/whats-new-sonnet-5-6): data retention, thinking-block switches, refusals and fallback.
- [Introducing Claude Opus 5.6 and Claude Sonnet 5.6](https://www.anthropic.com/claude-opus-5-6-and-sonnet-5-6): unchanged prices, the Sonnet 5.6 cost note, safeguards.
- [Effort](https://platform.claude.com/docs/en/build-with-claude/effort): what each level does, per-model defaults and recommendations.
- [Preserved thinking](https://platform.claude.com/docs/en/build-with-claude/preserved-thinking): which model switches keep the reasoning.
- [What's new in Claude Fable 5.2](https://platform.claude.com/docs/en/models/fable-5-2/whats-new-fable-5-2): breaking changes, thinking-block binding, refusals and fallback, behaviour differences.
- [Prompting Claude Fable 5.2](https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/prompting-claude-fable-5-2) (fetched 2026-11-11): effort calibration, early stopping, ownership, subagents, caution pile-up.
- [Introducing Claude Fable 5.2 and Claude Mythos 5.2](https://www.anthropic.com/claude-fable-and-mythos-5-2) (fetched 2026-11-11): release date, speed, refusal rates, plan usage, Fable-versus-Opus guidance.
- [Claude Code model configuration](https://code.claude.com/docs/en/model-config): Claude Code effort defaults, aliases, version history, provider resolution and Enterprise defaults.
- [Claude Code fast mode](https://code.claude.com/docs/en/fast-mode): Opus 5.6 and fast mode.
- [Claude Code subagents](https://code.claude.com/docs/en/sub-agents): `model` and `effort` frontmatter, resolution order, same-family alias rule, forks, plan-mode inheritance, Explore under Fable.

Not verified: why a session started before the 5.6 release kept resolving `opus` and `sonnet` to the 5.5 models after Claude Code 2.1.354 (observed 2026-12-21; the official pages do not explain it). A hard per-model rate-limit or usage-pool weighting for Claude Code subscriptions, including whether the weekly Opus limit counts Opus 5.6 differently from Opus 5.5. No official figure was found, so the "about sevenfold" burn rate in section 5 is an observed estimate, not a published number.

## Deprecated & Superseded Approaches

- **Old price figures.** Earlier versions of this page quoted Fable 5.1 at $10/$50 (2.5× Opus 5.5), Fable at "$10/$50 vs Opus $5/$25", Sonnet at "$2/$10 (rising to $3/$15)" and Haiku at "$1/$5". Fable 5.2 is $8/$40 (2× Opus 5.6), Opus 5.6 is $4/$20, the Sonnet 5 price increase to $3/$15 was cancelled and $2/$10 is the standard price, and Haiku 5.5 is tiered at $0.10/$0.50. Delete any budget text that still uses the old numbers.
- **Opus 5.5 and Sonnet 5.5 as the current builders.** The `opus` and `sonnet` aliases moved to Opus 5.6 and Sonnet 5.6 at Claude Code v2.1.354 (from v2.1.280 and v2.1.284 before that). Opus 5.5 (`claude-opus-5-5`) and Sonnet 5.5 (`claude-sonnet-5-5`) are the previous generation at the same prices. They remain the fallback targets for refused 5.6 requests and, on an Enterprise plan, the default Opus until the organisation allows Opus 5.6. Do not pin them in a definition unless the pin is the point.
- **Sonnet at `high` by default.** Sonnet 5.5 defaulted to `high` on the API and Sonnet 5.6 defaults to `medium`, so an API request that omits effort runs one level lower than before. Claude Code defaults to `medium` for both generations. Always set effort explicitly.
- **A second-model review round on every money PR, and an internal second look offered by default.** One outside pass on risky new work replaced them (`docs/decisions/2026-12-22-release-and-review-rules.md`).
- **The main session at `high` or above.** A shipping effort's main session runs at `medium`; `xhigh` stays for audit and design days.
- **Every builder on Opus.** The earlier default sent every PR builder to Opus at high effort, and the fleet size was capped at two or three executors until the pool was measured. A fleet of six to ten Opus builders then exhausted the weekly Opus limit. Opus now builds only money, state, access-control and concurrency code (section 5.1), and the cap is four Opus builders.
- **"Only Fable and Mythos read Fable's thinking."** Opus 5.6 now also reads Fable 5.2's thinking blocks. A switch to Sonnet 5.6, Haiku 5.5 or any 5.5 model still drops them.
- **A lock, a shared `node_modules` and fixed machine sizes.** One `mkdir` lock ran one heavy command at a time whatever its size, every worktree symlinked the main checkout's `node_modules` so one `prisma generate` broke the others, and rules named the machine's RAM and cores. The queue, a copy per worktree and reading the machine replaced them.
- **`pr-triager` on Opus and the money-editing `razorpay-*` agents on Sonnet.** Non-money triage is Sonnet work now, and the Razorpay agents that edit money code pin Opus.
- **Fable 5.1 as the advisor.** `fable` resolved to Fable 5.1 from Claude Code v2.1.257 until v2.1.321, and `best` used to follow `fable`. Fable 5.1 is now legacy; do not pin `claude-fable-5-1`.
- **`max` on audit and design days.** The advisor audit row used `max`. Anthropic's Fable 5.2 guidance puts most of the gain at `high` and calls `max` slow for a small gain, so audit days now run at `xhigh` and `max` is a rare ceiling run.
- **"Mythos-class: Fable".** The advisor tier is named by model, now Fable 5.2. Mythos 5.2 is limited-availability and is not a fleet tier.
- **Older generations.** Opus 5, Opus 4.x (Opus 4.5 to 4.8 at $5/$25), Sonnet 5 and Sonnet 4.6 ($3/$15) are legacy. Do not pin them in agent definitions. Opus 4.6 and Sonnet 4.6 also lack the `xhigh` level, and Opus 4.7 defaulted to `xhigh`.
- **Extended thinking.** The manual `thinking.type: "enabled"` plus `budget_tokens` mode is not accepted on later models. Adaptive thinking steered by effort replaces it.
- **Opus at high everywhere.** Opus 5.5 and 5.6 default to `medium`. Earlier Opus models defaulted to `high`, so an agent that omits `effort:` runs one level lower than it used to. Always set it explicitly.
- **The worked-example train.** The earlier page told one night's story of a ten-PR train, including four fleets that died to the shared-pool mistake. Its lessons now live in sections 5 and 6 as rules.
