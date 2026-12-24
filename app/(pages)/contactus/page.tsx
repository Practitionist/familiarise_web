import type { Metadata } from "next";
import { Suspense } from "react";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  CardDescription,
} from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import { Building2, Mail, Phone, Clock, MessageSquare } from "lucide-react";
import { ContactForm } from "./ContactForm";
import {
  COMPANY_INFO,
  CUSTOMER_CARE,
  DARK_PATTERN_AUDIT,
  isDarkPatternAuditSigned,
} from "@/lib/company";
import {
  ACK_PROMISE_COPY,
  ANTI_SCAM_NOTICE,
  PAGE_META,
  BUSINESS_HOURS,
  SUPPORT_LINKS,
  contactNumberRows,
  getMailtoLink,
  getTelLink,
} from "../constants";

export const metadata: Metadata = {
  title: `${PAGE_META.contact.title} | Familiarise`,
  description: PAGE_META.contact.description,
};

const HELP_LINKS = [
  ...SUPPORT_LINKS,
  ...(isDarkPatternAuditSigned(DARK_PATTERN_AUDIT)
    ? [
        {
          href: "/compliance-certificate",
          label: "Dark-Pattern Compliance Certificate",
        },
      ]
    : []),
];

export default function ContactUsPage() {
  return (
    <section className="w-full">
      <div className="container mx-auto px-4 sm:px-6 lg:px-8 py-8">
        {/* Hero Section */}
        <div className="text-center mb-12">
          <div className="flex justify-center mb-4">
            <MessageSquare className="h-16 w-16 text-foreground" />
          </div>
          <h1 className="text-fluid-4xl md:text-fluid-5xl font-bold tracking-tight mb-4">
            {PAGE_META.contact.title}
          </h1>
          <p className="text-fluid-lg text-muted-foreground max-w-3xl mx-auto">
            {PAGE_META.contact.description}
          </p>
        </div>

        <div className="max-w-6xl mx-auto grid md:grid-cols-2 gap-8">
          {/* Contact Information */}
          <div className="space-y-6">
            <Card className="shadow-elevation-1">
              <CardHeader>
                <CardTitle className="text-fluid-2xl">Get in Touch</CardTitle>
                <CardDescription>
                  Our team is available to assist you with any inquiries
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-6">
                {/* Legal entity */}
                <div className="flex items-start gap-4">
                  <div className="flex-shrink-0 w-10 h-10 rounded-full bg-muted flex items-center justify-center">
                    <Building2 className="h-5 w-5 text-foreground" />
                  </div>
                  <div>
                    <h3 className="font-semibold mb-1">Registered Office</h3>
                    <p className="text-sm text-muted-foreground">
                      <span className="font-medium text-foreground">
                        {COMPANY_INFO.name}
                      </span>
                      <br />
                      {COMPANY_INFO.registeredAddress}
                      <br />
                      CIN: {COMPANY_INFO.cin}
                    </p>
                  </div>
                </div>

                <Separator />

                {/* Email */}
                <div className="flex items-start gap-4">
                  <div className="flex-shrink-0 w-10 h-10 rounded-full bg-muted flex items-center justify-center">
                    <Mail className="h-5 w-5 text-foreground" />
                  </div>
                  <div>
                    <h3 className="font-semibold mb-1">Email</h3>
                    <p className="text-sm text-muted-foreground">
                      Support and general inquiries:{" "}
                      <a
                        href={getMailtoLink()}
                        className="font-medium text-foreground underline underline-offset-4 hover:no-underline"
                      >
                        {COMPANY_INFO.email}
                      </a>
                    </p>
                  </div>
                </div>

                {contactNumberRows(CUSTOMER_CARE).length > 0 ? (
                  <>
                    <Separator />

                    {/* Phone */}
                    <div className="flex items-start gap-4">
                      <div className="flex-shrink-0 w-10 h-10 rounded-full bg-muted flex items-center justify-center">
                        <Phone className="h-5 w-5 text-foreground" />
                      </div>
                      <div>
                        <h3 className="font-semibold mb-1">Phone</h3>
                        {contactNumberRows(CUSTOMER_CARE).map((row) => (
                          <p
                            key={row.label}
                            className="text-sm text-muted-foreground"
                          >
                            {row.label}:{" "}
                            <a
                              href={getTelLink(row.value)}
                              className="font-medium text-foreground underline underline-offset-4 hover:no-underline"
                            >
                              {row.value}
                            </a>
                          </p>
                        ))}
                        <p className="text-xs text-muted-foreground mt-1">
                          (Available during business hours)
                        </p>
                      </div>
                    </div>
                  </>
                ) : null}

                <Separator />

                {/* Business Hours */}
                <div className="flex items-start gap-4">
                  <div className="flex-shrink-0 w-10 h-10 rounded-full bg-muted flex items-center justify-center">
                    <Clock className="h-5 w-5 text-foreground" />
                  </div>
                  <div>
                    <h3 className="font-semibold mb-1">Business Hours</h3>
                    <p className="text-sm text-muted-foreground">
                      {BUSINESS_HOURS.weekdays}
                      <br />
                      {BUSINESS_HOURS.saturday}
                      <br />
                      {BUSINESS_HOURS.sunday}
                    </p>
                  </div>
                </div>
              </CardContent>
            </Card>

            {/* Support Information */}
            <Card className="shadow-elevation-1">
              <CardHeader>
                <CardTitle>Support Resources</CardTitle>
              </CardHeader>
              <CardContent className="space-y-3">
                <p className="text-sm text-muted-foreground">
                  Before contacting us, you may find answers to your questions
                  in our help resources:
                </p>
                <ul className="space-y-2">
                  {HELP_LINKS.map((link) => (
                    <li key={link.href} className="text-sm">
                      <a
                        href={link.href}
                        className="font-medium text-foreground underline underline-offset-4 hover:no-underline"
                      >
                        • {link.label}
                      </a>
                    </li>
                  ))}
                </ul>
              </CardContent>
            </Card>
          </div>

          {/* Contact Form */}
          <Card className="shadow-elevation-1">
            <CardHeader>
              <CardTitle className="text-fluid-2xl">
                Send us a Message
              </CardTitle>
              <CardDescription>
                Fill out the form below and we'll get back to you as soon as
                possible
              </CardDescription>
            </CardHeader>
            <CardContent>
              {/* Suspense boundary: ContactForm reads ?category= for
                  deep-links from /support articles. */}
              <Suspense>
                <ContactForm />
              </Suspense>
            </CardContent>
          </Card>
        </div>

        {/* Additional Information */}
        <div className="max-w-6xl mx-auto mt-8">
          <Card className="shadow-elevation-1">
            <CardContent className="p-6">
              <div className="grid md:grid-cols-3 gap-6 text-center">
                <div>
                  <h3 className="font-semibold mb-2">Quick Response</h3>
                  <p className="text-sm text-muted-foreground">
                    We acknowledge all inquiries {ACK_PROMISE_COPY}
                  </p>
                </div>
                <div>
                  <h3 className="font-semibold mb-2">Professional Support</h3>
                  <p className="text-sm text-muted-foreground">
                    {ANTI_SCAM_NOTICE}
                  </p>
                </div>
                <div>
                  <h3 className="font-semibold mb-2">Payment &amp; Refunds</h3>
                  <p className="text-sm text-muted-foreground">
                    Report failed debits or refund issues promptly with your
                    booking reference for priority reconciliation.
                  </p>
                </div>
              </div>
            </CardContent>
          </Card>
        </div>
      </div>
    </section>
  );
}
