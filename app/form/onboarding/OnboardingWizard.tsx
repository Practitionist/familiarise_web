"use client";

import {
  addExpertIdentityAction,
  updateOnboardingInformationAction,
  loadIdentitySeedAction,
} from "@/actions/forms/onboarding.action";
import {
  clearOnboardingDraftAction,
  loadOnboardingDraftAction,
  saveOnboardingDraftAction,
} from "@/actions/onboarding-draft.action";
import {
  createDraftSaveQueue,
  encodeDraftForSaveDetailed,
  type DraftSaveQueue,
  type OrganisationDraft,
  OrganisationDraftSchema,
} from "@/utils/onboarding-draft";
import { trackOnboardingEvent } from "@/utils/onboarding-telemetry";
import {
  OnboardingFormData,
  OnboardingFormDataSchema,
  onboardingSubmitBody,
  transformOrgOnboardingForm,
} from "@/utils/onboarding";
import { AnimatePresence, motion, useReducedMotion } from "framer-motion";
import * as Sentry from "@sentry/nextjs";
import {
  stepGone,
  stepHidden,
  stepTransition,
  stepVisible,
} from "@/lib/motion";
import {
  ACTION_LINK,
  INLINE_LINK,
  MUTED,
  PAGE_TITLE,
  PANEL_TITLE,
} from "@/components/onboarding/parts";
import {
  OnboardingFinished,
  type FinishedExpert,
} from "@/components/onboarding/OnboardingFinished";
import {
  readOrgDraft,
  type StepKey,
} from "@/components/organization/create-wizard/types";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { OnboardingShell } from "@/components/onboarding/OnboardingShell";
import { OnboardingStepper } from "@/components/onboarding/onboarding-stepper";
import { OnboardingNotice } from "@/components/onboarding/OnboardingNotice";
import { DeleteUnfinishedAccount } from "@/components/onboarding/DeleteUnfinishedAccount";
import { UNFINISHED_ACCOUNT_TTL_DAYS } from "@/lib/auth/unfinished-account";
import { useToast } from "@/hooks/use-toast";
import { isStaleDeployError } from "@/lib/errors/classification/client-failure";
import { useSession } from "@/lib/auth-client";
import { signOutEverywhere } from "@/lib/auth/sign-out";
import {
  describeIssuePath,
  stepKeyForField,
  summarizeIssues,
  type OnboardingStepKey,
} from "@/lib/onboarding/field-map";
import { cn } from "@/utils/tailwind";
import {
  getPendingReferral,
  clearPendingReferral,
} from "@/lib/pending-referral";
import { safeSameOriginPath } from "@/lib/navigation/safe-path";
import { useRouter } from "next/navigation";
import Link from "next/link";
import dynamic from "next/dynamic";
import React, { useCallback, useEffect, useRef, useState } from "react";
import type { z } from "zod";
// Step 0 stays eager — every user sees Personal Info first.
import PersonalInfoAndRoleForm from "./components/PersonalInfoAndRoleForm";

// Later steps + org wizard are code-split so the initial onboarding chunk
// does not pay for schedule UI, review forms, or the create-org wizard.
//
// Every split step needs `loading` — next/dynamic renders null while the chunk
// downloads, so without it pressing Next collapses the card to zero height and
// reads as a frozen app on a slow connection. The options object is repeated
// inline rather than hoisted to a shared const because SWC statically analyses
// it: a variable fails the build with "next/dynamic options must be an object
// literal".
function StepLoading() {
  return (
    <div className="flex items-center justify-center min-h-[240px]">
      <div className="h-8 w-8 animate-spin rounded-full border-2 border-zinc-200 border-t-zinc-950" />
      <span className="sr-only">Loading this step…</span>
    </div>
  );
}

const ExpertAvailabilityStep = dynamic(
  () => import("./components/ExpertAvailabilityStep"),
  { ssr: false, loading: () => <StepLoading /> },
);
const ExpertProfessionalStep = dynamic(
  () => import("./components/ExpertProfessionalStep"),
  { ssr: false, loading: () => <StepLoading /> },
);
const ExpertAgreementAndVerificationStep = dynamic(
  () => import("./components/ExpertAgreementAndVerificationStep"),
  { ssr: false, loading: () => <StepLoading /> },
);
const ExpertReviewForm = dynamic(
  () => import("./components/ExpertReviewForm"),
  { ssr: false, loading: () => <StepLoading /> },
);
const LearnerAgreementForm = dynamic(
  () => import("./components/LearnerAgreementForm"),
  { ssr: false, loading: () => <StepLoading /> },
);
const CreateOrganizationWizard = dynamic(
  () =>
    import("@/components/organization/create-wizard/Wizard").then((m) => ({
      default: m.CreateOrganizationWizard,
    })),
  { ssr: false, loading: () => <StepLoading /> },
);

// ---------------------------------------------------------------------------
// Step registry
// ---------------------------------------------------------------------------

/**
 * Everything a step can need from the shell. The step forms were written
 * independently and take different props (`onNext`/`initialData` vs
 * `onSubmit`/`formData`/`onGoToStep`), so each entry adapts this context to its
 * own component instead of a single prop contract being forced on all of them.
 */
interface OnboardingStepContext {
  /** ENABLE_HOST_ORGS, read by the server page. */
  hostOrgsEnabled: boolean;
  formData: Partial<OnboardingFormData>;
  userId?: string;
  /** Add mode: an onboarded account adding an expert identity (PR-6). */
  addIdentity?: boolean;
  onNext: (data: Partial<OnboardingFormData>) => Promise<void>;
  onBack: () => void;
  onSubmit: (data: Partial<OnboardingFormData>) => Promise<void>;
  /** Returns whether the jump was taken, so a caller only clears its own
   *  affordance when the wizard actually moved. */
  onGoToStep: (targetStep: number) => boolean;
  /** Settle in-flight draft saves before anything deletes the row. */
  onQuiesceDraftSaves: () => Promise<void>;
  /** Field-level autosave for the long steps; merged over `formData`. */
  onDraftChange: (partial: Record<string, unknown>) => void;
  /** A final submit is in flight. */
  isSubmitting: boolean;
  /** The create-organisation steps' sub-step and answers. */
  organisationDraft: [
    OrganisationDraft,
    React.Dispatch<React.SetStateAction<OrganisationDraft>>,
  ];
}

