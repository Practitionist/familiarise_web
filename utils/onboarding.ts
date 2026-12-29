import { z } from "zod";
import { DisplayNameSchema } from "@/schemas/auth";
import {
  ScheduleType,
  OnboardingPath,
  Gender,
  OfferingFormat,
  AchievementType,
} from "@prisma/client";
import { experienceValidation } from "@/schemas/shared";
import { timeZoneSchema } from "@/schemas/common/time-zone";
import { optionalE164PhoneSchema } from "@/schemas/phone";
import { webUrlSchema } from "@/schemas/url";
import { DateOfBirthSchema } from "@/lib/compliance/age";
import { MAX_OUTSTANDING_UPLOADS } from "@/lib/verification/documents";
import {
  WeeklySlotSchema,
  CustomSlotSchema,
  ExpertProfileSchema,
  LearnerProfileSchema,
  WorkExperienceSchema,
  EducationSchema,
  CertificationSchema,
  LONG_FORM_TEXT_MAX,
  linkedinProfileUrlFormSchema,
} from "@/schemas/user";

// ============================================================================
// SHARED FIELD SCHEMAS (defined once, reused everywhere)
// ============================================================================

export const AchievementCreateInputSchema = z.object({
  id: z.string().optional(),
  title: z.string().min(1, "Achievement title is required"),
  // Capped like the other pasteable free-text fields — see the note on
  // LONG_FORM_TEXT_MAX in schemas/user.ts.
  description: z
    .string()
    .max(
      LONG_FORM_TEXT_MAX,
      `Description must be ${LONG_FORM_TEXT_MAX} characters or less`,
    )
    .optional(),
  url: webUrlSchema().or(z.literal("")).optional(),
  imageUrl: webUrlSchema().or(z.literal("")).optional(),
  achievementType: z.nativeEnum(AchievementType).default(AchievementType.OTHER),
});

// Scalar expert fields — picked from the single source of truth
const expertScalarFields = ExpertProfileSchema.pick({
  description: true,
  experience: true,
  headline: true,
  websiteUrl: true,
  twitterUrl: true,
  githubUrl: true,
  videoIntroUrl: true,
  languages: true,
  toolsAndTechnologies: true,
  mentoringStyle: true,
  offeringFormats: true,
  qualifications: true,
  specialization: true,
  scheduleType: true,
});

// Frontend-shaped relational fields (domain with name, arrays of objects)
const domainRefSchema = z.object({ id: z.string(), name: z.string() });
const subDomainRefSchema = z.object({
  id: z.string(),
  name: z.string(),
  domainId: z.string(),
});
const tagRefSchema = z.object({
  id: z.string(),
  name: z.string(),
  domainId: z.string(),
});

// Prisma-shaped relational fields (connect/set syntax)
const prismaRelationsSchema = z.object({
  domain: z.object({ connect: z.object({ id: z.string() }) }),
  subDomains: z
    .object({
      connect: z.array(z.object({ id: z.string() })).optional(),
      set: z.array(z.object({ id: z.string() })).optional(),
    })
    .optional(),
  tags: z
    .object({
      connect: z.array(z.object({ id: z.string() })).optional(),
      set: z.array(z.object({ id: z.string() })).optional(),
    })
    .optional(),
  availabilityWindowsWeekly: z
    .object({ create: z.array(WeeklySlotSchema).optional() })
    .optional(),
  availabilityWindowsCustom: z
    .object({ create: z.array(CustomSlotSchema).optional() })
    .optional(),
});

// ============================================================================
// SERVER INPUT SCHEMAS (Prisma-shaped, used by server processing)
// ============================================================================

export const BaseExpertProfileCreateInputSchema = expertScalarFields.merge(
  prismaRelationsSchema,
);

// The wizard's "at least one window" rule lived only in the client; the
// server now refuses an EXPERT payload whose chosen schedule type carries no
// windows (the same rule the settings PUT and lib/scheduling/availability-contract
// enforce), so a direct caller cannot onboard an unbookable expert.
export const ExpertProfileCreateObjectSchema = z.object({
  create: BaseExpertProfileCreateInputSchema.superRefine((data, ctx) => {
    const weekly = data.availabilityWindowsWeekly?.create?.length ?? 0;
    const custom = data.availabilityWindowsCustom?.create?.length ?? 0;
    const count = data.scheduleType === ScheduleType.CUSTOM ? custom : weekly;
    if (count === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Add at least one availability window for the chosen schedule",
        path: [
          data.scheduleType === ScheduleType.CUSTOM
            ? "availabilityWindowsCustom"
            : "availabilityWindowsWeekly",
        ],
      });
    }
  }),
});

