import { WidgetBridgeClient, type WidgetBridgeClientOptions } from "./widget-bridge-client";
import type { WidgetBridgeGetSessionToken } from "./widget-bridge-session";
import { WidgetBridgeRateLimitError } from "./widget-bridge-retry";

/**
 * The 429 policy as the client applies it.
 *
 * Every case here drives the public surface (`fetch`) through a real connection
 * double, so what is asserted is the behaviour an integrator's app gets, not the
 * policy helpers in isolation (those are covered in `widget-bridge-retry.spec.ts`).
 */

const ORIGIN = "https://widget.example";
const PREFIX = "https://proxy.example/v2.0";
const KEYS = { general: "pk_general" };

interface ConnectOptions {
  auth: { publishableKey: string; getSessionToken?: WidgetBridgeGetSessionToken };
}

interface HandleDouble {
  ready: Promise<void>;
  fetch: jest.Mock<Promise<unknown>, [string, { signal?: AbortSignal } | undefined]>;
  disconnect: jest.Mock<void, []>;
}

/**
 * Installs a loader whose bridge answers from `respond`, in order, repeating the
 * last answer once the queue runs out. Each entry is the response for one call.
 */
function installWidget(respond: Array<() => unknown>): {
  connect: jest.Mock<HandleDouble, [ConnectOptions]>;
  calls: string[];
  /** Every bridge call issued, across every iframe a key switch opened. */
  fetches: () => number;
} {
  const calls: string[] = [];
  let index = 0;
  const connect = jest.fn((options: ConnectOptions): HandleDouble => {
    void options;
    const handle: HandleDouble = {
      ready: Promise.resolve(),
      fetch: jest.fn((path: string) => {
        calls.push(path);
        const next = respond[Math.min(index, respond.length - 1)];
        index += 1;
        return Promise.resolve(next ? next() : new Response("ok"));
      }),
      disconnect: jest.fn()
    };
    return handle;
  });
  Object.defineProperty(window, "OneInchWidget", { configurable: true, writable: true, value: { connect } });
  return { connect, calls, fetches: () => calls.length };
}

function createClient(overrides?: Partial<WidgetBridgeClientOptions>): WidgetBridgeClient {
  return new WidgetBridgeClient({
    widgetOrigin: ORIGIN,
    publishableKeys: KEYS,
    upstreamPrefix: PREFIX,
    isBrowser: true,
    ...overrides
  });
}

function started(overrides?: Partial<WidgetBridgeClientOptions>): WidgetBridgeClient {
  const client = createClient(overrides);
  client.setIntegratorKey("general");
  client.setEnabled(true);
  return client;
}

/** A 429 with the headers the gateway actually sends. */
function tooMany(bucket: string, retryAfter?: string): Response {
  const headers: Record<string, string> = { "content-type": "text/plain", "x-widget-limit-bucket": bucket };
  if (retryAfter !== undefined) headers["retry-after"] = retryAfter;
  return new Response(`Widget request limit exceeded. Please retry in ${retryAfter ?? "?"} seconds`, {
    status: 429,
    headers
  });
}

const ok = (body = "ok"): Response => new Response(body, { status: 200 });

afterEach(() => {
  Reflect.deleteProperty(window, "OneInchWidget");
  jest.restoreAllMocks();
});

