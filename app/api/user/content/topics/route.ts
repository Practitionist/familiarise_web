import prisma from "@/lib/prisma";
import { NextRequest, NextResponse } from "next/server";
import { reportSentryError } from "@/lib/observability/report";

export async function GET(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url);
    const query = searchParams.get("query") ?? "";

    const topics = await prisma.topic.findMany({
      where: query
        ? {
            name: {
              contains: query,
              mode: "insensitive",
            },
          }
        : undefined,
    });

    return NextResponse.json(
      {
        data: topics,
      },
      { status: 200 },
    );
  } catch (error) {
    reportSentryError(error, {
      subsystem: "content",
      op: "topics.list",
      expected: false,
    });
    return NextResponse.json(
      { error: "An error occurred while fetching topics" },
      { status: 500 },
    );
  }
}
