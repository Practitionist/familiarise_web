import React, { useCallback, useEffect, useState } from "react";
import { scrollToFirstErrorSoon } from "@/lib/forms/scroll-to-first-error";
import { FieldError } from "@/components/ui/field-error";
import { useForm, Controller } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { ChevronDown, Loader2 } from "lucide-react";
import {
  AREA,
  FIELD,
  LABEL,
  MUTED,
  Panel,
  PRIMARY_BUTTON,
  SECONDARY_BUTTON,
  STEP_BUTTON,
  StepActions,
} from "@/components/onboarding/parts";
import { OnboardingNotice } from "@/components/onboarding/OnboardingNotice";
import { cn } from "@/utils/tailwind";
import { PersonalInfoAndRoleFormSchema } from "@/utils/onboarding";
import { DATE_OF_BIRTH_HELPER } from "@/lib/compliance/age";
import { trackOnboardingEvent } from "@/utils/onboarding-telemetry";
import { useSession } from "@/lib/auth-client";
import { z } from "zod";
import { OnboardingPath, Gender } from "@prisma/client";

type FormData = z.infer<typeof PersonalInfoAndRoleFormSchema>;
// DateOfBirthSchema accepts a Date OR a `YYYY-MM-DD` string (the wizard
// round-trips values through JSON between steps) and always yields a Date, so
// the schema's input and output types differ. useForm needs both spelled out;
// inferring from the output alone makes the resolver unassignable.
type FormInput = z.input<typeof PersonalInfoAndRoleFormSchema>;

interface Props {
  onNext: (data: FormData) => void;
  initialData: Partial<FormData>;
  /**
   * Add mode: an onboarded account adding the expert persona. The path is
   * fixed, the picker is hidden, and the pending-invite gate is skipped — the
   * user is here BECAUSE of an invite.
   */
  lockedPath?: "EXPERT";
  /** Field-level autosave: each answer as the person changes it. */
  onDraftChange?: (partial: Record<string, unknown>) => void;
}

// User-facing copy avoids internal role jargon (#onboarding-ux): "LEARNER"
// means nothing to a new visitor — the picker answers "what do you want to
// do?" instead.
const PATHS: { path: OnboardingPath; title: string; description: string }[] = [
  {
    path: "LEARNER",
    title: "I want to learn from an expert",
    description: "Find someone who has done it, and book your first session.",
  },
  {
    path: "EXPERT",
    title: "I want to share what I know",
    description: "Make your profile, set your hours and take bookings.",
  },
  {
    path: "ORGANISATION",
    title: "For my organisation",
    description: "Set up a space for your company, school or college.",
  },
];

const GENDER_OPTIONS = [
  { value: "MALE", label: "Male" },
  { value: "FEMALE", label: "Female" },
  { value: "NON_BINARY", label: "Non-binary" },
  { value: "PREFER_NOT_TO_SAY", label: "Prefer not to say" },
];

/** Longer than a warm answer (~0.5 s), shorter than the cold-instance ceiling. */
const INVITE_CHECK_TIMEOUT_MS = 8_000;

