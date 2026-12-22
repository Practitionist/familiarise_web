/**
 * Brings the `default` call type to the contract (`lib/stream/control-plane-contract.ts`):
 * it creates a missing custom call role, then writes the grants. The full run stores
 * exactly `intendedDefaultCallTypeGrants`, so it also removes every grant the contract
 * does not list, including the creator's `-owner` mute and pin: run it only once the
 * join route writes `host` and `viewer` and no call a person created is still open.
 * `--additive` creates the roles and adds the missing grants, and removes nothing.
 * Every write saves a recovery snapshot first and then checks the whole grant map and
 * the settings against what it meant to store.
 *
 *   npx tsx scripts/stream/ensure-call-type-grants.ts --additive
 *   npx tsx scripts/stream/ensure-call-type-grants.ts --apply --additive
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
import { openCallMembersCanJoin } from "../backfill/backfill-call-member-role";
import {
  CUSTOM_CALL_ROLES,
  END_CALL,
  JOIN_CALL,
  NON_MEMBER_CALL_ROLES,
  READ_CALL,
  additiveDefaultCallTypeGrants,
  grantDifferences,
  intendedDefaultCallTypeGrants,
} from "../../lib/stream/control-plane-contract";

export interface EnsureCallTypeGrantsOptions {
  apply: boolean;
  /** Create roles and add grants only; `restore` wins when both are set. */
  additive?: boolean;
  restore: boolean;
  deployConfirmed: boolean;
}

function parseArgs(argv: string[]): EnsureCallTypeGrantsOptions {
  return {
    apply: argv.includes("--apply"),
    additive: argv.includes("--additive"),
    restore: argv.includes("--restore-user-join"),
    deployConfirmed:
      argv.includes("--routes-are-deployed") ||
      argv.includes("--join-route-is-deployed") ||
      argv.includes("--confirm-join-route-deployed"),
  };
}

/** A run that removes no grant can lock nobody out, so it needs neither pre-flight check. */
function onlyAdds(opts: EnsureCallTypeGrantsOptions): boolean {
  return opts.restore || opts.additive === true;
}

