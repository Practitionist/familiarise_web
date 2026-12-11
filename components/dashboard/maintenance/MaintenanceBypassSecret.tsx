"use client";

import { useEffect, useState } from "react";

import { Section } from "@/components/dashboard/Section";
import { Button } from "@/components/ui/button";

const COPIED_MS = 2000;
const MASK = "••••••••••••";

/** A value that stays masked until the page is told to show it, with its own Copy. */
function SecretLine({
  label,
  prefix,
  value,
  shown,
}: Readonly<{
  label: string;
  /** Printed before the value, e.g. the header's name. */
  prefix: string;
  value: string;
  shown: boolean;
}>) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), COPIED_MS);
    return () => clearTimeout(timer);
  }, [copied]);
  const copy = () => {
    navigator.clipboard?.writeText(value).then(
      () => setCopied(true),
      () => setCopied(false),
    );
  };
  return (
    <div className="flex flex-wrap items-center gap-2">
      <span className="text-xs text-muted-foreground">{label}</span>
      <code className="min-w-0 flex-1 break-all rounded-md bg-muted px-3 py-2 font-mono text-sm text-foreground">
        {prefix}
        {shown ? value : MASK}
      </code>
      <Button type="button" variant="outline" size="sm" onClick={copy}>
        {copied ? "Copied" : `Copy ${label.toLowerCase()}`}
      </Button>
    </div>
  );
}

/**
 * The token that lets a request through maintenance. It is masked until Show
 * is pressed; showing it only changes what this page prints.
 */
export function MaintenanceBypassSecret({
  secret,
  cookieToken,
}: Readonly<{ secret: string; cookieToken: string | null }>) {
  const [shown, setShown] = useState(false);
  return (
    <Section
      variant="card"
      title="Bypass access"
      description="Send this as a request header or a browser cookie to get past maintenance."
      actions={
        <Button
          type="button"
          variant="outline"
          size="sm"
          aria-pressed={shown}
          onClick={() => setShown((current) => !current)}
        >
          {shown ? "Hide" : "Show"}
        </Button>
      }
    >
      <div className="space-y-3">
        <SecretLine
          label="Header"
          prefix="x-maintenance-bypass: "
          value={secret}
          shown={shown}
        />
        {cookieToken ? (
          <SecretLine
            label="Cookie"
            prefix="maintenance_bypass="
            value={cookieToken}
            shown={shown}
          />
        ) : (
          <p className="text-xs text-muted-foreground">
            The signed cookie is unavailable; refresh the status.
          </p>
        )}
      </div>
    </Section>
  );
}
