/**
 * The Studio overview checks access before anything is read, reads the libraries
 * as the profile's owner, and gives an operator no products or articles panel.
 */
import { beforeEach, expect, it, vi } from "vitest";
import { isValidElement, type ReactNode } from "react";

const access = vi.hoisted(() => vi.fn());
const findProfile = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth/personal-dashboard-access", () => ({
  requirePersonalProfileAccess: access,
}));
vi.mock("@/lib/prisma", () => ({
  default: { expertProfile: { findUnique: findProfile } },
}));
vi.mock("@/lib/time/viewer-zone-server", () => ({
  getPersonalViewerZone: vi.fn(async () => ({ zone: "Asia/Kolkata" })),
}));
vi.mock("@/components/dashboard/studio/StudioPanels", () => ({
  FilesPanel: () => null,
  RecordingsPanel: () => null,
  ProductsPanel: () => null,
  ArticlesPanel: () => null,
}));

import StudioPage from "@/app/dashboard/expert/[expertId]/(features)/studio/page";
import * as panels from "@/components/dashboard/studio/StudioPanels";

/** Every panel element in the page's tree, with its props. */
function panelProps(node: ReactNode, found = new Map<unknown, unknown>()) {
  if (Array.isArray(node)) node.forEach((child) => panelProps(child, found));
  else if (isValidElement<{ children?: ReactNode }>(node)) {
    if (Object.values<unknown>(panels).includes(node.type)) {
      found.set(node.type, node.props);
    }
    panelProps(node.props.children, found);
  }
  return found;
}

const open = () =>
  StudioPage({ params: Promise.resolve({ expertId: "cp-1" }) });

beforeEach(() => {
  vi.clearAllMocks();
  findProfile.mockResolvedValue({ userId: "owner" });
});

it("shows the owner all four panels, read as themselves", async () => {
  access.mockResolvedValue({ userId: "me", isInspecting: false });
  const found = panelProps(await open());
  expect(access).toHaveBeenCalledWith("expert", "cp-1");
  expect(found.size).toBe(4);
  expect(found.get(panels.FilesPanel)).toMatchObject({ userId: "me" });
  expect(findProfile).not.toHaveBeenCalled();
});

it("shows an operator the expert's files and recordings only", async () => {
  access.mockResolvedValue({ userId: "staff", isInspecting: true });
  const found = panelProps(await open());
  expect([...found.keys()]).toEqual([
    panels.FilesPanel,
    panels.RecordingsPanel,
  ]);
  expect(found.get(panels.RecordingsPanel)).toMatchObject({ userId: "owner" });
});
