"use client";

import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { countryName, ISO_COUNTRY_CODES } from "@/lib/compliance/iso-countries";
import type { RegisteredAddressForm } from "@/schemas/registered-address";

const FOREIGN_COUNTRIES = ISO_COUNTRY_CODES.filter((code) => code !== "IN")
  .map((code) => ({ code, name: countryName(code) }))
  .sort((a, b) => (a.name < b.name ? -1 : 1));

/**
 * The registered-address inputs of the create wizard and the billing settings.
 * The country follows how the organisation is billed, because an invoice needs
 * the two to agree: India for a domestic one, any other country for an export.
 */
export function RegisteredAddressFields({
  value,
  onChange,
  billedInIndia,
  disabled = false,
}: Readonly<{
  value: RegisteredAddressForm;
  onChange: (next: RegisteredAddressForm) => void;
  billedInIndia: boolean;
  disabled?: boolean;
}>) {
  const text = (
    field: keyof RegisteredAddressForm,
    label: string,
    maxLength: number,
    inputMode?: "numeric",
  ) => (
    <div className="space-y-2">
      <Label htmlFor={`registered-${field}`}>{label}</Label>
      <Input
        id={`registered-${field}`}
        value={value[field]}
        onChange={(e) => onChange({ ...value, [field]: e.target.value })}
        maxLength={maxLength}
        inputMode={inputMode}
        disabled={disabled}
      />
    </div>
  );

  return (
    <div className="space-y-4">
      {text("line1", "Address line 1", 100)}
      {text("line2", "Address line 2 (optional)", 100)}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        {text("city", "City", 50)}
        {billedInIndia
          ? text("postalCode", "PIN code", 12, "numeric")
          : text("postalCode", "Postal code (if there is one)", 12)}
      </div>
      {!billedInIndia && (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          {text("region", "State or province (optional)", 50)}
          <div className="space-y-2">
            <Label htmlFor="registered-countryCode">Country</Label>
            <Select
              value={value.countryCode}
              onValueChange={(countryCode) =>
                onChange({ ...value, countryCode })
              }
              disabled={disabled}
            >
              <SelectTrigger id="registered-countryCode">
                <SelectValue placeholder="Choose the country" />
              </SelectTrigger>
              <SelectContent>
                {FOREIGN_COUNTRIES.map(({ code, name }) => (
                  <SelectItem key={code} value={code}>
                    {name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>
      )}
    </div>
  );
}
