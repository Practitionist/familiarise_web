# Round 2 brief for bucket 2 (read with gpt-round2-bucket2.md in this folder)

Rules: /tmp/claude-0/s/560398072242/scratchpad/specs/_common-rules.md (lock, safety, SonarCloud, commit and PR format). Follow .claude/skills/workflow/references/pr-comment-triage.md: every finding is a claim to verify against the code; fix what is real, test first; decline with evidence what is not.

Steps for your PR:
1. `git fetch origin dev && git merge --no-edit origin/dev` in your worktree (bucket 1 is merged; dev is at e4dc5c351). Resolve conflicts as the "Conflicts" section of the findings file says. Never rebase or force-push.
2. Work your PR's findings and the "Also carry" SonarCloud items.
3. Owner decisions of 16 Dec 2026:
   - #3559 R4: a review with no booking on record stays visible and does NOT count toward a score. Rewrite the unit test that pinned the old behaviour. It carries no tag (there is no engagement to describe); say in the PR body how many such rows a read-only count query would find and give the query.
   - #3559 R2: make the one-time recompute automatic instead of an owner step: the catch-up job also selects every expert whose `ratingAggregatedAt` is older than a constant "rules changed at" instant (or NULL), in the same bounded cursor as R6, so every score is recomputed once under the new rules; keep `npm run db:recompute-ratings` documented as the manual alternative. No flag, no env knob.
   - #3561 N3: fix now (route by the viewer's own seat organisation, widening nobody's access). N5: do NOT build; say in the PR body it goes to the Postgres inbox issue #3547, and make sure the digest line and docs call the number a lower bound.
   - #3562 S4: do NOT fix here; it is fixed by the sends-inside-the-transaction PR. Say so in the PR body. S5: accepted, note only.
   - #3563: fix all four (L1 to L4). For L1 keep the after-response timing that hides account existence; prove with a test that the sender work has not STARTED before the response, not only that it is not awaited.
4. If a fix would change money movement, an access rule or a schema, or a finding turns out to need a product choice not written here, stop that item and report it under "Needs decision".
5. Checks on the final head, under the lock: whole jest suite, `npx tsc --noEmit`, eslint, prettier, the database tier for paths that read or write rows. Memory is tight and shared: never run a heavy command outside `flock /tmp/fw-heavy.lock`, and never two at once.
6. Push your branch (the owner has authorised pushing review fixes once checked). Extend the PR body's "Review rounds" table with a round for this outside review: finding, verdict, outcome, and any decline with its evidence. Do not reply to or resolve threads.
7. Append "Outside review round" to your report in /tmp/claude-0/s/560398072242/scratchpad/reports/ and hand back: pushed head SHA, per-finding verdict, check numbers, needs-decision, not-verified.
