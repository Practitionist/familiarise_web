---
title: Tax on the platform, in plain language
type: explanation
audience: founders, product and support staff, and engineers new to Indian tax on a marketplace
status: live
last-reviewed: 2026-12-24
---

# Tax on the platform, in plain language

Three taxes can touch a booking: GST on the sale, income tax withheld from the expert (TDS), and, on some marketplaces, tax collected at source (TCS), which this platform does not collect. They fall on different money, at different moments, in different code. This page explains each one without assuming any tax background.

## One booking, followed through

Look for which rupees leave for the government and when.

```mermaid
flowchart TB
  accTitle: The taxes on one booking
  accDescr: The buyer pays the price plus GST. The platform keeps its fee and the GST goes to the government. When the expert is paid, TDS may be withheld from their share and sent to the government.
  Buyer["Buyer pays<br/>₹1,180.00"] --> Platform["Platform, the seller<br/>to the buyer"]
  Platform --> GST["GST ₹180.00"]
  Platform --> Fee["Platform fee ₹200.00"]
  Platform --> Share["Expert's share ₹800.00"]
  Share --> Payout{"Payout:<br/>TDS due?"}
  Payout -->|"TDS"| Gov["Government"]
  GST --> Gov
  Payout -->|"the rest"| Bank["Expert's bank"]
```

Charlotte Brown books a one-hour consultation with Hannah Anderson, priced at ₹1,000.00, on Monday 11 January 2027 at 10:00 IST, after the platform has registered for GST.

| Step                          | What happens                                                                                                                                                                                                                                                                                                                                                                                                 |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Charlotte pays                | ₹1,180.00 (118,000 paise): ₹1,000.00 plus GST at 18 %, ₹180.00. The ₹180.00 is collected for the government. Before registration she pays ₹1,000.00 and no GST.                                                                                                                                                                                                                                              |
| The platform keeps its fee    | At a 20 % fee, ₹200.00 of the ₹1,000.00 is the platform's revenue and ₹800.00 is Hannah's earning.                                                                                                                                                                                                                                                                                                           |
| Hannah is paid, the next week | The platform may withhold income tax on her behalf. With a verified PAN it is nothing while her sales in the financial year stay at or below ₹5,00,000.00, and ₹1.00 (100 paise) for this session once they are above. The sale that crosses the limit also catches up on the whole year so far: after ₹4,99,500.00 of earlier sales, ₹500.50. Without a verified PAN the rate is 5 % and there is no limit. |

## GST: tax on the sale

GST is a tax on the sale of a service. The buyer pays it, and the seller collects it and passes it on. The platform is the seller of the session to the buyer (the principal supplier), and the expert supplies the underlying work to the platform. So the platform issues the invoice, charges the 18 % and prepares the data its accountant files from ([why principal supplier](02-gst-invoices-and-credit-notes.md#why-the-platform-bills-as-principal-supplier)).

**Registered or not.** GST is charged only while `PLATFORM_GSTIN` holds a valid number. Until then orders carry no GST, the buyer gets a receipt, and organisation-funded billing is refused. Registration is compulsory once turnover in a financial year passes ₹20 lakh (CGST section 22), and because the platform is the seller, that turnover is the full value of every sale, not only its fee. An alarm fires at ₹15 lakh ([the two regimes and the switch-over](05-gst-registration-and-tax-regime.md)).

**Once registered**, the platform:

- charges 18 % on the discounted price at checkout;
- splits it into two halves (central and state GST) when the buyer is in the platform's own state, and into one integrated GST (IGST) otherwise;
- issues a numbered tax invoice for each personal payment, and a credit note when part of it is refunded ([invoices and credit notes](02-gst-invoices-and-credit-notes.md));
- produces one file each month of every invoice and credit note for the accountant.

Some treatments are still with the accountant ([open GST questions](06-open-gst-questions-for-the-accountant.md)).

## TDS: tax withheld from the expert

TDS, tax deducted at source, is income tax that a payer holds back from a payment and deposits with the government on the payee's behalf. A marketplace that collects money for sellers and then pays them is an e-commerce operator, and withholds 0.1 % of the gross sale value under section 194-O of the Income-tax Act 1961, which the Income-tax Act 2025 (from 1 April 2026) calls section 393(1) Table Sl. 8(v).

Three details matter:

- The base is the gross sale value, the ₹1,000.00, not the ₹800.00 the expert receives and not the ₹1,180.00 the buyer paid.
- An individual with a verified PAN (permanent account number) has nothing withheld until their sales in the financial year pass ₹5,00,000.00. From then the whole year's sales are taxed, so the payout that crosses the line carries a catch-up. A company, firm or LLP is taxed from the first rupee.
- Without a verified PAN the rate is 5 %, not 0.1 %.

The platform computes it when a payout is sent, records it when the bank confirms, and prepares a quarterly draft that a person files ([TDS withholding](../40-payouts/06-tds-withholding.md), [rules and returns](03-tds-rules-and-returns.md)).

## TCS: tax collected at source

A marketplace that only facilitates a sale collects a small percentage from the seller (CGST section 52). The platform sells as the principal supplier, so it does not collect it, and no code or table for it exists.

## Money that crosses the border

The platform settles only in rupees, to Indian bank accounts. Every consumer is taxed as a buyer in India, even one who pays with an international card. Only an organisation billed outside India can be an export: it is zero-rated (no GST) when the platform holds a valid Letter of Undertaking (LUT), and taxed at 18 % IGST without one. An expert who is not an Indian resident cannot be paid, because withholding for a non-resident (section 195) is not implemented.

## A deadline that is not a tax rate: MSME

If the platform pays a micro or small enterprise late, it loses the right to deduct that payment as a business expense that year (section 43B(h)). The limit is 15 days, or 45 with a written agreement. Every payout is stamped with a deadline and finance is alerted when one is near ([MSME and the statutory calendar](04-msme-statutory-exports-and-calendar.md)).

## Where each piece lives

| Tax or duty            | Applied to                    | When                                         | Code                                             |
| ---------------------- | ----------------------------- | -------------------------------------------- | ------------------------------------------------ |
| GST                    | The buyer's payment           | Checkout, then invoice                       | `lib/payments/tax/`, `lib/compliance/gst.ts`     |
| GST registration alarm | The financial year's sales    | Daily, in the ops digest, while unregistered | `lib/compliance/gst-turnover.ts`                 |
| TDS                    | The expert's or org's payout  | When the payout is sent                      | `lib/payments/payouts/expert-tds.ts`             |
| MSME deadline          | The payout                    | When the payout is created                   | `lib/compliance/msme.ts`                         |
| Monthly GST register   | Every invoice and credit note | The 2nd of each month                        | `jobs/compliance/gst-outward-register-export.ts` |
| Quarterly TDS draft    | The quarter's TDS records     | The 5th after each quarter closes            | `jobs/compliance/tds-26q-draft-export.ts`        |

## Where in code

- `lib/compliance/`: the pure tax rules (GST split, LUT gate, 194-O base, MSME deadline, return builders).
- `lib/payments/tax/`: the checkout tax engine and the TDS record writers.
- `lib/payments/billing/consumer-invoice.ts`: personal tax invoices and credit notes.

## Deprecated & Superseded Approaches

- **The facilitator framing with GST TCS.** Older notes describe a platform that collects 0.5 % TCS and files a monthly GSTR-8. The principal-supplier choice replaced it. Do not build a GSTR-8 builder.
- **Expert TDS at 10 % above ₹50,000 (section 194J).** The platform withholds under 194-O.
- **18 % on every domestic order whatever the registration.** GST is charged only while `PLATFORM_GSTIN` holds a valid number.
