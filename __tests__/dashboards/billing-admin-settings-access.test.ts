/**
 * BILLING_ADMIN could not edit the billing email.
 *
 * The server had always allowed it: `BILLING_ADMIN_FIELDS` in the org PATCH
 * route is exactly `{ billingEmail, paymentTermsDays }`, and the field-level
 * gate admits the role for those two. The UI never caught up — both fields
 * lived only on the General panel, gated on `settings.manage`, which is
 * GOVERNANCE (OWNER + MAINTAINER). The disabled-state comments there pointed
 * at "the billing page" as the place BILLING_ADMIN would edit them, and no such
 * surface was ever built.
 *
 * The fix is a Settings tab keyed to `billing.manage`, carrying only those two
 * fields — rather than opening General conditionally, which would leave the
 * next field added there one oversight away from the wrong role.
 */

import { describe, expect, it } from "vitest";
import { readFileSync } from "fs";
import { join } from "path";

import { hasOrgPermission } from "@/lib/auth/org-permissions";

const read = (rel: string) => readFileSync(join(process.cwd(), rel), "utf8");

const SETTINGS_DIR = "app/dashboard/organization/[orgId]/settings";
// #1527 — the tabs became route sections; the gates live in the registry.
const TABS = "lib/dashboard/org-settings-sections.ts";
const PANEL = `${SETTINGS_DIR}/BillingContactPanel.tsx`;
const ORG_PATCH = "app/api/organizations/[orgId]/route.ts";

describe("the matrix already drew this line", () => {
  it("BILLING_ADMIN holds billing.manage but not settings.manage", () => {
    expect(hasOrgPermission({ role: "BILLING_ADMIN" }, "billing.manage")).toBe(
      true,
    );
    expect(hasOrgPermission({ role: "BILLING_ADMIN" }, "settings.manage")).toBe(
      false,
    );
  });

  it("OWNER holds both, so nothing they could do before is taken away", () => {
    expect(hasOrgPermission({ role: "OWNER" }, "billing.manage")).toBe(true);
    expect(hasOrgPermission({ role: "OWNER" }, "settings.manage")).toBe(true);
  });

  it.each(["MAINTAINER", "MANAGER", "SUPPORT", "EXPERT", "LEARNER"])(
    "%s does not gain billing settings from this change",
    (role) => {
      expect(hasOrgPermission(role as never, "billing.manage")).toBe(false);
    },
  );
});

describe("the UI now matches the server contract", () => {
  it("the server has always permitted exactly these two fields", () => {
    const src = read(ORG_PATCH);
    expect(src).toContain(
      'const BILLING_ADMIN_FIELDS = new Set(["billingEmail", "paymentTermsDays"]);',
    );
  });

  it("the Billing section is gated on billing.manage, not settings.manage", () => {
    const src = read(TABS);
    const tab = src.slice(src.indexOf('key: "billing"'));
    const end = tab.indexOf("},");
    expect(tab.slice(0, end)).toContain('can("billing.manage")');
  });

  it("General stays on settings.manage", () => {
    const src = read(TABS);
    const general = src.slice(src.indexOf('key: "general"'));
    expect(general.slice(0, general.indexOf("},"))).toContain(
      'can("settings.manage")',
    );
  });

  it("the panel writes only the two fields the server allows", () => {
    const src = read(PANEL);
    // The contact form is the first save on the page; the owner's switch is another.
    const body = src.slice(src.indexOf("save.mutate("));
    const patch = body.slice(0, body.indexOf("onSuccess"));

    expect(patch).toContain("billingEmail");
    expect(patch).toContain("paymentTermsDays");
    // Anything else would 403 for BILLING_ADMIN and, worse, would mean the tab
    // is a route into settings the role was never granted.
    for (const forbidden of ["name:", "slug:", "isPublic", "gstin", "logo"]) {
      expect(patch).not.toContain(forbidden);
    }
  });

  it("every section carries the optimistic lock, since they edit one row", () => {
    expect(read(PANEL)).toContain("useSaveSettings(orgId, version)");
    expect(read(`${SETTINGS_DIR}/settings-api.ts`)).toContain(
      "expectedVersion: version",
    );
  });
});
