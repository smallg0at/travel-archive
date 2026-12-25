/**
 * When the Generate page's candidate-trip card may be on screen.
 *
 * The card is a sibling of the job forms rather than a child of the trip form,
 * so tab switches have to hide it explicitly. It belongs only to the Trip tab,
 * never to a local-source form, and only while loading or when at least one
 * suggestion is actually listed.
 */
export type TripSuggestionPhase =
  | { status: "loading" }
  | { status: "failed" }
  | { status: "empty" }
  | { status: "ready"; count: number };

export function shouldShowTripSuggestions(
  activeTab: string | undefined,
  localMode: boolean,
  phase: TripSuggestionPhase,
): boolean {
  if (localMode || activeTab !== "trip") return false;
  if (phase.status === "loading") return true;
  return phase.status === "ready" && phase.count > 0;
}
