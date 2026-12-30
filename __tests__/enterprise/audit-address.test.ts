/** @vitest-environment node */

/** Email addresses in an organisation's audit log: masked when written and again when read. */
import { beforeEach, expect, it, vi } from "vitest";

import { auditAddress } from "@/lib/enterprise/audit-address";
import {
  sanitizeAuditDescription,
  sanitizeAuditDetails,
} from "@/lib/enterprise/audit-sanitize";

beforeEach(() => {
  vi.stubEnv(
    "BETTER_AUTH_SECRET",
    "test-secret-that-is-at-least-32-characters",
  );
});

it("stores a masked address and a hash that is equal for equal addresses", () => {
  const stored = auditAddress("Asha.Rao@school.example");
  expect(stored.email).toBe("A***@school.example");
  expect(JSON.stringify(stored)).not.toMatch(/asha/i);
  expect(auditAddress(" asha.rao@SCHOOL.example").emailHash).toBe(
    stored.emailHash,
  );
  expect(auditAddress("asha.rah@school.example").emailHash).not.toBe(
    stored.emailHash,
  );
});

it("hides the address of a row written with it, and the hash, from every reader", () => {
  const read = sanitizeAuditDescription(
    "Sent invite to asha.rao+x@school.example as Member",
  );
  expect(read).toBe("Sent invite to a***@school.example as Member");
  expect(sanitizeAuditDescription(read)).toBe(read);
  expect(
    sanitizeAuditDetails({
      email: "asha.rao@school.example",
      emailHash: "abc",
      role: "MEMBER",
      seats: 2,
    }),
  ).toEqual({ email: "a***@school.example", role: "MEMBER", seats: 2 });
  expect(
    sanitizeAuditDetails({
      patch: { billingEmail: "pay@school.example", seats: null },
      rows: [{ email: "asha@school.example", emailHash: "abc" }, "b@x.example"],
    }),
  ).toEqual({
    patch: { billingEmail: "p***@school.example", seats: null },
    rows: [{ email: "a***@school.example" }, "b***@x.example"],
  });
});
