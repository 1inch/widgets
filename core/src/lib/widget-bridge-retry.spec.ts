import {
  backoffDelay,
  bridgeReplay,
  bridgeRequestKey,
  DEFAULT_RETRY_POLICY,
  defaultReplay,
  InflightCoalescer,
  nextDelay,
  parseRetryAfter,
  readLimitBucket,
  readRefusalCode,
  WidgetBridgeRateLimitError,
  BRIDGE_REPLAY_RULES
} from "./widget-bridge-retry";

describe("parseRetryAfter", () => {
  it("reads delta-seconds", () => {
    expect(parseRetryAfter("60")).toBe(60_000);
    expect(parseRetryAfter("0")).toBe(0);
    expect(parseRetryAfter(" 7 ")).toBe(7_000);
    expect(parseRetryAfter("60, 60")).toBe(60_000);
    expect(parseRetryAfter("3, 1")).toBe(3_000);
  });

  it("reads an HTTP-date as the remaining time", () => {
    const now = Date.parse("2026-10-21T07:27:00Z");
    expect(parseRetryAfter("Wed, 21 Oct 2026 07:28:00 GMT", now)).toBe(60_000);
  });

  it("floors an HTTP-date in the past at zero rather than going negative", () => {
    const now = Date.parse("2026-10-21T07:29:00Z");
    expect(parseRetryAfter("Wed, 21 Oct 2026 07:28:00 GMT", now)).toBe(0);
  });

  it("returns null for an absent or unreadable header", () => {
    expect(parseRetryAfter(null)).toBeNull();
    expect(parseRetryAfter(undefined)).toBeNull();
    expect(parseRetryAfter("")).toBeNull();
    expect(parseRetryAfter("soon")).toBeNull();
    expect(parseRetryAfter("-5")).toBeNull();
  });
});

describe("backoffDelay", () => {
  const policy = { baseDelayMs: 250, maxBackoffMs: 2000 };

  it("doubles the ceiling per attempt and caps it", () => {
    // random() = 1 would be exclusive in practice; 0.999 shows the ceiling bound.
    expect(backoffDelay(0, policy, () => 0.999)).toBe(249);
    expect(backoffDelay(1, policy, () => 0.999)).toBe(499);
    expect(backoffDelay(2, policy, () => 0.999)).toBe(999);
    // Attempt 3 would be 2000, which the cap already holds at 2000.
    expect(backoffDelay(3, policy, () => 0.999)).toBe(1998);
    expect(backoffDelay(9, policy, () => 0.999)).toBe(1998);
  });

  it("stays inside the full-jitter bounds", () => {
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const ceiling = Math.min(policy.maxBackoffMs, policy.baseDelayMs * 2 ** attempt);
      for (const sample of [0, 0.25, 0.5, 0.75, 0.999]) {
        const delay = backoffDelay(attempt, policy, () => sample);
        expect(delay).toBeGreaterThanOrEqual(0);
        expect(delay).toBeLessThan(ceiling);
      }
    }
  });

  it("can return zero, which is the point of full jitter", () => {
    expect(backoffDelay(3, policy, () => 0)).toBe(0);
  });
});

describe("nextDelay", () => {
  it("honours an advertised wait below the ceiling", () => {
    expect(nextDelay(0, 1500)).toBe(1500);
  });

  it("refuses to wait past the interactive ceiling", () => {
    // The gateway's staging 429 advertises 60 s; a click must not hang for it.
    expect(nextDelay(0, 60_000)).toBeNull();
  });

  it("falls back to jittered backoff when no header was sent", () => {
    expect(nextDelay(0, null, DEFAULT_RETRY_POLICY, () => 0.5)).toBe(125);
  });
});

