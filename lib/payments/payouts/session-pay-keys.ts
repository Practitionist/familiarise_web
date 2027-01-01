/** The journal keys of a session's pay that a corrected ruling moves (`session-pay.ts`), for the readers of a payee's debt. */

/** `kept-pay-given-<kind>-<n>:…`: a corrected ruling gave the pay back to its payee, at the platform's cost. */
export const GIVEN_SESSION_PAY_KEY_PREFIX = "kept-pay-given-";
/** `kept-pay-owed-<kind>-<n>:…`: a later one took it again. */
export const OWED_SESSION_PAY_KEY_PREFIX = "kept-pay-owed-";

/** `session-pay:<refund>`: what one refund took for a session whose pay the bank had, by share; retention keeps it forever. */
export const SESSION_PAY_PREFIX = "session-pay:";
