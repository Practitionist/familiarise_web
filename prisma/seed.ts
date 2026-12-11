import "dotenv/config";
import prisma from "../lib/prisma";
import { printConfigSummary } from "./seedFiles/config";

// Phase 1: Core entities
import { createUsers } from "./seedFiles/1a-create-users";

// Phase 2: Professional background
import { createWorkExperiences } from "./seedFiles/2a-create-work-experiences";
import { createCertifications } from "./seedFiles/2b-create-certifications";
import { createConsultantEducation } from "./seedFiles/2c-create-consultant-education";
import { createConsulteeEducation } from "./seedFiles/2d-create-consultee-education";
import { createAchievements } from "./seedFiles/2e-create-achievements";

// Phase 3: Topics
import { createTopics } from "./seedFiles/3a-create-topics";

// Phase 4: Plans
import { createConsultationPlans } from "./seedFiles/4a-create-consultation-plans";
import { createSubscriptionPlans } from "./seedFiles/4b-create-subscription-plans";
import { createWebinarPlans } from "./seedFiles/4c-create-webinar-plans";
import { createClassPlans } from "./seedFiles/4d-create-class-plans";

// Phase 5: Availability
import { createSlotsOfAvailability } from "./seedFiles/5a-create-availability-windows";

// Phase 6: Appointments
import { createAppointments } from "./seedFiles/6a-create-appointments";
import { createDraftSessions } from "./seedFiles/6b-create-draft-sessions";
import { createRescheduleProposals } from "./seedFiles/6c-create-reschedule-proposals";

import { recomputeAllMenteesHelped } from "./seedFiles/6d-recompute-mentees-helped";

// Phase 7: Engagement
import { createNewsletterMailingListMembers } from "./seedFiles/7a-create-newsletter-mailing-list-members";
import { createConsultantReviews } from "./seedFiles/7b-create-consultant-reviews";

// Phase 8: Payments
import { createDiscountCodes } from "./seedFiles/8a-create-discount-codes";
import { createPayments } from "./seedFiles/8b-create-payments";

// Phase 9: Support & Feedback
import { createPlatformFeedback } from "./seedFiles/9a-create-platform-feedback";
import { createSupportCases } from "./seedFiles/9b-create-support-cases";

// Phase 10: Documents & Meetings
import { createAppointmentDocuments } from "./seedFiles/10a-create-appointment-documents";
import { createMeetings } from "./seedFiles/10b-create-meetings";

// Phase 11: Payment Extensions
import { createRefunds } from "./seedFiles/11a-create-refunds";
import { createDisputes } from "./seedFiles/11b-create-disputes";

// Phase 12: Payout System
import { createPayoutAccounts } from "./seedFiles/12a-create-payout-accounts";
import { createConsultantEarnings } from "./seedFiles/12b-create-consultant-earnings";
import { createPayouts } from "./seedFiles/12c-create-payouts";

// Phase 13: Referrals & Collaborators
import { createReferralCodes } from "./seedFiles/13a-create-referral-codes";
import { createCollaborators } from "./seedFiles/13b-create-collaborators";

// Phase 14: Enterprise Organizations
import { createOrganizations } from "./seedFiles/14a-create-organizations";
import { createOrgCatalog } from "./seedFiles/14b-create-org-catalog";
import { createOrgAppointmentsAndFeedback } from "./seedFiles/14c-seed-org-appointments-and-feedback";

// Phase 15: Statutory lookups
import { createTdsRates } from "./seedFiles/15a-create-tds-rates";
import { createPlatformCancellationPolicy } from "./seedFiles/15b-create-cancellation-policy";

/** The seed writes through DATABASE_URL, so the operator must confirm its host (a socket URL's `?host=`). */
function assertSeedTarget(): void {
  const raw = process.env.DATABASE_URL;
  let host = "";
  try {
    const url = raw ? new URL(raw) : null;
    host = url ? url.hostname || (url.searchParams.get("host") ?? "") : "";
  } catch {
    host = "";
  }
  if (!host) {
    console.error("Seed refused: DATABASE_URL is missing or not a valid URL.");
    process.exit(1);
  }
  if (process.env.SEED_TARGET_CONFIRM !== host) {
    console.error(
      "Seed refused: set SEED_TARGET_CONFIRM to the host in DATABASE_URL to confirm this database.",
    );
    process.exit(1);
  }
}