export const BaseLearnerProfileCreateInputSchema = LearnerProfileSchema;

export const LearnerProfileCreateObjectSchema = z.object({
  create: BaseLearnerProfileCreateInputSchema,
});

// ============================================================================
// SERVER PAYLOAD SCHEMA (what the API receives)
// ============================================================================

// #region Verification References

/**
 * A client-supplied reference to one uploaded verification document.
 *
 * Only `id` is meaningful. Everything else exists so the form can render a row
 * for a document it already has, and **none of it is persisted** — the server
 * writes only `id`, and `lib/verification/submit-request.ts` re-reads every row
 * it links with `uploadedByUserId` scoping and a count assertion. A client that
 * invents a `fileUrl` here changes nothing but its own rendering.
 *
 * This was `z.array(z.any())`, which is not a safety valve but a false claim:
 * `safeParse` could never raise a field error for a malformed array, so the form
 * failed silently, and the array itself was unbounded (#1869).
 */
export const VerificationDocumentRefSchema = z
  .object({
    id: z.string().min(1),
    /** Draft rows carry no server id and are dropped, not persisted. */
    isOnboardingUpload: z.boolean().optional(),
    fileName: z.string().max(255).optional(),
    originalName: z.string().max(255).optional(),
    fileSize: z.number().int().nonnegative().optional(),
    mimeType: z.string().max(100).optional(),
    fileUrl: z.string().max(2048).optional(),
    storagePath: z.string().max(1024).optional(),
    description: z.string().max(500).optional(),
  })
  .strip();

/** One document limit for the wizard, the submit payload and the upload route. */
export const MAX_VERIFICATION_DOCUMENTS = MAX_OUTSTANDING_UPLOADS;

/** Admin-facing free text on a verification submission. */
export const VERIFICATION_NOTES_MAX = 500;

const VerificationDocumentsSchema = z
  .array(VerificationDocumentRefSchema)
  .max(
    MAX_VERIFICATION_DOCUMENTS,
    `You can attach at most ${MAX_VERIFICATION_DOCUMENTS} documents`,
  )
  .optional();

// #endregion

export const BIO_MAX = 160;

export const OnboardingBaseSchema = z.object({
  name: DisplayNameSchema,
  email: z.string().email("Invalid email address").max(320),
  phone: optionalE164PhoneSchema,
  address: z.string().optional(),
  timezone: timeZoneSchema.optional(),
  onlineStatus: z.boolean().optional().default(false),
  onboardingCompleted: z.boolean().optional().default(false),
  dateOfBirth: DateOfBirthSchema,
  gender: z.nativeEnum(Gender).optional().nullable(),
  city: z.string().optional(),
  country: z.string().optional(),
  linkedinUrl: linkedinProfileUrlFormSchema,
  bio: z.string().max(BIO_MAX).optional(),
  verificationLinkedinUrl: linkedinProfileUrlFormSchema,
  verificationNotes: z.string().max(VERIFICATION_NOTES_MAX).optional(),
  verificationDocuments: VerificationDocumentsSchema,
});

/**
 * Consent on every completion path. The browser sends only the two literals;
 * the server stamps the timestamps and `TERMS_VERSION`.
 */
export const OnboardingConsentSchema = z.object({
  termsAccepted: z.literal(true, {
    error: "Accept the terms of service to continue",
  }),
  privacyAccepted: z.literal(true, {
    error: "Accept the privacy policy to continue",
  }),
  marketingConsent: z.boolean().optional(),
});

export type OnboardingConsent = z.infer<typeof OnboardingConsentSchema>;

/** The interstitial for invitees and SSO members: an 18+ DOB plus consent. */
export const OnboardingGateSchema = OnboardingConsentSchema.extend({
  dateOfBirth: DateOfBirthSchema,
});

export type OnboardingGateInput = z.infer<typeof OnboardingGateSchema>;

const OnboardingSubmitBaseSchema = OnboardingBaseSchema.merge(
  OnboardingConsentSchema,
);

