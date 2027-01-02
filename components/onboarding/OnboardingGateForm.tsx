"use client";

import { useRef, useState } from "react";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { FieldError } from "@/components/ui/field-error";
import { LegalLink } from "@/components/compliance/LegalLink";
import { DeleteUnfinishedAccount } from "@/components/onboarding/DeleteUnfinishedAccount";
import { OnboardingNotice } from "@/components/onboarding/OnboardingNotice";
import {
  FIELD,
  LABEL,
  MUTED,
  Panel,
  STEP_BUTTON,
  StepActions,
} from "@/components/onboarding/parts";
import { cn } from "@/utils/tailwind";
import { isStaleDeployError } from "@/lib/errors/classification/client-failure";
import { completeOnboardingGateAction } from "@/actions/onboarding-gate.action";
import { DATE_OF_BIRTH_HELPER, DateOfBirthSchema } from "@/lib/compliance/age";
import {
  PURPOSE_CODE_META,
  SIGNUP_PURPOSES,
} from "@/lib/compliance/purpose-codes";

interface OnboardingGateFormProps {
  /** Same-origin path to continue to once the gate is complete. */
  callbackUrl: string;
  /** YYYY-MM-DD already on the account, if any. */
  defaultDateOfBirth?: string;
}

/** Date of birth and consent for invitees and org members. */
export function OnboardingGateForm({
  callbackUrl,
  defaultDateOfBirth,
}: Readonly<OnboardingGateFormProps>) {
  const [dateOfBirth, setDateOfBirth] = useState(defaultDateOfBirth ?? "");
  const [termsAccepted, setTermsAccepted] = useState(false);
  const [privacyAccepted, setPrivacyAccepted] = useState(false);
  const [marketingConsent, setMarketingConsent] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dobError, setDobError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const submittingRef = useRef(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submittingRef.current) return;
    submittingRef.current = true;
    setIsSubmitting(true);
    setError(null);
    setDobError(null);
    try {
      const result = await completeOnboardingGateAction({
        dateOfBirth,
        termsAccepted,
        privacyAccepted,
        marketingConsent,
      });
      if (result.success) {
        // A full navigation so every guard reads the freshly onboarded row.
        window.location.replace(callbackUrl);
        return;
      }
      if (result.field === "dateOfBirth") setDobError(result.error);
      else setError(result.error);
    } catch (caught) {
      setError(
        isStaleDeployError(caught)
          ? "The app was updated while this page was open. Refresh the page to continue."
          : "We couldn't save that. Check your connection and try again.",
      );
    }
    submittingRef.current = false;
    setIsSubmitting(false);
  };

  return (
    <form onSubmit={handleSubmit} className="min-w-0 space-y-5" noValidate>
      {error && <OnboardingNotice tone="warning">{error}</OnboardingNotice>}

      <Panel>
        <div className="max-w-md space-y-2">
          <Label htmlFor="gate-dob" className={LABEL}>
            Date of birth
          </Label>
          <Input
            id="gate-dob"
            type="date"
            autoComplete="bday"
            max={new Date().toISOString().slice(0, 10)}
            value={dateOfBirth}
            onChange={(e) => {
              const value = e.target.value;
              setDateOfBirth(value);
              // Same rule as the server, shown as soon as a date is entered.
              const parsed = value ? DateOfBirthSchema.safeParse(value) : null;
              setDobError(
                parsed && !parsed.success
                  ? (parsed.error.issues[0]?.message ?? null)
                  : null,
              );
            }}
            aria-invalid={dobError ? true : undefined}
            aria-describedby={dobError ? "gate-dob-error" : undefined}
            className={FIELD}
            required
          />
          {dobError ? null : (
            <p className={cn("text-[0.9375rem]", MUTED)}>
              {DATE_OF_BIRTH_HELPER}
            </p>
          )}
          <FieldError id="gate-dob-error" message={dobError} />
        </div>
      </Panel>

      <Panel title="Your information and our terms">
        <p className="font-bold">We use your information for these purposes</p>
        <dl className="my-3 divide-y divide-zinc-200 border-y border-zinc-200">
          {SIGNUP_PURPOSES.map((code) => (
            <div key={code} className="py-3">
              <dt className="font-bold">{PURPOSE_CODE_META[code].label}</dt>
              <dd>{PURPOSE_CODE_META[code].description}</dd>
            </div>
          ))}
        </dl>
        <p className={cn("mb-5", MUTED)}>
          You can withdraw consent at any time in Settings › Account.
        </p>

        <div className="space-y-3">
          <div className="flex items-center gap-3">
            <Checkbox
              id="gate-terms"
              checked={termsAccepted}
              onCheckedChange={(checked) => setTermsAccepted(checked === true)}
            />
            <Label htmlFor="gate-terms" className="cursor-pointer text-sm">
              I agree to the{" "}
              <LegalLink href="/terms">Terms and Conditions</LegalLink>
            </Label>
          </div>
          <div className="flex items-center gap-3">
            <Checkbox
              id="gate-privacy"
              checked={privacyAccepted}
              onCheckedChange={(checked) =>
                setPrivacyAccepted(checked === true)
              }
            />
            <Label htmlFor="gate-privacy" className="cursor-pointer text-sm">
              I&apos;ve read the{" "}
              <LegalLink href="/privacy">Privacy Policy</LegalLink> and agree to
              Familiarise using my information as above
            </Label>
          </div>
          <div className="flex items-start gap-3">
            <Checkbox
              id="gate-marketing"
              checked={marketingConsent}
              onCheckedChange={(checked) =>
                setMarketingConsent(checked === true)
              }
              className="mt-0.5"
            />
            <Label
              htmlFor="gate-marketing"
              className="cursor-pointer text-sm leading-snug"
            >
              Optional: {PURPOSE_CODE_META.MARKETING_COMMS.description} You can
              turn this off anytime in Settings.
            </Label>
          </div>
        </div>
      </Panel>

      <StepActions>
        <button
          type="submit"
          className={STEP_BUTTON}
          disabled={
            isSubmitting ||
            !dateOfBirth ||
            dobError !== null ||
            !termsAccepted ||
            !privacyAccepted
          }
        >
          {isSubmitting ? "Saving…" : "Continue"}
        </button>
      </StepActions>
      <p className={MUTED}>
        Don’t want this account? <DeleteUnfinishedAccount />
      </p>
    </form>
  );
}
