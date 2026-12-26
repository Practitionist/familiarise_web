"use client";

import type { ReactNode } from "react";

import {
  AUTH_FIELD,
  AUTH_FIELD_ERROR,
  AUTH_LABEL,
} from "@/components/auth/auth-styles";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { FieldError, invalidProps } from "@/components/ui/field-error";

interface AuthEmailFieldProps {
  value: string;
  onChange: (value: string) => void;
  onBlur?: () => void;
  disabled: boolean;
  /** The sentence for this field, shown inline until the next keystroke. */
  error?: string;
  /** The next step for that refusal. */
  action?: ReactNode;
}

/** The email input the sign-in and sign-up pages share, with its inline error. */
export function AuthEmailField({
  value,
  onChange,
  onBlur,
  disabled,
  error,
  action,
}: Readonly<AuthEmailFieldProps>) {
  return (
    <div className="grid gap-1.5">
      <Label htmlFor="email" className={AUTH_LABEL}>
        Email
      </Label>
      <Input
        id="email"
        placeholder="name@example.com"
        type="email"
        autoCapitalize="none"
        autoComplete="email"
        autoCorrect="off"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onBlur={onBlur}
        required
        disabled={disabled}
        className={AUTH_FIELD}
        {...invalidProps(error, "email-error")}
      />
      <FieldError
        id="email-error"
        message={error}
        className={AUTH_FIELD_ERROR}
      />
      {action}
    </div>
  );
}
