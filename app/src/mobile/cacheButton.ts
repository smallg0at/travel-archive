/**
 * The state of the phone's "download all months" control. A full cache must
 * not keep a primary call to action that asks for work already done.
 */
export interface CacheButtonState {
  complete: boolean;
  secondary: boolean;
  disabled: boolean;
}

export function cacheButtonState(keptMonths: number, totalMonths: number, caching: boolean): CacheButtonState {
  const complete = totalMonths > 0 && keptMonths >= totalMonths;
  return {
    complete,
    secondary: complete,
    disabled: caching || complete,
  };
}