interface OnboardingStep {
  /** Which payload fields the step owns (see field-map.ts). */
  key: OnboardingStepKey;
  /** Shown in the step list and as the page heading. */
  label: string;
  /** One line under the heading. */
  description: string;
  render: (ctx: OnboardingStepContext) => React.ReactNode;
}

// Paths come from the onboarding schema's discriminated union rather than a
// hand-written list, so adding a branch there fails to compile here until it
// declares its steps.
type OnboardingPathKey = z.infer<typeof OnboardingFormDataSchema>["path"];

// Shared across every path: step 0 is where the path is picked, so it cannot be
// path-specific.
const personalInfoStep: OnboardingStep = {
  key: "personal",
  label: "About you",
  description: "Your name, your date of birth and what you are here for.",
  render: (ctx) => (
    <PersonalInfoAndRoleForm
      onNext={ctx.onNext}
      initialData={ctx.formData}
      lockedPath={ctx.addIdentity ? "EXPERT" : undefined}
      onDraftChange={ctx.onDraftChange}
    />
  ),
};

/**
 * The onboarding flow, per path. Order in the array IS the step order — indices
 * are never written down anywhere, which is what lets ORGANISATION be a normal
 * two-entry flow instead of a special case bolted onto the step machine.
 *
 * LEARNER is deliberately two screens (#onboarding-ux): demand-side users
 * reach marketplace value with one form + consent. Profile enrichment
 * (career stage, goals, about-me) is deferred to the learner dashboard's
 * Settings tab and the lazy `ensureLearnerProfile` path — the server payload
 * schema already treats every learner profile field as optional.
 */
const ONBOARDING_STEPS: Record<OnboardingPathKey, OnboardingStep[]> = {
  EXPERT: [
    personalInfoStep,
    {
      key: "professional",
      label: "Your work",
      description: "What learners will see on your profile.",
      render: (ctx) => (
        <ExpertProfessionalStep
          onNext={ctx.onNext}
          onBack={ctx.onBack}
          onDraftChange={ctx.onDraftChange}
          initialData={ctx.formData}
          personalInfo={{
            name: ctx.formData.name ?? "",
            email: ctx.formData.email ?? "",
            phone: ctx.formData.phone,
            address: ctx.formData.address,
            onlineStatus: ctx.formData.onlineStatus ?? false,
            timezone: ctx.formData.timezone,
            onboardingCompleted: ctx.formData.onboardingCompleted ?? false,
            path: ctx.formData.path ?? "EXPERT",
            // #1132 — step 1 cannot be completed without a validated adult DOB,
            // so by the time this step renders the value is always present. The
            // fallback keeps the type honest without inventing an age.
            dateOfBirth: ctx.formData.dateOfBirth ?? new Date(0),
            emailVerified: ctx.formData.emailVerified,
            image: ctx.formData.image,
          }}
        />
      ),
    },
    {
      key: "availability",
      label: "Your hours",
      description:
        "When learners can book you. You can change this at any time.",
      render: (ctx) => (
        <ExpertAvailabilityStep
          onNext={ctx.onNext}
          onBack={ctx.onBack}
          onDraftChange={ctx.onDraftChange}
          initialData={ctx.formData}
        />
      ),
    },
    {
      key: "agreement",
      label: "Identity check and terms",
      description: "So that we can list you and pay you.",
      render: (ctx) => (
        <ExpertAgreementAndVerificationStep
          onNext={ctx.onNext}
          onBack={ctx.onBack}
          onDraftChange={ctx.onDraftChange}
          formData={ctx.formData}
        />
      ),
    },
    {
      key: "review",
      label: "Check and finish",
      description: "This is what we will save. Change anything you like.",
      render: (ctx) => (
        <ExpertReviewForm
          onSubmit={ctx.onSubmit}
          onBack={ctx.onBack}
          formData={ctx.formData}
          onGoToStep={ctx.onGoToStep}
        />
      ),
    },
  ],
  LEARNER: [
    personalInfoStep,
    {
      key: "agreement",
      label: "Terms and privacy",
      description: "How we use your information, and what you agree to.",
      render: (ctx) => (
        <LearnerAgreementForm
          onNext={(data) => ctx.onSubmit(data)}
          onBack={ctx.onBack}
          formData={ctx.formData}
          isSubmitting={ctx.isSubmitting}
        />
      ),
    },
  ],
  ORGANISATION: [
    personalInfoStep,
    {
      key: "agreement",
      label: "Terms and privacy",
      description: "How we use your information, and what you agree to.",
      render: (ctx) => (
        <LearnerAgreementForm
          continues
          onNext={ctx.onNext}
          onBack={ctx.onBack}
          formData={ctx.formData}
        />
      ),
    },
    {
      key: "org",
      // The shared wizard's own sub-steps are listed in its place.
      label: "Organisation",
      description: "",
      render: (ctx) => (
        <CreateOrganizationWizard
          onCancel={ctx.onBack}
          draft={ctx.organisationDraft}
          hostOrgsEnabled={ctx.hostOrgsEnabled}
          // Org, platform role, onboarding and consent commit in one tx.
          onboarding={transformOrgOnboardingForm(ctx.formData)}
          afterLaunch={async () => {
            // No save may land after the draft row is deleted below.
            await ctx.onQuiesceDraftSaves();
            await clearOnboardingDraftAction().catch(() => {});
          }}
        />
      ),
    },
  ],
};

const ORG_STEP_COPY: Record<StepKey, [label: string, description: string]> = {
  "org-info": ["Organisation", "Its name, and who gets the invoices."],
  billing: ["Billing", "How it pays for its members."],
  "invite-team": ["Team", "Invite people now, or later."],
  review: ["Check and finish", "Look it over, then create your organisation."],
};

const RAIL_TITLES: Record<OnboardingPathKey, string> = {
  LEARNER: "Let’s set you up",
  EXPERT: "Set up your expert profile",
  ORGANISATION: "Set up your organisation",
};

/**
 * Pick the step registry for a path, defaulting to the learner flow.
 *
 * `Object.hasOwn` rather than `path in ONBOARDING_STEPS`: `in` walks the
 * prototype chain, so "constructor", "toString" and "__proto__" all answer
 * true and yield an Object.prototype member instead of a step array — and the
 * resulting `steps.map(...)` throws during render, taking the "Start over"
 * button down with it.
 *
 * Kept as defence in depth now that the draft payload has a structural schema
 * (`OnboardingDraftPayloadSchema`). That schema strips poisoned KEYS at the
 * storage boundary, but `path` is a legitimate key whose VALUE stays
 * deliberately untyped — a draft holds answers that are not yet valid — so
 * `path: "__proto__"` remains expressible and this guard remains the thing
 * that stops it. It also covers the value arriving from anywhere but a draft.
 */
