/**
 * @vitest-environment node
 */

/**
 * Every write a staff member or an admin can make leaves an `OpsActionLog` row.
 * This walks each write route and server action from its handler through the
 * functions it calls: one a back-office role may use must reach `withOpsAction`
 * or `recordOpsAction` (`lib/backoffice/shared-route-log.ts` for a route owners
 * also use), or be listed in UNLOGGED with a reason.
 */

import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";

import ts from "typescript";
import { describe, expect, it } from "vitest";

const ROOT = path.join(__dirname, "..", "..");
const WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

const LOG_WRITERS = ["withOpsAction", "recordOpsAction"];

/** A handler that names one of these answers a back-office role differently from anyone else. */
const OPERATOR_GATES = [
  "requireBackofficeSurface",
  "hasBackofficePermission",
  "isPrivileged",
  "isBackofficeRole",
  "authorizeEventAccess",
  "authorizeAppointment",
  "resolveEventHostActor",
  "resolveOperatorRecordingAccess",
  '"ADMIN"',
  '"STAFF"',
];

/** How many files a handler's own work may be away from its route. */
const MAX_HOPS = 2;

/** Shared checks that turn a back-office role away, so what they compare admits nobody. The walk does not enter them. */
const REFUSES_OPERATORS = [
  "lib/profiles/backoffice-persona.ts",
  "lib/digital-products/creator.ts",
  "lib/booking/class-session-route.ts",
  "lib/booking/class-move-route.ts",
  "lib/mobile/v1/door.ts",
];

const PARTY_ONLY =
  "Only a party to the booking may do this here; an operator who is not one is refused and uses the audited staff door.";
const SEAT_HISTORY =
  "The seat's BookingStatusHistory row names the operator and the reason, in the removal's own transaction.";
const CASE_HISTORY =
  "The case keeps its own history: a SupportCaseEvent or message row naming the operator, in the change's own transaction.";
const CASE_FILE =
  "The attachment row names its uploader and the time, and only the uploader may drop an unfinished one.";
const OWN_CASE = "The caller acts on their own support case, as anyone may.";
const EXPERT_ONLY =
  "Back-office accounts are refused: this is an expert's own.";
const READ_ONLY = "Checks times and writes nothing.";
const OWN_ACCOUNT = "The operator's own account.";
const STREAM_PROFILE =
  "Copies a person's saved name and picture to Stream; it decides nothing.";
const ROOM =
  "Opens the session's room for someone already allowed in; the booking does not change.";

