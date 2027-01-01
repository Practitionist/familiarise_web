import type {
  Prisma,
  Class as PrismaClass,
  Appointment as PrismaAppointment,
  AppointmentOccurrence as PrismaAppointmentOccurrence,
} from "@prisma/client";
import type { ICollaboratorInfo } from "../../types";
import type { PlanContent } from "../../components/PlanSections";
import type { ExpertPublicScalars } from "@/lib/data/expert-public";

type TClassSessionWithSchedule = PrismaClass & {
  // #1554 — one wrapper per class, N occurrences.
  appointment:
    | (PrismaAppointment & {
        occurrences: PrismaAppointmentOccurrence[];
        // Seats taken, host excluded; the payload never says who holds them.
        _count: { participants: number };
      })
    | null;
};

export type TClassPlanDetailsData = Omit<
  Prisma.ClassPlanGetPayload<{
    include: {
      expertProfile: {
        select: ExpertPublicScalars & {
          user: { select: { id: true; name: true; image: true } };
          domain: true;
          subDomains: true;
          tags: true;
        };
      };
      topics: true;
      classContents: true;
      faqs: true;
    };
  }>,
  "classes" | "pricePaise" | "certificateProvided"
> & {
  // pricePaise is number at runtime via the extended client
  pricePaise: number;
  classes: TClassSessionWithSchedule[];
  type: "class";
  imageUrl: string;
  collaborators?: ICollaboratorInfo[];
  /** Names and types only, for the "Files included" card. */
  materials?: PlanContent["materials"];
};
