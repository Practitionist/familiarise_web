import Link from "next/link";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import { Scale } from "lucide-react";
import { COMPANY_INFO } from "@/lib/company";
import { REVIEW_REPORT_REASONS } from "@/lib/labels/report-reasons";
import { REVIEW_ENGAGEMENT_LABEL } from "@/lib/reviews-engagement";
import { PUBLIC_REVIEWS_PAGE_SIZE } from "@/lib/data/expert-reviews";
import { PRODUCT_REVIEWS_SHOWN } from "@/lib/data/digital-product-reviews";
import { MIN_DISTINCT_REVIEWERS } from "@/lib/reviews-display";
import { POLICY_DATES } from "../constants";

export const metadata = {
  title: `How Reviews & Ratings Work | ${COMPANY_INFO.name}`,
  description:
    "Who can review, what counts toward a score, how reviews are shown, and how they are reported and removed.",
};

function Section({
  title,
  children,
}: Readonly<{ title: string; children: React.ReactNode }>) {
  return (
    <>
      <Separator className="my-6" />
      <h2 className="text-2xl font-semibold mt-6 mb-4">{title}</h2>
      {children}
    </>
  );
}

export default function ReviewsPolicyPage() {
  const free = REVIEW_ENGAGEMENT_LABEL.FREE;
  const refunded = REVIEW_ENGAGEMENT_LABEL.REFUNDED;
  return (
    <section className="w-full">
      <div className="container mx-auto px-4 sm:px-6 lg:px-8 py-8">
        <div className="text-center mb-12">
          <div className="flex justify-center mb-4">
            <Scale className="h-16 w-16 text-foreground" />
          </div>
          <h1 className="text-fluid-4xl md:text-fluid-5xl font-bold tracking-tight mb-4">
            How Reviews &amp; Ratings Work
          </h1>
          <p className="text-muted-foreground max-w-3xl mx-auto">
            How {COMPANY_INFO.name} collects, shows and moderates reviews of
            experts and digital products.
          </p>
        </div>

        <div className="max-w-3xl mx-auto">
          <Card className="shadow-elevation-1">
            <CardHeader>
              <CardTitle className="text-fluid-2xl">
                Review Collection, Rating &amp; Moderation Policy
              </CardTitle>
              <p className="text-sm text-muted-foreground">
                Last Updated: {POLICY_DATES.reviewsPolicyLastUpdated}
              </p>
            </CardHeader>
            <CardContent className="prose prose-slate max-w-none">
              <h2 className="text-2xl font-semibold mt-6 mb-4">
                1. Who can write a review
              </h2>
              <p>
                You can review an expert after a session with them that took
                place: a one-to-one consultation, a session of a subscription,
                or a completed trial, free or paid. For a class or a webinar you
                also need a seat you booked through checkout.
              </p>
              <p>
                A cancelled session cannot be reviewed. A co-presenter cannot
                review an event they present. A session an organisation arranged
                between its own expert and its own member is not reviewed in
                public.
              </p>
              <p>
                You hold one review of each expert for one-to-one work, and you
                update it as you go. For classes and webinars you hold one
                review per event.
              </p>

              <Section title="2. What counts toward a score">
                <p>
                  A review counts toward the expert&apos;s score only when the
                  session was paid for and not fully refunded. Every other
                  review is still shown, with a &ldquo;{free}&rdquo; or &ldquo;
                  {refunded}&rdquo; tag. A review shown without its
                  author&apos;s name carries no tag, because the tag could tell
                  the expert who wrote it; the same rule still decides whether
                  it counts.
                </p>
                <p>
                  Our moderators may mark a review &ldquo;Not counted in
                  rating&rdquo;. It stays visible and leaves the score.
                </p>
              </Section>

              <Section title="3. One score per expert, and one per class or webinar">
                <p>
                  Each expert has one score, from the counted reviews of all
                  their consultations, subscriptions, trials, classes and
                  webinars. Each person who reviewed them has one vote: the
                  average of that person&apos;s counted reviews of the expert.
                  The score is the plain average of those votes, and it shows
                  once {MIN_DISTINCT_REVIEWERS} different people have a counted
                  review. The number of reviewers is shown beside it.
                </p>
                <p>
                  Each class and each webinar also has its own score, from its
                  attendees&apos; counted reviews across all its runs, by the
                  same rule: one vote per person, shown once{" "}
                  {MIN_DISTINCT_REVIEWERS} different people have one. Until then
                  its card shows the instructor&apos;s own score, labelled
                  &ldquo;Instructor&rdquo;.
                </p>
                <p>
                  Below those numbers the page says there are not enough ratings
                  yet. The star breakdown on a profile counts every review shown
                  there, including ones that do not count toward a score, so the
                  number of reviews and the number of reviewers are labelled
                  separately.
                </p>
              </Section>

              <Section title="4. Ratings of digital products">
                <p>
                  Digital products are rated apart from experts, and a product
                  review never changes an expert&apos;s score. You can review a
                  product once you have played or downloaded it, and you hold
                  one review of it, which you can edit or delete from the
                  product&apos;s page or your library. An edited one shows an
                  &ldquo;Edited&rdquo; mark, and we keep the earlier version for
                  moderation. My reviews in your dashboard lists reviews of
                  experts only.
                </p>
                <p>
                  Product reviews are listed on the product&apos;s page, newest
                  first, {PRODUCT_REVIEWS_SHOWN} at a time, by first name and the
                  first letter of the last name. They cannot be posted without a
                  name.
                </p>
                <p>
                  A product&apos;s average shows once {MIN_DISTINCT_REVIEWERS}{" "}
                  different buyers have reviewed it. Until then its page and
                  card say there are not enough ratings yet, and every review is
                  still listed. Unlike an expert&apos;s score, a review of a
                  free or refunded product counts. The seller can post one reply
                  under a review, change or delete it, and report the review. Our
                  moderators can remove a reply or a review; a removed review
                  leaves the list and the average.
                </p>
                <p>Sections 5 to 7 are about reviews of experts.</p>
              </Section>

              <Section title="5. How reviews of experts are shown">
                <ul>
                  <li>
                    Reviews are listed newest first, {PUBLIC_REVIEWS_PAGE_SIZE}{" "}
                    at a time. A low rating is listed exactly like a high one.
                  </li>
                  <li>
                    The home page shows selected reviews of 4 stars and up,
                    newest first. Every review is on the expert&apos;s profile,
                    newest first.
                  </li>
                  <li>
                    A named reviewer is shown by first name and the first letter
                    of their last name, such as &ldquo;Priya S.&rdquo;, with no
                    photo.
                  </li>
                  <li>
                    You can choose to post without your name. Your review is
                    then shown as from a &ldquo;Verified client&rdquo;. It
                    counts the same way, and the expert is still told a review
                    arrived.
                  </li>
                  <li>
                    {COMPANY_INFO.name} never edits a review&apos;s stars or
                    words.
                  </li>
                </ul>
              </Section>

              <Section title="6. Editing and deleting your review of an expert">
                <p>
                  You can edit your review from the session&apos;s page. When
                  you change its stars or words, it shows an
                  &ldquo;Edited&rdquo; mark, and we keep the earlier version for
                  moderation. Under My reviews in your dashboard you can see
                  every review of an expert you wrote, with their reply, and edit
                  or delete it. A review you deleted can be written again from
                  the session.
                </p>
              </Section>

              <Section title="7. The expert's reply">
                <p>
                  The expert can post one public reply under your review, and
                  change or delete it. A reply cannot change your rating, hide
                  your review or stop you editing it. Our moderators can remove
                  a reply.
                </p>
              </Section>

              <Section title="8. Reporting a review">
                <p>
                  Anyone signed in can report a review of an expert that they
                  did not write, from the menu on the review, on one of these
                  grounds:
                </p>
                <ul>
                  {REVIEW_REPORT_REASONS.map((reason) => (
                    <li key={reason.value}>{reason.label}</li>
                  ))}
                </ul>
                <p>
                  You can have one open report on a review at a time. You get a
                  reference such as <code>RPT-XXXXXXXX</code>, and we tell you
                  in the app and by email when it is decided.
                </p>
                <p>
                  A review of a digital product can be reported by its seller. A
                  person decides every report of either kind; no automated
                  decision removes or hides a review.
                </p>
              </Section>

              <Section title="9. Removal">
                <p>
                  A review of an expert can be removed only by an administrator.
                  The author is told in the app and by email which review was
                  removed and how to ask us to look again; when a report led to
                  the removal, the notice also names the report&apos;s ground.
                  The review leaves the profile and the score.
                </p>
                <p>
                  A review of a digital product can be removed by an
                  administrator or a staff member. We send no message; the
                  author sees that it was removed on the product page and in
                  their library. The review leaves the product page and its
                  average.
                </p>
                <p>A removed review of either kind cannot be posted again.</p>
                <p>
                  If you disagree with a decision, open a request from{" "}
                  <Link href="/support">Support</Link> within 6 months, quoting
                  the reference in our notice or, for a product review, naming
                  the product. You can also use our{" "}
                  <Link href="/grievance">Grievance Redressal</Link> page.
                </p>
              </Section>

              <Section title="10. If you delete your account">
                <p>
                  Your reviews keep their stars, so no rating changes, but their
                  words and earlier versions are deleted and your name comes off
                  them: a review of an expert shows as anonymous, and a review
                  of a product as from &ldquo;Deleted user&rdquo;. Replies you
                  wrote to reviews of your own profile or your own products are
                  deleted too.
                </p>
              </Section>
            </CardContent>
          </Card>
        </div>
      </div>
    </section>
  );
}
