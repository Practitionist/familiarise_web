import type { Metadata } from "next";
import Link from "next/link";
import { COMPANY_INFO } from "@/lib/company";
import { MIN_DISTINCT_REVIEWERS } from "@/lib/reviews-display";
import { POLICY_DATES } from "../constants";
import { PolicyPage } from "../_policy/PolicyPage";

export const metadata: Metadata = {
  alternates: { canonical: "/how-we-rank" },
  title: `How We Rank Experts & Programs | ${COMPANY_INFO.name}`,
  description:
    "The plain-language parameters behind every sort and ranked row on Familiarise, in order of importance, and our commitment that placement is never paid for.",
};

export default function HowWeRankPage() {
  return (
    <PolicyPage
      href="/how-we-rank"
      title="How We Rank Experts & Programs"
      intro={
        <>
          What decides the order you see when you sort or browse on{" "}
          {COMPANY_INFO.name}, listed from the most important parameter to the
          least.
        </>
      }
      heading="Our ranking parameters"
      date={<>Last Updated: {POLICY_DATES.howWeRankLastUpdated}</>}
    >
      <h2>1. No paid placement</h2>
      <p>
        We do not accept payment for placement. No expert or program can buy a
        higher position, a badge or a place in a highlighted row. If we ever
        show a paid placement, it will be labelled <strong>Sponsored</strong>.
      </p>

      <h2>2. Who is listed</h2>
      <ul>
        <li>
          <strong>Experts:</strong> only experts our founder has personally
          interviewed and whose profile has not been removed.
        </li>
        <li>
          <strong>Programs:</strong> only classes and webinars that are open to
          everyone on the marketplace and have not been withdrawn from sale,
          hosted by an expert whose profile has not been removed. Programs
          offered only inside one organisation are never listed.
        </li>
      </ul>

      <h2>3. Experts</h2>
      <p>
        Each sort below orders experts by its first parameter. The second
        parameter only decides between experts who are level on the first.
      </p>
      <ul>
        <li>
          <strong>Recommended:</strong> (1) the expert&apos;s published rating,
          highest first, as in Highest Rating. (2) The number of distinct
          reviewers it rests on. (3) The date the profile was created, newest
          first. This is the order you see when you have not chosen a sort.
        </li>
        <li>
          <strong>Highest Rating:</strong> (1) the expert&apos;s published
          rating, highest first, which is the same score shown on their card.
          That score gives each paying reviewer one vote across all the
          expert&apos;s sessions, classes and webinars, and it is published only
          once at least {MIN_DISTINCT_REVIEWERS} different people count toward
          it. Experts without a published rating yet come last. (2) The number
          of distinct reviewers.
        </li>
        <li>
          <strong>Recently reviewed:</strong> (1) the date of the expert&apos;s
          newest review that counts toward their rating, newest first. The date
          is when the review was first written, so editing a review does not
          move the expert. Experts with no review that counts come last. (2) The
          number of distinct reviewers.
        </li>
        <li>
          <strong>Most Reviews:</strong> (1) the number of distinct reviewers
          counted toward the expert&apos;s rating, which is the count shown on
          their card. (2) The date the profile was created, newest first.
        </li>
        <li>
          <strong>Newest:</strong> (1) the date the expert&apos;s profile was
          created, newest first.
        </li>
        <li>
          <strong>Name (A-Z) or Name (Z-A):</strong> (1) the expert&apos;s name.
        </li>
      </ul>

      <h2>4. Programs</h2>
      <ul>
        <li>
          <strong>Most active:</strong> (1) how many sessions were put on the
          calendar for the program in the last 30 days, highest first; cancelled
          and moved sessions are not counted. This counts sessions, not seats
          sold. (2) Programs with the same count are placed in a fixed order so
          the list does not shuffle between visits. Programs with no recent
          sessions stay in the list, after the others.
        </li>
        <li>
          <strong>Newest:</strong> (1) the date the program was created, newest
          first.
        </li>
        <li>
          <strong>
            Price: Low to High, Price: High to Low, Title: A to Z, Title: Z to
            A:
          </strong>{" "}
          (1) the price, lowest or highest first, or the title. These sorts use
          nothing else.
        </li>
        <li>
          <strong>No sort chosen:</strong> programs are not ranked.
        </li>
      </ul>

      <h2>5. Digital products</h2>
      <ul>
        <li>
          <strong>Most purchased:</strong> (1) how many purchases have
          completed, highest first; refunded and unpaid purchases are not
          counted. (2) Products with the same count are ordered newest first.
          When more than 5,000 products match, only the 5,000 most recently
          published are ranked, so older products do not appear in this sort.
        </li>
        <li>
          <strong>Newest:</strong> (1) the date the product was published,
          newest first.
        </li>
        <li>
          <strong>Price: low to high, Price: high to low:</strong> (1) the
          price. These sorts use nothing else.
        </li>
      </ul>

      <h2>6. Organisations</h2>
      <ul>
        <li>
          <strong>Recommended:</strong> (1) how many kinds of booking the
          organisation offers (calls, mentorships, classes, webinars, digital
          products), highest first. (2) The number of its experts, highest
          first. (3) Its name. This is the order you see when you have not
          chosen a sort. An organisation with nothing to book is not listed.
        </li>
        <li>
          <strong>Most people:</strong> (1) the number of its experts, highest
          first. (2) Its name.
        </li>
        <li>
          <strong>Name, A to Z:</strong> (1) its name.
        </li>
      </ul>

      <h2>7. Highlighted rows</h2>
      <p>
        The rows on the Explore pages, such as Highest rated experts, Recently
        reviewed experts, Newly Joined, Most active this month and Newly Added,
        use the orders above: Highest rated experts uses Highest Rating,
        Recently reviewed experts uses Recently reviewed, Most active this month
        uses Most active, and the Newly Joined and Newly Added rows use Newest.
        None of them is placed by payment.
      </p>

      <h2>8. Questions and reviews</h2>
      <p>
        How ratings are collected and moderated is explained in{" "}
        <Link href="/reviews-policy" className="underline underline-offset-4">
          How Reviews &amp; Ratings Work
        </Link>
        . If you think a ranking is wrong, tell us through the{" "}
        <Link href="/grievance" className="underline underline-offset-4">
          grievance process
        </Link>
        .
      </p>
    </PolicyPage>
  );
}