export const OnboardingDataSchema = z.discriminatedUnion("path", [
  OnboardingSubmitBaseSchema.extend({
    path: z.literal(OnboardingPath.EXPERT),
    expertProfile: ExpertProfileCreateObjectSchema,
    learnerProfile: z.undefined().optional(),
  }),
  OnboardingSubmitBaseSchema.extend({
    path: z.literal(OnboardingPath.LEARNER),
    expertProfile: z.undefined().optional(),
    learnerProfile: LearnerProfileCreateObjectSchema,
  }),
]);

// ============================================================================
// FORM SCHEMAS (react-hook-form compatible, with stricter validation)
// ============================================================================

export const PersonalInfoAndRoleFormSchema = z.object({
  name: DisplayNameSchema,
  email: z.string().email("Invalid email address").max(320),
  phone: optionalE164PhoneSchema,
  address: z.string().optional(),
  path: z.nativeEnum(OnboardingPath),
  onlineStatus: z.boolean().optional(),
  onboardingCompleted: z.boolean().optional(),
  dateOfBirth: DateOfBirthSchema,
  gender: z.nativeEnum(Gender).optional().nullable(),
  city: z.string().optional(),
  country: z.string().optional(),
  linkedinUrl: linkedinProfileUrlFormSchema,
  bio: z.string().max(BIO_MAX).optional(),
});

// Expert form: scalar fields from source + frontend relational fields + stricter description
export const ExpertProfileFormSchema = expertScalarFields.extend({
  // Re-stated to add the required-ness, so the cap inherited from
  // ExpertProfileSchema has to be re-stated with it.
  description: z
    .string({ error: "Description is required" })
    .min(1, "Description is required")
    .max(
      LONG_FORM_TEXT_MAX,
      `Description must be ${LONG_FORM_TEXT_MAX} characters or less`,
    ),
  domain: domainRefSchema,
  subDomains: z.array(subDomainRefSchema).optional(),
  tags: z.array(tagRefSchema).optional(),
  weeklySlots: z.array(WeeklySlotSchema).optional(),
  customSlots: z.array(CustomSlotSchema).optional(),
});

export const PreferredScheduleFormSchema = z.object({
  scheduleType: z.nativeEnum(ScheduleType),
  weeklySlots: z.array(WeeklySlotSchema).optional(),
  customSlots: z.array(CustomSlotSchema).optional(),
});

// ============================================================================
// PATH-SPECIFIC ONBOARDING FORM SCHEMAS (replaces the mega-schema)
// ============================================================================

const sharedFormFields = PersonalInfoAndRoleFormSchema.extend({
  timezone: z.string().max(64).optional(),
  onlineStatus: z.boolean().default(false),
  onboardingCompleted: z.boolean().default(false),
  emailVerified: z.date().optional(),
  image: z.string().optional(),
  termsAccepted: z.boolean().optional(),
  privacyAccepted: z.boolean().optional(),
  marketingConsent: z.boolean().optional(),
});

const expertFormFields = sharedFormFields.extend({
  path: z.literal(OnboardingPath.EXPERT),
  // Expert profile fields (from single source)
  ...expertScalarFields.shape,
  // Loosened to optional for progressive step state; the cap still applies.
  description: z
    .string()
    .max(
      LONG_FORM_TEXT_MAX,
      `Description must be ${LONG_FORM_TEXT_MAX} characters or less`,
    )
    .optional(),
  experience: experienceValidation.optional(),
  scheduleType: z.nativeEnum(ScheduleType).optional(),
  // Frontend-shaped relations
  // domain is optional in step-state (progressive form fill) but required at
  // submission time — OnboardingDataSchema (server payload) enforces this via
  // ExpertProfileCreateObjectSchema which requires domain.connect.id.
  domain: domainRefSchema.optional(),
  subDomains: z.array(subDomainRefSchema).optional(),
  tags: z.array(tagRefSchema).optional(),
  weeklySlots: z.array(WeeklySlotSchema).optional(),
  customSlots: z.array(CustomSlotSchema).optional(),
  // Make array defaults optional for form state
  languages: z.array(z.string()).optional(),
  toolsAndTechnologies: z.array(z.string()).optional(),
  offeringFormats: z.array(z.nativeEnum(OfferingFormat)).optional(),
  // Verification
  verificationLinkedinUrl: linkedinProfileUrlFormSchema,
  verificationNotes: z.string().max(VERIFICATION_NOTES_MAX).optional(),
  verificationDocuments: VerificationDocumentsSchema,
  // Professional background
  workExperiences: z.array(WorkExperienceSchema).optional(),
  achievements: z.array(AchievementCreateInputSchema).optional(),
  educationHistory: z.array(EducationSchema).optional(),
  certificationsList: z.array(CertificationSchema).optional(),
});