const PersonalInfoAndRoleForm: React.FC<Props> = ({
  onNext,
  initialData,
  lockedPath,
  onDraftChange,
}) => {
  const { data: session } = useSession();
  const [optionalOpen, setOptionalOpen] = useState(false);
  // Covers the async `onNext`; if the parent does not advance, the
  // `finally` re-enables the button for retry.
  const [isSubmitting, setIsSubmitting] = useState(false);

  // #840 — invitees skip the role-picker entirely when they have a pending
  // org invitation; picking a B2C tile would create unwanted profiles.
  // CR #1245 r2 — tri-state: inviteCheckDone=false = checking, =true with
  // pendingInvite=null = none found, otherwise an invite exists. The role
  // picker MUST NOT render while checking or on failure: an earlier version
  // nested these branches inside `if (pendingInvite)`, so while the fetch
  // was in flight (pendingInvite === null) the full form flashed and a fast
  // submitter could file a B2C role before the invite panel ever appeared.
  const [inviteCheckDone, setInviteCheckDone] = useState(false);
  const [inviteCheckError, setInviteCheckError] = useState(false);
  const [pendingInvite, setPendingInvite] = useState<{
    organizationName: string;
    role: string;
    organizationId: string;
  } | null>(null);
  const [pendingInviteCount, setPendingInviteCount] = useState(0);
  // Audited escape hatch: the panel used to be non-dismissible, so a stray
  // invite row (expired-sweep regression, wrong address) locked the user out
  // of onboarding with no recourse. Bypassing records a breadcrumb with the
  // invite role (never the address) so the funnel stays honest; the emailed
  // link still accepts afterwards.
  const [continuedWithoutInvite, setContinuedWithoutInvite] = useState(false);
  // The whole step waits on this one request, so it must settle: a cold
  // instance can hold the connection for the full function ceiling, and
  // the browser would show "Checking…" for as long as it is held open.
  const loadPendingInvites = useCallback(() => {
    setInviteCheckDone(false);
    setInviteCheckError(false);
    fetch("/api/user/pending-invites", {
      signal: AbortSignal.timeout(INVITE_CHECK_TIMEOUT_MS),
    })
      .then((r) => (r.ok ? r.json() : Promise.reject("fetch failed")))
      .then((d) => {
        const invites = Array.isArray(d?.invites) ? d.invites : [];
        if (invites.length > 0) {
          setPendingInvite(invites[0]);
          setPendingInviteCount(invites.length);
        } else {
          setPendingInvite(null);
          setPendingInviteCount(0);
        }
        setInviteCheckDone(true);
      })
      .catch(() => {
        setInviteCheckError(true);
        setInviteCheckDone(true);
      });
  }, []);
  useEffect(() => {
    if (lockedPath) {
      setInviteCheckDone(true);
      return;
    }
    loadPendingInvites();
  }, [loadPendingInvites, lockedPath]);

  const {
    register,
    handleSubmit,
    control,
    watch,
    reset,
    formState: { errors },
  } = useForm<FormInput, unknown, FormData>({
    resolver: zodResolver(PersonalInfoAndRoleFormSchema),
    // Was `onChange`, which re-validated on every keystroke and so showed
    // "required" and a malformed-email error while the user was still typing
    // the field — most visibly on DOB, which is empty-but-valid for most of
    // its own length. `onTouched` is the right split: nothing is validated
    // until the field has been left once, and from then on every keystroke
    // revalidates, so a correction is confirmed as the user types.
    //
    // `onBlur` + `reValidateMode: "onChange"` looks equivalent and is not —
    // reValidateMode only engages AFTER a submit, so between first blur and
    // submit a corrected field keeps showing its stale error.
    mode: "onTouched",
    defaultValues: {
      name: "",
      email: session?.user?.email || "",
      onlineStatus: false,
      onboardingCompleted: false,
      path: lockedPath ?? OnboardingPath.LEARNER,
      gender: null,
      city: "",
      country: "",
      linkedinUrl: "",
      bio: "",
      ...initialData,
      ...(lockedPath ? { path: lockedPath } : {}),
    },
  });

  // Sync form values when initialData changes: back navigation, and the
  // saved draft or identity seed arriving after mount. Fields the user has
  // already typed into win over the stored values — a draft that loads
  // slowly on a cold instance must never overwrite live typing.
  useEffect(() => {
    if (initialData && Object.keys(initialData).length > 0) {
      reset(
        {
          name: "",
          email: session?.user?.email || "",
          onlineStatus: false,
          onboardingCompleted: false,
          path: lockedPath ?? OnboardingPath.LEARNER,
          gender: null,
          city: "",
          country: "",
          linkedinUrl: "",
          bio: "",
          ...initialData,
          ...(lockedPath ? { path: lockedPath } : {}),
        },
        { keepDirtyValues: true },
      );
    }
  }, [initialData, reset, session?.user?.email, lockedPath]);

  // Sync email from session when it loads after form mount
  useEffect(() => {
    if (session?.user?.email) {
      reset((prev) => ({ ...prev, email: session.user.email }), {
        keepDirtyValues: true,
      });
    }
  }, [session?.user?.email, reset]);

  // Only what the person changed: an untouched default must not overwrite a
  // saved answer that has yet to load.
  useEffect(() => {
    if (!onDraftChange) return;
    const subscription = watch((values, { name, type }) => {
      if (type === "change" && name) onDraftChange({ [name]: values[name] });
    });
    return () => subscription.unsubscribe();
  }, [watch, onDraftChange]);

  const bioLength = watch("bio")?.length || 0;

  const onSubmit = async (data: FormData) => {
    const submissionData = {
      ...data,
      email: session?.user?.email || "",
    };
    setIsSubmitting(true);
    try {
      await onNext(submissionData);
    } finally {
      setIsSubmitting(false);
    }
  };

  // #840 — invitees with a pending org invitation see the invite panel
  // instead of the role tiles, so they can't accidentally create a B2C
  // profile. Flat tri-state (checking → error → invite → form): the picker
  // below renders ONLY when the check settled with no invite, or when the
  // user explicitly continued without it.
  if (!inviteCheckDone) {
    return (
      <p role="status" className="py-8 text-lg">
        Checking for pending invitations…
      </p>
    );
  }
  // The check can fail for as long as an instance stays cold; Retry alone
  // would lock the user out of onboarding, so the form is always reachable.
  if (inviteCheckError && !pendingInvite && !continuedWithoutInvite) {
    return (
      <Panel title="We couldn’t check for invitations">
        <p className="max-w-[36em]">
          If an organisation invited you, the link in its email still works
          afterwards.
        </p>
        <div className="mt-5 flex flex-col gap-3 sm:flex-row">
          <button
            type="button"
            className={PRIMARY_BUTTON}
            onClick={() => loadPendingInvites()}
          >
            Try again
          </button>
          <button
            type="button"
            className={SECONDARY_BUTTON}
            onClick={() => {
              trackOnboardingEvent("invite_check_skipped", {});
              setContinuedWithoutInvite(true);
            }}
          >
            Continue without checking
          </button>
        </div>
      </Panel>
    );
  }
  if (pendingInvite && !continuedWithoutInvite) {
    return (
      <Panel title={`${pendingInvite.organizationName} has invited you`}>
        <p className="max-w-[36em]">
          Open the link in its email to join. Your profile is set up as part of
          that.
        </p>
        {pendingInviteCount > 1 && (
          <p className={cn("mt-2", MUTED)}>
            You have {pendingInviteCount} invitations. Look in your email for
            all of them.
          </p>
        )}
        <button
          type="button"
          className={cn(SECONDARY_BUTTON, "mt-5")}
          onClick={() => {
            trackOnboardingEvent("invite_bypassed", {
              inviteRole: pendingInvite.role,
            });
            setContinuedWithoutInvite(true);
          }}
        >
          Continue without this invite
        </button>
        <p className={cn("mt-2", MUTED)}>
          You can still accept it from your email later.
        </p>
      </Panel>
    );
  }

  const field = (
    id: "phone" | "city" | "country" | "address" | "linkedinUrl",
    label: string,
    placeholder?: string,
  ) => (
    <div className="space-y-2">
      <Label htmlFor={id} className={LABEL}>
        {label}
      </Label>
      <Input
        id={id}
        {...register(id)}
        placeholder={placeholder}
        className={FIELD}
      />
      <FieldError message={errors[id]?.message} />
    </div>
  );

  return (
    <form
      onSubmit={handleSubmit(onSubmit, () => scrollToFirstErrorSoon())}
      className="space-y-5"
    >
      {/* The path comes first: it decides every step after this one. Hidden in
          add mode, where it is fixed. */}
      {lockedPath ? (
        <OnboardingNotice tone="info" title="You are adding an expert profile">
          It joins the account you already have. Check your details, then set up
          your work, hours and identity check.
        </OnboardingNotice>
      ) : null}
      <div className={lockedPath ? "hidden" : undefined}>
        <Panel title="What brings you here?">
          {/* A native radio inside a fieldset: the group, the selection and the
              arrow keys come with it. */}
          <Controller
            name="path"
            control={control}
            render={({ field: pathField }) => (
              <fieldset
                className="border-0 p-0"
                aria-describedby={errors.path ? "role-picker-error" : undefined}
              >
                <legend className="sr-only">What brings you here?</legend>
                <div className="grid gap-2.5 lg:grid-cols-3">
                  {PATHS.map(({ path, title, description }) => (
                    <label
                      key={path}
                      className={cn(
                        "flex min-h-[3.75rem] cursor-pointer items-center gap-3 rounded-xl border p-3.5 has-[:focus-visible]:outline has-[:focus-visible]:outline-[3px] has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-zinc-950",
                        pathField.value === path
                          ? "border-zinc-950 ring-1 ring-zinc-950"
                          : "border-zinc-300",
                      )}
                    >
                      <input
                        type="radio"
                        name={pathField.name}
                        value={path}
                        checked={pathField.value === path}
                        onChange={() => pathField.onChange(path)}
                        onBlur={pathField.onBlur}
                        ref={pathField.ref}
                        className="h-5 w-5 shrink-0 accent-zinc-950"
                      />
                      <span>
                        <span className="block font-bold">{title}</span>
                        <span className={cn("block text-[0.9375rem]", MUTED)}>
                          {description}
                        </span>
                      </span>
                    </label>
                  ))}
                </div>
              </fieldset>
            )}
          />
          <FieldError id="role-picker-error" message={errors.path?.message} />
        </Panel>
      </div>

      <Panel title="Your details">
        <div className="grid gap-5 md:grid-cols-2 md:gap-x-6">
          <div className="space-y-2">
            <Label htmlFor="name" className={LABEL}>
              Full name
            </Label>
            <Input
              id="name"
              autoComplete="name"
              {...register("name")}
              className={FIELD}
            />
            <FieldError message={errors.name?.message} />
          </div>

          <div className="space-y-2">
            <Label htmlFor="email" className={LABEL}>
              Email
            </Label>
            <Input
              id="email"
              type="email"
              value={session?.user?.email || ""}
              // readOnly, so it stays focusable, announced and submitted.
              readOnly
              aria-readonly="true"
              className={cn(FIELD, "bg-zinc-100")}
            />
            <p className={cn("text-[0.9375rem]", MUTED)}>
              You signed up with this, so it can’t be changed here.
            </p>
          </div>

          {/* Familiarise is 18+ only. The one neutral age ask: outside the
              optional fold, which would hide the input and its error. */}
          <div className="space-y-2">
            <Label htmlFor="dateOfBirth" className={LABEL}>
              Date of birth
            </Label>
            <Controller
              name="dateOfBirth"
              control={control}
              render={({ field }) => (
                <Input
                  id="dateOfBirth"
                  type="date"
                  className={FIELD}
                  max={new Date().toISOString().slice(0, 10)}
                  // Handles both shapes the schema accepts: a Date from this
                  // input, or a `YYYY-MM-DD` string restored from the wizard's
                  // JSON round-trip on back-navigation.
                  value={
                    field.value instanceof Date
                      ? isNaN(field.value.getTime())
                        ? ""
                        : field.value.toISOString().slice(0, 10)
                      : typeof field.value === "string"
                        ? field.value.slice(0, 10)
                        : ""
                  }
                  onChange={(e) => {
                    field.onChange(
                      e.target.value ? new Date(e.target.value) : undefined,
                    );
                    // A date input only emits a complete date, so entry is
                    // finished here: validate now, not on the next blur.
                    field.onBlur();
                  }}
                  aria-invalid={!!errors.dateOfBirth}
                />
              )}
            />
            {errors.dateOfBirth ? (
              <FieldError message={errors.dateOfBirth.message} />
            ) : (
              <p className={cn("text-[0.9375rem]", MUTED)}>
                {DATE_OF_BIRTH_HELPER}
              </p>
            )}
          </div>
        </div>

        <Collapsible
          open={optionalOpen}
          onOpenChange={setOptionalOpen}
          className="mt-6 border-t border-zinc-200"
        >
          <CollapsibleTrigger className="flex min-h-[3.25rem] w-full items-center justify-between gap-3 text-left font-bold focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-zinc-950">
            <span>Add more about you</span>
            <span className={cn("flex items-center gap-2 font-normal", MUTED)}>
              Optional
              <ChevronDown
                aria-hidden="true"
                className={cn("h-5 w-5", optionalOpen && "rotate-180")}
              />
            </span>
          </CollapsibleTrigger>
          <CollapsibleContent>
            <p className={cn("mb-4", MUTED)}>
              You can add these later in Settings.
            </p>
            <div className="grid gap-5 md:grid-cols-2 md:gap-x-6">
              {field("phone", "Phone number", "+91 98765 43210")}
              <div className="space-y-2">
                <Label htmlFor="gender" className={LABEL}>
                  Gender
                </Label>
                <Controller
                  name="gender"
                  control={control}
                  render={({ field }) => (
                    <Select
                      value={field.value || undefined}
                      onValueChange={(value) => field.onChange(value as Gender)}
                    >
                      <SelectTrigger id="gender" className={FIELD}>
                        <SelectValue placeholder="Choose" />
                      </SelectTrigger>
                      <SelectContent>
                        {GENDER_OPTIONS.map((option) => (
                          <SelectItem key={option.value} value={option.value}>
                            {option.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  )}
                />
              </div>
              {field("city", "City", "For example, Pune")}
              {field("country", "Country", "For example, India")}
              {field("address", "Full address")}
              {field(
                "linkedinUrl",
                "LinkedIn profile",
                "https://linkedin.com/in/yourname",
              )}
              <div className="space-y-2 md:col-span-2">
                <Label htmlFor="bio" className={LABEL}>
                  Short bio
                </Label>
                <Textarea
                  id="bio"
                  {...register("bio")}
                  rows={2}
                  className={AREA}
                />
                <p className={cn("text-[0.9375rem]", MUTED)}>
                  One or two lines, shown on your profile. {bioLength} of 160
                  letters.
                </p>
                <FieldError message={errors.bio?.message} />
              </div>
            </div>
          </CollapsibleContent>
        </Collapsible>
      </Panel>

      <StepActions>
        <button type="submit" className={STEP_BUTTON} disabled={isSubmitting}>
          {isSubmitting ? (
            <>
              <Loader2 className="h-4 w-4 animate-spin" />
              Continuing...
            </>
          ) : (
            "Continue"
          )}
        </button>
      </StepActions>
    </form>
  );
};

export default PersonalInfoAndRoleForm;
