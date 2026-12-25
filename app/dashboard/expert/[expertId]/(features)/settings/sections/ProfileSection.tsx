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
import {
  useState,
  useEffect,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from "react";
import { Panel } from "@/components/dashboard/Panel";
import {
  ProfileMediaSection,
  type ProfileMediaChange,
  type ProfileMediaValues,
} from "@/components/profile/ProfileMediaSection";
import { MultiSelect } from "../../../components/MultiSelect";
import type { Domain, FormData } from "../settings";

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

/** A comma-separated field as the list it is saved as. */
const toList = (raw: string) =>
  raw
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);

const FORMAT_LABEL: Record<OfferingFormat, string> = {
  ONE_ON_ONE: "1:1 sessions",
  GROUP: "Group sessions",
  ASYNC_REVIEW: "Async review (code or document)",
};

function Field({
  id,
  label,
  hint,
  wide,
  children,
}: Readonly<{
  /** The control's id; left out for a control that names itself. */
  id?: string;
  label: string;
  hint?: ReactNode;
  wide?: boolean;
  children: ReactNode;
}>) {
  return (
    <div className={wide ? "space-y-1.5 md:col-span-2" : "space-y-1.5"}>
      <Label htmlFor={id} className="block">
        {label}
      </Label>
      {children}
      {hint && (
        <p id={`${id}-hint`} className="text-xs text-muted-foreground">
          {hint}
        </p>
      )}
    </div>
  );
}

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
  // The typed text is kept apart from the list so that a comma can be typed.
  const [languagesInput, setLanguagesInput] = useState(() =>
    (formData.languages || []).join(", "),
  );
  const [toolsInput, setToolsInput] = useState(() =>
    (formData.toolsAndTechnologies || []).join(", "),
  );
  // A reset or a reload replaces the list; the text follows only when it differs.
  useEffect(() => {
    const next = (formData.languages || []).join(", ");
    setLanguagesInput((typed) =>
      toList(typed).join(", ") === next ? typed : next,
    );
  }, [formData.languages]);
  useEffect(() => {
    const next = (formData.toolsAndTechnologies || []).join(", ");
    setToolsInput((typed) =>
      toList(typed).join(", ") === next ? typed : next,
    );
  }, [formData.toolsAndTechnologies]);

  const grid = "grid gap-5 md:grid-cols-2";

  return (
    <>
      <Panel title="Photos and video" padded>
        <ProfileMediaSection values={media} onChange={onMediaChange} />
      </Panel>

      <Panel title="About you" padded>
        <div className={grid}>
          <Field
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
          </Field>
          <Field id="professionalSummary" label="Professional summary" wide>
            <Textarea
              id="professionalSummary"
              name="description"
              value={formData.description}
              onChange={onInputChange}
              placeholder="Share your professional journey, achievements, and what learners can expect when working with you..."
              className="min-h-32"
            />
          </Field>
          <Field id="experience" label="Years of experience">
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
          </Field>
          <Field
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
          </Field>
        </div>
      </Panel>

      <Panel title="What you help with" padded>
        <div className={grid}>
          <Field id="domain" label="Field of expertise">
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
          </Field>
          <Field label="Specialties">
            <MultiSelect
              label="Specialties"
              options={subDomainOptions}
              selected={formData.subDomainIds || []}
              onChange={onSubDomainChange}
              placeholder="Select your specialties"
            />
          </Field>
          <Field label="Skills">
            <MultiSelect
              label="Skills"
              options={tagOptions}
              selected={formData.tagIds || []}
              onChange={onTagChange}
              placeholder="Add your skills"
            />
          </Field>
          <Field id="tools" label="Tools and technologies">
            <Input
              id="tools"
              value={toolsInput}
              onChange={(e) => {
                setToolsInput(e.target.value);
                const toolsAndTechnologies = toList(e.target.value);
                setFormData((prev) => ({ ...prev, toolsAndTechnologies }));
              }}
              placeholder="React, Python, AWS (comma-separated)"
            />
          </Field>
          <Field id="languages" label="Languages spoken">
            <Input
              id="languages"
              value={languagesInput}
              onChange={(e) => {
                setLanguagesInput(e.target.value);
                const languages = toList(e.target.value);
                setFormData((prev) => ({ ...prev, languages }));
              }}
              placeholder="English, Hindi, Spanish (comma-separated)"
            />
          </Field>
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
          <Field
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
          </Field>
          {(
            [
              ["websiteUrl", "Website", "https://your-portfolio.com"],
              ["linkedinUrl", "LinkedIn", "https://linkedin.com/in/username"],
              ["githubUrl", "GitHub", "https://github.com/username"],
              ["twitterUrl", "Twitter/X", "https://twitter.com/username"],
            ] as const
          ).map(([name, label, placeholder]) => (
            <Field key={name} id={name} label={label}>
              <Input
                id={name}
                name={name}
                value={formData[name]}
                onChange={onInputChange}
                placeholder={placeholder}
                type="url"
              />
            </Field>
          ))}
        </div>
      </Panel>
    </>
  );
}
