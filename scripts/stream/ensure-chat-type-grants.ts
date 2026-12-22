/**
 * Brings the grants of the chat types the app uses (`messaging`, `team`) to the
 * contract (`intendedChatTypeGrants`): `user` loses `create-channel` and every grant
 * Stream scopes to the channel's owner, keeping those scoped to the person's own
 * message, reaction, attachment or thread; `channel_moderator` loses ban, slow mode, settings,
 * freeze, member and `update-message` grants in every scope. Grants replace per role, so it derives
 * each role from the live list, writes only the roles that change, and passes only
 * when the whole map Stream reads back equals the intended one.
 *
 *   npx tsx scripts/stream/ensure-chat-type-grants.ts
 *   npx tsx scripts/stream/ensure-chat-type-grants.ts --apply
 */
import "dotenv/config";
import { getStreamChatClient, isStreamConfigured } from "@/lib/stream-client";
import {
  CHAT_TYPES_IN_USE,
  grantDifferences,
  intendedChatTypeGrants,
} from "@/lib/stream/control-plane-contract";

export interface EnsureChatTypeGrantsOptions {
  apply: boolean;
}

function parseArgs(argv: string[]): EnsureChatTypeGrantsOptions {
  return { apply: argv.includes("--apply") };
}

/** Roles named by `role:permission` difference keys. */
function changedRoles(changes: string[]): string[] {
  return [...new Set(changes.map((change) => change.split(":")[0]))];
}

async function ensureOne(
  client: ReturnType<typeof getStreamChatClient>,
  type: string,
  apply: boolean,
): Promise<number> {
  const before = await client.getChannelType(type);
  const intended = intendedChatTypeGrants(before.grants);
  const changes = grantDifferences(before.grants, intended);

  if (changes.length === 0) {
    console.log(
      `✅ channel type "${type}" already has the desired grants — no change`,
    );
    return 0;
  }

  console.log(`Channel type: ${type}`);
  for (const change of changes) {
    const [role, perm] = change.split(":");
    console.log(
      perm.startsWith("-")
        ? `  grant ${role}:${perm.slice(1)}`
        : `  revoke ${change}`,
    );
  }
  if (!apply) return 0;

  await client.updateChannelType(type, {
    grants: Object.fromEntries(
      changedRoles(changes).map((role) => [role, intended[role] ?? []]),
    ),
  });

  const after = await client.getChannelType(type);
  const unexpected = grantDifferences(after.grants, intended);
  if (unexpected.length > 0) {
    console.error(
      `\n🚨 "${type}" does not match the contract after the write: ${unexpected.join(", ")}`,
    );
    return 1;
  }
  console.log(`  ✅ applied — "${type}" grants verified.`);
  return 0;
}

export async function ensureChatTypeGrants(
  opts: EnsureChatTypeGrantsOptions,
): Promise<number> {
  if (!isStreamConfigured()) {
    console.error(
      "Stream is not configured — set STREAM_API_KEY and STREAM_API_SECRET",
    );
    return 1;
  }

  const client = getStreamChatClient();
  for (const type of CHAT_TYPES_IN_USE) {
    const code = await ensureOne(client, type, opts.apply);
    if (code !== 0) return code;
  }
  if (!opts.apply) {
    console.log("\n(dry run — re-run with --apply to write this to Stream)");
  }
  return 0;
}

if (require.main === module) {
  ensureChatTypeGrants(parseArgs(process.argv.slice(2)))
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error("Failed:", err instanceof Error ? err.message : err);
      process.exit(1);
    });
}
