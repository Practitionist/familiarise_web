"use client";

/** The fields of the organisation's forms: a label, the control, one line of help. */
import { useId, type ReactNode } from "react";

import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/utils/tailwind";

interface FieldShellProps {
  label: ReactNode;
  optional?: boolean;
  hint?: ReactNode;
  /** What is wrong with the value, shown in place of the hint. */
  problem?: string | null;
  className?: string;
}

function Shell({
  id,
  hintId,
  label,
  optional,
  hint,
  problem,
  className,
  children,
}: Readonly<
  FieldShellProps & { id: string; hintId: string; children: ReactNode }
>) {
  return (
    <div className={cn("min-w-0 space-y-1.5", className)}>
      <Label htmlFor={id}>
        {label}
        {optional && (
          <span className="ml-1 font-normal text-muted-foreground">
            (optional)
          </span>
        )}
      </Label>
      {children}
      {(problem ?? hint) && (
        <p
          id={hintId}
          className={cn(
            "text-[13px] leading-5",
            problem ? "text-rose-700" : "text-muted-foreground",
          )}
        >
          {problem ?? hint}
        </p>
      )}
    </div>
  );
}

export function TextField({
  id: givenId,
  value,
  onChange,
  type = "text",
  prefix,
  placeholder,
  disabled,
  maxLength,
  autoComplete,
  inputMode,
  min,
  max,
  ...shell
}: Readonly<
  FieldShellProps & {
    id?: string;
    value: string;
    onChange: (value: string) => void;
    type?:
      | "text"
      | "number"
      | "date"
      | "datetime-local"
      | "month"
      | "email"
      | "url"
      | "password";
    /** A unit shown inside the field, such as ₹. */
    prefix?: string;
    placeholder?: string;
    disabled?: boolean;
    maxLength?: number;
    /** What the browser may fill in; a secret takes "off". */
    autoComplete?: string;
    inputMode?: "text" | "decimal" | "numeric";
    min?: number;
    max?: string;
  }
>) {
  const ownId = useId();
  const id = givenId ?? ownId;
  const hintId = `${id}-hint`;
  return (
    <Shell id={id} hintId={hintId} {...shell}>
      <div className="relative">
        {prefix && (
          <span
            aria-hidden
            className="absolute left-3 top-1/2 -translate-y-1/2 text-sm text-muted-foreground"
          >
            {prefix}
          </span>
        )}
        <Input
          id={id}
          type={type}
          min={min ?? (type === "number" ? 0 : undefined)}
          max={max}
          inputMode={inputMode}
          step={type === "number" ? "any" : undefined}
          value={value}
          placeholder={placeholder}
          disabled={disabled}
          maxLength={maxLength}
          autoComplete={autoComplete}
          aria-invalid={shell.problem ? true : undefined}
          aria-describedby={(shell.problem ?? shell.hint) ? hintId : undefined}
          onChange={(e) => onChange(e.target.value)}
          className={cn("min-h-10", prefix && "pl-8")}
        />
      </div>
    </Shell>
  );
}

export function TextArea({
  value,
  onChange,
  rows = 3,
  placeholder,
  disabled,
  maxLength,
  ...shell
}: Readonly<
  FieldShellProps & {
    value: string;
    onChange: (value: string) => void;
    rows?: number;
    placeholder?: string;
    disabled?: boolean;
    maxLength?: number;
  }
>) {
  const id = useId();
  const hintId = `${id}-hint`;
  return (
    <Shell id={id} hintId={hintId} {...shell}>
      <Textarea
        id={id}
        rows={rows}
        value={value}
        placeholder={placeholder}
        disabled={disabled}
        maxLength={maxLength}
        aria-describedby={shell.hint ? hintId : undefined}
        onChange={(e) => onChange(e.target.value)}
      />
    </Shell>
  );
}

export function SelectField({
  value,
  onChange,
  options,
  placeholder,
  disabled,
  ...shell
}: Readonly<
  FieldShellProps & {
    value: string;
    onChange: (value: string) => void;
    options: { value: string; label: string }[];
    placeholder?: string;
    disabled?: boolean;
  }
>) {
  const id = useId();
  const hintId = `${id}-hint`;
  return (
    <Shell id={id} hintId={hintId} {...shell}>
      <Select value={value} onValueChange={onChange} disabled={disabled}>
        <SelectTrigger
          id={id}
          className="min-h-10"
          aria-describedby={shell.hint ? hintId : undefined}
        >
          <SelectValue placeholder={placeholder ?? "Choose"} />
        </SelectTrigger>
        <SelectContent>
          {options.map((o) => (
            <SelectItem key={o.value} value={o.value}>
              {o.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </Shell>
  );
}

export interface ChoiceOption<T extends string> {
  value: T;
  title: string;
  detail?: ReactNode;
  disabled?: boolean;
  /** Fields that belong to this option, shown while it is chosen. */
  extra?: ReactNode;
}

/** One of a few, each with a sentence saying what it does. */
export function Choice<T extends string>({
  legend,
  value,
  onChange,
  options,
  hideLegend = false,
}: Readonly<{
  legend: string;
  /** Null while nothing is chosen. */
  value: T | null;
  onChange: (value: T) => void;
  options: readonly ChoiceOption<T>[];
  hideLegend?: boolean;
}>) {
  const id = useId();
  const legendId = `${id}-legend`;
  return (
    <div className="space-y-2">
      <p
        id={legendId}
        className={cn("text-sm font-medium", hideLegend && "sr-only")}
      >
        {legend}
      </p>
      <div
        role="radiogroup"
        aria-labelledby={legendId}
        className="divide-y divide-border overflow-hidden rounded-lg border border-border"
      >
        {options.map((o) => (
          <div
            key={o.value}
            className={cn("px-4 py-3", value === o.value && "bg-muted/60")}
          >
            <label
              className={cn(
                "flex cursor-pointer items-start gap-3",
                o.disabled && "cursor-not-allowed opacity-60",
              )}
            >
              <input
                type="radio"
                name={id}
                value={o.value}
                checked={value === o.value}
                disabled={o.disabled}
                onChange={() => onChange(o.value)}
                className="mt-0.5 h-4 w-4 shrink-0 accent-foreground"
              />
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-medium">{o.title}</span>
                {o.detail && (
                  <span className="block text-[13px] leading-5 text-muted-foreground">
                    {o.detail}
                  </span>
                )}
              </span>
            </label>
            {value === o.value && o.extra && (
              <div className="mt-3 space-y-3 sm:pl-7">{o.extra}</div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

export function Tick({
  label,
  detail,
  checked,
  onChange,
  leading,
  disabled,
}: Readonly<{
  label: ReactNode;
  detail?: ReactNode;
  checked: boolean;
  onChange: (checked: boolean) => void;
  leading?: ReactNode;
  disabled?: boolean;
}>) {
  const id = useId();
  return (
    <div className="flex min-h-11 items-start gap-3 py-2">
      <Checkbox
        id={id}
        checked={checked}
        disabled={disabled}
        onCheckedChange={(v) => onChange(v === true)}
        className="mt-0.5"
      />
      {leading}
      <label
        htmlFor={id}
        className={cn(
          "min-w-0 flex-1 cursor-pointer text-sm",
          disabled && "cursor-default",
        )}
      >
        {label}
        {detail && (
          <span className="block text-[13px] leading-5 text-muted-foreground">
            {detail}
          </span>
        )}
      </label>
    </div>
  );
}

export const TwoFields = ({ children }: Readonly<{ children: ReactNode }>) => (
  <div className="grid gap-4 sm:grid-cols-2">{children}</div>
);
