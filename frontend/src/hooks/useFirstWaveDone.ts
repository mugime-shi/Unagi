import { useSyncExternalStore } from "react";
import { isFirstWaveDone, subscribeFirstWave } from "../utils/loadPhase";

/** True once the first-wave requests have settled (or the fallback timeout hit). */
export function useFirstWaveDone(): boolean {
  return useSyncExternalStore(subscribeFirstWave, isFirstWaveDone, () => false);
}
