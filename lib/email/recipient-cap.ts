import { createHash } from "node:crypto";
import { makeLimiter } from "@/lib/rate-limit";
import { captureThrottled } from "@/lib/observability/throttled-capture";
import {
  RECIPIENT_CAPPED_EMAIL_TYPES,
  RECIPIENT_DAILY_CAP,
} from "./recipient-cap-policy";

// Built on first capped send, so importing the send core never touches Redis.
let recipientLimiter: ReturnType<typeof makeLimiter> | null = null;

export class EmailRecipientCappedError extends Error {
  constructor() {
    super("Recipient reached the daily cap for this email type");
    this.name = "EmailRecipientCappedError";
  }
}

/**
 * True when this send would exceed the recipient's daily cap. The key holds
 * a SHA-256 of the address, never the address. Fails open on a Redis error.
 * Callers that stage inside a transaction check this before opening it;
 * stage() does not.
 */
export async function overRecipientCap(
  to: string,
  emailType: string,
): Promise<boolean> {
  if (!RECIPIENT_CAPPED_EMAIL_TYPES.has(emailType)) return false;
  const digest = createHash("sha256")
    .update(to.trim().toLowerCase())
    .digest("hex");
  try {
    recipientLimiter ??= makeLimiter(
      RECIPIENT_DAILY_CAP,
      "24 h",
      "rl:mail-recipient",
    );
    const { success } = await recipientLimiter.limit(`${emailType}:${digest}`);
    if (!success) {
      console.warn(
        JSON.stringify({ event: "email_recipient_capped", emailType }),
      );
    }
    return !success;
  } catch (error) {
    captureThrottled("email:recipient-cap", error, {
      subsystem: "email",
      op: "recipient-cap",
      level: "warning",
    });
    return false;
  }
}
