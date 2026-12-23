/**
 * @vitest-environment node
 */

/** The commit builds column values and the sweep parses them with one helper pair, matching supabase-js. */

import { describe, expect, it } from "vitest";
import { createClient } from "@supabase/supabase-js";

import {
  publicObjectUrl,
  storagePathFromPublicUrl,
} from "@/lib/storage/public-object-url";

const BASE = "https://proj.supabase.co";

describe("publicObjectUrl", () => {
  it.each([BASE, `${BASE}/`])(
    "matches supabase-js getPublicUrl for %s, so stored values parse",
    (base) => {
      const client = createClient(base, "anon-key");
      const path = "avatars/u1/11111111-2222-4333-8444-555555555555.png";
      const expected = client.storage.from("profile-images").getPublicUrl(path)
        .data.publicUrl;
      expect(publicObjectUrl(base, "profile-images", path)).toBe(expected);
      expect(storagePathFromPublicUrl(base, "profile-images", expected)).toBe(
        path,
      );
    },
  );
});

describe("storagePathFromPublicUrl", () => {
  it.each([
    ["an external avatar", "https://lh3.googleusercontent.com/a/photo"],
    [
      "another bucket",
      `${BASE}/storage/v1/object/public/plan-images/class-plans/p1/a.png`,
    ],
    [
      "another project",
      "https://other.supabase.co/storage/v1/object/public/profile-images/a.png",
    ],
    [
      "a traversal",
      `${BASE}/storage/v1/object/public/profile-images/a/../b.png`,
    ],
    ["the bucket root", `${BASE}/storage/v1/object/public/profile-images/`],
  ])("names nothing for %s", (_label, url) => {
    expect(storagePathFromPublicUrl(BASE, "profile-images", url)).toBeNull();
  });

  it("drops a cache-busting query", () => {
    expect(
      storagePathFromPublicUrl(
        BASE,
        "profile-images",
        `${BASE}/storage/v1/object/public/profile-images/display/u1/a.webp?v=2`,
      ),
    ).toBe("display/u1/a.webp");
  });
});
