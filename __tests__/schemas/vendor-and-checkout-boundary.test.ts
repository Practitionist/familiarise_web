/** @vitest-environment node */

/**
 * What the webhook and checkout schemas accept and refuse, as a table of real payload shapes.
 * A zod upgrade must leave every row as it is.
 */
import { expect, it } from "vitest";
import type { z } from "zod";
import {
  consumerStateCodeSchema,
  checkoutResponseSchema,
  checkoutSchema,
  discountPriceChangedSchema,
  paymentMetadataSchema,
  searchParamsSchema,
} from "../../schemas/checkout";
import {
  fundAccountValidationEntitySchema,
  razorpayFetchedPaymentSchema,
  razorpayListedDisputePageSchema,
  razorpayListedRefundPageSchema,
  razorpayOrderPaidEventSchema,
  razorpayPaymentCapturedEventSchema,
  razorpayWebhookEnvelopeSchema,
  readRazorpayIngress,
} from "../../schemas/webhooks/razorpay";
import { resendWebhookEventSchema } from "../../schemas/webhooks/resend";
import {
  STREAM_EVENT_SCHEMAS,
  streamBaseEventSchema,
} from "../../schemas/webhooks/stream";

const payment = {
  id: "pay_1",
  amount: 150000,
  currency: "inr",
  status: "captured",
  order_id: "order_1",
  notes: { rail: "booking", attempt: 2, gift: true, blank: null },
  method: "upi",
  fee: 3540,
  tax: 540,
  created_at: 1765432100,
  upi: { vpa: "a@upi", payer_account_type: "bank" },
  acquirer_data: { rrn: "1" },
};
const without = (key: keyof typeof payment) =>
  Object.fromEntries(Object.entries(payment).filter(([k]) => k !== key));

const captured = (entity: unknown, extra: object = {}) => ({
  entity: "event",
  account_id: "acc_1",
  event: "payment.captured",
  contains: ["payment"],
  payload: { payment: { entity } },
  created_at: 1765432100,
  ...extra,
});
const orderPaid = (embedded: unknown) => ({
  ...captured(payment),
  event: "order.paid",
  payload: {
    order: {
      entity: {
        id: "order_1",
        amount: 150000,
        currency: "INR",
        status: "paid",
      },
    },
    payment: { entity: embedded },
  },
});
const fetched = {
  order_id: "order_1",
  status: "captured",
  amount: 1,
  currency: "INR",
};
const refund = {
  id: "rfnd_1",
  payment_id: "pay_1",
  amount: 100,
  status: "processed",
  created_at: 1765432100,
};
const dispute = {
  id: "disp_1",
  payment_id: "pay_1",
  amount: 100,
  status: "open",
};
const validation = {
  id: "fav_1",
  fund_account: { id: "fa_1", account_type: "vpa" },
  status: "completed",
  results: {
    account_status: "active",
    registered_name: "A",
    name_match_score: "97",
  },
};
const call = { call_cid: "default:1", created_at: "2026-12-11T10:00:00Z" };

const checkout = (over: object = {}) => ({
  appointmentType: "WEBINAR",
  planId: "0196f0a0-0000-7000-8000-000000000001",
  eventId: "0196f0a0-0000-7000-8000-000000000002",
  consumerStateCode: "27",
  clientIdempotencyKey: "key-12345678",
  ...over,
});

/** A class seat checkout naming the session numbers its page showed. */
const classSeat = (classSessionsShown?: unknown) =>
  checkout({ appointmentType: "CLASS", classSessionsShown });

type Row = [name: string, schema: z.ZodTypeAny, payload: unknown];

