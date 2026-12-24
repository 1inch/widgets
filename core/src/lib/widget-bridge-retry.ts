/**
 * Retry, coalescing and refusal vocabulary for the bridge, framework-free.
 *
 * The gateway refuses widget traffic with `429` and tells the caller how long to
 * wait (`Retry-After`) and which budget refused (`X-Widget-Limit-Bucket`). A
 * client that ignores both turns one page load into a retry storm: measured on
 * staging, 45% of issued calls were retries of an already-refused signature at a
 * p50 gap of 7-92 ms while the gateway asked for 60 s, which is what keeps the
 * abuse penalty armed. So the policy lives here, once, and both adapters inherit
 * it through {@link WidgetBridgeClient}.
 *
 * Three decisions are deliberately data-driven rather than buried in a branch:
 *
 *  - **What may be replayed.** {@link BRIDGE_REPLAY_RULES} is the table. Method
 *    alone is not enough: `POST /fusion/orders` submits an order and a duplicate
 *    order is worse than a 429, while `POST /web3/{chain}` carries only the
 *    read-only JSON-RPC methods the scope catalog allows.
 *  - **How long to wait.** `Retry-After` wins when present, in seconds or as an
 *    HTTP-date. Exponential backoff with full jitter is the fallback, used only
 *    when the header is absent.
 *  - **When to stop waiting.** A long `Retry-After` is a refusal to serve, not a
 *    pause. Waiting 60 s inside a click hangs the UI, so a wait longer than
 *    {@link DEFAULT_MAX_RETRY_AFTER_MS} ends the call with a typed error the
 *    integrator can render instead.
 */

/** The header the gateway sets on a 429: whole seconds until the window reopens. */
export const RETRY_AFTER_HEADER = "retry-after";

/** The header the gateway sets on a 429: the budget that refused, never a count. */
export const LIMIT_BUCKET_HEADER = "x-widget-limit-bucket";

/** The budget names the gateway may report. Unknown values pass through untyped. */
export const WIDGET_LIMIT_BUCKETS = ["session", "session-across", "scope", "ip", "org", "app", "monthly"] as const;

export type WidgetLimitBucket = (typeof WIDGET_LIMIT_BUCKETS)[number];

/** The only status this policy retries. Every other refusal is a decision, not a wait. */
export const RETRYABLE_STATUS = 429;

/**
 * Replay safety for one class of gateway path.
 *
 * `safe` means the request may be issued again after a 429: repeating it cannot
 * create a second order, a second transaction or a second charge. `never` means
 * a duplicate is worse than the refusal.
 */
export type BridgeReplay = "safe" | "never";

export interface BridgeReplayRule {
  /** Gateway path the rule covers. Matched against the path, without the query. */
  readonly pattern: RegExp;
  /** HTTP methods the rule covers. `"all"` covers every method the bridge accepts. */
  readonly methods: readonly string[] | "all";
  readonly replay: BridgeReplay;
  /** Why, in one line. This is the documentation, next to the decision. */
  readonly reason: string;
}

/**
 * The replay table, most specific first.
 *
 * Read top to bottom: the first rule whose pattern and method match decides. A
 * path no rule claims falls back to {@link defaultReplay}, which is "a read is
 * safe, a write is not".
 */
