"use client";

import { useRef, type KeyboardEvent } from "react";
import { useBuyerPrice } from "@/components/pricing/BuyerPriceProvider";
import { cn } from "@/utils/tailwind";

export interface PlanPickerChoice {
  id: string;
  /** The plan's own title, which tells plans of the same length apart. */
  name: string;
  /** Its length: "1 h", "6 months". */
  length: string;
  pricePaise: number;
}

const STEP_BY_KEY: Readonly<Record<string, number>> = {
  ArrowDown: 1,
  ArrowRight: 1,
  ArrowUp: -1,
  ArrowLeft: -1,
};

/**
 * The booking panel's plan choice: one radio per plan, its name in bold and
 * its length and price under it. Arrow keys move the choice, wrapping round;
 * choosing the plan already chosen reports nothing, so a picked time survives.
 */
export function PlanPicker({
  label,
  choices,
  value,
  onChange,
}: Readonly<{
  label: string;
  choices: readonly PlanPickerChoice[];
  value: string;
  onChange: (id: string) => void;
}>) {
  const { formatBuyerPrice } = useBuyerPrice();
  const radios = useRef<(HTMLButtonElement | null)[]>([]);
  const checkedIndex = Math.max(
    0,
    choices.findIndex((choice) => choice.id === value),
  );

  const onKeyDown = (event: KeyboardEvent, index: number) => {
    const step = STEP_BY_KEY[event.key];
    if (!step) return;
    event.preventDefault();
    const next = (index + step + choices.length) % choices.length;
    if (next !== checkedIndex) onChange(choices[next].id);
    radios.current[next]?.focus();
  };

  return (
    <div role="radiogroup" aria-label={label}>
      {choices.map((choice, index) => {
        const checked = index === checkedIndex;
        return (
          <button
            key={choice.id}
            ref={(node) => {
              radios.current[index] = node;
            }}
            type="button"
            role="radio"
            aria-checked={checked}
            tabIndex={checked ? 0 : -1}
            onClick={() => {
              if (!checked) onChange(choice.id);
            }}
            onKeyDown={(event) => onKeyDown(event, index)}
            className="flex min-h-[3.625rem] w-full min-w-0 items-center gap-3 border-t-[1.5px] border-page-line py-2 text-left focus-visible:outline focus-visible:outline-[3px] focus-visible:-outline-offset-2 focus-visible:outline-page-deep"
          >
            <span
              aria-hidden="true"
              className={cn(
                "flex h-5 w-5 shrink-0 items-center justify-center rounded-full border-2 bg-white",
                checked ? "border-page-deep" : "border-zinc-500",
              )}
            >
              {checked && (
                <span className="h-2.5 w-2.5 rounded-full bg-page-deep" />
              )}
            </span>
            <span className="min-w-0 flex-1">
              <span
                title={choice.name}
                className="line-clamp-2 break-words font-semibold"
              >
                {choice.name}
              </span>
              <span className="block text-sm text-zinc-600">
                {choice.length}
              </span>
            </span>
            <b className="whitespace-nowrap">
              {formatBuyerPrice(choice.pricePaise)}
            </b>
          </button>
        );
      })}
    </div>
  );
}
