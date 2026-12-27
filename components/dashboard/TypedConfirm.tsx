"use client";

import { TriangleAlert } from "lucide-react";
import { useId, type ReactNode } from "react";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

/** What a money or site action does and whether it can be undone, above its confirm. */
export function DestructiveNotice({
  children,
}: Readonly<{ children: ReactNode }>) {
  return (
    <Alert
      variant="destructive"
      role="note"
      className="border-rose-200 bg-rose-50 text-rose-950 [&>svg]:text-rose-700"
    >
      <TriangleAlert className="h-4 w-4" aria-hidden />
      <AlertDescription>{children}</AlertDescription>
    </Alert>
  );
}

/** The field a confirm dialog asks the word in; confirm stays off until it matches exactly. */
export function TypedConfirmField({
  word,
  value,
  onChange,
  disabled,
}: Readonly<{
  word: string;
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
}>) {
  const id = useId();
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>
        Type <span className="font-mono font-semibold">{word}</span> to confirm
      </Label>
      <Input
        id={id}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        autoComplete="off"
        spellCheck={false}
        disabled={disabled}
      />
    </div>
  );
}
