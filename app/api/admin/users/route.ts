import * as Sentry from "@sentry/nextjs";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import prisma from "@/lib/prisma";
import { Prisma, PlatformRole } from "@prisma/client";
import { requireBackofficeSurface } from "@/lib/auth-helpers";
import { accountStateWhere } from "@/lib/backoffice/account-state-where";
import {
  ACCOUNT_STATES,
  accountStatusOf,
} from "@/lib/backoffice/account-status";
import { pageNumberSchema } from "@/lib/backoffice/list-paging";
import {
  detectLookupKind,
  storedPhoneForms,
} from "@/lib/backoffice/lookup-query";
import {
  userPersonaFilterSchema,
  userVerifiedFilterSchema,
  type UserListPageInput,
} from "@/lib/backoffice/people-list-schemas";
import { OPEN_ERASURE_WHERE } from "@/lib/backoffice/queue-predicates";
import { searchUserId } from "@/schemas/common/id";

const PAGE_SIZE = 20;

const querySchema = z.object({
  page: pageNumberSchema,
  // "all" or an unknown role reads as no role filter.
  role: z.nativeEnum(PlatformRole).optional().catch(undefined),
  // A persona is a profile row; an unknown value reads as no persona filter.
  persona: userPersonaFilterSchema.optional().catch(undefined),
  status: z.enum(ACCOUNT_STATES).optional().catch(undefined),
  verified: userVerifiedFilterSchema.optional().catch(undefined),
  search: z.string().trim().max(200).optional().catch(undefined),
  orgId: z.string().min(1).max(64).optional().catch(undefined),
});

const USER_SELECT = {
  id: true,
  name: true,
  email: true,
  image: true,
  role: true,
  createdAt: true,
  banned: true,
  banExpires: true,
  erasedAt: true,
  expertProfile: { select: { id: true, verificationStatus: true } },
  learnerProfile: { select: { id: true } },
  erasureRequests: {
    where: OPEN_ERASURE_WHERE,
    orderBy: [{ requestedAt: "desc" }, { id: "asc" }],
    take: 1,
    select: { id: true },
  },
  // A session's `updatedAt` moves on the daily refresh: "last seen around".
  sessions: {
    orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
    take: 1,
    select: { updatedAt: true },
  },
} satisfies Prisma.UserSelect;

/**
 * A user id and a phone number are matched whole, the phone in each form it
 * may be stored in; anything else is part of a name or an email.
 */
function userSearchWhere(search: string): Prisma.UserWhereInput {
  const kind = detectLookupKind(search);
  const id = kind === "id" ? searchUserId(search) : null;
  if (id) return { id };
  if (kind === "phone") return { phone: { in: storedPhoneForms(search) } };
  return {
    OR: [
      { name: { contains: search, mode: "insensitive" } },
      { email: { contains: search, mode: "insensitive" } },
    ],
  };
}

const VERIFIED_WHERE = {
  yes: { expertProfile: { is: { verificationStatus: "VERIFIED" } } },
  no: { expertProfile: { is: { verificationStatus: { not: "VERIFIED" } } } },
} satisfies Record<string, Prisma.UserWhereInput>;

/** GET /api/admin/users — one page of the user directory, newest first. */
export async function GET(req: NextRequest) {
  try {
    const auth = await requireBackofficeSurface("users.read");
    if (auth.error) return auth.error;

    const searchParams = req.nextUrl.searchParams;
    const { page, role, persona, status, verified, search, orgId } =
      querySchema.parse({
        page: searchParams.get("page") ?? undefined,
        role: searchParams.get("role") ?? undefined,
        persona: searchParams.get("persona") ?? undefined,
        status: searchParams.get("status") ?? undefined,
        verified: searchParams.get("verified") ?? undefined,
        search: searchParams.get("search") || undefined,
        orgId: searchParams.get("orgId") || undefined,
      });
    const now = new Date();

    const and: Prisma.UserWhereInput[] = [];
    if (search) and.push(userSearchWhere(search));
    if (status) and.push(accountStateWhere(status, now));
    if (verified) and.push(VERIFIED_WHERE[verified]);
    const where: Prisma.UserWhereInput = {
      ...(role ? { role } : {}),
      ...(persona === "EXPERT" ? { expertProfile: { isNot: null } } : {}),
      ...(persona === "LEARNER" ? { learnerProfile: { isNot: null } } : {}),
      // Users with an ACTIVE membership at one org, for "all members of Acme".
      ...(orgId
        ? { memberships: { some: { organizationId: orgId, status: "ACTIVE" } } }
        : {}),
      ...(and.length > 0 ? { AND: and } : {}),
    };

    const [rows, total] = await Promise.all([
      prisma.user.findMany({
        relationLoadStrategy: "join",
        where,
        select: USER_SELECT,
        // Newest first; the id breaks a tie so a page never repeats a user.
        orderBy: [{ createdAt: "desc" }, { id: "asc" }],
        skip: (page - 1) * PAGE_SIZE,
        take: PAGE_SIZE,
      }),
      prisma.user.count({ where }),
    ]);

    const body: UserListPageInput = {
      users: rows.map((user) => ({
        id: user.id,
        name: user.name,
        email: user.email,
        image: user.image,
        role: user.role,
        expertProfileId: user.expertProfile?.id ?? null,
        learnerProfileId: user.learnerProfile?.id ?? null,
        status: accountStatusOf(
          {
            banned: user.banned,
            banExpires: user.banExpires,
            erasedAt: user.erasedAt,
            erasurePending: user.erasureRequests.length > 0,
          },
          now,
        ),
        verification: user.expertProfile?.verificationStatus ?? null,
        lastActiveAt: user.sessions[0]?.updatedAt.toISOString() ?? null,
        createdAt: user.createdAt.toISOString(),
      })),
      total,
      page,
      totalPages: Math.ceil(total / PAGE_SIZE),
    };
    return NextResponse.json(body);
  } catch (error) {
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "admin" } },
    );
    console.error("Error fetching users:", error);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 },
    );
  }
}
