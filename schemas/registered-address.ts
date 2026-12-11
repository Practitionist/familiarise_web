import * as z from "zod";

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

// Read the code from here: zod takes `message` off the params object it is given.
const ADDRESS_INCOMPLETE = "ADDRESS_INCOMPLETE";

export const REGISTERED_ADDRESS_INCOMPLETE = {
  message: ADDRESS_INCOMPLETE,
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

/** The address a form sends; the create and PATCH routes apply the same fields and rules. */
export const RegisteredAddressSchema = z
  .object(REGISTERED_ADDRESS_PATCH_FIELDS)
  .refine(registeredAddressIsWhole, REGISTERED_ADDRESS_INCOMPLETE)
  .refine(registeredAddressFitsCountry, REGISTERED_ADDRESS_NOT_INDIAN_SHAPE);

/** The address fields as a person types them; blank means not given. */
export const RegisteredAddressFormSchema = z.object({
  line1: z.string(),
  line2: z.string(),
  city: z.string(),
  region: z.string(),
  postalCode: z.string(),
  countryCode: z.string(),
});
export type RegisteredAddressForm = z.infer<typeof RegisteredAddressFormSchema>;

export const BLANK_INDIAN_ADDRESS: RegisteredAddressForm = {
  line1: "",
  line2: "",
  city: "",
  region: "",
  postalCode: "",
  countryCode: "IN",
};

/** PURE. The request fields for a typed address; null when only the country is set. */
export function registeredAddressBody(form: RegisteredAddressForm) {
  const given = (value: string) => value.trim() || null;
  const inIndia = form.countryCode === "IN";
  const { line1, line2, city, region, postalCode } = form;
  if (![line1, line2, city, region, postalCode].some(given)) return null;
  return {
    registeredAddressLine1: given(line1),
    registeredAddressLine2: given(line2),
    registeredCity: given(city),
    registeredRegion: inIndia ? null : given(region),
    // A PIN is often typed as "560 035".
    registeredPostalCode: given(
      inIndia ? postalCode.replace(/\s/g, "") : postalCode,
    ),
    registeredCountryCode: given(form.countryCode),
  };
}

/** PURE. The first rule a typed address breaks, as an error code; null when it can be saved. */
export function registeredAddressIssue(
  form: RegisteredAddressForm,
): string | null {
  const body = registeredAddressBody(form);
  if (!body) return ADDRESS_INCOMPLETE;
  const parsed = RegisteredAddressSchema.safeParse(body);
  return parsed.success ? null : parsed.error.issues[0].message;
}
