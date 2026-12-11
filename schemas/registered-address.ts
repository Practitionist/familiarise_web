import { z } from "zod";

import { isIsoCountryCode } from "@/lib/compliance/iso-countries";

/**
 * An organisation's registered address as a PATCH writes it, mirroring CHECK
 * organization_tax_info_address_complete so a bad body is a 400, not a 500:
 * line 1, city and country arrive together or all null; in India the postal code
 * is a 6-digit PIN and the state is `gstStateCode`, elsewhere the postal code is
 * optional free text and the state or province is `registeredRegion`.
 */
export const REGISTERED_ADDRESS_PATCH_FIELDS = {
  registeredAddressLine1: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .nullable()
    .optional(),
  registeredAddressLine2: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .nullable()
    .optional(),
  registeredCity: z.string().trim().min(1).max(50).nullable().optional(),
  registeredRegion: z.string().trim().min(1).max(50).nullable().optional(),
  registeredPostalCode: z.string().trim().min(1).max(12).nullable().optional(),
  registeredCountryCode: z
    .string()
    .refine(isIsoCountryCode, "INVALID_COUNTRY_CODE")
    .nullable()
    .optional(),
};

export const REGISTERED_ADDRESS_INCOMPLETE = {
  message: "ADDRESS_INCOMPLETE",
  path: ["registeredAddressLine1"],
};

export const REGISTERED_ADDRESS_NOT_INDIAN_SHAPE = {
  message: "INVALID_PINCODE",
  path: ["registeredPostalCode"],
};

type AddressPatch = {
  registeredAddressLine1?: string | null;
  registeredAddressLine2?: string | null;
  registeredCity?: string | null;
  registeredRegion?: string | null;
  registeredPostalCode?: string | null;
  registeredCountryCode?: string | null;
};

/** PURE. True when a body leaves the address alone, sets it whole, or clears it whole. */
export function registeredAddressIsWhole(v: AddressPatch): boolean {
  const parts = [
    v.registeredAddressLine1,
    v.registeredAddressLine2,
    v.registeredCity,
    v.registeredRegion,
    v.registeredPostalCode,
    v.registeredCountryCode,
  ];
  if (parts.every((part) => part === undefined)) return true;
  const required = [
    v.registeredAddressLine1,
    v.registeredCity,
    v.registeredCountryCode,
  ];
  if (required.every((part) => part === null)) {
    return (
      (v.registeredAddressLine2 ?? null) === null &&
      (v.registeredRegion ?? null) === null &&
      (v.registeredPostalCode ?? null) === null
    );
  }
  return required.every((part) => typeof part === "string");
}

/** PURE. An Indian address has a 6-digit PIN and no region: its state is `gstStateCode`. */
export function registeredAddressFitsCountry(v: AddressPatch): boolean {
  if (v.registeredCountryCode !== "IN") return true;
  return (
    /^[1-9][0-9]{5}$/.test(v.registeredPostalCode ?? "") &&
    (v.registeredRegion ?? null) === null
  );
}
