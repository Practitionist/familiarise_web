import { ChevronDown } from "lucide-react";
import {
  MESSAGE_REVIEW_ARTICLE_HREF,
  MESSAGE_REVIEW_NOTICE,
} from "@/lib/compliance/purpose-codes";
import { LegalLink } from "./LegalLink";

const DETAILS = {
  learner: "your learning preferences",
  expert: "your professional profile",
} as const;

const PURPOSES = {
  learner: [
    "run your account and sign you in",
    "book and manage your sessions",
    "run video calls and chat (via GetStream)",
    "take payments (via Razorpay)",
    "check you are an adult",
    "keep the platform secure",
  ],
  expert: [
    "run your account and sign you in",
    "book and manage your sessions",
    "run video calls and chat (via GetStream)",
    "take payments and pay you out (via Razorpay)",
    "check you are an adult",
    "keep the platform secure",
  ],
} as const;

/** The plain-language notice shown before the sign-up consent checkboxes, for both onboarding paths. */
export function DataProtectionNotice({
  audience,
}: Readonly<{ audience: keyof typeof DETAILS }>) {
  return (
    <section
      aria-labelledby="data-protection-notice-heading"
      className="space-y-3 text-base"
    >
      <h3 id="data-protection-notice-heading" className="font-bold">
        How we use your information
      </h3>
      <p>
        We collect your name, email, phone number, date of birth and{" "}
        {DETAILS[audience]}, so we can:
      </p>
      <ul className="grid list-disc gap-x-8 gap-y-1 pl-5 md:grid-cols-2">
        {PURPOSES[audience].map((purpose) => (
          <li key={purpose}>{purpose}</li>
        ))}
      </ul>
      {/* Folded, never removed: every sentence stays on the page. */}
      <details className="group border-y border-zinc-200">
        <summary className="flex min-h-[3.25rem] cursor-pointer list-none items-center justify-between gap-3 py-2 font-bold focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-zinc-950 [&::-webkit-details-marker]:hidden">
          Chats, error reports and your rights
          <ChevronDown
            aria-hidden="true"
            className="h-5 w-5 shrink-0 group-open:rotate-180"
          />
        </summary>
        <div className="space-y-3 pb-4">
          <p>
            Our error reports are sent without your account details, and email
            addresses in them are removed.
          </p>
          <p>
            {MESSAGE_REVIEW_NOTICE}{" "}
            <LegalLink href={MESSAGE_REVIEW_ARTICLE_HREF}>
              How we review messages
            </LegalLink>
          </p>
          <p>
            In <strong>Settings &rarr; Account</strong> you can download your
            data, turn marketing emails on or off, delete your account (by law
            we must keep invoices and tax records for up to 8 years), or raise a
            privacy complaint. If we don&apos;t resolve it, you can complain to
            the Data Protection Board of India.
          </p>
        </div>
      </details>
    </section>
  );
}
