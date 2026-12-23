/**
 * @vitest-environment node
 */

/**
 * #679 — webhook metadata validation across the slot-key rename.
 *
 * Razorpay order notes are persisted EXTERNAL data: orders created before
 * the startsAt/endsAt rename replay webhooks carrying the legacy
 * slotStartTimeInUTC/slotEndTimeInUTC keys. The dual-read must accept both
 * shapes until the transition window closes (normalizeLegacySlotKeys —
 * remove after 2026-07-12).
 */
import { describe, expect, it } from "vitest";
import {
  normalizeLegacySlotKeys,
  validateWebhookMetadata,
} from "../../schemas/webhooks/metadata";

const BASE = {
  appointmentType: "CONSULTATION",
  userId: "01a25518-8500-7000-8000-000000000001",
  planId: "01a25518-8500-7000-8000-000000000002",
};

const NEW_KEYS = {
  startsAt: "2026-06-12T10:00:00.000Z",
  endsAt: "2026-06-12T10:30:00.000Z",
};

describe("validateWebhookMetadata — slot-key rename dual-read", () => {
  it("accepts the NEW keys (post-rename orders)", () => {
    const parsed = validateWebhookMetadata({ ...BASE, ...NEW_KEYS });
    // Narrow the discriminated union — only the consultation branch
    // carries the slot keys.
    if (parsed.appointmentType !== "CONSULTATION") {
      throw new Error("expected consultation metadata");
    }
    expect(parsed.startsAt).toBe(NEW_KEYS.startsAt);
    expect(parsed.endsAt).toBe(NEW_KEYS.endsAt);
  });

  it("accepts the LEGACY keys (in-flight pre-rename orders)", () => {
    const parsed = validateWebhookMetadata({
      ...BASE,
      slotStartTimeInUTC: NEW_KEYS.startsAt,
      slotEndTimeInUTC: NEW_KEYS.endsAt,
    });
    if (parsed.appointmentType !== "CONSULTATION") {
      throw new Error("expected consultation metadata");
    }
    expect(parsed.startsAt).toBe(NEW_KEYS.startsAt);
    expect(parsed.endsAt).toBe(NEW_KEYS.endsAt);
  });

  it("prefers the new keys when both are present", () => {
    const normalized = normalizeLegacySlotKeys({
      startsAt: NEW_KEYS.startsAt,
      slotStartTimeInUTC: "1999-01-01T00:00:00.000Z",
    });
    expect(normalized.startsAt).toBe(NEW_KEYS.startsAt);
    expect(normalized.slotStartTimeInUTC).toBeUndefined();
  });

  it("still rejects a consultation with no slot keys at all", () => {
    expect(() => validateWebhookMetadata({ ...BASE })).toThrow();
  });
});

/**
 * #1462 — a scheduling-period subscription carries no direct slots, and the
 * builder used to send `startsAt`/`endsAt` to the gateway as empty strings.
 * `z.string().datetime().optional()` admits an ABSENT key and rejects `""`, so
 * every capture for such a sale failed validation and was stamped
 * REQUIRES_MANUAL_RECOVERY with the money already taken. The builder no longer
 * emits those keys, but Razorpay orders never expire, so orders already minted
 * with empty strings keep replaying and the validator has to absorb them.
 */
describe("validateWebhookMetadata — empty-string notes are absent fields", () => {
  const SUBSCRIPTION_BASE = {
    ...BASE,
    appointmentType: "MENTORSHIP",
    schedulingPeriodStartsAt: "2026-09-01T00:00:00.000Z",
    schedulingPeriodEndsAt: "2026-12-01T00:00:00.000Z",
  };

  it("validates an in-flight scheduling-period order carrying startsAt/endsAt as empty strings", () => {
    const parsed = validateWebhookMetadata({
      ...SUBSCRIPTION_BASE,
      startsAt: "",
      endsAt: "",
      availabilityWindowWeeklyId: "",
      notes: "",
    });

    if (parsed.appointmentType !== "MENTORSHIP") {
      throw new Error("expected subscription metadata");
    }
    expect(parsed.startsAt).toBeUndefined();
    expect(parsed.endsAt).toBeUndefined();
    expect(parsed.notes).toBeUndefined();
    expect(parsed.schedulingPeriodStartsAt).toBe(
      SUBSCRIPTION_BASE.schedulingPeriodStartsAt,
    );
  });

  it("does not let an empty legacy key shadow a real slot time", () => {
    const parsed = validateWebhookMetadata({
      ...BASE,
      slotStartTimeInUTC: NEW_KEYS.startsAt,
      slotEndTimeInUTC: NEW_KEYS.endsAt,
      startsAt: "",
      endsAt: "",
    });

    if (parsed.appointmentType !== "CONSULTATION") {
      throw new Error("expected consultation metadata");
    }
    expect(parsed.startsAt).toBe(NEW_KEYS.startsAt);
    expect(parsed.endsAt).toBe(NEW_KEYS.endsAt);
  });
});

describe("validateWebhookMetadata — a user id that is not a uuid", () => {
  const userId = "Xk9aQ2mPz7LrT4bN8vWc3HdY6sFj1GeU"; // the old 32-char Better Auth shape
  const SLOT = { startsAt: NEW_KEYS.startsAt, endsAt: NEW_KEYS.endsAt };
  const cases: Record<string, Record<string, string>> = {
    CONSULTATION: { planId: BASE.planId, ...SLOT },
    MENTORSHIP: { planId: BASE.planId, ...SLOT },
    WEBINAR: { eventId: BASE.planId },
    CLASS: { eventId: BASE.planId },
    TRIAL: { planId: BASE.planId, trialId: BASE.planId, ...SLOT },
  };

  it.each(Object.entries(cases))("is refused for %s", (type, fields) => {
    expect(() =>
      validateWebhookMetadata({ appointmentType: type, userId, ...fields }),
    ).toThrow();
  });
});

describe("validateWebhookMetadata — uuid record ids", () => {
  // Every row id is a uuid.
  const id = "0193a8b2-5c4e-7abc-8def-0123456789ab";
  const SLOT = { startsAt: NEW_KEYS.startsAt, endsAt: NEW_KEYS.endsAt };
  const cases: Record<string, Record<string, string>> = {
    CONSULTATION: { planId: id, ...SLOT },
    MENTORSHIP: { planId: id, ...SLOT },
    WEBINAR: { eventId: id },
    CLASS: { eventId: id },
    TRIAL: { planId: id, trialId: id, ...SLOT },
  };

  it.each(Object.entries(cases))("accepts them for %s", (type, fields) => {
    expect(() =>
      validateWebhookMetadata({
        appointmentType: type,
        userId: BASE.userId,
        ...fields,
      }),
    ).not.toThrow();
  });

  it("still rejects a planId that is not an id", () => {
    expect(() =>
      validateWebhookMetadata({ ...BASE, planId: "not-an-id", ...SLOT }),
    ).toThrow();
  });
});
