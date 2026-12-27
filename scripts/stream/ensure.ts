/**
 * Unified Stream configuration orchestrator.
 *
 * Runs:
 *   1. ensureAppSettings (`guest_user_creation_disabled: true`, `enable_hook_payload_compression: false`)
 *   2. ensureCallTypeGrants (creates the custom call roles; on `default` each call role holds exactly its allow-list and `user` and `guest` hold nothing)
 *   3. hardenUnusedTypes (unused call and chat types grant end users nothing)
 *   4. ensureDefaultCallTypeSettings (`session.inactivity_timeout_seconds: 300` on `default`)
 *   5. ensureChatTypeGrants (`messaging`, `team`: `user` creates no channel and holds no channel-owner grant; `channel_moderator` loses ban, slow mode, settings, freeze, member and `update-message` grants)
 *   6. ensureChatReminders (`reminders` + `read_events` on `messaging`, app `reminders_interval: 1800`)
 *   7. ensureChatMessageWindows (`messaging`, `team`: 900 s to edit and to delete an own message)
 *
 * Until the join route writes `host` and `viewer`, pass `--additive`, so step 2 removes no grant.
 *
 * Usage:
 *   npx tsx scripts/stream/ensure.ts --additive
 *   npx tsx scripts/stream/ensure.ts --apply --additive
 *   npx tsx scripts/stream/ensure.ts --apply --confirm-join-route-deployed
 */
import "dotenv/config";
import type { UpdateChannelTypeRequest } from "stream-chat";
import {
  getStreamChatClient,
  getStreamVideoClient,
  isStreamConfigured,
} from "@/lib/stream-client";
import { STREAM_CALL_TYPE } from "@/lib/stream/call-cid";
import {
  CHAT_MESSAGE_WINDOW_FIELDS,
  CHAT_TYPES_IN_USE,
  TARGET_CHAT_MESSAGE_WINDOWS,
  TARGET_CHAT_REMINDERS,
  TARGET_INACTIVITY_TIMEOUT_SECONDS,
  chatMessageWindowFindings,
  chatReminderFindings,
  type ChatMessageWindowsLike,
} from "@/lib/stream/control-plane-contract";
import { ensureAppSettings } from "./ensure-app-settings";
import { ensureCallTypeGrants } from "./ensure-call-type-grants";
import { ensureChatTypeGrants } from "./ensure-chat-type-grants";
import { hardenUnusedTypes } from "./harden-unused-types";

export interface EnsureOptions {
  apply: boolean;
  additive: boolean;
  deployConfirmed: boolean;
}

function parseArgs(argv: string[]): EnsureOptions {
  return {
    apply: argv.includes("--apply"),
    additive: argv.includes("--additive"),
    deployConfirmed:
      argv.includes("--routes-are-deployed") ||
      argv.includes("--join-route-is-deployed") ||
      argv.includes("--confirm-join-route-deployed"),
  };
}

export async function ensureDefaultCallTypeSettings(opts: {
  apply: boolean;
}): Promise<number> {
  if (!isStreamConfigured()) {
    console.error(
      "Stream is not configured — set STREAM_API_KEY and STREAM_API_SECRET",
    );
    return 1;
  }

  const client = getStreamVideoClient();
  const before = await client.video.getCallType({ name: STREAM_CALL_TYPE });
  const currentTimeout = before.settings?.session?.inactivity_timeout_seconds;

  console.log(`\nCall type '${STREAM_CALL_TYPE}' session settings — current:`);
  console.log(
    `  session.inactivity_timeout_seconds = ${currentTimeout ?? "(unset)"}`,
  );

  if (currentTimeout === TARGET_INACTIVITY_TIMEOUT_SECONDS) {
    console.log(
      `\n✅ session.inactivity_timeout_seconds is already ${TARGET_INACTIVITY_TIMEOUT_SECONDS} — no change.`,
    );
    return 0;
  }

  console.log(
    `\nPending change: session.inactivity_timeout_seconds: ${currentTimeout ?? "(unset)"} -> ${TARGET_INACTIVITY_TIMEOUT_SECONDS}`,
  );

  if (!opts.apply) {
    console.log("\n(dry run — re-run with --apply to write this to Stream)");
    return 0;
  }

  await client.video.updateCallType({
    name: STREAM_CALL_TYPE,
    settings: {
      session: {
        ...before.settings?.session,
        inactivity_timeout_seconds: TARGET_INACTIVITY_TIMEOUT_SECONDS,
      },
    },
  });

  const after = await client.video.getCallType({ name: STREAM_CALL_TYPE });
  if (
    after.settings?.session?.inactivity_timeout_seconds !==
    TARGET_INACTIVITY_TIMEOUT_SECONDS
  ) {
    console.error(
      `\n🚨 Stream did not store session.inactivity_timeout_seconds = ${TARGET_INACTIVITY_TIMEOUT_SECONDS} (read back ${after.settings?.session?.inactivity_timeout_seconds}).`,
    );
    return 1;
  }

  console.log(
    `\n✅ session.inactivity_timeout_seconds = ${TARGET_INACTIVITY_TIMEOUT_SECONDS}, verified on '${STREAM_CALL_TYPE}'.`,
  );
  return 0;
}