/** Writes with no row of their own, each with its reason; one that starts to log, or goes away, leaves the list. */
const UNLOGGED: Record<string, string> = {
  "PATCH /api/bookings/consultations": PARTY_ONLY,
  "PATCH /api/bookings/consultations/[consultationId]": PARTY_ONLY,
  "PATCH /api/bookings/mentorships": PARTY_ONLY,
  "PATCH /api/bookings/mentorships/[mentorshipId]": PARTY_ONLY,
  "POST /api/appointments/[appointmentId]/cancel": PARTY_ONLY,
  "POST /api/appointments/[appointmentId]/reschedule": PARTY_ONLY,
  "POST /api/appointments/[appointmentId]/reschedule/respond": PARTY_ONLY,
  "POST /api/appointments/[appointmentId]/reschedule/withdraw": PARTY_ONLY,
  "POST /api/appointments/[appointmentId]/retime": PARTY_ONLY,
  "DELETE /api/trials/[trialId]": PARTY_ONLY,
  "POST /api/participants/class/[classId]/allow-back": PARTY_ONLY,
  "POST /api/participants/webinar/[webinarId]/allow-back": PARTY_ONLY,
  "PATCH /api/appointments/[appointmentId]":
    "Only the learner who asked may edit their request's notes.",
  "POST /api/appointments/[appointmentId]/feedback":
    "Only someone who attended may rate a session.",
  "PUT /api/user/reviews/[id]/reply":
    "Only the reviewed expert may write the reply.",
  "POST /api/bookings/consultations/[consultationId]/withdraw-approval":
    "The request's BookingStatusHistory row names the operator and the reason, in the withdrawal's own transaction.",
  "POST /api/participants/class/[classId]/remove": SEAT_HISTORY,
  "POST /api/participants/webinar/[webinarId]/remove": SEAT_HISTORY,
  "POST /api/meetings/[meetingId]/remove": SEAT_HISTORY,
  "POST /api/staff/support-inbox/batch": CASE_HISTORY,
  "POST /api/support/cases": CASE_HISTORY,
  "POST /api/support/cases/[caseId]/messages": CASE_HISTORY,
  "POST /api/support/tickets": CASE_HISTORY,
  "POST /api/support/cases/[caseId]/attachments": CASE_FILE,
  "PUT /api/support/cases/[caseId]/attachments": CASE_FILE,
  "DELETE /api/support/attachments/[attachmentId]": CASE_FILE,
  "POST /api/appointments/[appointmentId]/support": OWN_CASE,
  "POST /api/support/appeals": OWN_CASE,
  "POST /api/support/cases/[caseId]/csat": OWN_CASE,
  "POST /api/checkout":
    "Back-office accounts are refused: only a personal account buys.",
  "POST /api/expert/blog-submissions": EXPERT_ONLY,
  "POST /api/expert/blog-submissions/[submissionId]/resubmit": EXPERT_ONLY,
  "POST /api/expert/blog-submissions/files/commit": EXPERT_ONLY,
  "POST /api/expert/blog-submissions/files/upload-url": EXPERT_ONLY,
  "POST /api/verification/documents/commit": EXPERT_ONLY,
  "POST /api/verification/documents/upload-url": EXPERT_ONLY,
  "POST /api/verification/resubmit": EXPERT_ONLY,
  "POST /api/verification/submit": EXPERT_ONLY,
  "actions/forms/onboarding.action.ts#addExpertIdentityAction": EXPERT_ONLY,
  "actions/onboarding-draft.action.ts#saveOnboardingDraftAction": EXPERT_ONLY,
  "POST /api/bookings/classes/[classId]/validate": READ_ONLY,
  "POST /api/bookings/consultations/[consultationId]/validate": READ_ONLY,
  "POST /api/bookings/mentorships/[mentorshipId]/validate": READ_ONLY,
  "POST /api/bookings/webinars/[webinarId]/validate": READ_ONLY,
  "DELETE /api/user/[id]": OWN_ACCOUNT,
  "POST /api/user/consent": OWN_ACCOUNT,
  "POST /api/user/reauthenticate": OWN_ACCOUNT,
  "PUT /api/mobile/v1/onboarding/draft":
    "Back-office accounts are refused by requireMobileUser: this is a customer's own draft.",
  "POST /api/mobile/v1/onboarding/expert":
    "Back-office accounts are refused by requireMobileUser: a customer adds their own profile.",
  "POST /api/mobile/v1/auth/reset-password":
    "A back-office account is refused as a wrong code: it resets on the web.",
  "actions/stream/chat/user.action.ts#upsertUserToStream": STREAM_PROFILE,
  "actions/stream/chat/user.action.ts#upsertUsersToStream": STREAM_PROFILE,
  "actions/stream/meetings/meeting.action.ts#provisionAppointmentMeeting": ROOM,
  "POST /api/meetings/[meetingId]/join": ROOM,
  "POST /api/meetings/[meetingId]/reopen":
    "Only the session's host may reopen its room, and a back-office account hosts none.",
  "POST /api/cleanup/[job]":
    "The scheduler's door, behind its secret; an admin's run is logged where they start it.",
  "POST /api/organizations":
    "The creator becomes the owner, and an OrgAuditLog row names them in the same transaction.",
};

const repoPath = (file: string) =>
  path.relative(ROOT, file).split(path.sep).join("/");

