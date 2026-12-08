import { z } from "zod";

/**
 * An organisation's registered address as a PATCH writes it: line 1, city and
 * PIN arrive together or all null, mirroring CHECK
 * organization_tax_info_address_complete so a bad body is a 400, not a 500.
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
  registeredPincode: z
    .string()
    .regex(/^[1-9][0-9]{5}$/, "INVALID_PINCODE")
    .nullable()
    .optional(),
};

export const REGISTERED_ADDRESS_INCOMPLETE = {
  message: "ADDRESS_INCOMPLETE",
  path: ["registeredAddressLine1"],
};

type AddressPatch = {
  registeredAddressLine1?: string | null;
  registeredAddressLine2?: string | null;
  registeredCity?: string | null;
  registeredPincode?: string | null;
};

/** PURE. True when a body leaves the address alone, sets it whole, or clears it whole. */
export function registeredAddressIsWhole(v: AddressPatch): boolean {
  const parts = [
    v.registeredAddressLine1,
    v.registeredAddressLine2,
    v.registeredCity,
    v.registeredPincode,
  ];
  if (parts.every((part) => part === undefined)) return true;
  const required = [
    v.registeredAddressLine1,
    v.registeredCity,
    v.registeredPincode,
  ];
  if (required.every((part) => part === null)) {
    return (
      v.registeredAddressLine2 === null ||
      v.registeredAddressLine2 === undefined
    );
  }
  return required.every((part) => typeof part === "string");
}
