import type { Metadata } from "next";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import { RefreshCw } from "lucide-react";
import Link from "next/link";
import { CompanyDetails } from "../CompanyDetails";
import { COMPANY_INFO } from "@/lib/company";
import { isPlatformGstRegistered } from "@/lib/pdf/supplier";
import { PAGE_META, POLICY_DATES, getMailtoLink } from "../constants";
import {
  REFUND_POLICY_COPY,
  REFUND_TIMING_BY_RAIL,
} from "@/lib/payments/operations/refund-policy-copy";

// The GST example follows PLATFORM_GSTIN; hourly regeneration picks up a registration.
export const revalidate = 3600;

export const metadata: Metadata = {
  title: `${PAGE_META.refund.title} | Familiarise`,
  description: PAGE_META.refund.description,
};

export default function RefundPolicyPage() {
  const gstRegistered = isPlatformGstRegistered();
  return (
    <section className="w-full">
      <div className="container mx-auto px-4 sm:px-6 lg:px-8 py-8">
        {/* Hero Section */}
        <div className="text-center mb-12">
          <div className="flex justify-center mb-4">
            <RefreshCw className="h-16 w-16 text-foreground" />
          </div>
          <h1 className="text-fluid-4xl md:text-fluid-5xl font-bold tracking-tight mb-4">
            {PAGE_META.refund.title}
          </h1>
          <p className="text-muted-foreground max-w-3xl mx-auto">
            {PAGE_META.refund.description}
          </p>
        </div>

        <div className="max-w-3xl mx-auto">
          <Card className="shadow-elevation-1">
            <CardHeader>
              <CardTitle className="text-fluid-2xl">
                Cancellation & Refund Policy
              </CardTitle>
              <p className="text-sm text-muted-foreground">
                Last Updated: {POLICY_DATES.refundLastUpdated}
              </p>
            </CardHeader>
            <CardContent className="prose prose-slate max-w-none">
              <h2 className="text-2xl font-semibold mt-6 mb-4">
                1. Introduction
              </h2>
              <p>
                At Familiarise ("{COMPANY_INFO.name}"), we understand that
                circumstances change and plans may need to be adjusted. This
                Cancellation & Refund Policy outlines the terms and conditions
                for cancellations and refunds for all services offered on our
                platform.
              </p>
              <p>
                By booking any service on our platform, you agree to this
                policy. Please read it carefully before making a booking or
                purchase.
              </p>

              <Separator className="my-6" />

              <h2 className="text-2xl font-semibold mt-6 mb-4">
                2. General Cancellation Policy
              </h2>
              <p>
                Our cancellation and refund policies vary depending on the type
                of service you have booked. We strive to be fair to both
                students and consultants while maintaining the integrity of
                scheduled services.
              </p>
              <div className="bg-muted border border-border p-4 rounded-lg mt-4">
                <p className="text-sm">
                  <strong>Important:</strong> All cancellation requests must be
                  submitted through the platform. Cancellations made outside the
                  platform or via direct communication with the consultant will
                  not be eligible for refunds.
                </p>
              </div>

              <Separator className="my-6" />

              <h2 className="text-2xl font-semibold mt-6 mb-4">
                3. Service-Specific Cancellation Policies
              </h2>

              <h3 className="text-xl font-semibold mt-4 mb-2">
                3.1 One-on-One Consultations
              </h3>
              <div className="space-y-3">
                <div>
                  <p>
                    <strong>Cancellation by Student:</strong>
                  </p>
                  <ul>
                    {REFUND_POLICY_COPY.consultationTiers.map((line) => (
                      <li key={line}>{line}</li>
                    ))}
                    <li>{REFUND_POLICY_COPY.noticeRule}</li>
                    <li>{REFUND_POLICY_COPY.freezeRule}</li>
                    <li>
                      <strong>No-show:</strong> No refund. If you weren&apos;t
                      able to join, use the support link on the appointment and
                      our team can review it.
                    </li>
                  </ul>
                  <p className="text-sm text-muted-foreground">
                    {REFUND_POLICY_COPY.orgLadder}
                  </p>
                </div>
                <div>
                  <p>
                    <strong>Cancellation by Consultant:</strong>
                  </p>
                  <ul>
                    <li>
                      {REFUND_POLICY_COPY.expertCancel} This includes a host
                      no-show.
                    </li>
                  </ul>
                </div>
                <div>
                  <p>
                    <strong>Rescheduling:</strong>
                  </p>
                  <ul>
                    <li>{REFUND_POLICY_COPY.reschedules}</li>
                  </ul>
                </div>
              </div>

              <h3 className="text-xl font-semibold mt-4 mb-2">
                3.2 Live Interactive Classes
              </h3>
              <div className="space-y-3">
                <ul>
                  <li>
                    <strong>Before the first session:</strong>{" "}
                    {REFUND_POLICY_COPY.eventWindow}
                  </li>
                  <li>
                    <strong>After the class has started:</strong>{" "}
                    {REFUND_POLICY_COPY.classSeries}
                  </li>
                  <li>
                    Missed sessions due to student absence are not refundable
                  </li>
                  <li>
                    <strong>Cancellation by the host:</strong>{" "}
                    {REFUND_POLICY_COPY.hostCancelEvent}
                  </li>
                </ul>
              </div>

              <h3 className="text-xl font-semibold mt-4 mb-2">
                3.3 Webinars &amp; Workshops
              </h3>
              <div className="space-y-3">
                <ul>
                  <li>
                    <strong>Cancellation by Student:</strong>{" "}
                    {REFUND_POLICY_COPY.eventWindow}
                  </li>
                  <li>
                    <strong>No-show:</strong> No refund. If you weren&apos;t
                    able to join, use the support link on the appointment and
                    our team can review it.
                  </li>
                  <li>
                    <strong>Event cancellation by the organiser:</strong>{" "}
                    {REFUND_POLICY_COPY.hostCancelEvent}
                  </li>
                </ul>
              </div>

              <h3 className="text-xl font-semibold mt-4 mb-2">
                3.4 Subscription Plans
              </h3>
              <div className="space-y-3">
                <ul>
                  <li>{REFUND_POLICY_COPY.subscription}</li>
                  <li>{REFUND_POLICY_COPY.freezeRule}</li>
                  <li>{REFUND_POLICY_COPY.subscriptionExpertCancel}</li>
                </ul>
              </div>

              <h3 className="text-xl font-semibold mt-4 mb-2">
                3.5 Voided Sessions and Missed-Session Remedies
              </h3>
              {/* #1569 B2: the owner-decided void rule (D1) and remedy (D4,
                  D6, D7), stated once here instead of the per-shape "flags
                  it after ~2 hours, consultations only" language this section
                  replaced. Credits are not offered; every remedy below is a
                  cash refund. */}
              <div className="space-y-3">
                <div>
                  <p>
                    <strong>When a session is voided:</strong>
                  </p>
                  <ul>
                    <li>
                      A session is voided when the host is absent, with no
                      collaborator or co-presenter present in their place, for
                      at least 15 minutes of the booked time, or for half of it
                      on sessions shorter than 30 minutes. A learner arriving
                      late does not void a session.
                    </li>
                  </ul>
                </div>
                <div>
                  <p>
                    <strong>Remedy by service type:</strong>
                  </p>
                  <ul>
                    <li>
                      One-on-one consultation: a host no-show or a session cut
                      short by the host is refunded in full, automatically, for
                      the amount you paid (see Section 6). We confirm what we
                      recorded after a 48-hour window from our record of the
                      session, or sooner if you confirm it; the notice we send
                      you gives the date that window closes. A host no-show is
                      then cancelled and refunded. A session cut short is
                      refunded 14 days after that.
                    </li>
                    <li>
                      Either side can report a problem with the record inside
                      that window. If the call record is incomplete, or the
                      other side tells us otherwise, our team checks it before
                      anything is applied.
                    </li>
                    <li>
                      Live classes: a voided session is offered as a free
                      make-up within 14 days. If you can&apos;t make it, ask for
                      the refund yourself: once a make-up is scheduled, choose
                      &quot;Can&apos;t make it — refund this session&quot; on
                      your booking before the make-up starts, and that session
                      is refunded. If you don&apos;t ask and the make-up goes
                      ahead, that session is not refunded, even if you miss the
                      make-up. If no make-up is scheduled within 14 days, that
                      session is refunded automatically.
                    </li>
                    <li>
                      Webinars: a webinar has no make-up. A voided webinar
                      session is refunded automatically 14 days after we confirm
                      what we recorded.
                    </li>
                    <li>
                      Subscription plans: a voided session returns to your
                      plan&apos;s allowance so you can use it later. Any voided
                      session still unused when your plan or billing cycle ends
                      is refunded automatically.
                    </li>
                  </ul>
                </div>
                <div>
                  <p>
                    <strong>Learner no-show:</strong>
                  </p>
                  <ul>
                    <li>
                      A learner no-show is not refunded. We tell you what we
                      recorded and give you 48 hours from our record to report
                      it if you were there or couldn&apos;t get in, with a link
                      to the session recording when your plan records sessions
                      and a recording exists. Our support team can review and
                      correct the outcome if it was recorded incorrectly.
                    </li>
                  </ul>
                </div>
              </div>

              <Separator className="my-6" />

              <h2 className="text-2xl font-semibold mt-6 mb-4">
                4. Refund Eligibility and Conditions
              </h2>

              <h3 className="text-xl font-semibold mt-4 mb-2">
                4.1 Eligible for Refund
              </h3>
              <ul>
                <li>
                  Cancellations made within the allowed timeframe as per service
                  type
                </li>
                <li>
                  Consultant cancels or fails to attend the scheduled session
                </li>
                <li>
                  A session is voided under the rule in 3.5 and its remedy there
                  is a refund: you ask for the refund before a class&apos;s
                  make-up starts, or no class make-up is scheduled within 14
                  days (a make-up you simply miss is not refunded), or a webinar
                  session is voided (a webinar has no make-up)
                </li>
                <li>
                  Technical issues on our platform prevent service delivery
                  (verified by our team)
                </li>
                <li>
                  Service quality does not match the description (subject to
                  review)
                </li>
                <li>Duplicate or erroneous charges</li>
                <li>
                  You are removed from a webinar or class and support overturns
                  the removal (whatever is still unrefunded on your seat), or
                  does not decide it within 72 hours (the sessions that had not
                  been delivered when you were removed); see Terms 6.4
                </li>
              </ul>

              <h3 className="text-xl font-semibold mt-4 mb-2">
                4.2 Not Eligible for Refund
              </h3>
              <ul>
                <li>Late cancellations outside the allowed timeframe</li>
                <li>No-shows or missed sessions by students</li>
                <li>
                  A seat whose removal for conduct support upholds, unless
                  support decides a partial refund (see Terms 6.4)
                </li>
                <li>
                  Technical issues on the student's side (internet, device,
                  etc.)
                </li>
                <li>Change of mind after attending sessions</li>
                <li>
                  Dissatisfaction with service after consuming majority of
                  purchased sessions
                </li>
              </ul>

              <Separator className="my-6" />

              <h2 className="text-2xl font-semibold mt-6 mb-4">
                5. Refund Process
              </h2>

              <h3 className="text-xl font-semibold mt-4 mb-2">
                5.1 How to Request a Refund
              </h3>
              <ol>
                <li>Log in to your Familiarise account</li>
                <li>Navigate to "My Bookings" or "My Subscriptions"</li>
                <li>Select the booking you wish to cancel</li>
                <li>Click "Request Cancellation" or "Request Refund"</li>
                <li>
                  Provide a reason for cancellation (optional but helpful)
                </li>
                <li>Submit your request</li>
              </ol>
              <p className="mt-3">
                Alternatively, you can contact our support team at{" "}
                <a
                  href={getMailtoLink()}
                  className="font-medium text-foreground underline underline-offset-4 hover:no-underline"
                >
                  {COMPANY_INFO.email}
                </a>{" "}
                with:
              </p>
              <ul>
                <li>Your booking ID or subscription ID</li>
                <li>Reason for cancellation/refund request</li>
                <li>Any supporting documentation (if applicable)</li>
              </ul>

              <h3 className="text-xl font-semibold mt-4 mb-2">
                5.2 Refund Processing Time
              </h3>
              <p>
                A cancellation you make on the platform is refunded as soon as
                it is confirmed. How long the money takes to reach you depends
                on how the booking was paid:
              </p>
              <ul>
                <li>
                  <strong>Card or UPI:</strong> {REFUND_TIMING_BY_RAIL.GATEWAY}{" "}
                  Your bank may take a little longer.
                </li>
                <li>
                  <strong>Referral credits:</strong>{" "}
                  {REFUND_TIMING_BY_RAIL.CREDITS}
                </li>
                <li>
                  <strong>Paid by your organisation:</strong>{" "}
                  {REFUND_TIMING_BY_RAIL.INTERNAL}
                </li>
                <li>
                  <strong>Requests reviewed by our team:</strong> reviewed
                  within 2-3 business days, then refunded the same way.
                </li>
              </ul>

              <h3 className="text-xl font-semibold mt-4 mb-2">
                5.3 Refund Method
              </h3>
              <ul>
                <li>
                  Refunds are processed to the original payment method used for
                  the transaction
                </li>
                <li>
                  If the original payment method is unavailable, refunds may be
                  issued as platform credits
                </li>
                <li>
                  UPI payments are refunded to the UPI ID used for payment
                </li>
                <li>Card payments are refunded to the original card</li>
                <li>
                  Net banking and wallet payments are refunded to the source
                  account/wallet
                </li>
              </ul>

              <Separator className="my-6" />

              <h2 className="text-2xl font-semibold mt-6 mb-4">
                6. Platform Commission and Fees
              </h2>
              <ul>
                <li>
                  The platform fee is paid out of the expert's share of the
                  booking and is never added to your price
                </li>
                <li>
                  Familiarise does not deduct the platform fee or the payment
                  gateway's charges from your refund
                </li>
                <li>
                  Your refund is the percentage of the amount you paid,
                  including any GST, that the cancellation terms of your booking
                  allow
                </li>
                <li>
                  The refund amount is shown before you confirm a cancellation,
                  and it is the amount you receive
                </li>
              </ul>
              <div className="bg-muted p-4 rounded-lg mt-4">
                <p className="text-sm">
                  <strong>Example:</strong>{" "}
                  {gstRegistered
                    ? "If you paid ₹1,180 for a consultation (₹1,000 plus 18% GST), a 100% refund returns ₹1,180 and a 50% refund returns ₹590."
                    : "If you paid ₹1,000 for a consultation, a 100% refund returns ₹1,000 and a 50% refund returns ₹500."}
                </p>
              </div>

              <Separator className="my-6" />

              <h2 className="text-2xl font-semibold mt-6 mb-4">
                7. Partial Refunds
              </h2>
              <p>
                Partial refunds may be issued in the following circumstances:
              </p>
              <ul>
                <li>
                  Pro-rated refunds for multi-session courses canceled mid-way
                </li>
                <li>
                  Late cancellations within specific timeframes (as outlined
                  above)
                </li>
                <li>
                  Subscription cancellations with remaining unused sessions
                </li>
                <li>
                  Service quality issues affecting only part of the booked
                  service
                </li>
              </ul>
              <p>Partial refund amounts are calculated based on:</p>
              <ul>
                <li>
                  Number of sessions attended vs. total sessions purchased
                </li>
                <li>Cancellation timing relative to the service date</li>
              </ul>

              <Separator className="my-6" />

              <h2 className="text-2xl font-semibold mt-6 mb-4">
                8. Technical Issues and Service Failures
              </h2>

              <h3 className="text-xl font-semibold mt-4 mb-2">
                8.1 Platform Technical Issues
              </h3>
              <p>
                If our platform experiences technical difficulties that prevent
                service delivery — regardless of whether the host joined — the
                session is voided. What you get depends on the service type:
              </p>
              <ul>
                <li>
                  One-on-one consultation: when we declare a platform incident,
                  you can rebook the session free within 48 hours of that
                  declaration, into a slot up to 30 days away; if you don&apos;t
                  rebook, we refund you in full automatically. For an outage we
                  have not declared, the booking is refunded in full
                  automatically 14 days after we confirm what we recorded
                </li>
                <li>
                  Class: the host can schedule a free make-up session within 14
                  days. If you can&apos;t make it, ask for the refund yourself:
                  once a make-up is scheduled, choose &quot;Can&apos;t make it —
                  refund this session&quot; on your booking before the make-up
                  starts, and that session is refunded. If you don&apos;t ask
                  and the make-up goes ahead, that session is not refunded, even
                  if you miss the make-up. If no make-up is scheduled in 14
                  days, that session is refunded automatically
                </li>
                <li>
                  Webinar: a webinar has no make-up, and each seat is refunded
                  in full, automatically. When we declare a platform incident,
                  we start the refund at once, with no 14-day wait: our next
                  settlement run after the declaration starts it. For a session
                  voided without a declared incident, we start the refund 14
                  days after we confirm the void, not before. In both cases your
                  bank then needs a few more working days to show the money (see
                  5.2)
                </li>
                <li>
                  Subscription: the session goes back in your plan, and after a
                  platform incident we declare, your plan&apos;s end date also
                  moves 7 days later. A session still unused when your plan or
                  billing cycle ends is refunded automatically
                </li>
                <li>
                  A seat counts for a voided session only if it was held before
                  that session started
                </li>
                <li>
                  Report the issue as soon as you can so our technical team can
                  verify it
                </li>
              </ul>

              <h3 className="text-xl font-semibold mt-4 mb-2">
                8.2 User-Side Technical Issues
              </h3>
              <p>
                If technical issues occur on the user's side (poor internet,
                device problems, etc.):
              </p>
              <ul>
                <li>No refund is applicable</li>
                <li>
                  Consultant may offer a partial make-up session (at their
                  discretion)
                </li>
                <li>
                  Users are responsible for ensuring their setup is compatible
                  before sessions
                </li>
              </ul>

              <Separator className="my-6" />

              <h2 className="text-2xl font-semibold mt-6 mb-4">
                9. Emergency and Exceptional Circumstances
              </h2>
              <p>
                We understand that emergencies happen. In cases of genuine
                emergency situations:
              </p>
              <ul>
                <li>Medical emergencies (documentation may be required)</li>
                <li>Family emergencies</li>
                <li>Natural disasters or force majeure events</li>
                <li>
                  Government-mandated restrictions affecting service delivery
                </li>
              </ul>
              <p>
                Please contact our support team immediately with relevant
                documentation. We will review such cases individually and may
                make exceptions to the standard policy at our discretion.
              </p>

              <Separator className="my-6" />

              <h2 className="text-2xl font-semibold mt-6 mb-4">
                10. Wrong or Unauthorised Charges
              </h2>
              <p>
                If you believe you have been incorrectly charged or notice
                unauthorized charges:
              </p>
              <ol>
                <li>
                  Contact our support team immediately at{" "}
                  <a
                    href={getMailtoLink()}
                    className="font-medium text-foreground underline underline-offset-4 hover:no-underline"
                  >
                    {COMPANY_INFO.email}
                  </a>
                </li>
                <li>Provide details of the charge, with the transaction ID</li>
                <li>Do not initiate a chargeback before contacting us</li>
                <li>We will investigate and resolve within 7 business days</li>
              </ol>
              <div className="bg-red-50 dark:bg-red-950 p-4 rounded-lg mt-4">
                <p className="text-sm">
                  <strong>Important:</strong> Initiating a chargeback without
                  contacting us first may result in immediate suspension of your
                  account until the matter is resolved.
                </p>
              </div>

              <Separator className="my-6" />

              <h2 className="text-2xl font-semibold mt-6 mb-4">
                11. Consultant-Initiated Refunds
              </h2>
              <p>
                Refund decisions are made by Familiarise, not by the consultant.
                A consultant may ask us to refund, or offer alternative
                compensation, in the following situations:
              </p>
              <ul>
                <li>If they are unable to fulfill the service as described</li>
                <li>If they need to cancel or reschedule multiple times</li>
                <li>
                  If the student is not satisfied with the session quality
                </li>
              </ul>
              <p>
                Consultant-initiated refunds follow the same processing timeline
                and methods as standard refunds.
              </p>

              <Separator className="my-6" />

              <h2 className="text-2xl font-semibold mt-6 mb-4">
                12. Refund Tracking
              </h2>
              <p>You can track the status of your refund request by:</p>
              <ul>
                <li>
                  Checking the "My Bookings" section in your account dashboard
                </li>
                <li>Viewing refund status updates via email notifications</li>
                <li>Contacting support for detailed status information</li>
              </ul>
              <p>Refund statuses include:</p>
              <ul>
                <li>
                  <strong>Pending Review:</strong> Your request is being
                  evaluated
                </li>
                <li>
                  <strong>Approved:</strong> Refund has been approved and will
                  be processed
                </li>
                <li>
                  <strong>Processing:</strong> Refund is being processed by
                  payment gateway
                </li>
                <li>
                  <strong>Completed:</strong> Refund has been sent to your
                  account
                </li>
                <li>
                  <strong>Rejected:</strong> Request does not meet refund
                  criteria (reason provided)
                </li>
              </ul>

              <Separator className="my-6" />

              <h2 className="text-2xl font-semibold mt-6 mb-4">13. Appeals</h2>
              <p>
                If your refund request is denied and you believe the decision
                was incorrect:
              </p>
              <ol>
                <li>
                  You may appeal the decision within 7 days of the denial
                  notification
                </li>
                <li>
                  Provide additional information or documentation supporting
                  your case
                </li>
                <li>
                  Our review team will re-evaluate and respond within 5 business
                  days
                </li>
                <li>The decision after appeal is final</li>
              </ol>

              <Separator className="my-6" />

              <h2 className="text-2xl font-semibold mt-6 mb-4">
                14. Changes to This Policy
              </h2>
              <p>
                We may update this Cancellation & Refund Policy from time to
                time. Any changes will be:
              </p>
              <ul>
                <li>Posted on this page with an updated "Last Updated" date</li>
                <li>Communicated via email to all active users</li>
                <li>
                  Applied to bookings made after the effective date of the
                  change
                </li>
              </ul>
              <p>
                Existing bookings will be governed by the policy in effect at
                the time of booking.
              </p>

              <Separator className="my-6" />

              <h2 className="text-2xl font-semibold mt-6 mb-4">
                15. Contact Us
              </h2>
              <p>
                If you have questions about our Cancellation & Refund Policy or
                need assistance with a cancellation or refund request, please
                contact us:
              </p>
              <CompanyDetails>
                <p>
                  <strong>Support:</strong>{" "}
                  <Link
                    href="/contactus"
                    className="font-medium text-foreground underline underline-offset-4 hover:no-underline"
                  >
                    Contact Form
                  </Link>
                </p>
                <p>
                  <strong>Response Time:</strong> We aim to respond to all
                  inquiries within 24-48 hours
                </p>
              </CompanyDetails>

              <Separator className="my-6" />

              <div className="bg-secondary border border-border p-6 rounded-lg mt-8">
                <h3 className="text-lg font-semibold mb-2">
                  Fair Treatment for All
                </h3>
                <p className="text-sm">
                  Our cancellation and refund policies are designed to be fair
                  to both students and consultants. We encourage clear
                  communication between all parties and are here to help
                  facilitate positive outcomes. If you have any concerns about a
                  booking or service, please reach out to us before requesting a
                  refund so we can explore all available options.
                </p>
              </div>
            </CardContent>
          </Card>
        </div>
      </div>
    </section>
  );
}