describe("retry after a 429", () => {
  it("waits the advertised interval in seconds and then retries once", async () => {
    const widget = installWidget([() => tooMany("scope", "1"), () => ok("second")]);
    const client = started({ retry: { maxRetryAfterMs: 2000 } });

    const began = Date.now();
    const response = await client.fetch("/token/v1.7/1/search");
    const elapsed = Date.now() - began;

    expect(await response.text()).toBe("second");
    expect(widget.calls).toHaveLength(2);
    // The whole point of honouring the header: a full advertised second, not 7-92 ms.
    expect(elapsed).toBeGreaterThanOrEqual(950);
  });

  it("reads an HTTP-date as well as delta-seconds", async () => {
    // `toUTCString` drops sub-second precision, so aim a clear margin ahead of
    // "now" and assert the floor the header can legitimately produce.
    const at = new Date(Date.now() + 2500).toUTCString();
    const widget = installWidget([() => tooMany("ip", at), () => ok("second")]);
    const client = started({ retry: { maxRetryAfterMs: 4000 } });

    const began = Date.now();
    const response = await client.fetch("/token/v1.7/1/search");

    expect(await response.text()).toBe("second");
    expect(widget.calls).toHaveLength(2);
    expect(Date.now() - began).toBeGreaterThanOrEqual(1500);
  });

  it("backs off on its own when the header is absent", async () => {
    const widget = installWidget([() => tooMany("session"), () => ok("second")]);
    const client = started({ retry: { baseDelayMs: 20, maxBackoffMs: 20, maxAttempts: 2 } });

    const response = await client.fetch("/token/v1.7/1/search");

    expect(await response.text()).toBe("second");
    expect(widget.calls).toHaveLength(2);
  });

  it("stops at the attempt cap and reports how many attempts it made", async () => {
    const widget = installWidget([() => tooMany("scope", "0")]);
    const client = started({ retry: { maxAttempts: 3, maxRetryAfterMs: 2000 } });

    const error = await client.fetch("/token/v1.7/1/search").catch((cause: unknown) => cause);

    expect(widget.calls).toHaveLength(3);
    expect(error).toBeInstanceOf(WidgetBridgeRateLimitError);
    expect(error).toMatchObject({ attempts: 3 });
  });

  it("does not wait for a Retry-After longer than an interactive call may block", async () => {
    const widget = installWidget([() => tooMany("session-across", "60")]);
    const client = started();

    const began = Date.now();
    const error = await client.fetch("/token/v1.7/1/search").catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(WidgetBridgeRateLimitError);
    // The whole point: one refused call, not a minute of hanging UI.
    expect(widget.calls).toHaveLength(1);
    expect(Date.now() - began).toBeLessThan(500);
    expect(error).toMatchObject({ bucket: "session-across", retryAfterSeconds: 60, retryAfterMs: 60_000 });
  });

  it("carries the bucket name and the advertised wait on the typed error", async () => {
    installWidget([() => tooMany("scope", "60")]);
    const client = started();

    const error = await client.fetch("/token/v1.7/1/search").catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(WidgetBridgeRateLimitError);
    const rateLimited = error as WidgetBridgeRateLimitError;
    expect(rateLimited.code).toBe("rate_limited");
    expect(rateLimited.bucket).toBe("scope");
    expect(rateLimited.retryAfterMs).toBe(60_000);
    expect(rateLimited.retryAfterSeconds).toBe(60);
    expect(rateLimited.message).toContain("scope");
  });

  /**
   * A `429` is the one status the policy retries, so it is also the only place the
   * refusal code can be attached: `rateLimitError` reads it off the response that
   * ended the retry loop. A surface that logs `cause` to tell a spent `scope`
   * budget from a revoked session has nothing else to read.
   */
  it("carries the gateway refusal code on `cause` when the 429 names one in a header", async () => {
    installWidget([
      () =>
        new Response("Widget request limit exceeded.", {
          status: 429,
          headers: { "x-widget-error": "scope_denied", "retry-after": "60" }
        })
    ]);
    const client = started();

    const error = await client.fetch("/token/v1.7/1/search").catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(WidgetBridgeRateLimitError);
    // The refusal survives the typed error, so a caller can branch on the reason.
    expect((error as Error).cause).toBe("scope_denied");
  });

  it("reads the refusal code out of the 429 body, not only the header", async () => {
    installWidget([
      () =>
        new Response(JSON.stringify({ code: "WIDGET_SESSION_REVOKED" }), {
          status: 429,
          headers: { "content-type": "application/json" }
        })
    ]);
    const client = started({ retry: { baseDelayMs: 1, maxBackoffMs: 1 } });

    const error = await client.fetch("/token/v1.7/1/search").catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(WidgetBridgeRateLimitError);
    expect((error as Error).cause).toBe("WIDGET_SESSION_REVOKED");
    // The body is read from a clone, so the caller still gets its own copy.
    expect(await (error as WidgetBridgeRateLimitError).response.json()).toEqual({
      code: "WIDGET_SESSION_REVOKED"
    });
  });

  it("leaves `cause` unset when the 429 carries JSON with no refusal code", async () => {
    // A cached older loader forwards neither the bucket header nor a code, and the
    // gateway's own rate-limit body has no `code` field either.
    installWidget([
      () =>
        new Response(JSON.stringify({ message: "Widget request limit exceeded. Please retry in 60 seconds" }), {
          status: 429,
          headers: { "content-type": "application/json" }
        })
    ]);
    const client = started({ retry: { baseDelayMs: 1, maxBackoffMs: 1 } });

    const error = await client.fetch("/token/v1.7/1/search").catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(WidgetBridgeRateLimitError);
    // Nothing named a reason, so `cause` must stay unset rather than echo the body.
    expect((error as Error).cause).toBeUndefined();
    // The wait is still what a surface renders, recovered from the body text.
    expect(error).toMatchObject({ bucket: null, retryAfterSeconds: 60, status: 429 });
  });

  it("still reports the refusal when the response names no bucket, as a cached older loader does", async () => {
    const widget = installWidget([() => new Response("slow down", { status: 429 })]);
    const client = started({ retry: { baseDelayMs: 1, maxBackoffMs: 1 } });

    const error = await client.fetch("/token/v1.7/1/search").catch((cause: unknown) => cause);

    expect(widget.calls).toHaveLength(3);
    expect(error).toBeInstanceOf(WidgetBridgeRateLimitError);
    expect(error).toMatchObject({
      bucket: null,
      retryAfterMs: null,
      retryAfterSeconds: null,
      attempts: 3,
      status: 429
    });
  });

  it("makes three attempts for a persistent 429 with no Retry-After", async () => {
    jest.spyOn(Math, "random").mockReturnValue(0);
    const widget = installWidget([() => new Response("slow down", { status: 429 })]);
    const client = started();

    const error = await client.fetch("/swap/v6.1/8453/swap").catch((cause: unknown) => cause);

    expect(widget.calls).toEqual(["/swap/v6.1/8453/swap", "/swap/v6.1/8453/swap", "/swap/v6.1/8453/swap"]);
    expect(error).toMatchObject({ attempts: 3, retryAfterMs: null, status: 429 });
  });

  it("stops at one hit when Retry-After exceeds maxRetryAfter", async () => {
    const widget = installWidget([() => tooMany("ip", "6")]);
    const client = started();
    const began = Date.now();

    const error = await client.fetch("/swap/v6.1/8453/swap").catch((cause: unknown) => cause);

    expect(widget.calls).toHaveLength(1);
    expect(Date.now() - began).toBeLessThan(500);
    expect(error).toMatchObject({ retryAfterMs: 6_000, retryAfterSeconds: 6, attempts: 1, status: 429 });
  });

  it("reads Retry-After from the bridge payload, whatever the header's case", async () => {
    const widget = installWidget([
      () => ({
        status: 429,
        statusText: "Too Many Requests",
        headers: { "Retry-After": "60", "X-Widget-Limit-Bucket": "scope" },
        body: "refused"
      })
    ]);
    const client = started();
    const began = Date.now();

    const error = await client.fetch("/swap/v6.1/8453/swap").catch((cause: unknown) => cause);

    expect(widget.calls).toHaveLength(1);
    expect(Date.now() - began).toBeLessThan(500);
    expect(error).toBeInstanceOf(WidgetBridgeRateLimitError);
    const rateLimited = error as WidgetBridgeRateLimitError;
    expect(rateLimited.bucket).toBe("scope");
    expect(rateLimited.retryAfterSeconds).toBe(60);
    expect(rateLimited.headers.get("retry-after")).toBe("60");
    expect(rateLimited.status).toBe(429);
  });

  it("retries a one-second Retry-After carried only on the bridge payload", async () => {
    const widget = installWidget([
      () => ({
        status: 429,
        statusText: "Too Many Requests",
        headers: { "Retry-After": 1 },
        body: "refused"
      }),
      () => ok("second")
    ]);
    const client = started();
    const began = Date.now();

    const response = await client.fetch("/swap/v6.1/8453/swap");

    expect(await response.text()).toBe("second");
    expect(widget.calls).toHaveLength(2);
    expect(Date.now() - began).toBeGreaterThanOrEqual(950);
  });

  it("recovers a stripped Retry-After from the gateway refusal text", async () => {
    const widget = installWidget([
      () =>
        new Response("Widget request limit exceeded. Please retry in 60 seconds", {
          status: 429,
          headers: { "content-type": "text/plain" }
        })
    ]);
    const client = started();
    const began = Date.now();

    const error = await client.fetch("/swap/v6.1/8453/swap").catch((cause: unknown) => cause);

    expect(widget.calls).toHaveLength(1);
    expect(Date.now() - began).toBeLessThan(500);
    expect(error).toBeInstanceOf(WidgetBridgeRateLimitError);
    const rateLimited = error as WidgetBridgeRateLimitError;
    expect(rateLimited.retryAfterSeconds).toBe(60);
    expect(rateLimited.headers.get("retry-after")).toBe("60");
    expect(await rateLimited.response.text()).toContain("60 seconds");
  });

  it("leaves a non-429 refusal alone, on the first answer", async () => {
    const widget = installWidget([() => new Response("nope", { status: 500 })]);
    const client = started();

    const response = await client.fetch("/token/v1.7/1/search");

    expect(response.status).toBe(500);
    expect(widget.calls).toHaveLength(1);
  });

  it("retries nothing when maxAttempts is 1", async () => {
    const widget = installWidget([() => tooMany("scope", "1")]);
    const client = started({ retry: { maxAttempts: 1 } });

    await expect(client.fetch("/token/v1.7/1/search")).rejects.toBeInstanceOf(WidgetBridgeRateLimitError);
    expect(widget.calls).toHaveLength(1);
  });

  it("stops waiting at once when the caller aborts", async () => {
    installWidget([() => tooMany("scope", "1")]);
    const client = started({ retry: { maxRetryAfterMs: 2000 } });
    const controller = new AbortController();

    const began = Date.now();
    const pending = client.fetch("/token/v1.7/1/search", { signal: controller.signal });
    setTimeout(() => controller.abort(), 50);

    await expect(pending).rejects.toBeDefined();
    // Aborted well before the advertised second elapsed.
    expect(Date.now() - began).toBeLessThan(900);
  });
});

