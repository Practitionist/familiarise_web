"use client";

import { useEffect, useState } from "react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import { useSession } from "@/lib/auth-client";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { orgInfoSchema, type OrgInfoFormData } from "./schemas";
import { StepButtons } from "./StepButtons";
import type { StepProps } from "./types";
import {
  ACTION_LINK,
  AREA,
  FIELD,
  LABEL,
  MUTED,
  Panel,
} from "@/components/onboarding/parts";
import { OnboardingNotice } from "@/components/onboarding/OnboardingNotice";
import { FieldError } from "@/components/ui/field-error";
import { Textarea } from "@/components/ui/textarea";
import {
  ORG_DIRECTORY_TYPE_CHOICES,
  ORG_DIRECTORY_TYPE_LABEL,
  ORG_SIZE_BUCKET_LABEL,
} from "@/lib/labels/org-labels";
import { cn } from "@/utils/tailwind";

const INDUSTRIES = [
  "Education",
  "Technology",
  "Healthcare",
  "Finance",
  "Legal",
  "Government",
  "Non-profit",
  "Manufacturing",
  "Consulting",
  "Other",
];

export function OrgInfoStep({
  onNext,
  onBack,
  canGoBack,
  initialData,
  isSubmitting,
  hostOrgsEnabled,
  onDraftChange,
}: StepProps) {
  const {
    register,
    handleSubmit,
    setValue,
    watch,
    formState: { errors },
  } = useForm<OrgInfoFormData>({
    resolver: zodResolver(orgInfoSchema),
    defaultValues: {
      name: initialData.name ?? "",
      billingEmail: initialData.billingEmail ?? "",
      description: initialData.description ?? "",
      industry: initialData.industry ?? "",
      sizeBucket: initialData.sizeBucket ?? "",
      directoryType: ORG_DIRECTORY_TYPE_CHOICES.find(
        (type) => type === initialData.directoryType,
      ),
      website: initialData.website ?? "",
      canSponsor: initialData.canSponsor ?? true,
      canHost: initialData.canHost ?? false,
    },
  });

  useEffect(() => {
    if (!onDraftChange) return;
    const subscription = watch((values) => onDraftChange(values));
    return () => subscription.unsubscribe();
  }, [watch, onDraftChange]);

  const canSponsor = watch("canSponsor");
  const canHost = watch("canHost");
  const billingEmail = watch("billingEmail");
  const [capabilityError, setCapabilityError] = useState<string | null>(null);

  const { data: session } = useSession();
  const profileEmail = session?.user?.email ?? "";
  const usingProfileEmail = !!profileEmail && billingEmail === profileEmail;

  const onSubmit = (data: OrgInfoFormData) => {
    // Belt-and-braces: the zod schema doesn't enforce "at least one
    // capability" because both fields are individually valid booleans.
    // Catch the misconfiguration here before advancing — otherwise the
    // wizard would skip both billing and revenue-rates steps and land
    // on a useless inert org.
    if (!data.canSponsor && !data.canHost) {
      setCapabilityError(
        "Choose at least one. Without it, the organisation has nothing to do here.",
      );
      return;
    }
    setCapabilityError(null);
    onNext(data);
  };

  const area = watch("description");

  const choice = (
    id: "canSponsor" | "canHost",
    checked: boolean,
    title: string,
    text: string,
  ) => (
    <label className="flex cursor-pointer items-start gap-3 py-1.5">
      <Checkbox
        checked={checked}
        onCheckedChange={(v) => setValue(id, v === true)}
        className="mt-0.5 h-6 w-6 shrink-0 rounded-[6px]"
      />
      <span>
        <span className="block font-bold">{title}</span>
        <span className={cn("block", MUTED)}>{text}</span>
      </span>
    </label>
  );

  return (
    <form onSubmit={handleSubmit(onSubmit)} className="space-y-5">
      <Panel title="Your organisation">
        <div className="grid gap-5 md:grid-cols-2 md:gap-x-6">
          <div className="space-y-2">
            <Label htmlFor="name" className={LABEL}>
              Organisation name
            </Label>
            <Input
              id="name"
              {...register("name")}
              placeholder="For example, Sample School"
              className={FIELD}
            />
            <FieldError message={errors.name?.message} />
          </div>

          <div className="space-y-2">
            <Label htmlFor="billingEmail" className={LABEL}>
              Billing email
            </Label>
            <Input
              id="billingEmail"
              type="email"
              {...register("billingEmail")}
              placeholder="accounts@yourschool.ac.in"
              className={FIELD}
            />
            <p className={cn("text-[0.9375rem]", MUTED)}>
              Invoices go here. It can be your own email.
            </p>
            {profileEmail && (
              <button
                type="button"
                onClick={() =>
                  setValue(
                    "billingEmail",
                    usingProfileEmail ? "" : profileEmail,
                    { shouldValidate: true },
                  )
                }
                className={ACTION_LINK}
              >
                {usingProfileEmail ? "Clear" : "Use my account email"}
              </button>
            )}
            <FieldError message={errors.billingEmail?.message} />
          </div>

          <div className="space-y-2">
            <Label htmlFor="directoryType" className={LABEL}>
              Type of place (optional)
            </Label>
            <Select
              value={watch("directoryType") ?? ""}
              onValueChange={(value) =>
                setValue(
                  "directoryType",
                  ORG_DIRECTORY_TYPE_CHOICES.find((type) => type === value),
                )
              }
            >
              <SelectTrigger id="directoryType" className={FIELD}>
                <SelectValue placeholder="Choose" />
              </SelectTrigger>
              <SelectContent>
                {ORG_DIRECTORY_TYPE_CHOICES.map((type) => (
                  <SelectItem key={type} value={type}>
                    {ORG_DIRECTORY_TYPE_LABEL[type]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="space-y-2">
            <Label htmlFor="industry" className={LABEL}>
              Industry (optional)
            </Label>
            <Select
              value={watch("industry")}
              onValueChange={(v) => setValue("industry", v)}
            >
              <SelectTrigger id="industry" className={FIELD}>
                <SelectValue placeholder="Choose" />
              </SelectTrigger>
              <SelectContent>
                {INDUSTRIES.map((ind) => (
                  <SelectItem key={ind} value={ind}>
                    {ind}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="space-y-2">
            <Label htmlFor="size" className={LABEL}>
              Size (optional)
            </Label>
            <Select
              value={watch("sizeBucket")}
              onValueChange={(v) => setValue("sizeBucket", v)}
            >
              <SelectTrigger id="size" className={FIELD}>
                <SelectValue placeholder="Choose" />
              </SelectTrigger>
              <SelectContent>
                {Object.entries(ORG_SIZE_BUCKET_LABEL).map(([value, label]) => (
                  <SelectItem key={value} value={value}>
                    {label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="space-y-2">
            <Label htmlFor="website" className={LABEL}>
              Website (optional)
            </Label>
            <Input
              id="website"
              type="url"
              {...register("website")}
              placeholder="https://"
              className={FIELD}
            />
            <FieldError message={errors.website?.message} />
          </div>

          <div className="space-y-2 md:col-span-2">
            <Label htmlFor="description" className={LABEL}>
              What it does (optional)
            </Label>
            <Textarea
              id="description"
              {...register("description")}
              rows={2}
              className={AREA}
            />
            <p className={cn("text-[0.9375rem]", MUTED)}>
              {area?.length ?? 0} of 2000 letters.
            </p>
            <FieldError message={errors.description?.message} />
          </div>
        </div>
      </Panel>

      <Panel title="What it will do here">
        {choice(
          "canSponsor",
          canSponsor,
          "Pay for its members’ sessions",
          "We set up a billing account for it.",
        )}
        {hostOrgsEnabled &&
          choice(
            "canHost",
            canHost,
            "Host experts",
            "Its experts give sessions. This adds a payout account and lets you set how earnings are split. Our team verifies the organisation before the first booking.",
          )}
        {canHost && (
          <OnboardingNotice tone="info" className="mt-4">
            <p>
              You’ll set how each booking is split. After creating the
              organisation, verify your payout bank account and your business
              (KYB/GSTIN), so that you can receive your share.
            </p>
            <p className="mt-2">
              {canSponsor
                ? "When your members book your own experts, your split applies. Bookings with other organisations are recorded for the paying and the hosting side separately."
                : "Invite experts, and choose whether each one’s earnings go to the organisation or to them."}
            </p>
          </OnboardingNotice>
        )}
        {capabilityError && (
          <p className="mt-2 font-medium text-red-700" role="alert">
            {capabilityError}
          </p>
        )}
      </Panel>

      <StepButtons
        embedded={!!onDraftChange}
        onBack={canGoBack ? onBack : undefined}
        backDisabled={isSubmitting}
        disabled={isSubmitting}
        label={
          isSubmitting
            ? "Creating organisation…"
            : onDraftChange
              ? "Continue"
              : "Next"
        }
      />
    </form>
  );
}
