import {
  getStreamChatClient,
  isExpectedStreamError,
} from "@/lib/stream-client";
import { streamLogger } from "@/lib/stream-logger";
import { forEachChunk } from "@/lib/stream/batch";
import { CLASS_PREFIX, WEBINAR_PREFIX } from "@/lib/stream-channel-ids";

/** Removes the users from an event's chat 100 at a time; a missing channel counts as removed. */
export async function removeUsersFromEventChannel(
  eventType: "webinar" | "class",
  eventId: string,
  userIds: string[],
): Promise<{ failedUserIds: string[] }> {
  const channelId = `${eventType === "webinar" ? WEBINAR_PREFIX : CLASS_PREFIX}${eventId}`;
  const failedUserIds: string[] = [];
  if (userIds.length === 0) return { failedUserIds };

  await forEachChunk(userIds, async (batch) => {
    try {
      await getStreamChatClient()
        .channel("team", channelId)
        .removeMembers(batch);
    } catch (error) {
      if (!isExpectedStreamError(error)) {
        failedUserIds.push(...batch);
        streamLogger.warn("Failed to remove users from event channel", {
          channelId,
          count: batch.length,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  });
  return { failedUserIds };
}

function resolveStreamScopeFilter(searchParams: URLSearchParams): {
  mode: "all" | "personal" | "org";
  organizationId: string | null;
} {
  const explicitOrgId = searchParams.get("organizationId")?.trim() || null;
  const scope = searchParams.get("scope")?.trim() || null;
  if (explicitOrgId) {
    return { mode: "org", organizationId: explicitOrgId };
  }
  if (scope?.startsWith("org:")) {
    const parsedOrgId = scope.slice("org:".length).trim();
    if (parsedOrgId) {
      return { mode: "org", organizationId: parsedOrgId };
    }
  }
  if (scope === "personal") {
    return { mode: "personal", organizationId: null };
  }
  return { mode: "all", organizationId: null };
}

export function buildBookingOrgScopeWhere<
  K extends "consultationPlan" | "mentorshipPlan" | "webinarPlan" | "classPlan",
>(
  searchParams: URLSearchParams,
  planKey: K,
): Record<string, unknown> | undefined {
  const resolved = resolveStreamScopeFilter(searchParams);
  if (resolved.mode === "org" && resolved.organizationId) {
    return {
      OR: [
        { appointment: { organizationId: resolved.organizationId } },
        { [planKey]: { organizationId: resolved.organizationId } },
      ],
    };
  }
  if (resolved.mode === "personal") {
    return {
      [planKey]: { organizationId: null },
      OR: [
        { appointment: { is: null } },
        { appointment: { organizationId: null } },
      ],
    };
  }
  return undefined;
}
