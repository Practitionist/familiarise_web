# Land the vocabulary rename after Release 3 is cut

## Context

The rename (consultant → expert, consultee → learner, subscription → mentorship) is built as nine PRs. Three word PRs passed every GitHub check, but `dev` has moved and all of them conflict again. Two things changed on 23 December:

- **Release 2 is frozen.** #3897, from the fixed branch `release/2026-12-23`, replaces #3857. Nothing new gets in, and `dev` is open again for Release 3.
- **Another session owns Release 2 and the fix and video PRs.** The renames touch about 3,000 files and overlap most of those PRs, some in payment code.

**Outcome:** fixes and video ship first as Release 3. The renames merge into `dev` right after Release 3's branch is cut, and ship as Release 4.

## Decisions (owner, 23 December)

| Question | Answer |
| --- | --- |
| When | Right after Release 3's branch is cut, not as its last step |
| Meanwhile | Pause: no pushes and no test runs. Rebuild once, at the end |
| Go signal | I watch and start myself |
| Legal wording (#3893) | Approved |
| Migration in #3871 | The owner starts it by hand (`_contract` folder, as built) |

This differs from the other session's list, which puts the renames inside Release 3, so that session must be told.

## Step 1: make the hold safe (now)

1. **Replace the scheduled check** `trig_015FypF9ZrrBpo8NcJozfCHV`. It fires at 23:22 UTC and would start merging on the old rule about #3857.
2. **Convert #3865, #3866, #3867 and #3872 to draft.** The other five already are. A draft cannot be merged by accident, and pushes to it run no tests.
3. **Correct the "Merge" section of all nine descriptions.** They say to wait for Release 2 (#3857), which would let another session merge them too early. New text: "Hold until the Release 3 branch is cut. Merged by the rename session, in the order below."
4. **Give the owner a short message to paste** to the other session: renames move to Release 4, #3872 goes first, please say when Release 3 is cut.

## Step 2: watch

Check about every 4 hours, silently when nothing changed. Start only when **all** of these hold:

- A PR into `prod` exists from a `release/*` branch newer than `release/2026-12-23`.
- That branch contains #3736, #3749 and #3739, and the fix PRs its description names.
- `dev` is green, and nobody has merged into it for 30 minutes.

If Release 3 is opened from `dev` itself and not from a fixed branch, do **not** start; ask the owner. If the signal is unclear, ask.

## Step 3: rebuild and merge, one at a time

| Order | PR | How it is rebuilt |
| --- | --- | --- |
| 1 | #3872 screen text and comments | Merge `dev`, run the text pass on the files `dev` changed |
| 2 | #3865 learner | Script from `dev`, then reapply the hand fixes |
| 3 | #3866 mentorship | Same |
| 4 | #3867 expert | Same |
| 5 | #3868 docs, skills, prompts | Merge `dev`, text pass on changed docs |
| 6 | #3871 stored values | Merge `dev`; move the stored refund reason "request rejected by consultant" with its reader; **the owner then starts the migration on dev** |
| 7 | #3893 legal pages | Merge `dev`, set the three "Last Updated" dates |
| 8 | #3894 small names | Merge `dev` |
| 9 | #3895 old-words check | Final pass on its allowed list; must be green |

#3872 goes first, not fourth as in the other session's list, because the word PRs are rebuilt on top of it.

- **Tools:** branch `claude/rename-tooling`, folder `tools/rename/` (`rename.cjs`, `prose.cjs`, `build.sh`, `strip.sh`, the per-word `.json` rules). Some scripts hold absolute scratchpad paths; make them relative first, since the container may be new.
- **Hand fixes** are the commits after "wip strip" on each branch. Apply them file by file: a single patch fails as a whole when one test file has moved. Then compare with the old branch so nothing is dropped.
- **Merge rule:** CI green on the current head, no open thread, I have read the diff, squash merge. If `dev` turns red, stop.
- While this runs, `dev` should take no other merges. Tell the owner when it starts and when it ends.

### Traps already found, checked on every rebuild

- Stored or vendor values must not change before #3871: `subscription-*` event ids, lock keys, audit kinds, refund reasons. The Novu workflow id `subscription` is live and stays for good (#3869).
- Values inside raw SQL, URL-encoded addresses, and code that matches on message wording.
- Plain `"."` strings and words such as `"constructor"` that an earlier script version damaged.

## Verification

Per PR, before the push:

- `noise.py` lists every changed line the rename does not explain; `sqlscan.cjs` lists changed SQL and quoted values. Read both.
- `routes.cjs`: every internal link resolves to a real page or route, the same as on `dev`.
- The comment guard, lint, Prettier and the whole Vitest suite (about a minute).

Then full CI: type check, unit, four database shards, browser journeys. At the end:

- #3895 is green, which proves no old word is left outside its allowed list.
- Both dashboards, checkout and explore are clicked through on the final preview.
- #3034 is closed by #3895. `makeUp` → `replacement` and the newsletter wording were not chosen; list them on the issue as not planned.

## Owner steps

1. Paste the message to the other session.
2. After #3871 merges: start DB Migrate by hand on `dev`, naming the contract folder, and approve it. Builds on that database are blocked until then. The same on `prod` with Release 4.
