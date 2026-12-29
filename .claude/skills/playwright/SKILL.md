---
name: playwright
description: Choose, write, debug and review this repo's Playwright browser journeys in tests/e2e, and work through the list of planned journeys on several machines at once. Covers when a journey is the wrong test, the written plan before the spec, screen helpers, the fixture, reading a CI failure, flakiness, and the review checklist. Use when the user says "Playwright", "browser journey", "e2e test", "add a journey", "journey is red" or "flaky e2e", or when editing tests/e2e or playwright.config.ts.
argument-hint: "[number of lanes] [lane id]"
---

# Playwright journeys

The rules are in `docs/testing/playwright.md`: what runs, the layout, surviving a redesign, and when a browser test is the wrong tool. Read it first. This page says how to work.

## Working through the planned journeys

When asked for the next journey or a number of lanes (`$ARGUMENTS`, default 1), also read `.claude/skills/workflow/references/parallel-lanes.md`. The programme is `playwright`, and one lane is one journey. The list is `lanes.json` beside this file. The aim is 12 to 15 journeys in all. A wider set is the owner's decision.

## Writing one journey

1. **Is it worth a journey?** Its failure must stop a person from doing something that matters, and no cheaper test may show it. Payments work against the Razorpay stand-in. Every other vendor is off, so a flow that needs a call, a chat or an email that arrives cannot be one, and neither can a payout. A flow may start after the email: from a row the fixture wrote, or a link whose token the database holds in plain form.
2. **Read the flow in the code.** Open the page, the route and the status transition. Look for what vendors being off changes. If the flow cannot finish without a vendor, take the lane out as `parallel-lanes.md` says ("The lane cannot be done"); do not add a switch to the product.
3. **Write the plan** as the first text of the draft pull request: who the person is, what they do, what they read on the screen, which row in Postgres proves it, and what the fixture lacks. About ten lines.
4. **Extend the fixture** in `tests/e2e/support/people.ts` and `seed.ts`. Add your own person or plan; never change one that another journey uses. Every journey must pass in any order.
5. **Write the screen helper** in `tests/e2e/screens/`, one per screen. Selectors live only there: role, label and visible text. A control without an accessible name gets one in the product, which is the only product change allowed here.
6. **Write the spec** in `tests/e2e/local/<journey>.spec.ts`, or in `tests/e2e/organisations/` when an organisation pays, importing `test` and `expect` from `../support/test`. Check the screen and the row. Use `expect.poll` for a row that is written after the click, and never a fixed wait.
7. **Check what you can here:** `node_modules/.bin/playwright test --list`, `scripts/dev/heavy.sh --mem 4500 -- npx tsc --noEmit`, eslint and prettier.
8. **Run it in CI.** Agents do not build the app in this repo. Read your diff, mark the pull request ready, and read the `Browser journeys` job. It never blocks a merge, so a green pull request does not mean that the journey passed: open the job. A person with Docker can run `scripts/dev/e2e-local.sh <spec>` instead.
9. **Prove that it can fail.** Put `[proof running, do not merge]` in front of the pull request's title, then push one commit that breaks the product code the journey checks. Wait until its CI run has finished red for the right reason, because a newer push cancels a run. Then revert it, restore the title, and link both runs in the pull request. After a takeover, look for such a commit first and revert it. The final diff holds no trace of it.
10. Add the journey's row to the table in `docs/testing/playwright.md`. Every lane adds one there and in the fixture, so on a merge conflict keep both sides.

## A red journey

1. Read the page in the job log ("Show what a failed journey saw"), then the trace in the `browser-journeys` artifact.
2. Decide which it is, and say so:

   | Cause                      | What to change                                                      |
   | -------------------------- | ------------------------------------------------------------------- |
   | The product is broken      | Nothing in the test. Report the bug.                                |
   | A control was renamed      | The screen helper only                                              |
   | The journey itself changed | The spec, and the pull request says why                             |
   | It depends on timing       | Wait for the thing the person would wait for; never raise a timeout |
   | It depends on another spec | Its own person or plan in the fixture                               |

3. Never delete, skip or loosen it, and never add a retry to hide it. Playwright's own healer agent may skip a test it cannot fix, so `playwright init-agents` is not used here.

## Review checklist

- It says what a person does and reads. No CSS class, DOM path or test-only attribute.
- It proves the result in Postgres, and it was seen to fail.
- Vendor-free: money moves only through the Razorpay stand-in, and a journey that moves it also compares the ledger. No real name, address or key.
- It adds no more than about 30 seconds. Look at the job's time before and after.
