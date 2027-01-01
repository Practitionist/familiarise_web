import type { ReactNode } from "react";
import { COMPANY_INFO, CUSTOMER_CARE } from "@/lib/company";
import { POLICY_BOX } from "./_policy/styles";
import { contactNumberRows, getMailtoLink, getTelLink } from "./constants";

const LINK_CLASS =
  "font-medium text-foreground underline underline-offset-4 hover:no-underline";

/** The legal-entity block shared by the policy pages; rows without a value are omitted. */
export function CompanyDetails({
  children,
}: Readonly<{ children?: ReactNode }>) {
  return (
    <div className={POLICY_BOX}>
      <p>
        <strong>Company Name:</strong> {COMPANY_INFO.name}
      </p>
      <p>
        <strong>CIN:</strong> {COMPANY_INFO.cin}
      </p>
      <p>
        <strong>Registered Office:</strong> {COMPANY_INFO.registeredAddress}
      </p>
      <p>
        <strong>Email:</strong>{" "}
        <a href={getMailtoLink()} className={LINK_CLASS}>
          {COMPANY_INFO.email}
        </a>
      </p>
      {contactNumberRows(CUSTOMER_CARE).map((row) => (
        <p key={row.label}>
          <strong>{row.label}:</strong>{" "}
          <a href={getTelLink(row.value)} className={LINK_CLASS}>
            {row.value}
          </a>
        </p>
      ))}
      {children}
    </div>
  );
}
