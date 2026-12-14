/** A year with fewer photos than this opens as one timeline instead of months. */
export const YEAR_VIEW_THRESHOLD = 100;

/** Small years are scanned faster from one page; large years keep their month tree. */
export function usesYearView(photoCount: number): boolean {
  return Number.isFinite(photoCount) && photoCount < YEAR_VIEW_THRESHOLD;
}
