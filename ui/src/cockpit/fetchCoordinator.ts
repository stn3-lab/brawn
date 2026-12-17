/**
 * Concurrency guard for the cockpit's polled read.
 *
 * A forced refresh that arrives while a poll is in flight must never leave its
 * promise pending forever. The coordinator coalesces it into a follow-up read
 * once the current request settles, then resolves every queued caller with
 * that fresh snapshot. Non-forced callers simply observe the current snapshot.
 */

export interface FetchRequestContext {
  /** Monotonic id for this host request (not the caller's selection token). */
  requestId: number;
  /** True when a forced refresh was queued while this request was in flight. */
  superseded(): boolean;
  /** True for the follow-up read issued after a queued forced refresh. */
  followUp: boolean;
  /** Aborted immediately if this request is superseded or cancelled on hide/unload. */
  signal: AbortSignal;
}

export interface FetchCoordinatorOptions<T> {
  /** Latest committed value, used for non-forced/no-op reads. */
  current(): T | null;
  /**
   * Performs one host request. The context lets a session-aware caller bail out
   * before committing when a newer selection superseded this request. The
   * follow-up after a forced refresh always calls `run` again, so the request
   * arguments are rebuilt from the *current* user selection.
   */
  run(context: FetchRequestContext): Promise<T | null>;
  /** Called after a successful fresh response is committed. */
  onFresh?(value: T | null): void;
}

export interface FetchCoordinator<T> {
  fetch(options?: { force?: boolean }): Promise<T | null>;
  /** Abort any in-flight request and cancel queued follow-up reads. */
  abort(): void;
  isPolling(): boolean;
  pendingCount(): number;
}

export function createFetchCoordinator<T>(
  options: FetchCoordinatorOptions<T>,
): FetchCoordinator<T> {
  let polling = false;
  let pendingForce = false;
  let sequence = 0;
  let requestId = 0;
  let activeController: AbortController | null = null;
  const resolvers: Array<(value: T | null) => void> = [];

  const current = (): T | null => {
    try {
      return options.current();
    } catch {
      return null;
    }
  };

  const settle = (resolve: (value: T | null) => void, value: T | null): void => {
    try {
      resolve(value);
    } catch {
      /* a single broken caller must never strand the rest of the queue */
    }
  };

  const read = async (force: boolean, followUp = false): Promise<T | null> => {
    if (force) {
      sequence += 1;
      if (polling) {
        pendingForce = true;
        // Abort the superseded in-flight request immediately so stale/hung
        // HTTP/1.1 sockets never stall the forced refresh or pile up.
        activeController?.abort();
        return new Promise<T | null>((resolve) => resolvers.push(resolve));
      }
    } else if (polling) {
      return current();
    }

    const requestSequence = sequence;
    const controller = new AbortController();
    activeController = controller;
    const context: FetchRequestContext = {
      requestId: ++requestId,
      superseded: () => requestSequence !== sequence,
      followUp,
      signal: controller.signal,
    };
    const active = resolvers.splice(0);
    polling = true;
    let result = current();
    let fresh = false;
    try {
      const next = await options.run(context);
      if (next !== null) {
        // A superseded response is still real data: return it to this caller
        // instead of a stale snapshot, then let the follow-up settle the
        // queued forced callers with the newest response. The response must
        // never be reported as `fresh`, so onFresh cannot commit it.
        result = next;
        fresh = requestSequence === sequence && !context.superseded();
      }
      return result;
    } catch {
      return result;
    } finally {
      if (activeController === controller) {
        activeController = null;
      }
      polling = false;
      let settled = result;
      if (pendingForce) {
        pendingForce = false;
        // Drain the queued force callers with a genuinely fresh snapshot. The
        // follow-up handles any request that arrives while it is running.
        // Isolate it: a throwing follow-up/onFresh must never strand callers.
        try {
          settled = await read(true, true);
        } catch {
          settled = current();
        }
      }
      const stragglers = resolvers.splice(0);
      for (const resolve of active) settle(resolve, settled);
      for (const resolve of stragglers) settle(resolve, settled);
      if (fresh) {
        try {
          options.onFresh?.(result);
        } catch {
          /* a UI repaint failure must not reject the fetch */
        }
      }
    }
  };

  return {
    fetch: (fetchOptions = {}) => read(Boolean(fetchOptions.force)),
    abort: () => {
      sequence += 1;
      pendingForce = false;
      activeController?.abort();
    },
    isPolling: () => polling,
    pendingCount: () => resolvers.length,
  };
}
