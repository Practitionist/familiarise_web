/** The fixture the journeys run against; a journey that writes has people or plans of its own. */

// Every account's password, minted by `scripts/dev/e2e-local.sh` for one run.
export const PASSWORD = process.env.E2E_PASSWORD ?? "";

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

export const FREE_PLAN = {
  title: "Free intro chat",
  pricePaise: 0,
  durationInHours: 0.5,
};

export const SEAT_LEARNER = {
  name: "Sana Seatholder",
  email: "sana.seatholder@e2e.example.invalid",
};

export const HOST = {
  name: "Hari Host",
  email: "hari.host@e2e.example.invalid",
};

export const FREE_WEBINAR = {
  title: "Portfolio open house",
  pricePaise: 0,
  durationInHours: 1,
  maxParticipants: 20,
};
