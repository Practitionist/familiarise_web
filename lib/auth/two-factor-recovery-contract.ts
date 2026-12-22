/**
 * What the second-factor recovery endpoints accept and answer. No server
 * import, so the challenge and recover pages share it with the plugin.
 */
import { z } from "zod";

export const TWO_FACTOR_RECOVERY_REQUEST_PATH = "/two-factor-recovery/request";
export const TWO_FACTOR_RECOVERY_CONFIRM_PATH = "/two-factor-recovery/confirm";

/** The confirm answer for a spent, expired or no-longer-valid link. */
export const RECOVERY_LINK_INVALID = "RECOVERY_LINK_INVALID";

/** The link carries 32 random bytes as base64url (43 characters), then the password's version. */
export const recoveryConfirmBodySchema = z.object({
  token: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[\w-]+$/),
});
