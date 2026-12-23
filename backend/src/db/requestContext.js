import { AsyncLocalStorage } from 'async_hooks';

// Request-scoped context so database helpers can observe the originating
// HTTP request's abort signal without threading it through every call site.
//
// IMPORTANT: AsyncLocalStorage context is only propagated automatically across
// promise continuations and timers that are created *inside* the active scope.
// Native callbacks scheduled with `setImmediate` (and similar deferred
// scheduling paths) can run outside the ALS scope, which makes background log
// lines lose the originating request id and user and breaks trace correlation.
//
// RULE FOR NEW CODE: whenever you schedule deferred work (setImmediate,
// process.nextTick, queueMicrotask, timers, event emitter callbacks, etc.)
// from inside a request scope, wrap the callback with `bindContext(fn)` or use
// `scheduleWithContext(fn)` so the originating request context is preserved.
const storage = new AsyncLocalStorage();

export class RequestAbortedError extends Error {
  constructor(message = 'Request aborted by client') {
    super(message);
    this.name = 'RequestAbortedError';
    this.code = 'REQUEST_ABORTED';
  }
}

export function runWithRequestContext(context, fn) {
  return storage.run(context, fn);
}

export function getRequestContext() {
  return storage.getStore();
}

export function getRequestSignal() {
  return storage.getStore()?.signal;
}

export function throwIfAborted(signal = getRequestSignal()) {
  if (signal?.aborted) throw new RequestAbortedError();
}

/**
 * Captures the current AsyncLocalStorage store and returns a function that
 * runs `fn` inside that store. If no store is active, `fn` is returned as-is.
 *
 * Use this to bind callbacks that will be invoked later (e.g. by setImmediate,
 * process.nextTick, timers, or native/event-emitter callbacks) so they keep
 * the originating request context.
 */
export function bindContext(fn) {
  const store = storage.getStore();
  if (store === undefined) return fn;
  return function boundWithRequestContext(...args) {
    return storage.run(store, () => fn.apply(this, args));
  };
}

/**
 * Schedules `fn` to run on the next turn of the event loop via setImmediate,
 * preserving the current AsyncLocalStorage context.
 */
export function scheduleWithContext(fn) {
  const bound = bindContext(fn);
  return setImmediate(bound);
}

/**
 * Builds an AbortSignal that fires when the client disconnects before the
 * response has been fully sent.
 */
export function createRequestAbortSignal(req, res) {
  const controller = new AbortController();
  const abort = () => {
    if (!res.writableFinished && !controller.signal.aborted) {
      controller.abort(new RequestAbortedError());
    }
  };
  req.on('aborted', abort);
  res.on('close', abort);
  return controller.signal;
}