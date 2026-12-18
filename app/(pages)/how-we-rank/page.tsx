import type { Metadata } from "next";
import Link from "next/link";
import { ListOrdered } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import { COMPANY_INFO } from "@/lib/company";
import { MIN_DISTINCT_REVIEWERS } from "@/lib/reviews-display";
import { POLICY_DATES } from "../constants";

export const metadata: Metadata = {
  title: `How We Rank Experts & Programs | ${COMPANY_INFO.name}`,
  description:
    "The plain-language parameters behind every sort and ranked row on Familiarise, in order of importance, and our commitment that placement is never paid for.",
};

export default function HowWeRankPage() {
  return (
    <section className="w-full">
      <div className="container mx-auto px-4 sm:px-6 lg:px-8 py-8">
        <div className="text-center mb-12">
          <div className="flex justify-center mb-4">
            <ListOrdered className="h-16 w-16 text-foreground" />
          </div>
          <h1 className="text-fluid-4xl md:text-fluid-5xl font-bold tracking-tight mb-4">
            How We Rank Experts &amp; Programs
          </h1>
          <p className="text-muted-foreground max-w-3xl mx-auto">
            What decides the order you see when you sort or browse on{" "}
            {COMPANY_INFO.name}, listed from the most important parameter to the
            least.
          </p>
        </div>

        <div className="max-w-3xl mx-auto">
          <Card className="shadow-elevation-1">
            <CardHeader>
              <CardTitle className="text-fluid-2xl">
                Our ranking parameters
              </CardTitle>
              <p className="text-sm text-muted-foreground">
                Last Updated: {POLICY_DATES.howWeRankLastUpdated}
              </p>
            </CardHeader>
            <CardContent className="prose prose-slate max-w-none">
              <h2 className="text-2xl font-semibold mt-6 mb-4">
                1. No paid placement
              </h2>
              <p>
                We do not accept payment for placement. No expert or program can
                buy a higher position, a badge or a place in a highlighted row.
                If we ever show a paid placement, it will be labelled{" "}
                <strong>Sponsored</strong>.
              </p>

              <Separator className="my-6" />

              <h2 className="text-2xl font-semibold mt-6 mb-4">
                2. Who is listed
              </h2>
              <ul>
                <li>
                  <strong>Experts:</strong> only experts our founder has
                  personally interviewed and whose employer we have confirmed,
                  and whose profile has not been removed.
                </li>
                <li>
                  <strong>Programs:</strong> only classes and webinars that are
                  open to everyone on the marketplace and have not been
                  withdrawn from sale, hosted by an expert whose profile has not
                  been removed. Programs offered only inside one organisation
                  are never listed.
                </li>
              </ul>

              <Separator className="my-6" />

              <h2 className="text-2xl font-semibold mt-6 mb-4">3. Experts</h2>
              <p>
                Each sort below orders experts by its first parameter. The
                second parameter only decides between experts who are level on
                the first.
              </p>
              <ul>
                <li>
                  <strong>Recommended:</strong> (1) the expert&apos;s published
                  rating, highest first, as in Highest Rating. (2) The number of
                  distinct reviewers it rests on. (3) The date the profile was
                  created, newest first. This is the order you see when you have
                  not chosen a sort.
                </li>
                <li>
                  <strong>Highest Rating:</strong> (1) the expert&apos;s
                  published rating, highest first, which is the same score shown
                  on their card. That score gives each paying reviewer one vote
                  across all the expert&apos;s sessions, classes and webinars,
                  and it is published only once at least{" "}
                  {MIN_DISTINCT_REVIEWERS} different people count toward it.
                  Experts without a published rating yet come last. (2) The
                  number of distinct reviewers.
                </li>
                <li>
                  <strong>Recently reviewed:</strong> (1) the date of the
                  expert&apos;s newest review that counts toward their rating,
                  newest first. The date is when the review was first written,
                  so editing a review does not move the expert. Experts with no
                  review that counts come last. (2) The number of distinct
                  reviewers.
                </li>
                <li>
                  <strong>Most Reviews:</strong> (1) the number of distinct
                  reviewers counted toward the expert&apos;s rating, which is
                  the count shown on their card. (2) The date the profile was
                  created, newest first.
                </li>
                <li>
                  <strong>Newest:</strong> (1) the date the expert&apos;s
                  profile was created, newest first.
                </li>
                <li>
                  <strong>Name (A-Z) or Name (Z-A):</strong> (1) the
                  expert&apos;s name.
                </li>
              </ul>

              <Separator className="my-6" />

              <h2 className="text-2xl font-semibold mt-6 mb-4">4. Programs</h2>
              <ul>
                <li>
                  <strong>Most active:</strong> (1) how many sessions were
                  scheduled for the program in the last 30 days, highest first.
                  This counts sessions scheduled, not seats sold. (2) Programs
                  with the same count are placed in a fixed order so the list
                  does not shuffle between visits. Programs with no recent
                  sessions stay in the list, after the others.
                </li>
                <li>
                  <strong>Newest:</strong> (1) the date the program was created,
                  newest first.
                </li>
                <li>
                  <strong>
                    Price: Low to High, Price: High to Low, Title: A to Z,
                    Title: Z to A:
                  </strong>{" "}
                  (1) the price, lowest or highest first, or the title. These
                  sorts use nothing else.
                </li>
                <li>
                  <strong>No sort chosen:</strong> programs are not ranked.
                </li>
              </ul>

              <Separator className="my-6" />

              <h2 className="text-2xl font-semibold mt-6 mb-4">
                5. Digital products
              </h2>
              <ul>
                <li>
                  <strong>Most purchased:</strong> (1) how many purchases have
                  completed, highest first; refunded and unpaid purchases are
                  not counted. (2) Products with the same count are ordered
                  newest first. When more than 5,000 products match, only the
                  5,000 most recently published are ranked, so older products do
                  not appear in this sort.
                </li>
                <li>
                  <strong>Newest:</strong> (1) the date the product was
                  published, newest first.
                </li>
                <li>
                  <strong>Price: low to high, Price: high to low:</strong> (1)
                  the price. These sorts use nothing else.
                </li>
              </ul>

              <Separator className="my-6" />

              <h2 className="text-2xl font-semibold mt-6 mb-4">
                6. Highlighted rows
              </h2>
              <p>
                The rows on the Explore pages, such as Highest rated experts,
                Recently reviewed experts, Newly Joined, Most active this month
                and Newly Added, use the orders above: Highest rated experts
                uses Highest Rating, Recently reviewed experts uses Recently
                reviewed, Most active this month uses Most active, and the Newly
                Joined and Newly Added rows use Newest. None of them is placed
                by payment.
              </p>

              <Separator className="my-6" />

              <h2 className="text-2xl font-semibold mt-6 mb-4">
                7. Questions and reviews
              </h2>
              <p>
                How ratings are collected and moderated is explained in{" "}
                <Link
                  href="/reviews-policy"
                  className="underline underline-offset-4"
                >
                  How Reviews &amp; Ratings Work
                </Link>
                . If you think a ranking is wrong, tell us through the{" "}
                <Link
                  href="/grievance"
                  className="underline underline-offset-4"
                >
                  grievance process
                </Link>
                .
              </p>
            </CardContent>
          </Card>
        </div>
      </div>
    </section>
  );
}
