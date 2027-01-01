import type { Metadata } from "next";
import { Suspense } from "react";

import { PALETTES } from "@/components/marketing/palettes";
import { Shell } from "@/components/marketing/Shell";

import { HelpFront, HelpFrontView } from "../_components/HelpFront";
import { StillStuck } from "../_components/StillStuck";

export const revalidate = 3600;

export const metadata: Metadata = {
  alternates: { canonical: "/support" },
  title: "Help Center | Familiarise",
  description:
    "Find answers about booking, payments, refunds, video sessions, payouts, and organisations on Familiarise.",
};

export default function SupportIndexPage() {
  return (
    <Shell palette={PALETTES.petrol}>
      {/* The fallback is the whole list, so the prerendered page links every guide. */}
      <Suspense fallback={<HelpFrontView value="" />}>
        <HelpFront />
      </Suspense>
      <StillStuck />
    </Shell>
  );
}
