/** What the Members pages read and write, parsed. */
import { z } from "zod";

import {
  ApiResponseError,
  errorMessageFromBody,
  parseJsonResponse,
  validateOutboundPayload,
} from "@/lib/fetch-helpers";
import { fetchWithIdentity } from "@/lib/auth/identity-header";
import { humanizeOrgError } from "@/lib/labels/org-errors";
import { MemberRoleSchema, PersonaSchema } from "@/lib/labels/org-labels";
import {
  MemberRowSchema,
  MembersListResponseSchema,
  UpdateMemberPayloadSchema,
  type MembersListQuery,
  type MembersListResult,
} from "@/schemas/organizations";

export async function fetchMembers(
  orgId: string,
  query: MembersListQuery,
): Promise<MembersListResult> {
  const sp = new URLSearchParams({
    sort: query.sort,
    dir: query.dir,
    page: String(query.page),
    perPage: String(query.perPage),
  });
  if (query.q) sp.set("q", query.q);
  if (query.role) sp.set("role", query.role.join(","));
  if (query.persona) sp.set("persona", query.persona.join(","));
  if (query.status) sp.set("status", query.status.join(","));
  if (query.departmentLabel) sp.set("departmentLabel", query.departmentLabel);
  const res = await fetch(
    `/api/organizations/${orgId}/members?${sp.toString()}`,
  );
  const parsed = await parseJsonResponse(
    res,
    MembersListResponseSchema,
    "We couldn't load members. Please try again.",
  );
  return {
    members: parsed.data,
    total: parsed.meta?.total ?? parsed.data.length,
    counts: parsed.counts ?? {},
    personaCounts: parsed.personaCounts ?? {},
    departments: parsed.departments ?? [],
  };
}

const place = z.object({
  assignmentId: z.string(),
  programId: z.string(),
  name: z.string(),
  periodEnd: z.string(),
  unit: z.enum(["RUPEES", "SESSIONS"]),
  total: z.number().nullable(),
  included: z.number(),
  extra: z.number(),
});

const detail = z.object({
  membership: MemberRowSchema.extend({
    role: MemberRoleSchema,
    persona: PersonaSchema.nullable(),
  }),
  /** Sent only to a role that reads every program. */
  programs: z.array(place).optional(),
});
export type MemberDetail = z.output<typeof detail>;

export const memberKey = (orgId: string, memberId: string) =>
  ["org-members", orgId, "one", memberId] as const;

export async function fetchMember(
  orgId: string,
  memberId: string,
): Promise<MemberDetail> {
  const res = await fetch(`/api/organizations/${orgId}/members/${memberId}`);
  return parseJsonResponse(
    res,
    detail,
    "We couldn't load this person. Please try again.",
  );
}

export type MemberChange = z.input<typeof UpdateMemberPayloadSchema>;

export async function updateMember(
  orgId: string,
  memberId: string,
  change: MemberChange,
): Promise<void> {
  const res = await fetchWithIdentity(
    `/api/organizations/${orgId}/members/${memberId}`,
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(
        validateOutboundPayload(UpdateMemberPayloadSchema, change),
      ),
    },
  );
  if (res.ok) return;
  const body: unknown = await res.json().catch(() => null);
  throw new ApiResponseError(
    humanizeOrgError(
      errorMessageFromBody(
        body,
        "That wasn't saved. Refresh the page and try again.",
      ),
    ),
    { status: res.status, fromServerBody: true, body },
  );
}
