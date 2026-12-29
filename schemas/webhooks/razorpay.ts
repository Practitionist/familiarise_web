import { z } from "zod";
import { idSchema } from "@/schemas/common/id";

export const razorpayNotesSchema = z
  .unknown()
  .optional()
  .transform((val): Record<string, string> => {
    if (!val || typeof val !== "object" || Array.isArray(val)) {
      return {};
    }
    const normalized: Record<string, string> = {};
    for (const [key, raw] of Object.entries(val)) {
      if (
        typeof raw === "string" ||
        typeof raw === "number" ||
        typeof raw === "boolean"
      ) {
        normalized[key] = String(raw);
      } else if (raw === null || raw === undefined) {
        normalized[key] = "";
      }
    }
    return normalized;
  });

/** A vendor currency code, trimmed and upper-cased. Every vendor schema with an `amount` carries it. */
export const gatewayCurrencySchema = z
  .string()
  .transform((code) => code.trim().toUpperCase());

/** Payer instrument fields; a malformed one reads as absent and never fails the event. */
const payerInstrumentShape = {
  vpa: z.string().nullable().optional().catch(undefined),
  contact: z.string().nullable().optional().catch(undefined),
  upi: z
    .object({ vpa: z.string().nullable().optional() })
    .passthrough()
    .nullable()
    .optional()
    .catch(undefined),
};

export const razorpayPaymentEntitySchema = z
  .object({
    id: z.string(),
    amount: z.number().int().positive(),
    currency: gatewayCurrencySchema,
    status: z.string(),
    order_id: z.string().nullable().optional(),
    notes: razorpayNotesSchema,
    method: z.string().optional().catch(undefined),
    error_description: z.string().nullable().optional(),
    /** Gateway fee in paise, GST included; set once captured. */
    fee: z.number().int().nonnegative().nullable().optional(),
    /** GST on the fee, in paise. */
    tax: z.number().int().nonnegative().nullable().optional(),
    /** When the gateway created the payment, in Unix seconds; the only time the entity carries. */
    created_at: z.number().int().positive().optional().catch(undefined),
    ...payerInstrumentShape,
  })
  .passthrough();

/** The gateway's own time for a payment as a Date; undefined when the entity carried none. */
export function gatewayPaymentTime(
  createdAtSeconds: number | null | undefined,
): Date | undefined {
  return typeof createdAtSeconds === "number" && createdAtSeconds > 0
    ? new Date(createdAtSeconds * 1000)
    : undefined;
}

export type RazorpayPaymentEntity = z.infer<typeof razorpayPaymentEntitySchema>;

export const razorpayOrderEntitySchema = z
  .object({
    id: z.string(),
    amount: z.number(),
    currency: gatewayCurrencySchema,
    status: z.string(),
    notes: razorpayNotesSchema,
  })
  .passthrough();

export type RazorpayOrderEntity = z.infer<typeof razorpayOrderEntitySchema>;

/**
 * A `payments.fetch` answer: capture state, amount, and normalized notes map.
 */
export const razorpayFetchedPaymentSchema = z
  .object({
    order_id: z.string(),
    status: z.string(),
    amount: z.number().int().positive(),
    /** Paise already refunded at the gateway, for example from the Razorpay dashboard. */
    amount_refunded: z.number().int().nonnegative().optional(),
    currency: gatewayCurrencySchema,
    notes: razorpayNotesSchema,
    method: z.string().optional().catch(undefined),
    /** When the gateway created the payment, in Unix seconds; the only time the entity carries. */
    created_at: z.number().int().positive().optional().catch(undefined),
  })
  .passthrough();

const numericScoreSchema = z
  .union([z.number(), z.string()])
  .transform((v) => (v === "" ? null : Number(v)))
  .pipe(z.number().finite().nullable())
  .nullish()
  .transform((v) => v ?? undefined);

const validationBankAccountSchema = z
  .object({
    bank_routing_code: z.string().nullable().optional(),
    ifsc: z.string().nullable().optional(),
    account_number: z.string().nullable().optional(),
    bank_name: z.string().nullable().optional(),
    account_type: z.string().nullable().optional(),
  })
  .passthrough()
  .nullable()
  .optional();

const validationResultsSchema = z
  .object({
    account_status: z
      .enum(["active", "inactive", "invalid", ""])
      .nullable()
      .optional(),
    registered_name: z.string().nullable().optional(),
    name_match_score: numericScoreSchema,
    bank_account: validationBankAccountSchema,
  })
  .passthrough()
  .nullish()
  .transform((v) => v ?? undefined);

export const razorpayPayoutStatusDetailsSchema = z
  .object({
    description: z.string().nullable().optional(),
    source: z.string().nullable().optional(),
    reason: z.string().nullable().optional(),
  })
  .passthrough()
  .nullable()
  .optional();

export const razorpayPayoutErrorSchema = z
  .object({
    code: z.string().nullable().optional(),
    description: z.string().nullable().optional(),
    source: z.string().nullable().optional(),
    reason: z.string().nullable().optional(),
  })
  .passthrough()
  .nullable()
  .optional();

