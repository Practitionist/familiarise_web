/** The fixture the journeys run against: the accounts, plans and organisation they use. */

// Every account's password, minted by `scripts/dev/e2e-local.sh` for one run.
export const PASSWORD = process.env.E2E_PASSWORD ?? "";

/** Signs in with the password, then a code from the authenticator seeded with this secret. */
export const STAFF = {
  name: "Sam Staff",
  email: "sam.staff@e2e.example.invalid",
  totpSecret: "e2eonlystaffauthenticatorsecret1",
};

// Only the support journey opens a case for this learner.
export const ASKING_LEARNER = {
  name: "Asha Asker",
  email: "asha.asker@e2e.example.invalid",
};

export const LEARNER = {
  name: "Leela Learner",
  email: "leela.learner@e2e.example.invalid",
};

export const EXPERT = {
  name: "Esha Expert",
  email: "esha.expert@e2e.example.invalid",
};

export const PAID_PLAN = {
  title: "Career clarity session",
  pricePaise: 150_000,
  durationInHours: 1,
};

// The paid journey's own pair: it pays for the plan and gets the money back.
export const BUYING_LEARNER = {
  name: "Bina Buyer",
  email: "bina.buyer@e2e.example.invalid",
};

export const PAID_EXPERT = {
  name: "Pavan Paid",
  email: "pavan.paid@e2e.example.invalid",
};

export const REFUNDABLE_PLAN = {
  title: "Offer negotiation session",
  pricePaise: 120_000,
  durationInHours: 1,
};

export const FREE_PLAN = {
  title: "Free intro chat",
  pricePaise: 0,
  durationInHours: 0.5,
};

// The rescheduling journey's own pair, so its booking sits on no other journey's calendar.
export const MOVING_LEARNER = {
  name: "Mira Mover",
  email: "mira.mover@e2e.example.invalid",
};

export const MOVING_EXPERT = {
  name: "Nadia Newtime",
  email: "nadia.newtime@e2e.example.invalid",
};

export const MOVABLE_PLAN = {
  title: "Free planning chat",
  pricePaise: 0,
  durationInHours: 0.5,
};

// Only the weekly-hours journey changes this expert's hours.
export const HOURS_EXPERT = {
  name: "Wasim Weekly",
  email: "wasim.weekly@e2e.example.invalid",
};

export const HOURS_PLAN = {
  title: "Goal setting session",
  pricePaise: 100_000,
  durationInHours: 1,
};

export const REQUESTING_LEARNER = {
  name: "Dev Learner",
  email: "dev.learner@e2e.example.invalid",
};

/** Takes requests only, so every time waits for an answer. */
export const REQUEST_EXPERT = {
  name: "Ravi Reviewer",
  email: "ravi.reviewer@e2e.example.invalid",
};

export const APPROVED_PLAN = {
  title: "Portfolio review",
  pricePaise: 0,
  durationInHours: 0.5,
};

export const DECLINED_PLAN = {
  title: "Mock interview",
  pricePaise: 0,
  durationInHours: 0.5,
};

/** Signs up during the journey, so the fixture never writes this account. */
export const NEW_SIGN_UP = {
  name: "Nisha Newcomer",
  email: "nisha.newcomer@e2e.example.invalid",
};

/** Verified but never onboarded: the account a correct emailed code leaves behind. */
export const UNONBOARDED_LEARNER = {
  name: "Uma Unfinished",
  email: "uma.unfinished@e2e.example.invalid",
};

// The trial journey's own pair: one trial holds a pair, so no other journey may share it.
export const TRIAL_LEARNER = {
  name: "Tanvi Tryout",
  email: "tanvi.tryout@e2e.example.invalid",
};

export const TRIAL_EXPERT = {
  name: "Tara Trialist",
  email: "tara.trialist@e2e.example.invalid",
};

export const TRIAL_PLAN = {
  title: "Leadership mentorship",
  pricePaise: 400_000,
  trialEnabled: true,
  trialDurationMinutes: 30,
  trialPricePaise: 0,
};

// Only the notification journey changes this learner's preferences.
export const NOTICES_LEARNER = {
  name: "Noor Notices",
  email: "noor.notices@e2e.example.invalid",
};

// Only the public-profile journey edits this expert's words.
export const PROFILE_EXPERT = {
  name: "Priya Profile",
  email: "priya.profile@e2e.example.invalid",
};

export const PROFILE_PLAN = {
  title: "Profile feedback chat",
  pricePaise: 0,
  durationInHours: 0.5,
};

export const WEBINAR_LEARNER = {
  name: "Sana Seatholder",
  email: "sana.seatholder@e2e.example.invalid",
};

/** Hosts the free webinar, and nothing else. */
export const WEBINAR_HOST = {
  name: "Hari Host",
  email: "hari.host@e2e.example.invalid",
};

export const FREE_WEBINAR = {
  title: "Portfolio open house",
  pricePaise: 0,
  durationInHours: 1,
  maxParticipants: 20,
};

export const CLASS_LEARNER = {
  name: "Cyrus Classmate",
  email: "cyrus.classmate@e2e.example.invalid",
};

/** Hosts the free class, and nothing else. */
export const CLASS_HOST = {
  name: "Hema Host",
  email: "hema.host@e2e.example.invalid",
};

export const FREE_CLASS = {
  title: "Public speaking circle",
  pricePaise: 0,
  totalSessions: 4,
};

