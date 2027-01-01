import * as Sentry from "@sentry/nextjs";
import prisma, { type Tx } from "@/lib/prisma";
import { getUserDetails } from "@/lib/data/user-details";
import { NextRequest, NextResponse } from "next/server";
import { Gender } from "@prisma/client";
import { DateOfBirthSchema, UNDER_AGE_MESSAGE } from "@/lib/compliance/age";

import { LastAdminError } from "@/lib/auth/operator-role";
import { getSession } from "@/lib/auth-server";
import { requireApiAuth } from "@/lib/auth-helpers";
import { persistProfessionalBackground } from "@/utils/onboarding-server";
import { isAllowedProfileImage } from "@/lib/profiles/profile-image";
import { deleteRemovedCertificateFiles } from "@/lib/profiles/certificate-file";
import {
  erasureBookingBlock,
  ErasureBlockedByBookingsError,
  ErasureBlockedBySoleOwnerError,
  hasMoneyInFlight,
  moneyInFlightForUser,
  scrubUser,
  soleOwnerOrganizationsForUser,
  type ErasureBookingBlock,
  type SoleOwnerOrganization,
} from "@/lib/compliance/erasure/scrub-user";
import { isUnerasedUser } from "@/lib/compliance/erasure/live-owner";
import { selfServiceErasureState } from "@/lib/compliance/erasure/request-completion";
import { requireFreshSession } from "@/lib/auth/step-up";
import { recordOpsAction } from "@/lib/backoffice/ops-action-log";
import { purgeExpertSurfaces } from "@/lib/data/public-cache";
import { readJsonBody } from "@/lib/api/parse";
import { timeZoneSchema } from "@/schemas/common/time-zone";
import { DisplayNameSchema } from "@/schemas/auth";
import { siteLinkSchema } from "@/schemas/url";
import { optionalE164PhoneSchema } from "@/schemas/phone";
/**
 * Convert empty strings to undefined so Prisma skips the field update.
 * For enum fields, also validates against the allowed values.
 */
function emptyToUndefined(value: unknown): string | undefined {
  if (typeof value !== "string" || value.trim() === "") return undefined;
  return value;
}

/** An optional column's new value: blank text clears it, anything absent leaves it. */
function clearableText(value: unknown): string | null | undefined {
  if (typeof value !== "string") return undefined;
  return value.trim() === "" ? null : value;
}

function parseEnumOrUndefined<T extends Record<string, string>>(
  value: unknown,
  enumObj: T,
): T[keyof T] | undefined {
  if (typeof value !== "string" || value.trim() === "") return undefined;
  const upper = value.toUpperCase();
  if (Object.values(enumObj).includes(upper as T[keyof T])) {
    return upper as T[keyof T];
  }
  return undefined;
}
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The photo already stored saves unchanged, whatever it is; a new one must be allowed. */
async function mayKeepOrSetImage(id: string, image: string): Promise<boolean> {
  if (isAllowedProfileImage(id, image)) return true;
  const stored = await prisma.user.findUnique({
    where: { id },
    select: { image: true },
  });
  return stored?.image === image;
}

/** The owner edits their own profile; an ADMIN edits another's only on a fresh session. */
async function authorizeProfileEdit(id: string) {
  const auth = await requireApiAuth({ expectUser: true });
  if (auth.error) return { error: auth.error };
  const { session } = auth;
  if (session.user.id !== id && session.user.role !== "ADMIN") {
    return {
      error: NextResponse.json({ error: "Unauthorized" }, { status: 401 }),
    };
  }
  const adminEdit = session.user.id !== id;
  const stale = adminEdit ? requireFreshSession(session) : null;
  if (stale) return { error: stale };
  return { error: null, session, adminEdit };
}

