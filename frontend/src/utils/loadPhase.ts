// Initial load is split in two waves. After idle only one Lambda instance is
// warm, so firing every request at once cold-starts ~15 instances in parallel
// (~2 s each). Wave 1 (what the Overview shows first) goes immediately; wave 2
// waits for it to settle and then reuses the warm instances.

const FALLBACK_MS = 4000;

let done = false;
let timer: ReturnType<typeof setTimeout> | null = null;
const listeners = new Set<() => void>();

export function markFirstWaveDone(): void {
  if (done) return;
  done = true;
  if (timer !== null) {
    clearTimeout(timer);
    timer = null;
  }
  listeners.forEach((l) => l());
}

export function isFirstWaveDone(): boolean {
  return done;
}

export function subscribeFirstWave(listener: () => void): () => void {
  listeners.add(listener);
  // Never wait forever if wave 1 hangs
  if (!done && timer === null) {
    timer = setTimeout(markFirstWaveDone, FALLBACK_MS);
  }
  return () => {
    listeners.delete(listener);
  };
}

/** Test helper: back to the initial (not done) state. */
export function resetFirstWave(): void {
  done = false;
  if (timer !== null) {
    clearTimeout(timer);
    timer = null;
  }
  listeners.clear();
}
