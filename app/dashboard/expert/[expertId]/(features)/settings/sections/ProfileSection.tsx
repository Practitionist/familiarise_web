"use client";

import { OfferingFormat } from "@prisma/client";
import { Checkbox } from "components/ui/checkbox";
import { Input } from "components/ui/input";
import { Label } from "components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "components/ui/select";
import { SHORT_FORM_TEXT_MAX } from "@/schemas/user";
import { Textarea } from "components/ui/textarea";
import { type Dispatch, type SetStateAction } from "react";
import { Panel } from "@/components/dashboard/Panel";
import {
  CommaListInput,
  SettingsField,
} from "@/components/dashboard/SettingsFields";
import {
  ProfileMediaSection,
  type ProfileMediaChange,
  type ProfileMediaValues,
} from "@/components/profile/ProfileMediaSection";
import { MultiSelect } from "../../../components/MultiSelect";
import type { Domain, FormData } from "../settings";
import { SITE_LINK_MESSAGE, siteLink } from "@/schemas/url";

export interface Option {
  value: string;
  label: string;
}

interface ProfileSectionProps {
  formData: FormData;
  setFormData: Dispatch<SetStateAction<FormData>>;
  domains: Domain[];
  subDomainOptions: Option[];
  tagOptions: Option[];
  onInputChange: (
    e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>,
  ) => void;
  onDomainChange: (value: string, e?: Event) => void;
  onSubDomainChange: (values: string[]) => void;
  onTagChange: (values: string[]) => void;
  media: ProfileMediaValues;
  onMediaChange: (change: ProfileMediaChange) => void;
}

const FORMAT_LABEL: Record<OfferingFormat, string> = {
  ONE_ON_ONE: "1:1 sessions",
  GROUP: "Group sessions",
  ASYNC_REVIEW: "Async review (code or document)",
};

/**
 * The Profile page's panels: photos and video, about you, what you help with
 * and links. The media uploaders save on their own, outside the settings PUT.
 * Presentational only: form state lives in useExpertSettingsForm.
 */
