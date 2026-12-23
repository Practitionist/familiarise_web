/**
 * @vitest-environment node
 */

/**
 * Deterministic multi-org fallback for the dashboard router + layout seed.
 * The session's organizationMemberships array has no ORDER BY, so picking
 * [0] flickered between orgs across logins. selectFallbackOrgMembership
 * ranks by ORG_ROLE_RANK (operate > deliver > consume) with slug tie-break.
 *
 * Pure module — no Prisma imports here.
 */

import { describe, expect, it } from "vitest";
import { selectFallbackOrgMembership } from "../../lib/labels/org-labels";

const m = (organizationId: string, organizationSlug: string, role: string) => ({
  organizationId,
  organizationSlug,
  role,
});

describe("selectFallbackOrgMembership", () => {
  it("returns null for empty / missing input", () => {
    expect(selectFallbackOrgMembership([])).toBeNull();
    expect(selectFallbackOrgMembership(null)).toBeNull();
    expect(selectFallbackOrgMembership(undefined)).toBeNull();
  });

  it("returns the only membership", () => {
    const only = m("org-1", "acme", "MEMBER");
    expect(selectFallbackOrgMembership([only])).toBe(only);
  });

  it("prefers the highest-ranked role regardless of array order", () => {
    const member = m("org-member", "acme", "MEMBER");
    const owner = m("org-owner", "zebra", "OWNER");
    const support = m("org-support", "zebra", "SUPPORT");
    expect(selectFallbackOrgMembership([member, support, owner])).toBe(owner);
    expect(selectFallbackOrgMembership([owner, member])).toBe(owner);
    expect(selectFallbackOrgMembership([member, support])).toBe(support);
  });

  it("breaks rank ties by slug ascending (stable across logins)", () => {
    const b = m("org-b", "bravo", "MEMBER");
    const a = m("org-a", "alpha", "MEMBER");
    expect(selectFallbackOrgMembership([b, a])).toBe(a);
    expect(selectFallbackOrgMembership([a, b])).toBe(a);
  });

  it("sends unknown roles to the back without throwing", () => {
    const known = m("org-1", "acme", "MEMBER");
    const strange = m("org-2", "acme", "FUTURE_ROLE");
    expect(selectFallbackOrgMembership([strange, known])).toBe(known);
  });
});