const learnerFormFields = sharedFormFields.extend({
  path: z.literal(OnboardingPath.LEARNER),
  ...LearnerProfileSchema.shape,
});

// The ORGANISATION path collects personal info + agreement here; the create-org
// wizard then completes onboarding inside `POST /api/organizations`.
const orgWorkspaceFormFields = sharedFormFields.extend({
  path: z.literal(OnboardingPath.ORGANISATION),
});

// Combined mega-schema: discriminated union on path to prevent
// z.union from matching the wrong schema and stripping path-specific fields
export const OnboardingFormDataSchema = z.discriminatedUnion("path", [
  expertFormFields,
  learnerFormFields,
  orgWorkspaceFormFields,
]);

// ============================================================================
// TYPES
// ============================================================================

export type OnboardingData = z.infer<typeof OnboardingDataSchema>;
type WithConsentBooleans<T> = T extends unknown
  ? Omit<T, "termsAccepted" | "privacyAccepted"> & {
      termsAccepted: boolean;
      privacyAccepted: boolean;
    }
  : never;
/** The wire payload the wizard sends: consent is a boolean the server checks. */
export type OnboardingSubmitPayload = WithConsentBooleans<OnboardingData>;
export type ExpertProfileCreateData = z.infer<
  typeof BaseExpertProfileCreateInputSchema
>;
export type LearnerProfileCreateData = z.infer<
  typeof BaseLearnerProfileCreateInputSchema
>;

// OnboardingFormData — flat type with all possible fields (for page-level form state).
// Individual steps use path-specific schemas for stricter validation.
// Omit `path` from each branch before intersecting, then add it back as OnboardingPath,
// because the literal path types ("EXPERT" & "LEARNER" & ...) would collapse to `never`.
export type OnboardingFormData = Omit<
  z.infer<typeof expertFormFields>,
  "path"
> &
  Partial<Omit<z.infer<typeof learnerFormFields>, "path">> &
  Partial<Omit<z.infer<typeof orgWorkspaceFormFields>, "path">> & {
    path: OnboardingPath;
  };

// ============================================================================
// TRANSFORM: Form Data → Server Payload
// ============================================================================

/** Extract user-level fields from form data */
function pickUserFields(formData: OnboardingFormData) {
  return {
    name: formData.name,
    email: formData.email,
    phone: formData.phone,
    address: formData.address,
    timezone:
      formData.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone,
    onlineStatus: formData.onlineStatus || false,
    onboardingCompleted: true,
    path: formData.path,
    dateOfBirth: formData.dateOfBirth,
    gender: formData.gender,
    city: formData.city,
    country: formData.country,
    linkedinUrl: formData.linkedinUrl,
    bio: formData.bio,
    verificationLinkedinUrl: formData.verificationLinkedinUrl,
    verificationNotes: formData.verificationNotes,
    verificationDocuments: formData.verificationDocuments,
    // Wrong values are refused by OnboardingConsentSchema on the server.
    termsAccepted: formData.termsAccepted === true,
    privacyAccepted: formData.privacyAccepted === true,
    marketingConsent: formData.marketingConsent === true,
  };
}

/** Transform frontend domain/relations to Prisma connect syntax */
function buildExpertServerProfile(formData: OnboardingFormData) {
  if (!formData.domain?.id) {
    throw new Error("Domain is required for expert profile");
  }
  return {
    description: formData.description,
    headline: formData.headline,
    experience: formData.experience,
    scheduleType: formData.scheduleType || ScheduleType.WEEKLY,
    domain: { connect: { id: formData.domain.id } },
    subDomains: formData.subDomains?.length
      ? {
          connect: formData.subDomains
            .filter((sd) => sd.id !== null && sd.id !== undefined)
            .map((sd) => ({ id: sd.id })),
        }
      : undefined,
    tags: formData.tags?.length
      ? {
          connect: formData.tags
            .filter((t) => t.id !== null && t.id !== undefined)
            .map((t) => ({ id: t.id })),
        }
      : undefined,
    availabilityWindowsWeekly: formData.weeklySlots?.length
      ? { create: formData.weeklySlots }
      : undefined,
    availabilityWindowsCustom: formData.customSlots?.length
      ? {
          create: formData.customSlots.map((slot) => ({
            startsAt: new Date(slot.startsAt).toISOString(),
            endsAt: new Date(slot.endsAt).toISOString(),
          })),
        }
      : undefined,
    websiteUrl: formData.websiteUrl,
    twitterUrl: formData.twitterUrl,
    githubUrl: formData.githubUrl,
    videoIntroUrl: formData.videoIntroUrl,
    languages: formData.languages ?? [],
    toolsAndTechnologies: formData.toolsAndTechnologies ?? [],
    mentoringStyle: formData.mentoringStyle,
    offeringFormats: formData.offeringFormats ?? [],
  };
}

