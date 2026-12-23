/**
 * The fixture the journeys run against: a learner and an instant-booking expert with a paid and a
 * free plan, and a second pair for requests the expert answers.
 */

// Both accounts' password, minted by `scripts/dev/e2e-local.sh` for one run.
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
