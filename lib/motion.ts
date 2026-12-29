/**
 * How an onboarding step comes and goes: a short fade with a slight rise. Every
 * caller reads `useReducedMotion` and drops it entirely when the system asks.
 */

import type { Target, Transition } from "framer-motion";

export const stepHidden: Target = { opacity: 0, y: 12 };
export const stepVisible: Target = { opacity: 1, y: 0 };
export const stepGone: Target = { opacity: 0 };

export const stepTransition: Transition = {
  duration: 0.3,
  ease: [0.32, 0.72, 0, 1],
};