describe("a write, on a route that used to be one-attempt", () => {
  it.each([
    ["cross-chain relayer", "/cross-chain/relayer"],
    ["cross-chain relayer submit", "/cross-chain/relayer/v1.2/submit"],
    ["cross-chain relayer secret", "/cross-chain/relayer/v1.2/submit/secret"],
    ["cross-chain order", "/cross-chain/orders"],
    ["fusion order", "/fusion/orders/v2.0/1/submit"]
  ])("retries a 429 under the cap on a %s POST", async (_name, path) => {
    // A 429 is the gateway refusing before it ran anything, so the replay cannot
    // duplicate an order. Every route behaves the same way.
    const widget = installWidget([() => tooMany("swap:write", "0"), () => ok("relayed")]);
    const client = started({ retry: { maxAttempts: 2 } });

    const response = await client.fetch(path, { method: "POST", body: "{}" });

    expect(await response.text()).toBe("relayed");
    expect(widget.calls).toHaveLength(2);
  });

  it.each([
    ["cross-chain relayer", "/cross-chain/relayer"],
    ["cross-chain order", "/cross-chain/orders"]
  ])("gives a %s POST exactly one attempt on a 500, which may have run", async (_name, path) => {
    const widget = installWidget([() => new Response("upstream exploded", { status: 500 })]);
    const client = started();

    const response = await client.fetch(path, { method: "POST", body: "{}" });

    expect(response.status).toBe(500);
    expect(widget.calls).toHaveLength(1);
  });

  it("gives a 503 exactly one attempt even when it carries Retry-After", async () => {
    // Only a 429 is a refusal the gateway answers before running the request.
    const widget = installWidget([() => new Response("unavailable", { status: 503, headers: { "retry-after": "0" } })]);
    const client = started({ retry: { maxAttempts: 3 } });

    const response = await client.fetch("/cross-chain/relayer", { method: "POST", body: "{}" });

    expect(response.status).toBe(503);
    expect(widget.calls).toHaveLength(1);
  });

  it("gives a network failure exactly one attempt", async () => {
    const widget = installWidget([() => Promise.reject(new Error("socket closed"))]);
    const client = started();

    const error = await client.fetch("/cross-chain/relayer", { method: "POST", body: "{}" }).catch((c: unknown) => c);

    expect(widget.calls).toHaveLength(1);
    expect(error).not.toBeInstanceOf(WidgetBridgeRateLimitError);
  });

  it("retries a swap build the same way, since the rule is the response", async () => {
    const widget = installWidget([() => tooMany("swap:write", "0"), () => ok("built")]);
    const client = started({ retry: { maxAttempts: 2 } });

    const response = await client.fetch("/swap/v6.0/1/swap", { method: "POST", body: "{}" });

    expect(await response.text()).toBe("built");
    expect(widget.calls).toHaveLength(2);
  });
});