async function seed() {
  assertSeedTarget();
  console.log("Starting seed process...");

  // Print configuration summary based on SEED_MODE
  printConfigSummary();

  const startTime = Date.now();

  try {
    // Phase 1: Core entities (users and profiles)
    console.log("\n[Phase 1] Creating users and profiles...");
    const users = await createUsers();
    const consultants = users.filter((user) => Boolean(user.expertProfile));
    const consultees = users.filter((user) => Boolean(user.learnerProfile));
    const admins = users.filter((user) => user.role === "ADMIN");
    const staff = users.filter((user) => user.role === "STAFF");

    console.log(`  Created ${consultants.length} consultants`);
    console.log(`  Created ${consultees.length} consultees`);
    console.log(`  Created ${admins.length} admins`);
    console.log(`  Created ${staff.length} staff members`);

    // Phase 2: Professional background (for consultants)
    console.log("\n[Phase 2] Creating professional background data...");
    console.log("Creating work experiences...");
    await createWorkExperiences(consultants);

    console.log("Creating certifications...");
    await createCertifications(consultants);

    console.log("Creating consultant education records...");
    await createConsultantEducation(consultants);

    console.log("Creating consultee education history...");
    await createConsulteeEducation(consultees);

    console.log("Creating consultant achievements...");
    await createAchievements(consultants);

    // Phase 3: Topics (needed for webinars and classes)
    console.log("\n[Phase 3] Creating topics...");
    await createTopics();

    // Phase 4: Plans and offerings
    console.log("\n[Phase 4] Creating plans and offerings...");
    console.log("Creating consultation plans...");
    await createConsultationPlans(consultants);

    console.log("Creating subscription plans...");
    await createSubscriptionPlans(consultants);

    console.log("Creating webinar plans...");
    await createWebinarPlans(consultants);

    console.log("Creating class plans...");
    await createClassPlans(consultants);

    // Phase 5: Availability
    console.log("\n[Phase 5] Creating availability slots...");
    await createSlotsOfAvailability(consultants);

    // Phase 6: Appointments and bookings
    console.log("\n[Phase 6] Creating appointments (this may take a while)...");
    await createAppointments(consultees);

    // Drafts are instances with no appointment at all, so they follow the
    // booked ones rather than sharing their path.
    console.log("Creating draft webinars and classes...");
    await createDraftSessions();

    // Must follow createAppointments: a proposal releases slots that only
    // exist once the bookings do.
    console.log("Creating reschedule proposals...");
    await createRescheduleProposals();

    // `learnersHelpedCount` is a stored column with no seed value (see
    // 1a-create-users.ts), so the derived figure is written here — the first
    // moment a delivered session exists. Without it a dev database shows every
    // consultant as 0 until the hourly auto-complete pass first runs, which on
    // a freshly seeded database may be never.
    console.log("Deriving learnersHelpedCount from delivered sessions...");
    await recomputeAllMenteesHelped();

    // Phase 7: Engagement data
    console.log("\n[Phase 7] Creating engagement data...");
    console.log("Creating newsletter mailing-list members...");
    await createNewsletterMailingListMembers();

    console.log("Creating consultant reviews...");
    await createConsultantReviews(consultants);

    // Phase 8: Payment-related data
    console.log("\n[Phase 8] Creating payment-related data...");
    console.log("Creating discount codes...");
    await createDiscountCodes();

    console.log("Creating payments...");
    await createPayments(users);

    // Phase 9: Support & Feedback
    console.log("\n[Phase 9] Creating support & feedback data...");
    console.log("Creating feedbacks...");
    await createPlatformFeedback(users);

    console.log("Creating support tickets...");
    await createSupportCases(users);

    // Phase 10: Documents & Meetings
    console.log("\n[Phase 10] Creating documents & meeting sessions...");
    console.log("Creating appointment documents...");
    await createAppointmentDocuments();

    console.log("Creating meeting sessions...");
    await createMeetings();

    // Phase 11: Payment Extensions
    console.log("\n[Phase 11] Creating payment extensions...");
    console.log("Creating refunds...");
    await createRefunds();

    console.log("Creating disputes...");
    await createDisputes();

    // Phase 12: Payout System
    console.log("\n[Phase 12] Creating payout system data...");
    console.log("Creating payout accounts...");
    await createPayoutAccounts();

    console.log("Creating consultant earnings...");
    await createConsultantEarnings();

    console.log("Creating payouts...");
    await createPayouts();

    // Phase 13: Referrals & Collaborators
    console.log("\n[Phase 13] Creating referrals & collaborators...");
    console.log("Creating referral codes...");
    await createReferralCodes();

    console.log("Creating collaborators...");
    await createCollaborators();

    // Phase 14: Enterprise Organizations
    console.log("\n[Phase 14] Creating enterprise organizations...");
    await createOrganizations(users);

    // Must follow createOrganizations: the catalog attaches to canHost orgs
    // and needs their ACTIVE EXPERT memberships to name a deliverer.
    console.log("Creating org-owned catalog plans...");
    await createOrgCatalog();

    console.log(
      "Creating org-scoped appointments, utilization, earnings, and feedback...",
    );
    await createOrgAppointmentsAndFeedback();

    // Phase 15: Statutory lookups
    console.log("\n[Phase 15] Seeding statutory TDS rates...");
    await createTdsRates();

    console.log("Seeding the platform cancellation policy...");
    await createPlatformCancellationPolicy();

    // Summary
    const endTime = Date.now();
    const timeElapsed = (endTime - startTime) / 1000;
    console.log("\n" + "=".repeat(60));
    console.log("SEED COMPLETED SUCCESSFULLY");
    console.log("=".repeat(60));
    console.log(`\nTotal time: ${timeElapsed.toFixed(2)} seconds`);
    console.log("\nSummary:");
    console.log(`  - Users: ${users.length}`);
    console.log(`    - Consultants: ${consultants.length}`);
    console.log(`    - Consultees: ${consultees.length}`);
    console.log(`    - Staff: ${staff.length}`);
    console.log(`    - Admins: ${admins.length}`);
  } catch (error) {
    console.error("\n" + "=".repeat(60));
    console.error("SEED FAILED");
    console.error("=".repeat(60));
    console.error("Error during seed process:", error);
    throw error;
  }
}

seed()
  .catch((e) => {
    console.error("Error in seed function:", e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
