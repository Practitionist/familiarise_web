/** Where a class's series opens in the console. */
export const classSeriesHref = (basePath: string, classId: string) =>
  `${basePath}/appointments/series/${encodeURIComponent(classId)}`;
