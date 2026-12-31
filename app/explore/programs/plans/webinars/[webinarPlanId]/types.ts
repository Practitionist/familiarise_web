import type { Prisma } from "@prisma/client";
import type { ICollaboratorInfo } from "../../types";
import type { PlanContent } from "../../components/PlanSections";
import type { ExpertPublicScalars } from "@/lib/data/expert-public";

// pricePaise is number at runtime via the extended client
// expertProfile is projected to the public allowlist (no statutory PII).
export type TWebinarPlanData = Omit<
  Prisma.WebinarPlanGetPayload<{
    include: {
      expertProfile: {
        select: ExpertPublicScalars & {
          user: {
            select: { id: true; name: true; image: true };
          };
          domain: true;
          subDomains: true;
          tags: true;
        };
      };
      topics: true;
      faqs: true;
      webinars: {
        include: {
          appointment: {
            include: {
              occurrences: true;
              _count: { select: { participants: true } };
            };
          };
        };
      };
    };
  }>,
  "pricePaise" | "certificateProvided"
> & {
  pricePaise: number;
  collaborators?: ICollaboratorInfo[];
  /** Names and types only, for the "Files included" card. */
  materials?: PlanContent["materials"];
};

export type TSessionStatus =
  "Upcoming" | "Happening Now" | "Completed" | "To be announced";
