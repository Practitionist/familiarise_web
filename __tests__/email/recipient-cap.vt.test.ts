/** @vitest-environment node */

import { describe, expect, it, vi } from "vitest";
import { overRecipientCap } from "@/lib/email/recipient-cap";

describe("overRecipientCap", () => {
  it("caps the sixth grievance receipt to one address and logs it once", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      for (let i = 0; i < 5; i++) {
        expect(
          await overRecipientCap("Target@Example.com ", "GRIEVANCE_RECEIPT"),
        ).toBe(false);
      }
      expect(
        await overRecipientCap("target@example.com", "GRIEVANCE_RECEIPT"),
      ).toBe(true);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(
        JSON.stringify({
          event: "email_recipient_capped",
          emailType: "GRIEVANCE_RECEIPT",
        }),
      );
    } finally {
      warn.mockRestore();
    }
  });

  it("leaves the shared support receipt uncapped", async () => {
    for (let i = 0; i < 10; i++) {
      expect(
        await overRecipientCap("member@example.com", "SUPPORT_TICKET_RECEIVED"),
      ).toBe(false);
    }
  });
});
