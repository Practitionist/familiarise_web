/**
 * A place that has started is cancelled and one that hasn't is deleted, each
 * saying before the click what is billed on a per-person licence.
 */
import { beforeEach, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import { ProgramPeople } from "@/app/dashboard/organization/[orgId]/programs/[programId]/ProgramPeople";
import type {
  Assignment,
  ProgramDetail,
} from "@/app/dashboard/organization/[orgId]/programs/program-api";

const DAY = 864e5;
const at = (days: number) => new Date(Date.now() + days * DAY).toISOString();
const person = (id: string, name: string, from: number): Assignment => ({
  id,
  status: "ACTIVE",
  periodStart: at(from),
  periodEnd: at(from + 30),
  engagementsUsed: 0,
  consumedPaise: 0,
  overageCount: 0,
  orgMembership: { id: `m-${id}`, user: { name, email: `${id}@x.example` } },
});
const program = {
  id: "p-1",
  name: "Coaching",
  creditPoolConfig: null,
  licensedSeatConfig: null,
  billedPerPerson: true,
} as unknown as ProgramDetail;

/** What the server knows of the place that the page doesn't: an old booking, or that it began meanwhile. */
let used: "PLACE_USED" | "PLACE_STARTED" | null = null;
const sent: { url: string; method?: string; body?: string }[] = [];

beforeEach(() => {
  sent.length = 0;
  window.matchMedia = ((q: string) => ({
    matches: false,
    media: q,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
  used = null;
  global.fetch = vi.fn(async (url: string, init?: RequestInit) => {
    sent.push({ url, method: init?.method, body: init?.body as string });
    if (used && init?.method === "DELETE") {
      return {
        ok: false,
        status: 409,
        json: async () => ({
          code: used,
          error: "This place can’t be deleted. Cancel it instead.",
        }),
      };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  }) as unknown as typeof fetch;
});

async function choose(name: string, item: string) {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ProgramPeople
        orgId="org-1"
        program={program}
        roster={[person("a", "Asha", -12), person("b", "Bilal", 7)]}
        failed={false}
        onRetry={() => {}}
        canTakeOff
        canChangeDates
        onChanged={() => {}}
      />
    </QueryClientProvider>,
  );
  fireEvent.keyDown(screen.getByRole("button", { name: `More for ${name}` }), {
    key: "Enter",
  });
  fireEvent.click(await screen.findByRole("menuitem", { name: item }));
  return screen.findByRole("dialog");
}

it("cancels a started place, saying the days used are billed", async () => {
  const dialog = await choose("Asha", "Cancel this place");
  expect(dialog.textContent).toContain("Cancel Asha’s place?");
  expect(dialog.textContent).toContain(
    "The days they’ve had it since your last licence invoice, up to yesterday, go on your next one.",
  );
  fireEvent.click(screen.getByRole("button", { name: "Cancel this place" }));
  await waitFor(() =>
    expect(sent).toEqual([
      {
        url: "/api/organizations/org-1/programs/p-1/assignments/a",
        method: "PATCH",
        body: JSON.stringify({ cancel: true }),
      },
    ]),
  );
});

it("deletes a place that hasn't started, saying nothing is billed", async () => {
  const dialog = await choose("Bilal", "Delete this place");
  expect(dialog.textContent).toContain("Nothing is billed for it.");
  fireEvent.click(screen.getByRole("button", { name: "Delete this place" }));
  await waitFor(() =>
    expect(sent).toEqual([
      expect.objectContaining({
        url: "/api/organizations/org-1/programs/p-1/assignments/b",
        method: "DELETE",
      }),
    ]),
  );
});

it.each(["PLACE_USED", "PLACE_STARTED"] as const)(
  "offers to cancel a place the server won't delete (%s)",
  async (code) => {
    await choose("Bilal", "Delete this place");
    used = code;
    fireEvent.click(screen.getByRole("button", { name: "Delete this place" }));
    fireEvent.click(
      await screen.findByRole("button", { name: "Cancel this place" }),
    );
    await waitFor(() =>
      expect(sent.map((s) => [s.method, s.body])).toEqual([
        ["DELETE", undefined],
        ["PATCH", JSON.stringify({ cancel: true })],
      ]),
    );
  },
);