export const BRIDGE_REPLAY_RULES: readonly BridgeReplayRule[] = [
  {
    // Order submission. A 429 here means the order may or may not have been
    // accepted; replaying it is how an integrator submits twice.
    pattern: /^\/(fusion|fusion-plus|cross-chain)\/orders(\/|$)/,
    methods: ["POST", "PUT", "PATCH"],
    replay: "never",
    reason: "Order submission: a duplicate order is worse than a refused one."
  },
  {
    // The relayer takes a signed order and submits it. Same duplicate risk.
    pattern: /^\/(fusion|fusion-plus|cross-chain)\/relayer(\/|$)/,
    methods: ["POST", "PUT", "PATCH"],
    replay: "never",
    reason: "Relayer submission: a signed order must not be relayed twice."
  },
  {
    // Building the executable transaction. No order exists and no state changes,
    // so repeating it is how a refused build recovers. The chain segment is a
    // chain id, not an address: `/swap/v6.0/{chainId}/swap`.
    pattern: /^\/swap\/[^/]+\/[^/]+\/(swap|direct-call-swap)$/,
    methods: "all",
    replay: "safe",
    reason: "Swap build: returns calldata and changes no server state."
  },
  {
    // A widget session may call only the read-only JSON-RPC methods in the scope
    // catalog (eth_sendRawTransaction and every debug/trace/admin method are
    // refused before a node sees them), so the request body carries no write.
    pattern: /^\/web3\/[0-9]+(\/(archive|full))?\/?$/,
    methods: ["POST"],
    replay: "safe",
    reason: "Widget JSON-RPC is read-only by catalog: no state-changing method is allowed."
  },
  {
    pattern: /^\/orderbook\//,
    methods: ["POST", "PUT", "PATCH", "DELETE"],
    replay: "never",
    reason: "Orderbook write: building or cancelling a limit order is not repeatable."
  }
];

/** Methods whose repetition changes nothing on the server. */
const IDEMPOTENT_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * The fallback when no rule matches: a read may be repeated, a write may not.
 * A gateway path this table has never seen is treated as a write until it is
 * classified, because a wrongly replayed write is unrecoverable and a wrongly
 * un-replayed read only costs a refusal.
 */
export function defaultReplay(method: string): BridgeReplay {
  return IDEMPOTENT_METHODS.has(method.toUpperCase()) ? "safe" : "never";
}

/**
 * Whether a request may be issued again after a 429.
 *
 * `path` is the gateway path without the query, as `fetch` receives it.
 */
export function bridgeReplay(method: string, path: string): BridgeReplay {
  const name = method.toUpperCase();
  const bare = path.split("?")[0] ?? path;
  for (const rule of BRIDGE_REPLAY_RULES) {
    if (rule.methods !== "all" && !rule.methods.includes(name)) continue;
    if (rule.pattern.test(bare)) return rule.replay;
  }
  return defaultReplay(name);
}

/** Tuning for the policy. Every field has a default; a caller overrides what it needs. */
export interface WidgetBridgeRetryPolicy {
  /**
   * Total attempts, including the first. `1` disables retrying.
   * Two retries is enough to clear a burst window and short enough that a
   * click still feels immediate.
   */
  maxAttempts: number;
  /** First backoff delay, doubled per attempt before jitter. */
  baseDelayMs: number;
  /** Ceiling for a computed backoff delay, before jitter. */
  maxBackoffMs: number;
  /**
   * Longest advertised wait the policy will sit through. A `Retry-After` above
   * this ends the call with {@link WidgetBridgeRateLimitError} instead of
   * blocking the caller, so one click never hangs for a minute.
   */
  maxRetryAfterMs: number;
}

/**
 * Interactive defaults.
 *
 * `maxRetryAfterMs` is 2000: a short wait is honoured because it is cheaper than
 * failing, and anything longer is a refusal the integrator should render. The
 * gateway's staging 429 advertises 60 s, so in practice a spent budget surfaces
 * immediately rather than retrying.
 */
export const DEFAULT_RETRY_POLICY: WidgetBridgeRetryPolicy = {
  maxAttempts: 3,
  baseDelayMs: 250,
  maxBackoffMs: 2000,
  maxRetryAfterMs: 2000
};

/**
 * Parses `Retry-After` into milliseconds, or `null` when absent or unreadable.
 *
 * RFC 9110 allows two forms and the gateway uses the first:
 * `Retry-After: 60` (delta-seconds) and `Retry-After: Wed, 21 Oct 2026 07:28:00 GMT`
 * (HTTP-date). A date in the past is `0`, not a negative wait.
 */
