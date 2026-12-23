/** The fixture the journeys run against: each learner, expert and plan they use. */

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
  title: "Portfolio review",
  pricePaise: 100_000,
  durationInHours: 1,
};
