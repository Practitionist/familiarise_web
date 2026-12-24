import type { getExpertDetail } from "@/lib/data/expert-detail";

// Inferred from the lib/data fetcher so plan prices stay number — the raw
// Prisma payload (TExpertDetailData) re-introduces bigint money (#780)
export type ExpertDetailData = NonNullable<
  Awaited<ReturnType<typeof getExpertDetail>>
>;
