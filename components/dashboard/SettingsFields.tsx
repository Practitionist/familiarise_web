"use client";

import {
  useEffect,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";

import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

/** A label over its control, with an optional hint; `wide` spans a two-column grid. */
export function SettingsField({
  id,
  label,
  hint,
  wide,
  children,
}: Readonly<{
  /** The control's id; left out for a control that names itself. */
  id?: string;
  label: string;
  hint?: ReactNode;
  wide?: boolean;
  children: ReactNode;
}>) {
  return (
    <div className={wide ? "space-y-1.5 lg:col-span-2" : "space-y-1.5"}>
      <Label htmlFor={id} className="block">
        {label}
      </Label>
      {children}
      {hint && (
        <p id={`${id}-hint`} className="text-xs text-muted-foreground">
          {hint}
        </p>
      )}
    </div>
  );
}

/** A comma-separated field as the list it is saved as. */
const toList = (raw: string) =>
  raw
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);

/**
 * A list typed with commas. The typed text is kept apart from the list so that
 * a comma can be typed; a reset or a reload replaces the text.
 */
export function CommaListInput({
  value,
  onChange,
  ...input
}: Readonly<
  Omit<ComponentProps<typeof Input>, "value" | "onChange"> & {
    value: readonly string[];
    onChange: (list: string[]) => void;
  }
>) {
  const joined = value.join(", ");
  const [text, setText] = useState(joined);
  useEffect(() => {
    setText((typed) => (toList(typed).join(", ") === joined ? typed : joined));
  }, [joined]);
  return (
    <Input
      {...input}
      value={text}
      onChange={(event) => {
        setText(event.target.value);
        onChange(toList(event.target.value));
      }}
    />
  );
}
