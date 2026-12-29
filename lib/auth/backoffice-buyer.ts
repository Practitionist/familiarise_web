import { NextResponse } from "next/server";

import { isBackofficeRole } from "@/lib/auth/operator-session-policy";

const REFUSAL = {
  booking:
    "Back-office accounts can't book. Sign in with a personal account to book. You have not been charged.",
  product:
    "Back-office accounts can't buy or claim products. Sign in with a personal account to get this one. You have not been charged.",
};

/** The 403 for a STAFF or ADMIN account at a door that starts a booking or takes a product, else null. */
export function refuseBackofficeBuyer(
  role: string | null | undefined,
  wants: keyof typeof REFUSAL,
): NextResponse | null {
  if (!isBackofficeRole(role)) return null;
  return NextResponse.json(
    { error: REFUSAL[wants], code: "PERSONAL_ACCOUNT_REQUIRED" },
    { status: 403 },
  );
}
