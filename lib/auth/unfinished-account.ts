/** An account whose email address is never verified is deleted this long after it was created. */
export const UNVERIFIED_ACCOUNT_TTL_DAYS = 7;

/** A verified account that never finishes onboarding is deleted this long after it was created. */
export const UNFINISHED_ACCOUNT_TTL_DAYS = 30;

/** Past those 30 days something keeps it; it is then erased after this long without a sign-in, once its owner had notice. */
export const DORMANT_ACCOUNT_MONTHS = 12;
export const DORMANT_NOTICE_DAYS = 14;
