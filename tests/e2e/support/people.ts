/** The fixture the journeys run against: one learner, and one expert with a paid and a free plan. */
/** Both accounts' password, minted by `scripts/dev/e2e-local.sh` for one run. */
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
