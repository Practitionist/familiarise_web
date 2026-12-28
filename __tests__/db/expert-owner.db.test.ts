/** The owner lookup an operator's Studio view reads through, on real Postgres. */
import { expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { readExpertOwnerUserId } from "../../lib/data/expert-owner";
import { seedHost } from "./booking/harness";

it("answers the profile's owner, and null for an unknown profile", async () => {
  const { userId, expertProfileId } = await seedHost();
  await expect(readExpertOwnerUserId(expertProfileId)).resolves.toBe(userId);
  await expect(
    readExpertOwnerUserId("0190a000-0000-7000-8000-000000000001"),
  ).resolves.toBeNull();
});
