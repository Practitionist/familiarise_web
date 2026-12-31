---
title: Incident and data breach runbook
type: how-to
audience: whoever responds when the platform is broken or data may have leaked
status: live
last-reviewed: 2026-12-30
---

# Incident and data breach runbook

This page answers one question: something is badly wrong. What do I do now, who may do it, and whom must we tell by when?

It covers an outage, a money path failing for many people, and a suspected security breach. One failed job is not an incident; start with the Stuck work page.

> **Two gaps today.** We have not named a Point of Contact for CERT-In, which its rules ask for. Nobody has practised this runbook yet.

## 1. How bad is it?

| Level | Meaning                                                                 | Example                                               |
| ----- | ----------------------------------------------------------------------- | ----------------------------------------------------- |
| SEV1  | Nobody can sign in or pay, money moves wrongly, or data may have leaked | Checkout fails for everybody; a payout was sent twice |
| SEV2  | One part is down, the rest works                                        | Video calls do not start; payouts wait                |
| SEV3  | One job or one customer                                                 | A certificate email did not arrive                    |

If you cannot decide between two levels, take the higher one. You can lower it later.

## 2. Who acts

Today the founder leads every incident.

| Action                                                 | `STAFF` | `ADMIN` |
| ------------------------------------------------------ | ------- | ------- |
| Read stuck work, answer support cases                  | Yes     | Yes     |
| Change the maintenance state, stop payouts, move money | No      | Yes     |
| Record a data breach (Compliance › Data breaches)      | No      | Yes     |
| Report to CERT-In or the Data Protection Board         | No      | Yes     |

`STAFF` who notice a possible leak tell an admin at once, by phone. They do not investigate first.

## 3. The first 15 minutes

1. **Write down the time you noticed.** Both legal clocks start then.
2. **Acknowledge the alert** in Better Stack, so nobody works on it twice.
3. **Stop the damage.** Money wrong: stop payouts, or go to DEGRADED, which holds money writes and keeps reading open. Data at risk or everything broken: OFFLINE. The difference is in [degraded and offline](./02-degraded-vs-offline.md).
4. **Close the hole** if an account or a key is involved: suspend the account, which ends its sessions, or [change the secret](./09-secret-rotation-runbook.md).
5. **Keep the evidence.** Do not delete logs, rows or deploys. Take a copy of what you saw, with times.
6. **Post on the status page.** OFFLINE does this by itself when it can; DEGRADED does not, so post by hand.
7. **Ask the two questions in section 4.**

## 4. Whom must we tell?

```mermaid
flowchart TD
  accTitle: Which reports an incident needs
  accDescr: A security incident is reported to CERT-In within 6 hours. When personal data is affected it is also recorded as a data breach, with a first notice without delay and a full report within 72 hours.
  A["We noticed something"] --> B{"Was it an attack, a leak<br/>or somebody getting in?"}
  B -- no --> C["No report. Fix it<br/>and write the review"]
  B -- yes --> D["CERT-In<br/>within 6 hours"]
  D --> E{"Personal data<br/>affected?"}
  E -- no --> C
  E -- yes --> F["Record it in<br/>Compliance › Data breaches"]
  F --> G["Tell the Board and the people<br/>without delay"]
  G --> H["Full report to the Board<br/>within 72 hours"]
```

| Report                        | To whom                   | By when                 | In force         |
| ----------------------------- | ------------------------- | ----------------------- | ---------------- |
| Cyber incident                | CERT-In                   | 6 hours after noticing  | Now              |
| First notice of a breach      | The Data Protection Board | Without delay           | From 13 May 2027 |
| Notice to the people affected | Each person               | Without delay           | From 13 May 2027 |
| Full report of a breach       | The Data Protection Board | 72 hours after noticing | From 13 May 2027 |

Before 13 May 2027 we still record the breach and tell the people affected.

**Example.** On 7 June 2027 at 09:00 we notice that somebody read other people's bookings. CERT-In is due by 15:00 that day. The Board and the people get a first notice the same day. The full report is due by 10 June at 09:00. We get a reminder by email from 21:00 on 9 June.

Report what you know, even when it is little. A short report on time is better than a complete one that is late. The details of the law are in [our compliance posture](../compliance/01-india-first-posture.md) and [DPDP and privacy](../compliance/02-dpdp-and-privacy.md).

### Recording a breach

1. Open **Compliance › Data breaches** and record what happened, when we noticed and how many people are affected.
2. After each report or notice, mark it there with the time you sent it. Add the Board's reference to the full report.
3. The reminder emails start 12 hours before the 72 hours end; marking the full report stops them.

The screen records what you did. It sends nothing to the Board, CERT-In or the people. Notices to many people at once have no screen; write them with a lawyer and send them from our support address.

## 5. When it is over

1. Turn maintenance off as in [recovery](./06-post-maintenance-recovery.md), then check sign-in and one checkout.
2. Close the status page incident with one sentence on what happened.
3. If a call was missed because of us, declare it under System jobs › Incidents, which puts the bookings right.
4. Within a week, write the review as a GitHub issue. The repository is public: no names, no customer data, no secrets, and nothing about a weakness that is still open.

```markdown
## What happened

One paragraph: from when to when, who noticed, how.

## Who was affected

Numbers, not names. Money in rupees.

## Timeline

09:00 alert · 09:06 DEGRADED on · 09:40 cause found · 10:15 fixed

## Why it was possible

The process and the design, not a person.

## What we change

Each change with an owner and an issue number.
```

## Where in code

- `lib/compliance/databreach-deadline-alerts.ts` (the reminders), `lib/betterstack.ts` (the status page), `lib/maintenance-edge.ts` (what each state holds).

## Deprecated & Superseded Approaches

None.