describe("the interactive wait cap", () => {
  it("waits out a Retry-After at the cap and retries", async () => {
    const widget = installWidget([() => tooMany("scope", "5"), () => ok("second")]);
    const client = started();

    const began = Date.now();
    const response = await client.fetch("/token/v1.7/1/search");

    expect(await response.text()).toBe("second");
    expect(widget.calls).toHaveLength(2);
    expect(Date.now() - began).toBeGreaterThanOrEqual(4_900);
  }, 20_000);

  it("throws at once when Retry-After is above the cap, naming the wait", async () => {
    const widget = installWidget([() => tooMany("scope", "6")]);
    const client = started();

    const began = Date.now();
    const error = await client.fetch("/token/v1.7/1/search").catch((cause: unknown) => cause);

    expect(widget.calls).toHaveLength(1);
    expect(error).toBeInstanceOf(WidgetBridgeRateLimitError);
    expect(error).toMatchObject({ bucket: "scope", retryAfterMs: 6_000 });
    // It must not sit through five seconds and then give up.
    expect(Date.now() - began).toBeLessThan(1_000);
  });

  it("spends the cap per attempt, so two 3-second waits are both taken", async () => {
    const widget = installWidget([() => tooMany("scope", "3"), () => tooMany("scope", "3"), () => ok("third")]);
    const client = started({ retry: { maxAttempts: 3 } });

    const response = await client.fetch("/token/v1.7/1/search");

    expect(await response.text()).toBe("third");
    expect(widget.calls).toHaveLength(3);
  }, 20_000);

  it("applies the same cap to a POST on the relayer route", async () => {
    const above = installWidget([() => tooMany("swap:write", "6")]);
    const error = await started()
      .fetch("/cross-chain/relayer", { method: "POST", body: "{}" })
      .catch((cause: unknown) => cause);

    expect(above.calls).toHaveLength(1);
    expect(error).toBeInstanceOf(WidgetBridgeRateLimitError);
    expect(error).toMatchObject({ bucket: "swap:write", retryAfterMs: 6_000 });

    Reflect.deleteProperty(window, "OneInchWidget");
    const atCap = installWidget([() => tooMany("swap:write", "5"), () => ok("relayed")]);
    const response = await started().fetch("/cross-chain/relayer", { method: "POST", body: "{}" });

    expect(await response.text()).toBe("relayed");
    expect(atCap.calls).toHaveLength(2);
  }, 30_000);
});