const ACCEPTED: Row[] = [
  ["a captured payment", razorpayPaymentCapturedEventSchema, captured(payment)],
  [
    "a payment with no notes",
    razorpayPaymentCapturedEventSchema,
    captured(without("notes")),
  ],
  [
    "a payment with empty-array notes",
    razorpayPaymentCapturedEventSchema,
    captured({ ...payment, notes: [] }),
  ],
  [
    "a payment with null notes",
    razorpayPaymentCapturedEventSchema,
    captured({ ...payment, notes: null }),
  ],
  [
    "a payment with no method",
    razorpayPaymentCapturedEventSchema,
    captured(without("method")),
  ],
  [
    "a payment with a malformed payer instrument",
    razorpayPaymentCapturedEventSchema,
    captured({ ...payment, upi: "x", vpa: 5 }),
  ],
  [
    "an unreadable event time",
    razorpayPaymentCapturedEventSchema,
    captured(payment, { created_at: "soon" }),
  ],
  [
    "no event time",
    razorpayPaymentCapturedEventSchema,
    captured(payment, { created_at: undefined }),
  ],
  ["an order with no notes", razorpayOrderPaidEventSchema, orderPaid(payment)],
  ["a fetched payment with no notes", razorpayFetchedPaymentSchema, fetched],
  [
    "a refund page with no notes",
    razorpayListedRefundPageSchema,
    { items: [refund] },
  ],
  ["a dispute page", razorpayListedDisputePageSchema, { items: [dispute] }],
  ["a bank validation", fundAccountValidationEntitySchema, validation],
  [
    "a bank validation with no score or notes",
    fundAccountValidationEntitySchema,
    { id: "fav_1" },
  ],
  [
    "an envelope with every member absent",
    razorpayWebhookEnvelopeSchema,
    { event: "payout.processed", payload: {} },
  ],
  [
    "a dispute envelope with no onset flag",
    razorpayWebhookEnvelopeSchema,
    {
      event: "payment.dispute.created",
      payload: { dispute: { entity: { id: "disp_1" } } },
    },
  ],
  [
    "an envelope with a broken bank validation",
    razorpayWebhookEnvelopeSchema,
    {
      event: "x",
      payload: { "fund_account.validation": { entity: { id: 5 } } },
    },
  ],
  [
    "a known Resend event",
    resendWebhookEventSchema,
    {
      type: "email.bounced",
      created_at: "x",
      data: { to: ["a@b.co"], bounce: { type: "Permanent" } },
    },
  ],
  [
    "an unknown Resend event",
    resendWebhookEventSchema,
    { type: "email.invented" },
  ],
  [
    "a Stream event with no call",
    streamBaseEventSchema,
    { type: "message.flagged", created_at: "x" },
  ],
  [
    "a call ended by no one",
    STREAM_EVENT_SCHEMAS["call.ended"],
    { type: "call.ended", ...call, user: null },
  ],
  [
    "a join",
    STREAM_EVENT_SCHEMAS["call.session_participant_joined"],
    { type: "call.session_participant_joined", ...call },
  ],
  [
    "a reminder with no messages",
    STREAM_EVENT_SCHEMAS["user.unread_message_reminder"],
    {
      type: "user.unread_message_reminder",
      created_at: "x",
      user: { id: "u" },
      channels: {
        "m:1": { channel: { id: "1", type: "m", cid: "m:1", members: [] } },
      },
    },
  ],
  ["a seat checkout", checkoutSchema, checkout()],
  [
    "a checkout with no gateway",
    checkoutSchema,
    checkout({ paymentGateway: undefined }),
  ],
  ["a checkout with an unknown key", checkoutSchema, checkout({ extra: 1 })],
  [
    "a class checkout naming the sessions shown",
    checkoutSchema,
    classSeat([2, 4]),
  ],
  [
    "checkout metadata",
    paymentMetadataSchema,
    { appointmentId: "a", appointmentType: "CLASS", planId: "p" },
  ],
  [
    "an error response",
    checkoutResponseSchema,
    { success: false, error: "No" },
  ],
  [
    "a changed price",
    discountPriceChangedSchema,
    {
      code: "DISCOUNT_PRICE_CHANGED",
      newTotalPaise: 0,
      currency: "INR",
      discountRemoved: true,
      totalUnchanged: false,
    },
  ],
  ["a UTC time", searchParamsSchema, { startsAt: "2030-01-01T10:00:00Z" }],
];

