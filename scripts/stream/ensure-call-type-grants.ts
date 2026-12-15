/**
 * Enforces least-privilege role grants on `STREAM_CALL_TYPE` (`default`),
 * revoking unguarded join (`join-call`, `join-ended-call`, `update-call-permissions`)
 * from `user`/`guest`, and `end-call`, `list-recordings` plus every billable
 * permission (with `-owner` / `-any-team` variants) from `user`, `guest` and
 * `call_member`. Recordings reach clients only through our API. `user` and
 * `call_member` lose `update-call`, `update-call-settings`, `update-call-permissions`,
 * `update-call-member`, `remove-call-member`, `kick-user` and `block-user` in every
 * scope (server routes act as admin) and keep `mute-users-owner` and `pin-call-track-owner`.
 *
 *   npx tsx scripts/stream/ensure-call-type-grants.ts
 *   npx tsx scripts/stream/ensure-call-type-grants.ts --apply --routes-are-deployed
 *   npx tsx scripts/stream/ensure-call-type-grants.ts --apply --restore-user-join
 */
import "dotenv/config";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  getStreamVideoClient,
  isStreamConfigured,
} from "../../lib/stream-client";
import { CALL_MEMBER_ROLE, STREAM_CALL_TYPE } from "../../lib/stream/call-cid";
import { canonical } from "../../lib/stream/config-fingerprint";
import { anyOpenCallMemberHolds } from "./backfill-call-member-role";
import {
  END_CALL,
  JOIN_CALL,
  JOIN_REVOKED_ROLES,
  RECORDING_REVOKED_ROLES,
  intendedDefaultCallTypeGrants,
  isRevokedClientPermission,
} from "../../lib/stream/control-plane-contract";

export interface EnsureCallTypeGrantsOptions {
  apply: boolean;
  restore: boolean;
  deployConfirmed: boolean;
}

function parseArgs(argv: string[]): EnsureCallTypeGrantsOptions {
  return {
    apply: argv.includes("--apply"),
    restore: argv.includes("--restore-user-join"),
    deployConfirmed:
      argv.includes("--routes-are-deployed") ||
      argv.includes("--join-route-is-deployed") ||
      argv.includes("--confirm-join-route-deployed"),
  };
}

function requireDeployConfirmation(opts: EnsureCallTypeGrantsOptions): boolean {
  if (!opts.apply || opts.restore || opts.deployConfirmed) return true;

  console.error(
    "\n🛑 Refusing to apply.\n" +
      "\nThis write depends on POST /api/meetings/[meetingId]/join and POST /api/meetings/[meetingId]/end serving production traffic.\n" +
      "\nDeploy first. Confirm the route is live. Then re-run with:\n" +
      "  npx tsx scripts/stream/ensure-call-type-grants.ts --apply --routes-are-deployed\n" +
      "\nIf you get it wrong, the rollback is:\n" +
      "  npx tsx scripts/stream/ensure-call-type-grants.ts --apply --restore-user-join\n",
  );
  return false;
}

function formatAffectedCallsSuffix(calls: string[]): string {
  if (calls.length === 0) return "";
  const listed = calls.slice(0, 10).join(", ");
  const overflow = calls.length > 10 ? ` … and ${calls.length - 10} more` : "";
  return `\n\nAffected calls: ${listed}${overflow}`;
}

/**
 * Rooms are created on demand inside the join window, one call per occurrence and
 * per reopen, so a call still open 14 days after creation is an abandoned room no
 * one is scheduled into (Stream also drops its media then). Scanning only newer
 * calls keeps the lock-out check inside Stream's one-page queryCalls limit.
 */
const LOCKOUT_SCAN_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;

