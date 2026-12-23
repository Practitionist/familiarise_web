/**
 * @vitest-environment node
 */

/**
 * Every seeded class seat stores the sessions it was sold, consistent with its
 * count, so the database CHECK accepts it and the refund readers find a list; a
 * webinar seat and the host's row store none.
 */
import { expect, it, vi } from "vitest";
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {},
}));
vi.mock("@faker-js/faker", () => ({
  faker: {
    number: { int: ({ min }: { min: number }) => min },
    helpers: {
      shuffle: <T>(items: T[]) => items,
      arrayElement: <T>(items: T[]) => items[0],
    },
  },
}));
vi.mock("../../prisma/seedFiles/8b-create-payments", () => ({
  buildSeedPaymentLegs: vi.fn(),
}));

import { eventParticipants } from "../../prisma/seedFiles/6a-create-appointments";
import type { UserWithProfiles } from "../../prisma/seedFiles/1a-create-users";

const person = (id: string) => ({ id }) as UserWithProfiles;
const consultees = ["l-1", "l-2", "l-3", "l-4"].map(person);

const rows = (classSessions?: number) => {
  const created = eventParticipants(
    consultees[0],
    consultees,
    "SCHEDULED",
    "host-1",
    classSessions,
  ).create;
  return Array.isArray(created) ? created : [];
};

it("gives every class learner seat sessions 1 to N with the count N, and the host none", () => {
  const seats = rows(4);
  const learners = seats.filter((s) => s.role === "LEARNER");
  expect(learners.length).toBeGreaterThan(0);
  for (const seat of learners) {
    expect(seat).toMatchObject({
      sessionsPurchased: 4,
      sessionsSold: [1, 2, 3, 4],
    });
  }
  expect(seats.find((s) => s.role === "EXPERT")).not.toHaveProperty(
    "sessionsSold",
  );
});

it("gives a webinar seat no list", () => {
  for (const seat of rows()) {
    expect(seat).not.toHaveProperty("sessionsSold");
  }
});
