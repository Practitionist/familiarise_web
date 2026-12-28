import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import {
  COMPANY_INFO,
  DARK_PATTERN_AUDIT,
  isDarkPatternAuditSigned,
} from "@/lib/company";
import { PolicyPage } from "../_policy/PolicyPage";
import { POLICY_BOX } from "../_policy/styles";

export function generateMetadata(): Metadata {
  if (!isDarkPatternAuditSigned(DARK_PATTERN_AUDIT)) {
    return { title: "Page not found", robots: { index: false, follow: false } };
  }
  return {
    title: `Dark-Pattern Compliance Certificate | ${COMPANY_INFO.name}`,
    description:
      "Our annual self-audit of every buyer flow against the 13 dark patterns in the CCPA Guidelines, 2023: scope, method, outcome, signatory and next due date.",
  };
}

const DEFAULT_OUTCOME =
  "Each finding was recorded, fixed where it could be, and tracked until closed. Anything still open at signing is kept in the audit record held by the company.";

function formatDate(isoDate: string): string {
  const parsed = new Date(`${isoDate}T00:00:00Z`);
  return Number.isNaN(parsed.getTime())
    ? isoDate
    : parsed.toLocaleDateString("en-IN", {
        day: "numeric",
        month: "long",
        year: "numeric",
        timeZone: "UTC",
      });
}

export default function ComplianceCertificatePage() {
  const audit = DARK_PATTERN_AUDIT;
  if (!isDarkPatternAuditSigned(audit)) notFound();

  const period =
    audit.periodFrom && audit.periodTo
      ? `${formatDate(audit.periodFrom)} to ${formatDate(audit.periodTo)}`
      : null;

  return (
    <PolicyPage
      href="/compliance-certificate"
      title="Dark-Pattern Compliance Certificate"
      intro={
        <>
          Our yearly self-audit under the Consumer Protection (E-Commerce)
          (Amendment) Rules, 2026, against the Guidelines for Prevention and
          Regulation of Dark Patterns, 2023.
        </>
      }
      heading="Certificate of self-audit"
      date={<>Signed on {formatDate(audit.signedOn)}</>}
    >
      <div className={POLICY_BOX}>
        <p>
          <strong>Entity:</strong> {COMPANY_INFO.name} (CIN {COMPANY_INFO.cin})
        </p>
        <p>
          <strong>Registered Office:</strong> {COMPANY_INFO.registeredAddress}
        </p>
        <p>
          <strong>Audit date:</strong> {formatDate(audit.signedOn)}
        </p>
        {period ? (
          <p>
            <strong>Audit period:</strong> {period}
          </p>
        ) : null}
        {audit.nextDueOn ? (
          <p>
            <strong>Next audit due:</strong> {formatDate(audit.nextDueOn)}
          </p>
        ) : null}
      </div>

      <h2>What was audited</h2>
      <p>
        Every flow where a buyer sees a price, chooses, pays, cancels or is
        contacted: browsing and search, program and expert pages, checkout and
        payment, invoices, cancellation and refunds, sign-up consent, emails and
        notifications, and file uploads. Each flow was checked against all 13
        dark patterns named in the 2023 Guidelines, and also for an all-in price
        from listing to invoice, ranking disclosure, the seller&apos;s name on
        the invoice and a copy of the complaint to the person who filed it.
      </p>

      <h2>How</h2>
      <p>
        An internal review of the code behind each flow and a walk through each
        flow in a browser. The Rules prescribe no method, so this is our own.
        The payment form itself is run by our payment provider and was reviewed
        only as a buyer sees it.
      </p>

      <h2>Outcome</h2>
      <p>{audit.outcomeSummary.trim() || DEFAULT_OUTCOME}</p>

      <h2>What this does not cover</h2>
      <p>
        This certificate covers what is described above and nothing more. It is
        a self-audit, not an approval by any authority.
      </p>

      <div className={POLICY_BOX}>
        <p>
          <strong>Signed by:</strong> {audit.signatoryName}
          {audit.signatoryDesignation ? `, ${audit.signatoryDesignation}` : ""}
        </p>
        <p>
          <strong>For:</strong> {COMPANY_INFO.name}
        </p>
      </div>

      <p>
        See how we order experts and programs in{" "}
        <Link href="/how-we-rank" className="underline underline-offset-4">
          How We Rank Experts &amp; Programs
        </Link>
        . To raise a concern about anything on this site, use our{" "}
        <Link href="/grievance" className="underline underline-offset-4">
          grievance contact
        </Link>
        .
      </p>
    </PolicyPage>
  );
}
