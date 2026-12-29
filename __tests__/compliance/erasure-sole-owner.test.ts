/**
 * @vitest-environment node
 */

/** The scrub asks on its own transaction whether an organisation would lose its last owner, and writes nothing more when it would. */

import { expect, it, vi } from "vitest";
import "../fixtures/erasure-side-legs-free";
import "../fixtures/erasure-outbound-free";

import {
  ErasureBlockedBySoleOwnerError,
  scrubUser,
} from "@/lib/compliance/erasure/scrub-user";
import { erasureClient } from "../fixtures/erasure-scrub-models";

it("refuses when the person became the only owner after the door's check", async () => {
  const organization = { id: "org-1", name: "Acme", slug: "acme" };
  const orgMembership = {
    findMany: vi.fn(async () => [{ organizationId: "org-1", organization }]),
    groupBy: vi.fn(async () => []),
    updateMany: vi.fn(),
  };
  const tx = {
    user: { update: vi.fn(async () => ({ role: "USER" })) },
    chatChannelDirtyMark: { createMany: vi.fn() },
    $queryRaw: vi.fn(async () => [
      { id: "m-1", organizationId: "org-1", role: "OWNER", status: "ACTIVE" },
    ]),
    orgMembership,
  };
  // Outside the transaction the person owns nothing: only `tx` sees the change.
  const db = erasureClient(tx, {});

  const refused = scrubUser(db as never, "u1");

  await expect(refused).rejects.toBeInstanceOf(ErasureBlockedBySoleOwnerError);
  await expect(refused).rejects.toMatchObject({
    organizations: [organization],
  });
  expect(orgMembership.updateMany).not.toHaveBeenCalled();
});
