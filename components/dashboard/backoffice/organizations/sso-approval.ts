import { callOpsDoor } from "@/components/dashboard/backoffice/money/ops-door";

/**
 * Approves or revokes one of an organisation's SSO providers. The route asks
 * for a fresh sign-in, re-checks the DNS claim and writes the audit row.
 */
export function setSsoApproval(input: {
  orgId: string;
  providerId: string;
  approve: boolean;
  reason: string;
}) {
  return callOpsDoor(
    `/api/admin/organizations/${input.orgId}/sso-providers/${encodeURIComponent(input.providerId)}/approval`,
    { approve: input.approve, reason: input.reason },
  );
}
