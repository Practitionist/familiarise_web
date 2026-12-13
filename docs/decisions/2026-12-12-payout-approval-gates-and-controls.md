# ADR: Expert payouts are approved automatically only past risk gates, under administrator controls

- **Status**: Accepted by the owner on 12 December 2026; items 25 and 26 on 13 December 2026.
- **Date**: 2026-12-12
- **Author**: Platform engineering
- **Related**: `docs/finance/40-payouts/03-consultant-payouts.md` (the rules and routes), `docs/finance/40-payouts/01-how-payouts-work.md`, `docs/finance/70-operations/07-go-live-checklist.md` (part 2), `docs/api/wire-change-ledger.md` section 6.22

## Context

Before this decision a batch payout below ₹5,000 was approved at mint by amount alone, and an instant ("Get paid now") payout at or below an environment variable, ₹5,000 by default, so the two doors disagreed at exactly ₹5,000 and the instant limit needed a redeploy to change. Nothing looked at whether the expert had ever been paid, whether their bank details had just changed, or how the amount compared with what they were paid before. The only way to stop money leaving was `ENABLE_LIVE_PAYOUTS=false` and a redeploy; nothing could stop one expert's payouts, and nothing limited what left in a day. The rollout planned for launch (test mode, an owner canary, a few friendly experts, then everyone, with limits raised after clean weeks) needs these controls without a redeploy.

## Decision

