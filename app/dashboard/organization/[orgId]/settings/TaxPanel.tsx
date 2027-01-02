"use client";

/**
 * Settings › Tax and address: the address and tax numbers our invoices carry.
 * Only an owner changes them; finance reads the address.
 */
import { useState } from "react";

import {
  SelectField,
  TextField,
  Tick,
  TwoFields,
} from "@/components/dashboard/form/fields";
import { Panel } from "@/components/dashboard/Panel";
import { SettingsSaveBar } from "@/components/dashboard/SettingsLayout";
import { useToast } from "@/hooks/use-toast";
import { isValidGstin } from "@/lib/compliance/gst";
import { countryName, ISO_COUNTRY_CODES } from "@/lib/compliance/iso-countries";
import { GST_STATE_OPTIONS } from "@/lib/compliance/state-codes";
import { refusalText } from "@/lib/dashboard/org-commerce/request";
import { humanizeOrgError } from "@/lib/labels/org-errors";
import {
  registeredAddressBody,
  registeredAddressIssue,
} from "@/schemas/registered-address";
import { useOrgRole } from "../useOrgRole";
import { FormProblem, useKeptForm, WithSettings } from "./parts";
import { useSaveSettings, type OrgSettings } from "./settings-api";

const FOREIGN_COUNTRIES = ISO_COUNTRY_CODES.filter((code) => code !== "IN")
  .map((code) => ({ value: code as string, label: countryName(code) }))
  .sort((a, b) => a.label.localeCompare(b.label));

/** The stored record as form values; the address is blank when its country doesn't match the billing. */
export function taxFormOf({ profile }: OrgSettings) {
  const tax = profile.taxInfo;
  const inIndia = profile.dataResidencyRegion === "IN";
  const country = tax?.registeredCountryCode ?? null;
  const fits = country !== null && (country === "IN") === inIndia;
  const kept = (value: string | null | undefined) =>
    fits ? (value ?? "") : "";
  return {
    line1: kept(tax?.registeredAddressLine1),
    line2: kept(tax?.registeredAddressLine2),
    city: kept(tax?.registeredCity),
    region: kept(tax?.registeredRegion),
    postalCode: kept(tax?.registeredPostalCode),
    countryCode: fits ? (country ?? "") : inIndia ? "IN" : "",
    gstStateCode: tax?.gstStateCode ?? "",
    gstRegStatus: tax?.gstRegStatus ?? "UNREGISTERED",
    gstin: tax?.gstin ?? "",
    pan: "",
    msmeStatus: profile.msmeInfo?.msmeStatus ?? "NONE",
    msmeAgreement: profile.msmeInfo?.msmeWrittenAgreementOnFile ?? false,
  };
}
type TaxForm = ReturnType<typeof taxFormOf>;

const ADDRESS_FIELDS = [
  "line1",
  "line2",
  "city",
  "region",
  "postalCode",
  "countryCode",
] as const;

/** What the page sends, or the first thing to put right. */
export function taxChanges(
  form: TaxForm,
  was: TaxForm,
  /** The server then takes the GST state only with the whole address. */
  suspended = false,
): { fields: Record<string, unknown> } | { problem: string } {
  const fields: Record<string, unknown> = {};
  const moved = (k: keyof TaxForm) => form[k] !== was[k];
  const gstin = form.gstin.trim().toUpperCase();
  const pan = form.pan.trim().toUpperCase();

  if (ADDRESS_FIELDS.some(moved) || (suspended && moved("gstStateCode"))) {
    const issue = registeredAddressIssue(form);
    if (issue) return { problem: humanizeOrgError(issue) };
    Object.assign(fields, registeredAddressBody(form));
  }
  if (gstin !== was.gstin) {
    if (gstin !== "" && !isValidGstin(gstin)) {
      return { problem: "Check the GSTIN. It has 15 characters." };
    }
    fields.gstin = gstin || null;
  }
  // A GSTIN fixes the state by its first two digits.
  const inIndia = form.countryCode === "IN";
  if (gstin === "" && inIndia) {
    if (!form.gstStateCode && ("registeredCity" in fields || was.gstin)) {
      return { problem: "Choose your state for GST." };
    }
    if (form.gstStateCode && (moved("gstStateCode") || was.gstin)) {
      fields.gstStateCode = form.gstStateCode;
    }
  }
  if (moved("gstRegStatus")) fields.gstRegStatus = form.gstRegStatus;
  if (pan !== "") {
    if (!/^[A-Z]{5}\d{4}[A-Z]$/.test(pan)) {
      return { problem: "A PAN looks like AAAAA0000A." };
    }
    fields.pan = pan;
  }
  if (moved("msmeStatus")) fields.msmeStatus = form.msmeStatus;
  if (moved("msmeAgreement")) {
    fields.msmeWrittenAgreementOnFile = form.msmeAgreement;
  }
  return { fields };
}

