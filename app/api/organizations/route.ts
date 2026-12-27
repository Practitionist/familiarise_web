/**
 * GET  /api/organizations
 * POST /api/organizations
 *
 * GET returns the orgs the caller is a member of — the list behind the
 * "your organizations" switcher in the UI. Each entry carries the light
 * fields the switcher needs (capability booleans, fundingSource, role).
 *
 * POST creates a new Organization + BillingAccount + OWNER OrgMembership in
 * a single transaction (and, for a first-time owner, completes onboarding in it). The caller is the OWNER of the created org; a
 * matching BetterAuth `Member` row is also written (so the org-scope
 * session gets populated on the next login).
 *
 * Invariants:
 *  - slug is unique and lower-cased;
 *  - at least one capability must be true (canSponsor OR canHost);
 *  - canSponsor=true → BillingAccount created with the chosen fundingSource.
 */

import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { OrgDirectoryType, Prisma } from "@prisma/client";
import prisma from "@/lib/prisma";
import { requireApiAuth } from "@/lib/auth-helpers";
import { getOperatorOrganizations } from "@/lib/data/org-workspace";
import { AUDIT_ACTIONS } from "@/lib/enterprise/audit-actions";
import { DEFAULT_WALLET_MIN_BALANCE_PAISE } from "@/lib/enterprise/governance";
import { isValidGstin } from "@/lib/compliance/gst";
import { numericStateCode } from "@/lib/compliance/state-codes";
import { isValidPan } from "@/lib/compliance/tds";
import { encryptPAN } from "@/lib/payments/tax/pan-crypto";
import { isHostOrgsEnabled } from "@/lib/enterprise/feature-flag";
import { attemptOnboardingEmail, stageOrgCreatedEmail } from "@/lib/email";
import { notifyOrgCreated } from "@/lib/novu/org-workflows";
import { attemptTrigger } from "@/lib/novu";
import { reportSentryError } from "@/lib/observability/report";
import { scheduleAfter } from "@/lib/api/after-safe";
import { OrgOnboardingSchema } from "@/utils/onboarding";
import { licenceSetByUs } from "@/lib/enterprise/licence-period";
import { SelfServiceFundingSourceSchema } from "@/lib/labels/org-labels";
import {
  claimOnboardingCompletion,
  recordOnboardingConsent,
} from "@/utils/onboarding-completion";
import { consentProvenance } from "@/lib/newsletter/consent-link";
import { newId } from "@/lib/ids/new-id";
import { lockUnerasedUserTx } from "@/lib/compliance/erasure/live-owner";
import { webUrlSchema } from "@/schemas/url";
import {
  REGISTERED_ADDRESS_INCOMPLETE,
  REGISTERED_ADDRESS_NOT_INDIAN_SHAPE,
  REGISTERED_ADDRESS_PATCH_FIELDS,
  registeredAddressFitsCountry,
  registeredAddressIsWhole,
} from "@/schemas/registered-address";

const NOT_AN_ORG_OWNER =
  "Only organization administrators can create organizations. Sign up with the Organization Owner role to continue.";

// PROJECT is reserved in the Prisma enum for the v2 milestone workflow
// (scoped project-billing engine), but not accepted at the API boundary
// yet — callers that pick it would otherwise silently fall into the
// TAG_ONLY path in checkout. Re-add here once checkout has a dedicated
// PROJECT branch.
const DataRegionSchema = z.enum(["IN", "US", "EU"]);
const SizeBucketSchema = z.enum([
  "SMALL_1_50",
  "MEDIUM_51_200",
  "LARGE_201_1000",
  "ENTERPRISE_1000_PLUS",
]);

const SLUG_REGEX = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * Carries an HTTP status (and optional machine-readable code) on a thrown
 * Error so the route's bottom-of-handler catch can serialise it without
 * untagged-Error guesswork. Replaces the previous `Object.assign(new
 * Error(...), { httpStatus: 409 })` pattern, which forced every reader
 * of the catch to cast through `unknown` to pull the status back out.
 */
