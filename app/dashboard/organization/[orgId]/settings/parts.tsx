"use client";

/** The pieces every settings section shares. */
import { useId, useState, type ReactNode } from "react";

import { SettingsBodySkeleton } from "@/components/dashboard/DashboardSkeletons";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { Button } from "@/components/ui/button";
import {
  ResponsiveModal,
  ResponsiveModalContent,
  ResponsiveModalDescription,
  ResponsiveModalFooter,
  ResponsiveModalHeader,
  ResponsiveModalTitle,
} from "@/components/ui/responsive-modal";
import { Switch } from "@/components/ui/switch";
import { useSettings, type OrgSettings } from "./settings-api";

/** Loads the record, then hands it to the section. */
export function WithSettings({
  orgId,
  children,
}: Readonly<{ orgId: string; children: (data: OrgSettings) => ReactNode }>) {
  const settings = useSettings(orgId);
  if (settings.isError && !settings.data) {
    return (
      <ErrorState
        title="We couldn’t load these settings"
        description="Nothing has changed. Check your connection and try again."
        onRetry={() => void settings.refetch()}
      />
    );
  }
  if (!settings.data) return <SettingsBodySkeleton wide />;
  return children(settings.data);
}

/** One switch that saves by itself, with what it does under its name. */
export function SwitchRow({
  title,
  detail,
  checked,
  disabled,
  onChange,
}: Readonly<{
  title: string;
  detail: ReactNode;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}>) {
  const id = useId();
  return (
    <li className="flex min-h-[60px] items-center gap-4 px-4 py-3 sm:px-5">
      <div className="min-w-0 flex-1">
        <label htmlFor={id} className="text-sm font-medium">
          {title}
        </label>
        <p
          id={`${id}-detail`}
          className="text-[13px] leading-5 text-muted-foreground"
        >
          {detail}
        </p>
      </div>
      <Switch
        id={id}
        checked={checked}
        disabled={disabled}
        aria-describedby={`${id}-detail`}
        onCheckedChange={onChange}
      />
    </li>
  );
}

export const FormProblem = ({ text }: Readonly<{ text: string | null }>) =>
  text ? (
    <p role="alert" className="text-sm text-destructive">
      {text}
    </p>
  ) : null;

/**
 * A form over a saved record. When the record is saved again, by this form or by
 * another control on the page, untouched fields follow it and typed ones stay.
 */
export function useKeptForm<T extends Record<string, string | boolean>>(
  saved: T,
  version: number,
) {
  const [form, setForm] = useState(saved);
  const [seen, setSeen] = useState({ version, saved });
  if (seen.version !== version) {
    const kept = Object.fromEntries(
      Object.keys(saved).map((k) => [
        k,
        form[k] === seen.saved[k] ? saved[k] : form[k],
      ]),
    );
    setSeen({ version, saved });
    setForm({ ...saved, ...kept });
  }
  const set =
    <K extends keyof T>(key: K) =>
    (value: T[K]) =>
      setForm((f) => ({ ...f, [key]: value }));
  return { form, set, reset: () => setForm(saved) };
}

/** A short form in a dialog: a sheet on a phone. */
export function FormDialog({
  title,
  description,
  children,
  submitLabel,
  pendingLabel,
  cancelLabel = "Cancel",
  isPending,
  canSubmit = true,
  problem,
  onSubmit,
  onClose,
}: Readonly<{
  title: string;
  description: ReactNode;
  children: ReactNode;
  submitLabel: string;
  pendingLabel: string;
  cancelLabel?: string;
  isPending: boolean;
  canSubmit?: boolean;
  problem: string | null;
  onSubmit: () => void;
  onClose: () => void;
}>) {
  return (
    <ResponsiveModal
      open
      onOpenChange={(open) => !open && !isPending && onClose()}
    >
      <ResponsiveModalContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (canSubmit && !isPending) onSubmit();
          }}
        >
          <ResponsiveModalHeader className="text-left">
            <ResponsiveModalTitle>{title}</ResponsiveModalTitle>
            <ResponsiveModalDescription>
              {description}
            </ResponsiveModalDescription>
          </ResponsiveModalHeader>
          {children}
          <FormProblem text={problem} />
          <ResponsiveModalFooter>
            <Button
              type="button"
              variant="outline"
              className="min-h-10"
              disabled={isPending}
              onClick={onClose}
            >
              {cancelLabel}
            </Button>
            <Button
              type="submit"
              className="min-h-10"
              disabled={!canSubmit || isPending}
            >
              {isPending ? pendingLabel : submitLabel}
            </Button>
          </ResponsiveModalFooter>
        </form>
      </ResponsiveModalContent>
    </ResponsiveModal>
  );
}
