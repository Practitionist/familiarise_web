---
title: Onboarding
type: reference
audience: engineers looking for the right onboarding page
status: live
last-reviewed: 2026-12-25
---

# Onboarding

How a signed-up person becomes an expert, a learner or an organisation operator, and what gates their hours and listing. Read the pages in order the first time.

| Page                                                                       | Question it answers                                                     |
| -------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| [01-system-reference.md](01-system-reference.md)                           | How does an account get from a proven email to onboarded?               |
| [02-identity-and-org-permutations.md](02-identity-and-org-permutations.md) | Which kinds of account exist, and how does one gain a side?             |
| [03-availability-contract.md](03-availability-contract.md)                 | Which rules does a write of hours obey, and what happens to bookings?   |
| [04-verification-lifecycle.md](04-verification-lifecycle.md)               | How does a document become a decision, and what does verification gate? |

The phone app runs the same onboarding through `/api/mobile/v1/onboarding` ([the app's API](../api/mobile-v1.md#rules-of-the-onboarding-doors)).

## Where in code

`app/form/onboarding/`, `utils/onboarding*.ts`, `lib/onboarding/`, `lib/scheduling/availability-contract.ts`, `lib/verification/`

## Deprecated & Superseded Approaches

- A separate schema page and a separate tags page: their reasons are now on pages 04 and 01.
