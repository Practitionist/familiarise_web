/**
 * @vitest-environment node
 */

/**
 * The root layout decides once whether prices include GST, so a price on the
 * home or marketing pages matches the one at checkout.
 */

import type { ReactNode } from "react";
import { expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

const pass = vi.hoisted(
  () =>
    ({ children }: { children?: ReactNode }) =>
      children ?? null,
);
const nothing = vi.hoisted(() => () => null);
vi.mock("@/lib/fonts", () => ({ sora: { variable: "", className: "" } }));
vi.mock("@/lib/pdf/supplier", () => ({ isPlatformGstRegistered: () => true }));
vi.mock("@/lib/navigation/use-chrome-pathname", () => ({
  ChromePathMarker: nothing,
}));
for (const path of [
  "AnnouncementBar",
  "Footer",
  "HeaderSpacer",
  "Navbar",
  "NavigationProgress",
])
  vi.doMock(`@/components/${path}`, () => ({ default: nothing }));
vi.mock("@/components/banners/MaintenanceBanner", () => ({ default: nothing }));
vi.mock("@/components/ui/toaster", () => ({ Toaster: nothing }));
vi.mock("@/components/auth/ReauthDialog", () => ({ default: nothing }));
vi.mock("@/providers/AuthSyncProvider", () => ({ default: nothing }));
vi.mock("@/providers/AnnouncementBarProvider", () => ({
  AnnouncementBarProvider: pass,
}));
vi.mock("@/providers/MaintenanceProvider", () => ({
  MaintenanceProvider: pass,
}));
vi.mock("@/providers/ReactQueryProvider", () => ({ default: pass }));

import { BuyerPrice } from "@/components/pricing/BuyerPriceProvider";

it("shows a price on any page with GST included once the platform is registered", async () => {
  const { default: RootLayout } = await import("@/app/layout");
  const html = renderToStaticMarkup(
    RootLayout({ children: <BuyerPrice paise={100_000} /> }),
  );
  expect(html).toContain("₹1,180");
  expect(html).toContain("incl. GST");
});
