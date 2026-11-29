/**
 * The public profile's media: the cover image heads the profile, an uploaded
 * intro video plays inline with `preload="metadata"`, a pasted URL is the
 * fallback link only when nothing was uploaded, and a certification with a
 * file shows a "Document on file" badge that links nowhere.
 */

import { render, screen, within } from "@testing-library/react";

import { AboutSection } from "@/app/explore/experts/[consultantId]/components/AboutSection";
import { ExperienceSection } from "@/app/explore/experts/[consultantId]/components/ExperienceSection";
import { ProfileHeader } from "@/app/explore/experts/[consultantId]/components/ProfileHeader";
import type { ConsultantDetailData } from "@/app/explore/experts/[consultantId]/types";

const MEDIA = "https://proj.supabase.co/storage/v1/object/public/profile-media";

const consultant = (over: Partial<ConsultantDetailData>) =>
  ({
    description: "Ten years building payment systems.",
    headline: "Payments engineer",
    tags: [],
    subDomains: [],
    domain: { name: "Engineering" },
    experience: 10,
    toolsAndTechnologies: [],
    mentoringStyle: null,
    isVerified: true,
    publishedRatingOneToOne: null,
    publishedRatingGroup: null,
    ratedClientsOneToOne: 0,
    ratedEventsGroup: 0,
    coverImagePath: null,
    videoIntroPath: null,
    videoIntroUrl: null,
    ...over,
  }) as unknown as ConsultantDetailData;

const user = {
  name: "Asha Rao",
  image: null,
  profileDisplayImage: null,
  timezone: "Asia/Kolkata",
  linkedinUrl: null,
};

describe("ProfileHeader", () => {
  it("renders the cover image as the header when one is uploaded", () => {
    const { container } = render(
      <ProfileHeader
        userDetails={user}
        consultantDetails={consultant({
          coverImagePath: `${MEDIA}/covers/cp1/a.jpg`,
        })}
        reviewCount={0}
      />,
    );
    const cover = container.querySelector("img");
    expect(cover?.getAttribute("src")).toContain(
      encodeURIComponent(`${MEDIA}/covers/cp1/a.jpg`),
    );
  });

  it("renders no cover without one", () => {
    const { container } = render(
      <ProfileHeader
        userDetails={user}
        consultantDetails={consultant({})}
        reviewCount={0}
      />,
    );
    expect(container.querySelector(".aspect-\\[4\\/1\\]")).toBeNull();
  });
});

describe("AboutSection intro video", () => {
  it("plays the uploaded video inline and drops the pasted link", () => {
    render(
      <AboutSection
        userDetails={user}
        consultantDetails={consultant({
          videoIntroPath: `${MEDIA}/intro/cp1/v.mp4`,
          videoIntroUrl: "https://youtube.com/watch?v=old",
        })}
      />,
    );
    const player = screen.getByLabelText("Intro video from Asha Rao");
    expect(player.tagName).toBe("VIDEO");
    expect(player.getAttribute("src")).toBe(`${MEDIA}/intro/cp1/v.mp4`);
    expect(player.getAttribute("preload")).toBe("metadata");
    expect(screen.queryByText("Watch intro video")).toBeNull();
  });

  it("falls back to the pasted URL when nothing was uploaded", () => {
    render(
      <AboutSection
        userDetails={user}
        consultantDetails={consultant({
          videoIntroUrl: "https://youtube.com/watch?v=old",
        })}
      />,
    );
    expect(screen.queryByLabelText("Intro video from Asha Rao")).toBeNull();
    expect(
      screen.getByText("Watch intro video").closest("a")?.getAttribute("href"),
    ).toBe("https://youtube.com/watch?v=old");
  });
});

describe("ExperienceSection certificate badge", () => {
  const cert = (id: string, documentOnFile: boolean) => ({
    id,
    name: `Cert ${id}`,
    issuingOrganization: "AWS",
    issueDate: new Date("2024-01-01"),
    expiryDate: null,
    credentialId: null,
    credentialUrl: null,
    userId: "u1",
    createdAt: new Date(),
    updatedAt: new Date(),
    documentOnFile,
  });

  it("shows the badge beside a certification with a file, as plain text", () => {
    render(
      <ExperienceSection
        workExperiences={[]}
        education={[]}
        certifications={[cert("a", true), cert("b", false)]}
      />,
    );
    const filed = screen.getByText("Cert a").parentElement!.parentElement!;
    const badge = within(filed).getByText("Document on file");
    expect(badge.closest("a")).toBeNull();
    const unfiled = screen.getByText("Cert b").parentElement!.parentElement!;
    expect(within(unfiled).queryByText("Document on file")).toBeNull();
  });
});
