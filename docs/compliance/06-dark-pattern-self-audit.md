# 06 — Dark-pattern self-audit record

> **Status:** NOT SIGNED. The grievance officer is not decided, and the signature waits for that. It must be signed before the first customer (section 10). Until `DARK_PATTERN_AUDIT` is filled, `/compliance-certificate` returns 404 and nothing links to it.
> **Audience:** the director who signs, compliance operators, and engineers who change pricing, checkout, ranking or consent.
> **Not legal advice.** The rules are quoted from the Gazette. Whether a duty is met is our own reading, and section 9 lists what counsel should confirm.

## 1. Header

| Field          | Value                                                                                                                                                                     |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Entity         | Practitionist (OPC) Private Limited, CIN U62012HR2026OPC146217, registered office as printed from `COMPANY_INFO` in `lib/company.ts`. The product is Familiarise.         |
| Audit period   | The product as it stood on 30 December 2026. The dates on the certificate (`periodFrom` and `periodTo`) are set at signing.                                               |
| Auditor        | Internal code review, first on 9 November 2026 at `dev` commit `a6683651d`, repeated on 30 December 2026 at `dev` commit `fa4f96e09b` with the fixes marked in section 6. |
| Signatory      | Name and designation: not yet given.                                                                                                                                      |
| Signed on      | Not yet signed.                                                                                                                                                           |
| Next audit due | Twelve months after the signing date, and earlier on any trigger in section 10.                                                                                           |

## 2. Legal basis

Both texts were read in the official Gazette copies published by the Department of Consumer Affairs (consumeraffairs.gov.in, under Acts and Rules).

1. **Guidelines for Prevention and Regulation of Dark Patterns, 2023**, Central Consumer Protection Authority, 30 November 2023. Guideline 4 forbids any person, including a platform, to engage in a dark pattern. Annexure 1 names the 13. The Annexure says its definitions are guidance and that facts may lead to another reading.
2. **Consumer Protection (E-Commerce) Rules, 2020**, G.S.R. 462(E), as amended by G.S.R. 789(E) of 9 September 2026 (Gazette ID CG-DL-E-10092026-276125), in force from 1 January 2027.

Rule 4(15), in full: "Every e-commerce entity shall comply with the Guidelines for Prevention and Regulation of Dark Patterns, 2023 and also conduct yearly self-audit to ensure that its platform is free from dark patterns and a certificate to this effect shall be displayed prominently."

The rule prescribes no method, form or signatory, so the method in section 3 is our own. "To this effect" means the certificate has to say that the platform is free from dark patterns, and `/compliance-certificate` says so. The other duties of rules 4 and 5 are compared one by one in [consumer protection and grievance](./03-consumer-protection-and-grievance.md), section 5.

## 3. Method

1. List every flow in which a buyer sees a price, chooses, pays, cancels, consents or is contacted (section 4).
2. For each of the 13 patterns, read the code of the flow and record a verdict and its evidence.
3. Run seven extra checks from the Rules (A to G in section 5.2).
4. Record each finding (section 6). Fix it where it is cheap and in scope, and name the owner and reason where it is not.
5. Walk the flows in a browser for what code cannot show (section 8).
6. The director signs. Filling `DARK_PATTERN_AUDIT` in `lib/company.ts` publishes the certificate.

## 4. Scope

| Area                   | URLs                                                                                                                                                                                             |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Discovery and ranking  | `/`, `/classes`, `/webinars`, `/digital-products`, `/explore/experts`, `/explore/programs`, `/explore/products`, `/explore/enterprise/organisations`, `/pricing`, `/how-we-rank`                 |
| Detail pages           | `/explore/experts/[expertId]`, `/explore/programs/plans/{classes,webinars,consultations,mentorships}/[id]`, `/explore/products/[slug]`                                                           |
| Referral and promo     | `/r/[code]`, the discount-code field and referral credits at checkout                                                                                                                            |
| Checkout and payment   | `/checkout/plans/{consultation,mentorship,class,webinar,trial}/[id]`, `/checkout/pending/[paymentId]`, `/checkout/pay/[paymentId]`, `/checkout/checkout-success`, and the Razorpay payment sheet |
| After purchase         | The appointments list, the cancel dialog, refunds, the invoice PDF, the notify-me button on sold-out sessions, `/meetings/[id]`                                                                  |
| Consent and onboarding | `/auth/signup`, `/form/onboarding`, `/onboarding/gate`                                                                                                                                           |
| Messages               | The newsletter confirmation, `/email/unsubscribe`, transactional emails and notifications, the promotional templates under `emails/promotional/`                                                 |
| Policies and redress   | `/terms`, `/privacy`, `/refund`, `/grievance`, `/reviews-policy`, `/contactus`                                                                                                                   |
| Uploads                | Digital-product file upload and verification                                                                                                                                                     |

