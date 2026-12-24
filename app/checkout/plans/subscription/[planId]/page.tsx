"use client";

import { use } from "react";

import { useMentorshipCheckout } from "../../adapters/use-mentorship-checkout";
import { PlanCheckoutShell } from "../../components/PlanCheckoutShell";

type PageProps = {
  params: Promise<{ planId: string }>;
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
};

export default function MentorshipCheckoutPage({
  params,
  searchParams,
}: Readonly<PageProps>) {
  const { planId } = use(params);
  const resolvedSearchParams = use(searchParams);
  return (
    <PlanCheckoutShell
      useAdapter={useMentorshipCheckout}
      planId={planId}
      searchParams={resolvedSearchParams}
    />
  );
}
