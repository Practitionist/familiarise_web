import { Hanken_Grotesk } from "next/font/google";

/** The headline font of the goal, offer and business pages. Kept out of `lib/fonts.ts` so other pages never load it. */
export const hanken = Hanken_Grotesk({
  subsets: ["latin"],
  weight: "800",
  variable: "--font-hanken",
  display: "swap",
});
