"use client";

import { useEffect, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";

import { RegisteredAddressFields } from "@/components/organization/RegisteredAddressFields";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useToast } from "@/hooks/use-toast";
import { GST_STATE_OPTIONS } from "@/lib/compliance/state-codes";
import { errorMessageFromBody } from "@/lib/fetch-helpers";
import { humanizeOrgError } from "@/lib/labels/org-errors";
import {
  BLANK_INDIAN_ADDRESS,
  registeredAddressBody,
  registeredAddressIssue,
  type RegisteredAddressForm,
} from "@/schemas/registered-address";

export interface RegisteredAddressTaxInfo {
  gstin: string | null;
  gstStateCode: string | null;
  registeredAddressLine1: string | null;
  registeredAddressLine2: string | null;
  registeredCity: string | null;
  registeredRegion: string | null;
  registeredPostalCode: string | null;
  registeredCountryCode: string | null;
}

/** PURE. The stored address as form values; blank when its country does not match the billing. */
function storedAddress(
  tax: RegisteredAddressTaxInfo | null,
  billedInIndia: boolean,
): RegisteredAddressForm {
  const country = tax?.registeredCountryCode ?? null;
  const blank = {
    ...BLANK_INDIAN_ADDRESS,
    countryCode: billedInIndia ? "IN" : "",
  };
  if (!tax || country === null || (country === "IN") !== billedInIndia) {
    return blank;
  }
  return {
    line1: tax.registeredAddressLine1 ?? "",
    line2: tax.registeredAddressLine2 ?? "",
    city: tax.registeredCity ?? "",
    region: tax.registeredRegion ?? "",
    postalCode: tax.registeredPostalCode ?? "",
    countryCode: country,
  };
}

/**
 * The registered address an organisation invoice prints. Only an owner may
 * change it, like the GSTIN; anyone else who manages billing reads it.
 */
export function RegisteredAddressCard({
  orgId,
  taxInfo,
  billedInIndia,
  version,
  canEdit,
}: Readonly<{
  orgId: string;
  taxInfo: RegisteredAddressTaxInfo | null;
  billedInIndia: boolean;
  version: number;
  canEdit: boolean;
}>) {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [address, setAddress] = useState(() =>
    storedAddress(taxInfo, billedInIndia),
  );
  const [gstStateCode, setGstStateCode] = useState(taxInfo?.gstStateCode ?? "");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setAddress(storedAddress(taxInfo, billedInIndia));
    setGstStateCode(taxInfo?.gstStateCode ?? "");
  }, [taxInfo, billedInIndia]);

  // A GSTIN fixes the state by its first two digits.
  const picksState = billedInIndia && !taxInfo?.gstin;

  const save = useMutation({
    mutationFn: async () => {
      const res = await fetch(`/api/organizations/${orgId}/settings`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...registeredAddressBody(address),
          ...(picksState && { gstStateCode }),
          expectedVersion: version,
        }),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        throw new Error(
          humanizeOrgError(
            errorMessageFromBody(
              body,
              "We couldn't save the address. Please try again.",
            ),
          ),
        );
      }
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["org-settings", orgId] });
      void queryClient.invalidateQueries({ queryKey: ["org-billing", orgId] });
      toast({ title: "Registered address saved" });
    },
    onError: (err: Error) => setError(err.message),
  });

  const submit = () => {
    const issue = registeredAddressIssue(address);
    if (issue) return setError(humanizeOrgError(issue));
    if (picksState && !gstStateCode) return setError("Choose your GST state.");
    setError(null);
    save.mutate();
  };

  return (
    <Card id="registered-address">
      <CardHeader className="pb-3">
        <CardTitle className="text-base">Registered address</CardTitle>
        <CardDescription>
          Printed on every invoice issued to this organization. An invoice stays
          in draft until it is filled in.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {!canEdit && (
          <p className="text-sm text-muted-foreground">
            Only an owner can change the registered address.
          </p>
        )}
        {error && (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        <RegisteredAddressFields
          value={address}
          onChange={setAddress}
          billedInIndia={billedInIndia}
          disabled={!canEdit}
        />
        {picksState && (
          <div className="space-y-2">
            <Label htmlFor="registered-gst-state">GST state</Label>
            <Select
              value={gstStateCode}
              onValueChange={setGstStateCode}
              disabled={!canEdit}
            >
              <SelectTrigger id="registered-gst-state">
                <SelectValue placeholder="Select your state" />
              </SelectTrigger>
              <SelectContent>
                {GST_STATE_OPTIONS.map(({ code, name }) => (
                  <SelectItem key={code} value={code}>
                    {name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        )}
        {canEdit && (
          <Button onClick={submit} disabled={save.isPending}>
            {save.isPending ? "Saving…" : "Save address"}
          </Button>
        )}
      </CardContent>
    </Card>
  );
}