export function parseRetryAfter(value: string | null | undefined, now: number = Date.now()): number | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed === "") return null;

  const delta = deltaSeconds(trimmed);
  if (delta !== null) return delta;

  // Only a date form reaches `Date.parse`. Without this guard a stray token such
  // as "-5" parses as a year rather than failing, which would turn a malformed
  // header into a bogus wait. Every HTTP-date carries a day or month name.
  if (!/[A-Za-z]{3}/.test(trimmed)) return null;
  const at = Date.parse(trimmed);
  if (Number.isNaN(at)) return null;
  return Math.max(0, at - now);
}

function deltaSeconds(value: string): number | null {
  const token = value.split(",")[0]?.trim() ?? "";
  if (!/^\d+$/.test(token)) return null;
  const seconds = Number(token);
  return Number.isSafeInteger(seconds) ? seconds * 1000 : null;
}

const GATEWAY_RETRY_AFTER_BODY = /retry in (\d+) seconds?/i;

interface BridgeHttpPayload {
  status: number;
  statusText: string;
  headers: Record<string, unknown>;
  body: string | null;
}

export function bridgeResponseFromTransport(value: unknown): Response {
  if (typeof Response !== "undefined" && value instanceof Response) return value;
  if (!isBridgeHttpPayload(value)) {
    throw new Error("Widget bridge returned an invalid HTTP response");
  }
  const headers = new Headers();
  for (const [name, header] of Object.entries(value.headers)) {
    if (typeof header === "string") headers.set(name, header);
    else if (typeof header === "number" && Number.isFinite(header)) headers.set(name, String(header));
  }
  const body = value.body === null || isNullBodyStatus(value.status) ? null : value.body;
  return new Response(body, { status: value.status, statusText: value.statusText, headers });
}

export function readHeader(headers: unknown, name: string): string | null {
  if (typeof headers !== "object" || headers === null) return null;
  const record = headers as Record<string, unknown> & {
    get?: (headerName: string) => unknown;
  };
  if (typeof record.get === "function") {
    const value = record.get(name);
    if (typeof value === "string" && value.length > 0) return value;
  }
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(record)) {
    if (key.toLowerCase() === wanted && (typeof value === "string" || typeof value === "number")) {
      const text = String(value).trim();
      if (text.length > 0) return text;
    }
  }
  return null;
}

export async function responseWithVisibleRetryAfter(response: Response): Promise<Response> {
  if (!isRetryableStatus(response.status)) return response;
  if (parseRetryAfter(readHeader(response.headers, RETRY_AFTER_HEADER)) !== null) return response;
  const recovered = await retryAfterFromGatewayBody(response);
  if (recovered === null) return response;
  const headers = new Headers();
  response.headers.forEach((value, headerName) => {
    headers.set(headerName, value);
  });
  headers.set(RETRY_AFTER_HEADER, recovered);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  });
}

async function retryAfterFromGatewayBody(response: Response): Promise<string | null> {
  if (!response.body) return null;
  let text: string;
  try {
    text = await response.clone().text();
  } catch {
    return null;
  }
  if (text.length === 0 || text.length > 4096) return null;
  const seconds = GATEWAY_RETRY_AFTER_BODY.exec(text)?.[1];
  if (seconds === undefined || !/^\d+$/.test(seconds)) return null;
  return seconds;
}

function isBridgeHttpPayload(value: unknown): value is BridgeHttpPayload {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  const status = record["status"];
  return (
    typeof status === "number" &&
    Number.isInteger(status) &&
    status >= 200 &&
    status <= 599 &&
    typeof record["statusText"] === "string" &&
    typeof record["headers"] === "object" &&
    record["headers"] !== null &&
    !Array.isArray(record["headers"]) &&
    (record["body"] === null || typeof record["body"] === "string")
  );
}

function isNullBodyStatus(status: number): boolean {
  return status === 204 || status === 205 || status === 304;
}

