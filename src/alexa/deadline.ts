/**
 * Alexa drops a response that takes longer than about eight seconds, so every
 * slow step on the voice path is raced against a deadline. The promise keeps
 * running after a timeout; the caller decides what to do with it.
 */

export type Settled<T> = { status: "done"; value: T } | { status: "error"; error: unknown } | { status: "timeout" };

export function settleWithin<T>(promise: Promise<T>, ms: number): Promise<Settled<T>> {
  return new Promise<Settled<T>>((resolve) => {
    const timer = setTimeout(() => resolve({ status: "timeout" }), Math.max(0, ms));
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve({ status: "done", value });
      },
      (error: unknown) => {
        clearTimeout(timer);
        resolve({ status: "error", error });
      },
    );
  });
}
