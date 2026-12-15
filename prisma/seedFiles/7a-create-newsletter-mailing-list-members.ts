import { faker } from "@faker-js/faker";
import {
  NewsletterMailingListMemberSource,
  NewsletterMailingListMemberStatus,
} from "@prisma/client";
import prisma from "../../lib/prisma";
import { config } from "./config";

const NUM_MEMBERS = config.volumes.newsletterMailingListMembers;

// Roughly what a real list looks like: mostly confirmed, a tail of people who
// never clicked the confirmation link, a few opt-outs, the occasional bounce.
const STATUS_WEIGHTS: Array<[NewsletterMailingListMemberStatus, number]> = [
  [NewsletterMailingListMemberStatus.SUBSCRIBED, 70],
  [NewsletterMailingListMemberStatus.PENDING, 18],
  [NewsletterMailingListMemberStatus.UNSUBSCRIBED, 10],
  [NewsletterMailingListMemberStatus.BOUNCED, 2],
];

function pickStatus(): NewsletterMailingListMemberStatus {
  const roll = faker.number.int({ min: 1, max: 100 });
  let cumulative = 0;
  for (const [status, weight] of STATUS_WEIGHTS) {
    cumulative += weight;
    if (roll <= cumulative) return status;
  }
  return NewsletterMailingListMemberStatus.SUBSCRIBED;
}

export async function createNewsletterMailingListMembers() {
  console.log(`Creating ${NUM_MEMBERS} newsletter mailing-list members...`);

  const sources = Object.values(NewsletterMailingListMemberSource);

  for (let i = 0; i < NUM_MEMBERS; i++) {
    const status = pickStatus();
    const createdAt = faker.date.recent({ days: 180 });

    try {
      await prisma.newsletterMailingListMember.create({
        data: {
          email: faker.internet.email().toLowerCase(),
          name: faker.datatype.boolean() ? faker.person.fullName() : null,
          status,
          source: faker.helpers.arrayElement(sources),
          tags: faker.helpers.arrayElements(
            ["founder", "student", "enterprise", "india", "beta"],
            { min: 0, max: 2 },
          ),
          createdAt,
          confirmedAt:
            status === NewsletterMailingListMemberStatus.SUBSCRIBED ||
            status === NewsletterMailingListMemberStatus.UNSUBSCRIBED
              ? faker.date.between({ from: createdAt, to: new Date() })
              : null,
          unsubscribedAt:
            status === NewsletterMailingListMemberStatus.UNSUBSCRIBED
              ? faker.date.between({ from: createdAt, to: new Date() })
              : null,
        },
      });
    } catch (error) {
      // Duplicate faker emails are expected at higher volumes; skip and move on.
      console.error("Failed to create newsletter mailing-list member:", error);
    }

    if ((i + 1) % 20 === 0 || i === NUM_MEMBERS - 1) {
      console.log(`Created ${i + 1} newsletter mailing-list members`);
    }
  }
}