/**
 * Full-jitter exponential backoff: uniform in `[0, min(cap, base * 2^attempt))`.
 *
 * `attempt` is the zero-based index of the retry about to be made, so the first
 * retry waits somewhere under `baseDelayMs`. `random` is injected for tests.
 */
export function backoffDelay(
  attempt: number,
  policy: Pick<WidgetBridgeRetryPolicy, "baseDelayMs" | "maxBackoffMs"> = DEFAULT_RETRY_POLICY,
  random: () => number = Math.random
): number {
  const ceiling = Math.min(policy.maxBackoffMs, policy.baseDelayMs * 2 ** Math.max(0, attempt));
  if (ceiling <= 0) return 0;
  return Math.floor(random() * ceiling);
}

/**
 * The wait to make before the next attempt, or `null` when the policy will not wait.
 *
 * `advertised` is the parsed `Retry-After`, which wins when present. The returned
 * value is never above `maxRetryAfterMs`: a longer advertised wait returns `null`
 * so the caller surfaces the refusal rather than blocking.
 */
export function nextDelay(
  attempt: number,
  advertised: number | null,
  policy: WidgetBridgeRetryPolicy = DEFAULT_RETRY_POLICY,
  random: () => number = Math.random
): number | null {
  if (advertised !== null) {
    return advertised > policy.maxRetryAfterMs ? null : advertised;
  }
  return backoffDelay(attempt, policy, random);
}

/**
 * Reads the budget name off a 429. `null` when the response carries none, which
 * is what a cached older loader produces: it does not forward the header.
 */
export function readLimitBucket(headers: Headers | undefined): string | null {
  const value = headers?.get(LIMIT_BUCKET_HEADER);
  return typeof value === "string" && value.length > 0 ? value : null;
}

/**
 * A 429 the policy stopped retrying, carrying what the integrator needs to say
 * something useful instead of "the call failed".
 *
 * `retryAfterMs` is what the gateway advertised, even when it was too long to
 * wait for, so a surface can show "try again in 60 s" or schedule its own retry.
 */
export class WidgetBridgeRateLimitError extends Error {
  /** Stable discriminator. A caller can branch on this instead of the message. */
  readonly code = "rate_limited";
  /** The budget that refused, when the response named one. */
  readonly bucket: string | null;
  /** Advertised wait in milliseconds, or `null` when the gateway sent no header. */
  readonly retryAfterMs: number | null;
  /** The same wait in whole seconds, rounded up, for display. */
  readonly retryAfterSeconds: number | null;
  /** Attempts made before giving up, including the first. */
  readonly attempts: number;
  /** The final refused response, for a caller that wants the body. */
  readonly response: Response;

  constructor(input: { bucket: string | null; retryAfterMs: number | null; attempts: number; response: Response }) {
    const wait =
      input.retryAfterMs === null ? "later" : `in ${Math.max(1, Math.ceil(input.retryAfterMs / 1000))} seconds`;
    const budget = input.bucket === null ? "The widget request budget" : `The widget ${input.bucket} budget`;
    super(`${budget} is exhausted. Retry ${wait}.`);
    this.name = "WidgetBridgeRateLimitError";
    this.bucket = input.bucket;
    this.retryAfterMs = input.retryAfterMs;
    this.retryAfterSeconds = input.retryAfterMs === null ? null : Math.max(1, Math.ceil(input.retryAfterMs / 1000));
    this.attempts = input.attempts;
    this.response = input.response;
  }

  get status(): number {
    return RETRYABLE_STATUS;
  }

  get statusText(): string {
    return this.response.statusText || "Too Many Requests";
  }

  get headers(): Headers {
    return this.response.headers;
  }
}

/**
 * A refusal that retrying can never fix, so the policy stops on the first answer.
 *
 * `WIDGET_SESSION_REVOKED` is latched by the session layer for an hour, and a
 * `scope_denied` 403 means the session does not hold the scope; issuing the call
 * again only spends budget. The response is still returned to the caller — this
 * class only explains why it was not retried, and is used by tests and by a
 * caller that wants the reason without parsing the body.
 */
