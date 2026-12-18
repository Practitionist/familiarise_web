import * as Sentry from "@sentry/nextjs";
import { NextRequest, NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { malformedIdResponse } from "@/lib/api/parse";

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const malformed = malformedIdResponse(id);
    if (malformed) return malformed;
    const customSlot = await prisma.availabilityWindowCustom.findUnique({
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

    if (!customSlot) {
      return NextResponse.json(
        { error: "Custom slot not found" },
        { status: 404 },
      );
    }

    return NextResponse.json({ data: customSlot }, { status: 200 });
  } catch (error) {
    console.error("Error fetching custom slot:", error);
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "slots" } },
    );
    return NextResponse.json(
      { error: "An error occurred while fetching the custom slot" },
      { status: 500 },
    );
  }
}