describe("bridgeReplay", () => {
  it("never replays order submission", () => {
    for (const path of ["/fusion/orders/v2.0/1/submit", "/fusion-plus/orders/v1.1/1/submit", "/cross-chain/orders"]) {
      expect(bridgeReplay("POST", path)).toBe("never");
    }
  });

  it("never replays the relayer", () => {
    expect(bridgeReplay("POST", "/fusion/relayer/v2.0/1/submit")).toBe("never");
    expect(bridgeReplay("POST", "/fusion-plus/relayer/v1.0/submit")).toBe("never");
    expect(bridgeReplay("POST", "/cross-chain/relayer")).toBe("never");
  });

  it("replays reads of the order status, which the same prefix covers", () => {
    expect(bridgeReplay("GET", "/fusion/orders/v2.0/1/0xabc/order/status")).toBe("safe");
  });

  it("replays a swap build, which changes no server state", () => {
    expect(bridgeReplay("POST", "/swap/v6.0/1/swap")).toBe("safe");
    expect(bridgeReplay("GET", "/swap/v6.0/1/direct-call-swap")).toBe("safe");
  });

  it("replays widget JSON-RPC, which the scope catalog restricts to read-only methods", () => {
    expect(bridgeReplay("POST", "/web3/1")).toBe("safe");
    expect(bridgeReplay("POST", "/web3/137/archive")).toBe("safe");
    expect(bridgeReplay("POST", "/web3/137/full")).toBe("safe");
  });

  it("never replays an orderbook write", () => {
    expect(bridgeReplay("POST", "/orderbook/v4.1/1/order")).toBe("never");
    expect(bridgeReplay("DELETE", "/orderbook/v4.1/1/order/0xabc")).toBe("never");
  });

  it("falls back to method idempotence for a path no rule claims", () => {
    expect(bridgeReplay("GET", "/token/v1.7/1/search")).toBe("safe");
    expect(bridgeReplay("POST", "/unclassified/write")).toBe("never");
    expect(defaultReplay("get")).toBe("safe");
    expect(defaultReplay("POST")).toBe("never");
  });

  it("decides on the path, so a query cannot smuggle a write past a read rule", () => {
    expect(bridgeReplay("POST", "/fusion/orders?x=1")).toBe("never");
    expect(bridgeReplay("GET", "/token/v1.7/1/search?query=1INCH")).toBe("safe");
  });

  it("matches case-insensitively on the method", () => {
    expect(bridgeReplay("post", "/fusion/orders")).toBe("never");
  });

  it("gives every rule a reason, so the table documents itself", () => {
    for (const rule of BRIDGE_REPLAY_RULES) {
      expect(rule.reason.length).toBeGreaterThan(10);
    }
  });
});

describe("readLimitBucket", () => {
  it("reads the bucket name the gateway sets", () => {
    const headers = new Headers({ "X-Widget-Limit-Bucket": "web3:rpc" });
    expect(readLimitBucket(headers)).toBe("web3:rpc");
  });

  it("returns null when the response carries none, as a cached older loader does", () => {
    expect(readLimitBucket(new Headers())).toBeNull();
    expect(readLimitBucket(undefined)).toBeNull();
  });
});

describe("readRefusalCode", () => {
  it("reads the header a scope refusal carries", async () => {
    const response = new Response(null, { status: 403, headers: { "X-Widget-Error": "scope_denied" } });
    expect(await readRefusalCode(response)).toBe("scope_denied");
  });

  it("reads the body code a session revocation carries", async () => {
    const response = new Response(JSON.stringify({ code: "WIDGET_SESSION_REVOKED" }), { status: 401 });
    expect(await readRefusalCode(response)).toBe("WIDGET_SESSION_REVOKED");
  });

  it("leaves the caller's body readable", async () => {
    const response = new Response(JSON.stringify({ code: "WIDGET_SESSION_REVOKED" }), { status: 401 });
    await readRefusalCode(response);
    expect(await response.json()).toEqual({ code: "WIDGET_SESSION_REVOKED" });
  });

  it("returns null for a body it cannot read", async () => {
    expect(await readRefusalCode(new Response("not json", { status: 401 }))).toBeNull();
    expect(await readRefusalCode(new Response(null, { status: 401 }))).toBeNull();
  });
});

describe("WidgetBridgeRateLimitError", () => {
  it("carries the bucket and the advertised wait", () => {
    const error = new WidgetBridgeRateLimitError({
      bucket: "session-across",
      retryAfterMs: 60_000,
      attempts: 1,
      response: new Response(null, { status: 429 })
    });
    expect(error.code).toBe("rate_limited");
    expect(error.bucket).toBe("session-across");
    expect(error.retryAfterMs).toBe(60_000);
    expect(error.retryAfterSeconds).toBe(60);
    expect(error.attempts).toBe(1);
    expect(error.message).toContain("session-across");
    expect(error.message).toContain("60 seconds");
  });

  it("rounds a sub-second wait up to one second for display", () => {
    const error = new WidgetBridgeRateLimitError({
      bucket: "ip",
      retryAfterMs: 200,
      attempts: 2,
      response: new Response(null, { status: 429 })
    });
    expect(error.retryAfterSeconds).toBe(1);
  });

  it("stays useful when the response named no bucket and no wait", () => {
    const error = new WidgetBridgeRateLimitError({
      bucket: null,
      retryAfterMs: null,
      attempts: 3,
      response: new Response(null, { status: 429 })
    });
    expect(error.bucket).toBeNull();
    expect(error.retryAfterSeconds).toBeNull();
    expect(error.message).toContain("later");
  });
});

