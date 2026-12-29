import { DARK_PATTERN_AUDIT, isDarkPatternAuditSigned } from "@/lib/company";

export interface Policy {
  href: string;
  label: string;
}

const POLICIES: readonly Policy[] = [
  { href: "/terms", label: "Terms & Conditions" },
  { href: "/privacy", label: "Privacy Policy" },
  { href: "/refund", label: "Cancellation & Refund Policy" },
  { href: "/reviews-policy", label: "How Reviews & Ratings Work" },
  { href: "/how-we-rank", label: "How We Rank Experts & Programs" },
  { href: "/grievance", label: "Grievance Redressal" },
];

/** The menu of policies; the certificate is listed only once the audit is signed. */
export function policyMenu(): readonly Policy[] {
  return isDarkPatternAuditSigned(DARK_PATTERN_AUDIT)
    ? [
        ...POLICIES,
        {
          href: "/compliance-certificate",
          label: "Dark-Pattern Compliance Certificate",
        },
      ]
    : POLICIES;
}
