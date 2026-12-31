import { describe, expect, it } from "vitest";
import {
  CUSTOMER_CARE,
  DARK_PATTERN_AUDIT,
  GRIEVANCE_OFFICER_CONTACT,
  isDarkPatternAuditSigned,
} from "../../lib/company";

const digits = (value: string) => value.replace(/[\s()-]/g, "");
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const MOBILE = /^\+91[6-9]\d{9}$/;
// An STD code plus subscriber number is ten digits; a toll-free line is 1800 plus six or seven.
const LANDLINE = /^(?:(?:\+91|0)[1-9]\d{9}|(?:\+91)?1800\d{6,7})$/;

/** What only the owner can supply. The five are published together or not at all. */
const supplied = [
  GRIEVANCE_OFFICER_CONTACT.name,
  GRIEVANCE_OFFICER_CONTACT.landline,
  GRIEVANCE_OFFICER_CONTACT.mobile,
  CUSTOMER_CARE.landline,
  CUSTOMER_CARE.mobile,
];
const filled = supplied.filter((value) => value.trim() !== "").length;

describe("published grievance and customer-care contact details", () => {
  it("always carries an email for each and the officer's designation", () => {
    expect(GRIEVANCE_OFFICER_CONTACT.email).toMatch(EMAIL);
    expect(CUSTOMER_CARE.email).toMatch(EMAIL);
    expect(GRIEVANCE_OFFICER_CONTACT.designation.trim()).not.toBe("");
  });

  it("is never half filled", () => {
    expect([0, supplied.length]).toContain(filled);
  });

  it.skipIf(filled === 0)("prints numbers a caller can dial", () => {
    for (const contact of [GRIEVANCE_OFFICER_CONTACT, CUSTOMER_CARE]) {
      expect(digits(contact.landline)).toMatch(LANDLINE);
      expect(digits(contact.mobile)).toMatch(MOBILE);
    }
  });

  it("is complete before the self-audit certificate is published", () => {
    if (isDarkPatternAuditSigned(DARK_PATTERN_AUDIT))
      expect(filled).toBe(supplied.length);
  });
});
