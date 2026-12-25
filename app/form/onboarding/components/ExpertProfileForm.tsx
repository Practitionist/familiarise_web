import React, { useState, useEffect, useMemo, useCallback, useId } from "react";
import { scrollToFirstErrorSoon } from "@/lib/forms/scroll-to-first-error";
import { FieldError } from "@/components/ui/field-error";
import { useForm, Controller } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Loader2 } from "lucide-react";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { LONG_FORM_TEXT_MAX, PersonalInfoAndRole } from "@/schemas/user";
import { Domain, SubDomain, Tag } from "@/schemas/plans";
import {
  ExpertProfileFormSchema,
  OnboardingFormData,
} from "@/utils/onboarding";
import { validateTagName } from "@/utils/contentValidation";
import { cn } from "@/utils/tailwind";
import type { Resolver } from "react-hook-form";
import { z } from "zod";
import {
  AREA,
  Chips,
  FIELD,
  LABEL,
  MUTED,
  Panel,
  PRIMARY_BUTTON,
  SECONDARY_BUTTON,
  STEP_BUTTON,
  StepActions,
} from "@/components/onboarding/parts";

interface Props {
  onNext: (data: Partial<OnboardingFormData>) => void;
  onBack: () => void;
  /** Field-level autosave: unsubmitted edits on this tab. */
  onDraftChange?: (partial: Record<string, unknown>) => void;
  initialData: Partial<OnboardingFormData>;
  /** Shown between the form and the buttons: the optional background. */
  children?: React.ReactNode;
  personalInfo: PersonalInfoAndRole;
}

type FormData = z.infer<typeof ExpertProfileFormSchema>;

