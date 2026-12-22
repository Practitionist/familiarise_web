/**
 * Hardens the built-in Stream types the app never uses: on the unused call types
 * every role but platform staff holds no grant, and on the unused chat types the
 * end-user roles hold none. Each write saves the type's pre-image first.
 *
 *   npx tsx scripts/stream/harden-unused-types.ts
 *   npx tsx scripts/stream/harden-unused-types.ts --apply
 */
import "dotenv/config";
import { writeFileSync, mkdirSync } from "node:fs";
import { getStreamChatClient, getStreamVideoClient } from "@/lib/stream-client";
import { STREAM_CALL_TYPE } from "../../lib/stream/call-cid";
import {
  CHAT_TYPES_IN_USE,
  UNUSED_CALL_TYPES,
  UNUSED_CHAT_TYPES,
  grantDifferences,
  hardenedUnusedChatTypeGrants,
  hardenedUnusedTypeGrants,
} from "../../lib/stream/control-plane-contract";

const BACKUP_DIR = ".stream-backups";

type Grants = Record<string, string[]>;

export interface HardenUnusedOptions {
  apply: boolean;
}

function parseArgs(argv: string[]): HardenUnusedOptions {
  return { apply: argv.includes("--apply") };
}

interface TypeAccess {
  label: string;
  read(): Promise<Grants>;
  write(grants: Grants): Promise<unknown>;
  harden(grants: Grants): Grants;
}

function savePreImage(label: string, grants: Grants): string {
  mkdirSync(BACKUP_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:/]/g, "-");
  const path = `${BACKUP_DIR}/${label.replace(/[:/]/g, "-")}.grants.${stamp}.json`;
  writeFileSync(path, JSON.stringify(grants, null, 2));
  return path;
}

async function hardenOne(
  access: TypeAccess,
  apply: boolean,
): Promise<{ changed: boolean; failed: boolean }> {
  const before = await access.read();
  const intended = access.harden(before);
  const removals = grantDifferences(before, intended);

  if (removals.length === 0) {
    console.log(`✅ ${access.label} — already hardened`);
    return { changed: false, failed: false };
  }

  console.log(`\n${access.label}:`);
  for (const removal of removals) console.log(`  revoke ${removal}`);
  if (!apply) return { changed: true, failed: false };

  const preImage = savePreImage(access.label, before);
  console.log(`  pre-image → ${preImage}`);
  await access.write(intended);

  const leaked = grantDifferences(await access.read(), intended);
  if (leaked.length > 0) {
    console.error(
      `  🚨 differs from the contract after the write: ${leaked.join(", ")}` +
        `\n     restore from ${preImage}`,
    );
    return { changed: true, failed: true };
  }
  console.log(`  ✅ verified`);
  return { changed: true, failed: false };
}

export async function hardenUnusedTypes(
  opts: HardenUnusedOptions,
): Promise<number> {
  const inUseChat: readonly string[] = CHAT_TYPES_IN_USE;
  if (
    (UNUSED_CALL_TYPES as readonly string[]).includes(STREAM_CALL_TYPE) ||
    UNUSED_CHAT_TYPES.some((type) => inUseChat.includes(type))
  ) {
    console.error(
      `\n🚨 A type this app USES is in the strip list.` +
        `\n   Refusing — this would lock every user out of it.`,
    );
    return 1;
  }

  const video = getStreamVideoClient();
  const chat = getStreamChatClient();
  const targets: TypeAccess[] = [
    ...UNUSED_CALL_TYPES.map((name) => ({
      label: `call_type:${name}`,
      read: async () => (await video.video.getCallType({ name })).grants,
      write: (grants: Grants) => video.video.updateCallType({ name, grants }),
      harden: hardenedUnusedTypeGrants,
    })),
    ...UNUSED_CHAT_TYPES.map((name) => ({
      label: `channel_type:${name}`,
      read: async () => (await chat.getChannelType(name)).grants,
      write: (grants: Grants) => chat.updateChannelType(name, { grants }),
      harden: hardenedUnusedChatTypeGrants,
    })),
  ];

  let changedTypes = 0;
  for (const target of targets) {
    const { changed, failed } = await hardenOne(target, opts.apply);
    if (failed) return 1;
    if (changed) changedTypes++;
  }

  if (changedTypes === 0) {
    console.log("\nNothing to do.");
    return 0;
  }
  if (!opts.apply) {
    console.log(
      `\n(dry run — re-run with --apply to write these to ${changedTypes} type(s))`,
    );
  }
  return 0;
}

if (process.argv[1] && /harden-unused-types/.test(process.argv[1])) {
  hardenUnusedTypes(parseArgs(process.argv.slice(2)))
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error("Failed:", err instanceof Error ? err.message : err);
      process.exit(1);
    });
}
