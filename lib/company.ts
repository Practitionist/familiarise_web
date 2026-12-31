/**
 * The registered office of the legal entity, split the way the e-invoice
 * (IRP) schema wants it. `stateCode` is the numeric GST state code.
 */
export const REGISTERED_OFFICE = {
  line1: "T 3 Fl 701, M3M Merlin, Main Gujjar Rd Sec 67",
  city: "Gurgaon",
  district: "Gurgaon",
  pincode: "122018",
  state: "Haryana",
  stateCode: "06",
} as const;

// familiarisenow.com has no inbound mail; switching later means changing this one constant.
/** The one live mailbox: support, contact, billing, grievance and compliance alerts. */
export const SUPPORT_EMAIL = "connect@practitionist.com";

/**
 * One published contact point. The e-commerce rules require an email, a landline
 * and a mobile number for customer care and for the grievance officer; an empty
 * value is omitted from every page that prints it.
 */
export interface ContactPoint {
  email: string;
  landline: string;
  mobile: string;
}

export interface GrievanceOfficerContact extends ContactPoint {
  name: string;
  designation: string;
}

/** Customer care's published contact point. Landline and mobile are empty until supplied. */
export const CUSTOMER_CARE: ContactPoint = {
  email: SUPPORT_EMAIL,
  landline: "",
  mobile: "",
};

/** The named grievance officer. Name, landline and mobile are empty until the officer is appointed. */
export const GRIEVANCE_OFFICER_CONTACT: GrievanceOfficerContact = {
  name: "",
  designation: "Grievance & Nodal Compliance Officer",
  email: SUPPORT_EMAIL,
  landline: "",
  mobile: "",
};

/**
 * The legal entity behind Familiarise: the public pages, the footer, and the
 * supplier on tax invoices, credit notes and IRP payloads all read it here.
 */
export const COMPANY_INFO = {
  name: "Practitionist (OPC) Private Limited",
  cin: "U62012HR2026OPC146217",
  registeredAddress: `${REGISTERED_OFFICE.line1}, ${REGISTERED_OFFICE.city}, ${REGISTERED_OFFICE.district} - ${REGISTERED_OFFICE.pincode}, ${REGISTERED_OFFICE.state}, India`,
  website: "https://familiarisenow.com",
  email: SUPPORT_EMAIL,
  jurisdiction: "Haryana, India",
} as const;

/** The signed record behind /compliance-certificate. Dates are ISO `YYYY-MM-DD`. */
export interface DarkPatternAudit {
  signatoryName: string;
  signatoryDesignation: string;
  signedOn: string;
  periodFrom: string;
  periodTo: string;
  nextDueOn: string;
  /** One or two plain sentences on what was found and what is still open at signing. */
  outcomeSummary: string;
}

/**
 * Empty until the director signs the annual dark-pattern self-audit
 * (docs/compliance/06-dark-pattern-self-audit.md). Filling every field publishes the
 * certificate page and its links.
 */
export const DARK_PATTERN_AUDIT: DarkPatternAudit = {
  signatoryName: "",
  signatoryDesignation: "",
  signedOn: "",
  periodFrom: "",
  periodTo: "",
  nextDueOn: "",
  outcomeSummary: "",
};

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** The certificate is public only once a named signatory with a designation has signed, and every date and the outcome are filled. */
export function isDarkPatternAuditSigned(audit: DarkPatternAudit): boolean {
  return (
    [
      audit.signatoryName,
      audit.signatoryDesignation,
      audit.outcomeSummary,
    ].every((field) => field.trim() !== "") &&
    [audit.signedOn, audit.periodFrom, audit.periodTo, audit.nextDueOn].every(
      (field) => ISO_DATE.test(field),
    )
  );
}

/** Where /contactus inquiries are delivered. */
export const CONTACT_INBOX_ADDRESS = SUPPORT_EMAIL;
/** Supplier contact printed on tax invoices and credit notes. */
export const BILLING_EMAIL = SUPPORT_EMAIL;
/** Recipient of the data-breach and MSME deadline alerts, besides the admins. */
export const COMPLIANCE_ALERT_EMAIL = SUPPORT_EMAIL;
/** Postal line for email footers and newsletter compliance. */
export const COMPANY_POSTAL_ADDRESS = COMPANY_INFO.registeredAddress;

/** Resend sending domains: transactional and newsletter reputations stay apart. */
export const EMAIL_TRANSACTIONAL_DOMAIN = "mail.familiarisenow.com";
export const EMAIL_NEWSLETTER_DOMAIN = "news.familiarisenow.com";

/** Series prefix of consumer invoice and credit-note numbers; Rule 46 caps the whole number at 16 characters. */
export const PLATFORM_INVOICE_PREFIX = "FAM";