/** An admin's edit of another user's profile writes one operator audit row. */
function recordAdminProfileEdit(
  tx: Tx,
  actorUserId: string,
  targetUserId: string,
  change: { action: string; fields: string[] },
) {
  return recordOpsAction(tx, {
    actorUserId,
    actorRole: "ADMIN",
    surface: "users.moderate",
    action: change.action,
    targetKind: "User",
    targetId: targetUserId,
    reason: "Admin edit of another user's profile",
    after: { fields: change.fields },
  });
}

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const session = await getSession();
    if (!session || (session.user.id !== id && session.user.role !== "ADMIN")) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const user = await getUserDetails(id);

    if (!user) {
      return NextResponse.json({ error: "User not found" }, { status: 404 });
    }

    return NextResponse.json({ data: user }, { status: 200 });
  } catch (error) {
    if (error instanceof Error) {
      console.error("Error: ", error.stack);
    }
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "user" } },
    );
    return NextResponse.json(
      {
        error:
          error instanceof Error
            ? error.message
            : "An error occurred while fetching the user",
      },
      { status: 500 },
    );
  }
}

export async function PUT(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;

    const auth = await authorizeProfileEdit(id);
    if (auth.error) return auth.error;
    const { session, adminEdit } = auth;

    // Never `role` or `email`, whatever the body says. A self-edit that set
    // role made any learner an ADMIN, and an email rewrite skips
    // verification (an account-takeover primitive). Operator roles change on
    // the Team page; onboarding sets the role in its completion transaction.
    const read = await readJsonBody(req);
    if (read.error) return read.error;
    const body = read.body;
    const {
      name,
      image,
      phone,
      address,
      currentTimezone,
      // New user fields
      dateOfBirth,
      gender,
      city,
      country,
      linkedinUrl,
      bio,
    } = body;

    // Validate bio length if provided
    if (bio && bio.length > 160) {
      return NextResponse.json(
        { error: "Bio must be 160 characters or less" },
        { status: 400 },
      );
    }

    // The 18+ rule applies to every write of a date of birth.
    const parsedDateOfBirth = dateOfBirth
      ? DateOfBirthSchema.safeParse(dateOfBirth)
      : null;
    if (parsedDateOfBirth && !parsedDateOfBirth.success) {
      return NextResponse.json(
        {
          error:
            parsedDateOfBirth.error.issues[0]?.message ?? UNDER_AGE_MESSAGE,
          code: "VALIDATION",
          field: "dateOfBirth",
        },
        { status: 400 },
      );
    }

    const parsedPhone = optionalE164PhoneSchema.safeParse(phone);
    if (!parsedPhone.success) {
      return NextResponse.json(
        {
          error: parsedPhone.error.issues[0]?.message ?? "Invalid phone number",
          code: "VALIDATION",
          field: "phone",
        },
        { status: 400 },
      );
    }

    const parsedName = name ? DisplayNameSchema.safeParse(name) : null;
    if (parsedName && !parsedName.success) {
      return NextResponse.json(
        {
          error: parsedName.error.issues[0]?.message ?? "Check your name.",
          code: "VALIDATION",
          field: "name",
        },
        { status: 400 },
      );
    }

    const parsedLinkedin = siteLinkSchema("linkedin")
      .nullish()
      .safeParse(linkedinUrl);
    if (!parsedLinkedin.success) {
      return NextResponse.json(
        {
          error: parsedLinkedin.error.issues[0]?.message,
          code: "VALIDATION",
          field: "linkedinUrl",
        },
        { status: 400 },
      );
    }

    // The form sends "" while no zone is chosen: the stored one stays.
    const parsedTimezone = currentTimezone
      ? timeZoneSchema.safeParse(currentTimezone)
      : null;
    if (parsedTimezone && !parsedTimezone.success) {
      return NextResponse.json(
        {
          error:
            parsedTimezone.error.issues[0]?.message ??
            "Choose a valid time zone",
          code: "VALIDATION",
          field: "currentTimezone",
        },
        { status: 400 },
      );
    }

    const newImage = emptyToUndefined(image);
    if (newImage && !(await mayKeepOrSetImage(id, newImage))) {
      return NextResponse.json(
        {
          error: "Upload a photo instead of linking to one.",
          code: "VALIDATION",
          field: "image",
        },
        { status: 400 },
      );
    }

    const data = {
      name: parsedName?.data,
      image: newImage,
      phone: clearableText(phone) === null ? null : parsedPhone.data,
      address: clearableText(address),
      timezone: parsedTimezone?.data,
      dateOfBirth: parsedDateOfBirth?.data,
      gender: parseEnumOrUndefined(gender, Gender),
      city: clearableText(city),
      country: clearableText(country),
      linkedinUrl: clearableText(parsedLinkedin.data),
      bio: clearableText(bio),
    };
    const select = {
      id: true,
      name: true,
      email: true,
      image: true,
      phone: true,
      address: true,
      onboardingCompleted: true,
      role: true,
      timezone: true,
      dateOfBirth: true,
      gender: true,
      city: true,
      country: true,
      linkedinUrl: true,
      bio: true,
    } as const;
    // Onboarding completes only through its own transaction, never a self-edit.
    const updatedUser = adminEdit
      ? await prisma.$transaction(async (tx) => {
          await recordAdminProfileEdit(tx, session.user.id, id, {
            action: "user.profile.update",
            fields: Object.entries(data)
              .filter(([, value]) => value !== undefined)
              .map(([key]) => key),
          });
          return tx.user.update({ where: { id }, data, select });
        })
      : await prisma.user.update({ where: { id }, data, select });

    if (name !== undefined || image !== undefined) {
      const expert = await prisma.expertProfile.findUnique({
        where: { userId: id },
        select: { id: true },
      });
      if (expert) purgeExpertSurfaces(expert.id);
    }

    return NextResponse.json({ data: updatedUser }, { status: 200 });
  } catch (error) {
    console.error("Error updating user:", error);
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "user" } },
    );
    return NextResponse.json(
      { error: "An error occurred while updating the user" },
      { status: 500 },
    );
  }
}

