const KEY = "auth:pending-verification-email";

// Memory only: verifying needs the password again, and a password is never
// written to storage. A reload loses it and the page asks.
let pendingPassword: string | null = null;

/** Hands the address and password to /auth/verify-email, outside the URL. */
export function stashPendingVerification(
  email: string,
  password: string,
): void {
  pendingPassword = password;
  try {
    sessionStorage.setItem(KEY, email);
  } catch {
    // Storage disabled: the verify page asks for the address instead.
  }
}

export function readPendingVerificationEmail(): string | null {
  try {
    return sessionStorage.getItem(KEY);
  } catch {
    return null;
  }
}

export function readPendingVerificationPassword(): string {
  return pendingPassword ?? "";
}

export function clearPendingVerification(): void {
  pendingPassword = null;
  try {
    sessionStorage.removeItem(KEY);
  } catch {
    // Nothing to clear.
  }
}