function TaxFormView({
  orgId,
  data,
}: Readonly<{ orgId: string; data: OrgSettings }>) {
  const { can } = useOrgRole(orgId);
  const { toast } = useToast();
  const owner = can("settings.ownerFields");
  const inIndia = data.profile.dataResidencyRegion === "IN";
  // The server then takes the address alone, so that what is owed can be invoiced.
  const suspended = data.profile.status === "SUSPENDED";
  const saved = taxFormOf(data);
  const { version, taxInfo } = data.profile;
  const { form, set, reset } = useKeptForm(saved, version);
  const [problem, setProblem] = useState<string | null>(null);
  const save = useSaveSettings(orgId, version);
  const keys = Object.keys(saved) as (keyof TaxForm)[];
  const dirty = keys.some((k) => form[k] !== saved[k]);
  const text = (
    key: "line1" | "line2" | "city" | "region" | "postalCode",
    label: string,
    maxLength: number,
    optional = false,
  ) => (
    <TextField
      label={label}
      optional={optional}
      value={form[key]}
      onChange={set(key)}
      maxLength={maxLength}
      disabled={!owner}
    />
  );

  return (
    <form
      className="space-y-6"
      onSubmit={(e) => {
        e.preventDefault();
        const next = taxChanges(form, saved, suspended);
        if ("problem" in next) {
          setProblem(next.problem);
          return;
        }
        setProblem(null);
        save.mutate(next.fields, {
          onSuccess: () => {
            set("pan")("");
            toast({ title: "Saved" });
          },
          onError: (error) => setProblem(refusalText(error)),
        });
      }}
    >
      <Panel title="Address on your invoices" padded>
        <p className="mb-4 text-sm text-muted-foreground">
          {owner
            ? "We can’t send an invoice until this is filled in."
            : "Only an owner can change this."}
        </p>
        <div className="space-y-4">
          {text("line1", "Address line 1", 100)}
          {text("line2", "Address line 2", 100, true)}
          <TwoFields>
            {text("city", "City", 50)}
            {text(
              "postalCode",
              inIndia ? "PIN code" : "Postal code",
              12,
              !inIndia,
            )}
          </TwoFields>
          {!inIndia && (
            <TwoFields>
              {text("region", "State or province", 50, true)}
              <SelectField
                label="Country"
                value={form.countryCode}
                onChange={set("countryCode")}
                options={FOREIGN_COUNTRIES}
                disabled={!owner}
              />
            </TwoFields>
          )}
          {inIndia && form.gstin.trim() === "" && (
            <SelectField
              className="sm:max-w-sm"
              label="State, for GST"
              value={form.gstStateCode}
              onChange={set("gstStateCode")}
              options={GST_STATE_OPTIONS.map(({ code, name }) => ({
                value: code,
                label: name,
              }))}
              disabled={!owner}
            />
          )}
        </div>
      </Panel>
      {owner && !suspended && (
        <Panel title="GST and PAN" padded>
          <div className="space-y-4">
            <SelectField
              className="sm:max-w-sm"
              label="GST registration"
              value={form.gstRegStatus}
              onChange={(v) =>
                set("gstRegStatus")(v as TaxForm["gstRegStatus"])
              }
              options={[
                { value: "REGULAR", label: "Registered" },
                { value: "COMPOSITION", label: "Composition scheme" },
                { value: "UNREGISTERED", label: "Not registered" },
              ]}
            />
            <TwoFields>
              <TextField
                label="GSTIN"
                value={form.gstin}
                onChange={(v) => set("gstin")(v.toUpperCase())}
                placeholder="15 characters"
                maxLength={15}
                hint={
                  form.gstin.trim() === ""
                    ? undefined
                    : "Its first two digits are your state for GST."
                }
              />
              <TextField
                label="PAN"
                value={form.pan}
                onChange={(v) => set("pan")(v.toUpperCase())}
                placeholder={
                  taxInfo?.panLast4
                    ? `Ends in ${taxInfo.panLast4}`
                    : "10 characters"
                }
                maxLength={10}
                autoComplete="off"
                hint={
                  taxInfo?.panLast4
                    ? "Leave empty to keep the one we have."
                    : undefined
                }
              />
            </TwoFields>
            <SelectField
              className="sm:max-w-sm"
              label="Small business (MSME)"
              value={form.msmeStatus}
              onChange={(v) => set("msmeStatus")(v as TaxForm["msmeStatus"])}
              options={[
                { value: "NONE", label: "Not registered" },
                { value: "MICRO", label: "Micro" },
                { value: "SMALL", label: "Small" },
                { value: "MEDIUM", label: "Medium" },
              ]}
              hint="We must pay a micro or small business within 15 days, or 45 with a signed agreement."
            />
            {form.msmeStatus !== "NONE" && (
              <Tick
                label="We have a signed agreement about when we’re paid"
                checked={form.msmeAgreement}
                onChange={set("msmeAgreement")}
              />
            )}
          </div>
        </Panel>
      )}
      <FormProblem text={problem} />
      {owner && (
        <SettingsSaveBar
          guardLeave
          isDirty={dirty}
          isSaving={save.isPending}
          onReset={() => {
            setProblem(null);
            reset();
          }}
        />
      )}
    </form>
  );
}

export const TaxPanel = ({ orgId }: Readonly<{ orgId: string }>) => (
  <WithSettings orgId={orgId}>
    {(data) => <TaxFormView orgId={orgId} data={data} />}
  </WithSettings>
);
