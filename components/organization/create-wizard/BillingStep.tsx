"use client";

import { useEffect, useState } from "react";
import { ChevronDown } from "lucide-react";
import Link from "next/link";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { STATE_NUMERIC_TO_NAME } from "@/lib/compliance/state-codes";
import { RegisteredAddressFields } from "@/components/organization/RegisteredAddressFields";
import {
  BLANK_INDIAN_ADDRESS,
  RegisteredAddressFormSchema,
  registeredAddressBody,
} from "@/schemas/registered-address";
import { billingSchema, type BillingFormData } from "./schemas";
import { StepButtons } from "./StepButtons";
import type { StepProps } from "./types";
import {
  narrowFundingSource,
  type SelfServiceFundingSource,
} from "@/lib/labels/org-labels";
import {
  ACTION_LINK,
  FIELD,
  INLINE_LINK,
  LABEL,
  MUTED,
  Panel,
} from "@/components/onboarding/parts";
import { OnboardingNotice } from "@/components/onboarding/OnboardingNotice";
import { Checkbox } from "@/components/ui/checkbox";
import { FieldError } from "@/components/ui/field-error";
import { cn } from "@/utils/tailwind";
import { PAY_WORDS } from "./words";

/** The recommended way first. */
const PAY_CHOICES: SelfServiceFundingSource[] = [
  "WALLET",
  "LICENSE",
  "PERSONAL",
];