describe("bridgeRequestKey", () => {
  it("gives identical requests the same key regardless of query and header order", () => {
    const a = bridgeRequestKey({
      method: "GET",
      path: "/token/v1.7/1/search",
      query: { b: "2", a: "1" },
      headers: { accept: "x", "content-type": "y" }
    });
    const b = bridgeRequestKey({
      method: "get",
      path: "/token/v1.7/1/search",
      query: { a: "1", b: "2" },
      headers: { "content-type": "y", accept: "x" }
    });
    expect(a).toBe(b);
  });

  it("separates requests that differ in any part", () => {
    const base = { method: "GET", path: "/token/v1.7/1/search" };
    const keys = new Set([
      bridgeRequestKey(base),
      bridgeRequestKey({ ...base, path: "/token/v1.7/10/search" }),
      bridgeRequestKey({ ...base, query: { query: "1INCH" } }),
      bridgeRequestKey({ ...base, body: "x" }),
      bridgeRequestKey({ ...base, headers: { accept: "text/plain" } }),
      bridgeRequestKey({ ...base, method: "POST" })
    ]);
    expect(keys.size).toBe(6);
  });

  it("keeps repeated query values distinct from one joined value", () => {
    const repeated = bridgeRequestKey({ method: "GET", path: "/x", query: { id: ["1", "2"] } });
    const joined = bridgeRequestKey({ method: "GET", path: "/x", query: { id: "1,2" } });
    expect(repeated).not.toBe(joined);
  });
});

describe("InflightCoalescer", () => {
  it("shares one call between identical concurrent requests", async () => {
    const coalescer = new InflightCoalescer<string>();
    let calls = 0;
    const run = (): Promise<string> => {
      calls += 1;
      return Promise.resolve("answer");
    };
    const [a, b] = await Promise.all([coalescer.join("k", run), coalescer.join("k", run)]);
    expect(calls).toBe(1);
    expect(a).toBe("answer");
    expect(b).toBe("answer");
  });

  it("keeps different keys apart", async () => {
    const coalescer = new InflightCoalescer<string>();
    let calls = 0;
    const run = (): Promise<string> => {
      calls += 1;
      return Promise.resolve("answer");
    };
    await Promise.all([coalescer.join("a", run), coalescer.join("b", run)]);
    expect(calls).toBe(2);
  });

  it("does not let an entry outlive its request", async () => {
    const coalescer = new InflightCoalescer<string>();
    let calls = 0;
    const run = (): Promise<string> => {
      calls += 1;
      return Promise.resolve(`answer-${calls}`);
    };
    await coalescer.join("k", run);
    // Settled, so the next read must be a fresh call rather than a stale response.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(coalescer.size).toBe(0);
    expect(await coalescer.join("k", run)).toBe("answer-2");
    expect(calls).toBe(2);
  });

  it("evicts on rejection too, so one failure does not poison the key", async () => {
    const coalescer = new InflightCoalescer<string>();
    await expect(coalescer.join("k", () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(coalescer.size).toBe(0);
    expect(await coalescer.join("k", () => Promise.resolve("ok"))).toBe("ok");
  });

  it("keeps one waiter when another aborts, and aborts the call only when the last one leaves", async () => {
    const coalescer = new InflightCoalescer<string>();
    let sharedSignal: AbortSignal | null = null;
    let release: (value: string) => void = () => undefined;
    const pending = new Promise<string>((resolve) => {
      release = resolve;
    });
    const run = (signal: AbortSignal): Promise<string> => {
      sharedSignal = signal;
      return pending;
    };

    const firstAbort = new AbortController();
    const first = coalescer.join("k", run, firstAbort.signal);
    const second = coalescer.join("k", run);
    firstAbort.abort();

    // The shared call survives one caller leaving.
    expect(sharedSignal?.aborted).toBe(false);
    await expect(first).rejects.toBeDefined();

    release("still here");
    expect(await second).toBe("still here");
  });

  it("aborts the shared call once its last waiter leaves", async () => {
    const coalescer = new InflightCoalescer<string>();
    let sharedSignal: AbortSignal | null = null;
    const run = (signal: AbortSignal): Promise<string> => {
      sharedSignal = signal;
      return new Promise<string>(() => undefined);
    };
    const only = new AbortController();
    void coalescer.join("k", run, only.signal);
    only.abort();
    expect(sharedSignal?.aborted).toBe(true);
  });

  it("refuses a key that is already aborted instead of starting a call", async () => {
    const coalescer = new InflightCoalescer<string>();
    const controller = new AbortController();
    controller.abort();
    let started = false;
    await expect(
      coalescer.join(
        "k",
        () => {
          started = true;
          return Promise.resolve("x");
        },
        controller.signal
      )
    ).rejects.toBeDefined();
    expect(started).toBe(false);
  });

  it("clears every entry and aborts the calls behind them", async () => {
    const coalescer = new InflightCoalescer<string>();
    let sharedSignal: AbortSignal | null = null;
    const first = coalescer.join("k", (signal) => {
      sharedSignal = signal;
      return new Promise<string>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    });
    expect(coalescer.size).toBe(1);
    coalescer.clear();
    expect(coalescer.size).toBe(0);
    expect(sharedSignal?.aborted).toBe(true);
    await expect(first).rejects.toBeDefined();
  });
});