export function transformOnboardingFormToServerData(
  formData: OnboardingFormData,
): OnboardingSubmitPayload {
  const base = pickUserFields(formData);

  switch (formData.path) {
    case OnboardingPath.EXPERT:
      return {
        ...base,
        path: OnboardingPath.EXPERT,
        expertProfile: { create: buildExpertServerProfile(formData) },
        learnerProfile: undefined,
      };

    case OnboardingPath.LEARNER:
      return {
        ...base,
        path: OnboardingPath.LEARNER,
        expertProfile: undefined,
        learnerProfile: {
          create: {
            aboutMe: formData.aboutMe,
            preferredLanguage: formData.preferredLanguage,
            goals: formData.goals,
            careerStage: formData.careerStage,
            skillsToDevelop: formData.skillsToDevelop ?? [],
            budgetPreference: formData.budgetPreference,
          },
        },
      };

    default:
      throw new Error(`Invalid onboarding path: ${formData.path}`);
  }
}

/**
 * Validated answers as the body `processOnboardingData` and `addExpertIdentity`
 * read, from the wizard and from the app alike.
 */
export function onboardingSubmitBody(
  answers: z.output<typeof OnboardingFormDataSchema>,
) {
  // One branch of the union is fully populated at runtime; TS cannot prove that it
  // satisfies the flat intersection type.
  const formData = answers as OnboardingFormData;
  return {
    ...transformOnboardingFormToServerData(formData),
    workExperiences: formData.workExperiences,
    educationHistory: formData.educationHistory,
    certificationsList: formData.certificationsList,
    achievements: formData.achievements,
  };
}

/**
 * The onboarding half of `POST /api/organizations` for a first-time owner:
 * the gate fields plus the step-0 identity columns, applied in the org tx.
 */
export const OrgOnboardingSchema = OnboardingGateSchema.extend({
  name: DisplayNameSchema,
  phone: optionalE164PhoneSchema,
  timezone: timeZoneSchema.optional(),
}).strict();

export type OrgOnboardingInput = z.infer<typeof OrgOnboardingSchema>;

/** Wizard state → the `onboarding` block of the org-create body. */
export function transformOrgOnboardingForm(
  formData: Partial<OnboardingFormData>,
): Record<string, unknown> {
  return {
    name: formData.name?.trim() ?? "",
    // Blank inputs are omitted: `User.phone` is unique, so "" would collide.
    ...(formData.phone?.trim() ? { phone: formData.phone.trim() } : {}),
    ...(formData.timezone?.trim()
      ? { timezone: formData.timezone.trim() }
      : {}),
    dateOfBirth: formData.dateOfBirth,
    termsAccepted: formData.termsAccepted === true,
    privacyAccepted: formData.privacyAccepted === true,
    marketingConsent: formData.marketingConsent === true,
  };
}

// ============================================================================
// VALIDATION UTILITIES
// ============================================================================

export function validateOnboardingData(data: unknown):
  | { success: true; data: OnboardingData }
  | {
      success: false;
      error: string;
      /** The raw issues, so the caller can route the first one to its field. */
      issues: { path: PropertyKey[]; message: string }[];
    } {
  const validationResult = OnboardingDataSchema.safeParse(data);

  if (!validationResult.success) {
    const errorMessage = validationResult.error.issues
      .map((e) => `Field '${e.path.join(".")}': ${e.message}`)
      .join("; ");
    return {
      success: false,
      error: `Invalid input: ${errorMessage}`,
      issues: validationResult.error.issues.map((e) => ({
        path: e.path,
        message: e.message,
      })),
    };
  }

  return { success: true, data: validationResult.data };
}
