import type { Metadata } from "next";

import EnterprisePageLayout from "../_components/EnterprisePageLayout";
import { enterpriseClosing, enterpriseHero } from "../_components/page-data";
import {
  EnterpriseAlternatingRows,
  EnterpriseFaqs,
} from "../_components/EnterpriseSections";
import {
  orgBillingNotice,
  orgBillingOpen,
} from "@/lib/enterprise/availability";

export const metadata: Metadata = {
  title: "Security and compliance | Familiarise for business",
  description:
    "How Familiarise handles organisation access, sign-in, consent, billing records and recordings, for Indian organisations on INR.",
};

const FAQS = [
  {
    question: "Do you support single sign-on?",
    answer:
      "Yes, over OpenID Connect (OIDC), once your email domain is verified. The setup steps are in our help centre, and our team helps with the first connection.",
  },
  {
    question: "How long are session recordings kept?",
    answer:
      "Recording is off unless the plan turns it on. Recordings are kept for 90 days for one-to-one and mentorship sessions and 365 days for webinars and classes, then deleted. An organisation can set a shorter period. Hosts record only after a consent step.",
  },
  {
    question: "How do you handle personal data requests?",
    answer:
      "Members can withdraw consent and request deletion of their data from their account, and our grievance process is published. Deletion is subject to the records we must keep for tax and payments.",
  },
  {
    question: "Can we send a security questionnaire?",
    answer:
      "Yes. Send it with your demo request and our team will respond. We do not currently publish third-party security certifications on this page.",
  },
];

export default function EnterpriseSecurityPage() {
  return (
    <EnterprisePageLayout
      hero={enterpriseHero({
        eyebrow: "For business · Security",
        titleLead: "Control who gets in,",
        titleAccent: "and what is kept.",
        subtitle:
          "Organisation access by invitation or single sign-on, with roles, consent before recording, and records finance can audit.",
        secondaryCta: {
          label: "How funding works",
          href: "/enterprise/funding",
        },
        assurances: [
          "Invitation or SSO membership",
          "Consent before recording",
          orgBillingOpen ? "GST-compliant invoices" : "Role-based access",
        ],
        card: {
          title: "What your security team can check",
          items: [
            "Verified organisation email domain for single sign-on and invoicing.",
            "Roles for owners, managers, learners and experts.",
            "Recording retention windows by session type.",
            "Published terms, privacy policy and grievance process.",
          ],
          footnote: "Ask for anything else in the demo or your questionnaire.",
        },
      })}
      faqsJsonLd={FAQS}
      notice={orgBillingNotice}
      closing={enterpriseClosing({
        title: "Running a security review?",
        description:
          "Send your questionnaire with a demo request and we will answer it.",
        secondaryCta: { label: "Read the privacy policy", href: "/privacy" },
      })}
    >
      <EnterpriseAlternatingRows
        eyebrow="What we do"
        title="Access, consent and records"
        intro="Each of these is how the product works today."
        rows={[
          {
            icon: "shield",
            title: "Access by invitation, SSO and role",
            description:
              "Members join an organisation by invitation, or through single sign-on if it is turned on. Owners, managers, learners and experts each see only what their role allows, and organisation actions are recorded in an audit log.",
          },
          {
            icon: "building",
            title: "Verified email domain",
            description:
              "Single sign-on and invoice funding need a verified email domain, and so does an organisation with more than five members.",
          },
          {
            icon: "users",
            title: "Single sign-on",
            description:
              "Organisations with a verified domain can connect single sign-on over OpenID Connect.",
          },
          {
            icon: "fileCheck",
            title: "Records finance can audit",
            description: orgBillingOpen
              ? "GST-compliant invoices, purchase-order checks and a ledger behind every payment."
              : "A ledger behind every payment. Organisation invoices open with organisation billing.",
          },
        ]}
      />

      <EnterpriseFaqs
        eyebrow="Questions"
        title="Security FAQs"
        intro="What IT and procurement teams ask first."
        items={FAQS}
      />
    </EnterprisePageLayout>
  );
}
