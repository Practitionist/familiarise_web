/** Which `Verification` rows belong to an account. */
import { createHash } from "node:crypto";

/** The stored form of a verification identifier under `verification.storeIdentifier: "hashed"`. */
export function storedVerificationIdentifier(identifier: string): string {
  return createHash("sha256").update(identifier).digest("base64url");
}

/** Stored identifiers of the user's emailOTP codes: BetterAuth's `${type}-otp-${email}` key. */
export function emailOtpVerificationIdentifiers(email: string): string[] {
  const normalized = email.toLowerCase();
  return ["email-verification", "forget-password"].map((type) =>
    storedVerificationIdentifier(`${type}-otp-${normalized}`),
  );
}

/** Every single-use token of the accounts: reset and recovery links, pending 2FA challenges, and codes emailed to their address. */
export const singleUseTokensOf = (
  ...users: { id: string; email: string }[]
) => ({
  OR: [
    { value: { in: users.map(({ id }) => id) } },
    {
      identifier: {
        in: users.flatMap(({ email }) =>
          emailOtpVerificationIdentifiers(email),
        ),
      },
    },
  ],
});

/** Every verification row that belongs to the account; those with more than its id start with it. */
export const verificationsOf = (userId: string) => ({
  OR: [{ value: userId }, { value: { startsWith: `${userId}:` } }],
});
