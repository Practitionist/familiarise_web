import type {
  Prisma,
  Class as PrismaClass,
  Appointment as PrismaAppointment,
  AppointmentOccurrence as PrismaAppointmentOccurrence,
} from "@prisma/client";
import type { ICollaboratorInfo } from "../../types";
import type { PlanFileIncluded } from "../../components/PlanDetailBody";
import type { ConsultantPublicScalars } from "@/lib/data/consultant-public";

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
      consultantProfile: {
        select: ConsultantPublicScalars & {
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
  "classes" | "pricePaise"
> & {
  // pricePaise is number at runtime via the extended client
  pricePaise: number;
  classes: TClassSessionWithSchedule[];
  type: "class";
  imageUrl: string;
  collaborators?: ICollaboratorInfo[];
  /** Names and types only, for the "Files included" card. */
  materials?: PlanFileIncluded[];
};
