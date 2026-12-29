import { z } from "zod";

export const DISPLAY_NAME_MAX = 80;

// The name is greeted in mail we send to any address typed at sign-up, and
// mail clients auto-link URLs, emails and phone numbers.
const CONTROL_CHARS = /[\p{Cc}\p{Cf}]/u;
// Joiners that several Indian scripts need to spell a name correctly.
const INDIC_JOINERS =
  /(?<=[\p{Script=Devanagari}\p{Script=Bengali}\p{Script=Gurmukhi}\p{Script=Gujarati}\p{Script=Oriya}\p{Script=Tamil}\p{Script=Telugu}\p{Script=Kannada}\p{Script=Malayalam}\p{Script=Sinhala}])[\u200C\u200D]/gu;
// "Dr.Meera" and "K.Raman" read as links; the space they lack makes them names.
const GLUED_TITLE =
  /(?<![\p{L}\p{N}])(\p{L}|dr|mr|mrs|ms|prof|er|adv|ca|smt|shri|sri|sh|pt|md|mohd|capt|col|maj|lt|gen|rev|fr|st)\.(?=\p{L}{2})/giu;
const LINK_LIKE = /:\/\/|www\.|@|[\p{L}\p{N}-]\.[\p{L}]{2,}/iu;
const PHONE_LIKE = /\d{5,}/;

/** A display name: 1–80 characters, no control characters, links or phone numbers. */
export const DisplayNameSchema = z
  .string()
  .trim()
  .min(1, "Enter your name.")
  // Before the limit: the form sends the result and the server parses it again.
  .transform((name) => name.replace(GLUED_TITLE, "$1. "))
  .refine((name) => [...name].length <= DISPLAY_NAME_MAX, {
    message: `Use at most ${DISPLAY_NAME_MAX} characters.`,
  })
  .refine((name) => !CONTROL_CHARS.test(name.replace(INDIC_JOINERS, "")), {
    message: "Remove the hidden or control characters from your name.",
  })
  .refine((name) => !LINK_LIKE.test(name) && !PHONE_LIKE.test(name), {
    message: "Your name can't contain links, email addresses or phone numbers.",
  });
