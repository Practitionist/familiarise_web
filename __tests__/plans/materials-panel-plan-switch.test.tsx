/**
 * @vitest-environment jsdom
 */
/**
 * Offerings › Files mounts a fresh materials manager for each chosen plan, so
 * an upload scope picked on one plan never carries over to the next.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import React, { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn() }),
}));
vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
}));
vi.mock("@/app/dashboard/organization/[orgId]/catalog/OfferingsHeader", () => ({
  OfferingsHeader: () => null,
}));
vi.mock("@/components/dashboard/FilterBar", () => ({
  FilterBar: () => null,
}));
// Stands in for the manager's mount-time state (its upload scope).
vi.mock("@/components/offerings/editor/MaterialsManager", () => ({
  MaterialsManager: ({ kind, planId }: { kind: string; planId: string }) => {
    const [mountedFor] = useState(`${kind}:${planId}`);
    return React.createElement("p", { "data-testid": "manager" }, mountedFor);
  },
}));

import {
  FilesPanel,
  type OrgPlan,
} from "@/app/dashboard/organization/[orgId]/catalog/files/FilesPanel";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const PLANS: OrgPlan[] = [
  { id: "class-1", title: "Pricing", kind: "class" },
  { id: "class-2", title: "Negotiation", kind: "class" },
  { id: "webinar-1", title: "Launch", kind: "webinar" },
];

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  window.matchMedia = ((query: string) => ({
    matches: true,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function show(planId: string) {
  act(() => {
    root.render(
      <FilesPanel
        orgId="o1"
        sellsProducts
        plans={PLANS}
        chosen={PLANS.find((p) => p.id === planId) ?? null}
        files={[]}
        total={0}
        page={1}
        pageSize={20}
      />,
    );
  });
  return container.querySelector('[data-testid="manager"]')?.textContent;
}

it("starts the manager afresh when another plan is chosen", () => {
  expect(show("class-1")).toBe("class:class-1");
  expect(show("class-2")).toBe("class:class-2");
  expect(show("webinar-1")).toBe("webinar:webinar-1");
});