class HttpError extends Error {
  readonly httpStatus: number;
  readonly code?: string;

  constructor(message: string, httpStatus: number, code?: string) {
    super(message);
    this.name = "HttpError";
    this.httpStatus = httpStatus;
    this.code = code;
  }
}

const CreateBodySchema = z
  .object({
    name: z.string().trim().min(2).max(200),
    slug: z
      .string()
      .trim()
      .toLowerCase()
      .min(2)
      .max(63)
      .regex(SLUG_REGEX, "slug must be lower-case alphanumeric with hyphens")
      .optional(),
    canSponsor: z.boolean().default(true),
    canHost: z.boolean().default(false),
    // LICENSE is named so it is refused in words, not as a bad field.
    fundingSource: z
      .union([SelfServiceFundingSourceSchema, z.literal("LICENSE")])
      .default("PERSONAL"),
    billingEmail: z.string().email().max(320),
    paymentTermsDays: z.coerce.number().int().min(0).max(180).optional(),
    description: z.string().max(5000).nullable().optional(),
    industry: z.string().max(120).nullable().optional(),
    website: webUrlSchema().nullable().optional(),
    sizeBucket: SizeBucketSchema.nullable().optional(),
    directoryType: z.nativeEnum(OrgDirectoryType).nullable().optional(),
    dataResidencyRegion: DataRegionSchema.default("IN"),
    // GSTIN / PAN: format-only validation here; live API verification
    // (NIC GST taxpayer search, sanctions screening) lands in PR-2.
    // Format validators reject the obvious "made up" values that the
    // book-everything-then-ghost fraud pattern (#687) relies on.
    gstin: z
      .string()
      .nullable()
      .optional()
      .refine((v) => v === null || v === undefined || isValidGstin(v), {
        message: "INVALID_GSTIN_FORMAT",
      }),
    gstStateCode: z
      .string()
      .regex(/^\d{2}$/)
      .nullable()
      .optional(),
    pan: z
      .string()
      .nullable()
      .optional()
      .refine((v) => v === null || v === undefined || isValidPan(v), {
        message: "INVALID_PAN_FORMAT",
      }),
    ...REGISTERED_ADDRESS_PATCH_FIELDS,
    requiresPO: z.boolean().default(false),
    /** First-time owner: onboarding completes in the org-create transaction. */
    onboarding: OrgOnboardingSchema.optional(),
  })
  .refine((v) => v.canSponsor || v.canHost, {
    message: "At least one of canSponsor or canHost must be true",
  })
  .refine(registeredAddressIsWhole, REGISTERED_ADDRESS_INCOMPLETE)
  .refine(registeredAddressFitsCountry, REGISTERED_ADDRESS_NOT_INDIAN_SHAPE);

const ORG_SAVE_FAILED_COPY =
  "We couldn't save your organisation. Nothing was created. Please try again.";

function slugify(name: string): string {
  return name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63);
}

export async function GET() {
  const auth = await requireApiAuth();
  if (auth.error) return auth.error;

  // Body extracted to lib/data/org-workspace so the workspace home page's
  // SSR prefetch reads through the same code path (no SSR/CSR drift).
  const result = await getOperatorOrganizations(auth.session.user.id);
  return NextResponse.json(result);
}

