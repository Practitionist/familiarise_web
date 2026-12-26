"use client";

import React, { useMemo } from "react";
import {
  validateAllSlotsDetailed,
  getSlotStatistics,
} from "@/utils/scheduling-engine/interval-validation";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import type { SlotsType, ValidationFeedback } from "@/utils/schedule/types";

interface SlotValidationFeedbackProps {
  slots: SlotsType;
  className?: string;
  maxErrorsToShow?: number;
  /** Said beside the count when nothing is wrong, for a page with a next step. */
  readyText?: string;
  /** Shows nothing until something is wrong. */
  quietWhenValid?: boolean;
}

/**
 * Displays a summary banner with slot count, total duration, and any validation
 * errors. Renders nothing when no slots exist. Part of the shared hours editor.
 */
export function SlotValidationFeedback({
  slots,
  className = "",
  maxErrorsToShow = 3,
  readyText,
  quietWhenValid = false,
}: SlotValidationFeedbackProps) {
  const feedback = useMemo((): ValidationFeedback => {
    const validation = validateAllSlotsDetailed(slots);
    const stats = getSlotStatistics(slots);

    return {
      ...validation,
      ...stats,
      hasSlots: Object.keys(slots).length > 0,
    };
  }, [slots]);

  // Don't render if no slots have been added
  if (!feedback.hasSlots || (quietWhenValid && feedback.isValid)) {
    return null;
  }

  return (
    <div className={`p-3 rounded-lg bg-muted/50 border ${className}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <TooltipProvider>
          <Tooltip>
            <TooltipTrigger asChild>
              <div className="text-sm text-muted-foreground cursor-help">
                {feedback.validSlots} valid slot
                {feedback.validSlots !== 1 ? "s" : ""}
                {feedback.totalDurationHours > 0 &&
                  ` (${feedback.totalDurationHours}h total)`}
                {feedback.overnightSlots > 0 &&
                  `, ${feedback.overnightSlots} overnight`}
              </div>
            </TooltipTrigger>
            <TooltipContent>
              <p>Slots with no time conflicts and valid start/end times</p>
            </TooltipContent>
          </Tooltip>
        </TooltipProvider>
        {feedback.isValid ? (
          readyText && (
            <span className="text-sm text-green-800 dark:text-green-400">
              {readyText}
            </span>
          )
        ) : (
          <span className="text-sm text-destructive">
            {feedback.errors.length} error
            {feedback.errors.length !== 1 ? "s" : ""}
          </span>
        )}
      </div>
      {!feedback.isValid && feedback.errors.length > 0 && (
        <div className="mt-2 space-y-1">
          {feedback.errors.slice(0, maxErrorsToShow).map((error, index) => (
            <div key={index} className="text-xs text-destructive">
              • {error}
            </div>
          ))}
          {feedback.errors.length > maxErrorsToShow && (
            <div className="text-xs text-muted-foreground">
              ...and {feedback.errors.length - maxErrorsToShow} more
            </div>
          )}
        </div>
      )}
    </div>
  );
}