async function requireSomeoneHoldsMemberRole(
  client: ReturnType<typeof getStreamVideoClient>,
  opts: EnsureCallTypeGrantsOptions,
): Promise<boolean> {
  if (!opts.apply || opts.restore) return true;

  let scan: Awaited<ReturnType<typeof anyOpenCallMemberHolds>>;
  try {
    scan = await anyOpenCallMemberHolds(client, CALL_MEMBER_ROLE, {
      createdSince: new Date(Date.now() - LOCKOUT_SCAN_WINDOW_MS),
    });
  } catch (err) {
    console.error(
      `\n🛑 Refusing to apply — could not read call members from Stream.\n`,
      err,
    );
    return false;
  }

  if (scan.callsScanned === 0) {
    console.log(
      `ℹ️  No open calls to check — nobody can be locked out of a call that does not exist.`,
    );
    return true;
  }

  if (scan.found) return true;

  console.error(
    `\n🛑 Refusing to apply.\n` +
      `\nScanned ${scan.callsScanned} open call(s). ${scan.membersMissingRole} member(s)` +
      `\nacross ${scan.callsWithUncoveredMembers.length} call(s) do NOT hold \`${CALL_MEMBER_ROLE}\`.` +
      formatAffectedCallsSuffix(scan.callsWithUncoveredMembers) +
      `\n\nBackfill the role first, then re-run:` +
      `\n  npx tsx scripts/stream/backfill-call-member-role.ts --apply\n`,
  );
  return false;
}

function computeRestoredGrants(
  existingGrants: Record<string, string[]>,
): Record<string, string[]> {
  const grants: Record<string, string[]> = { ...existingGrants };
  for (const role of JOIN_REVOKED_ROLES) {
    const roleGrants = grants[role];
    if (roleGrants && !roleGrants.includes(JOIN_CALL)) {
      grants[role] = [...roleGrants, JOIN_CALL];
    }
  }
  const restoreMember = grants[CALL_MEMBER_ROLE];
  if (restoreMember && !restoreMember.includes(END_CALL)) {
    grants[CALL_MEMBER_ROLE] = [...restoreMember, END_CALL];
  }
  return grants;
}

function computeUpdatedGrants(
  existingGrants: Record<string, string[]>,
  restore: boolean,
): Record<string, string[]> {
  return restore
    ? computeRestoredGrants(existingGrants)
    : intendedDefaultCallTypeGrants(existingGrants);
}

function logGrantChanges(
  existingGrants: Record<string, string[]>,
  grants: Record<string, string[]>,
): void {
  console.log(`Call type: ${STREAM_CALL_TYPE}`);
  for (const role of [...JOIN_REVOKED_ROLES, CALL_MEMBER_ROLE, "admin"]) {
    const had = (existingGrants[role] ?? []).includes(JOIN_CALL);
    const now = (grants[role] ?? []).includes(JOIN_CALL);
    const suffix = grants[role] ? "" : "   (role absent on this call type)";
    console.log(`  ${role.padEnd(12)} join-call: ${had} → ${now}${suffix}`);
  }
  for (const role of RECORDING_REVOKED_ROLES) {
    const allPerms = new Set([
      ...(existingGrants[role] ?? []),
      ...(grants[role] ?? []),
    ]);
    for (const perm of allPerms) {
      if (perm === JOIN_CALL) continue;
      const had = (existingGrants[role] ?? []).includes(perm);
      const now = (grants[role] ?? []).includes(perm);
      if (had === now) continue;
      console.log(`  ${role.padEnd(12)} ${perm.padEnd(28)}: ${had} → ${now}`);
    }
  }
}

