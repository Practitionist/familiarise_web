"use client";

import Link from "next/link";

import { Button } from "@/components/ui/button";

import { CheckoutNotice } from "./CheckoutSplit";
import type { CheckoutProblem } from "./use-checkout-problem";

export function CheckoutProblemNotice({
  problem,
}: Readonly<{ problem: CheckoutProblem | null }>) {
  if (!problem) return null;
  const { action } = problem;
  return (
    <CheckoutNotice tone={problem.tone} role="alert" title={problem.title}>
      <p>{problem.description}</p>
      {action?.href && (
        <Link href={action.href} className="min-h-11 font-medium underline">
          {action.label}
        </Link>
      )}
      {action?.run && (
        <Button
          type="button"
          variant="outline"
          className="min-h-11 justify-self-start"
          onClick={action.run}
        >
          {action.label}
        </Button>
      )}
    </CheckoutNotice>
  );
}