export async function ensureChatReminders(opts: {
  apply: boolean;
}): Promise<number> {
  if (!isStreamConfigured()) {
    console.error(
      "Stream is not configured — set STREAM_API_KEY and STREAM_API_SECRET",
    );
    return 1;
  }

  const chat = getStreamChatClient();
  const before = chatReminderFindings((await chat.getAppSettings()).app ?? {});
  if (before.length === 0) {
    console.log("\n✅ Chat unread reminders already match the contract.");
    return 0;
  }
  console.log(`\nPending: ${before.join(", ")}`);
  if (!opts.apply) {
    console.log("\n(dry run — re-run with --apply to write this to Stream)");
    return 0;
  }

  const { channelType, remindersIntervalSeconds } = TARGET_CHAT_REMINDERS;
  await chat.updateChannelType(channelType, {
    reminders: true,
    read_events: true,
  });
  await chat.updateAppSettings({
    reminders_interval: remindersIntervalSeconds,
  });

  const after = chatReminderFindings((await chat.getAppSettings()).app ?? {});
  if (after.length > 0) {
    console.error(`\n🚨 Stream did not store: ${after.join(", ")}`);
    return 1;
  }
  console.log(
    `\n✅ reminders on '${channelType}', reminders_interval = ${remindersIntervalSeconds}s, verified.`,
  );
  return 0;
}

/** The SDK's channel type response does not declare the window fields either. */
type ChannelTypeWindows = ChatMessageWindowsLike & { name?: string };

async function readChatMessageWindows(): Promise<
  Record<string, ChatMessageWindowsLike>
> {
  const chat = getStreamChatClient();
  const entries = await Promise.all(
    CHAT_TYPES_IN_USE.map(async (type) => {
      const config: ChannelTypeWindows = await chat.getChannelType(type);
      return [type, config] as const;
    }),
  );
  return Object.fromEntries(entries);
}

export async function ensureChatMessageWindows(opts: {
  apply: boolean;
}): Promise<number> {
  if (!isStreamConfigured()) {
    console.error(
      "Stream is not configured — set STREAM_API_KEY and STREAM_API_SECRET",
    );
    return 1;
  }

  const before = await readChatMessageWindows();
  if (chatMessageWindowFindings(before).length === 0) {
    console.log("\n✅ Chat message windows already match the contract.");
    return 0;
  }
  for (const type of CHAT_TYPES_IN_USE) {
    for (const field of CHAT_MESSAGE_WINDOW_FIELDS) {
      const current = before[type]?.[field] ?? "(unset)";
      console.log(
        `  ${type}: ${field} ${current} -> ${TARGET_CHAT_MESSAGE_WINDOWS[field]}`,
      );
    }
  }
  if (!opts.apply) {
    console.log("\n(dry run — re-run with --apply to write this to Stream)");
    return 0;
  }

  // The SDK's request type does not declare the two window fields.
  const patch: UpdateChannelTypeRequest & ChatMessageWindowsLike = {
    ...TARGET_CHAT_MESSAGE_WINDOWS,
  };
  const chat = getStreamChatClient();
  for (const type of CHAT_TYPES_IN_USE) {
    await chat.updateChannelType(type, patch);
  }

  const after = chatMessageWindowFindings(await readChatMessageWindows());
  if (after.length > 0) {
    console.error(`\n🚨 Stream did not store: ${after.join(", ")}`);
    return 1;
  }
  console.log("\n✅ Chat message windows applied and verified.");
  return 0;
}

export async function ensureStreamConfig(opts: EnsureOptions): Promise<number> {
  console.log("=== [1/7] App Settings ===");
  const appCode = await ensureAppSettings({ apply: opts.apply });
  if (appCode !== 0) return appCode;

  console.log("\n=== [2/7] Default Call Type Grants ===");
  const grantsCode = await ensureCallTypeGrants({
    apply: opts.apply,
    additive: opts.additive,
    restore: false,
    deployConfirmed: opts.deployConfirmed,
  });
  if (grantsCode !== 0) return grantsCode;

  console.log("\n=== [3/7] Unused Call and Chat Types Hardening ===");
  const hardenCode = await hardenUnusedTypes({ apply: opts.apply });
  if (hardenCode !== 0) return hardenCode;

  console.log("\n=== [4/7] Default Call Type Session Settings ===");
  const settingsCode = await ensureDefaultCallTypeSettings({
    apply: opts.apply,
  });
  if (settingsCode !== 0) return settingsCode;

  console.log("\n=== [5/7] Chat Channel Type Grants ===");
  const chatGrantsCode = await ensureChatTypeGrants({ apply: opts.apply });
  if (chatGrantsCode !== 0) return chatGrantsCode;

  console.log("\n=== [6/7] Chat Unread Reminders ===");
  const remindersCode = await ensureChatReminders({ apply: opts.apply });
  if (remindersCode !== 0) return remindersCode;

  console.log("\n=== [7/7] Chat Message Edit and Delete Windows ===");
  return ensureChatMessageWindows({ apply: opts.apply });
}

if (require.main === module) {
  ensureStreamConfig(parseArgs(process.argv.slice(2)))
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error("Failed:", err instanceof Error ? err.message : err);
      process.exit(1);
    });
}