function verifyGrantsAfterWrite(
  verifyGrants: Record<string, string[]>,
  desiredGrants: Record<string, string[]>,
  restore: boolean,
): boolean {
  const memberPostWrite = verifyGrants[CALL_MEMBER_ROLE] ?? [];
  if (!restore && !memberPostWrite.includes(JOIN_CALL)) {
    console.error(
      `\n🚨 ${CALL_MEMBER_ROLE} does NOT hold ${JOIN_CALL} on Stream after this write.`,
    );
    return false;
  }

  if (!restore && memberPostWrite.some((g) => isRevokedClientPermission(g))) {
    console.error(
      `\n🚨 ${CALL_MEMBER_ROLE} still holds a revoked control or billable permission on Stream after this write.`,
    );
    return false;
  }

  // Every revocation must have landed: no role may read back a grant this write removed.
  if (!restore) {
    const leftover = Object.keys(desiredGrants).flatMap((role) => {
      const wanted = new Set(desiredGrants[role]);
      return (verifyGrants[role] ?? [])
        .filter((g) => !wanted.has(g))
        .map((g) => `${role}:${g}`);
    });
    if (leftover.length > 0) {
      console.error(
        `\n🚨 Stream still holds grants this write removed: ${leftover.join(", ")}`,
      );
      return false;
    }
  }

  if (
    restore &&
    (desiredGrants[CALL_MEMBER_ROLE] ?? []).includes(END_CALL) &&
    !memberPostWrite.includes(END_CALL)
  ) {
    console.error(
      `\n🚨 ${CALL_MEMBER_ROLE} still lacks ${END_CALL} on Stream after the rollback.`,
    );
    return false;
  }

  return true;
}

function verifySettingsUnchanged(
  existing: { settings: unknown; notification_settings: unknown },
  verify: { settings: unknown; notification_settings: unknown },
): boolean {
  const settingsUnchanged =
    canonical(verify.settings) === canonical(existing.settings);
  const notificationsUnchanged =
    canonical(verify.notification_settings) ===
    canonical(existing.notification_settings);
  if (settingsUnchanged && notificationsUnchanged) return true;

  const preImagePath = join(
    tmpdir(),
    `stream-call-type-${STREAM_CALL_TYPE}-preimage.json`,
  );
  const preImage = JSON.stringify(
    {
      callType: STREAM_CALL_TYPE,
      settings: existing.settings,
      notification_settings: existing.notification_settings,
    },
    null,
    2,
  );
  try {
    writeFileSync(preImagePath, preImage);
  } catch (err) {
    console.error(
      `(could not write the pre-image to ${preImagePath}:`,
      err,
      ")",
    );
    console.error(preImage);
  }

  console.error(
    `\n⚠️  updateCallType CHANGED configuration it was not given.` +
      `\n   Restore from: ${preImagePath}\n`,
  );
  return false;
}

export async function ensureCallTypeGrants(
  opts: EnsureCallTypeGrantsOptions,
): Promise<number> {
  if (!requireDeployConfirmation(opts)) return 1;

  if (!isStreamConfigured()) {
    console.error(
      "Stream is not configured — set STREAM_API_KEY and STREAM_API_SECRET",
    );
    return 1;
  }

  const client = getStreamVideoClient();

  if (!(await requireSomeoneHoldsMemberRole(client, opts))) return 1;
  const existing = await client.video.getCallType({ name: STREAM_CALL_TYPE });

  const before = JSON.stringify(existing.grants, null, 2);
  const grants = computeUpdatedGrants(existing.grants, opts.restore);
  const after = JSON.stringify(grants, null, 2);

  if (before === after) {
    console.log(
      `✅ call type "${STREAM_CALL_TYPE}" already has the desired grants — no change`,
    );
    return 0;
  }

  logGrantChanges(existing.grants, grants);

  if (!opts.apply) {
    console.log("\n(dry run — re-run with --apply to write this to Stream)");
    return 0;
  }

  await client.video.updateCallType({ name: STREAM_CALL_TYPE, grants });
  const verify = await client.video.getCallType({ name: STREAM_CALL_TYPE });

  if (!verifyGrantsAfterWrite(verify.grants, grants, opts.restore)) return 1;
  if (!verifySettingsUnchanged(existing, verify)) return 1;

  console.log(
    `\n✅ applied — settings and notification_settings verified unchanged.`,
  );
  return 0;
}

if (require.main === module) {
  ensureCallTypeGrants(parseArgs(process.argv.slice(2)))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      console.error("ensure-call-type-grants failed:", err);
      process.exitCode = 1;
    });
}