function requireDeployConfirmation(opts: EnsureCallTypeGrantsOptions): boolean {
  if (!opts.apply || onlyAdds(opts) || opts.deployConfirmed) return true;

  console.error(
    "\n🛑 Refusing to apply.\n" +
      "\nThis write depends on POST /api/meetings/[meetingId]/join and POST /api/meetings/[meetingId]/end serving production traffic, and on the join route giving hosts `host` and group learners `viewer`: a call created by a person loses its creator's Mute all.\n" +
      "\nTo add the missing roles and grants without removing any:\n" +
      "  npx tsx scripts/stream/ensure-call-type-grants.ts --apply --additive\n" +
      "\nDeploy first. Confirm the routes are live. Then re-run with:\n" +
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

async function requireMembersCanJoin(
  client: ReturnType<typeof getStreamVideoClient>,
  opts: EnsureCallTypeGrantsOptions,
): Promise<boolean> {
  if (!opts.apply || onlyAdds(opts)) return true;

  let scan: Awaited<ReturnType<typeof openCallMembersCanJoin>>;
  try {
    scan = await openCallMembersCanJoin(client, {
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

  if (scan.allCanJoin) return true;

  console.error(
    `\n🛑 Refusing to apply.\n` +
      `\nScanned ${scan.callsScanned} open call(s). ${scan.membersMissingRole} member(s)` +
      `\nacross ${scan.callsWithUncoveredMembers.length} call(s) do NOT hold a role that can join.` +
      formatAffectedCallsSuffix(scan.callsWithUncoveredMembers) +
      `\n\nBackfill the role first, then re-run:` +
      `\n  npx tsx scripts/backfill/backfill-call-member-role.ts --apply\n`,
  );
  return false;
}

function computeRestoredGrants(
  existingGrants: Record<string, string[]>,
): Record<string, string[]> {
  const grants: Record<string, string[]> = { ...existingGrants };
  // The client reads the call before it joins, so a rollback hands back both.
  for (const role of NON_MEMBER_CALL_ROLES) {
    const roleGrants = grants[role];
    if (roleGrants) {
      grants[role] = [
        ...roleGrants,
        ...[READ_CALL, JOIN_CALL].filter((g) => !roleGrants.includes(g)),
      ];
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
  opts: EnsureCallTypeGrantsOptions,
): Record<string, string[]> {
  if (opts.restore) return computeRestoredGrants(existingGrants);
  return opts.additive
    ? additiveDefaultCallTypeGrants(existingGrants)
    : intendedDefaultCallTypeGrants(existingGrants);
}

/** Stream rejects a grant written for a custom role that does not exist, so roles come first. */
async function missingCustomRoles(
  client: ReturnType<typeof getStreamVideoClient>,
  opts: EnsureCallTypeGrantsOptions,
): Promise<string[]> {
  if (opts.restore) return [];
  const { roles } = await client.listRoles();
  const existing = new Set(roles.map((r) => r.name));
  return CUSTOM_CALL_ROLES.filter((role) => !existing.has(role));
}

function logChanges(missingRoles: string[], grantChanges: string[]): void {
  console.log(`Call type: ${STREAM_CALL_TYPE}`);
  for (const role of missingRoles) console.log(`  create role ${role}`);
  for (const change of grantChanges) {
    const [role, perm] = change.split(":");
    console.log(
      perm.startsWith("-")
        ? `  grant  ${role}:${perm.slice(1)}`
        : `  revoke ${role}:${perm}`,
    );
  }
}

/** Passes only when every role Stream reads back holds exactly the grants written. */
function verifyGrantsAfterWrite(
  verifyGrants: Record<string, string[]>,
  desiredGrants: Record<string, string[]>,
): boolean {
  const mismatches = grantDifferences(verifyGrants, desiredGrants);
  if (mismatches.length === 0) return true;
  console.error(
    `\n🚨 Stream's grants differ from what this run wrote ` +
      `(role:perm is extra, role:-perm is missing): ${mismatches.join(", ")}`,
  );
  return false;
}

interface CallTypeConfig {
  grants: Record<string, string[]>;
  settings: unknown;
  notification_settings: unknown;
}

/** The pre-write config, saved before every write so any failed check can be undone. */
function saveRecoverySnapshot(existing: CallTypeConfig): string {
  const path = join(
    tmpdir(),
    `stream-call-type-${STREAM_CALL_TYPE}-preimage.json`,
  );
  const snapshot = JSON.stringify(
    {
      callType: STREAM_CALL_TYPE,
      grants: existing.grants,
      settings: existing.settings,
      notification_settings: existing.notification_settings,
    },
    null,
    2,
  );
  try {
    writeFileSync(path, snapshot);
  } catch (err) {
    console.error(`(could not write the snapshot to ${path}:`, err, ")");
    console.error(snapshot);
  }
  return path;
}

function verifySettingsUnchanged(
  existing: CallTypeConfig,
  verify: CallTypeConfig,
): boolean {
  const settingsUnchanged =
    canonical(verify.settings) === canonical(existing.settings);
  const notificationsUnchanged =
    canonical(verify.notification_settings) ===
    canonical(existing.notification_settings);
  if (settingsUnchanged && notificationsUnchanged) return true;
  console.error(`\n⚠️  updateCallType CHANGED configuration it was not given.`);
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

  if (!(await requireMembersCanJoin(client, opts))) return 1;
  const existing = await client.video.getCallType({ name: STREAM_CALL_TYPE });

  const missingRoles = await missingCustomRoles(client, opts);
  const grants = computeUpdatedGrants(existing.grants, opts);
  const grantChanges = grantDifferences(existing.grants, grants);

  if (missingRoles.length === 0 && grantChanges.length === 0) {
    console.log(
      `✅ call type "${STREAM_CALL_TYPE}" already has the desired roles and grants — no change`,
    );
    return 0;
  }

  logChanges(missingRoles, grantChanges);

  if (!opts.apply) {
    console.log("\n(dry run — re-run with --apply to write this to Stream)");
    return 0;
  }

  const snapshotPath = saveRecoverySnapshot(existing);
  for (const name of missingRoles) await client.createRole({ name });
  await client.video.updateCallType({ name: STREAM_CALL_TYPE, grants });
  const verify = await client.video.getCallType({ name: STREAM_CALL_TYPE });

  const grantsOk = verifyGrantsAfterWrite(verify.grants, grants);
  const settingsOk = verifySettingsUnchanged(existing, verify);
  if (!grantsOk || !settingsOk) {
    console.error(`   Restore from: ${snapshotPath}\n`);
    return 1;
  }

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
