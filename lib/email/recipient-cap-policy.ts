/**
 * Mail a stranger can aim at any address by typing it into a public form (the
 * auth pages and the grievance form). A forgot-password request for an
 * unenrolled operator sends STAFF_INVITE, so it is capped too, in its own
 * bucket so reset floods cannot spend it. A second-factor recovery link needs
 * the password, but is capped as a second guard behind its own limiter. An
 * email change mails any address its account types in, and its undo page is public.
 */
export const RECIPIENT_CAPPED_EMAIL_TYPES: ReadonlySet<string> = new Set([
  "EMAIL_VERIFICATION",
  "PASSWORD_RESET",
  "EXISTING_ACCOUNT_SIGN_UP",
  "STAFF_INVITE",
  "TWO_FACTOR_RECOVERY",
  "EMAIL_CHANGE_CODE",
  "EMAIL_CHANGE_UNDO",
  "GRIEVANCE_RECEIPT",
]);

/** Per address, per email type, per rolling 24 hours. Client-safe: the auth pages quote it. */
export const RECIPIENT_DAILY_CAP = 5;
