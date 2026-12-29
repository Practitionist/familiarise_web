import { z } from "zod";
import {
  PASSWORD_MAX_BYTES,
  PASSWORD_MIN_LENGTH,
  passwordTooLong,
} from "@/lib/auth/password-rules";
import { DisplayNameSchema } from "@/schemas/auth";
import { Id, Instant } from "@/schemas/mobile/v1/common";

const Email = z
  .string({ error: "Enter an email address." })
  .trim()
  .toLowerCase()
  .max(254, "Enter an email address.")
  .pipe(z.email("Enter an email address."));

/** A password somebody gives to prove who they are; the rules of a new one do not apply. */
const GivenPassword = z
  .string({ error: "Enter your password." })
  .min(1, "Enter your password.")
  .max(256, "This password is too long.");

const NewPassword = z
  .string({ error: "Choose a password." })
  .min(PASSWORD_MIN_LENGTH, `Use at least ${PASSWORD_MIN_LENGTH} characters.`)
  .refine((password) => !passwordTooLong(password), {
    message: `This password is too long. Use at most ${PASSWORD_MAX_BYTES} characters, or fewer if it has emoji or accented letters.`,
  });

const Code = z
  .string({ error: "Enter the 6-digit code." })
  .trim()
  .regex(/^\d{6}$/, "Enter the 6-digit code.");

export const SignUpRequest = z.object({
  name: DisplayNameSchema,
  email: Email,
  password: NewPassword,
});
export const EmailRequest = z.object({ email: Email });
export const VerifyEmailRequest = z.object({
  email: Email,
  code: Code,
  password: GivenPassword,
});
export const SignInRequest = z.object({
  email: Email,
  password: GivenPassword,
});
export const GoogleRequest = z.object({
  idToken: z.string().trim().min(1).max(8192),
  nonce: z.string().min(1).max(256),
});
export const ResetPasswordRequest = z.object({
  email: Email,
  code: Code,
  newPassword: NewPassword,
});
export const ChangePasswordRequest = z.object({
  currentPassword: GivenPassword,
  newPassword: NewPassword,
});

export const MobileUserSchema = z.strictObject({
  id: Id,
  name: z.string(),
  email: z.string(),
  image: z.string().nullable(),
  onboardingCompleted: z.boolean(),
  learnerProfileId: Id.nullable(),
  expertProfileId: Id.nullable(),
});
export type MobileUser = z.infer<typeof MobileUserSchema>;

/** `POST` sign-in, verify-email, google and change-password. */
export const SignedInResponse = z.strictObject({
  session: z.strictObject({ token: z.string().min(1), expiresAt: Instant }),
  user: MobileUserSchema,
});

/** `GET /auth/session`. It never holds the token. */
export const CurrentSessionResponse = z.strictObject({
  session: z.strictObject({ expiresAt: Instant }),
  user: MobileUserSchema,
});

export const SessionsResponse = z.strictObject({
  items: z.array(
    z.strictObject({
      id: Id,
      label: z.string().min(1),
      createdAt: Instant,
      expiresAt: Instant,
      isCurrent: z.boolean(),
      ipAddress: z.string().nullable(),
    }),
  ),
  nextCursor: Id.nullable(),
});
