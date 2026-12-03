import { ApiError } from "./api";

const retryDelaysMs = [1_000, 2_000, 4_000] as const;
const attemptTimeoutMs = 15_000;

function abortReason(signal: AbortSignal) {
  return signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
}

function attemptWithTimeout<T>(operation: () => Promise<T>, signal: AbortSignal) {
  signal.throwIfAborted();
  let timeout: ReturnType<typeof setTimeout>;
  let abort: (() => void) | undefined;
  const pending = Promise.resolve().then(operation);
  const deadline = new Promise<never>((_resolve, reject) => {
    timeout = setTimeout(
      () => reject(new TypeError("Workbook save request timed out after 15 seconds.")),
      attemptTimeoutMs,
    );
  });
  const cancelled = new Promise<never>((_resolve, reject) => {
    abort = () => reject(abortReason(signal));
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
  return Promise.race([pending, deadline, cancelled]).finally(() => {
    clearTimeout(timeout);
    if (abort) signal.removeEventListener("abort", abort);
  });
}

/** One timed initial attempt plus three backoff retries; reuse the same operation ID. */
export async function retryWorkbookSave<T>(
  operation: () => Promise<T>,
  signal: AbortSignal,
  waiting: (attempt: number) => void,
): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    signal.throwIfAborted();
    try {
      return await attemptWithTimeout(operation, signal);
    } catch (error) {
      // Application rejections (including stale versions/auth) need human resolution.
      if (
        !(error instanceof TypeError) ||
        error instanceof ApiError ||
        attempt === retryDelaysMs.length ||
        signal.aborted
      ) {
        throw error;
      }
      waiting(attempt + 1);
      await new Promise<void>((resolve, reject) => {
        const cancel = () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", cancel);
          reject(abortReason(signal));
        };
        const timer = setTimeout(() => {
          signal.removeEventListener("abort", cancel);
          resolve();
        }, retryDelaysMs[attempt]!);
        signal.addEventListener("abort", cancel, { once: true });
        if (signal.aborted) cancel();
      });
    }
  }
}
