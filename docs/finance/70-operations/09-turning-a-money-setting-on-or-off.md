---
title: Turning a money setting on or off
type: how-to
audience: the owner, and whoever changes a money setting on the host
status: live
last-reviewed: 2027-01-02
---

# Turning a money setting on or off

Some money rules are settings on the host and not data in the app. A wrong change can send money twice, or hold it back for everybody. Follow the same steps each time, and keep a line of what was changed, when and why in the cutover issue, because the host keeps no reason.

## The steps

1. **Read the row below.** It says what happens to work that is already waiting. That is the part that surprises people.
2. **Change one setting at a time**, in the production context of every host that can serve the site. The standby host must hold the same value, or a failback changes the rule.
3. **Type the value exactly.** Each setting reads one exact word: `"true"` turns the off-by-default ones on, and `"false"` turns the on-by-default ones off. `TRUE` or a space counts as neither.
4. **Redeploy.** A setting is read when the process starts.
5. **Check it before you leave**, with the last column. The daily digest lists the go-live moment, live payouts, dunning suspension and the tax engine, and every money job logs the same four before it runs (`logMoneyFlags`), so a setting missing on one host shows there.
6. **To go back**, set the old value and redeploy. Going back stops what comes next and undoes nothing that was already done.

Never change one while a payout is on its way or a maintenance window is open.

## Each setting

| Setting                                     | Now | Who decides                            | What happens to waiting work when it changes                                                                                                                                                                                                 | Check                                                                        |
| ------------------------------------------- | --- | -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `PAYMENTS_LIVE_FROM`                        | -   | The owner, once                        | Everything paid before it stays practice money for ever ([the moment](../40-payouts/11-practice-money-and-the-go-live-moment.md)). Never move it after a real payment                                                                        | A test purchase from before it earns no payout                               |
| `ENABLE_LIVE_PAYOUTS`                       | off | The owner, after every gate            | On: the next run sends **every approved payout**, old ones too. Read the approved list first, set the limits low and send one small payout ([go-live](07-go-live-checklist.md)). Off: approved payouts wait; those already sent still finish | The Payouts page shows the canary as paid, with the bank's reference         |
| `ENABLE_DUNNING_SUSPEND`                    | off | The owner                              | On: organisations with an old overdue invoice stop booking, at most 20 invoices a night. Tell them first. Off: checkout lets them book again at once; the stamp stays on the invoice                                                         | One overdue organisation's booking is refused, and works again after it pays |
| `ENABLE_CONSOLIDATED_INVOICE`               | on  | Nobody should turn it off              | Off: no monthly invoice is made, and what organisations owe piles up unbilled. On again: the next run on the 1st bills all of it                                                                                                             | The run's summary counts invoices                                            |
| `ENABLE_HOST_ORGS`                          | off | The owner                              | On: hosts can be created, and a new sale is split three ways. Off: a new sale is not split any more, but hosts that exist keep the capability                                                                                                | A test sale on a host's expert has an organisation share                     |
| `ENABLE_TDS_194O_GROSS`, `TDS_ENGINE`       | on  | The owner, after the accountant writes | The next payout is taxed by the new rule; payouts already sent keep the old one ([gate 2](07-go-live-checklist.md#gate-2-the-chartered-accountants-written-answers-before-any-live-payout))                                                  | The next payout's tax line                                                   |
| `ENABLE_TDS_ADMIN_VIEW`                     | off | The owner                              | Nothing moves: it only shows the filing pages                                                                                                                                                                                                | The page opens for an admin                                                  |
| `ENABLE_SAVED_CARDS`, `ENABLE_CHECKOUT_EMI` | off | The owner, after Razorpay allows it    | Open checkouts keep what they showed                                                                                                                                                                                                         | The next checkout shows the choice                                           |
| `RAZORPAY_ALLOW_TEST_KEYS_IN_PRODUCTION`    | on  | Goes away with the live keys           | Without it a production site with test keys does not start. Put the live keys in, then delete it                                                                                                                                             | The site starts, and its log names no test key                               |

**Example.** Two payouts were approved in December while live payouts were off: ₹8,000 and ₹42,000. Turning the setting on sends both in the next hourly run, not only the ones approved from then on. So the admin reads the approved list first and rejects the one that should not go.

## Settings an admin changes in the app

These take a reason, write the activity log and work at once, without a redeploy: the payout stop switch, limits and pauses, the platform fee, the trial price floor, discount codes, the referral programme with its checks, and maintenance. **Prefer one of these to a host setting**: it says who changed it and why, and both hosts read the same value.

A host setting is right only when the process must know it before it can read the database, or when a mistake must need a deploy.

## Maintenance and money

- Once payouts are live, don't open a window from Monday 20:00 to 23:00 UTC (Tuesday 01:30 to 04:30 IST): the weekly batch is made then. A batch cut in half is safe, because each payout is claimed once, but it pays late.
- What to run afterwards: [after maintenance](../../maintenance/06-post-maintenance-recovery.md).

### Why not one switchboard in the app

| Considered                            | Why not                                                                                                                                                                                                               |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Every setting as a row an admin edits | A flip in the middle of a run would settle some payments one way and the rest the other. The settings above change at most once or twice in the product's life, and the ones that change often are already in the app |
| No settings: each rule is code        | Right for a rule that is settled. Live payouts, the go-live moment and the tax base wait for outside answers, so they stay until then                                                                                 |