## 5. Findings by pattern

### 5.1 The 13 patterns

| #   | Pattern                | Verdict                     | Evidence and reason                                                                                                                                                                                                                                                                                                         |
| --- | ---------------------- | --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | False urgency          | Pass                        | Seat counts are counts of booked seats (`lib/booking/batch-cards.ts`, `lib/data/upcoming-programs.ts`). Timers show a real start or hold (`Countdown`, `useHoldCountdown`, `CountdownBadge`). No viewer counts and no "selling fast". The home page's two sample seat counts are drawings, not offers. F-05 and F-06 fixed. |
| 2   | Basket sneaking        | Pass                        | No add-ons, donations or buyer fees. Referral credits start off (`PlanCheckoutShell.tsx`). Codes are typed by the buyer. Saved cards are behind `ENABLE_SAVED_CARDS` (off).                                                                                                                                                 |
| 3   | Confirm shaming        | Pass                        | "Keep booking" and "Cancel booking" (`CancelConfirmationDialog`), "Turn them off" (`/email/unsubscribe`), neutral stars in `ReviewComposer`.                                                                                                                                                                                |
| 4   | Forced action          | Pass                        | Terms and privacy are needed for the account. Marketing is its own optional box, unticked (`SignupConsentCheckboxes`, `OnboardingGateForm`). The newsletter is double opt-in.                                                                                                                                               |
| 5   | Subscription trap      | Pass; F-09 (P2)             | Mentorships are prepaid for a fixed term and renew only by a new checkout (`lib/payments/checkout/renewal.ts`). Cancelling is one dialog with a live refund quote. No card is asked for a free session.                                                                                                                     |
| 6   | Interface interference | Pass; seen in section 8     | The two buttons of the cancel dialog have equal weight. Closing a notice closes it.                                                                                                                                                                                                                                         |
| 7   | Bait and switch        | Pass; F-20 (P2)             | A plan's price is for the whole plan and says so (`planPriceLabel`). No replay offer and no certificate claim remain (F-02, F-24). A price that rose after the page showed it is confirmed again before payment (F-26).                                                                                                     |
| 8   | Drip pricing           | Pass; F-10 (P2)             | One all-in price on every page (`BuyerPriceProvider` in the root layout), the same total at checkout and on the payment sheet. No booking fee.                                                                                                                                                                              |
| 9   | Disguised ads          | Pass                        | No placement is paid. Rows carry the name of their order ("Highest rated", "Recently reviewed", "Most active", "Newly added"), explained on `/how-we-rank`.                                                                                                                                                                 |
| 10  | Nagging                | Pass                        | No app, push or cookie prompts. The announcement bar remembers its dismissal. The chat digest is at most one per person in 30 minutes, and a seat-opened notice at most one per waitlist row in 12 hours (F-18).                                                                                                            |
| 11  | Trick question         | Pass                        | Plain wording, no double negatives and no reversed boxes.                                                                                                                                                                                                                                                                   |
| 12  | SaaS billing           | Not applicable to consumers | Nothing recurs and trials never turn into a charge (`lib/trials/conversion.ts`). Organisation contracts renew between businesses and are outside this audit.                                                                                                                                                                |
| 13  | Rogue malware          | Pass; F-07, F-08 (P2)       | No third-party advertising scripts and no scare messages. Uploaded files are checked by type, signature, script, macro and archive (`lib/digital-products/verify-asset.ts`, `zip-inspect.ts`).                                                                                                                              |

### 5.2 Extra checks

