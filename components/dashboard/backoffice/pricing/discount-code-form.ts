/**
 * The discount code form's values and the request bodies they become. Pure, so
 * what the form submits is tested without rendering it.
 */

import {
  discountCodeTextSchema,
  discountTermsLocked,
  discountTermsRefusal,
  type DiscountCodeRow,
  type DiscountKind,
} from "@/lib/backoffice/discount-codes";
import { bpsAsPercentInput } from "@/lib/backoffice/fee-percent";
import { paiseToRupees, rupeesToPaise } from "@/lib/backoffice/rupees";
import {
  fromOperatorWallTime,
  toOperatorWallTime,
} from "@/lib/time/operator-zone";

export const MIN_REASON_LENGTH = 5;

export interface DiscountFormValues {
  code: string;
  description: string;
  discountType: DiscountKind;
  /** A whole percent, or rupees for a fixed amount. */
  value: string;
  /** Rupees; the most a percentage code takes off. Empty for no cap. */
  cap: string;
  /** Empty for no limit. */
  maxUses: string;
  /** IST wall time from a datetime-local field. Empty for no expiry. */
  expiresAt: string;
  reason: string;
}

const EMPTY_VALUES: DiscountFormValues = {
  code: "",
  description: "",
  discountType: "PERCENTAGE",
  value: "",
  cap: "",
  maxUses: "",
  expiresAt: "",
  reason: "",
};

/** The value field's text for a stored code: its percent, or its rupees. */
function storedValueText(row: DiscountCodeRow): string {
  if (row.discountType === "PERCENTAGE") {
    return row.percentBps === null ? "" : bpsAsPercentInput(row.percentBps);
  }
  return row.amountPaise === null ? "" : paiseToRupees(row.amountPaise);
}

/** The form as it opens: empty for a new code, the stored code for an edit. */
export function discountFormValues(
  row: DiscountCodeRow | null,
): DiscountFormValues {
  if (!row) return EMPTY_VALUES;
  return {
    code: row.code,
    description: row.description,
    discountType: row.discountType,
    value: storedValueText(row),
    cap:
      row.maxDiscountPaise === null ? "" : paiseToRupees(row.maxDiscountPaise),
    maxUses: row.maxUses === null ? "" : String(row.maxUses),
    expiresAt: toOperatorWallTime(row.expiresAt),
    reason: "",
  };
}

const WHOLE_NUMBER = /^\d+$/;

/** A whole number of at least 1, else null. */
function positiveWhole(text: string): number | null {
  if (!WHOLE_NUMBER.test(text)) return null;
  const n = Number(text);
  return Number.isSafeInteger(n) && n >= 1 ? n : null;
}

/** Rupees above zero as paise, else null. */
function positivePaise(text: string): number | null {
  const paise = rupeesToPaise(text);
  return paise !== null && paise >= 1 ? paise : null;
}

type Read<T> = { ok: true; value: T } | { ok: false; error: string };
const ok = <T>(value: T): Read<T> => ({ ok: true, value });
const refused = (error: string): Read<never> => ({ ok: false, error });

function readCode(values: DiscountFormValues): Read<string> {
  const parsed = discountCodeTextSchema.safeParse(values.code);
  return parsed.success
    ? ok(parsed.data)
    : refused(parsed.error.issues[0]?.message ?? "Enter a code.");
}

/** What a code takes off: basis points for a percentage, paise for a fixed amount, the other null. */
interface Value {
  percentBps: number | null;
  amountPaise: number | null;
}

interface Terms extends Value {
  discountType: DiscountKind;
  maxDiscountPaise: number | null;
}

const BPS_PER_PERCENT = 100;

/** The cap a percentage code carries; a fixed amount takes none. */
function readCap(
  values: DiscountFormValues,
  discountType: DiscountKind,
): Read<number | null> {
  const text = discountType === "PERCENTAGE" ? values.cap.trim() : "";
  if (text === "") return ok(null);
  const paise = positivePaise(text);
  return paise === null
    ? refused(
        "Enter the cap in rupees, with at most two decimal places, or leave it empty.",
      )
    : ok(paise);
}

/** A whole percent from 1 to 100 as basis points, or rupees above zero as paise. */
function readValue(values: DiscountFormValues): Read<Value> {
  if (values.discountType === "PERCENTAGE") {
    const percent = positiveWhole(values.value.trim());
    return percent === null || percent > 100
      ? refused("A percentage is a whole number from 1 to 100.")
      : ok({ percentBps: percent * BPS_PER_PERCENT, amountPaise: null });
  }
  const amountPaise = positivePaise(values.value);
  return amountPaise === null
    ? refused("Enter the amount in rupees, with at most two decimal places.")
    : ok({ percentBps: null, amountPaise });
}

/** The type, `value` and the cap as terms checkout would price. */
function termsOf(values: DiscountFormValues, value: Value): Read<Terms> {
  const cap = readCap(values, values.discountType);
  if (!cap.ok) return cap;
  const terms = {
    discountType: values.discountType,
    ...value,
    maxDiscountPaise: cap.value,
  };
  const refusal = discountTermsRefusal(terms);
  return refusal ? refused(refusal) : ok(terms);
}

