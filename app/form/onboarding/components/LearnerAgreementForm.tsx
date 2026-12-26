import React from "react";
import {
  LearnerProfile,
  LearnerPreferences,
  PersonalInfoAndRole,
} from "@/schemas/user";
import { DataProtectionNotice } from "@/components/compliance/DataProtectionNotice";
import { SignupConsentCheckboxes } from "@/components/compliance/SignupConsentCheckboxes";
import {
  MUTED,
  Panel,
  STEP_BUTTON,
  StepActions,
} from "@/components/onboarding/parts";

type LearnerFormData = Partial<PersonalInfoAndRole> &
  Partial<LearnerProfile> &
  Partial<LearnerPreferences> & {
    termsAccepted?: boolean;
    privacyAccepted?: boolean;
    marketingConsent?: boolean;
    interests?: string[];
    goals?: string;
  };

interface Props {
  onNext: (data: LearnerFormData) => void;
  onBack: () => void;
  formData: LearnerFormData;
  /** A final submit is in flight (learner path). */
  isSubmitting?: boolean;
  /** More steps follow, so the button continues rather than finishes. */
  continues?: boolean;
}

const LearnerAgreementForm: React.FC<Props> = ({
  onNext,
  onBack,
  formData,
  isSubmitting = false,
  continues = false,
}) => {
  const [termsAccepted, setTermsAccepted] = React.useState(
    formData.termsAccepted || false,
  );
  const [privacyAccepted, setPrivacyAccepted] = React.useState(
    formData.privacyAccepted || false,
  );
  // Recorded server-side with the completion, never before it.
  const [marketingAccepted, setMarketingAccepted] = React.useState(
    formData.marketingConsent || false,
  );

  const handleSubmit = () => {
    if (isSubmitting) return;
    onNext({
      ...formData,
      termsAccepted,
      privacyAccepted,
      marketingConsent: marketingAccepted,
    });
  };

  const label = continues ? "Continue" : "Finish";

  return (
    <div className="space-y-5">
      <Panel title="Your information and our terms">
        <div className="space-y-5">
          <DataProtectionNotice audience="learner" />
          <SignupConsentCheckboxes
            termsChecked={termsAccepted}
            privacyChecked={privacyAccepted}
            marketingChecked={marketingAccepted}
            onTermsChange={setTermsAccepted}
            onPrivacyChange={setPrivacyAccepted}
            onMarketingChange={setMarketingAccepted}
          />
          {(!termsAccepted || !privacyAccepted) && (
            <p className={MUTED}>
              Accept both required agreements to continue.
            </p>
          )}
        </div>
      </Panel>

      <StepActions onBack={onBack}>
        <button
          type="button"
          onClick={handleSubmit}
          disabled={isSubmitting || !termsAccepted || !privacyAccepted}
          className={STEP_BUTTON}
        >
          {isSubmitting ? "Saving your answers" : label}
        </button>
      </StepActions>
    </div>
  );
};

export default LearnerAgreementForm;
