import type { Metadata } from "next";

import { TextLink } from "@/components/marketing/CtaLink";
import { Stage } from "@/components/marketing/Hero";
import { Section } from "@/components/marketing/Section";
import { orgBillingOpen } from "@/lib/enterprise/availability";

import { BusinessPage, Rows } from "../_components/business";
import { WhoSees } from "./_components/WhoSees";

export const metadata: Metadata = {
  alternates: { canonical: "/enterprise/security" },
  title: "Security and Privacy | Familiarise for Business",
  description:
    "Who can get into your organisation, what each role can see, and how long recordings are kept.",
};

const HOW = [
  {
    title: "Joining",
    text: "People join by email invitation, or through single sign-on if you turn it on. Each role sees only what it allows, and organisation actions go into an activity log. An organisation with more than five members needs a verified email domain.",
  },
  {
    title: "Single sign-on",
    text: "Over OpenID Connect (OIDC), on a verified email domain. You add the connection and our staff approve it before it can be used. The setup steps are in our help centre, and we help with the first one.",
  },
  {
    title: "Recording and how long it’s kept",
    text: "Recording is off by default, and a one-to-one isn’t recorded unless both people agree. For classes and webinars it’s up to the host. One-to-one recordings are deleted 90 days after the session, mentorship recordings 90 days after the mentorship ends, and webinar and class recordings 365 days after the last session. An organisation can set a shorter period.",
  },
  {
    title: "Records",
    text: orgBillingOpen
      ? "A ledger behind every payment, GST invoices and purchase-order checks, so finance can audit them. Paying by invoice needs a verified email domain."
      : "A ledger behind every payment. Company invoices open with company billing.",
  },
];

const FAQS = [
  {
    question: "Do you support single sign-on?",
    answer:
      "Yes, over OpenID Connect (OIDC), once your email domain is verified and our staff have approved the connection. The setup steps are in our help centre.",
  },
  {
    question: "How long are session recordings kept?",
    answer:
      "90 days for one-to-one and mentorship recordings, and 365 days for webinars and classes, then they’re deleted. An organisation can set a shorter period. Hosts can record only after a consent step.",
  },
  {
    question: "How do you handle personal data requests?",
    answer:
      "Members can withdraw consent and ask for their data to be deleted from their account, and our grievance process is published. Some records have to be kept for tax and payments.",
  },
  {
    question: "Can we send a security questionnaire?",
    answer:
      "Yes. Send it with your request and our team will reply. We don’t currently publish third-party security certifications on this page.",
  },
];

export default function EnterpriseSecurityPage() {
  return (
    <BusinessPage
      title="Know who gets in, and what is kept."
      subtitle="People come in by invitation or single sign-on. Each role sees what it needs, and nobody is recorded without saying yes."
      faqs={FAQS}
      closing={{
        title: "Running a security review?",
        description:
          "Send us your questionnaire with your request and we’ll answer it.",
      }}
    >
      <Stage caption="For a one-to-one booked under your organisation. This shows your organisation and the expert, not Familiarise’s own staff.">
        <WhoSees />
      </Stage>
      <Section title="How it works">
        <Rows items={HOW} />
        <p className="mt-8 flex flex-wrap gap-x-8 gap-y-3">
          <TextLink
            cta={{ label: "Read the privacy policy", href: "/privacy" }}
          />
          <TextLink
            cta={{ label: "Our grievance process", href: "/grievance" }}
          />
        </p>
      </Section>
    </BusinessPage>
  );
}
