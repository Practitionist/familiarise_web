import { isHostOrgsEnabled } from "@/lib/enterprise/feature-flag";
import { isPlatformGstRegistered } from "@/lib/pdf/supplier";

/** Wallet, invoice and licence billing are refused until the platform is GST-registered. */
export const orgBillingOpen = isPlatformGstRegistered();

export const orgBillingNotice = orgBillingOpen
  ? undefined
  : "Organisation billing (wallet, invoice and licence) opens soon. Until then, members pay for their own bookings.";

export const hostOrgsOpen = isHostOrgsEnabled();
