import { setImmediate as yieldToEventLoop } from 'node:timers/promises';

export const EXECUTION_CHECKPOINT_INTERVAL = 256;

export function shouldYieldForEvents(work: number): boolean {
  return work > 0 && work % EXECUTION_CHECKPOINT_INTERVAL === 0;
}

export async function yieldForEvents(signal: AbortSignal): Promise<boolean> {
  await yieldToEventLoop();
  return !signal.aborted;
}