const REFUSED: Row[] = [
  [
    "a fractional paise amount",
    razorpayPaymentCapturedEventSchema,
    captured({ ...payment, amount: 1.5 }),
  ],
  [
    "a zero amount",
    razorpayPaymentCapturedEventSchema,
    captured({ ...payment, amount: 0 }),
  ],
  [
    "a string amount",
    razorpayPaymentCapturedEventSchema,
    captured({ ...payment, amount: "150000" }),
  ],
  [
    "a payment with no currency",
    razorpayPaymentCapturedEventSchema,
    captured(without("currency")),
  ],
  [
    "a negative fee",
    razorpayPaymentCapturedEventSchema,
    captured({ ...payment, fee: -1 }),
  ],
  [
    "another event's name",
    razorpayPaymentCapturedEventSchema,
    captured(payment, { event: "payment.failed" }),
  ],
  [
    "no account",
    razorpayPaymentCapturedEventSchema,
    captured(payment, { account_id: undefined }),
  ],
  [
    "a fetched payment with no order",
    razorpayFetchedPaymentSchema,
    { ...fetched, order_id: null },
  ],
  [
    "a refund with no time",
    razorpayListedRefundPageSchema,
    { items: [{ ...refund, created_at: 0 }] },
  ],
  [
    "a dispute with a string onset flag",
    razorpayListedDisputePageSchema,
    { items: [{ ...dispute, deduct_at_onset: "1" }] },
  ],
  [
    "a score that is not a number",
    fundAccountValidationEntitySchema,
    { ...validation, results: { name_match_score: "high" } },
  ],
  [
    "an unknown account status",
    fundAccountValidationEntitySchema,
    { ...validation, results: { account_status: "odd" } },
  ],
  ["an envelope with no event", razorpayWebhookEnvelopeSchema, { payload: {} }],
  ["a Resend event with an empty type", resendWebhookEventSchema, { type: "" }],
  [
    "a Resend event with a numeric recipient",
    resendWebhookEventSchema,
    { type: "email.sent", data: { to: 5 } },
  ],
  [
    "a call event with no call",
    STREAM_EVENT_SCHEMAS["call.ended"],
    { type: "call.ended", created_at: "x" },
  ],
  [
    "a stats report with an empty session",
    STREAM_EVENT_SCHEMAS["call.stats_report_ready"],
    { type: "call.report_ready", ...call, session_id: "" },
  ],
  [
    "a reminder keyed to a non-channel",
    STREAM_EVENT_SCHEMAS["user.unread_message_reminder"],
    {
      type: "user.unread_message_reminder",
      created_at: "x",
      user: { id: "u" },
      channels: { a: 1 },
    },
  ],
  [
    "a seat checkout with no event",
    checkoutSchema,
    checkout({ eventId: undefined }),
  ],
  [
    "a checkout whose plan id is not an id",
    checkoutSchema,
    checkout({ planId: "plan_1" }),
  ],
  [
    "a seat checkout with its own time",
    checkoutSchema,
    checkout({ startsAt: "2030-01-01T10:00:00Z" }),
  ],
  ["a class checkout naming no sessions", checkoutSchema, classSeat()],
  ["a class checkout with an empty list", checkoutSchema, classSeat([])],
  ["a class session named twice", checkoutSchema, classSeat([2, 2, 4])],
  ["class sessions out of order", checkoutSchema, classSeat([4, 2])],
  ["a class session number of zero", checkoutSchema, classSeat([0, 1])],
  ["a fractional class session number", checkoutSchema, classSeat([1.5])],
  [
    "more class sessions than a class can hold",
    checkoutSchema,
    classSeat(Array.from({ length: 1001 }, (_, i) => i + 1)),
  ],
  [
    "a time with an offset",
    searchParamsSchema,
    { startsAt: "2030-01-01T10:00:00+05:30" },
  ],
  [
    "a time without seconds",
    searchParamsSchema,
    { startsAt: "2030-01-01T10:00Z" },
  ],
  [
    "an unknown state code",
    checkoutSchema,
    checkout({ consumerStateCode: "99" }),
  ],
  [
    "a short idempotency key",
    checkoutSchema,
    checkout({ clientIdempotencyKey: "short" }),
  ],
  [
    "an unimplemented gateway",
    checkoutSchema,
    checkout({ paymentGateway: "STRIPE" }),
  ],
  ["a long note", checkoutSchema, checkout({ notes: "x".repeat(257) })],
  [
    "a consultation with no slot",
    checkoutSchema,
    checkout({ appointmentType: "CONSULTATION" }),
  ],
  [
    "metadata with a number",
    paymentMetadataSchema,
    { appointmentId: "a", appointmentType: "CLASS", amount: 5 },
  ],
  [
    "a fractional new total",
    discountPriceChangedSchema,
    {
      code: "DISCOUNT_PRICE_CHANGED",
      newTotalPaise: 0.5,
      currency: "INR",
      discountRemoved: true,
      totalUnchanged: false,
    },
  ],
  ["a missing state", consumerStateCodeSchema, undefined],
];

it.each(ACCEPTED)("accepts %s", (_name, schema, payload) => {
  expect(schema.safeParse(payload).error?.issues ?? []).toEqual([]);
});

it.each(REFUSED)("refuses %s", (_name, schema, payload) => {
  expect(schema.safeParse(payload).success).toBe(false);
});

it("normalises notes and currency, and keeps unknown gateway keys", () => {
  const parsed = razorpayPaymentCapturedEventSchema.parse(captured(payment));
  expect(parsed.payload.payment.entity).toMatchObject({
    currency: "INR",
    notes: { rail: "booking", attempt: "2", gift: "true", blank: "" },
    acquirer_data: { rrn: "1" },
  });
  const bare = razorpayPaymentCapturedEventSchema.parse(
    captured(without("notes")),
  );
  expect(bare.payload.payment.entity.notes).toEqual({});
});

it("keeps the payment an order.paid embeds when it carries no notes", () => {
  const parsed = razorpayOrderPaidEventSchema.parse(
    orderPaid(without("notes")),
  );
  expect(parsed.payload.payment?.entity).toMatchObject({
    id: "pay_1",
    fee: 3540,
  });
});

it("reads the inbox key of any signed delivery", () => {
  expect(readRazorpayIngress({ event: "x" }).eventType).toBe("x");
  expect(
    readRazorpayIngress({ event: "x", payload: [] }).entityId("payment"),
  ).toBeUndefined();
  expect(readRazorpayIngress(captured(payment)).entityId("payment")).toBe(
    "pay_1",
  );
  expect(readRazorpayIngress({}).eventType).toBe("unreadable");
});

it("defaults the gateway and strips what checkout does not read", () => {
  expect(checkoutSchema.parse(checkout({ extra: 1 }))).toEqual({
    ...checkout(),
    paymentGateway: "RAZORPAY",
  });
});
