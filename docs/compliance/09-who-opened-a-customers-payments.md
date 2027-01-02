---
title: Who of our staff opened a person's money records
type: explanation
audience: admins, and engineers who build back-office screens
status: live
last-reviewed: 2027-01-01
---

# Who of our staff opened a person's money records

Each time somebody on our team opens what one customer paid, or what one expert earned, we write down who, whose, when and for which support case. The record is kept for one year and then deleted. Administrators read it in the Activity log, under **Who opened money records**.

**Example.** "Asha opened the payments of Riya", 3 January 2027, 16:10, on the person's page, case 1042.

## Why

Rule 6 of the DPDP Rules 2025 asks for logs that show who reached personal data, kept for one year, so that misuse can be found and looked into. The duty starts about 13 May 2027. What our staff **change** was already in the audit log (`OpsActionLog`); what they only **look at** was not.

## What counts as opening

A screen counts when it shows the money of one person: what they paid, or what they earned.

| Screen                                                             | Written as |
| ------------------------------------------------------------------ | ---------- |
| The Payments panel on a person's page                              | `person`   |
| The payments list, when a search leaves the payments of one person | `search`   |
| One payment's page, and the refund dialog that reads it            | `payment`  |
| The money trace of a payment, a booking or a person                | `trace`    |
| The payment panel of a support case                                | `case`     |
| The page of one payment dispute                                    | `dispute`  |
| The Expert tab on a person's page, with earnings or payouts on it  | `expert`   |
| The earnings list, when a filter leaves one expert                 | `earnings` |
| The payouts list, when a search leaves one expert                  | `payouts`  |
| One expert's payout                                                | `payout`   |

A trace of a class or webinar shows several buyers, so it writes one row for each. A screen that shows no money writes nothing.

These do not count, because they are not one person's history: the lists of refunds, disputes and invoices, an unfiltered list of payments, earnings or payouts, a booking's own page, and the dispute of an organisation's own payment. The expert's share shown on one customer's payment is that payment, so it names the customer only.

**Payouts to a host or hybrid organisation do not count either.** They are the organisation's income: the screens show one total for a period, and never what one of its experts earned. A screen that ever splits such a payout by expert has to write a row for that expert. A CSV download is in the audit log instead, with its filters, and only an administrator can make one.

## One row for each open

Several of these screens read again by themselves: a payment with an open dispute every 15 seconds, a case every 30. Those reads must not fill the log. So each screen makes an id when it opens and sends it with every read (`usePaymentView`, header `x-view-id`). The database holds one row for each staff member, person, id and day, and a repeated read changes nothing. The day is the server's own (UTC), so a screen left open overnight writes one more row, and an id sent again by hand can't hide a later day.

The server never depends on the screen for this. A read without an id counts as an open of its own, so leaving it out writes more, not less.

**Every open reaches the server.** The app keeps answers in the browser for a few minutes, and a screen opened again from that copy would leave no row. So the view id is part of the query's key, the case page always reads when it opens, and a trace shown from the router's copy is read again.

The case comes from the address: links from a case carry `?case=`, and each page passes it on in every link to one person or their money (`useCaseLink`, `forCase`). It is what the staff member came from, not a proof that the case needed it.

## When a write fails

Staff still see the page: the row is written after the answer is sent, and a failure holds nothing back. It is reported once, until a write works again, so a long outage is one report. The same holds before the table exists in a database.

## What the row holds

`PaymentViewLog` holds the ids of the staff member, the person (`customerUserId`, also for an expert) and the case, the screen, the time and the open's id. It never holds an amount, a card or a payment number.

**After an erasure** the row stays for its year, because the law asks for the log itself. It holds no personal detail: the id leads to an account that now reads "Erased User", or to none. So it needs no step in the erasure, like the other audit rows that hold only ids. The session access log is different: it stores an IP address, so erasure cuts its link to the person.

**After one year** the daily `prune-audit-logs` job deletes it.

## Adding a screen

A new back-office screen that shows one person's payments, earnings or payouts calls `logPaymentView` in the route that reads them, never in the browser, and sends `paymentViewHeaders(usePaymentView())` with its reads. Add its name to `PAYMENT_VIEW_SCREENS`, and its words to `PaymentViewsTab`; the compiler asks for the second. The table needs no change, because the screen is stored as text.

### Why a table of its own

| Considered                        | Why not                                                                                                                                    |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| The audit log (`OpsActionLog`)    | Kept 8 years for money, needs a written reason for each row, staff read their own rows, and thousands of looks would bury the real actions |
| The system events (`SystemEvent`) | Kept 400 days, names nobody in a column that can be filtered, and sends a line to our logging vendor                                       |