function readTerms(values: DiscountFormValues): Read<Terms> {
  const value = readValue(values);
  return value.ok ? termsOf(values, value.value) : value;
}

function readMaxUses(values: DiscountFormValues): Read<number | null> {
  const text = values.maxUses.trim();
  if (text === "") return ok(null);
  const maxUses = positiveWhole(text);
  return maxUses === null
    ? refused("The use limit is a whole number of 1 or more, or empty.")
    : ok(maxUses);
}

/** The expiry as an ISO instant; a set expiry must lie after `now`. */
function readExpiry(
  values: DiscountFormValues,
  now: Date,
): Read<string | null> {
  if (values.expiresAt === "") return ok(null);
  const instant = fromOperatorWallTime(values.expiresAt);
  if (!instant)
    return refused("Pick the date and time (IST) the code expires.");
  return instant.getTime() <= now.getTime()
    ? refused("The expiry must be in the future.")
    : ok(instant.toISOString());
}

function readReason(values: DiscountFormValues): Read<string> {
  const reason = values.reason.trim();
  return reason.length < MIN_REASON_LENGTH
    ? refused("Give a reason of at least 5 characters.")
    : ok(reason);
}

type Body = Record<string, unknown>;

/** The body `POST /api/admin/discount-codes` takes, or the message that says what to fix. */
export function createDiscountBody(
  values: DiscountFormValues,
  now: Date,
): Body | string {
  const code = readCode(values);
  if (!code.ok) return code.error;
  const terms = readTerms(values);
  if (!terms.ok) return terms.error;
  const maxUses = readMaxUses(values);
  if (!maxUses.ok) return maxUses.error;
  const expiresAt = readExpiry(values, now);
  if (!expiresAt.ok) return expiresAt.error;
  const reason = readReason(values);
  if (!reason.ok) return reason.error;
  return {
    code: code.value,
    description: values.description.trim(),
    ...terms.value,
    maxUses: maxUses.value,
    expiresAt: expiresAt.value,
    reason: reason.value,
  };
}

/** The terms that differ from the stored code; a used code can change its cap only. */
function changedTerms(
  row: DiscountCodeRow,
  values: DiscountFormValues,
): Read<Body> {
  if (discountTermsLocked(row)) {
    const cap = readCap(values, row.discountType);
    if (!cap.ok) return cap;
    return ok(
      cap.value === row.maxDiscountPaise ? {} : { maxDiscountPaise: cap.value },
    );
  }
  const code = readCode(values);
  if (!code.ok) return code;
  // An untouched value is the stored one, so a stored percent the field cannot type is never re-read.
  const untouched =
    values.discountType === row.discountType &&
    values.value.trim() === storedValueText(row);
  const terms = untouched
    ? termsOf(values, {
        percentBps: row.percentBps,
        amountPaise: row.amountPaise,
      })
    : readTerms(values);
  if (!terms.ok) return terms;
  const changes: Body = {};
  if (code.value !== row.code) changes.code = code.value;
  if (terms.value.discountType !== row.discountType) {
    changes.discountType = terms.value.discountType;
  }
  if (terms.value.percentBps !== row.percentBps) {
    changes.percentBps = terms.value.percentBps;
  }
  if (terms.value.amountPaise !== row.amountPaise) {
    changes.amountPaise = terms.value.amountPaise;
  }
  if (terms.value.maxDiscountPaise !== row.maxDiscountPaise) {
    changes.maxDiscountPaise = terms.value.maxDiscountPaise;
  }
  return ok(changes);
}

/**
 * The body `PATCH /api/admin/discount-codes/[codeId]` takes: only the fields
 * that differ from the stored code, each with the value the form showed, so an
 * edit never writes over one another admin changed meanwhile. A message when a field is wrong or nothing differs.
 */
export function editDiscountBody(
  row: DiscountCodeRow,
  values: DiscountFormValues,
  now: Date,
): Body | string {
  const terms = changedTerms(row, values);
  if (!terms.ok) return terms.error;
  const changes: Body = { ...terms.value };
  const description = values.description.trim();
  if (description !== row.description) changes.description = description;
  const maxUses = readMaxUses(values);
  if (!maxUses.ok) return maxUses.error;
  if (maxUses.value !== row.maxUses) {
    if (maxUses.value !== null && maxUses.value < row.currentUses) {
      return `This code has been used ${row.currentUses} times, so its limit cannot be lower.`;
    }
    changes.maxUses = maxUses.value;
  }
  // The field holds minutes, so an untouched expiry is compared as the field shows it.
  if (values.expiresAt !== toOperatorWallTime(row.expiresAt)) {
    const expiresAt = readExpiry(values, now);
    if (!expiresAt.ok) return expiresAt.error;
    changes.expiresAt = expiresAt.value;
  }
  if (Object.keys(changes).length === 0) return "Nothing has changed.";
  const reason = readReason(values);
  if (!reason.ok) return reason.error;
  const shown: Body = { ...row };
  const seen = Object.fromEntries(
    Object.keys(changes).map((key) => [key, shown[key]]),
  );
  return { ...changes, seen, reason: reason.value };
}