describe("a session that is permanently dead", () => {
  it("does not retry 401 WIDGET_SESSION_REVOKED and hands the refusal back", async () => {
    const widget = installWidget([
      () =>
        new Response(JSON.stringify({ code: "WIDGET_SESSION_REVOKED" }), {
          status: 401,
          headers: { "content-type": "application/json" }
        })
    ]);
    const client = started();

    const response = await client.fetch("/token/v1.7/1/search");

    expect(response.status).toBe(401);
    expect(widget.calls).toHaveLength(1);
    expect(await response.json()).toEqual({ code: "WIDGET_SESSION_REVOKED" });
  });

  it("does not retry 403 scope_denied and hands the refusal back", async () => {
    const widget = installWidget([
      () =>
        new Response(JSON.stringify({ code: "scope_denied" }), {
          status: 403,
          headers: { "x-widget-error": "scope_denied", "content-type": "application/json" }
        })
    ]);
    const client = started();

    const response = await client.fetch("/web3/1", { method: "POST", body: "{}" });

    expect(response.status).toBe(403);
    expect(widget.calls).toHaveLength(1);
    expect(response.headers.get("x-widget-error")).toBe("scope_denied");
  });
});

describe("coalescing identical in-flight reads", () => {
  it("shares one bridge call between two identical concurrent GETs", async () => {
    let release: (response: Response) => void = () => undefined;
    const gate = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const widget = installWidget([() => gate]);
    const client = started();

    const first = client.fetch("/token/v1.7/1/search", { query: { query: "1INCH" } });
    const second = client.fetch("/token/v1.7/1/search", { query: { query: "1INCH" } });
    // Both callers are attached before the answer lands, which is the case the
    // 140-for-13 probing produced: one question asked many times at once.
    release(ok("shared"));

    const [a, b] = await Promise.all([first, second]);
    expect(await a.text()).toBe("shared");
    expect(await b.text()).toBe("shared");
    expect(widget.calls).toHaveLength(1);
  });

  it("keeps different questions apart", async () => {
    const widget = installWidget([() => ok("x")]);
    const client = started();

    await Promise.all([
      client.fetch("/token/v1.7/1/search", { query: { query: "1INCH" } }),
      client.fetch("/token/v1.7/1/search", { query: { query: "USDC" } })
    ]);

    expect(widget.calls).toHaveLength(2);
  });

  it("does not let a coalesced entry outlive its request", async () => {
    const widget = installWidget([() => ok("first"), () => ok("second")]);
    const client = started();

    const first = await client.fetch("/token/v1.7/1/search");
    expect(await first.text()).toBe("first");
    // Settled, so this is a new call rather than a replayed response.
    const second = await client.fetch("/token/v1.7/1/search");
    expect(await second.text()).toBe("second");
    expect(widget.calls).toHaveLength(2);
  });

  it("coalesces the retry sequence, so a refused read is waited out once", async () => {
    const widget = installWidget([() => tooMany("scope", "1"), () => ok("second")]);
    const client = started({ retry: { maxRetryAfterMs: 2000 } });

    const first = client.fetch("/token/v1.7/1/search");
    const second = client.fetch("/token/v1.7/1/search");
    const [a, b] = await Promise.all([first, second]);

    expect(await a.text()).toBe("second");
    expect(await b.text()).toBe("second");
    // One attempt sequence shared by both callers: the refusal is waited out once.
    expect(widget.calls).toHaveLength(2);
  });

  it("never coalesces a write, which must not be shared", async () => {
    const widget = installWidget([() => ok("a"), () => ok("b")]);
    const client = started();

    await Promise.all([
      client.fetch("/fusion/orders/v2.0/1/submit", { method: "POST", body: "{}" }),
      client.fetch("/fusion/orders/v2.0/1/submit", { method: "POST", body: "{}" })
    ]);

    expect(widget.calls).toHaveLength(2);
  });

  it("can be turned off for a caller that needs a fresh read", async () => {
    const widget = installWidget([() => ok("x")]);
    const client = started({ coalesceReads: false });

    await Promise.all([client.fetch("/token/v1.7/1/search"), client.fetch("/token/v1.7/1/search")]);

    expect(widget.calls).toHaveLength(2);
  });

  it("does not coalesce across a key switch", async () => {
    let release: (response: Response) => void = () => undefined;
    const gate = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const widget = installWidget([() => gate]);
    const client = createClient({ publishableKeys: { general: "pk_general", ledger: "pk_ledger" } });
    client.setIntegratorKey("general");
    client.setEnabled(true);

    // The first call is in flight under `general` when the host switches key.
    const first = client.fetch("/token/v1.7/1/search");
    client.setIntegratorKey("ledger");
    const second = client.fetch("/token/v1.7/1/search");
    release(ok("ledger-answer"));

    const [firstResult, secondResult] = await Promise.allSettled([first, second]);
    expect(firstResult.status).toBe("fulfilled");
    expect(secondResult.status).toBe("fulfilled");
    // The coalescing key carries the generation, so a call issued under the new
    // key starts its own attempt sequence instead of joining the old one's.
    expect(widget.fetches()).toBe(2);
  });
});