export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;

    const auth = await authorizeProfileEdit(id);
    if (auth.error) return auth.error;
    const { session, adminEdit } = auth;

    const read = await readJsonBody(req);
    if (read.error) return read.error;
    const body = read.body;

    const { removedCertificateFiles } = await prisma.$transaction(
      async (tx) => {
        if (adminEdit) {
          await recordAdminProfileEdit(tx, session.user.id, id, {
            action: "user.background.update",
            fields: isPlainObject(body) ? Object.keys(body) : [],
          });
        }
        return persistProfessionalBackground(id, undefined, body, tx);
      },
    );
    await deleteRemovedCertificateFiles(removedCertificateFiles);

    return NextResponse.json({ success: true }, { status: 200 });
  } catch (error) {
    console.error("Error patching user professional background:", error);
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "user" } },
    );
    return NextResponse.json(
      { error: "An error occurred while updating professional background" },
      { status: 500 },
    );
  }
}

/** The 409 a user who still hosts or holds a live booking gets. */
function bookingBlockResponse(block: ErasureBookingBlock): NextResponse {
  if (block.kind === "hosted") {
    const { hosted } = block;
    return NextResponse.json(
      {
        error: `Cannot delete account while you have active or upcoming appointments (${hosted.details ?? `${hosted.total} active`}). Please complete or cancel them first.`,
        code: "ERASURE_BLOCKED_ACTIVE_APPOINTMENTS",
        breakdown: hosted.breakdown,
      },
      { status: 409 },
    );
  }
  // A seat checkout cannot be cancelled or left: it ends when it is paid or its window passes.
  const seatOrderNote =
    block.held.openSeatOrders > 0
      ? " A class or webinar seat you started paying for is still awaiting payment: complete the payment, or wait for it to lapse, then try again."
      : "";
  return NextResponse.json(
    {
      error: `Cannot delete account while you have active or upcoming consultations, mentorships, trials, or class and webinar seats. Please complete, cancel or leave them first.${seatOrderNote}`,
      code: "ERASURE_BLOCKED_ACTIVE_BOOKINGS",
      counts: block.held,
    },
    { status: 409 },
  );
}

