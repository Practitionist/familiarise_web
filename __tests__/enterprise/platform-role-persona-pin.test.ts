/**
 * @jest-environment node
 */

/**
 * A persona is a profile row (`personasOf()` in lib/auth/personas.ts), never a
 * platform-role value: no code compares a user's role with CONSULTANT or
 * LEARNER. The allowlist is the onboarding body and the role writers, which
 * move with the cutover schema change; event roles (participant, initiator,
 * uploader) and membership roles are other axes and are not matched.
 */

import { readdirSync, readFileSync, statSync } from "fs";
import { join, relative } from "path";

const ROOTS = ["app", "lib", "components", "hooks", "utils", "actions"];

/** Files that still read or write a persona role value, with the reason. */
const ALLOWLIST: Record<string, string> = {
  "utils/onboarding.ts": "the onboarding body discriminates on the role",
  "utils/onboarding-draft.ts": "the saved draft carries the body's role",
  "utils/onboarding-server.ts":
    "the onboarding writers and addConsultantIdentity's LEARNER flip",
  "app/form/onboarding/components/PersonalInfoAndRoleForm.tsx":
    "the wizard's role picker",
  "utils/onboarding-shared.ts":
    "isFullyOnboarded: invite-gate members finish with no profile, so its rule waits for the owner's call",
};

const PERSONA = String.raw`["'](?:CONSULTANT|LEARNER)["']`;
const USER_ROLE = String.raw`\b(?:user|viewer|userDetails|current|existing|account|targetUser|session\??\.user)\??\.role`;
const ROLE_VAR = String.raw`\b(?:appRole|userRole|platformRole|viewerRole)`;

const PERSONA_READS: RegExp[] = [
  /\b(?:PlatformRole|UserRole)\.(?:CONSULTANT|LEARNER)\b/,
  new RegExp(`(?:${USER_ROLE}|${ROLE_VAR})\\s*[!=]==?\\s*${PERSONA}`),
  new RegExp(`${PERSONA}\\s*[!=]==?\\s*(?:${USER_ROLE}|${ROLE_VAR})\\b`),
  /\.role\.toLowerCase\(\)/,
];

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      return name === "node_modules" || name === "__tests__"
        ? []
        : sourceFiles(path);
    }
    return /\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name)
      ? [path]
      : [];
  });
}

function withoutComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
}

function personaReads(source: string): string[] {
  return withoutComments(source)
    .split("\n")
    .filter((line) => PERSONA_READS.some((re) => re.test(line)))
    .map((line) => line.trim());
}

const offenders = new Map<string, string[]>();
for (const root of ROOTS) {
  for (const path of sourceFiles(join(process.cwd(), root))) {
    const hits = personaReads(readFileSync(path, "utf8"));
    if (hits.length > 0) offenders.set(relative(process.cwd(), path), hits);
  }
}

describe("no code reads a persona from the platform role", () => {
  it("matches the shapes it is meant to catch", () => {
    for (const line of [
      'if (session.user.role === "CONSULTANT") {',
      "const ok = user?.role !== PlatformRole.LEARNER;",
      'return "LEARNER" === viewer.role;',
      'const isExpert = appRole === "CONSULTANT";',
      '["consultant", "staff"].includes(session.user.role.toLowerCase())',
    ]) {
      expect(personaReads(line)).toEqual([line]);
    }
    for (const line of [
      'if (p.role === "LEARNER") {}',
      'open.initiatorRole === "CONSULTANT"',
      'if (membership.role !== "LEARNER") {}',
      '// session.user.role === "CONSULTANT" used to be here',
    ]) {
      expect(personaReads(line)).toEqual([]);
    }
  });

  it("finds no persona read outside the allowlist", () => {
    const unexpected = [...offenders].filter(([file]) => !(file in ALLOWLIST));
    expect(Object.fromEntries(unexpected)).toEqual({});
  });

  it("keeps no stale allowlist entry", () => {
    const stale = Object.keys(ALLOWLIST).filter((file) => !offenders.has(file));
    expect(stale).toEqual([]);
  });
});
