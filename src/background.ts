import type { Background } from "./types.ts";

export function sameBackground(a: Background, b: Background): boolean {
  if (a.color.toLowerCase() !== b.color.toLowerCase()) return false;
  if ((a.image ?? null) !== (b.image ?? null)) return false;
  if (!a.gradient && !b.gradient) return true;
  if (!a.gradient || !b.gradient) return false;
  return a.gradient.from.toLowerCase() === b.gradient.from.toLowerCase() && a.gradient.to.toLowerCase() === b.gradient.to.toLowerCase();
}

/** A dot only when this viewer is covering someone else's different background. */
export function overrideShowsDot(own: Background, override: Background | null | undefined, viewingSelf: boolean): boolean {
  if (viewingSelf || !override) return false;
  return !sameBackground(own, override);
}

export type ViewerIdentity = {
  mode: "google" | "dev" | null;
  personId: string | null;
  accountKey: string | null;
};

/** Which saved board this browser is looking at. Google accounts sync; a local person stays on this device. */
export function viewerBackgroundScope(identity: ViewerIdentity): { kind: "device" } | { kind: "viewer"; id: string } | { kind: "account"; id: string } {
  if (identity.mode === "google" && identity.accountKey) return { kind: "account", id: identity.accountKey };
  if (identity.mode === "dev" && identity.personId) return { kind: "viewer", id: identity.personId };
  return { kind: "device" };
}
