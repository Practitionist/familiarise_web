/**
 * Turning a move down or taking it back: the inbox says the booking stays at its time, except where an earlier
 * build already gave that time up, which it only gets back while it is free.
 */
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import "../fixtures/requests-inbox-render-world";
import { fireEvent, screen } from "@testing-library/react";

import prisma from "@/lib/prisma";
import { readRequestsInbox } from "@/lib/data/requests-inbox";
import {
  CP,
  movingConsultation,
  NOW,
  serve,
  serveInboxFixture,
} from "../fixtures/requests-inbox";
import {
  mountInbox,
  stubDesktopMatchMedia,
} from "../fixtures/requests-inbox-render";

type MockPrisma = Parameters<typeof serveInboxFixture>[0];

beforeAll(stubDesktopMatchMedia);
beforeEach(() => vi.useFakeTimers({ now: NOW, shouldAdvanceTime: true }));
afterEach(() => vi.useRealTimers());

async function dialogFor(by: "EXPERT" | "LEARNER", releasedFirst: boolean) {
  const db = prisma as unknown as MockPrisma;
  serveInboxFixture(db);
  const rows = serve([movingConsultation(by, true, releasedFirst)]);
  db.consultation.findMany.mockImplementation(rows.findMany);
  db.consultation.count.mockImplementation(rows.count);
  const payload = await readRequestsInbox({
    expertProfileId: CP,
    type: "consultation",
    sort: "priority",
    page: 1,
    now: NOW,
  });
  globalThis.fetch = vi.fn(async () => Response.json(payload));
  window.history.replaceState(null, "", "/?type=consultation");
  mountInbox(JSON.parse(JSON.stringify(payload)), Infinity);
  const name = by === "EXPERT" ? /Withdraw/ : /Keep the original time/;
  fireEvent.keyDown(screen.getByRole("button", { name: /^More actions/ }), {
    key: "Enter",
  });
  fireEvent.click(await screen.findByRole("menuitem", { name }));
  return (await screen.findByRole("alertdialog")).textContent;
}

it.each([
  ["the expert takes back", "EXPERT"],
  ["the expert turns down the client's", "LEARNER"],
] as const)("%s move", async (_, by) => {
  const now = await dialogFor(by, false);
  expect(now).toMatch(/booking stays at .*\./);
  expect(now).not.toContain("still free");
});

it.each([
  ["the expert takes back", "EXPERT"],
  ["the expert turns down the client's", "LEARNER"],
] as const)("%s move an earlier build opened", async (_, by) => {
  expect(await dialogFor(by, true)).toMatch(
    /booking goes back to .*, if that time is still free\./,
  );
});