export class WidgetBridgeNonRetryableError extends Error {
  readonly code: string;
  readonly status: number;
  readonly response: Response;

  constructor(input: { code: string; status: number; message: string; response: Response }) {
    super(input.message);
    this.name = "WidgetBridgeNonRetryableError";
    this.code = input.code;
    this.status = input.status;
    this.response = input.response;
  }
}

/**
 * Reads the gateway's refusal code from a non-retryable response, or `null`.
 *
 * Two sources, both already on the wire: the `X-Widget-Error` header a scope
 * refusal carries, and the JSON `code` a session revocation carries. The body is
 * read from a clone so the caller still receives its own copy.
 */
export async function readRefusalCode(response: Response): Promise<string | null> {
  const header = response.headers.get("x-widget-error");
  if (typeof header === "string" && header.length > 0) return header;
  if (!response.body) return null;
  try {
    const text = await response.clone().text();
    if (text.length === 0 || text.length > 4096) return null;
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null) return null;
    const code = (parsed as { code?: unknown }).code;
    return typeof code === "string" && code.length > 0 ? code : null;
  } catch {
    return null;
  }
}

/** Whether a status is one the policy retries. */
export function isRetryableStatus(status: number): boolean {
  return status === RETRYABLE_STATUS;
}

/**
 * A stable identity for one request, used to coalesce identical in-flight reads.
 *
 * Everything that can change the answer is part of the key: method, path, query,
 * body and the two headers the bridge forwards. Two calls that differ in any of
 * them are different questions and must not share a response.
 */
export function bridgeRequestKey(input: {
  method: string;
  path: string;
  query?: Readonly<Record<string, string | number | boolean | readonly string[]>>;
  body?: string;
  headers?: Readonly<Record<string, string>>;
}): string {
  const query = input.query
    ? Object.keys(input.query)
        .sort()
        .map((name) => {
          const value = input.query?.[name];
          const rendered = Array.isArray(value) ? value.join("\u0000") : String(value);
          return `${encodeURIComponent(name)}=${encodeURIComponent(rendered)}`;
        })
        .join("&")
    : "";
  const headers = input.headers
    ? Object.keys(input.headers)
        .map((name) => name.toLowerCase())
        .sort()
        .map((name) => `${name}=${input.headers?.[name] ?? ""}`)
        .join("&")
    : "";
  return `${input.method.toUpperCase()} ${input.path}?${query}#${headers}#${input.body ?? ""}`;
}

/**
 * A response reduced to its parts, so several callers can each have their own
 * `Response`. A `Response` body is single-use: sharing one object between two
 * coalesced callers would hand the second caller an already-read stream.
 */
export interface BufferedBridgeResponse {
  status: number;
  statusText: string;
  headers: Array<[string, string]>;
  body: Uint8Array | null;
}

/** Copies a response into a form any number of callers can rebuild from. */
export async function bufferBridgeResponse(response: Response): Promise<BufferedBridgeResponse> {
  const headers: Array<[string, string]> = [];
  response.headers.forEach((value, name) => {
    headers.push([name, value]);
  });
  const body = response.body === null ? null : new Uint8Array(await response.arrayBuffer());
  return { status: response.status, statusText: response.statusText, headers, body };
}

/** A fresh `Response` for one caller. The body is copied, so callers cannot share a stream. */
export function toBridgeResponse(buffered: BufferedBridgeResponse): Response {
  const headers = new Headers();
  for (const [name, value] of buffered.headers) {
    headers.set(name, value);
  }
  const body =
    buffered.body === null || [204, 205, 304].includes(buffered.status) ? null : new Uint8Array(buffered.body);
  return new Response(body, { status: buffered.status, statusText: buffered.statusText, headers });
}

interface SharedEntry<T> {
  promise: Promise<T>;
  readonly controller: AbortController;
  waiters: number;
  settled: boolean;
  /** Set by the call itself before it resolves, so no later caller can attach. */
  closing: boolean;
}

