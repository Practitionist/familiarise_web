import { describe, expect, it } from "vitest";

import {
  githubUrlSchema,
  linkedinUrlSchema,
  twitterUrlSchema,
} from "@/schemas/user";
import { expertSettingsSaveSchema } from "@/schemas/expert-settings";
import { SITE_LINK_MESSAGE, siteLink } from "@/schemas/url";

const settings = expertSettingsSaveSchema.shape;

const doors = [
  ["linkedin", "linkedin.com", linkedinUrlSchema, settings.linkedinUrl],
  ["x", "x.com", twitterUrlSchema, settings.twitterUrl],
  ["x", "twitter.com", twitterUrlSchema, settings.twitterUrl],
  ["github", "github.com", githubUrlSchema, settings.githubUrl],
] as const;

describe.each(doors)("a %s link on %s", (site, host, onboarding, saved) => {
  it.each([
    `https://${host}/me`,
    `https://www.${host}/me?tab=1`,
    `https://${host.toUpperCase()}/me`,
  ])("takes %s in onboarding and settings", (link) => {
    for (const door of [onboarding, saved]) expect(door.parse(link)).toBe(link);
  });

  it.each([
    `https://example.com/${host}`,
    `https://${host}.example.com/me`,
    `https://not${host}/me`,
    `https://${host}@example.com/me`,
    `https://example.com/?next=https://${host}/me`,
    `ftp://${host}/me`,
    "my profile",
  ])("refuses %s and says what to enter", (link) => {
    for (const door of [onboarding, saved])
      expect(door.safeParse(link).error?.issues[0]?.message).toBe(
        SITE_LINK_MESSAGE[site],
      );
    expect(siteLink(site, link)).toBeNull();
  });

  it("saves an http link as https", () => {
    for (const door of [onboarding, saved])
      expect(door.parse(` http://${host}/me `)).toBe(`https://${host}/me`);
  });

  it("may be left empty", () => {
    for (const door of [onboarding, saved]) expect(door.parse("")).toBe("");
    expect(saved.parse(null)).toBeNull();
  });
});
