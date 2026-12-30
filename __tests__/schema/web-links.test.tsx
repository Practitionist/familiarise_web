/**
 * Links must be http or https: every door that takes a typed public link, and a
 * profile holding an older stored value, which still renders without that link.
 */
import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";

import { ProfileHeader } from "@/app/explore/experts/[expertId]/components/ProfileHeader";
import type { ExpertDetailData } from "@/app/explore/experts/[expertId]/types";
import { expertSettingsSaveSchema } from "@/schemas/expert-settings";
import {
  CreateOrganizationPayloadSchema,
  PatchOrganizationPayloadSchema,
} from "@/schemas/organizations";
import {
  githubUrlSchema,
  linkedinUrlSchema,
  twitterUrlSchema,
  websiteUrlSchema,
} from "@/schemas/user";
import { AchievementCreateInputSchema } from "@/utils/onboarding";

const settingsField = (name: keyof typeof expertSettingsSaveSchema.shape) =>
  expertSettingsSaveSchema.shape[name];

const doors = [
  ["website", websiteUrlSchema, "example.com/me"],
  ["linkedin", linkedinUrlSchema, "linkedin.com/in/me"],
  ["twitter", twitterUrlSchema, "x.com/me"],
  ["github", githubUrlSchema, "github.com/me"],
  ["settings website", settingsField("websiteUrl"), "example.com/me"],
  ["settings linkedin", settingsField("linkedinUrl"), "linkedin.com/in/me"],
  ["settings twitter", settingsField("twitterUrl"), "x.com/me"],
  ["settings github", settingsField("githubUrl"), "github.com/me"],
  ["settings intro video", settingsField("videoIntroUrl"), "youtu.be/me"],
  ["achievement link", AchievementCreateInputSchema.shape.url, "example.com/a"],
  [
    "achievement image",
    AchievementCreateInputSchema.shape.imageUrl,
    "example.com/a.png",
  ],
  [
    "new organisation website",
    CreateOrganizationPayloadSchema.shape.website,
    "example.com",
  ],
  [
    "organisation settings website",
    PatchOrganizationPayloadSchema.shape.website,
    "example.com",
  ],
] as const;

it.each(doors)("%s: links must be http or https", (_door, schema, path) => {
  expect(schema.safeParse(`https://${path}`).success).toBe(true);
  expect(schema.safeParse(`http://${path}`).success).toBe(true);
  expect(schema.safeParse(`ftp://${path}`).success).toBe(false);
});

describe("a profile with older stored links", () => {
  it("renders, linking only web links that lead where their label says", () => {
    const expert = {
      tags: [],
      subDomains: [],
      domain: { name: "Engineering" },
      publishedRating: null,
      coverImagePath: null,
      websiteUrl: "ftp://example.com/me",
      twitterUrl: "https://x.com/me",
      githubUrl: "https://example.com/github.com/me",
    } as unknown as ExpertDetailData;

    render(
      <ProfileHeader
        userDetails={{
          name: "Asha Rao",
          image: null,
          profileDisplayImage: null,
          timezone: "Asia/Kolkata",
          linkedinUrl: null,
        }}
        expertDetails={expert}
        reviewCount={0}
      />,
    );

    expect(screen.getByRole("link", { name: "Twitter" })).toHaveAttribute(
      "href",
      "https://x.com/me",
    );
    expect(screen.queryByRole("link", { name: "Website" })).toBeNull();
    expect(screen.queryByRole("link", { name: "GitHub" })).toBeNull();
  });
});
