"use client";

/** A draft's terms, editable until it starts. */
import { useState, type FormEvent } from "react";

import { Tick } from "@/components/dashboard/form/fields";
import { Note } from "@/components/dashboard/form/parts";
import { Panel } from "@/components/dashboard/Panel";
import { SettingsSaveBar } from "@/components/dashboard/SettingsLayout";
import { useToast } from "@/hooks/use-toast";
import {
  orgApi,
  refusalText,
  sendJson,
} from "@/lib/dashboard/org-commerce/request";
import type { Contract } from "../contract-api";
import { draftChanges, termsOf, type Terms } from "../contract-form";
import { TermsFields } from "../TermsFields";

export function DraftTerms({
  orgId,
  contract,
  requiresPO,
  onDirty,
  onSaved,
}: Readonly<{
  orgId: string;
  contract: Contract;
  requiresPO: boolean;
  onDirty: (dirty: boolean) => void;
  onSaved: () => Promise<unknown>;
}>) {
  const { toast } = useToast();
  const [saved, setSaved] = useState(() => termsOf(contract));
  const [terms, setTerms] = useState(saved);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dirty = JSON.stringify(terms) !== JSON.stringify(saved);

  const set = (next: Terms) => {
    setTerms(next);
    onDirty(JSON.stringify(next) !== JSON.stringify(saved));
    setError(null);
  };
  const onChange = (change: Partial<Terms>) => set({ ...terms, ...change });

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const changes = draftChanges(saved, terms);
    if ("error" in changes) return setError(changes.error);
    setSaving(true);
    setError(null);
    try {
      await sendJson(
        orgApi(orgId, `contracts/${contract.id}`),
        "PATCH",
        changes.body,
      );
      setSaved(terms);
      onDirty(false);
      toast({ title: "Draft saved." });
      await onSaved();
    } catch (error_) {
      setError(refusalText(error_));
    }
    setSaving(false);
  };

  return (
    <form onSubmit={(e) => void submit(e)} className="space-y-6" noValidate>
      <Panel title="Terms" padded>
        <div className="space-y-4">
          <TermsFields
            orgId={orgId}
            terms={terms}
            onChange={onChange}
            funding={contract.billingAccount?.fundingSource ?? null}
            requiresPO={requiresPO}
          />
          <Tick
            label="Renew by itself when it ends"
            checked={terms.autoRenew}
            onChange={(autoRenew) => onChange({ autoRenew })}
          />
        </div>
      </Panel>
      {error && <Note tone="error">{error}</Note>}
      {dirty && (
        <SettingsSaveBar
          guardLeave
          isDirty
          isSaving={saving}
          onReset={() => set(saved)}
        />
      )}
    </form>
  );
}
