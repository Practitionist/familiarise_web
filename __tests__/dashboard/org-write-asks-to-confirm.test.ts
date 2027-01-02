/**
 * @vitest-environment jsdom
 */

import { expect, it, vi } from "vitest";
import { orgApi, sendJson } from "@/lib/dashboard/org-commerce/request";
import { refuseNextWriteAsStale } from "../fixtures/stale-sign-in";

it("opens the sign-in dialog on an old sign-in, then sends the same change again", async () => {
  global.fetch = vi.fn(async () => Response.json({ ok: true }));
  const { signIn, writes } = refuseNextWriteAsStale();

  await expect(
    sendJson(orgApi("org-1", "webhooks"), "POST", { url: "https://a.test" }),
  ).resolves.toEqual({ ok: true });

  expect(signIn).toHaveBeenCalledTimes(1);
  expect(writes).toEqual([
    { url: "https://a.test" },
    { url: "https://a.test" },
  ]);
});
