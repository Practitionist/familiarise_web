/**
 * Collaborator types shared across services
 */

export interface RevenueSplit {
  expertProfileId: string | null;
  organizationId?: string | null;
  share: number;
  role: string;
}