function resolveRegistryPath(path: unknown): OnboardingPathKey {
  return typeof path === "string" && Object.hasOwn(ONBOARDING_STEPS, path)
    ? (path as OnboardingPathKey)
    : "LEARNER";
}

/** Debounce for step-transition saves (coalesces rapid Next/Back clicks). */
const DRAFT_SAVE_DEBOUNCE_MS = 800;
/** Debounce for field-level saves on the long expert steps. */
const FIELD_AUTOSAVE_DEBOUNCE_MS = 2000;
/** How long sign out waits for the last save. */
const SIGN_OUT_SAVE_WAIT_MS = 4000;
/** One retry before giving up on loading the draft for this visit. */
const DRAFT_LOAD_RETRY_MS = 1500;

/**
 * Payload key → the words the user sees on the form. Only the fields that can
 * realistically dominate a 64KB payload are listed; anything else falls back
 * to generic wording rather than leaking an internal key name into the UI.
 */
const DRAFT_FIELD_LABELS: Record<string, string> = {
  aboutMe: "“About me” summary",
  achievements: "achievements",
  bio: "short bio",
  certificationsList: "certifications",
  customSlots: "custom availability",
  description: "expertise summary",
  educationHistory: "education entries",
  mentoringStyle: "mentoring style",
  organisation: "organisation details",
  qualifications: "qualifications",
  specialization: "specialization",
  verificationDocuments: "verification documents",
  verificationNotes: "verification notes",
  weeklySlots: "weekly availability",
  workExperiences: "work experience entries",
};

/** `Object.hasOwn` for the same reason as `resolveRegistryPath`: the key comes
 *  from a stored payload, and `in` would happily resolve "toString". */
function describeDraftField(field: string | null): string {
  return field && Object.hasOwn(DRAFT_FIELD_LABELS, field)
    ? DRAFT_FIELD_LABELS[field]
    : "longest answers";
}

/**
 * Dead-session recovery: sign out, then return to sign-in preserving the
 * wizard destination. Success navigates straight there; a failed sign-out may
 * leave a valid cookie behind, so the error path goes through the stale-session
 * cleanup endpoint first (fail closed) — otherwise sign-in would bounce
 * straight back to the wizard on the live cookie.
 *
 * Ordinary recovery (`?callbackUrl=/checkout/…`) passes the validated ORIGINAL
 * callback through — wrapping the whole onboarding URL would nest it, and after
 * completion the guard would see a fully-onboarded user on the wizard (without
 * add mode) and drop them on the dashboard, never reaching checkout. Add mode
 * (`?add=EXPERT`) keeps the full wizard URL, which requireNotOnboarded
 * admits for eligible users.
 */
function signOutToSignin() {
  const search = typeof window !== "undefined" ? window.location.search : "";
  const params = new URLSearchParams(search);
  const inner = safeSameOriginPath(params.get("callbackUrl"));
  const here =
    inner && params.get("add") !== "EXPERT"
      ? inner
      : `/form/onboarding${search ? `?${params.toString()}` : ""}`;
  const signinHref = `/auth/signin?callbackUrl=${encodeURIComponent(here)}`;
  void signOutEverywhere(signinHref);
}

interface OnboardingWizardProps {
  /** Add mode: an onboarded learner / org operator adding an expert
   *  identity. Computed by the server page from the live session. */
  addIdentity: boolean;
  /** The guard sent an onboarded user whose path profile is missing. */
  missingProfile: boolean;
  /** Whether organisations may host experts (ENABLE_HOST_ORGS). */
  hostOrgsEnabled: boolean;
}

