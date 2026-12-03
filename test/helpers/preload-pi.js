import { piSupported, preloadPi } from '../../src/pi-runtime.js';

/** Load the same Pi modules the product path imports before a focused test run. */
export async function ensurePiPreloaded() {
  if (!piSupported()) return false;
  await preloadPi();
  return true;
}