/** What a shared call can ask about itself while it runs. */
export interface CoalescedCallContext {
  /** True once a second caller joined, so the result must be shareable. */
  shared(): boolean;
  /**
   * Refuses further waiters. Called immediately before the result is produced,
   * so "how many joined" is final by the time the caller decides whether to
   * buffer — without it, a caller could attach between the answer and eviction.
   */
  close(): void;
}

/**
 * Shares one in-flight call between identical concurrent reads.
 *
 * Four properties the brief calls for, each with a reason:
 *
 *  - **Bounded.** An entry is deleted the moment its call settles, so nothing
 *    outlives the request it stands for and a later read always starts fresh.
 *  - **Per-caller abort.** A caller that unsubscribes stops waiting for its own
 *    result without cancelling the call another caller is still waiting on; the
 *    shared call is aborted only when its last waiter has gone.
 *  - **Honest about sharing.** {@link CoalescedCallContext.shared} lets the call
 *    return its own result untouched when nobody joined, so a lone caller sees
 *    exactly what the transport produced.
 *  - **Observable.** `size` is exposed so a test can prove the table empties.
 */
export class InflightCoalescer<T> {
  private readonly entries = new Map<string, SharedEntry<T>>();

  get size(): number {
    return this.entries.size;
  }

  /**
   * The in-flight result for `key`, starting `run` when nothing is in flight.
   * `run` receives the shared abort signal, which fires when every waiter left.
   */
  join(
    key: string,
    run: (signal: AbortSignal, context: CoalescedCallContext) => Promise<T>,
    signal?: AbortSignal
  ): Promise<T> {
    if (signal?.aborted) return Promise.reject(abortReason(signal));

    let entry = this.entries.get(key);
    if (!entry || entry.closing) {
      const controller = new AbortController();
      const created: SharedEntry<T> = {
        promise: Promise.resolve() as unknown as Promise<T>,
        controller,
        waiters: 0,
        settled: false,
        closing: false
      };
      entry = created;
      this.entries.set(key, created);
      const context: CoalescedCallContext = {
        shared: () => created.waiters > 1,
        close: () => {
          created.closing = true;
        }
      };
      created.promise = this.track(key, created, run(controller.signal, context));
    }

    entry.waiters += 1;
    return this.attach(entry, signal);
  }

  /** Drops every entry and aborts the calls behind them. */
  clear(): void {
    for (const entry of this.entries.values()) {
      entry.controller.abort(new DOMException("The coalescer was cleared.", "AbortError"));
    }
    this.entries.clear();
  }

  private track(key: string, entry: SharedEntry<T>, started: Promise<T>): Promise<T> {
    const settled = started.then(
      (value) => {
        this.release(key, entry);
        return value;
      },
      (error: unknown) => {
        this.release(key, entry);
        throw error;
      }
    );
    // A caller that aborted must not leave an unhandled rejection behind.
    void settled.catch(() => undefined);
    return settled;
  }

  private release(key: string, entry: SharedEntry<T>): void {
    entry.settled = true;
    entry.closing = true;
    if (this.entries.get(key) === entry) this.entries.delete(key);
  }

  private attach(entry: SharedEntry<T>, signal: AbortSignal | undefined): Promise<T> {
    if (!signal) return entry.promise;

    return new Promise<T>((resolve, reject) => {
      let detached = false;
      const onAbort = (): void => {
        if (detached) return;
        detached = true;
        entry.waiters -= 1;
        // The last caller to leave takes the shared call with it.
        if (entry.waiters <= 0 && !entry.settled) {
          entry.controller.abort(abortReason(signal));
        }
        reject(abortReason(signal));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      entry.promise.then(
        (value) => {
          if (detached) return;
          detached = true;
          signal.removeEventListener("abort", onAbort);
          resolve(value);
        },
        (error: unknown) => {
          if (detached) return;
          detached = true;
          signal.removeEventListener("abort", onAbort);
          reject(error);
        }
      );
    });
  }
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
}