// The invitation journey's own organisation, its owner and the person who is invited.
export const ORGANISATION = { name: "Northwind Labs", slug: "northwind-labs" };

export const ORG_OWNER = {
  name: "Omar Owner",
  email: "omar.owner@e2e.example.invalid",
};

export const INVITEE = {
  name: "Ines Invitee",
  email: "ines.invitee@e2e.example.invalid",
};

// The work-account journey's own organisation, its owner, and a colleague who has no account yet.
export const SSO_ORGANISATION = {
  name: "Oakline Studio",
  slug: "oakline-studio",
};
export const SSO_DOMAIN = "oakline.example.invalid";

export const SSO_OWNER = {
  name: "Oviya Oakline",
  email: `oviya.owner@${SSO_DOMAIN}`,
};

export const SSO_COLLEAGUE = {
  name: "Wafa Worker",
  email: `wafa.worker@${SSO_DOMAIN}`,
};

/** Only an admin approves a sign-in service. */
export const ADMIN = {
  name: "Aditi Admin",
  email: "aditi.admin@e2e.example.invalid",
  totpSecret: "e2eonlyadminauthenticatorsecret1",
};

// The paid class journey's own pair. Its first session starts within a day, so leaving returns half of that one.
export const CLASS_BUYER = {
  name: "Kabir Enrolled",
  email: "kabir.enrolled@e2e.example.invalid",
};

export const PAID_CLASS_HOST = {
  name: "Gita Groupclass",
  email: "gita.groupclass@e2e.example.invalid",
};

export const PAID_CLASS = {
  title: "Interview practice group",
  pricePaise: 200_000,
  totalSessions: 4,
};

// The paid webinar journey's own pair. It starts within a day, when its buyers can no longer leave.
export const WEBINAR_BUYER = {
  name: "Tushar Ticket",
  email: "tushar.ticket@e2e.example.invalid",
};

export const PAID_WEBINAR_HOST = {
  name: "Wahida Webinar",
  email: "wahida.webinar@e2e.example.invalid",
};

export const PAID_WEBINAR = {
  title: "Salary talk live",
  pricePaise: 80_000,
  durationInHours: 1,
  maxParticipants: 20,
};

// The paid mentorship journey's own pair: one session a week for four weeks.
export const MENTEE = {
  name: "Meera Mentee",
  email: "meera.mentee@e2e.example.invalid",
};

export const MENTOR = {
  name: "Manav Mentor",
  email: "manav.mentor@e2e.example.invalid",
};

export const PAID_MENTORSHIP = {
  title: "Promotion mentorship",
  pricePaise: 400_000,
  totalSessions: 4,
};

// The paid request journey's own pair: the expert answers first, and the learner pays after.
export const REQUEST_BUYER = {
  name: "Rhea Requester",
  email: "rhea.requester@e2e.example.invalid",
};

export const PAID_REQUEST_EXPERT = {
  name: "Arun Approver",
  email: "arun.approver@e2e.example.invalid",
};

export const PAID_REQUEST_PLAN = {
  title: "System design review",
  pricePaise: 100_000,
  durationInHours: 1,
};

// The organisation journeys: each has its own organisation, owner and, where someone books, member and expert.
export const TOP_UP_ORGANISATION = { name: "Cedar Works", slug: "cedar-works" };

/** Adding money asks for a phone number, which the bank wants. */
export const TOP_UP_OWNER = {
  name: "Tara Topup",
  email: "tara.topup@e2e.example.invalid",
  phone: "+919812304567",
};

export const WALLET_ORGANISATION = {
  name: "Banyan Health",
  slug: "banyan-health",
  walletPaise: 500_000,
};

export const WALLET_OWNER = {
  name: "Vikram Wallet",
  email: "vikram.wallet@e2e.example.invalid",
};

export const WALLET_MEMBER = {
  name: "Mina Member",
  email: "mina.member@e2e.example.invalid",
};

export const WALLET_EXPERT = {
  name: "Sita Sponsored",
  email: "sita.sponsored@e2e.example.invalid",
};

export const WALLET_PLAN = {
  title: "Team lead coaching",
  pricePaise: 100_000,
  durationInHours: 1,
};

/** Its program covers ₹1,360 a month and charges the member 10% more on what goes past that. */
export const INVOICE_ORGANISATION = {
  name: "Sunrise Textiles",
  slug: "sunrise-textiles",
  creditBudgetPaise: 136_000,
  overageSurchargeBps: 1_000,
};

export const INVOICE_OWNER = {
  name: "Irfan Invoice",
  email: "irfan.invoice@e2e.example.invalid",
};

export const EXTRA_MEMBER = {
  name: "Esther Extra",
  email: "esther.extra@e2e.example.invalid",
};

export const EXTRA_EXPERT = {
  name: "Farah Further",
  email: "farah.further@e2e.example.invalid",
};

export const EXTRA_PLAN = {
  title: "Negotiation deep dive",
  pricePaise: 200_000,
  durationInHours: 1,
};

export const BILLED_ORGANISATION = {
  name: "Monsoon Foods",
  slug: "monsoon-foods",
};

export const BILLED_OWNER = {
  name: "Bela Billed",
  email: "bela.billed@e2e.example.invalid",
};

export const ISSUED_INVOICE = {
  invoiceNumber: "MF-2026-0001",
  subtotalPaise: 1_000_000,
  igstPaise: 180_000,
};
