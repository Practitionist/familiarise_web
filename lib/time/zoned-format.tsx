"use client";

import { createContext, useCallback, useContext, type ReactNode } from "react";
import { format } from "date-fns";

import { useDisplayZone, type DisplayZone } from "./use-display-zone";
import { formatInViewerZone } from "./viewer-zone";

const DisplayZoneContext = createContext<string | null>(null);
const ZoneSwitchContext = createContext<DisplayZone | null>(null);

/**
 * #1527 QA — pins every nested `useZonedFormat` to the zone the RSC page read
 * (`getViewerZone`), so the server render and hydration print one wall clock
 * instead of Netlify's UTC vs the browser's zone (hydration error #418).
 */
export function DisplayZoneProvider({
  zone,
  children,
}: Readonly<{ zone: string; children: ReactNode }>) {
  return (
    <DisplayZoneContext.Provider value={zone}>
      {children}
    </DisplayZoneContext.Provider>
  );
}

/**
 * A `DisplayZoneProvider` whose viewer may switch to the device's zone. It wraps
 * the whole page, so the switch, wherever it is drawn, moves every time on it.
 */
export function SwitchableZoneProvider({
  zone,
  children,
}: Readonly<{ zone: string; children: ReactNode }>) {
  const display = useDisplayZone(zone);
  return (
    <ZoneSwitchContext.Provider value={display}>
      <DisplayZoneProvider zone={display.zone}>{children}</DisplayZoneProvider>
    </ZoneSwitchContext.Provider>
  );
}

/** The page's zone switch, or null on a page without one. */
export function useZoneSwitch(): DisplayZone | null {
  return useContext(ZoneSwitchContext);
}

/**
 * The zone a `DisplayZoneProvider` above pinned, or null without one. A
 * surface that names its zone or offers a switch reads it here so the label
 * and the times underneath come from the same value.
 */
export function useProvidedZone(): string | null {
  return useContext(DisplayZoneContext);
}

/**
 * A date-fns style `format(date, pattern)` in the provided viewer zone.
 * Without a provider it keeps the runtime zone, the pre-#1527 behaviour of
 * the surfaces that have not been seeded with a zone yet.
 */
export function useZonedFormat(): (
  date: Date | string | number,
  pattern: string,
) => string {
  const zone = useContext(DisplayZoneContext);
  return useCallback(
    (date: Date | string | number, pattern: string) =>
      zone
        ? formatInViewerZone(date, zone, pattern)
        : format(new Date(date), pattern),
    [zone],
  );
}
