import * as z from "zod";
import { PaymentMethod } from "@prisma/client";

const razorpayMethodSchema = z.enum([
  "card",
  "upi",
  "netbanking",
  "emi",
  "paylater",
  "bank_transfer",
  "wallet",
]);

const INSTRUMENT_OF: Record<
  z.infer<typeof razorpayMethodSchema>,
  PaymentMethod
> = {
  card: PaymentMethod.CARD,
  upi: PaymentMethod.UPI,
  netbanking: PaymentMethod.NETBANKING,
  emi: PaymentMethod.EMI,
  paylater: PaymentMethod.PAYLATER,
  bank_transfer: PaymentMethod.BANK_TRANSFER,
  wallet: PaymentMethod.GATEWAY_WALLET,
};

/** Payment.paymentMethod for a gateway capture, from Razorpay's `method`; an unknown one is CARD. */
export function gatewayPaymentMethod(
  method: string | undefined,
): PaymentMethod {
  const parsed = razorpayMethodSchema.safeParse(method);
  return parsed.success ? INSTRUMENT_OF[parsed.data] : PaymentMethod.CARD;
}

/** The instrument a capture write records: Razorpay's `method` when the door read one; none leaves the row's own. */
export function capturedInstrument(method: string | undefined): {
  paymentMethod?: PaymentMethod;
} {
  return method === undefined
    ? {}
    : { paymentMethod: gatewayPaymentMethod(method) };
}
