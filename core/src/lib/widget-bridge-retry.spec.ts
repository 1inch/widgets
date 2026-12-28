import {
  backoffDelay,
  bridgeRequestKey,
  DEFAULT_RETRY_POLICY,
  InflightCoalescer,
  isIdempotentMethod,
  isRetryableStatus,
  nextDelay,
  parseRetryAfter,
  readLimitBucket,
  readRefusalCode,
  WidgetBridgeRateLimitError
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

  it("waits out an advertised 5 s, which is the interactive ceiling", () => {
    expect(nextDelay(0, 5_000)).toBe(5_000);
  });

  it("refuses an advertised 6 s, which is above the ceiling", () => {
    expect(nextDelay(0, 6_000)).toBeNull();
  });

  it("falls back to jittered backoff when no header was sent", () => {
    expect(nextDelay(0, null, DEFAULT_RETRY_POLICY, () => 0.5)).toBe(125);
  });
});

describe("isRetryableStatus", () => {
  it("retries a 429 on every route, because the gateway refused before running it", () => {
    expect(isRetryableStatus(429)).toBe(true);
  });

  it("retries nothing else, because every other answer may follow execution", () => {
    for (const status of [200, 400, 401, 403, 404, 422, 500, 502, 503, 504]) {
      expect(isRetryableStatus(status)).toBe(false);
    }
  });
});

describe("isIdempotentMethod", () => {
  it("treats reads as shareable and writes as not", () => {
    for (const method of ["GET", "HEAD", "OPTIONS", "get"]) {
      expect(isIdempotentMethod(method)).toBe(true);
    }
    for (const method of ["POST", "PUT", "PATCH", "DELETE", "post"]) {
      expect(isIdempotentMethod(method)).toBe(false);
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

  describe("a caller joining while the last waiter is leaving", () => {
    // `release` runs a microtask or more after the abort, so the dying entry is
    // still in the table when the next caller joins. It must not be handed the
    // call that is already rejecting with the abort reason.
    const deferred = (): { promise: Promise<string>; settle: (value: string) => void } => {
      let settle: (value: string) => void = () => undefined;
      const promise = new Promise<string>((resolve) => {
        settle = resolve;
      });
      return { promise, settle };
    };

    it("starts a fresh call for the next caller instead of failing it with AbortError", async () => {
      const coalescer = new InflightCoalescer<string>();
      let calls = 0;
      const runs: Array<{ signal: AbortSignal; settle: (value: string) => void }> = [];
      const run = (signal: AbortSignal): Promise<string> => {
        calls += 1;
        const pending = deferred();
        runs.push({ signal, settle: pending.settle });
        // Stand-in for a fetch: the shared signal ends the call with its reason.
        signal.addEventListener("abort", () => undefined, { once: true });
        return pending.promise;
      };

      const first = new AbortController();
      const abandoned = coalescer.join("k", run, first.signal);
      first.abort();

      // Same tick as the abort, before the abandoned call's `release` can run.
      const second = coalescer.join("k", run);

      expect(calls).toBe(2);
      expect(runs[0]?.signal.aborted).toBe(true);
      expect(runs[1]?.signal.aborted).toBe(false);

      runs[1]?.settle("real value");
      await expect(second).resolves.toBe("real value");
      await expect(abandoned).rejects.toBeDefined();
      // The fresh call is the only one that produced a value, so no duplicate
      // answer was manufactured on top of a shared call.
      expect(calls).toBe(2);
    });

    it("still shares the call with a waiter that stays attached", async () => {
      const coalescer = new InflightCoalescer<string>();
      let calls = 0;
      const runs: Array<{ signal: AbortSignal; settle: (value: string) => void }> = [];
      const run = (signal: AbortSignal): Promise<string> => {
        calls += 1;
        const pending = deferred();
        runs.push({ signal, settle: pending.settle });
        return pending.promise;
      };

      const first = new AbortController();
      const abandoned = coalescer.join("k", run, first.signal);
      const staying = coalescer.join("k", run);
      expect(calls).toBe(1);

      first.abort();
      expect(runs[0]?.signal.aborted).toBe(false);

      // A third caller arriving after the abort still joins the live call.
      const late = coalescer.join("k", run);
      expect(calls).toBe(1);

      runs[0]?.settle("shared value");
      await expect(staying).resolves.toBe("shared value");
      await expect(late).resolves.toBe("shared value");
      await expect(abandoned).rejects.toBeDefined();
      expect(calls).toBe(1);
    });

    it("aborts the fresh call when its own last waiter leaves", async () => {
      const coalescer = new InflightCoalescer<string>();
      const signals: AbortSignal[] = [];
      const run = (signal: AbortSignal): Promise<string> => {
        signals.push(signal);
        return new Promise<string>(() => undefined);
      };

      const first = new AbortController();
      void coalescer.join("k", run, first.signal).catch(() => undefined);
      first.abort();

      const second = new AbortController();
      void coalescer.join("k", run, second.signal).catch(() => undefined);
      second.abort();

      expect(signals).toHaveLength(2);
      expect(signals[0]?.aborted).toBe(true);
      expect(signals[1]?.aborted).toBe(true);
    });

    it("clear still aborts every call, including one started after an abort", async () => {
      const coalescer = new InflightCoalescer<string>();
      const signals: AbortSignal[] = [];
      const run = (signal: AbortSignal): Promise<string> => {
        signals.push(signal);
        return new Promise<string>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      };

      const first = new AbortController();
      void coalescer.join("k", run, first.signal).catch(() => undefined);
      first.abort();

      const surviving = coalescer.join("k", run);
      expect(coalescer.size).toBe(1);
      coalescer.clear();
      expect(coalescer.size).toBe(0);
      expect(signals.every((signal) => signal.aborted)).toBe(true);
      await expect(surviving).rejects.toBeDefined();
    });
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