/** The 409 the only active owner of an organisation gets. */
function soleOwnerResponse(organizations: SoleOwnerOrganization[]) {
  return NextResponse.json(
    {
      error:
        "Cannot delete account while you are the sole active owner of an organization. Transfer ownership or deactivate the organization first.",
      code: "ERASURE_BLOCKED_SOLE_ORG_OWNER",
      organizations,
    },
    { status: 409 },
  );
}

/** The refusal the account's money, organisations or bookings call for; null when it can be deleted. */
async function deletionBlocker(id: string): Promise<NextResponse | null> {
  const [soleOwnedOrgs, inFlight] = await Promise.all([
    soleOwnerOrganizationsForUser(prisma, id),
    moneyInFlightForUser(prisma, id),
  ]);

  if (hasMoneyInFlight(inFlight)) {
    return NextResponse.json(
      {
        error:
          "Cannot delete account while payouts, unsettled earnings, open payment disputes, or unpaid sole-owner organization invoices are in flight. Please wait for settlement or resolve them first.",
        code: "ERASURE_BLOCKED_MONEY_IN_FLIGHT",
        counts: inFlight,
      },
      { status: 409 },
    );
  }

  if (soleOwnedOrgs.length > 0) return soleOwnerResponse(soleOwnedOrgs);

  const block = await erasureBookingBlock(prisma, id);
  return block ? bookingBlockResponse(block) : null;
}

/**
 * Erases the account in place and records the rest as an erasure request, which the vendor sweep
 * finishes: it retries every step and, when no record must be kept, removes the account row last.
 */
async function eraseOwnAccount(id: string): Promise<NextResponse> {
  try {
    await scrubUser(prisma, id, { selfService: true });
  } catch (error) {
    // Once the scrub has committed the account is gone, and the sweep owns what is left.
    if (await isUnerasedUser(id)) throw error;
    Sentry.captureException(error, {
      tags: { subsystem: "compliance", op: "user.delete" },
    });
  }
  const { status, pending } = await selfServiceErasureState(prisma, id);
  return NextResponse.json(
    {
      message:
        pending.length > 0
          ? `Your account is closed and your personal details are erased. We are still removing ${pending.join("; ")}. You don't need to do anything more.`
          : "Your account is closed and your personal details are erased.",
      status,
      pending,
    },
    { status: status === "COMPLETED" ? 200 : 202 },
  );
}

export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;

    const auth = await requireApiAuth({ expectUser: true });
    if (auth.error) return auth.error;
    const { session } = auth;
    // Self-service erasure only; operators erase through the DPDP request queue.
    if (session.user.id !== id) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }
    const stale = requireFreshSession(session);
    if (stale) return stale;

    const user = await prisma.user.findUnique({ where: { id } });
    if (!user) {
      return NextResponse.json({ error: "User not found" }, { status: 404 });
    }

    const blocker = await deletionBlocker(id);
    if (blocker) return blocker;

    return await eraseOwnAccount(id);
  } catch (error) {
    // A booking landed after the checks above: the scrub rolled back whole.
    if (error instanceof ErasureBlockedByBookingsError) {
      return bookingBlockResponse(error.block);
    }
    // A co-owner left after the checks above: the scrub rolled back whole.
    if (error instanceof ErasureBlockedBySoleOwnerError) {
      return soleOwnerResponse(error.organizations);
    }
    if (error instanceof LastAdminError) {
      return NextResponse.json(
        {
          error:
            "You are the only admin who can sign in, so your account can’t be deleted yet. Make someone else an admin on the Team page first, then delete it.",
          code: "LAST_ADMIN",
        },
        { status: 409 },
      );
    }
    console.error("Error deleting user:", error);
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "user" } },
    );
    return NextResponse.json(
      { error: "An error occurred while deleting the user" },
      { status: 500 },
    );
  }
}
