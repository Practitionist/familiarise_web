/** The user's personal plans. A material tagged with an organisation keeps its whole plan, folders included. */
export function personalPlanOf(userId: string) {
  return {
    expertProfile: { userId },
    organizationId: null,
    materials: { none: { organizationId: { not: null } } },
  };
}
