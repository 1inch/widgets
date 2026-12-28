/**
 * The bridge connection state machine, framework-free.
 *
 * Loads the widget loader once, keeps one hidden iframe for the active
 * integrator, and routes calls onto it. An adapter owns only the two things
 * that need a framework: where the "enabled" and "active integrator" values come
 * from, and when to dispose. Everything that is hard to get right — one loader
 * instance, one iframe per key, a request that is mid-flight when the key
 * changes, abort propagation, the retry ceiling — lives here once.
 *
 * Server rendering never reads `window` or `document`; construct the client with
 * `isBrowser: false` and every call rejects without touching the DOM.
 */

import { isGatewayPath, normalizeFetchInit, type WidgetBridgeFetchInit } from "./widget-bridge-fetch";
import { sanitizeBridgeHeaders } from "./widget-bridge-request";
import {
  bridgeRequestKey,
  bridgeResponseFromTransport,
  bufferBridgeResponse,
  DEFAULT_RETRY_POLICY,
  InflightCoalescer,
  isIdempotentMethod,
  isRetryableStatus,
  nextDelay,
  parseRetryAfter,
  readHeader,
  readLimitBucket,
  readRefusalCode,
  responseWithVisibleRetryAfter,
  RETRY_AFTER_HEADER,
  toBridgeResponse,
  WidgetBridgeRateLimitError,
  type BufferedBridgeResponse,
  type WidgetBridgeRetryPolicy
} from "./widget-bridge-retry";
import type { WidgetBridgeGetSessionToken } from "./widget-bridge-session";
import { bridgeRequestUrl } from "./widget-bridge-url";

/** The bridge's own view of a connection, as the loader hands it over. */
interface WidgetBridgeConnectOptions {
  widgetOrigin: string;
  auth: {
    publishableKey: string;
    getSessionToken?: WidgetBridgeGetSessionToken;
  };
}

interface WidgetBridgeConnection {
  ready: Promise<void>;
  fetch: (path: string, init?: WidgetBridgeFetchInit) => Promise<Response>;
  disconnect: () => void;
}

interface WidgetBridgeHostApi {
  connect: (options: WidgetBridgeConnectOptions) => WidgetBridgeConnection;
}

interface ActiveConnection {
  key: string;
  handle: WidgetBridgeConnection;
}

interface Opening {
  readonly key: string;
  readonly generation: number;
  readonly promise: Promise<WidgetBridgeConnection>;
  readonly resolve: (handle: WidgetBridgeConnection) => void;
  readonly reject: (error: unknown) => void;
  handle: WidgetBridgeConnection | null;
}

const MAX_KEY_SWITCHES = 8;

/** Rejection text once {@link WidgetBridgeClient.dispose} has run. */
const DISPOSED_MESSAGE = "Widget bridge has been disposed.";

/** Rejection text for a call aborted by an explicit {@link WidgetBridgeClient.disconnect}. */
function disconnectingError(): Error {
  return new Error("Widget bridge was disconnected.");
}

/** Everything the client needs from its host, with none of the host's reactivity. */
export interface WidgetBridgeClientOptions {
  /** Origin that serves `loader.js`. Normalized to its origin on first use. */
  widgetOrigin: string;
  /** Integrator id to publishable key. */
  publishableKeys: Readonly<Record<string, string>>;
  /** Absolute origin and path prefix to match, for example `https://proxy.example/v2.0`. */
  upstreamPrefix: string;
  /** Whether this is a browser. `false` makes every call reject and never touches the DOM. */
  isBrowser: boolean;
  /** Present only for an integrator that has its own backend. */
  getSessionToken?: WidgetBridgeGetSessionToken;
  /**
   * Tuning for the 429 policy. Omitted fields keep {@link DEFAULT_RETRY_POLICY}.
   * Set `maxAttempts: 1` to disable retrying; coalescing is separate.
   */
  retry?: Partial<WidgetBridgeRetryPolicy>;
  /**
   * Share one bridge call between identical concurrent reads. Defaults to `true`.
   * Turn it off for a surface that must issue every read it is asked for.
   */
  coalesceReads?: boolean;
}
/**
 * Owns the loader script, the hidden iframe and the in-flight calls.
 *
 * The host drives it through {@link setEnabled} and {@link setIntegratorKey} and
 * must call {@link dispose} on teardown. A request that is in flight while the
 * integrator changes waits for the new connection and is not sent with the
 * previous publishable key.
 */
