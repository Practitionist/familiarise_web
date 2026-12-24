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
