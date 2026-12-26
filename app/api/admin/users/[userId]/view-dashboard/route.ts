import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import {
  dashboardHomeHref,
  pathUnderDashboard,
  VIEW_DASHBOARD_ACTION,
  viewDashboardShape,
} from "@/lib/dashboard/dashboard-view";

/**
 * Records why an operator opens someone's personal dashboard and answers where
 * to go. The row is what lets them in: the dashboards' own guard
 * (lib/auth/personal-dashboard-access.ts) reads it for the next hour.
 */
export const POST = withOpsAction(
  "users.read",
  VIEW_DASHBOARD_ACTION,
  viewDashboardShape,
  {
    mode: "tx",
    run: async (tx, { params, body }) => {
      const user = await tx.user.findUnique({
        where: { id: params.userId },
        select: {
          id: true,
          expertProfile: { select: { id: true } },
          learnerProfile: { select: { id: true } },
        },
      });
      const profileId =
        body.facet === "expert"
          ? user?.expertProfile?.id
          : user?.learnerProfile?.id;
      if (!user || !profileId) {
        throw new OpsRefusal(
          "NO_SUCH_DASHBOARD",
          "This person has no dashboard of that kind.",
          404,
        );
      }
      return {
        // The guard matches the id as Postgres writes it, whatever case the address used.
        target: { kind: "User", id: user.id },
        after: { facet: body.facet, profileId },
        response: {
          href:
            pathUnderDashboard(body.returnTo, body.facet, profileId) ??
            dashboardHomeHref(body.facet, profileId),
        },
      };
    },
  },
);
