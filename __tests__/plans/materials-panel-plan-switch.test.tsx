/**
 * @vitest-environment jsdom
 */
/**
 * Catalog › Materials mounts a fresh materials manager for each chosen plan, so
 * an upload scope picked on one plan never carries over to the next.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import React, { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";

let mockPlanId: string | null = vi.hoisted(() => null);

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn() }),
}));
vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
}));
vi.mock("@/hooks/useListParams", () => ({
  useListParams: () => ({
    filters: { planId: mockPlanId },
    setFilter: vi.fn(),
  }),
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
  MaterialsPanel,
  type OrgPlanOption,
} from "@/app/dashboard/organization/[orgId]/catalog/MaterialsPanel";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const PLANS: OrgPlanOption[] = [
  { id: "class-1", title: "Pricing", planType: "CLASS" },
  { id: "class-2", title: "Negotiation", planType: "CLASS" },
  { id: "webinar-1", title: "Launch", planType: "WEBINAR" },
];

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function show(planId: string) {
  mockPlanId = planId;
  act(() => {
    root.render(<MaterialsPanel items={[]} total={0} plans={PLANS} />);
  });
  return container.querySelector('[data-testid="manager"]')?.textContent;
}

it("starts the manager afresh when another plan is chosen", () => {
  expect(show("class-1")).toBe("class:class-1");
  expect(show("class-2")).toBe("class:class-2");
  expect(show("webinar-1")).toBe("webinar:webinar-1");
});