export function ProfileSection({
  formData,
  setFormData,
  domains,
  subDomainOptions,
  tagOptions,
  onInputChange,
  onDomainChange,
  onSubDomainChange,
  onTagChange,
  media,
  onMediaChange,
}: ProfileSectionProps) {
  const grid = "grid gap-5 lg:grid-cols-2";

  return (
    <>
      <Panel title="Photos and video" padded>
        <ProfileMediaSection values={media} onChange={onMediaChange} />
      </Panel>

      <Panel title="About you" padded>
        <div className={grid}>
          <SettingsField
            id="professionalHeadline"
            label="Professional headline"
            hint={`${formData.headline?.length || 0}/120 characters`}
            wide
          >
            <Input
              id="professionalHeadline"
              name="headline"
              value={formData.headline}
              onChange={onInputChange}
              placeholder="e.g., Senior Software Engineer | 10+ Years in AI/ML"
              maxLength={120}
            />
          </SettingsField>
          <SettingsField
            id="professionalSummary"
            label="Professional summary"
            wide
          >
            <Textarea
              id="professionalSummary"
              name="description"
              value={formData.description}
              onChange={onInputChange}
              placeholder="Share your professional journey, achievements, and what learners can expect when working with you..."
              className="min-h-32"
            />
          </SettingsField>
          <SettingsField id="experience" label="Years of experience">
            <Input
              id="experience"
              name="experience"
              type="number"
              min="0"
              max="100"
              step="0.5"
              value={formData.experience}
              onChange={onInputChange}
              placeholder="Years of experience (e.g. 5.5)"
            />
          </SettingsField>
          <SettingsField
            id="mentoringStyle"
            label="Mentoring style"
            hint={`${formData.mentoringStyle?.length || 0}/${SHORT_FORM_TEXT_MAX} characters`}
          >
            <Textarea
              id="mentoringStyle"
              name="mentoringStyle"
              value={formData.mentoringStyle}
              onChange={onInputChange}
              placeholder="Describe how you approach mentoring sessions (e.g., hands-on, structured, conversational...)"
              className="h-24"
              maxLength={SHORT_FORM_TEXT_MAX}
            />
          </SettingsField>
        </div>
      </Panel>

      <Panel title="What you help with" padded>
        <div className={grid}>
          <SettingsField id="domain" label="Field of expertise">
            <Select
              value={formData.domainId || ""}
              onValueChange={onDomainChange}
            >
              <SelectTrigger id="domain">
                <SelectValue placeholder="Select your field" />
              </SelectTrigger>
              <SelectContent>
                {[...(domains || [])]
                  .sort((a, b) => a.name.localeCompare(b.name))
                  .map((domain) => (
                    <SelectItem key={domain.id} value={domain.id}>
                      {domain.name}
                    </SelectItem>
                  ))}
              </SelectContent>
            </Select>
          </SettingsField>
          <SettingsField label="Specialties">
            <MultiSelect
              label="Specialties"
              options={subDomainOptions}
              selected={formData.subDomainIds || []}
              onChange={onSubDomainChange}
              placeholder="Select your specialties"
            />
          </SettingsField>
          <SettingsField label="Skills">
            <MultiSelect
              label="Skills"
              options={tagOptions}
              selected={formData.tagIds || []}
              onChange={onTagChange}
              placeholder="Add your skills"
            />
          </SettingsField>
          <SettingsField id="tools" label="Tools and technologies">
            <CommaListInput
              id="tools"
              value={formData.toolsAndTechnologies ?? []}
              onChange={(toolsAndTechnologies) =>
                setFormData((prev) => ({ ...prev, toolsAndTechnologies }))
              }
              placeholder="React, Python, AWS (comma-separated)"
            />
          </SettingsField>
          <SettingsField id="languages" label="Languages spoken">
            <CommaListInput
              id="languages"
              value={formData.languages ?? []}
              onChange={(languages) =>
                setFormData((prev) => ({ ...prev, languages }))
              }
              placeholder="English, Hindi, Spanish (comma-separated)"
            />
          </SettingsField>
          <fieldset>
            <legend className="text-sm font-medium">Session types</legend>
            <p className="text-xs text-muted-foreground">
              Select the types of sessions you offer
            </p>
            <div className="mt-1">
              {Object.values(OfferingFormat).map((type) => (
                <div key={type} className="flex min-h-10 items-center gap-3">
                  <Checkbox
                    id={`session-${type}`}
                    checked={formData.offeringFormats?.includes(type)}
                    onCheckedChange={(checked) => {
                      setFormData((prev) => ({
                        ...prev,
                        offeringFormats: checked
                          ? [...(prev.offeringFormats || []), type]
                          : (prev.offeringFormats || []).filter(
                              (t) => t !== type,
                            ),
                      }));
                    }}
                  />
                  <Label
                    htmlFor={`session-${type}`}
                    className="cursor-pointer py-2"
                  >
                    {FORMAT_LABEL[type]}
                  </Label>
                </div>
              ))}
            </div>
          </fieldset>
        </div>
      </Panel>

      <Panel title="Links" padded>
        <div className={grid}>
          <SettingsField
            id="videoIntroUrl"
            label="Video introduction URL"
            hint={
              media.introVideo
                ? "Your uploaded intro video is shown instead of this link."
                : "Shown as a link when you haven't uploaded an intro video."
            }
            wide
          >
            <Input
              id="videoIntroUrl"
              name="videoIntroUrl"
              value={formData.videoIntroUrl}
              onChange={onInputChange}
              placeholder="https://youtube.com/watch?v=..."
              type="url"
              aria-describedby="videoIntroUrl-hint"
            />
          </SettingsField>
          {(
            [
              ["websiteUrl", "Website", "https://your-portfolio.com", null],
              [
                "linkedinUrl",
                "LinkedIn",
                "https://linkedin.com/in/username",
                "linkedin",
              ],
              ["githubUrl", "GitHub", "https://github.com/username", "github"],
              ["twitterUrl", "Twitter/X", "https://twitter.com/username", "x"],
            ] as const
          ).map(([name, label, placeholder, site]) => {
            const value = formData[name];
            const refused = site && value.trim() && !siteLink(site, value);
            return (
              <SettingsField
                key={name}
                id={name}
                label={label}
                hint={
                  refused
                    ? `${SITE_LINK_MESSAGE[site]}. This one is not shown on your profile.`
                    : undefined
                }
              >
                <Input
                  id={name}
                  name={name}
                  value={value}
                  onChange={onInputChange}
                  placeholder={placeholder}
                  type="url"
                  aria-invalid={refused ? true : undefined}
                  aria-describedby={refused ? `${name}-hint` : undefined}
                />
              </SettingsField>
            );
          })}
        </div>
      </Panel>
    </>
  );
}