const ExpertProfileForm: React.FC<Props> = ({
  onNext,
  onBack,
  onDraftChange,
  initialData,
  personalInfo: _personalInfo,
  children,
}) => {
  const [domains, setDomains] = useState<Domain[]>([]);
  const [subDomains, setSubDomains] = useState<SubDomain[]>([]);
  const [tags, setTags] = useState<Tag[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [customTagInput, setCustomTagInput] = useState("");
  const [customTagError, setCustomTagError] = useState<string | null>(null);
  const [isAddingTag, setIsAddingTag] = useState(false);

  const {
    register,
    handleSubmit,
    control,
    watch,
    reset,
    formState: { errors },
  } = useForm<FormData>({
    // zodResolver infers slightly different optionality for .default() fields
    // (e.g., languages: string[] vs string[] | undefined). This targeted assertion
    // bridges the gap without opting out of type checking entirely.
    resolver: zodResolver(ExpertProfileFormSchema) as Resolver<FormData>,
    mode: "onChange",
    defaultValues: {
      description: "",
      headline: "",
      experience: 0,
      scheduleType: "WEEKLY",
      domain: { id: "", name: "" },
      subDomains: [],
      tags: [],
      weeklySlots: [],
      customSlots: [],
      ...initialData,
    },
  });

  const formId = useId();
  const selectedDomain = watch("domain");

  // Availability belongs to a later step; its defaults here must not
  // overwrite the slots already in the draft.
  useEffect(() => {
    if (!onDraftChange) return;
    const subscription = watch((values) => {
      const {
        weeklySlots: _weekly,
        customSlots: _custom,
        scheduleType: _scheduleType,
        ...profile
      } = values;
      onDraftChange(profile);
    });
    return () => subscription.unsubscribe();
  }, [watch, onDraftChange]);

  // Filter subdomains and tags based on selected domain
  const filteredSubDomains = useMemo(() => {
    return subDomains.filter((sub) => sub.domainId === selectedDomain?.id);
  }, [subDomains, selectedDomain]);

  const filteredTags = useMemo(() => {
    return tags.filter((tag) => tag.domainId === selectedDomain?.id);
  }, [tags, selectedDomain]);

  // Sync form values when initialData changes (for back navigation)
  useEffect(() => {
    if (initialData && Object.keys(initialData).length > 0) {
      reset({
        description: "",
        headline: "",
        experience: 0,
        scheduleType: "WEEKLY",
        domain: { id: "", name: "" },
        subDomains: [],
        tags: [],
        weeklySlots: [],
        customSlots: [],
        ...initialData,
      });
    }
  }, [initialData, reset]);

  const fetchMetadata = useCallback(async () => {
    setIsLoading(true);
    setError(null);
    try {
      const response = await fetch("/api/user/experts/meta");
      if (!response.ok) {
        throw new Error("Failed to fetch metadata");
      }
      const { data } = await response.json();
      setDomains(data.domains);
      setSubDomains(data.subdomains);
      setTags(data.tags);
    } catch (error) {
      console.error("Error fetching metadata:", error);
      setError("Failed to load form data. Please try again.");
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchMetadata();
  }, [fetchMetadata]);

  const onSubmit = (data: FormData) => {
    onNext(data);
  };

  const addCustomTag = useCallback(
    async (
      name: string,
      tagsField: { value?: Tag[]; onChange: (v: Tag[]) => void },
    ) => {
      const trimmed = name.trim();
      if (!trimmed || !selectedDomain?.id) return;

      // Validate on the client side first
      const validation = validateTagName(trimmed);
      if (!validation.valid) {
        setCustomTagError(validation.error ?? "Invalid skill name");
        return;
      }
      setCustomTagError(null);

      // Check if already in the available tags or selected
      const existing = tags.find(
        (t) =>
          t.name.toLowerCase() === trimmed.toLowerCase() &&
          t.domainId === selectedDomain.id,
      );
      if (existing) {
        if (!tagsField.value?.some((t) => t.id === existing.id)) {
          tagsField.onChange([...(tagsField.value || []), existing]);
        }
        setCustomTagInput("");
        return;
      }

      setIsAddingTag(true);
      try {
        const res = await fetch("/api/user/content/tags", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: trimmed, domainId: selectedDomain.id }),
        });
        if (!res.ok) {
          const data = await res.json().catch(() => null);
          setCustomTagError(data?.error ?? "Failed to add skill");
          return;
        }
        const { tag } = await res.json();
        setTags((prev) => [...prev, tag]);
        tagsField.onChange([...(tagsField.value || []), tag]);
        setCustomTagInput("");
        setCustomTagError(null);
      } catch (err) {
        console.error("Failed to create custom tag:", err);
        setCustomTagError("Failed to add skill. Please try again.");
      } finally {
        setIsAddingTag(false);
      }
    },
    [selectedDomain?.id, tags],
  );

  if (isLoading || error) {
    return (
      <div className="space-y-5">
        <Panel title="What you can help with">
          {error ? (
            <div className="space-y-4">
              <p role="alert" className="font-semibold text-red-700">
                {error}
              </p>
              <button
                type="button"
                className={PRIMARY_BUTTON}
                onClick={fetchMetadata}
              >
                Try again
              </button>
            </div>
          ) : (
            <div
              className="space-y-4"
              aria-busy="true"
              aria-label="Loading form data"
            >
              {[1, 2, 3, 4].map((i) => (
                <div
                  key={i}
                  className="h-12 animate-pulse rounded-xl bg-zinc-200"
                />
              ))}
            </div>
          )}
        </Panel>
        <StepActions onBack={onBack}>{null}</StepActions>
      </div>
    );
  }

  return (
    <div className="space-y-5">
      <form
        id={formId}
        onSubmit={handleSubmit(onSubmit, () => scrollToFirstErrorSoon())}
        className="space-y-5"
      >
        <Panel title="What you can help with">
          <div className="grid gap-5 md:grid-cols-2 md:gap-x-6">
            <div className="space-y-2 md:col-span-2">
              <Label htmlFor="description" className={LABEL}>
                About your work
              </Label>
              <Textarea
                id="description"
                {...register("description")}
                rows={4}
                maxLength={LONG_FORM_TEXT_MAX}
                className={AREA}
              />
              <p className={cn("text-[0.9375rem]", MUTED)}>
                Say what you do, and what a learner can ask you.
              </p>
              <FieldError message={errors.description?.message} />
            </div>

            <div className="space-y-2">
              <Label htmlFor="headline" className={LABEL}>
                Headline (optional)
              </Label>
              <Input
                id="headline"
                {...register("headline")}
                placeholder="For example, Senior software engineer"
                className={FIELD}
              />
              <p className={cn("text-[0.9375rem]", MUTED)}>
                One line under your name. Up to 120 letters.
              </p>
              <FieldError message={errors.headline?.message} />
            </div>

            <div className="space-y-2">
              <Label htmlFor="experience" className={LABEL}>
                Years of experience
              </Label>
              <Input
                id="experience"
                type="number"
                min="0"
                max="100"
                step="0.5"
                {...register("experience", { valueAsNumber: true })}
                placeholder="0"
                className={FIELD}
              />
              <FieldError message={errors.experience?.message} />
            </div>
          </div>
        </Panel>

        <Panel title="Your field and skills">
          <div className="space-y-6">
            <div className="max-w-xl space-y-2">
              <Label htmlFor="field" className={LABEL}>
                Field
              </Label>
              <Controller
                name="domain"
                control={control}
                render={({ field }) => (
                  <Select
                    value={field.value?.id || ""}
                    onValueChange={(value) => {
                      const domain = domains.find((d) => d.id === value);
                      field.onChange(domain || { id: "", name: "" });
                    }}
                  >
                    <SelectTrigger id="field" className={FIELD}>
                      <SelectValue placeholder="Choose your field" />
                    </SelectTrigger>
                    <SelectContent>
                      {domains.map((domain) => (
                        <SelectItem key={domain.id} value={domain.id || ""}>
                          {domain.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )}
              />
              <FieldError message={errors.domain?.message} />
            </div>

            {selectedDomain?.id && (
              <>
                <div>
                  <h3 id={`${formId}-specialties`} className="mb-2 font-bold">
                    Specialties (optional)
                  </h3>
                  <Controller
                    name="subDomains"
                    control={control}
                    render={({ field }) => (
                      <Chips
                        labelledBy={`${formId}-specialties`}
                        items={filteredSubDomains.flatMap((sub) =>
                          sub.id ? [{ ...sub, id: sub.id }] : [],
                        )}
                        selected={(field.value ?? []).flatMap((sub) =>
                          sub.id ? [{ ...sub, id: sub.id }] : [],
                        )}
                        onChange={field.onChange}
                      />
                    )}
                  />
                  <FieldError message={errors.subDomains?.message} />
                </div>

                <Controller
                  name="tags"
                  control={control}
                  render={({ field: tagsField }) => {
                    const chosen = (tagsField.value ?? []).flatMap((tag) =>
                      tag.id ? [{ ...tag, id: tag.id }] : [],
                    );
                    // A skill added by hand stays on screen and can be pressed off.
                    const offered = [
                      ...filteredTags,
                      ...chosen.filter(
                        (tag) => !filteredTags.some((t) => t.id === tag.id),
                      ),
                    ].flatMap((tag) =>
                      tag.id ? [{ ...tag, id: tag.id }] : [],
                    );
                    return (
                      <div>
                        <h3 id={`${formId}-skills`} className="mb-2 font-bold">
                          Skills (optional)
                        </h3>
                        <Chips
                          labelledBy={`${formId}-skills`}
                          items={offered}
                          selected={chosen}
                          onChange={tagsField.onChange}
                        />
                        <div className="mt-4 max-w-xl space-y-2">
                          <Label htmlFor="custom-skill" className={LABEL}>
                            Add a skill that isn’t here
                          </Label>
                          <div className="flex gap-2">
                            <Input
                              id="custom-skill"
                              value={customTagInput}
                              onChange={(e) => {
                                setCustomTagInput(e.target.value);
                                if (customTagError) setCustomTagError(null);
                              }}
                              onKeyDown={(e) => {
                                if (e.key === "Enter") {
                                  e.preventDefault();
                                  addCustomTag(customTagInput, tagsField);
                                }
                              }}
                              disabled={isAddingTag}
                              className={cn(
                                FIELD,
                                "flex-1",
                                customTagError && "border-red-600",
                              )}
                            />
                            <button
                              type="button"
                              className={cn(SECONDARY_BUTTON, "min-h-12")}
                              onClick={() =>
                                addCustomTag(customTagInput, tagsField)
                              }
                              disabled={isAddingTag || !customTagInput.trim()}
                            >
                              {isAddingTag && (
                                <Loader2 className="h-4 w-4 animate-spin" />
                              )}
                              Add
                            </button>
                          </div>
                          {customTagError && (
                            <p role="alert" className="text-red-700">
                              {customTagError}
                            </p>
                          )}
                        </div>
                        <FieldError message={errors.tags?.message} />
                      </div>
                    );
                  }}
                />
              </>
            )}
          </div>
        </Panel>
      </form>

      {/* Outside the form: these lists open dialogs with forms of their own. */}
      {children}

      <StepActions onBack={onBack}>
        <button type="submit" form={formId} className={STEP_BUTTON}>
          Continue
        </button>
      </StepActions>
    </div>
  );
};

export default ExpertProfileForm;
