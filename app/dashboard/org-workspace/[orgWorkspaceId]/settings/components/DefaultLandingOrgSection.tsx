"use client";

/**
 * Which of the person's own organisations opens first. The server checks the
 * pick against their ACTIVE OWNER memberships.
 */

import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

import { orgStatusLabel } from "@/lib/labels/org-labels";
import { patchSettings } from "../utils/api";
import type { CandidateOrg } from "../utils/types";

const NO_PREFERENCE_VALUE = "__none__";

interface DefaultLandingOrgSectionProps {
  orgWorkspaceId: string;
  current: string | null;
  candidates: CandidateOrg[];
}

export function DefaultLandingOrgSection({
  orgWorkspaceId,
  current,
  candidates,
}: DefaultLandingOrgSectionProps) {
  const queryClient = useQueryClient();
  const [value, setValue] = useState<string>(current ?? NO_PREFERENCE_VALUE);
  const [error, setError] = useState<string | null>(null);
  const [savedAt, setSavedAt] = useState<Date | null>(null);

  const saveMutation = useMutation({
    mutationFn: () =>
      patchSettings(orgWorkspaceId, {
        defaultLandingOrganizationId:
          value === NO_PREFERENCE_VALUE ? null : value,
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({
        queryKey: ["org-workspace-settings", orgWorkspaceId],
      });
      setError(null);
      setSavedAt(new Date());
    },
    onError: (err: Error) => setError(err.message),
  });

  const dirty = (current ?? NO_PREFERENCE_VALUE) !== value;

  return (
    <div className="space-y-3">
      <div className="space-y-1.5 sm:max-w-sm">
        <Label htmlFor="default-landing-org">Open this first</Label>
        <Select value={value} onValueChange={setValue}>
          <SelectTrigger id="default-landing-org" className="min-h-10">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={NO_PREFERENCE_VALUE}>
              All organisations
            </SelectItem>
            {candidates.map((org) => (
              <SelectItem key={org.id} value={org.id}>
                {org.name}
                {org.status !== "ACTIVE"
                  ? ` (${orgStatusLabel(org.status)})`
                  : ""}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {candidates.length === 0 && (
          <p className="text-[13px] text-muted-foreground">
            You can pick one once you own an organisation.
          </p>
        )}
      </div>

      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-3">
        {dirty && (
          <Button
            className="min-h-10"
            disabled={saveMutation.isPending}
            onClick={() => saveMutation.mutate()}
          >
            {saveMutation.isPending ? (
              <>
                <Loader2 className="mr-1 h-4 w-4 animate-spin" aria-hidden />
                Saving…
              </>
            ) : (
              "Save"
            )}
          </Button>
        )}
        <p role="status" className="text-sm text-muted-foreground">
          {savedAt && !dirty && !error ? "Saved." : ""}
        </p>
      </div>
    </div>
  );
}
