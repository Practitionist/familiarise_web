import Link from "next/link";
import { OUTLINE, PRIMARY } from "@/components/explore/details/styles";
import { COMPANY_INFO } from "@/lib/company";
import { cn } from "@/utils/tailwind";
import {
  ANTI_SCAM_NOTICE,
  GRIEVANCE_OFFICER,
  POLICY_DATES,
  contactNumberRows,
  getMailtoLink,
  getTelLink,
} from "../constants";
import { DEADLINE_HOURS } from "@/lib/support/deadline-policy";
import { PolicyPage } from "../_policy/PolicyPage";
import { POLICY_BOX } from "../_policy/styles";

export const metadata = {
  alternates: { canonical: "/grievance" },
  title: `Grievance Redressal | ${COMPANY_INFO.name}`,
  description:
    "Designated Grievance Officer details, Indian statutory acknowledgement and resolution timelines, and external appellate routes.",
};

export default function GrievanceRedressalPage() {
  return (
    <PolicyPage
      href="/grievance"
      title="Grievance Redressal"
      intro={
        <>
          Published in accordance with the Information Technology (Intermediary
          Guidelines and Digital Media Ethics Code) Rules, 2021, the Consumer
          Protection (E-Commerce) Rules, 2020 as amended in 2026, and the
          Digital Personal Data Protection Act, 2023.
        </>
      }
      heading="Designated Grievance Redressal Officer"
      date={<>Last Updated: {POLICY_DATES.grievanceLastUpdated}</>}
    >
      <div className={POLICY_BOX}>
        {GRIEVANCE_OFFICER.name ? (
          <p>
            <strong>Officer:</strong> {GRIEVANCE_OFFICER.name}
          </p>
        ) : null}
        <p>
          <strong>Designation:</strong> {GRIEVANCE_OFFICER.designation}
        </p>
        <p>
          <strong>Company:</strong> {COMPANY_INFO.name} (CIN {COMPANY_INFO.cin})
        </p>
        <p>
          <strong>Registered Office:</strong> {COMPANY_INFO.registeredAddress}
        </p>
        <p>
          <strong>Website:</strong> Familiarise,{" "}
          <a
            href={COMPANY_INFO.website}
            className="font-medium underline underline-offset-4"
          >
            {COMPANY_INFO.website}
          </a>
        </p>
        <p>
          <strong>Email:</strong>{" "}
          <a
            href={getMailtoLink(GRIEVANCE_OFFICER.email)}
            className="font-medium underline underline-offset-4"
          >
            {GRIEVANCE_OFFICER.email}
          </a>
        </p>
        {contactNumberRows(GRIEVANCE_OFFICER).map((row) => (
          <p key={row.label}>
            <strong>{row.label}:</strong>{" "}
            <a
              href={getTelLink(row.value)}
              className="font-medium underline underline-offset-4"
            >
              {row.value}
            </a>
          </p>
        ))}
        <p>
          <strong>Jurisdiction:</strong> {COMPANY_INFO.jurisdiction}
        </p>
        <p>
          <strong>Acknowledgement SLA:</strong> {GRIEVANCE_OFFICER.ackPromise}
        </p>
        <p>
          <strong>Resolution SLA:</strong> {GRIEVANCE_OFFICER.resolutionPromise}
        </p>
      </div>

      <div className="flex flex-wrap gap-3">
        <Link
          data-button
          href="/dashboard/go?to=support"
          className={cn(PRIMARY, "w-full sm:w-auto")}
        >
          File Grievance in Dashboard
        </Link>
        <Link
          data-button
          href="/contactus?category=grievance"
          className={cn(OUTLINE, "w-full sm:w-auto")}
        >
          File via Public Grievance Form
        </Link>
      </div>

      <h2>1. Statutory Timelines &amp; Case Tracking</h2>
      <p>
        Every support case and formal complaint opened on {COMPANY_INFO.name}{" "}
        receives a unique tracking reference {"("}
        <code>FAM-YYYY-NNNNNN</code> for support cases and{" "}
        <code>RPT-XXXXXXXX</code> for content, review and product
        {" reports)"} so you can monitor progress end to end. Any other message
        sent through the contact form gets a reference such as{" "}
        <code>MSG-XXXXXXXX</code> to quote when you write to us again.
      </p>
      <ul>
        <li>
          <strong>
            Information Technology (Intermediary Guidelines) Rules, 2021 — Rule
            3(2):
          </strong>{" "}
          Complaints are acknowledged{" "}
          <strong>{GRIEVANCE_OFFICER.ackPromise}</strong> and resolved{" "}
          <strong>{GRIEVANCE_OFFICER.resolutionPromise}</strong> from receipt.
        </li>
        <li>
          <strong>
            Consumer Protection (E-Commerce) Rules, 2020, as amended in 2026 —
            Rule 4(4)–4(5):
          </strong>{" "}
          We acknowledge your complaint within 48 hours with a trackable case
          reference, give you a copy of it as we recorded it, and redress it
          within one month. Those are the legal limits; {COMPANY_INFO.name}{" "}
          applies our stricter acknowledgement{" "}
          <strong>({GRIEVANCE_OFFICER.ackPromise})</strong> and resolution{" "}
          <strong>({GRIEVANCE_OFFICER.resolutionPromise})</strong> standard
          across all consumer grievances.
        </li>
        <li>
          {/* counsel: confirm the 36-hour and 2-hour removal timelines against the IT Rules as amended in 2026. */}
          <strong>Content removal requests:</strong> Complaints asking us to
          remove unlawful content are resolved within{" "}
          <strong>{DEADLINE_HOURS.CONTENT_REMOVAL} hours</strong>. Complaints
          about intimate or sexual images of a person, or about impersonation,
          are acted on within{" "}
          <strong>{DEADLINE_HOURS.INTIMATE_CONTENT} hours</strong>.
        </li>
        <li>
          <strong>
            Digital Personal Data Protection Act, 2023 — Section 13:
          </strong>{" "}
          Personal data access, correction, consent withdrawal, and erasure
          requests are handled through the Grievance Officer under the same
          tracking framework.
        </li>
      </ul>

      <h2>2. External Appellate &amp; Statutory Forums</h2>
      <ul>
        <li>
          <strong>Grievance Appellate Committee (IT Rules Rule 3A):</strong> If
          you are aggrieved by a decision of the Grievance Officer or do not
          receive a timely resolution, you may prefer an appeal within{" "}
          <strong>30 days</strong> on the official portal:{" "}
          <a
            href="https://gac.gov.in"
            target="_blank"
            rel="noreferrer"
            className="underline underline-offset-4"
          >
            https://gac.gov.in
          </a>
          {"."}
        </li>
        <li>
          <strong>National Consumer Helpline (CCPA):</strong> Consumer
          protection complaints may also be registered at{" "}
          <a
            href="https://consumerhelpline.gov.in"
            target="_blank"
            rel="noreferrer"
            className="underline underline-offset-4"
          >
            https://consumerhelpline.gov.in
          </a>
          {"."}
        </li>
        <li>
          <strong>Data Protection Board of India:</strong> Unresolved data
          protection complaints may be referred to the Data Protection Board of
          India under Section 13(3) of the DPDP Act, 2023.
        </li>
      </ul>

      <p>{ANTI_SCAM_NOTICE}</p>
    </PolicyPage>
  );
}
