"use client";

import { Send } from "lucide-react";
import { type FormEvent, useId } from "react";

import { cn } from "@/utils/tailwind";

import { FOCUS, roomButton } from "./ui";

/** The message and question box at the foot of a panel. */
export function PanelInput({
  label,
  value,
  onChange,
  maxLength,
  onSubmit,
  disabled,
  error,
}: Readonly<{
  label: string;
  value: string;
  onChange: (value: string) => void;
  maxLength: number;
  onSubmit: (event: FormEvent) => void;
  disabled: boolean;
  error?: string | null;
}>) {
  const id = useId();
  return (
    <form onSubmit={onSubmit} className="border-t border-white/15 p-3">
      {error && (
        <p role="alert" className="mb-1.5 text-sm text-red-300">
          {error}
        </p>
      )}
      <div className="flex gap-2">
        <label htmlFor={id} className="sr-only">
          {label}
        </label>
        <input
          id={id}
          type="text"
          value={value}
          onChange={(event) => onChange(event.target.value)}
          maxLength={maxLength}
          placeholder={label}
          className={cn(
            "h-12 min-w-0 flex-1 rounded-xl border-[1.5px] border-zinc-500 bg-black px-3.5 text-base placeholder:text-zinc-300",
            FOCUS,
          )}
        />
        <button
          type="submit"
          aria-label="Send"
          disabled={disabled}
          className={roomButton("main", "h-12 w-12 shrink-0 p-0")}
        >
          <Send aria-hidden className="h-5 w-5" />
        </button>
      </div>
    </form>
  );
}
