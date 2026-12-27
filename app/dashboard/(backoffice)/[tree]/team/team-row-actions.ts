/**
 * What an admin can do about one colleague. Every one takes a reason, so the
 * page drives them all through one dialog.
 */

import { z } from "zod";

/** The body of GET /api/admin/team/members. */
export const teamRosterSchema = z.object({
  members: z.array(
    z.object({
      id: z.string(),
      name: z.string().nullable(),
      email: z.string(),
      role: z.enum(["STAFF", "ADMIN"]),
      banned: z.boolean().nullable(),
      twoFactorEnabled: z.boolean(),
      lastActiveAt: z.string().nullable(),
      /** Cases assigned to the member that are not resolved or closed. */
      openCases: z.number().int().nonnegative(),
      /** Audit rows since `actionsSince`; null when the viewer may not read them. */
      recentActions: z.number().int().nonnegative().nullable(),
    }),
  ),
  /** The India day (`YYYY-MM-DD`) the action counts start from. */
  actionsSince: z.string(),
});
export type MemberRow = z.infer<typeof teamRosterSchema>["members"][number];

export type RowAction =
  | "setup-link"
  | "make-admin"
  | "make-staff"
  | "suspend"
  | "reactivate"
  | "reset-2fa";

interface RowActionSpec {
  label: string;
  description: string;
  done: string;
  /** Appended to /api/admin/team/members/{id}. */
  path: string;
  method: "POST" | "PATCH" | "DELETE";
  body?: Record<string, string>;
  destructive?: boolean;
  /** The role the step gives, for a dialog that shows it beside the one they have. */
  toRole?: MemberRow["role"];
}

export const ROW_ACTIONS: Record<RowAction, RowActionSpec> = {
  "setup-link": {
    label: "Send the setup link again",
    description:
      "They get an email to choose a password. The link works for 30 minutes.",
    done: "Setup link sent",
    path: "/setup-link",
    method: "POST",
  },
  "make-admin": {
    label: "Make them an admin",
    description:
      "They can then do everything: refunds of any size, payouts, accounts, settings and this team.",
    done: "They are an admin now",
    path: "",
    method: "PATCH",
    body: { action: "change-role", role: "ADMIN" },
    toRole: "ADMIN",
  },
  "make-staff": {
    label: "Make them staff",
    description:
      "They keep answering people, seeing the money and refunding small amounts. Payouts, larger refunds, accounts and settings are closed to them from now on. Something already under way may still finish.",
    done: "They are staff now",
    path: "",
    method: "PATCH",
    body: { action: "change-role", role: "STAFF" },
    toRole: "STAFF",
  },
  suspend: {
    label: "Suspend",
    description:
      "They are signed out everywhere, and can’t sign in until the time is over or you let them back.",
    done: "Suspended",
    path: "",
    method: "PATCH",
    body: { action: "suspend" },
    destructive: true,
  },
  reactivate: {
    label: "Let them back",
    description:
      "They can sign in again with their password and their code app.",
    done: "They can sign in again",
    path: "",
    method: "PATCH",
    body: { action: "reactivate" },
  },
  "reset-2fa": {
    label: "Reset two-step sign-in",
    description:
      "Their code app, backup codes and password stop working, and they are signed out everywhere. They get an email to start again. Make sure it is really them who asked.",
    done: "Two-step sign-in is reset",
    path: "/two-factor",
    method: "DELETE",
    destructive: true,
  },
};

/**
 * The doors that apply to a row. A setup link only until 2FA is enrolled
 * (after that it is just a password reset). Nobody is offered another role, a
 * suspension or a 2FA reset for themselves: the API refuses each.
 */
export function actionsFor(row: MemberRow, viewerId: string): RowAction[] {
  const actions: RowAction[] = [];
  if (!row.twoFactorEnabled && !row.banned) actions.push("setup-link");
  if (row.id !== viewerId) {
    actions.push(
      row.role === "ADMIN" ? "make-staff" : "make-admin",
      row.banned ? "reactivate" : "suspend",
    );
  }
  if (row.twoFactorEnabled && row.id !== viewerId) actions.push("reset-2fa");
  return actions;
}
