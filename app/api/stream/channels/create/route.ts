import * as Sentry from "@sentry/nextjs";
import { NextRequest, NextResponse } from "next/server";
import { createChannel } from "@/actions/stream/chat/channel.action";
import { getSession } from "@/lib/auth-server";
import { callAsOperator } from "@/lib/backoffice/shared-route-log";
import { parseJsonRequest } from "@/lib/api/parse";
import { channelCreateSchema } from "@/schemas/stream-channels";
import { streamLogger } from "@/lib/stream-logger";
import { newId } from "@/lib/ids/new-id";

export async function POST(req: NextRequest) {
  try {
    const session = await getSession();
    if (!session?.user?.id) {
      return NextResponse.json(
        { success: false, error: "Unauthorized" },
        { status: 401 },
      );
    }

    // The route's error contract carries success:false — preserved here.
    const { data, error } = await parseJsonRequest(
      channelCreateSchema,
      req,
      "Invalid request body",
      { success: false },
    );
    if (error) return error;
    const { channelType, channelName, members, createdById } = data;

    // Validate required fields
    if (!channelType || !createdById) {
      return NextResponse.json(
        { success: false, error: "channelType and createdById are required" },
        { status: 400 },
      );
    }

    const isPrivileged =
      session.user.role === "ADMIN" || session.user.role === "STAFF";
    if (!isPrivileged && createdById !== session.user.id) {
      return NextResponse.json(
        { success: false, error: "Forbidden" },
        { status: 403 },
      );
    }

    // Managed channels are the chat reconciler's; this route makes staff custom channels only.
    if (!isPrivileged) {
      return NextResponse.json(
        {
          success: false,
          error: "Custom channel creation requires admin privileges",
        },
        { status: 403 },
      );
    }

    if (!channelName) {
      return NextResponse.json(
        {
          success: false,
          error: "channelName is required for custom channels",
        },
        { status: 400 },
      );
    }

    const channelId = newId();
    streamLogger.info("Creating custom channel", {
      channelId,
      channelType,
      channelName,
    });

    // #B2 Stream.io org tagging — generic admin-created custom channels
    // are not bound to an org event; pass `null` explicitly so the new
    // param is unambiguous (vs. forgotten).
    const result = await callAsOperator(
      session.user,
      {
        surface: "threads.manage",
        action: "chat.channel.create",
        targetKind: "StreamChannel",
        targetId: channelId,
        after: {
          channelType,
          createdById,
          memberIds: members || [createdById],
        },
      },
      () =>
        createChannel({
          channelType: channelType as "messaging" | "team",
          channelId,
          channelName,
          members: members || [createdById],
          createdById,
          additionalData: { custom: true },
          organizationId: null,
        }),
    );

    return NextResponse.json({
      success: true,
      data: result,
      message: "Custom channel created successfully",
    });
  } catch (error) {
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "stream" } },
    );
    streamLogger.error("Channel creation API error", error);
    return NextResponse.json(
      {
        success: false,
        error:
          error instanceof Error ? error.message : "Failed to create channel",
      },
      { status: 500 },
    );
  }
}
