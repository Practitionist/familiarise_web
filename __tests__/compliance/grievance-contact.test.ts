import { describe, expect, it } from "vitest";
import { CUSTOMER_CARE, GRIEVANCE_OFFICER_CONTACT } from "../../lib/company";

const digits = (value: string) => value.replace(/[\s()-]/g, "");
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const MOBILE = /^\+91[6-9]\d{9}$/;
// An STD code plus subscriber number is ten digits; a toll-free line is 1800 plus six or seven.
const LANDLINE = /^(?:(?:\+91|0)[1-9]\d{9}|(?:\+91)?1800\d{6,7})$/;

// Fails until the owner supplies the officer and the numbers in lib/company.ts: the
// Consumer Protection (E-Commerce) (Amendment) Rules, 2026 need them published from 1 January 2027.
describe("published grievance and customer-care contact details", () => {
  it("names the grievance officer and their designation", () => {
    expect(GRIEVANCE_OFFICER_CONTACT.name.trim()).not.toBe("");
    expect(GRIEVANCE_OFFICER_CONTACT.designation.trim()).not.toBe("");
  });

  it("publishes an email, a landline and a mobile number for the grievance officer", () => {
    expect(GRIEVANCE_OFFICER_CONTACT.email).toMatch(EMAIL);
    expect(digits(GRIEVANCE_OFFICER_CONTACT.landline)).toMatch(LANDLINE);
    expect(digits(GRIEVANCE_OFFICER_CONTACT.mobile)).toMatch(MOBILE);
  });

  it("publishes an email, a landline and a mobile number for customer care", () => {
    expect(CUSTOMER_CARE.email).toMatch(EMAIL);
    expect(digits(CUSTOMER_CARE.landline)).toMatch(LANDLINE);
    expect(digits(CUSTOMER_CARE.mobile)).toMatch(MOBILE);
  });
});