export class WidgetBridgeClient {
  private enabled = false;
  private integratorKey: string | null = null;
  private generation = 0;
  private connection: ActiveConnection | null = null;
  private opening: Opening | null = null;
  private loader: Promise<WidgetBridgeHostApi> | null = null;
  private readonly inflight = new Set<AbortController>();
  private disposed = false;
  /** Counts explicit {@link disconnect} calls, so an aborted call can tell why it stopped. */
  private manualDisconnects = 0;
  private publishableKeys: Readonly<Record<string, string>>;
  private sessionTokenHook: WidgetBridgeGetSessionToken | undefined;
  private readonly retryPolicy: WidgetBridgeRetryPolicy;
  private readonly coalescer = new InflightCoalescer<Response | BufferedBridgeResponse>();
  /**
   * The one function the loader is ever handed. It looks the hook up at call
   * time, so a proactive refresh or a 401 retry after {@link setSessionTokenHook}
   * mints with the current closure rather than the one captured at connect time.
   */
  private readonly sessionTokenDelegate: WidgetBridgeGetSessionToken = (request) => {
    const hook = this.sessionTokenHook;
    if (!hook) {
      return Promise.reject(new Error("Widget bridge has no session token hook for the active integrator."));
    }
    return hook(request);
  };

  constructor(private readonly options: WidgetBridgeClientOptions) {
    this.publishableKeys = options.publishableKeys;
    this.sessionTokenHook = options.getSessionToken;
    this.retryPolicy = { ...DEFAULT_RETRY_POLICY, ...options.retry };
  }

  /** True once {@link dispose} has run. A disposed client refuses every call for good. */
  get isDisposed(): boolean {
    return this.disposed;
  }

  /**
   * Replaces the integrator-to-key map without rebuilding the client.
   *
   * A React host usually passes `publishableKeys` as an inline object literal, so
   * its identity changes on every parent render. The map is read only at connect
   * time, so swapping it in place keeps the client — and therefore the iframe,
   * the in-flight calls and every hook identity — stable across renders.
   */
  setPublishableKeys(publishableKeys: Readonly<Record<string, string>>): void {
    this.publishableKeys = publishableKeys;
  }

  /**
   * Replaces the session hook in place, for the same reason as
   * {@link setPublishableKeys}.
   *
   * A swapped hook reaches the iframe without a reconnect, because the loader
   * was handed {@link sessionTokenDelegate} and that reads the hook at call
   * time. Adding or removing the hook is a different matter: it changes the
   * mode the loader was connected in — backend-minted sessions versus none — so
   * an open bridge reconnects, the same way an integrator change does.
   */
  setSessionTokenHook(getSessionToken: WidgetBridgeGetSessionToken | undefined): void {
    const modeChanged = (this.sessionTokenHook !== undefined) !== (getSessionToken !== undefined);
    this.sessionTokenHook = getSessionToken;
    if (!modeChanged || !this.enabled) return;
    if (!this.connection && !this.opening) return;
    const key = this.integratorKey;
    if (!key) return;
    this.dropConnection();
    void this.connectionFor(key).catch(() => undefined);
  }

  /** True when a browser request should be taken off the normal HTTP chain. */
  intercepts(url: string): boolean {
    if (!this.options.isBrowser || !this.enabled || this.disposed) return false;
    return bridgeRequestUrl(url, this.options.upstreamPrefix) !== null;
  }

  /** Turns bridging on and off. Switching off disconnects and aborts in-flight calls. */
  setEnabled(enabled: boolean): void {
    if (this.disposed || this.enabled === enabled) return;
    this.enabled = enabled;
    if (!enabled) this.dropConnection();
  }

  /**
   * Names the active integrator, a key of `publishableKeys`.
   * A change reconnects eagerly only when a connection already exists, so an
   * idle adapter stays lazy until the next request.
   */
  setIntegratorKey(key: string): void {
    if (this.disposed || this.integratorKey === key) return;
    const reconnect = this.enabled && (this.connection !== null || this.opening !== null);
    this.integratorKey = key;
    if (!reconnect) return;
    this.dropConnection();
    void this.connectionFor(key).catch(() => undefined);
  }