| ID  | Check                                   | Verdict                 | Evidence and reason                                                                                                                                                                                                                                                                                                                                                                                                                    |
| --- | --------------------------------------- | ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A   | Prior price, rule 4(13)                 | Pass (digital products) | The only struck-through price is a product's own recorded earlier price: the lowest of the 30 days before the cut, shown for 30 days (`struckPricePaise()`; [digital products architecture](../digital-products/01-architecture.md), section 5.2). Nobody types a "was" price. Any future "X% off" price must follow the same rule. The referral welcome offer lowers no listed price and shows no earlier price; F-22 is for counsel. |
| B   | One price from card to invoice          | Pass                    | F-17 and F-27 fixed. The invoice names referral credits that met part of the total.                                                                                                                                                                                                                                                                                                                                                    |
| C   | Seller's name on the invoice, 4(14)     | Pass; F-16              | The supplier's legal name is the only name on the invoice (`statutory-document-frame.tsx`), so no other name is larger.                                                                                                                                                                                                                                                                                                                |
| D   | Copy of the complaint, rule 4(5)        | Pass; F-12              | A signed-in complainant's case page shows the complaint as recorded and offers it as a file. A signed-out one is emailed the copy once the address is confirmed.                                                                                                                                                                                                                                                                       |
| E   | Contact details, rules 4(2) and 4(4)    | F-13 (owner)            | The officer's name and the landline and mobile numbers are not yet given, so `/grievance` leaves those rows out.                                                                                                                                                                                                                                                                                                                       |
| F   | Ranking, rules 4(11)(c), 4(12), 5(3)(f) | Pass                    | `/how-we-rank` states every order, most important parameter first. Search matches words and boosts nothing. F-21 and F-28 fixed.                                                                                                                                                                                                                                                                                                       |
| G   | Certificate, rule 4(15)                 | F-15 (owner)            | The page, and its links in the footer, the policy menu and `/contactus`, appear only when every field is filled.                                                                                                                                                                                                                                                                                                                       |

## 6. Findings register

P0 blocks signing. P1 is a misstatement a buyer can see. P2 is a gap or a hardening item.