export async function POST(req: NextRequest) {
  const auth = await requireApiAuth();
  if (auth.error) return auth.error;

  const raw = await req.json().catch(() => null);
  const parsed = CreateBodySchema.safeParse(raw);
  if (!parsed.success) {
    return NextResponse.json(
      {
        error: "Some details look wrong. Please check the form and try again.",
        detail: parsed.error.flatten(),
      },
      { status: 400 },
    );
  }
  const body = parsed.data;
  const onboarding = body.onboarding;

  if (body.canSponsor && body.fundingSource === "LICENSE") {
    const refused = licenceSetByUs();
    return NextResponse.json(
      { error: refused.message, code: refused.code },
      { status: refused.httpStatus },
    );
  }

  // Only PlatformRole.ORG_OPERATOR (or a platform ADMIN seeding fixtures) creates
  // organizations. A not-yet-onboarded account becomes ORG_OPERATOR only by
  // sending `onboarding`, committed atomically below; experts and
  // learners join orgs by invitation.
  const creatorRole = auth.session.user.role;
  const firstTimeOwner =
    onboarding !== undefined &&
    auth.session.user.onboardingCompleted !== true &&
    (creatorRole === "USER" || creatorRole === "ORG_OPERATOR");
  if (
    !firstTimeOwner &&
    creatorRole !== "ORG_OPERATOR" &&
    creatorRole !== "ADMIN"
  ) {
    return NextResponse.json({ error: NOT_AN_ORG_OWNER }, { status: 403 });
  }

  // A sponsoring domestic org is invoiced B2B, so its GST state is mandatory.
  const gstStateCode =
    numericStateCode(body.gstin, null) ?? body.gstStateCode ?? null;
  if (body.canSponsor && body.dataResidencyRegion === "IN" && !gstStateCode) {
    return NextResponse.json(
      {
        error:
          "A GST state is required for an organisation that is invoiced. Choose your state, or add your GSTIN.",
        code: "GST_STATE_REQUIRED",
      },
      { status: 400 },
    );
  }

  const desiredSlug = body.slug ?? slugify(body.name);
  if (!SLUG_REGEX.test(desiredSlug)) {
    return NextResponse.json(
      {
        error: "Choose a web address using only letters, numbers and hyphens.",
      },
      { status: 400 },
    );
  }

  try {
    const result = await prisma.$transaction(async (tx) => {
      // The session was checked before this transaction. The onboarding claim updates the account row, so it needs the write lock.
      const live = await lockUnerasedUserTx(
        tx,
        auth.session.user.id,
        onboarding ? "write" : "key",
      );
      if (!live) throw new HttpError(NOT_AN_ORG_OWNER, 403);
      // CAS before any other write: role, onboarding and consent commit with the org or not at all.
      if (onboarding) {
        const claimed = await claimOnboardingCompletion(
          tx,
          auth.session.user.id,
          {
            role: "ORG_OPERATOR",
            name: onboarding.name,
            phone: onboarding.phone,
            timezone: onboarding.timezone,
            dateOfBirth: onboarding.dateOfBirth,
          },
        );
        if (!claimed) {
          throw new HttpError(
            "Your account has already finished setup.",
            409,
            "ALREADY_ONBOARDED",
          );
        }
        await recordOnboardingConsent(
          tx,
          auth.session.user.id,
          onboarding,
          consentProvenance(req.headers),
        );
      }

      const dupSlug = await tx.organization.findUnique({
        where: { slug: desiredSlug },
        select: { id: true },
      });
      if (dupSlug) {
        throw new HttpError(
          "That web address is already taken. Choose another one.",
          409,
          "SLUG_TAKEN",
        );
      }

      // Create the org first WITHOUT billingAccountId so we can then
      // create the BillingAccount (it needs ownerOrgId). Then patch
      // back the link.
      const orgTmpId = newId();
      // Why we hard-gate canHost here rather than via a WIP banner:
      // the reviewer's feedback on PR #655 was "WIP banners are not
      // production gates". The host-side settlement is gated by
      // ENABLE_HOST_ORGS (lib/payments/payouts/earnings-service.ts:124);
      // without that flag flipped, accepting canHost would let the org
      // be created but its earnings flow would silently no-op. We
      // reject at the API boundary instead so an OWNER receives a
      // typed 400 rather than a half-functional org.
      if (body.canHost && !isHostOrgsEnabled()) {
        throw new HttpError(
          "Hosting sessions isn't available for your organisation yet. Please contact support to switch it on.",
          400,
          "HOST_ORGS_GATED",
        );
      }
      const org = await tx.organization.create({
        data: {
          id: orgTmpId,
          name: body.name,
          slug: desiredSlug,
          canSponsor: body.canSponsor,
          canHost: body.canHost,
          dataResidencyRegion: body.dataResidencyRegion,
          billingEmail: body.billingEmail,
          paymentTermsDays: body.paymentTermsDays ?? 30,
          // #768 — branding fields live on OrgBrandingProfile. Upserted
          // below in the same transaction when any branding column is set.
          ...(body.description ||
          body.industry ||
          body.website ||
          body.sizeBucket ||
          body.directoryType
            ? {
                brandingProfile: {
                  create: {
                    description: body.description ?? null,
                    industry: body.industry ?? null,
                    website: body.website ?? null,
                    sizeBucket: body.sizeBucket ?? null,
                    directoryType: body.directoryType ?? null,
                  },
                },
              }
            : {}),
          // #771 D10 — tax identity lives on the OrganizationTaxInfo satellite.
          taxInfo: {
            create: {
              gstin: body.gstin ?? null,
              gstStateCode,
              // The refines above let the address arrive only whole or not at all.
              registeredAddressLine1: body.registeredAddressLine1 ?? null,
              registeredAddressLine2: body.registeredAddressLine2 ?? null,
              registeredCity: body.registeredCity ?? null,
              registeredRegion: body.registeredRegion ?? null,
              registeredPostalCode: body.registeredPostalCode ?? null,
              registeredCountryCode: body.registeredCountryCode ?? null,
              // #768 — PAN stored encrypted (parity with ExpertTaxInfo).
              ...(body.pan
                ? (() => {
                    const { encrypted, last4 } = encryptPAN(body.pan);
                    return { panEncrypted: encrypted, panLast4: last4 };
                  })()
                : {}),
            },
          },
          requiresPO: body.requiresPO,
          status: "PENDING_VERIFICATION",
        },
      });

      let billingAccountId: string | null = null;
      if (body.canSponsor) {
        const ba = await tx.billingAccount.create({
          data: {
            ownerOrgId: org.id,
            billingEmail: body.billingEmail,
            fundingSource: body.fundingSource,
            walletBalancePaise: body.fundingSource === "WALLET" ? 0 : null,
            // New WALLET accounts start enrolled in low-balance alerts
            // (DEFAULT_WALLET_MIN_BALANCE_PAISE) so the first drain pages
            // billing admins instead of failing checkouts silently.
            minBalancePaise:
              body.fundingSource === "WALLET"
                ? DEFAULT_WALLET_MIN_BALANCE_PAISE
                : null,
          },
        });
        billingAccountId = ba.id;
        await tx.organization.update({
          where: { id: org.id },
          data: { billingAccountId: ba.id },
        });
      }

      const membership = await tx.orgMembership.create({
        data: {
          userId: auth.session.user.id,
          organizationId: org.id,
          status: "ACTIVE",
          role: "OWNER",
        },
      });

      // Lazy-create the operator-side profile for this user. Idempotent
      // across the creator's 2nd+ org — they already have one
      // OrgWorkspaceProfile row pinned by `userId @unique`.
      const orgWorkspace = await tx.orgWorkspaceProfile.upsert({
        where: { userId: auth.session.user.id },
        create: { userId: auth.session.user.id },
        update: {},
        select: { id: true },
      });

      await tx.orgAuditLog.create({
        data: {
          organizationId: org.id,
          actorOrgMembershipId: membership.id,
          targetOrgMembershipId: membership.id,
          category: "MEMBER",
          action: AUDIT_ACTIONS.MEMBER.MEMBER_ADDED,
          description: `Organization '${org.name}' created by OWNER`,
          details: {
            slug: org.slug,
            canSponsor: org.canSponsor,
            canHost: org.canHost,
            fundingSource: body.canSponsor ? body.fundingSource : null,
          },
        },
      });

      // P3 email twin: confirmation to the creator, staged inside this
      // transaction so the row exists iff the organisation does; the vendor
      // attempt runs in after() below.
      const stagedBells =
        (await notifyOrgCreated(
          org.id,
          {
            orgName: org.name,
            orgSlug: org.slug,
            dashboardUrl: `/dashboard/organization/${org.id}/home`,
          },
          { tx },
        )) ?? [];

      const stagedCreated = await stageOrgCreatedEmail(
        {
          userId: auth.session.user.id,
          orgId: org.id,
          orgName: org.name,
          dashboardUrl: `/dashboard/organization/${org.id}/home`,
        },
        tx,
      );

      return {
        organization: org,
        billingAccountId,
        membership,
        orgWorkspaceProfileId: orgWorkspace.id,
        stagedCreated,
        stagedBells,
      };
    });

    const { stagedCreated, stagedBells, ...responseBody } = result;
    await scheduleAfter(async () => {
      for (const row of stagedBells) await attemptTrigger(row);
      await attemptOnboardingEmail(stagedCreated);
    }, "org.create.onboarding-email");

    return NextResponse.json(responseBody, { status: 201 });
  } catch (err) {
    // Centralised error mapper. Every branch returns a structured envelope
    // so the wizard never falls through to its generic "Failed to create
    // organization" toast — which loses every byte of useful diagnostic
    // information and was the actual cause of the bug we're fixing here.
    //
    // Always log the unwrapped error so dev console / Sentry capture the
    // real stack trace; the response body intentionally redacts internals
    // in production.
    const userId = auth.session.user.id;
    console.error("POST /api/organizations failed", {
      userId,
      slug: desiredSlug,
      err,
    });

    // 1) Errors we tagged ourselves (slug-409 etc.).
    if (err instanceof HttpError) {
      return NextResponse.json(
        {
          error: err.message,
          ...(err.code ? { code: err.code } : {}),
        },
        { status: err.httpStatus },
      );
    }

    // 2) Prisma known request errors. Only P2002 and P2034 are expected
    //    conditions; the rest are reported once. The response never carries
    //    the database message.
    if (err instanceof Prisma.PrismaClientKnownRequestError) {
      switch (err.code) {
        case "P2002": {
          const target = err.meta?.target;
          const onPhone = (Array.isArray(target) ? target : [target]).some(
            (t) => String(t).includes("phone"),
          );
          if (onPhone) {
            return NextResponse.json(
              {
                error:
                  "This phone number is already linked to another account.",
                code: "PHONE_TAKEN",
              },
              { status: 409 },
            );
          }
          return NextResponse.json(
            {
              error:
                "An organisation with these details already exists. Change the name or web address and try again.",
              code: "P2002",
            },
            { status: 409 },
          );
        }
        case "P2034":
          return NextResponse.json(
            {
              error:
                "We were busy and couldn't save your organisation. Nothing was created. Please try again.",
              code: "P2034",
            },
            { status: 503 },
          );
        case "P2025":
          reportSentryError(err, { subsystem: "orgs" });
          return NextResponse.json(
            { error: ORG_SAVE_FAILED_COPY, code: "P2025" },
            { status: 404 },
          );
        default:
          reportSentryError(err, { subsystem: "orgs" });
          return NextResponse.json(
            { error: ORG_SAVE_FAILED_COPY, code: err.code },
            { status: 500 },
          );
      }
    }

    // 3) Prisma client-side validation (wrong types, unknown columns): our
    //    bug, not the user's.
    if (err instanceof Prisma.PrismaClientValidationError) {
      reportSentryError(err, { subsystem: "orgs" });
      return NextResponse.json(
        { error: ORG_SAVE_FAILED_COPY, code: "PRISMA_VALIDATION" },
        { status: 400 },
      );
    }

    // 4) Genuine unknown: still JSON so the client never sees an empty body.
    reportSentryError(err, { subsystem: "orgs" });
    return NextResponse.json(
      { error: ORG_SAVE_FAILED_COPY, code: "INTERNAL" },
      { status: 500 },
    );
  }
}