  /**
   * Sends one gateway call over the bridge.
   * `path` is a relative gateway path; query values travel separately so they
   * cannot be smuggled through a URL.
   */
  fetch(path: string, init?: WidgetBridgeFetchInit): Promise<Response> {
    if (this.disposed) return Promise.reject(new Error(DISPOSED_MESSAGE));
    if (!this.options.isBrowser) {
      return Promise.reject(new Error("Widget bridge is unavailable during server rendering."));
    }
    if (!isGatewayPath(path)) {
      return Promise.reject(
        new Error("Widget bridge fetch path must be a relative gateway path. Pass query parameters separately.")
      );
    }
    let normalized: WidgetBridgeFetchInit | undefined;
    try {
      normalized = normalizeFetchInit(init);
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error("Widget bridge request was rejected."));
    }
    return this.send(path, normalized);
  }

  /**
   * Opens the connection ahead of the first call, for a host that wants to show
   * a ready state. Resolves once the iframe has handshaken; rejects with the
   * reason it could not. Calling it while a connection exists resolves at once.
   */
  async connect(): Promise<void> {
    if (this.disposed) throw new Error(DISPOSED_MESSAGE);
    if (!this.options.isBrowser) throw new Error("Widget bridge is unavailable during server rendering.");
    if (!this.enabled) throw new Error("Widget bridge is disabled.");
    await this.connectionFor(this.requireKey());
  }

  /**
   * Drops the open connection and aborts its in-flight calls, leaving the
   * enabled flag and the integrator key as they are, so the next call
   * reconnects on demand.
   *
   * A call already in flight rejects rather than following the key-switch retry
   * path: an explicit disconnect is the host saying "stop", not "use the other
   * integrator". Only the next `fetch` reconnects.
   */
  disconnect(): void {
    if (!this.connection && !this.opening) return;
    this.manualDisconnects += 1;
    this.dropConnection();
  }

  /**
   * Terminal. Disconnects, aborts in-flight calls, and refuses every later call
   * so a disposed client can never open another iframe.
   *
   * Clearing `enabled` and setting `disposed` before dropping is what makes it
   * terminal: without it, a call that was in flight re-enters `connectionFor`
   * on the generation bump and opens a second connection that nothing owns.
   * Safe to call twice.
   */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.enabled = false;
    this.loader = null;
    this.dropConnection();
  }

  /**
   * One logical call: coalesced when it is a read, retried per the 429 policy.
   *
   * Both belong here rather than in an adapter, so Angular and React inherit one
   * implementation. Coalescing wraps the retry loop, not the other way round: two
   * identical reads share one attempt sequence, so a refusal is waited out once.
   */
  private send(path: string, init: WidgetBridgeFetchInit | undefined): Promise<Response> {
    const method = init?.method ?? "GET";
    // Coalescing is a read-side fairness win: only a method whose repetition
    // changes nothing on the server may share one in-flight answer.
    const coalesce = this.options.coalesceReads !== false && isIdempotentMethod(method);
    if (!coalesce) return this.withRetry(path, init);

    // The key names the connection as well as the request: two calls under
    // different publishable keys are different sessions and must not share an
    // answer, and a key switch mid-flight must not join the old iframe's call.
    const key = `${this.generation}\u0000${this.integratorKey ?? ""}\u0000${bridgeRequestKey({
      method,
      path,
      ...(init?.query ? { query: init.query } : {}),
      ...(init?.body !== undefined ? { body: init.body } : {}),
      ...(init?.headers ? { headers: init.headers } : {})
    })}`;

    return this.coalescer
      .join(
        key,
        async (signal, context) => {
          const response = await this.withRetry(path, withSignal(init, signal));
          // Close before deciding: a caller that arrives between this point and
          // the answer must not attach to a result it would have to share.
          context.close();
          // A lone caller keeps the transport's own Response. Only a shared call
          // buffers, because a Response body can be read once.
          return context.shared() ? bufferBridgeResponse(response) : response;
        },
        init?.signal
      )
      .then((result) => (result instanceof Response ? result : toBridgeResponse(result)));
  }

  /**
   * Issues a call, waiting out a `429` the policy is willing to wait for.
   *
   * A `429` is retried on every route and from every upstream, because the
   * gateway answered it before running the request: a replay cannot duplicate an
   * order, a transaction or a charge. Any other answer — a `401`, a `403`, a
   * `5xx`, a transport failure — is returned on the first response, because it
   * may follow execution.
   *
   * The wait is `Retry-After` when the gateway sent one, jittered backoff when it
   * did not, and a refusal the caller can render when the advertised wait is
   * longer than an interactive call may block for. That last case rejects with
   * {@link WidgetBridgeRateLimitError}, carrying the budget and the wait.
   */
  private async withRetry(path: string, init: WidgetBridgeFetchInit | undefined): Promise<Response> {
    const maxAttempts = Math.max(1, this.retryPolicy.maxAttempts);

    for (let attempt = 1; ; attempt += 1) {
      const response = await responseWithVisibleRetryAfter(await this.dispatch(path, init));
      if (!isRetryableStatus(response.status)) return response;

      // The last permitted attempt: stop and hand the refusal back.
      if (attempt >= maxAttempts) {
        throw await rateLimitError(response, attempt);
      }

      const advertised = parseRetryAfter(readHeader(response.headers, RETRY_AFTER_HEADER));
      const delay = nextDelay(attempt - 1, advertised, this.retryPolicy);
      // `null` means the advertised wait is longer than an interactive call may
      // block for. Surface it instead of hanging the caller's UI.
      if (delay === null) {
        throw await rateLimitError(response, attempt);
      }
      await this.wait(delay, init?.signal);
    }
  }

  /** Sleeps, rejecting at once when the caller aborts rather than after the wait. */
  private wait(ms: number, signal: AbortSignal | undefined): Promise<void> {
    if (ms <= 0) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      if (signal?.aborted) {
        reject(abortError(signal));
        return;
      }
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      const onAbort = (): void => {
        clearTimeout(timer);
        reject(abortError(signal as AbortSignal));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  /**
   * One bridge round trip: resolves the active connection and posts the request.
   * Retries and coalescing live in {@link send} / {@link withRetry}; this method
   * is the transport, and it still retries a key switch.
   */
  private async dispatch(path: string, init: WidgetBridgeFetchInit | undefined): Promise<Response> {
    const signal = init?.signal;
    for (let attempt = 0; attempt < MAX_KEY_SWITCHES; attempt += 1) {
      if (signal?.aborted) throw abortError(signal);
      if (this.disposed) throw new Error(DISPOSED_MESSAGE);
      if (!this.enabled) throw new Error("Widget bridge is disabled.");
      const key = this.requireKey();
      const generation = this.generation;
      const disconnectsAtStart = this.manualDisconnects;

      let handle: WidgetBridgeConnection;
      try {
        handle = await untilAbort(this.connectionFor(key), signal);
      } catch (error) {
        if (signal?.aborted) throw abortError(signal);
        if (this.stoppedByDisconnect(disconnectsAtStart)) throw disconnectingError();
        if (error instanceof WidgetBridgeSupersededError) continue;
        throw error;
      }

      if (signal?.aborted) throw abortError(signal);
      if (this.disposed) throw new Error(DISPOSED_MESSAGE);
      if (this.stoppedByDisconnect(disconnectsAtStart)) throw disconnectingError();
      if (!this.isCurrent(key, generation, handle)) continue;

      const controller = new AbortController();
      const onAbort = (): void => {
        controller.abort(signal?.reason);
      };
      signal?.addEventListener("abort", onAbort);
      this.inflight.add(controller);
      try {
        const pending: Promise<unknown> = handle.fetch(path, {
          ...init,
          headers: sanitizeBridgeHeaders(init?.headers),
          signal: controller.signal
        });
        const raw = await untilAbort(pending, signal);
        if (signal?.aborted) throw abortError(signal);
        // A dispose during the call is terminal, not a key switch to retry.
        if (this.disposed) throw new Error(DISPOSED_MESSAGE);
        if (this.stoppedByDisconnect(disconnectsAtStart)) throw disconnectingError();
        if (this.generation !== generation || this.integratorKey !== key || !this.enabled) continue;
        return bridgeResponseFromTransport(raw);
      } catch (error) {
        if (signal?.aborted) throw abortError(signal);
        // Both checked before the superseded test. A dispose and an explicit
        // disconnect abort exactly like a key switch, but they mean "stop", so
        // they must reject rather than loop into a new connection.
        if (this.disposed) throw new Error(DISPOSED_MESSAGE);
        if (this.stoppedByDisconnect(disconnectsAtStart)) throw disconnectingError();
        if (this.generation !== generation || error instanceof WidgetBridgeSupersededError) continue;
        if (!this.enabled) throw new Error("Widget bridge is disabled.");
        throw error;
      } finally {
        this.inflight.delete(controller);
        signal?.removeEventListener("abort", onAbort);
      }
    }
    throw new Error("Widget bridge integrator changed too many times.");
  }

  /** True when an explicit {@link disconnect} ran since the attempt started. */
  private stoppedByDisconnect(disconnectsAtStart: number): boolean {
    return this.manualDisconnects !== disconnectsAtStart;
  }

  private connectionFor(key: string): Promise<WidgetBridgeConnection> {
    if (this.disposed) return Promise.reject(new Error(DISPOSED_MESSAGE));
    if (!this.enabled) return Promise.reject(new Error("Widget bridge is disabled."));
    if (this.connection?.key === key) return Promise.resolve(this.connection.handle);
    if (this.opening?.key === key) return this.opening.promise;
    if (this.connection || this.opening) this.dropConnection();

    const publishableKey = this.publishableKeys[key];
    if (typeof publishableKey !== "string" || publishableKey.length === 0) {
      return Promise.reject(new Error(`Widget bridge has no publishable key for "${key}".`));
    }

    const session = createOpening(key, this.generation);
    this.opening = session;
    void this.connectHandle(session, publishableKey).then(
      (handle) => this.settleSession(session, handle),
      (error: unknown) => this.failSession(session, error)
    );
    return session.promise;
  }

  private async connectHandle(session: Opening, publishableKey: string): Promise<WidgetBridgeConnection> {
    const api = await this.loadApi();
    this.assertSession(session);
    const handle = api.connect(this.connectOptions(publishableKey));
    session.handle = handle;
    if (this.opening !== session) {
      handle.disconnect();
      throw new WidgetBridgeSupersededError();
    }
    try {
      await handle.ready;
    } catch (error) {
      if (this.opening !== session || session.generation !== this.generation) {
        throw new WidgetBridgeSupersededError();
      }
      throw error;
    }
    this.assertSession(session);
    return handle;
  }

  private settleSession(session: Opening, handle: WidgetBridgeConnection): void {
    if (!this.sessionIsCurrent(session)) {
      handle.disconnect();
      session.reject(new WidgetBridgeSupersededError());
      return;
    }
    this.connection = { key: session.key, handle };
    this.opening = null;
    session.resolve(handle);
  }

  private failSession(session: Opening, error: unknown): void {
    if (this.opening === session) this.opening = null;
    const superseded = session.generation !== this.generation || error instanceof WidgetBridgeSupersededError;
    if (session.handle && session.handle !== this.connection?.handle) session.handle.disconnect();
    session.reject(superseded ? new WidgetBridgeSupersededError() : error);
  }

  private dropConnection(): void {
    this.generation += 1;
    const opening = this.opening;
    const current = this.connection;
    this.opening = null;
    this.connection = null;
    for (const controller of this.inflight) {
      controller.abort(switchReason());
    }
    opening?.reject(new WidgetBridgeSupersededError());
    if (opening?.handle && opening.handle !== current?.handle) opening.handle.disconnect();
    current?.handle.disconnect();
  }

  private loadApi(): Promise<WidgetBridgeHostApi> {
    const installed = readHostApi(globalThis);
    if (installed) return Promise.resolve(installed);
    if (this.loader) return this.loader;

    // Assign the promise before mounting. A synchronous script error runs
    // during appendChild, and clearing the slot inside that handler must not
    // be overwritten by the assignment that creates the promise.
    let resolveLoad: (api: WidgetBridgeHostApi) => void = () => undefined;
    let rejectLoad: (error: Error) => void = () => undefined;
    const loader = new Promise<WidgetBridgeHostApi>((resolve, reject) => {
      resolveLoad = resolve;
      rejectLoad = reject;
    });
    this.loader = loader;

    const abandon = (error: Error, script?: HTMLScriptElement): void => {
      if (this.loader === loader) this.loader = null;
      script?.remove();
      queueMicrotask(() => rejectLoad(error));
    };

    let script: HTMLScriptElement;
    try {
      script = document.createElement("script");
      script.async = true;
      script.src = `${this.widgetOrigin()}/loader.js`;
    } catch (error) {
      abandon(error instanceof Error ? error : new Error("Widget bridge origin must be an http(s) URL."));
      return loader;
    }

    script.onload = () => {
      const api = readHostApi(globalThis);
      if (!api) {
        abandon(new Error("Widget loader did not register OneInchWidget.connect."), script);
        return;
      }
      resolveLoad(api);
    };
    script.onerror = () => {
      abandon(new Error("Widget loader script failed to load."), script);
    };
    try {
      (document.head ?? document.documentElement).appendChild(script);
    } catch (error) {
      abandon(error instanceof Error ? error : new Error("Widget bridge could not mount the loader script."), script);
    }
    return loader;
  }

  private connectOptions(publishableKey: string): WidgetBridgeConnectOptions {
    const auth: WidgetBridgeConnectOptions["auth"] = { publishableKey };
    // The loader decides its session mode from the presence of this field, so a
    // no-backend integrator must keep getting no field at all. When there is a
    // hook, hand over the delegate rather than the hook itself: the delegate is
    // stable for the client's lifetime and reads the current hook on every call.
    if (this.sessionTokenHook) auth.getSessionToken = this.sessionTokenDelegate;
    return { widgetOrigin: this.widgetOrigin(), auth };
  }

  private widgetOrigin(): string {
    let url: URL;
    try {
      url = new URL(this.options.widgetOrigin);
    } catch {
      throw new Error("Widget bridge origin must be an http(s) URL.");
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      throw new Error("Widget bridge origin must be an http(s) URL.");
    }
    return url.origin;
  }

  private requireKey(): string {
    const key = this.integratorKey;
    if (!key) throw new Error("Widget bridge has no active integrator.");
    return key;
  }

  private isCurrent(key: string, generation: number, handle: WidgetBridgeConnection): boolean {
    return (
      this.generation === generation && this.integratorKey === key && this.enabled && this.connection?.handle === handle
    );
  }

  private sessionIsCurrent(session: Opening): boolean {
    return (
      this.opening === session &&
      session.generation === this.generation &&
      this.enabled &&
      this.integratorKey === session.key
    );
  }

  private assertSession(session: Opening): void {
    if (!this.sessionIsCurrent(session)) throw new WidgetBridgeSupersededError();
  }
}

class WidgetBridgeSupersededError extends Error {
  constructor() {
    super("Widget bridge integrator changed.");
    this.name = "WidgetBridgeSupersededError";
  }
}

function createOpening(key: string, generation: number): Opening {
  let resolvePromise: (handle: WidgetBridgeConnection) => void = () => undefined;
  let rejectPromise: (error: unknown) => void = () => undefined;
  let settled = false;
  const promise = new Promise<WidgetBridgeConnection>((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });
  return {
    key,
    generation,
    promise,
    handle: null,
    resolve: (handle) => {
      if (settled) return;
      settled = true;
      resolvePromise(handle);
    },
    reject: (error) => {
      if (settled) return;
      settled = true;
      rejectPromise(error);
    }
  };
}

function readHostApi(scope: object): WidgetBridgeHostApi | null {
  const record = scope as Record<string, unknown>;
  const host = record["OneInchWidget"];
  if (typeof host !== "object" || host === null) return null;
  const connect = (host as Record<string, unknown>)["connect"];
  if (typeof connect !== "function") return null;
  return {
    connect: (options) => (connect as (options: WidgetBridgeConnectOptions) => WidgetBridgeConnection)(options)
  };
}

function abortError(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
}

/** The same init with a different abort signal, used by the coalescer. */
function withSignal(init: WidgetBridgeFetchInit | undefined, signal: AbortSignal): WidgetBridgeFetchInit | undefined {
  return { ...(init ?? {}), signal };
}

/**
 * Turns a final `429` into {@link WidgetBridgeRateLimitError}.
 *
 * Read through the policy's own helpers so the bucket name and the advertised
 * wait are parsed in exactly one place. The refusal code, when the gateway sent
 * one, is attached as `cause` for a caller that logs it; the budget and the wait
 * are what a surface renders, so the message stays about those.
 */
async function rateLimitError(response: Response, attempts: number): Promise<WidgetBridgeRateLimitError> {
  const bucket = readLimitBucket(response.headers);
  const retryAfterMs = parseRetryAfter(readHeader(response.headers, RETRY_AFTER_HEADER));
  const refusal = await readRefusalCode(response);
  const error = new WidgetBridgeRateLimitError({ bucket, retryAfterMs, attempts, response });
  if (refusal !== null) {
    error.cause = refusal;
  }
  return error;
}

/**
 * Settles with `promise`, or rejects with the caller's abort reason as soon as
 * `signal` aborts. A handshake or iframe call that never settles must not keep
 * the caller's `fetch` pending.
 */
function untilAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortError(signal));

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (settle: () => void): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      settle();
    };
    const onAbort = (): void => {
      finish(() => reject(abortError(signal)));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        finish(() => {
          if (signal.aborted) reject(abortError(signal));
          else resolve(value);
        });
      },
      (error: unknown) => {
        finish(() => {
          if (signal.aborted) reject(abortError(signal));
          else reject(error);
        });
      }
    );
  });
}

function switchReason(): DOMException {
  return new DOMException("Widget bridge integrator changed.", "AbortError");
}