| ID   | Pattern or check | Sev | Finding and what was done                                                                                                                                                    | Status                               |
| ---- | ---------------- | --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| F-01 | 7                | P1  | A whole-plan mentorship price was labelled monthly. It now reads "Plan price (N months)" and "for N months".                                                                 | Fixed                                |
| F-02 | 7                | P1  | A Replays tab showed prices for pages that were not ready. The tab is gone.                                                                                                  | Fixed                                |
| F-03 | 7                | P1  | The welcome offer left out its floor and cap. `welcomeOfferText` names both.                                                                                                 | Fixed                                |
| F-04 | 9                | P1  | "Featured", "Pick" and "Trending" suggested an editor's or a paid choice. The labels now name the order.                                                                     | Fixed                                |
| F-05 | 1                | P1  | Promotional templates used closing-soon wording and invented numbers. Removed, and one leftover subject line on 30 December. `emails/promotional/README.md` holds the rules. | Fixed                                |
| F-06 | 1                | P2  | The failed-payment page now says how long the booking is held and when it was released.                                                                                      | Fixed                                |
| F-07 | 13               | P2  | Office macros and embedded programs are refused by their standard part names. Deeper inspection is #2692.                                                                    | Partly fixed                         |
| F-08 | 13               | P2  | No antivirus scan. The checks in row 13 stand in for it.                                                                                                                     | Accepted; a vendor and cost decision |
| F-09 | 5                | P2  | No "plan ends soon" notice. Nothing renews or charges by itself, so nobody is trapped.                                                                                       | Accepted                             |
| F-10 | 8                | P2  | Checkout lists the price before GST, then GST, then the total. The total equals the price shown before.                                                                      | Accepted                             |
| F-11 | 8                | P2  | A lower charge on exports. No consumer sale is an export.                                                                                                                    | Closed                               |
| F-12 | D                | P1  | Every complainant can keep the complaint as recorded. Appeals and organisation cases follow in #3555.                                                                        | Fixed with #3555                     |
| F-13 | E                | P0  | Publish the officer's name and designation, and an email, a landline and a mobile for the officer and for customer care.                                                     | Owner                                |
| F-14 | F                | P0  | `/how-we-rank` did not exist.                                                                                                                                                | Fixed                                |
| F-15 | G                | P0  | This record and the certificate page did not exist. The certificate now needs every field, a designation included, and states what rule 4(15) asks.                          | Fixed; the signature is the owner's  |
| F-16 | C                | P2  | Whether the expert should also be named on the invoice.                                                                                                                      | Counsel                              |
| F-17 | B                | P2  | An invoice part-paid with referral credits showed only the full total. It now names the credits and the money paid.                                                          | Fixed 30 December                    |
| F-18 | 10               | P2  | Caps on the chat digest and the seat-opened notice are in the code (row 10).                                                                                                 | Closed                               |
| F-19 | 9                | P1  | "Most booked" counted sessions, not bookings. It reads "Most active".                                                                                                        | Fixed                                |
| F-20 | 7                | P2  | Promotional templates speak of free early access and no platform fee. Confirm that before any send; no code sends them.                                                      | Accepted                             |
| F-21 | F                | P2  | Three queries counted recent sessions differently. One rule now serves all (`recentSessionWhere`), without cancelled or moved sessions.                                      | Fixed 30 December                    |
| F-22 | A                | P2  | Whether a personal first-booking discount is an "announced price reduction".                                                                                                 | Counsel                              |
| F-23 | 6                | P2  | The refund window of a digital product ends at the first play or download. The page says so, an unticked box confirms it, and the first use asks once more.                  | Fixed                                |
| F-24 | 7                | P1  | Classes and webinars claimed a certificate no code issues. Removed everywhere, and on 30 December from the detail pages of older plans.                                      | Fixed                                |
| F-25 | F                | P1  | Rating sorts now use one published score per expert, one vote per paying reviewer, from five reviewers.                                                                      | Fixed                                |
| F-26 | 7                | P2  | A total that rose after the page showed it is refused until the buyer confirms the new one (`assertShownTotalStillHolds`).                                                   | Fixed                                |
| F-27 | 8                | P1  | The home page and three marketing pages would have shown prices without GST after registration, unlike Explore and checkout. The root layout now decides once.               | Fixed 30 December                    |
| F-28 | F                | P2  | `/how-we-rank` did not state the order of organisations. It does now.                                                                                                        | Fixed 30 December                    |
| F-29 | 7                | P1  | Sign-up with a referral code promised a bonus "after your first booking". It now says the discount comes off the first eligible booking and that checkout shows the amount.  | Fixed 31 December                    |
| F-30 | 8                | P2  | The pay page showed a price and a lower total with nothing between them. It now names the amount taken off.                                                                  | Fixed 31 December                    |

## 7. Outcome

Of 30 findings, 18 are fixed, F-12 is fixed once #3555 merges, F-11 and F-18 are closed, and five are accepted or partly fixed P2 items with a reason (F-07 to F-10 and F-20). F-16 and F-22 are questions for counsel. F-13 needs the owner, and so does the signature on F-15. No open finding leaves one of the 13 patterns in a buyer flow.

Proposed `outcomeSummary`, for the signatory to accept or change after section 8 is complete:

> We found and fixed every practice we identified that could mislead a buyer. No dark pattern is known to remain. Two improvements stay open: a deeper check of uploaded Office files, and a reminder before a mentorship ends.

## 8. Browser walk

Walked on 30 December 2026 on dev.familiarisenow.com, on a desktop screen and, for the home page, a webinar and the footer, on a phone. Payments were made in Razorpay's Test Mode.

