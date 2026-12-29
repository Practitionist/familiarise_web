import { z } from "zod";
import { MobileUserSchema } from "@/schemas/mobile/v1/auth";

/** The paths the app offers. An organisation is set up on the web. */
export const AppPathSchema = z.enum(["LEARNER", "EXPERT"]);

const Step = z.enum([
  "personal",
  "professional",
  "availability",
  "agreement",
  "review",
]);

const CalendarDate = z.iso.date();
const Answers = z.record(z.string(), z.unknown());

/**
 * The fields of a submit and of a draft, by the website's own names. A name is
 * never removed from this list; what a field may hold is judged by the schemas
 * the web wizard uses.
 */
export const ANSWER_FIELDS = [
  "name",
  "phone",
  "address",
  "timezone",
  "dateOfBirth",
  "gender",
  "city",
  "country",
  "linkedinUrl",
  "bio",
  "description",
  "headline",
  "experience",
  "domain",
  "subDomains",
  "tags",
  "websiteUrl",
  "twitterUrl",
  "githubUrl",
  "videoIntroUrl",
  "languages",
  "toolsAndTechnologies",
  "mentoringStyle",
  "offeringFormats",
  "workExperiences",
  "educationHistory",
  "certificationsList",
  "achievements",
  "scheduleType",
  "weeklySlots",
  "customSlots",
  "verificationLinkedinUrl",
  "verificationNotes",
  "verificationDocuments",
  "aboutMe",
  "preferredLanguage",
  "goals",
  "careerStage",
  "skillsToDevelop",
  "budgetPreference",
] as const;

export const SubmitRequest = z.looseObject({ path: AppPathSchema });
export const GateRequest = z.looseObject({});
export const SaveDraftRequest = z.object({
  /** The version the edits started from; 0 for a first save. */
  baseVersion: z.number().int().min(0),
  path: AppPathSchema.nullable(),
  step: Step,
  answers: Answers.refine(
    ({ dateOfBirth }) =>
      !dateOfBirth || CalendarDate.safeParse(dateOfBirth).success,
    { path: ["dateOfBirth"], message: "Enter a valid date of birth." },
  ),
});

const OwnText = z.string().nullable();

/** `GET /onboarding`. */
export const OnboardingResponse = z.strictObject({
  state: z.enum(["COMPLETE", "GATE", "WIZARD"]),
  allowedPaths: z.array(AppPathSchema),
  canAddExpert: z.boolean(),
  steps: z.array(z.strictObject({ key: Step, complete: z.boolean() })),
  missing: z.array(
    z.strictObject({
      field: z.string(),
      step: Step,
      code: z.enum(["REQUIRED", "INVALID"]),
      message: z.string().min(1),
    }),
  ),
  seed: z.strictObject({
    name: z.string(),
    email: z.string(),
    image: OwnText,
    phone: OwnText,
    timezone: OwnText,
    dateOfBirth: CalendarDate.nullable(),
    gender: OwnText,
    city: OwnText,
    country: OwnText,
    bio: OwnText,
    linkedinUrl: OwnText,
  }),
  rules: z.strictObject({
    minimumAge: z.number().int(),
    nameMaxLength: z.number().int(),
    bioMaxLength: z.number().int(),
    textMaxLength: z.number().int(),
    verificationNotesMaxLength: z.number().int(),
    verificationDocumentsMax: z.number().int(),
    termsVersion: z.number().int(),
  }),
  draft: z
    .strictObject({
      version: z.number().int(),
      path: z.enum(["LEARNER", "EXPERT", "ORGANISATION"]).nullable(),
      step: Step,
    })
    .nullable(),
});

/** `POST /onboarding`, `/onboarding/gate` and `/onboarding/expert`. */
export const OnboardedResponse = z.strictObject({
  user: MobileUserSchema,
  /** The expert check: filed, or left for later in the settings. */
  verification: z.enum(["NOT_NEEDED", "SUBMITTED", "DEFERRED"]),
  /** Set when the profile was saved and the check could not be filed. */
  notice: z.string().nullable(),
});

/** `GET /onboarding/draft`. */
export const DraftResponse = z.strictObject({
  draft: z
    .strictObject({
      version: z.number().int(),
      path: z.enum(["LEARNER", "EXPERT", "ORGANISATION"]).nullable(),
      step: Step,
      /** By the names of {@link ANSWER_FIELDS}; consent is never kept. */
      answers: Answers,
      /** The stored answers no longer fit the form and were left out. */
      discarded: z.boolean(),
    })
    .nullable(),
});

/** `PUT /onboarding/draft`: the base of the next save. */
export const DraftSavedResponse = z.strictObject({
  version: z.number().int(),
});
