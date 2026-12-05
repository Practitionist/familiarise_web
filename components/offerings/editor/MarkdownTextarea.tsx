"use client";

import { useRef } from "react";
import type { ControllerRenderProps, FieldValues } from "react-hook-form";
import {
  Bold,
  Heading2,
  Italic,
  Link2,
  List,
  type LucideIcon,
} from "lucide-react";

import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import {
  applyDescriptionFormat,
  type DescriptionFormat,
} from "@/lib/digital-products/description";

const BUTTONS: { format: DescriptionFormat; label: string; icon: LucideIcon }[] =
  [
    { format: "bold", label: "Bold", icon: Bold },
    { format: "italic", label: "Italic", icon: Italic },
    { format: "heading", label: "Heading", icon: Heading2 },
    { format: "list", label: "Bulleted list", icon: List },
    { format: "link", label: "Link", icon: Link2 },
  ];

/** A text box with a small formatting toolbar; the value stays plain Markdown text. */
export function MarkdownTextarea<T extends FieldValues = FieldValues>({
  field,
  placeholder,
  ...control
}: Readonly<
  {
    field: ControllerRenderProps<T, never>;
    placeholder?: string;
  } & Omit<React.TextareaHTMLAttributes<HTMLTextAreaElement>, "value">
>) {
  const textarea = useRef<HTMLTextAreaElement | null>(null);

  function format(kind: DescriptionFormat) {
    const el = textarea.current;
    if (!el) return;
    const edit = applyDescriptionFormat(
      el.value,
      el.selectionStart,
      el.selectionEnd,
      kind,
    );
    field.onChange(edit.value);
    // The new value reaches the textarea on the next render; the selection follows it.
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(edit.selectionStart, edit.selectionEnd);
    });
  }

  return (
    <div className="max-w-2xl space-y-1.5">
      <div
        role="toolbar"
        aria-label="Formatting"
        className="flex flex-wrap gap-1"
      >
        {BUTTONS.map(({ format: kind, label, icon: Icon }) => (
          <Button
            key={kind}
            type="button"
            variant="outline"
            size="icon"
            className="h-8 w-8"
            aria-label={label}
            title={label}
            onClick={() => format(kind)}
          >
            <Icon className="h-4 w-4" aria-hidden />
          </Button>
        ))}
      </div>
      <Textarea
        placeholder={placeholder}
        className="min-h-40"
        {...control}
        {...field}
        ref={(el) => {
          textarea.current = el;
          field.ref(el);
        }}
        value={field.value ?? ""}
      />
    </div>
  );
}
