/** How an email address appears in an organisation's audit log: docs/compliance/02-dpdp-and-privacy.md. */
import { createHmac } from "node:crypto";
import { deriveAuthKey } from "@/lib/auth/link-signing";
import { maskAddress } from "@/lib/enterprise/mask-address";

/** Equal for equal addresses, so a writer can find its own earlier row without storing the address. */
export function auditAddressHash(email: string): string {
  const key = deriveAuthKey("familiarise/audit-address/v1");
  if (!key) throw new Error("BETTER_AUTH_SECRET is not set");
  return createHmac("sha256", key)
    .update(email.trim().toLowerCase())
    .digest("hex");
}

/** What a row's `details` hold in place of the address. */
export const auditAddress = (email: string) => ({
  email: maskAddress(email),
  emailHash: auditAddressHash(email),
});
