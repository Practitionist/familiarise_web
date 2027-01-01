# Payments & Money

Applies to `lib/payments/`. The root `AGENTS.md` still applies (BigInt paise, CAS-in-WHERE status transitions, `tx` inside `$transaction`).

1. **One confirmation path for gateway card captures**: only `handlePaymentSuccess` (`lib/payments/webhooks/handlers.ts`) confirms them, reached from the webhook, client verify, the reconcile sweep and Request again's post-commit re-check (`lib/booking/request-again.ts`).
2. **A payment with no booking linked is refunded in full, never booked**, by the capture, the orphaned-payment sweep or staff's recover door.
3. **The only other `SUCCEEDED` writers** are the no-gateway rails, the overage side-payments and accruals and the standalone sale (digital products): `payment-row.ts`, `overage-handlers.ts`, `overage-settlement.ts`, `overage-base-carve.ts`, `digital-product-purchase.ts` and its auto-refund stamp in `standalone-sale-capture.ts` (full list in `docs/start-here/02-money-system-hld.md` §1).
4. **Practice money leaves no trace**: money from before the go-live moment pays nobody, gets no tax document and earns no credit. Judge it only through `lib/payments/go-live.ts`, by the gateway's time; our own clock dates a card payment only when the gateway can't have taken it before the moment, and a payment no gateway took counts from its creation. Rules: `.claude/skills/finance/references/practice-money.md`.
5. **Playbook**: `.claude/skills/finance/SKILL.md`.