export function OnboardingWizard({
  addIdentity,
  missingProfile,
  hostOrgsEnabled,
}: Readonly<OnboardingWizardProps>) {
  const { data: session } = useSession();
  const [step, setStep] = useState(0);
  // The path picked on the first step and not yet submitted, for the step list.
  const [pickedPath, setPickedPath] = useState<unknown>(undefined);
  // A restored draft stopped at the terms, which are never saved.
  const [askTermsAgain, setAskTermsAgain] = useState(false);
  const [confirmStartOver, setConfirmStartOver] = useState(false);
  // Saving works: said in the header, so it must be true.
  const [draftLoaded, setDraftLoaded] = useState(false);
  const [finished, setFinished] = useState<FinishedExpert | null>(null);
  const reduceMotion = useReducedMotion();
  const [formData, setFormData] = useState<Partial<OnboardingFormData>>({});
  const [draftRestored, setDraftRestored] = useState(false);
  // The step a saved draft points at when the user had already started
  // typing before it loaded: offered as a button instead of jumped to.
  const [resumeStep, setResumeStep] = useState<number | null>(null);
  // Set by the first pointer or key event inside the wizard before hydration
  // resolved; read once, when the draft lands.
  const interactedRef = useRef(false);
  // The stored draft existed but could not be restored (wizard version bump or
  // a corrupt row). Silence here reads as data loss, so it gets its own banner.
  const [draftQuarantined, setDraftQuarantined] = useState(false);
  // Autosave has stopped because the payload outgrew the column budget. Sticky
  // by nature — every later save fails the same way until something shrinks.
  const [draftOverBudgetField, setDraftOverBudgetField] = useState<
    string | null
  >(null);
  const [draftOverBudget, setDraftOverBudget] = useState(false);
  // This tab is older than the running app: nothing it sends can land until a reload.
  const [appUpdated, setAppUpdated] = useState(false);
  // The draft could not be loaded, so autosave stays off for this visit.
  const [draftUnavailable, setDraftUnavailable] = useState(false);
  // Another tab or device saved a newer draft; this tab stopped saving.
  const [draftConflict, setDraftConflict] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  // Remounts the step forms after "Start over", which hold their own values.
  const [formRun, setFormRun] = useState(0);
  const [organisation, setOrganisation] = useState<OrganisationDraft>({});
  const router = useRouter();
  const { toast } = useToast();

  // Refs gate side effects across renders without re-triggering them:
  //  - draftReadyRef: autosave arms only after a successful load, so a
  //    failed or empty mount-time state never overwrites the stored draft.
  //  - draftCompletedRef: once onboarding succeeds (or the user starts over),
  //    stop saving; the row is being deleted server-side.
  const draftReadyRef = useRef(false);
  const draftCompletedRef = useRef(false);
  const draftSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // CAS base for the next save; read when the queued save runs.
  const draftVersionRef = useRef(0);
  const draftConflictRef = useRef(false);
  // Unsubmitted edits inside the current long step (field-level autosave).
  const stepOverlayRef = useRef<Record<string, unknown>>({});
  // Latest step/state for the pagehide flush and the hydrate merge; synced by
  // the effect below, which is declared before every effect that reads them.
  const stepRef = useRef(0);
  const formDataRef = useRef<Partial<OnboardingFormData>>({});
  const organisationRef = useRef<OrganisationDraft>({});
  // Serialized saves: each reads the version the previous one returned, and
  // the row is never deleted while a save is still unsettled.
  const draftSaveQueueRef = useRef<DraftSaveQueue>(createDraftSaveQueue());
  // True while a step transition is in flight. Guards `handleNext` against a
  // second click on the still-mounted outgoing form; released by
  // AnimatePresence's onExitComplete, or explicitly on an error path that does
  // not change the step.
  const transitioningRef = useRef(false);
  const submittingRef = useRef(false);
  const shownHeadingRef = useRef<HTMLHeadingElement | null>(null);

  useEffect(() => {
    stepRef.current = step;
    formDataRef.current = formData;
    organisationRef.current = organisation;
  }, [step, formData, organisation]);

  // Apply a referral code captured at first touch (signup / r/[code]) now that
  // the user is authenticated. Idempotent server-side; the code is kept until
  // a definitive outcome (success or a terminal 400) so transient failures retry.
  useEffect(() => {
    if (!session?.user?.id) return;
    const code = getPendingReferral();
    if (!code) return;
    fetch("/api/referrals/apply", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code }),
    })
      .then((res) => {
        if (res.ok || res.status === 400) clearPendingReferral();
      })
      .catch(() => {});
  }, [session?.user?.id]);

  // Hydrate the resumable draft once per mount. Runs after the guard has
  // confirmed this user still needs onboarding (or is in add mode).
  useEffect(() => {
    let cancelled = false;
    const sleep = (ms: number) =>
      new Promise<void>((resolve) => setTimeout(resolve, ms));
    async function loadDraft() {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        if (attempt > 0) await sleep(DRAFT_LOAD_RETRY_MS);
        if (cancelled) return null;
        try {
          const result = await loadOnboardingDraftAction();
          if (result.success) return result;
        } catch {
          // Retried once below; then autosave stays off for this visit.
        }
      }
      return null;
    }
    // Add mode pre-fills step 0 from the account. A saved draft and anything
    // typed in this visit both outrank it.
    async function loadSeed(): Promise<Partial<OnboardingFormData>> {
      if (!addIdentity) return {};
      try {
        const seeded = await loadIdentitySeedAction();
        if (seeded.success) {
          return {
            ...seeded.seed,
            path: "EXPERT",
          } as Partial<OnboardingFormData>;
        }
      } catch {
        // The form still renders; the user retypes what did not load.
      }
      return {};
    }
    async function hydrate() {
      const seed = await loadSeed();
      if (cancelled) return;
      const applySeed = () => setFormData((prev) => ({ ...seed, ...prev }));
      const result = await loadDraft();
      if (cancelled) return;
      if (!result) {
        applySeed();
        // Autosave stays off: saving now would overwrite a draft we never saw.
        setDraftUnavailable(true);
        trackOnboardingEvent("draft_load_failed", { reason: "unavailable" });
        return;
      }
      draftVersionRef.current = result.draft?.version ?? 0;
      draftReadyRef.current = true;
      setDraftLoaded(true);
      if (!result.draft) {
        applySeed();
        return;
      }
      const { payload, currentStep, path, quarantined } = result.draft;
      // A quarantined draft is the one case where "nothing restored" is not
      // the same as "nothing was ever saved". Say so: the user typed those
      // answers and is entitled to know they are not coming back.
      if (quarantined) {
        applySeed();
        setDraftQuarantined(true);
        trackOnboardingEvent("draft_quarantined", { currentStep, path });
        return;
      }
      const hasPayload = Object.keys(payload).length > 0;
      if (!hasPayload && !(path && currentStep > 0)) {
        applySeed();
        return;
      }
      // Whatever the user already committed (a step-0 submit that beat this
      // load) outranks the stored draft; the ref holds the latest committed
      // state, and the effective path is needed now to clamp the step.
      const { organisation: storedOrganisation, ...answers } = payload;
      const restored = OrganisationDraftSchema.safeParse(storedOrganisation);
      if (restored.success) setOrganisation(restored.data);
      const merged = {
        ...seed,
        ...answers,
        ...formDataRef.current,
      } as Partial<OnboardingFormData>;
      setFormData(merged);
      // Clamp against the registry the render will select (it reads
      // formData.path, i.e. the merged payload, not the stored column).
      const effectivePath = resolveRegistryPath(merged.path);
      const registry = ONBOARDING_STEPS[effectivePath];
      if (currentStep > 0) {
        // The terms are not saved, so nothing past them opens until they are
        // agreed again.
        const terms = registry.findIndex((s) => s.key === "agreement");
        const last =
          terms >= 0 && !(merged.termsAccepted && merged.privacyAccepted)
            ? terms
            : registry.length - 1;
        const target = Math.max(0, Math.min(currentStep, last));
        setAskTermsAgain(target < Math.min(currentStep, registry.length - 1));
        // Someone already typing on step 0 keeps their place; the banner
        // offers the stored step instead of yanking the form away.
        if (interactedRef.current) {
          setResumeStep(target);
        } else if (target > 0) {
          setStep(target);
        }
      }
      if (currentStep > 0 || hasPayload) setDraftRestored(true);
      trackOnboardingEvent("draft_restored", { currentStep, path });
    }
    void hydrate();
    return () => {
      cancelled = true;
    };
  }, [addIdentity]);

  // The one place a draft snapshot is dispatched. Shared by the debounce
  // timers and the pagehide flush so all go through the same gate and queue.
  const dispatchDraftSave = useCallback(
    (snapshotStep: number, snapshot: Record<string, unknown>) => {
      if (draftConflictRef.current) return;
      const prepared = encodeDraftForSaveDetailed({
        path:
          typeof snapshot.path === "string"
            ? resolveRegistryPath(snapshot.path)
            : null,
        currentStep: snapshotStep,
        payload: snapshot,
        baseVersion: draftVersionRef.current,
      });
      // OVER_BUDGET is sticky: every later save is a no-op until the payload
      // shrinks, so the banner below names the field to trim.
      if (!prepared.ok) {
        trackOnboardingEvent("draft_save_skipped", {
          reason: prepared.reason,
          bytes: prepared.bytes ?? null,
          currentStep: snapshotStep,
        });
        if (prepared.reason === "OVER_BUDGET") {
          setDraftOverBudgetField(prepared.largestField ?? null);
          setDraftOverBudget(true);
        }
        return;
      }
      // Back under budget — the user trimmed something, so stop warning.
      setDraftOverBudget(false);
      const encoded = prepared.value;
      void draftSaveQueueRef.current
        .enqueue(async () => {
          if (draftConflictRef.current || draftCompletedRef.current) return;
          const result = await saveOnboardingDraftAction({
            ...encoded,
            baseVersion: draftVersionRef.current,
          });
          if (result.success) {
            draftVersionRef.current = result.version;
          } else if (result.code === "DRAFT_CONFLICT") {
            draftConflictRef.current = true;
            draftVersionRef.current =
              result.currentVersion ?? draftVersionRef.current;
            setDraftConflict(true);
            trackOnboardingEvent("draft_conflict", {
              currentStep: snapshotStep,
            });
          } else {
            trackOnboardingEvent("draft_save_failed", {
              error: result.code ?? "refused",
            });
          }
        })
        .catch((error: unknown) => {
          if (isStaleDeployError(error)) setAppUpdated(true);
          trackOnboardingEvent("draft_save_failed", { error: "unreachable" });
        });
    },
    [],
  );

  /** Everything on screen: committed answers, this step's edits, the org steps. */
  const draftSnapshot = useCallback(
    (): Record<string, unknown> => ({
      ...formDataRef.current,
      ...stepOverlayRef.current,
      ...(Object.keys(organisationRef.current).length > 0
        ? { organisation: organisationRef.current }
        : {}),
    }),
    [],
  );

  const scheduleDraftSave = useCallback(
    (delayMs: number) => {
      if (!draftReadyRef.current || draftCompletedRef.current) return;
      if (draftSaveTimerRef.current) clearTimeout(draftSaveTimerRef.current);
      draftSaveTimerRef.current = setTimeout(() => {
        draftSaveTimerRef.current = null;
        dispatchDraftSave(stepRef.current, draftSnapshot());
      }, delayMs);
    },
    [dispatchDraftSave, draftSnapshot],
  );

  // A step change commits that step's edits into formData; the overlay only
  // ever describes the step on screen.
  useEffect(() => {
    stepOverlayRef.current = {};
  }, [step]);

  // Autosave: debounce every step/data transition into a single save.
  useEffect(() => {
    if (!session?.user?.id) return;
    scheduleDraftSave(DRAFT_SAVE_DEBOUNCE_MS);
  }, [step, formData, session?.user?.id, scheduleDraftSave]);

  // The organisation steps change on every keystroke, like a long step.
  useEffect(() => {
    if (Object.keys(organisation).length === 0) return;
    scheduleDraftSave(FIELD_AUTOSAVE_DEBOUNCE_MS);
  }, [organisation, scheduleDraftSave]);

  useEffect(() => {
    return () => {
      if (draftSaveTimerRef.current) clearTimeout(draftSaveTimerRef.current);
    };
  }, []);

  const handleDraftChange = useCallback(
    (partial: Record<string, unknown>) => {
      stepOverlayRef.current = { ...stepOverlayRef.current, ...partial };
      if ("path" in partial) setPickedPath(partial.path);
      scheduleDraftSave(FIELD_AUTOSAVE_DEBOUNCE_MS);
    },
    [scheduleDraftSave],
  );

  /** Sends a save that is still waiting for its debounce. */
  const flushDraftSave = useCallback(() => {
    if (!draftReadyRef.current || draftCompletedRef.current) return;
    if (!draftSaveTimerRef.current) return; // nothing pending
    clearTimeout(draftSaveTimerRef.current);
    draftSaveTimerRef.current = null;
    dispatchDraftSave(stepRef.current, draftSnapshot());
  }, [dispatchDraftSave, draftSnapshot]);

  // Flush when the page is hidden or torn down. `pagehide` (not
  // `beforeunload`) because bfcache and iOS Safari only fire the former;
  // `visibilitychange` catches tab switches and app backgrounding.
  useEffect(() => {
    if (!session?.user?.id) return;
    const onVisibility = () => {
      if (document.visibilityState === "hidden") flushDraftSave();
    };
    window.addEventListener("pagehide", flushDraftSave);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("pagehide", flushDraftSave);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [session?.user?.id, flushDraftSave]);

  // Move focus to each new step's heading so screen readers announce it; the
  // first one shown is left alone.
  const focusNewHeading = useCallback((heading: HTMLHeadingElement | null) => {
    if (!heading) return;
    if (shownHeadingRef.current && shownHeadingRef.current !== heading) {
      window.scrollTo(0, 0);
      heading.focus({ preventScroll: true });
    }
    shownHeadingRef.current = heading;
  }, []);

  /** Cancel pending autosave and let every dispatched-but-unsettled save land
   *  BEFORE the caller deletes the draft row. */
  const quiesceDraftSaves = async () => {
    draftCompletedRef.current = true;
    if (draftSaveTimerRef.current) clearTimeout(draftSaveTimerRef.current);
    await draftSaveQueueRef.current.drain().catch(() => {});
  };

  // Only the window before the draft lands matters; afterwards the flag is
  // never read again, so the handler is a no-op once hydration resolved.
  const markInteracted = useCallback(() => {
    if (!draftReadyRef.current) interactedRef.current = true;
  }, []);

  const startOver = async () => {
    await quiesceDraftSaves();
    setDraftRestored(false);
    setResumeStep(null);
    // Both warnings describe the draft being discarded here, so neither can
    // outlive it.
    setDraftQuarantined(false);
    setDraftOverBudget(false);
    setFormData({});
    setOrganisation({});
    setPickedPath(undefined);
    setAskTermsAgain(false);
    stepOverlayRef.current = {};
    setFormRun((run) => run + 1);
    setStep(0);
    await clearOnboardingDraftAction().catch(() => {});
    // The row is gone, so the next save creates it from version 0.
    draftVersionRef.current = 0;
    draftCompletedRef.current = false;
  };

  /** Keep this tab's answers: overwrite the newer draft from here on. */
  const keepThisTabsDraft = () => {
    draftConflictRef.current = false;
    setDraftConflict(false);
    dispatchDraftSave(stepRef.current, draftSnapshot());
  };

  const handleSignOut = async () => {
    // Send what is still waiting for its debounce, but never hold the person
    // on a request that hangs.
    flushDraftSave();
    await Promise.race([
      draftSaveQueueRef.current.drain(),
      new Promise((resolve) => setTimeout(resolve, SIGN_OUT_SAVE_WAIT_MS)),
    ]);
    await quiesceDraftSaves();
    void signOutEverywhere("/");
  };

  const handleNext = async (stepData: Partial<OnboardingFormData>) => {
    // A step transition holds the outgoing form on screen (AnimatePresence
    // mode="wait") with its Continue button still live. A second click in
    // that window would run this again against the ALREADY-incremented `step`
    // and skip the next step's validation.
    if (transitioningRef.current) return;
    transitioningRef.current = true;
    // The guard is released by onExitComplete, which only runs if the step
    // actually changes; every other exit releases it in the finally below.
    let advanced = false;
    try {
      const merged: Partial<OnboardingFormData> = {
        ...formData,
        ...stepData,
      };
      if (stepData.scheduleType) {
        merged.scheduleType = stepData.scheduleType;
        if (stepData.weeklySlots) {
          merged.weeklySlots = [...stepData.weeklySlots];
        }
        if (stepData.customSlots) {
          merged.customSlots = [...stepData.customSlots];
        }
      }
      setFormData(merged);
      // Agreed again, so the request for it goes.
      if (merged.termsAccepted) setAskTermsAgain(false);
      trackOnboardingEvent("step_advance", {
        fromStep: step,
        path: merged.path ?? null,
      });
      setStep((prevStep) => prevStep + 1);
      advanced = true;
    } finally {
      if (!advanced) transitioningRef.current = false;
    }
  };

  // Leaving a step without Continue keeps what was typed as unchecked answers;
  // only that step's Continue, or the final submit, counts them.
  const keepStepEdits = () => {
    const edits = stepOverlayRef.current as Partial<OnboardingFormData>;
    if (Object.keys(edits).length === 0) return;
    setFormData((prev) => ({ ...prev, ...edits }));
  };

  // Back and the stepper share `handleNext`'s guard: the outgoing step's own
  // Back button is live during the exit too, and an unguarded decrement would
  // walk the user back past the step they just left.
  const handleBack = () => {
    if (transitioningRef.current) return;
    // A no-op move changes no key, so onExitComplete would never fire and the
    // guard would stay set — freezing the wizard. Bail before arming it.
    if (step <= 0) return;
    transitioningRef.current = true;
    trackOnboardingEvent("step_back", { fromStep: step });
    keepStepEdits();
    setStep((prevStep) => prevStep - 1);
  };

  // Returns whether the jump was taken. The resume banner clears its stored
  // step only on a true: if a transition is already in flight the guard
  // rejects the jump, and clearing unconditionally would destroy the shortcut
  // without moving the user anywhere.
  const handleGoToStep = (targetStep: number): boolean => {
    if (transitioningRef.current) return false;
    if (targetStep === step) return false;
    transitioningRef.current = true;
    keepStepEdits();
    setStep(targetStep);
    return true;
  };

  const handleSubmit = async (data: Partial<OnboardingFormData>) => {
    // Every final step shares this guard, so a double click submits once.
    if (submittingRef.current) return;
    submittingRef.current = true;
    setIsSubmitting(true);
    try {
      await submitOnboarding(data);
    } finally {
      submittingRef.current = false;
      setIsSubmitting(false);
    }
  };

  const submitOnboarding = async (data: Partial<OnboardingFormData>) => {
    const finalData = { ...formData, ...data };

    try {
      const id = session?.user?.id;
      if (!id) {
        toast({
          title: "Session Expired",
          description: "Please sign in again to continue.",
          variant: "destructive",
        });
        signOutToSignin();
        return;
      }

      const validationResult = OnboardingFormDataSchema.safeParse(finalData);
      if (!validationResult.success) {
        const errors = validationResult.error.issues;
        // Name the fields in the customer's words and send them to the step
        // that owns the first one; the review step cannot fix anything itself.
        const groups = summarizeIssues(
          errors,
          steps.map((s) => s.key),
        );
        const first = groups[0];
        const targetStep = first?.stepKey
          ? steps.findIndex((s) => s.key === first.stepKey)
          : -1;
        toast({
          title: "A few answers need attention",
          description: groups
            .flatMap((g) => g.lines)
            .slice(0, 4)
            .join(" · "),
          variant: "destructive",
        });
        if (targetStep >= 0 && targetStep !== step) {
          keepStepEdits();
          setStep(targetStep);
        }
        // Step keys only — never field values or paths.
        trackOnboardingEvent("submit_validation_failed", {
          groups: groups.length,
          steps: groups
            .map((g) => g.stepKey)
            .filter((k) => k !== null)
            .join(","),
          path: finalData.path ?? null,
        });
        return;
      }

      const requestBody = onboardingSubmitBody(validationResult.data);

      const result = addIdentity
        ? await addExpertIdentityAction(id, requestBody)
        : await updateOnboardingInformationAction(id, requestBody);

      if (!result.success || !result.user) {
        const errorMessage =
          result.error ?? "Failed to save your profile. Please try again.";

        if (result.code === "USER_NOT_FOUND") {
          toast({
            title: "Account Not Found",
            description: "Your session has expired. Please sign in again.",
            variant: "destructive",
          });
          signOutToSignin();
          return;
        }

        trackOnboardingEvent("submit_error", {
          error: result.code ?? "refused",
        });
        // A typed refusal names the field it is about; the step that owns it
        // is where the fix happens, so go there with the sentence.
        const refusedStep = result.field
          ? steps.findIndex((s) => s.key === stepKeyForField(result.field!))
          : -1;
        toast({
          title: result.field
            ? `${describeIssuePath(
                result.index === undefined
                  ? [result.field]
                  : [result.field, result.index],
              )} needs a change`
            : "Unable to Save Profile",
          description: errorMessage,
          variant: "destructive",
        });
        if (refusedStep >= 0 && refusedStep !== step) {
          keepStepEdits();
          setStep(refusedStep);
        }
        return;
      }

      // Success: stop autosaving, drain in-flight saves, then drop the draft
      // (awaited, so the redirect below cannot race the delete).
      await quiesceDraftSaves();
      await clearOnboardingDraftAction().catch(() => {});

      if (finalData.path === "EXPERT" && result.verificationDeferred) {
        trackOnboardingEvent("verification_deferred", {});
      }
      trackOnboardingEvent("submit_success", {
        path: finalData.path ?? null,
        verificationDeferred: Boolean(result.verificationDeferred),
      });

      // An explicit callbackUrl outranks the stashed invite token, which is
      // consumed either way so a stale one never hijacks a later onboarding.
      const callbackUrlParam = new URLSearchParams(window.location.search).get(
        "callbackUrl",
      );
      const safeCallback = safeSameOriginPath(callbackUrlParam);

      let pendingToken: string | null = null;
      try {
        pendingToken = localStorage.getItem("pendingOrgInviteToken");
        if (pendingToken) localStorage.removeItem("pendingOrgInviteToken");
      } catch {
        // Storage unavailable (e.g. private mode): nothing to resume.
      }

      const expertProfileId =
        finalData.path === "EXPERT" && result.user.expertProfileId
          ? String(result.user.expertProfileId)
          : null;

      // A new expert with nowhere else to be sees what to do next. Anyone on
      // the way to a checkout or an invitation goes straight on.
      if (expertProfileId && !safeCallback && !pendingToken) {
        setFinished({
          name: finalData.name ?? "",
          expertProfileId,
          check: result.verificationWarning
            ? "failed"
            : result.verificationDeferred
              ? "later"
              : "sent",
          warning: result.verificationWarning,
        });
        return;
      }

      if (result.verificationWarning) {
        toast({
          title: "Profile saved, but the identity check didn’t go through",
          description: result.verificationWarning,
          variant: "destructive",
        });
      } else if (finalData.path === "EXPERT" && result.verificationDeferred) {
        toast({
          title: "Profile saved",
          description:
            "Add your LinkedIn profile and one document from Settings to get verified.",
        });
      } else if (finalData.path === "EXPERT") {
        toast({
          title: "Profile sent",
          description:
            "Our team is checking it. We’ll email you when the check is done.",
        });
      } else {
        toast({
          title: "Welcome to Familiarise!",
          description:
            "Your profile is ready. Browse our expert directory to book your first session.",
        });
      }

      // Terminal navigation: replace, never push, so Back from the
      // destination does not bounce through the wizard again.
      if (safeCallback) {
        router.replace(safeCallback);
        return;
      }
      if (pendingToken && /^[A-Za-z0-9_-]+$/.test(pendingToken)) {
        router.replace(`/organizations/invite/${pendingToken}`);
        return;
      }
      if (expertProfileId) {
        router.replace(`/dashboard/expert/${expertProfileId}`);
      } else if (finalData.path === "LEARNER" && result.user.learnerProfileId) {
        router.replace(`/dashboard/learner/${result.user.learnerProfileId}`);
      } else {
        router.replace("/dashboard");
      }
    } catch (error: unknown) {
      if (isStaleDeployError(error)) {
        setAppUpdated(true);
        window.scrollTo(0, 0);
        return;
      }
      // A synthetic error carrying only the error NAME: the raw exception can
      // carry submitted field values.
      trackOnboardingEvent("submit_error", { error: "unhandled_exception" });
      Sentry.captureException(
        new Error(
          `onboarding_submit_failed: ${
            error instanceof Error ? error.name : "unknown"
          }`,
        ),
        { tags: { surface: "onboarding", stage: "submit" } },
      );
      toast({
        title: "Something Went Wrong",
        description: "An unexpected error occurred. Please try again.",
        variant: "destructive",
      });
    }
  };

  // Until step 0 is submitted the path is whatever is picked on screen; for
  // anything the registry does not cover the learner flow is the default.
  const currentPath: OnboardingPathKey = addIdentity
    ? "EXPERT"
    : resolveRegistryPath(
        step === 0 ? (pickedPath ?? formData.path) : formData.path,
      );
  const steps = ONBOARDING_STEPS[currentPath];
  const activeStep = steps[step];

  // The organisation step is several screens; each has its own place in the list.
  const { steps: orgSteps, index: orgIndex } = readOrgDraft(
    organisation,
    hostOrgsEnabled,
  );
  const inOrgSteps = activeStep?.key === "org";
  const railSteps = steps.flatMap((s): { key: string; label: string }[] =>
    s.key === "org"
      ? orgSteps.map((o) => ({ key: o.key, label: ORG_STEP_COPY[o.key][0] }))
      : [{ key: s.key, label: s.label }],
  );
  const orgStart = steps.findIndex((s) => s.key === "org");
  const railCurrent = inOrgSteps ? step + orgIndex : step;
  const orgKey = orgSteps[orgIndex].key;
  const [title, description] = inOrgSteps
    ? ORG_STEP_COPY[orgKey]
    : [activeStep?.label, activeStep?.description];

  const goToListed = (index: number) => {
    if (inOrgSteps && index >= orgStart) {
      setOrganisation((prev) => ({
        ...prev,
        stepKey: orgSteps[index - orgStart].key,
      }));
    } else {
      handleGoToStep(index);
    }
  };

  const stepContext: OnboardingStepContext = {
    hostOrgsEnabled,
    formData,
    userId: session?.user?.id,
    addIdentity,
    onNext: handleNext,
    onBack: handleBack,
    onSubmit: handleSubmit,
    onGoToStep: handleGoToStep,
    onQuiesceDraftSaves: quiesceDraftSaves,
    onDraftChange: handleDraftChange,
    isSubmitting,
    organisationDraft: [organisation, setOrganisation],
  };

  if (finished) return <OnboardingFinished {...finished} />;

  const saving =
    draftLoaded && !draftConflict && !draftOverBudget && !appUpdated;
  const help = (
    <div className={cn("space-y-3", MUTED)}>
      <p>
        Need help?{" "}
        <Link href="/support" className={INLINE_LINK}>
          Contact support
        </Link>
      </p>
      {/* Add mode runs on an account that already finished. */}
      {!addIdentity && !missingProfile && (
        <p>
          An account that isn’t set up and has no other activity is deleted{" "}
          {UNFINISHED_ACCOUNT_TTL_DAYS} days after it was created. Don’t want
          it? <DeleteUnfinishedAccount />
        </p>
      )}
    </div>
  );
  const startOverButton = (
    <button
      type="button"
      onClick={() => setConfirmStartOver(true)}
      className={ACTION_LINK}
    >
      Start over
    </button>
  );
  const offerResume = resumeStep !== null && resumeStep !== step;

  return (
    <OnboardingShell
      actions={
        <>
          {saving && (
            <span className={cn("hidden md:inline", MUTED)}>
              We save your answers as you go
            </span>
          )}
          <button
            type="button"
            onClick={() => void handleSignOut()}
            className="inline-flex min-h-11 items-center font-semibold underline-offset-4 hover:underline"
          >
            Sign out
          </button>
        </>
      }
    >
      <div className="grid items-start gap-6 lg:grid-cols-[17rem_minmax(0,1fr)] lg:gap-10 xl:grid-cols-[20rem_minmax(0,1fr)] xl:gap-14">
        <aside className="lg:sticky lg:top-28">
          <p className={cn("mb-6 hidden lg:block", PANEL_TITLE)}>
            {RAIL_TITLES[currentPath]}
          </p>
          <OnboardingStepper
            steps={railSteps}
            current={railCurrent}
            onGoToStep={goToListed}
          />
          <div className="mt-6 hidden border-t border-zinc-200 pt-3 lg:block">
            {help}
          </div>
        </aside>

        <div
          className="min-w-0 space-y-5"
          onPointerDownCapture={markInteracted}
          onKeyDownCapture={markInteracted}
        >
          {appUpdated && (
            <OnboardingNotice
              title="The app was updated"
              actions={
                <button
                  type="button"
                  onClick={() => window.location.reload()}
                  className={ACTION_LINK}
                >
                  Refresh
                </button>
              }
            >
              This page is an older version, so your answers can’t be saved from
              it. Refresh to carry on from your last saved answers.
            </OnboardingNotice>
          )}

          {missingProfile && (
            <OnboardingNotice
              title="Your account is ready, but its profile is missing"
              actions={
                <Link href="/support" className={ACTION_LINK}>
                  Contact support
                </Link>
              }
            >
              So we couldn’t open your dashboard. Our support team can put it
              back.
            </OnboardingNotice>
          )}

          {draftConflict && (
            <OnboardingNotice
              title="There are newer answers in another tab or device"
              actions={
                <>
                  <button
                    type="button"
                    onClick={() => window.location.reload()}
                    className={ACTION_LINK}
                  >
                    Load the newer ones
                  </button>
                  <button
                    type="button"
                    onClick={keepThisTabsDraft}
                    className={ACTION_LINK}
                  >
                    Keep these ones
                  </button>
                </>
              }
            >
              This tab has stopped saving until you choose.
            </OnboardingNotice>
          )}

          {draftUnavailable && (
            <OnboardingNotice
              tone="info"
              title="We couldn’t load your saved answers"
            >
              This visit isn’t saved as you go. You can still finish and send
              it.
            </OnboardingNotice>
          )}

          {draftRestored && (
            <OnboardingNotice
              tone="info"
              compact
              title={
                offerResume
                  ? `Welcome back. You had reached step ${resumeStep + 1}`
                  : "We kept your answers"
              }
              actions={
                <>
                  {offerResume && (
                    <button
                      type="button"
                      className={ACTION_LINK}
                      // Through the guard: the step-0 form stays live while it
                      // leaves, so a bare jump could be followed by its Continue.
                      onClick={() => {
                        if (handleGoToStep(resumeStep)) setResumeStep(null);
                      }}
                    >
                      Resume at step {resumeStep + 1}
                    </button>
                  )}
                  {startOverButton}
                </>
              }
            >
              {(offerResume || askTermsAgain) && (
                <>
                  {offerResume && "What you type here is kept either way. "}
                  {askTermsAgain &&
                    "Please agree to the terms again. We record your agreement only when you finish."}
                </>
              )}
            </OnboardingNotice>
          )}

          {draftQuarantined && (
            <OnboardingNotice title="This form has changed since your last visit">
              We couldn’t bring back your earlier answers, so please fill them
              in again. We save everything from here on.
            </OnboardingNotice>
          )}

          {/* Non-blocking: submit has its own larger limits, so only resuming
              later is at risk. */}
          {draftOverBudget && (
            <OnboardingNotice title="Your answers are too long to save">
              You can still finish today. To save your progress, make your{" "}
              <strong>{describeDraftField(draftOverBudgetField)}</strong>{" "}
              shorter.
            </OnboardingNotice>
          )}

          {/* `mode="wait"` so the outgoing step finishes before the next mounts.
              `onExitComplete` releases the advance guard: the outgoing form is
              still on screen and still live for the whole exit. */}
          <AnimatePresence
            mode="wait"
            onExitComplete={() => {
              transitioningRef.current = false;
            }}
          >
            <motion.div
              key={`${formRun}-${inOrgSteps ? orgKey : activeStep?.key}`}
              initial={reduceMotion ? false : stepHidden}
              animate={stepVisible}
              exit={stepGone}
              transition={reduceMotion ? { duration: 0 } : stepTransition}
              className="space-y-5"
            >
              <div>
                <h1
                  ref={focusNewHeading}
                  tabIndex={-1}
                  className={cn(PAGE_TITLE, "outline-none")}
                >
                  {title}
                </h1>
                <p className="mt-2 text-lg">{description}</p>
              </div>
              {activeStep?.render(stepContext)}
            </motion.div>
          </AnimatePresence>

          <div className="lg:hidden">{help}</div>
        </div>
      </div>

      <AlertDialog open={confirmStartOver} onOpenChange={setConfirmStartOver}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Start over?</AlertDialogTitle>
            <AlertDialogDescription>
              This deletes the answers saved here. You can’t get them back.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep my answers</AlertDialogCancel>
            <AlertDialogAction onClick={() => void startOver()}>
              Delete and start over
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </OnboardingShell>
  );
}