export const fundAccountValidationEntitySchema = z
  .object({
    id: z.string(),
    reference_id: z.string().nullable().optional(),
    fund_account: z
      .object({
        id: z.string(),
        account_type: z.string().optional(),
        vpa: z
          .object({
            address: z.string().optional(),
          })
          .passthrough()
          .optional(),
      })
      .passthrough()
      .nullish()
      .transform((v) => v ?? undefined),
    status: z.string().optional(),
    results: validationResultsSchema,
    validation_results: validationResultsSchema,
    status_details: z
      .object({
        description: z.string().nullable().optional(),
        source: z.string().nullable().optional(),
        reason: z.string().nullable().optional(),
      })
      .passthrough()
      .nullish()
      .transform((v) => v ?? undefined),
    notes: razorpayNotesSchema,
  })
  .passthrough();

export type RazorpayFundAccountValidationEntity = z.infer<
  typeof fundAccountValidationEntitySchema
>;

export const disputeUpdateEntitySchema = z
  .object({
    id: z.string(),
    status: z.string(),
    respond_by: z.number().nullable().optional(),
    phase: z.string().nullable().optional(),
    amount: z.number().optional(),
    currency: gatewayCurrencySchema.optional(),
    /** Paise Razorpay pulled from the balance; 0 until the dispute is lost. */
    amount_deducted: z.number().nullable().optional(),
    reason_code: z.string().nullable().optional(),
    reason_description: z.string().nullable().optional(),
    /** Read by `recordDisputeFee`, so a fee we cannot read never stops the dispute itself. */
    fee: z.unknown().optional(),
  })
  .passthrough();

export type RazorpayDisputeUpdateEntity = z.infer<
  typeof disputeUpdateEntitySchema
>;

/** A refund as `GET /v1/refunds` lists it and `GET /v1/refunds/:id` returns it; `created_at` is Unix seconds. */
export const razorpayListedRefundSchema = z.object({
  id: z.string().min(1),
  payment_id: z.string().min(1),
  amount: z.number().int().positive(),
  currency: gatewayCurrencySchema.optional(),
  status: z.string(),
  notes: razorpayNotesSchema,
  created_at: z.number().int().positive(),
});

export type RazorpayListedRefund = z.infer<typeof razorpayListedRefundSchema>;

export const razorpayListedRefundPageSchema = z.object({
  items: z.array(razorpayListedRefundSchema),
});

/** A dispute as `GET /v1/disputes` lists it; `respond_by` is Unix seconds. */
const razorpayListedDisputeSchema = z.object({
  id: z.string().min(1),
  payment_id: z.string().min(1),
  amount: z.number().int().positive(),
  currency: gatewayCurrencySchema.optional(),
  status: z.string(),
  phase: z.string().nullable().optional(),
  reason_code: z.string().nullable().optional(),
  reason_description: z.string().nullable().optional(),
  respond_by: z.number().nullable().optional(),
  /** Paise Razorpay pulled from the balance; 0 until the dispute is lost. */
  amount_deducted: z.number().nullable().optional(),
  deduct_at_onset: z.boolean().optional(),
  /** Read by `recordDisputeFee`, so a fee we cannot read never stops the dispute itself. */
  fee: z.unknown().optional(),
});

export type RazorpayListedDispute = z.infer<typeof razorpayListedDisputeSchema>;

/** Razorpay omits `items` and `count` when the dispute list is empty. */
export const razorpayListedDisputePageSchema = z.object({
  entity: z.literal("collection").optional(),
  items: z.array(razorpayListedDisputeSchema).default([]),
});

// Event payload schemas
const paymentEventPayloadSchema = z.object({
  payment: z.object({
    entity: razorpayPaymentEntitySchema,
  }),
});

const orderEventPayloadSchema = z.object({
  order: z.object({
    entity: razorpayOrderEntitySchema,
  }),
  payment: z
    .object({
      entity: z
        .object({
          id: z.string(),
          amount: z.number().int().optional(),
          currency: gatewayCurrencySchema.optional(),
          notes: razorpayNotesSchema,
          method: z.string().optional().catch(undefined),
          fee: z.number().int().nonnegative().nullable().optional(),
          tax: z.number().int().nonnegative().nullable().optional(),
          created_at: z.number().int().positive().optional().catch(undefined),
          ...payerInstrumentShape,
        })
        .passthrough(),
    })
    .optional()
    .catch(undefined),
});

/** The signed envelope's own time in Unix seconds; absent or unreadable, the event is handled with no signed time. */
const signedEventTimeSchema = z
  .number()
  .int()
  .positive()
  .optional()
  .catch(undefined);

/** The capture time a stored or delivered `payment.captured` / `order.paid` envelope was signed with. */
export function signedCaptureEventTime(event: unknown): Date | undefined {
  const parsed = z
    .object({
      event: z.enum(["payment.captured", "order.paid"]),
      created_at: z.number().int().positive(),
    })
    .safeParse(event);
  return parsed.success ? new Date(parsed.data.created_at * 1000) : undefined;
}

// Combined event schemas
export const razorpayPaymentCapturedEventSchema = z.object({
  entity: z.literal("event"),
  account_id: z.string(),
  event: z.literal("payment.captured"),
  contains: z.array(z.string()),
  payload: paymentEventPayloadSchema,
  created_at: signedEventTimeSchema,
});

