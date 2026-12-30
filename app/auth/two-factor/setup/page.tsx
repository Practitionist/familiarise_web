import type { Metadata } from "next";
import Link from "next/link";

import { AuthHeader } from "@/components/auth/AuthPage";
import { AUTH_H1, AUTH_LINK } from "@/components/auth/auth-styles";
import {
  SetupSignOutButton,
  TwoFactorSettings,
} from "@/components/auth/TwoFactorSettings";
import { requireOperatorAwaitingTwoFactor } from "@/lib/auth-guard";

export const metadata: Metadata = { title: "Set up two-factor sign-in" };

/**
 * First sign-in for a new operator: enrol an authenticator before anything
 * else. The back-office pages redirect here (`requireOperator`), and the API
 * answers 428 `TWO_FACTOR_REQUIRED` until enrolment completes.
 */
export default async function TwoFactorSetupPage() {
  await requireOperatorAwaitingTwoFactor();
  return (
    <>
      <AuthHeader />
      <main className="grid w-full items-start gap-8 px-4 pb-16 pt-8 md:px-8 md:pt-12 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.5fr)] lg:gap-[5vw] xl:px-12">
        <div className="min-w-0">
          <h1 className={AUTH_H1}>Protect your staff account</h1>
          <p className="mt-4 max-w-[34em] text-lg">
            Staff accounts can view customer records and issue refunds, so
            two-factor authentication is required on every sign-in.
          </p>
          <p className="mt-5 max-w-[34em]">
            <strong>You need an authenticator app on your phone:</strong> Google
            Authenticator, Microsoft Authenticator, 1Password or Authy.
          </p>
          <div className="mt-6 border-t border-zinc-200 pt-4">
            <p>Signed in on the wrong account, or no phone with you?</p>
            <div className="flex flex-wrap items-center gap-x-6">
              <SetupSignOutButton />
              <Link href="/" className={AUTH_LINK}>
                Back to Familiarise home
              </Link>
            </div>
          </div>
        </div>
        <TwoFactorSettings continueHref="/dashboard" />
      </main>
    </>
  );
}