interface Module {
  /** Top-level functions, classes and variables by name. */
  declarations: Map<string, ts.Node>;
  /** Local name to the file and name it comes from; only files of this repo. */
  imports: Map<string, { file: string; name: string }>;
  /** Exported name to the local or imported one behind it. */
  exports: Map<string, string>;
  isServerActions: boolean;
}

function resolveFile(from: string, specifier: string): string | null {
  const base = specifier.startsWith("@/")
    ? path.join(ROOT, specifier.slice(2))
    : specifier.startsWith(".")
      ? path.resolve(path.dirname(from), specifier)
      : null;
  if (!base) return null;
  return (
    [`${base}.ts`, `${base}.tsx`, path.join(base, "index.ts")].find((file) =>
      existsSync(file),
    ) ?? null
  );
}

const isExported = (node: ts.Statement) =>
  ts.canHaveModifiers(node) &&
  (ts.getModifiers(node) ?? []).some(
    (modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword,
  );

const modules = new Map<string, Module>();

function moduleOf(file: string): Module {
  const known = modules.get(file);
  if (known) return known;
  const source = ts.createSourceFile(
    file,
    readFileSync(file, "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
  const parsed: Module = {
    declarations: new Map(),
    imports: new Map(),
    exports: new Map(),
    isServerActions: /^\s*["']use server["']/.test(source.text),
  };
  const declare = (name: string, node: ts.Node, exported: boolean) => {
    parsed.declarations.set(name, node);
    if (exported) parsed.exports.set(name, name);
  };
  for (const statement of source.statements) {
    if (
      (ts.isFunctionDeclaration(statement) ||
        ts.isClassDeclaration(statement)) &&
      statement.name
    ) {
      declare(statement.name.text, statement, isExported(statement));
    } else if (ts.isVariableStatement(statement)) {
      for (const variable of statement.declarationList.declarations) {
        if (ts.isIdentifier(variable.name)) {
          declare(variable.name.text, variable, isExported(statement));
        }
      }
    } else if (
      ts.isImportDeclaration(statement) &&
      ts.isStringLiteral(statement.moduleSpecifier)
    ) {
      const from = resolveFile(file, statement.moduleSpecifier.text);
      const named = statement.importClause?.namedBindings;
      if (from && named && ts.isNamedImports(named)) {
        for (const { name, propertyName } of named.elements) {
          parsed.imports.set(name.text, {
            file: from,
            name: (propertyName ?? name).text,
          });
        }
      }
    } else if (
      ts.isExportDeclaration(statement) &&
      statement.exportClause &&
      ts.isNamedExports(statement.exportClause)
    ) {
      const from =
        statement.moduleSpecifier &&
        ts.isStringLiteral(statement.moduleSpecifier)
          ? resolveFile(file, statement.moduleSpecifier.text)
          : null;
      for (const { name, propertyName } of statement.exportClause.elements) {
        const local = (propertyName ?? name).text;
        parsed.exports.set(name.text, local);
        if (from) parsed.imports.set(local, { file: from, name: local });
      }
    }
  }
  modules.set(file, parsed);
  return parsed;
}

/** A role in a query names who is told; a role in a comparison decides who may act. */
const isCompared = (node: ts.StringLiteral) =>
  ts.isBinaryExpression(node.parent) &&
  [
    ts.SyntaxKind.EqualsEqualsEqualsToken,
    ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ].includes(node.parent.operatorToken.kind);

/** Every identifier and quoted string the function uses, its callees' included, up to `MAX_HOPS` files away. */
function namesReachedFrom(file: string, entry: string): Set<string> {
  const names = new Set<string>();
  const seen = new Map<string, number>();
  const follow = (inFile: string, name: string, hopsLeft: number) => {
    const key = `${inFile}#${name}`;
    if ((seen.get(key) ?? -1) >= hopsLeft) return;
    seen.set(key, hopsLeft);
    const parsed = moduleOf(inFile);
    const local = parsed.exports.get(name) ?? name;
    const declaration = parsed.declarations.get(local);
    const imported = parsed.imports.get(local);
    if (declaration) visit(inFile, declaration, hopsLeft);
    else if (imported && hopsLeft > 0) {
      // How a session is checked says nothing about who the route is for.
      if (/^lib\/auth[-/.]/.test(repoPath(imported.file))) return;
      if (REFUSES_OPERATORS.includes(repoPath(imported.file))) return;
      follow(imported.file, imported.name, hopsLeft - 1);
    }
  };
  const visit = (inFile: string, node: ts.Node, hopsLeft: number): void => {
    if (ts.isTypeNode(node)) return;
    if (ts.isStringLiteral(node) && isCompared(node))
      names.add(`"${node.text}"`);
    if (ts.isIdentifier(node)) {
      names.add(node.text);
      const isMember =
        ts.isPropertyAccessExpression(node.parent) && node.parent.name === node;
      if (!isMember) follow(inFile, node.text, hopsLeft);
    }
    ts.forEachChild(node, (child) => visit(inFile, child, hopsLeft));
  };
  follow(file, entry, MAX_HOPS);
  return names;
}

const filesUnder = (dir: string, wanted: (file: string) => boolean) =>
  readdirSync(path.join(ROOT, dir), { recursive: true, encoding: "utf8" })
    .map((file) => path.join(ROOT, dir, file))
    .filter(wanted);

interface Write {
  key: string;
  isBackofficeOnly: boolean;
  names: Set<string>;
}

const routeWrites: Write[] = filesUnder(
  "app/api",
  (file) => path.basename(file) === "route.ts",
).flatMap((file) => {
  const route = repoPath(path.dirname(file)).replace(/^app/, "");
  return [...moduleOf(file).exports.keys()]
    .filter((name) => WRITE_METHODS.has(name))
    .map((method) => ({
      key: `${method} ${route}`,
      isBackofficeOnly: /^\/api\/(admin|staff)\//.test(route),
      names: namesReachedFrom(file, method),
    }));
});

const actionWrites: Write[] = ["actions", "app", "lib"]
  .flatMap((dir) => filesUnder(dir, (file) => /\.tsx?$/.test(file)))
  .filter((file) => moduleOf(file).isServerActions)
  .flatMap((file) =>
    [...moduleOf(file).exports.keys()].map((name) => ({
      key: `${repoPath(file)}#${name}`,
      isBackofficeOnly: false,
      names: namesReachedFrom(file, name),
    })),
  );

const reaches = (names: Set<string>, wanted: string[]) =>
  wanted.some((name) => names.has(name));

const operatorWrites = [...routeWrites, ...actionWrites].filter(
  ({ isBackofficeOnly, names }) =>
    isBackofficeOnly || reaches(names, OPERATOR_GATES),
);
const unlogged = operatorWrites
  .filter(({ names }) => !reaches(names, LOG_WRITERS))
  .map(({ key }) => key);

describe("back-office writes", () => {
  it("finds both kinds of write it guards, and tells a logged one from an unlogged one", () => {
    const keys = operatorWrites.map(({ key }) => key);
    expect(keys).toEqual(
      expect.arrayContaining([
        "POST /api/admin/refunds/issue",
        "PATCH /api/admin/tds",
        "PATCH /api/staff/feedbacks/[feedbackId]",
        "DELETE /api/announcements/[id]",
        "PATCH /api/bookings/classes/[classId]/recording-source",
        "actions/stream/chat/member.action.ts#addMemberToChannel",
      ]),
    );
    expect(unlogged).toContain("POST /api/staff/support-inbox/batch");
    expect(unlogged).not.toContain("DELETE /api/announcements/[id]");
  });

  it("each write a back-office role can make reaches the operator log, or says why not", () => {
    expect(
      unlogged.filter((key) => !(key in UNLOGGED)),
      "These change something for staff or admins and write no OpsActionLog row. Use withOpsAction, or recordOperatorChange on a route owners also use.",
    ).toEqual([]);
  });

  it("the list holds only writes that still leave no row", () => {
    expect(
      Object.keys(UNLOGGED).filter((key) => !unlogged.includes(key)),
    ).toEqual([]);
  });
});
