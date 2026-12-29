import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { z } from "zod";
import { networkPrefix, signInThrottle } from "@/lib/auth/account-throttle";
import { isMobileRequest } from "@/lib/mobile/v1/request-scope";

export const VERIFY_EMAIL_PATH = "/email-otp/verify-email";

const BodySchema = z.object({ email: z.string().min(1) });
const PasswordSchema = z.object({ password: z.string().min(1) });

/**
 * The emailed code proves the address; the sign-up password proves that the
 * same person chose the credential the code is about to activate. Both are
 * needed. Checked before the code is spent, so a typo costs no code, and
 * counted by the same throttle as a wrong password at sign-in.
 */
export const verificationPassword = {
  id: "verification-password",
  hooks: {
    before: [
      {
        matcher: (ctx) => ctx.path === VERIFY_EMAIL_PATH,
        handler: createAuthMiddleware(async (ctx) => {
          const body = BodySchema.safeParse(ctx.body);
          // The endpoint's own schema names what is wrong with the body.
          if (!body.success) return;
          const given = PasswordSchema.safeParse(ctx.body);
          if (!given.success) {
            throw new APIError("BAD_REQUEST", {
              code: "VERIFICATION_PASSWORD_REQUIRED",
              message: "Enter the password you signed up with.",
            });
          }
          const email = body.data.email.trim().toLowerCase();
          const found = await ctx.context.internalAdapter.findUserByEmail(
            email,
            { includeAccounts: true },
          );
          const hash = found?.accounts.find(
            (account) => account.providerId === "credential",
          )?.password;
          // An unknown address costs a hash too, so timing names no account.
          const matches = hash
            ? await ctx.context.password.verify({
                hash,
                password: given.data.password,
              })
            : (await ctx.context.password.hash(given.data.password), false);
          if (matches) {
            // Told only to somebody with the password: this limit exists for real accounts alone.
            if (isMobileRequest()) {
              const { assertCodeTriesLeft } =
                await import("@/lib/mobile/v1/limits");
              await assertCodeTriesLeft(email);
            }
            return;
          }
          await signInThrottle.recordFailure(email, networkPrefix(ctx.headers));
          throw new APIError("UNAUTHORIZED", {
            code: "VERIFICATION_PASSWORD_MISMATCH",
            message: "That is not the password this account signed up with.",
          });
        }),
      },
    ],
  },
} satisfies BetterAuthPlugin;
