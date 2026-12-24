import prisma from "../../lib/prisma";
import { recomputeMenteesHelped } from "../../lib/profiles/mentees-helped";

/**
 * One pass over every expert, writing the derived
 * `ExpertProfile.learnersHelpedCount`.
 *
 * The column used to be seeded with a random integer, so this is the first
 * thing that ever made it mean anything: a seeded expert's public stat is
 * now the number of distinct people the seeded bookings actually delivered a
 * session to, which is a small number for a dev database and exactly right —
 * a big number here would be the faker value the change removed.
 *
 * Runs here rather than in 1a because it needs the bookings, which Phase 6
 * creates. It is per-consultant and best-effort: one expert's failure must
 * not abort a seed that has already built eight phases of data.
 */
export async function recomputeAllMenteesHelped(): Promise<void> {
  const experts = await prisma.expertProfile.findMany({
    select: { id: true },
  });
  let written = 0;
  let failed = 0;
  for (const expert of experts) {
    try {
      const total = await recomputeMenteesHelped(prisma, expert.id);
      if (total !== null) written += 1;
    } catch (error) {
      failed += 1;
      console.error(
        `  ⚠️ Mentees-helped recompute failed for ${expert.id}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
  console.log(
    `  Mentees helped: derived for ${written} consultant(s)${
      failed ? `, ${failed} failed` : ""
    }`,
  );
}