export function BillingStep({
  onNext,
  onBack,
  initialData,
  onDraftChange,
}: StepProps) {
  const {
    handleSubmit,
    setValue,
    watch,
    formState: { errors },
  } = useForm<BillingFormData>({
    resolver: zodResolver(billingSchema),
    defaultValues: {
      fundingSource: narrowFundingSource(initialData.fundingSource),
      paymentTermsDays: initialData.paymentTermsDays ?? 60,
      gstStateCode: initialData.gstStateCode ?? "",
      registeredAddress: initialData.registeredAddress ?? BLANK_INDIAN_ADDRESS,
    },
  });

  const fundingSource = watch("fundingSource");
  const registeredAddress = watch("registeredAddress");
  // A committed Personal choice was confirmed; a saved draft says whether it was.
  const [personalAcknowledged, setPersonalAcknowledged] = useState(
    initialData.personalAcknowledged ??
      initialData.fundingSource === "PERSONAL",
  );
  const choose = (next: SelfServiceFundingSource) => {
    setValue("fundingSource", next);
    if (next !== "PERSONAL") setPersonalAcknowledged(false);
  };

  useEffect(() => {
    if (!onDraftChange) return;
    const subscription = watch((values) => {
      const { registeredAddress, ...rest } = values;
      const address = RegisteredAddressFormSchema.safeParse(registeredAddress);
      onDraftChange({
        ...rest,
        ...(address.success ? { registeredAddress: address.data } : {}),
      });
    });
    return () => subscription.unsubscribe();
  }, [watch, onDraftChange]);
  useEffect(() => {
    onDraftChange?.({ personalAcknowledged });
  }, [personalAcknowledged, onDraftChange]);
  const onSubmit = (data: BillingFormData) => onNext(data);
  const addressStarted = !!registeredAddressBody(registeredAddress);

  return (
    <form onSubmit={handleSubmit(onSubmit)} className="space-y-5">
      <Panel title="How it pays" sub="When a member books a session.">
        <div
          role="radiogroup"
          aria-label="How it pays"
          className="grid gap-2.5"
        >
          {PAY_CHOICES.map((source) => (
            <label
              key={source}
              className={cn(
                "flex cursor-pointer items-center gap-3 rounded-xl border p-3.5 has-[:focus-visible]:outline has-[:focus-visible]:outline-[3px] has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-zinc-950",
                fundingSource === source
                  ? "border-zinc-950 ring-1 ring-zinc-950"
                  : "border-zinc-300",
              )}
            >
              <input
                type="radio"
                name="fundingSource"
                value={source}
                checked={fundingSource === source}
                onChange={() => choose(source)}
                className="h-5 w-5 shrink-0 accent-zinc-950"
              />
              <span>
                <span className="block font-bold">
                  {PAY_WORDS[source].title}
                </span>
                <span className={cn("block text-[0.9375rem]", MUTED)}>
                  {PAY_WORDS[source].text}
                </span>
              </span>
            </label>
          ))}
        </div>

        {fundingSource === "PERSONAL" && (
          <OnboardingNotice title="Please check this first" className="mt-4">
            <p>
              Members pay with their own money and claim it back from you. Their
              personal receipts can’t be used by your organisation to claim GST
              input tax credit, and having to pay first usually means fewer
              people take part.
            </p>
            <label className="mt-3 flex cursor-pointer items-start gap-3">
              <Checkbox
                checked={personalAcknowledged}
                onCheckedChange={(v) => setPersonalAcknowledged(v === true)}
                className="mt-0.5 h-6 w-6 shrink-0 rounded-[6px]"
              />
              <span>
                I understand that Personal reimbursement mode requires employees
                to pay out of pocket with personal cards at checkout and does
                not produce B2B GST invoices for Input Tax Credit.
              </span>
            </label>
            <button
              type="button"
              className={ACTION_LINK}
              onClick={() => choose("WALLET")}
            >
              Use a wallet instead
            </button>
          </OnboardingNotice>
        )}

        <p className={cn("mt-4", MUTED)}>
          Want one invoice a month instead?{" "}
          <Link href="/support" className={INLINE_LINK}>
            Ask our support team
          </Link>{" "}
          to set it up.
        </p>
      </Panel>

      <Panel title="For your invoices">
        <div className="space-y-6">
          <div className="max-w-xl space-y-2">
            <Label htmlFor="gstState" className={LABEL}>
              GST state
            </Label>
            <Select
              value={watch("gstStateCode")}
              onValueChange={(v) =>
                setValue("gstStateCode", v, { shouldValidate: true })
              }
            >
              <SelectTrigger id="gstState" className={FIELD}>
                <SelectValue placeholder="Choose your state" />
              </SelectTrigger>
              <SelectContent>
                {Object.entries(STATE_NUMERIC_TO_NAME).map(([code, name]) => (
                  <SelectItem key={code} value={code}>
                    {name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <p className={cn("text-[0.9375rem]", MUTED)}>
              Where your organisation is registered for GST. It sets the tax on
              your invoices.
            </p>
            <FieldError message={errors.gstStateCode?.message} />
          </div>

          <details
            open={addressStarted || errors.registeredAddress ? true : undefined}
            className="group border-t border-zinc-200"
          >
            <summary className="flex min-h-[3.25rem] cursor-pointer list-none items-center justify-between gap-3 py-2 font-bold focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-zinc-950 [&::-webkit-details-marker]:hidden">
              Registered address
              <span
                className={cn("flex items-center gap-2 font-normal", MUTED)}
              >
                Optional
                <ChevronDown
                  aria-hidden="true"
                  className="h-5 w-5 group-open:rotate-180"
                />
              </span>
            </summary>
            <p className={cn("mb-4", MUTED)}>
              We print it on your invoices. You can add it later in billing
              settings, but we can’t send an invoice without it.
            </p>
            {/* Every organisation this wizard creates is billed in India. */}
            <RegisteredAddressFields
              value={registeredAddress}
              onChange={(v) =>
                setValue("registeredAddress", v, {
                  shouldValidate: Boolean(errors.registeredAddress),
                })
              }
              billedInIndia
            />
            {errors.registeredAddress && (
              <p className="mt-2 font-medium text-red-700" role="alert">
                {errors.registeredAddress.message}
              </p>
            )}
          </details>
        </div>
      </Panel>

      <StepButtons
        embedded={!!onDraftChange}
        onBack={onBack}
        disabled={fundingSource === "PERSONAL" && !personalAcknowledged}
        label={onDraftChange ? "Continue" : "Next"}
      />
    </form>
  );
}
