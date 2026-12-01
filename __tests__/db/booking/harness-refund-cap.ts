/**
 * The refund cap trigger's function as it counts a recorded dispute figure:
 * LOST, CHARGE_REFUNDED and CLOSED disputes at their deduction, or their whole
 * amount while none is recorded. A suite that pays a refund after a partial
 * loss installs it for its run and puts the database's own body back after.
 */
import prisma from "../../../lib/prisma";

const FIGURE_AWARE_REFUND_CAP = `
CREATE OR REPLACE FUNCTION assert_payment_refunds_within_amount(p_payment_id TEXT) RETURNS void AS $$
DECLARE
  v_amount BIGINT;
  v_refunded BIGINT;
  v_charged_back BIGINT;
BEGIN
  -- Concurrent refund commits on one payment serialize here, so each sees the other's row.
  SELECT "amount" INTO v_amount FROM "Payment" WHERE "id" = p_payment_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  SELECT COALESCE(SUM("amountPaise"), 0) INTO v_refunded
  FROM "Refund"
  WHERE "paymentId" = p_payment_id
    AND "status" IN ('SUCCEEDED', 'PENDING');

  SELECT COALESCE(SUM(COALESCE("deductedAmountPaise", "amountPaise")), 0) INTO v_charged_back
  FROM "Dispute"
  WHERE "paymentId" = p_payment_id
    AND "status" IN ('LOST', 'CHARGE_REFUNDED', 'CLOSED');

  IF v_refunded + v_charged_back > v_amount THEN
    RAISE EXCEPTION 'payment_refunds_within_amount violated for payment %: refunds % + chargebacks % exceed Payment.amount %',
      p_payment_id, v_refunded, v_charged_back, v_amount
      USING ERRCODE = 'check_violation';
  END IF;
END;
$$ LANGUAGE plpgsql;
`;

/** Installs the figure-aware refund cap for the calling suite, restoring the database's body after it. */
export function withFigureAwareRefundCap(): void {
  let original: string | null = null;
  beforeAll(async () => {
    const rows = await prisma.$queryRawUnsafe<{ def: string }[]>(
      `SELECT pg_get_functiondef('assert_payment_refunds_within_amount(text)'::regprocedure) AS def`,
    );
    original = rows[0]?.def ?? null;
    await prisma.$executeRawUnsafe(FIGURE_AWARE_REFUND_CAP);
  });
  afterAll(async () => {
    if (original) await prisma.$executeRawUnsafe(original);
  });
}
