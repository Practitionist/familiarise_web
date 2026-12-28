"use client";

import type { ReactNode } from "react";
import {
  SECONDARY_BUTTON,
  STEP_BUTTON,
  StepActions,
} from "@/components/onboarding/parts";
import { Button } from "@/components/ui/button";
import { cn } from "@/utils/tailwind";

/** A step's Back and main button, drawn as onboarding or as the dashboard draws them. */
export function StepButtons({
  embedded,
  onBack,
  backDisabled,
  onClick,
  disabled,
  label,
  skip,
}: Readonly<{
  embedded: boolean;
  onBack?: () => void;
  backDisabled?: boolean;
  /** Without it the button submits the step's form. */
  onClick?: () => void;
  disabled?: boolean;
  label: ReactNode;
  skip?: () => void;
}>) {
  const type = onClick ? "button" : "submit";
  if (embedded) {
    return (
      <StepActions onBack={onBack} backDisabled={backDisabled}>
        {/* On a phone it takes the row above, so Continue stays on screen. */}
        {skip && (
          <button
            type="button"
            onClick={skip}
            className={cn(
              SECONDARY_BUTTON,
              "order-first w-full sm:order-none sm:w-auto",
            )}
          >
            Skip for now
          </button>
        )}
        <button
          type={type}
          onClick={onClick}
          disabled={disabled}
          className={STEP_BUTTON}
        >
          {label}
        </button>
      </StepActions>
    );
  }
  return (
    <div className="flex justify-between pt-4">
      {onBack ? (
        <Button
          type="button"
          variant="outline"
          onClick={onBack}
          disabled={backDisabled}
        >
          Back
        </Button>
      ) : (
        <span />
      )}
      <div className="flex gap-2">
        {skip && (
          <Button type="button" variant="ghost" onClick={skip}>
            Skip for now
          </Button>
        )}
        <Button type={type} onClick={onClick} disabled={disabled}>
          {label}
        </Button>
      </div>
    </div>
  );
}