export const razorpayOrderPaidEventSchema = z.object({
  entity: z.literal("event"),
  account_id: z.string(),
  event: z.literal("order.paid"),
  contains: z.array(z.string()),
  payload: orderEventPayloadSchema,
  created_at: signedEventTimeSchema,
});

export const razorpayPaymentFailedEventSchema = z.object({
  entity: z.literal("event"),
  account_id: z.string(),
  event: z.literal("payment.failed"),
  contains: z.array(z.string()),
  payload: paymentEventPayloadSchema,
  created_at: signedEventTimeSchema,
});

// A generic schema to parse the event type first
export const razorpayBaseEventSchema = z.object({
  event: z.string(),
});

/** The event type a signed delivery is stored under when its body names no event. */
export const UNREADABLE_RAZORPAY_EVENT = "unreadable";

const ingressEntitySchema = z.object({
  entity: z.object({ id: z.string().min(1) }).passthrough(),
});

/**
 * All the inbox needs from a signed delivery before it is stored: the event
 * name and, per payload member, the entity id that keys dedupe. Nothing here
 * validates a shape a handler depends on.
 */
export function readRazorpayIngress(raw: unknown): {
  eventType: string;
  accountId: string | undefined;
  entityId: (member: string) => string | undefined;
} {
  const envelope = z
    .object({
      event: z.string().min(1),
      account_id: z.string().optional().catch(undefined),
      payload: z.unknown().optional(),
    })
    .safeParse(raw);
  if (!envelope.success) {
    return {
      eventType: UNREADABLE_RAZORPAY_EVENT,
      accountId: undefined,
      entityId: () => undefined,
    };
  }
  const members = z
    .record(z.string(), z.unknown())
    .catch({})
    .parse(envelope.data.payload);
  return {
    eventType: envelope.data.event,
    accountId: envelope.data.account_id,
    entityId: (member) => {
      const entity = ingressEntitySchema.safeParse(members[member]);
      return entity.success ? entity.data.entity.id : undefined;
    },
  };
}

// Loose envelope for entity extraction; enums and flags stay strings here and each handler parses its own entity.
export const razorpayWebhookEnvelopeSchema = z
  .object({
    event: z.string(),
    account_id: z.string().optional(),
    payload: z
      .object({
        payment: z
          .object({
            entity: z
              .object({
                id: z.string().optional(),
                order_id: z.string().nullable().optional(),
                notes: razorpayNotesSchema,
              })
              .passthrough()
              .optional(),
          })
          .passthrough()
          .optional(),
        order: z
          .object({
            entity: z
              .object({
                id: z.string().optional(),
                notes: razorpayNotesSchema,
              })
              .passthrough()
              .optional(),
          })
          .passthrough()
          .optional(),
        refund: z
          .object({
            entity: z
              .object({
                id: z.string().optional(),
                payment_id: z.string().optional(),
                amount: z.number().optional(),
                currency: gatewayCurrencySchema.optional(),
                status: z.string().optional(),
                speed_requested: z.string().nullable().optional(),
                speed_processed: z.string().nullable().optional(),
                notes: razorpayNotesSchema,
              })
              .passthrough()
              .optional(),
          })
          .passthrough()
          .optional(),
        dispute: z
          .object({
            entity: z
              .object({
                id: z.string().optional(),
                payment_id: z.string().optional(),
                amount: z.number().optional(),
                currency: gatewayCurrencySchema.optional(),
                reason_code: z.string().nullable().optional(),
                reason_description: z.string().nullable().optional(),
                status: z.string().optional(),
                respond_by: z.number().nullable().optional(),
                deduct_at_onset: z.unknown().optional(),
              })
              .passthrough()
              .optional(),
          })
          .passthrough()
          .optional(),
        payout: z
          .object({
            entity: z
              .object({
                id: z.string().optional(),
                status: z.string().optional(),
                failure_reason: z.string().nullable().optional(),
                utr: z.string().nullable().optional(),
                reference_id: z.string().nullable().optional(),
                status_details: razorpayPayoutStatusDetailsSchema,
                error: razorpayPayoutErrorSchema,
              })
              .passthrough()
              .optional(),
          })
          .passthrough()
          .optional(),
        "fund_account.validation": z
          .object({
            entity: fundAccountValidationEntitySchema.optional(),
          })
          .passthrough()
          .optional()
          .catch(undefined),
        settlement: z
          .object({
            entity: z
              .object({
                id: z.string().optional(),
                status: z.string().optional(),
                fees: z.number().optional(),
                tax: z.number().optional(),
                utr: z.string().nullable().optional(),
              })
              .passthrough()
              .optional(),
          })
          .passthrough()
          .optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

export type RazorpayWebhookEnvelope = z.infer<
  typeof razorpayWebhookEnvelopeSchema
>;

/** The pre-written Payment id an approval order's notes carry, so a capture can find a row whose order was never recorded. */
export const orderNotesPaymentIdSchema = z.object({
  familiarisePaymentId: idSchema.optional(),
});