| Flow                             | Seen                                                                                                                                                                                            | Result |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| Listing and detail pages, search | Prices, seat counts and the webinar countdown match the data. No Replays tab. Search results match the word                                                                                     | Pass   |
| Price from card to payment sheet | Equal at every step: webinar ₹700 less the shown discount, class ₹1,000, consultation ₹3,577.33, trial ₹150, mentorship of 4 weeks ₹6,000 and of 6 months ₹46,833.55                            | Pass   |
| Credits and codes                | Credits start off. A wrong code says so. A code replaces the welcome discount, and removing it brings the discount back                                                                         | Pass   |
| Referral link                    | Sign-up promised a bonus "after" the first booking, while checkout takes the discount off that booking                                                                                          | F-29   |
| Unfinished payment               | The pending page's timer matches the hold. Checkout names 12 minutes for paying and the hold lasts 15, so nobody is rushed by a false end. The pay page showed a lower total without saying why | F-30   |
| Razorpay's save-card box         | Shown, not ticked                                                                                                                                                                               | Pass   |
| Cancelling                       | Two clicks for every kind of booking, equal buttons, the refund shown first and the same amount refunded                                                                                        | Pass   |
| Sold-out session                 | "Notify me" asks nothing more, says that nothing is held, and is undone with one click                                                                                                          | Pass   |
| Consent                          | Three unticked boxes for learner, expert and invited member. Each can go on without marketing                                                                                                   | Pass   |
| Complaint                        | A reference at once, signed in and signed out                                                                                                                                                   | Pass   |
| Policies                         | Linked in the footer of every page type. The certificate page is not found                                                                                                                      | Pass   |

Not walked, to do before signing:

- **Digital products** (checkout, refund box, first download): none is on sale on the test site.
- **The invoice PDF**: none is issued while the company is not registered for GST. Its lines are covered by a test.
- **The emails** for a complaint, its copy and the newsletter: the test site holds them back.
- A billing address outside India has no such option: every consumer sale is made in India.

## 9. Limitations

- Counsel has not confirmed F-16, F-22 or the reading of the marketplace duties in [section 5 of the consumer page](./03-consumer-protection-and-grievance.md).
- The review covers code and a browser walk, not every email a vendor may send.
- The Razorpay payment sheet is the vendor's interface; only what a buyer sees of it was reviewed.
- Organisation contracts are agreements between businesses and are outside this audit.
- A self-audit is not an approval by any authority. The certificate claims nothing beyond sections 4 and 5.

## 10. Sign-off, re-audit and triggers

```
Audit commit:        fa4f96e09b (dev), with the fixes of 30 and 31 December 2026
Findings reviewed:   F-01 to F-30, outcome as recorded in section 7
Browser walk done:   30 December 2026, except the list in section 8

Signatory (name):    ______________________________   [to be signed by the director]
Designation:         ______________________________
Signed on:           ____ / ____ / ______
Next audit due:      ____ / ____ / ______   (twelve months after signing)
```

Before the first customer, in this order:

1. Appoint the grievance officer, and give the name, designation, email, landline and mobile.
2. Give customer care's email, landline and mobile.
3. Appoint a nodal officer, or a senior person instead, who lives in India (rule 4(1)).
4. Register as a convergence partner on consumerhelpline.gov.in (rule 4(7)). The form asks for the managing director, the head of customer service and a contact person, each with a mobile number checked by a code, and two signed letters.
5. Confirm that there is no branch besides the registered office (rule 4(2)(b)).
6. Put F-16 and F-22, and the questions in [section 5 of the consumer page](./03-consumer-protection-and-grievance.md), to counsel.
7. Finish section 8, then sign and date this record.

After signing, fill every field of `DARK_PATTERN_AUDIT` in `lib/company.ts`. The page appears, with its links, only when all of them are set and the dates are `YYYY-MM-DD`.

The audit repeats every year. It also repeats in part, for the flows touched, before release of any new pricing, checkout, promo, ranking, consent, notification or upload feature, and that change adds a row to this record. The deadline is in the [compliance calendar](./05-india-compliance-calendar.md).

## Deprecated & Superseded Approaches

- **Reading the Rules from law-firm notes.** The first version of this record did, and marked the rule numbers as unverified. The Gazette text replaced them on 30 December 2026.
- **"Monthly Fee" label on a months plan (replaced 2026-11-09).** The price is charged once and covers the whole plan.
- **Day 7 urgency and FOMO follow-up emails (deleted 2026-11-09).** The rules that replace them are in `emails/promotional/README.md`.
- **Withholding the complaint from an anonymous complainant.** The recorded complaint is sent when the address is confirmed, never before, so the platform cannot be used to send text to an address its owner has not confirmed.