1. **Settings store.** The controls are one row in Postgres, `PlatformPayoutConfig`, read through the transaction that mints or sends, and changed only through an audited administrator action. Their starting values and bounds are constants in `lib/payments/payouts/constants.ts`; a missing row reads as the starting values.
2. **What is configurable.** Only the risk dials: the stop switch, the automatic-approval limit, the cap per payout, the platform daily cap and the per-expert daily cap. The ₹250 minimum, the hold periods, the factor 3 and the 7-day bank-change window stay in code.
3. **Who.** Administrators change the controls (the permission that approves payouts, a fresh sign-in for every loosening change, a written reason, one ops log row). Staff read the settings and who is paused and change nothing. Every door works with one active administrator; a second-person rule applies only where the house rule already applies it, when two or more administrators are active.
4. **The gates.** A minted expert payout is approved without a person only when none of these holds, and every one that holds is recorded on the payout: its first payout (`FIRST_PAYOUT`), bank details changed less than 7 days before (`ACCOUNT_CHANGED`), above the automatic-approval limit (`ABOVE_AUTO_LIMIT`), above three times the largest completed payout (`THREE_TIMES_LARGEST`), one earning above the cap per payout (`ABOVE_PAYOUT_CAP`). The batch and "Get paid now" share the rule.
5. **"Changed recently" is 7 days** (D1), the organisation rail's window. The first 48 hours are already refused by the cooling-off, so the gate covers days 2 to 7.
6. **Over a daily cap** (D2), a payout stays APPROVED and is sent by the first run after IST midnight, unless an administrator bypasses the caps for it.
7. **Over the cap per payout** (D3), whole earnings are taken oldest first up to the cap and the rest wait for a later payout; a single earning above the cap is minted alone and held with `ABOVE_PAYOUT_CAP`.
8. **Two daily caps** (D4): a platform-wide total on the expert rail and a per-expert total, each its own stored number. A payout waits if it would cross either. Starting values: ₹25,000 and ₹10,000.
9. **Bypass.** An administrator can let one APPROVED payout go out over both daily caps, with a reason and a fresh sign-in, recorded on the payout (who and when) and in the ops log. It does not lift the stop switch, an expert pause or `ENABLE_LIVE_PAYOUTS`, and the bypassed amount still counts toward the day's totals. There is no bypass of the gates beyond a person's approval.
10. **Organisation payouts** (D5): only the stop switch applies.
11. **The one stop switch stops creation and sending** (D6), on both rails: nothing is minted (batch, "Get paid now", an administrator's batch, organisation batches) and APPROVED payouts on both rails wait at the claim. Nothing is rejected, and PENDING payouts may still be approved while stopped. A stop longer than six days parks for an operator the payouts already staged before it began (see Consequences).
12. **The expert is never told which gate held a payout** (D7). The neutral "being reviewed" notice belongs to the expert-view work.
13. **Hand-approve-everything is a limit of ₹0** (D8), not a separate switch.
14. **Starting values** (D9): not stopped, limit ₹0, ₹5,000 per payout, ₹25,000 platform per day, ₹10,000 per expert per day. Each cap can be switched off (NULL); the limit cannot (₹0 means everything by hand). A cap, when set, is never below ₹250.
15. **The first real payout is a canary of ₹250 or more** (D10); `MINIMUM_PAYOUT_AMOUNT` is unchanged. The ₹1 that moves is the reverse penny drop that proves the account.
16. **Friendly experts are chosen by hand approval** (D11); there is no allowlist.
17. **A pause leaves open payouts in place** (D12), held at approval and at sending. An administrator rejects a pending one deliberately.
18. **An administrator approving an account's holder name is not an account change** (D13).
19. **One report per run.** When a daily cap makes approved payouts wait, the `process-payouts` run reports once, with how many, their total and which cap; a per-payout-cap split is reported once from the batch run. Nothing reaches the expert.

Answered after the build, the same day:

20. **The cap split's edge.** When the oldest earnings that fit under the cap total less than ₹250 and more remain, the payout takes one more earning and is held with `ABOVE_PAYOUT_CAP`: ₹100 then ₹4,950 under a ₹5,000 cap make one ₹5,050 payout for a person, instead of an expert never paid.
21. **The brakes are fast.** Stop and pause need no fresh sign-in and stay open in DEGRADED maintenance; resume, a settings change and the bypass need one.
22. **One administrator may bypass, whatever the amount.** No second approver above ₹25,000 for now; that is a follow-up.
23. **The payee's sentence** while payouts are stopped or paused is "Payouts are paused at the moment. Your balance is unchanged. Contact support if you have a question.", returned only before anything is minted or any earning moves. Every door a payee or an organisation member can call answers a stop and a pause identically ("Get paid now": 409 `PAYOUTS_PAUSED`, the same body); only the administrator doors (`PAYOUTS_STOPPED` on the batch, `EXPERT_PAYOUTS_PAUSED` on approval), the server log, the ops log and the run summaries tell them apart.
24. **A payout counts once, against the day it was admitted** (owner decision, 12 December). A payout counts against the IST day it was approved to send. If the gateway's answer is lost or the server stops, its retry on a later day (within six days) is sent without a second check, so that day's total can exceed the cap by the retried amount; the gateway ignores a repeat of a request it already received, so nothing is paid twice. The stuck-payout run reports such sends once per run. A payout claimed and not yet staged counts on its claim's IST day only, by the instant the claim recorded (`dailyCapAdmittedAt`), and the stuck-payout job clears that instant when it re-arms the payout, so an unsent claim never holds a place on two days. Cap ₹10,000 per expert: on Monday a ₹6,000 payout passes the cap and its answer is lost; on Tuesday a ₹9,000 payout passes and goes; the stuck-payout job then sends the ₹6,000 again on Tuesday without a second check. If the bank never had the Monday request, ₹15,000 reaches the expert on Tuesday, against the ₹20,000 the cap allows over the two days. The option not chosen: checking a staged payout's first gateway request against the day it is sent, which needs a second stamp beside `tdsDeductedAt` (the TDS date, which never moves), cannot tell a request that never left from one whose answer was lost, and holds a staged payout that can then outlast RazorpayX's six-day re-send window.

25. **Stop is instant** (owner decision, 13 December). Every gateway request on either rail, first send or retry in place, first marks its payout (`sendStartedAt`) in one short transaction that holds a send-start advisory lock shared and reads the stop switch, and on the expert rail the pause under the expert row's lock; Stop holds the lock exclusively, so it waits only behind marks in progress, never behind a bank call. After Stop returns, nothing it did not list starts a request; its answer lists the payouts already on their way, which cannot be recalled. A payout stopped before its mark stays approved or retryable and is sent after resume. A pause orders itself the same way for its expert, and approval reads the pause under the same row lock. The mark also reads the payout's destination again under the account rows' share lock, so a freeze or any other change that makes the account unpayable is ordered the same way; and every mint takes the lock shared and reads the switch under the settings row's share lock, so after Stop returns no new payout is created on either rail. Stop stores the starting values first when no settings row exists, so that row is always there to lock. Example: at 10:20 IST a ₹5,000 payout commits its staging; Stop commits at 10:20:01; the payout's mark then reads the switch, nothing is sent, and the stuck-payout job sends it after resume.
26. **"Get paid now" previews what the request mints.** The preview reads the mint's own earnings selection and gates, prices TDS and recovery on that amount, says before the confirm when a person will check the payout (never why), and is refused exactly as the request is while payouts are stopped or paused. The request answers only where the payout is (`status`), never a gate, a cap or the run's internals.

Also decided: `INSTANT_PAYOUT_AUTO_APPROVE_PAISE` is deleted, the stored limit replaces it, and the RazorpayX approval-workflow check joins the go-live checklist.

**Worked example.** With the starting values, Hannah's first payout of ₹4,000 is minted PENDING with `FIRST_PAYOUT` and `ABOVE_AUTO_LIMIT`; an administrator approves it and the hourly run sends it, adding ₹4,000 to the day's platform total and to Hannah's. Later the owner raises the limit to ₹5,000. With ₹20,000 and ₹4,000 already sent today by other experts, Hannah's next payout, ₹3,000, is approved without a person (her second, under the limit and under three times ₹4,000) but would make ₹27,000, so it waits and the 00:05 IST run sends it, unless an administrator bypasses the caps for it, in which case it goes at the next run and the day's platform total reads ₹27,000.

## Alternatives considered

- **Settings in Upstash Redis**, like the cron fleet switch. It fails open when Redis is unreadable, which is wrong for money.
- **Settings in Postgres mirrored to Redis**, like maintenance mode. The mirror exists for the edge; nothing at the edge reads these.
- **An environment variable per setting.** Each change would need a redeploy; the owner ruled it out.
- **48 hours or 14 or 30 days for "changed recently".** 48 hours never fires, because the cooling-off already refuses those days; 14 and 30 days put an expert who changed banks in front of a person for two to four weekly runs.
- **Holding a payout over a daily cap for a person, or not minting it.** The first adds work for the same safety; the second hides the payout from the expert for up to a week.
- **A hard per-payout cap, or holding the whole payout with no split.** A hard cap leaves a large single earning unpaid until the cap rises; no split sends a person every payout above the cap.
- **One daily cap, platform-wide only or per expert only, or across both rails.** The owner chose both totals on the expert rail; across both rails, organisation payouts already approved twice would use up the experts' budget.
- **Gates and caps on organisation payouts.** Every organisation payout already needs the organisation's approval and, above ₹50,000 or within 7 days of an account change, the platform's.
- **A stop switch that stops creation only.** Stopping money leaving would then need a pause per expert or a redeploy; the owner chose one switch for both.
- **Naming the gate to the expert, or a message on every hold.** Naming teaches which thresholds to stay under; the neutral message is for the expert-view work.
- **A separate hand-approve-everything switch, or an allowlist of friendly experts.** Each is a second knob that can disagree with the limit.
- **Rejecting a paused expert's pending payouts automatically.** It emails the expert "payout failed" for an operator's precaution.
- **Stop that waits for sends in flight, or a lock held across the bank call.** Either makes the brake as slow as RazorpayX; the mark makes Stop wait only for a short database step.
- **Using the staging transaction as the mark.** A retry in place has no staging step, and the work between staging and the request would still run after Stop.
- **Reusing the payee's account freeze for the pause.** The payee sets that freeze from the change email and the unfreeze door lifts it, so one column would carry two meanings.

## Consequences

- Until the owner raises the limit, every expert payout waits for a person, including every "Get paid now" request, whose answer then says it awaits approval.
- An approved payout larger than a daily cap waits every day until an administrator bypasses the caps for it; the run reports it each hour it waits.
- A stop longer than six days parks for an operator every payout already staged before it began whose first answer was lost: RazorpayX keeps an idempotency key for seven days, so no retry in place is sent after six, and resuming does not return a parked payout to automatic retry. The window is RazorpayX's and cannot be extended. The operator settles each through the parked-payout door against the RazorpayX statement: bound to its RazorpayX payout id when it was paid, or failed with its earnings returned to a later payout when it was not.
- The send throughput stays at five payouts per rail per hourly run, so a daily cap and a large weekly batch can make payouts wait into the next day.
