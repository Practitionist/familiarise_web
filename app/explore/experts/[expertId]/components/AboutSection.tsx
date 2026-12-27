"use client";

import { User } from "@prisma/client";
import type { ExpertDetailData } from "../types";
import { webHref } from "@/schemas/url";
import { DetailsSection } from "@/components/explore/details/DetailsSection";
import { SUBTITLE, TEXT_LINK } from "@/components/explore/details/styles";

interface AboutSectionProps {
  userDetails: Pick<User, "name">;
  expertDetails: ExpertDetailData;
}

/**
 * Returns true if `value` is a non-empty string that isn't one of the
 * placeholder sentinels users/seeds sometimes leave behind ("none", "n/a", …).
 */
const isRealDescription = (
  value: string | null | undefined,
): value is string => {
  if (!value) return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  return !/^(none|n\/?a|na|null|nil|tbd|-+|\.+)$/i.test(trimmed);
};

/** What the About section has to say; all empty means no section and no menu entry. */
export function aboutContent(expert: ExpertDetailData) {
  // An uploaded intro video plays here; a pasted URL is the fallback link.
  const uploadedVideo = webHref(expert.videoIntroPath);
  const introVideo = uploadedVideo ? null : webHref(expert.videoIntroUrl);
  const description = isRealDescription(expert.description)
    ? expert.description.trim()
    : null;
  const mentoringStyle = isRealDescription(expert.mentoringStyle)
    ? expert.mentoringStyle.trim()
    : null;
  const skills = [...(expert.subDomains ?? []), ...(expert.tags ?? [])].map(
    (item) => item.name,
  );
  const tools = (expert.toolsAndTechnologies ?? []).filter(Boolean);
  const rows = [
    { label: "Skills and specialties", values: [...new Set(skills)] },
    { label: "Tools and technologies", values: tools },
  ].filter((row) => row.values.length > 0);
  return {
    uploadedVideo,
    introVideo,
    description,
    mentoringStyle,
    rows,
    present: Boolean(
      uploadedVideo ||
      introVideo ||
      description ||
      mentoringStyle ||
      rows.length,
    ),
  };
}

/** "Intro video · 1 min 40 sec", or without the length when it is unknown. */
function videoCaption(seconds: number | null | undefined): string {
  if (!seconds) return "Intro video";
  const minutes = Math.floor(seconds / 60);
  const rest = Math.round(seconds % 60);
  const length = [minutes && `${minutes} min`, rest && `${rest} sec`]
    .filter(Boolean)
    .join(" ");
  return `Intro video · ${length}`;
}

export function AboutSection({
  userDetails,
  expertDetails,
}: AboutSectionProps) {
  const about = aboutContent(expertDetails);
  if (!about.present) return null;

  return (
    <DetailsSection id="about" title="About">
      {about.description && (
        <p className="max-w-[34em] whitespace-pre-line break-words text-fluid-lg [@media(min-width:1700px)]:text-2xl/relaxed">
          {about.description}
        </p>
      )}
      {about.mentoringStyle && (
        <div className="mt-7">
          <h3 className={SUBTITLE}>How they work</h3>
          <p className="mt-2.5 max-w-[34em] whitespace-pre-line break-words text-fluid-lg">
            {about.mentoringStyle}
          </p>
        </div>
      )}
      {about.uploadedVideo && (
        <figure className="mt-7 max-w-3xl">
          <video
            src={about.uploadedVideo}
            controls
            playsInline
            preload="metadata"
            className="aspect-video w-full rounded-[22px] bg-black"
            aria-label={`Intro video from ${userDetails.name ?? "this expert"}`}
          />
          <figcaption className="mt-2 text-sm font-semibold">
            {videoCaption(expertDetails.videoIntroDurationSeconds)}
          </figcaption>
        </figure>
      )}
      {about.introVideo && (
        <a
          href={about.introVideo}
          target="_blank"
          rel="noopener noreferrer"
          className={`${TEXT_LINK} mt-4`}
        >
          Watch intro video
        </a>
      )}
      {about.rows.length > 0 && (
        <dl className="mt-7">
          {about.rows.map((row) => (
            <div
              key={row.label}
              className="grid gap-x-6 gap-y-2 border-t-[1.5px] border-page-line py-5 last:border-b-[1.5px] md:grid-cols-[11rem_minmax(0,1fr)]"
            >
              <dt className="font-bold">{row.label}</dt>
              <dd className="break-words">{row.values.join(", ")}</dd>
            </div>
          ))}
        </dl>
      )}
    </DetailsSection>
  );
}
