"use client";

import Link from "next/link";

import {
  ACK_PROMISE_COPY,
  ANTI_SCAM_NOTICE,
} from "@/app/(pages)/constants";
import { FOCUS, PRIMARY } from "@/components/explore/details/styles";
import { SUBHEADING, WRAP } from "@/components/marketing/Section";
import { useSession } from "@/lib/auth-client";
import { goHref } from "@/lib/dashboard/go";
import { cn } from "@/utils/tailwind";

const LINK = cn("font-bold underline underline-offset-4", FOCUS);

/**
 * The way out of the help centre, at the foot of every page of it. A signed-in
 * person opens a request in their dashboard; everyone else gets the contact form.
 */
export function StillStuck({
  contactHref = "/contactus",
}: Readonly<{ contactHref?: string }>) {
  const { data: session } = useSession();
  const signedIn = Boolean(session?.user);
  return (
    <section className="bg-page-soft">
      <div
        className={cn(
          WRAP,
          "grid gap-x-[6vw] gap-y-8 py-12 md:py-16 lg:grid-cols-[1.15fr_1fr]",
        )}
      >
        <div>
          <h2 className={SUBHEADING}>Still stuck? Ask us.</h2>
          <p className="mt-3 max-w-[36em]">
            You’ll hear from us {ACK_PROMISE_COPY}.{" "}
            {signedIn
              ? "If it is about a booking, open that booking and choose Get help, so we can see it too."
              : "Tell us what happened and we’ll take it from there."}
          </p>
          <Link
            href={signedIn ? goHref("auto", "support") : contactHref}
            className={cn(PRIMARY, "mt-6 w-full sm:w-auto")}
          >
            {signedIn ? "Open a support request" : "Contact us"}
          </Link>
        </div>
        <ul className="[&>li]:border-t-[1.5px] [&>li]:border-page-line">
          <li className="py-4">
            <Link href="/refund" className={LINK}>
              Cancellation and refund policy
            </Link>
            <p className="mt-1">What you get back, for each kind of booking.</p>
          </li>
          <li className="py-4">
            <Link href="/grievance" className={LINK}>
              Grievance redressal
            </Link>
            <p className="mt-1">
              A formal complaint, and what you can do if you disagree with us.
            </p>
          </li>
          <li className="py-4">
            <b>Stay safe.</b> {ANTI_SCAM_NOTICE}
          </li>
        </ul>
      </div>
    </section>
  );
}
