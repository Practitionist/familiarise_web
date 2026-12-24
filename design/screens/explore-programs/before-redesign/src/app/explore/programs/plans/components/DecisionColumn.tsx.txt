"use client";

import type { ReactNode } from "react";
import { motion } from "framer-motion";

/** An event page's side column: the date, price and one action come first, on a phone before the content too. */
export function DecisionColumn({
  decision,
  children,
}: Readonly<{ decision: ReactNode; children: ReactNode }>) {
  return (
    <motion.div
      className="contents lg:col-start-3 lg:row-start-1 lg:block"
      initial={{ opacity: 0, y: 20 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.5, delay: 0.1 }}
    >
      <div className="contents lg:sticky lg:top-24 lg:block lg:space-y-6">
        <div className="order-1">{decision}</div>
        <div className="order-3 space-y-6">{children}</div>
      </div>
    </motion.div>
  );
}
