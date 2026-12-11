import * as Sentry from "@sentry/nextjs";
import prisma from "@/lib/prisma";
import { NextRequest, NextResponse } from "next/server";
import { PlatformRole } from "@prisma/client";

import { getSession } from "@/lib/auth-server";
import * as z from "zod";

const UsersQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(10),
  role: z.nativeEnum(PlatformRole, { message: "Unknown role" }).optional(),
});

export async function GET(req: NextRequest) {
  try {
    const session = await getSession();
    if (!session || session.user.role !== "ADMIN") {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { searchParams } = new URL(req.url);
    const query = UsersQuerySchema.safeParse(Object.fromEntries(searchParams));
    if (!query.success) {
      return NextResponse.json(
        {
          error: query.error.issues[0]?.message ?? "Invalid query",
          code: "INVALID_QUERY",
        },
        { status: 400 },
      );
    }
    const { page, limit, role } = query.data;

    const skip = (page - 1) * limit;

    const whereClause = role ? { role } : {};

    const [users, total] = await Promise.all([
      prisma.user.findMany({
        where: whereClause,
        skip,
        take: limit,
        select: {
          id: true,
          name: true,
          email: true,
          role: true,
          onboardingCompleted: true,
        },
      }),
      prisma.user.count({ where: whereClause }),
    ]);

    return NextResponse.json(
      {
        data: users,
        meta: {
          total,
          page,
          limit,
          totalPages: Math.ceil(total / limit),
        },
      },
      { status: 200 },
    );
  } catch (error) {
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "auth" } },
    );
    console.error("Error getting users:", error);
    return NextResponse.json(
      { error: "An error occurred while fetching users" },
      { status: 500 },
    );
  }
}
