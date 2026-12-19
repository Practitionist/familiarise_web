import { NextRequest, NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import * as Sentry from "@sentry/nextjs";
import { malformedIdResponse } from "@/lib/api/parse";

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const malformed = malformedIdResponse(id);
    if (malformed) return malformed;
    const weeklySlot = await prisma.availabilityWindowWeekly.findUnique({
      where: { id: id },
      // A public read: the owner's user id stays out of it.
      include: {
        expertProfile: {
          select: {
            id: true,
            scheduleType: true,
          },
        },
      },
    });

    if (!weeklySlot) {
      return NextResponse.json(
        { error: "Weekly slot not found" },
        { status: 404 },
      );
    }

    return NextResponse.json({ data: weeklySlot }, { status: 200 });
  } catch (error) {
    console.error("Error fetching weekly slot:", error);
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "scheduling" } },
    );
    return NextResponse.json(
      { error: "An error occurred while fetching the weekly slot" },
      { status: 500 },
    );
  }
}
