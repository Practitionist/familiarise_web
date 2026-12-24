/**
 * @vitest-environment node
 */

/** One id rule for the whole app: a uuid of any version passes; a cuid or anything else does not. */
import { describe, expect, it } from "vitest";
import { idSchema, isId } from "@/schemas/common/id";

const CUID = "cjld2cyuq0000t3rmniod1foy";
const UUID_V4 = "9c858901-8a57-4791-81fe-4c455b099bc9";
const UUID_V7 = "0193a8b2-5c4e-7abc-8def-0123456789ab";

describe("isId / idSchema", () => {
  it.each([UUID_V4, UUID_V7, UUID_V7.toUpperCase()])("accepts %s", (id) => {
    expect(isId(id)).toBe(true);
    expect(idSchema.safeParse(id).success).toBe(true);
  });

  it.each([
    "",
    CUID,
    "Xk9aQ2mPz7LrT4bN8vWc3HdY6sFj1GeU",
    "not-a-uuid",
    "consultant-1",
    "qa2186_w6",
    "' OR 1=1 --",
    `${UUID_V7}x`,
    "0193a8b25c4e7abc8def0123456789ab",
  ])("rejects %j", (value) => {
    expect(isId(value)).toBe(false);
    expect(idSchema.safeParse(value).success).toBe(false);
  });
});
