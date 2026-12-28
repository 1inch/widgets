import {
  HttpClient,
  HttpErrorResponse,
  HttpEventType,
  HttpParams,
  HttpRequest,
  HttpResponse,
  provideHttpClient,
  withInterceptors,
  type HttpEvent
} from "@angular/common/http";
import { provideHttpClientTesting, HttpTestingController } from "@angular/common/http/testing";
import { signal, type WritableSignal } from "@angular/core";
import { TestBed } from "@angular/core/testing";
import { firstValueFrom, type Observable } from "rxjs";

import {
  WidgetBridgeManagerService,
  provideWidgetBridge,
  widgetBridgeInterceptor,
  type WidgetBridgeConfig,
  type WidgetBridgeFetchInit,
  type WidgetBridgeGetSessionToken
} from "../index";
import { WidgetBridgeRateLimitError } from "@1inch/widgets";

const ORIGIN = "https://widget.business.1inch.com";
const PREFIX = "https://proxy-app.1inch.com/v2.0";
const KEYS = { general: "pk_general", ledger: "pk_ledger", safe: "pk_safe" };

interface RecordedCall {
  path: string;
  init?: WidgetBridgeFetchInit;
  publishableKey: string;
}

interface HandleDouble {
  publishableKey: string;
  fetch: jest.Mock<Promise<Response>, [string, WidgetBridgeFetchInit | undefined]>;
  disconnect: jest.Mock<void, []>;
}

interface ConnectOptions {
  widgetOrigin: string;
  auth: { publishableKey: string; getSessionToken?: WidgetBridgeGetSessionToken };
}

interface Harness {
  http: HttpClient;
  httpMock: HttpTestingController;
  enabled: WritableSignal<boolean>;
  integratorKey: WritableSignal<string>;
  calls: RecordedCall[];
  handles: HandleDouble[];
  options: ConnectOptions[];
  /** Replaces what the config's `getSessionToken` getter returns, as a live host would. */
  setSessionHook: (hook: WidgetBridgeGetSessionToken | undefined) => void;
  setResponse: (response: Response | (() => Promise<Response>)) => void;
}

function at<T>(items: readonly T[], index: number): T {
  const item = items[index];
  if (item === undefined) throw new Error(`Missing test item ${index}.`);
  return item;
}

function bridged(path = "/swap", query = ""): string {
  return `${PREFIX}${path}${query}`;
}

function jsonResponse(body: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...extraHeaders }
  });
}

function setup(partial?: Partial<WidgetBridgeConfig>): Harness {
  const enabled = signal(true);
  const integratorKey = signal("general");
  // A host that derives the hook from its own state: the getter reads a signal,
  // so the manager's effect tracks it the way it tracks the other two.
  const sessionHook = signal<WidgetBridgeGetSessionToken | undefined>(partial?.getSessionToken);
  const calls: RecordedCall[] = [];
  const handles: HandleDouble[] = [];
  const options: ConnectOptions[] = [];
  let respond: () => Promise<Response> = () => Promise.resolve(jsonResponse({ ok: true }));

  const connect = jest.fn((connectOptions: ConnectOptions): HandleDouble => {
    options.push(connectOptions);
    const handle: HandleDouble = {
      publishableKey: connectOptions.auth.publishableKey,
      fetch: jest.fn((path: string, init?: WidgetBridgeFetchInit) => {
        calls.push({ path, init, publishableKey: connectOptions.auth.publishableKey });
        return respond();
      }),
      disconnect: jest.fn()
    };
    handles.push(handle);
    return {
      ...handle,
      ready: Promise.resolve(),
      fetch: (path: string, init?: WidgetBridgeFetchInit) => handle.fetch(path, init)
    } as HandleDouble;
  });
  Object.defineProperty(window, "OneInchWidget", { configurable: true, writable: true, value: { connect } });

  const config: WidgetBridgeConfig = {
    widgetOrigin: ORIGIN,
    publishableKeys: KEYS,
    upstreamPrefix: PREFIX,
    ...partial,
    enabled: partial?.enabled ?? enabled,
    integratorKey: partial?.integratorKey ?? integratorKey,
    // After the spread so a live getter always wins: the manager reads this on
    // every push, which is what lets a hook set later reach the iframe.
    get getSessionToken(): WidgetBridgeGetSessionToken | undefined {
      return sessionHook();
    }
  };
  TestBed.configureTestingModule({
    providers: [
      provideWidgetBridge(config),
      provideHttpClient(withInterceptors([widgetBridgeInterceptor])),
      provideHttpClientTesting()
    ]
  });
  TestBed.inject(WidgetBridgeManagerService);

  return {
    http: TestBed.inject(HttpClient),
    httpMock: TestBed.inject(HttpTestingController),
    enabled,
    integratorKey,
    calls,
    handles,
    options,
    setSessionHook: (hook) => {
      sessionHook.set(hook);
      TestBed.tick();
    },
    setResponse: (response) => {
      respond = typeof response === "function" ? response : () => Promise.resolve(response);
    }
  };
}

async function capture(source: Observable<unknown>): Promise<HttpErrorResponse> {
  try {
    await firstValueFrom(source);
  } catch (error) {
    if (error instanceof HttpErrorResponse) return error;
    throw error;
  }
  throw new Error("Expected the bridge request to fail.");
}

/**
 * The bridge's own refusal, as the adapter carries it: `HttpErrorResponse.error` is the
 * `WidgetBridgeRateLimitError` the policy threw, so the attempt count and the advertised
 * wait survive onto the Angular error a caller sees.
 */
function bridgeRefusalOn(error: HttpErrorResponse): WidgetBridgeRateLimitError {
  const refusal = error.error;
  if (!(refusal instanceof WidgetBridgeRateLimitError)) {
    throw new Error(`Expected the bridge refusal on .error, got ${String(refusal)}`);
  }
  return refusal;
}

describe("widgetBridgeInterceptor", () => {
  afterEach(() => {
    TestBed.inject(HttpTestingController).verify();
    Reflect.deleteProperty(window, "OneInchWidget");
    jest.restoreAllMocks();
    TestBed.resetTestingModule();
  });

  it("leaves a non-matching host on the normal client", async () => {
    const { http, httpMock, calls } = setup();
    const url = "https://example.com/v2.0/swap";
    const pending = firstValueFrom(http.get(url));

    const request = httpMock.expectOne(url);
    expect(calls).toEqual([]);
    request.flush({ via: "proxy" });

    await expect(pending).resolves.toEqual({ via: "proxy" });
  });

  it("leaves a relative url and a different path prefix on the normal client", async () => {
    const { http, httpMock } = setup();
    const relative = firstValueFrom(http.get("/swap"));
    httpMock.expectOne("/swap").flush({ relative: true });
    await expect(relative).resolves.toEqual({ relative: true });

    const sibling = "https://proxy-app.1inch.com/v2.0-extra/swap";
    const pending = firstValueFrom(http.get(sibling));
    httpMock.expectOne(sibling).flush({ sibling: true });
    await expect(pending).resolves.toEqual({ sibling: true });

    const otherPath = "https://proxy-app.1inch.com/swap";
    const rest = firstValueFrom(http.get(otherPath));
    httpMock.expectOne(otherPath).flush({ root: true });
    await expect(rest).resolves.toEqual({ root: true });
  });

  it("uses the configured prefix rather than a hardcoded host", async () => {
    const { http, calls } = setup({
      widgetOrigin: "http://localhost:4300",
      upstreamPrefix: "http://localhost:4200/v2.0"
    });

    await firstValueFrom(http.get("http://localhost:4200/v2.0/swap/v6.0/1/quote"));

    expect(at(calls, 0).path).toBe("/swap/v6.0/1/quote");
    expect(at(calls, 0).publishableKey).toBe("pk_general");
  });

  it("strips the prefix and preserves repeated, single, and encoded query keys", async () => {
    const { http, calls } = setup();

    await firstValueFrom(http.get(bridged("/swap", "?src=1&src=56&dst=USDC&amount=1%2B2")));

    expect(at(calls, 0).path).toBe("/swap");
    expect(at(calls, 0).init?.method).toBe("GET");
    expect(at(calls, 0).init?.query).toEqual({ src: ["1", "56"], dst: "USDC", amount: "1+2" });
    expect(at(calls, 0).init?.body).toBeUndefined();
  });

  it("reads repeated HttpClient params from the request url", async () => {
    const { http, calls } = setup();

    await firstValueFrom(
      http.get(bridged("/token"), { params: new HttpParams({ fromObject: { chain: ["1", "137"] } }) })
    );

    expect(at(calls, 0).path).toBe("/token");
    expect(at(calls, 0).init?.query).toEqual({ chain: ["1", "137"] });
  });

  it.each(["GET", "POST", "PUT", "PATCH", "DELETE"] as const)("maps %s", async (method) => {
    const { http, calls } = setup();
    const pending =
      method === "GET"
        ? firstValueFrom(http.get(bridged()))
        : firstValueFrom(http.request(method, bridged(), { body: { amount: 1 } }));

    await pending;

    expect(at(calls, 0).init?.method).toBe(method);
    if (method !== "GET") expect(at(calls, 0).init?.body).toBe(JSON.stringify({ amount: 1 }));
  });

  it("serializes text, json, form, number, boolean, and empty bodies", async () => {
    const { http, calls } = setup();

    await firstValueFrom(http.post(bridged(), "raw"));
    await firstValueFrom(http.post(bridged(), { amount: 1 }));
    await firstValueFrom(http.post(bridged(), 0));
    await firstValueFrom(http.post(bridged(), false));
    await firstValueFrom(http.post(bridged(), null));
    await firstValueFrom(http.post(bridged(), new HttpParams({ fromObject: { a: "1", b: "2" } })));
    await firstValueFrom(
      http.post(bridged(), new URLSearchParams("a=1&b=2"), {
        headers: { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8" }
      })
    );

    expect(at(calls, 0).init).toEqual(
      expect.objectContaining({ body: "raw", headers: expect.objectContaining({ "content-type": "text/plain" }) })
    );
    expect(at(calls, 1).init?.body).toBe(JSON.stringify({ amount: 1 }));
    expect(at(calls, 1).init?.headers).toEqual({
      accept: "application/json, text/plain, */*",
      "content-type": "application/json"
    });
    expect(at(calls, 2).init).toEqual(
      expect.objectContaining({ body: "0", headers: expect.objectContaining({ "content-type": "application/json" }) })
    );
    expect(at(calls, 3).init).toEqual(expect.objectContaining({ body: "false" }));
    expect(at(calls, 4).init?.body).toBeUndefined();
    expect(at(calls, 4).init?.headers).toEqual({ accept: "application/json, text/plain, */*" });
    expect(at(calls, 5).init).toEqual(
      expect.objectContaining({
        body: "a=1&b=2",
        headers: expect.objectContaining({ "content-type": "application/x-www-form-urlencoded;charset=UTF-8" })
      })
    );
    expect(at(calls, 6).init?.body).toBe("a=1&b=2");
  });

  it("keeps an explicit content type and drops every other request header", async () => {
    const { http, calls } = setup();

    await firstValueFrom(
      http.post(bridged(), { amount: 1 }, { headers: { Authorization: "Bearer test", Accept: "application/xml" } })
    );

    expect(at(calls, 0).init?.headers).toEqual({
      accept: "application/json, text/plain, */*",
      "content-type": "application/json"
    });
  });

  it("carries x-locale from the HttpClient request to the bridge and drops x-foo-bar", async () => {
    const { http, calls } = setup();

    await firstValueFrom(
      http.get(bridged(), { headers: { "X-Locale": "de-DE", "x-foo-bar": "1", Authorization: "Bearer test" } })
    );

    expect(at(calls, 0).init?.headers).toEqual({
      accept: "application/json, text/plain, */*",
      "x-locale": "de-DE"
    });
  });

  it.each([
    ["json", "application/json, text/plain, */*"],
    ["text", "text/plain, */*"],
    ["blob", "*/*"],
    ["arraybuffer", "*/*"]
  ] as const)("sets Accept for responseType %s", async (responseType, accept) => {
    const { http, calls, setResponse } = setup();
    const payload = responseType === "json" ? '{"ok":true}' : "hello";
    setResponse(new Response(payload, { status: 200, headers: { "content-type": "text/plain" } }));

    await firstValueFrom(http.get(bridged(), { responseType }));

    expect(at(calls, 0).init?.headers?.["accept"]).toBe(accept);
  });

  it("emits Sent and copies response headers for a successful json body", async () => {
    const { http, setResponse } = setup();
    setResponse(jsonResponse({ ok: true }, 200, { "x-request-id": "req-1" }));
    const events: HttpEvent<unknown>[] = [];

    await new Promise<void>((resolve, reject) => {
      http.get(bridged(), { observe: "events" }).subscribe({
        next: (event) => events.push(event),
        error: reject,
        complete: resolve
      });
    });

    expect(events[0]).toEqual({ type: HttpEventType.Sent });
    const response = at(events, 1);
    expect(response).toBeInstanceOf(HttpResponse);
    if (!(response instanceof HttpResponse)) return;
    expect(response.body).toEqual({ ok: true });
    expect(response.headers.get("x-request-id")).toBe("req-1");
    expect(response.url).toBe(bridged());
  });

  it("returns text, blobs, and array buffers", async () => {
    const { http, setResponse } = setup();
    const payload = new Response("hello", { status: 200, headers: { "content-type": "text/plain" } });
    setResponse(payload.clone());
    await expect(firstValueFrom(http.get(bridged(), { responseType: "text" }))).resolves.toBe("hello");

    setResponse(payload.clone());
    const blob = await firstValueFrom(http.get(bridged(), { responseType: "blob" }));
    expect(blob).toBeInstanceOf(Blob);
    const blobBytes = await blob.arrayBuffer();
    expect(new TextDecoder().decode(blobBytes)).toBe("hello");

    setResponse(payload.clone());
    const buffer = await firstValueFrom(http.get(bridged(), { responseType: "arraybuffer" }));
    expect(buffer).toBeInstanceOf(ArrayBuffer);
    expect(new TextDecoder().decode(buffer)).toBe("hello");
  });

  it("treats an empty json body as null and an empty text body as an empty string", async () => {
    const { http, setResponse } = setup();
    setResponse(() => Promise.resolve(new Response("", { status: 200 })));

    await expect(firstValueFrom(http.get(bridged()))).resolves.toBeNull();
    await expect(firstValueFrom(http.get(bridged(), { responseType: "text" }))).resolves.toBe("");
  });

  it.each([204, 205])("does not read a %s body", async (status) => {
    const { http, setResponse } = setup();
    const response = new Response(null, { status });
    const text = jest.spyOn(response, "text");
    setResponse(response);

    const result = await firstValueFrom(http.get(bridged(), { observe: "response" }));

    expect(result.status).toBe(status);
    expect(result.body).toBeNull();
    expect(text).not.toHaveBeenCalled();
  });

  it("strips the json security prefix and leaves it in place for text", async () => {
    const { http, setResponse } = setup();
    setResponse(new Response(')]}\',\n{"ok":true}', { status: 200 }));
    await expect(firstValueFrom(http.get(bridged()))).resolves.toEqual({ ok: true });

    setResponse(new Response(")]}',\nkeep", { status: 200 }));
    await expect(firstValueFrom(http.get(bridged(), { responseType: "text" }))).resolves.toBe(")]}',\nkeep");
  });

  it("wraps malformed json on a 2xx response and keeps the text for a 5xx response", async () => {
    const { http, setResponse } = setup();
    setResponse(new Response("not-json", { status: 200 }));
    const parsed = await capture(http.get(bridged()));
    expect(parsed.status).toBe(200);
    expect(parsed.error).toBeInstanceOf(SyntaxError);

    setResponse(new Response("nope", { status: 500 }));
    const failed = await capture(http.get(bridged()));
    expect(failed.status).toBe(500);
    expect(failed.error).toBe("nope");
  });

  it("returns parsed 4xx and 5xx json bodies and a null empty error body", async () => {
    const { http, setResponse } = setup();
    setResponse(jsonResponse({ message: "bad" }, 404));
    const missing = await capture(http.get(bridged()));
    expect(missing.status).toBe(404);
    expect(missing.error).toEqual({ message: "bad" });

    setResponse(jsonResponse({ message: "down" }, 503));
    const unavailable = await capture(http.get(bridged()));
    expect(unavailable.status).toBe(503);
    expect(unavailable.error).toEqual({ message: "down" });

    setResponse(new Response("", { status: 502 }));
    const empty = await capture(http.get(bridged()));
    expect(empty.status).toBe(502);
    expect(empty.error).toBeNull();
  });

  it("uses status 0 when the bridge rejects the call, and keeps a status carried on the error", async () => {
    const { http, setResponse, httpMock } = setup();
    setResponse(() => Promise.reject(new Error("socket hang up")));
    const transport = await capture(http.get(bridged()));
    expect(transport.status).toBe(0);
    expect(transport.error).toEqual(expect.objectContaining({ message: "socket hang up" }));
    httpMock.expectNone(bridged());

    setResponse(() =>
      Promise.reject(Object.assign(new Error("bad gateway"), { status: 502, statusText: "Bad Gateway" }))
    );
    const carried = await capture(http.get(bridged()));
    expect(carried.status).toBe(502);
    expect(carried.statusText).toBe("Bad Gateway");
  });

  it("rejects binary bodies, a GET body, and unsupported methods without calling the bridge", async () => {
    const { http, calls, httpMock } = setup();

    const binary = await capture(http.request(new HttpRequest("POST", bridged(), new Uint8Array([1, 2]))));
    const blob = await capture(http.request(new HttpRequest("POST", bridged(), new Blob(["x"]))));
    const form = await capture(http.request(new HttpRequest("POST", bridged(), new FormData())));
    const buffer = await capture(http.request(new HttpRequest("POST", bridged(), new ArrayBuffer(2))));
    const getBody = await capture(http.request(new HttpRequest("GET", bridged(), { hidden: true }, {})));
    const head = await capture(http.request("HEAD", bridged()));

    for (const error of [binary, blob, form, buffer, getBody, head]) {
      expect(error.status).toBe(0);
    }
    expect(calls).toEqual([]);
    httpMock.expectNone(bridged());
  });

  it("aborts the bridge call when the subscriber unsubscribes and does not emit an error", async () => {
    const { http, calls, setResponse } = setup();
    setResponse(() => new Promise<Response>(() => undefined));
    const errors: unknown[] = [];
    const subscription = http.get(bridged(), { observe: "events" }).subscribe({
      error: (error: unknown) => errors.push(error)
    });

    await waitFor(() => calls.length === 1);
    subscription.unsubscribe();
    await waitFor(() => at(calls, 0).init?.signal?.aborted === true);

    expect(errors).toEqual([]);
    expect(at(calls, 0).init?.signal?.aborted).toBe(true);
  });

  it("follows the feature flag and the active integrator", async () => {
    const { http, httpMock, enabled, integratorKey, calls, handles } = setup();
    const url = bridged();

    enabled.set(false);
    const blocked = firstValueFrom(http.get(url));
    httpMock.expectOne(url).flush({ via: "proxy" });
    await expect(blocked).resolves.toEqual({ via: "proxy" });

    enabled.set(true);
    httpMock.expectNone(url);
    await expect(firstValueFrom(http.get(url))).resolves.toEqual({ ok: true });
    expect(at(calls, 0).publishableKey).toBe("pk_general");

    integratorKey.set("safe");
    await expect(firstValueFrom(http.get(url))).resolves.toEqual({ ok: true });
    expect(at(calls, 1).publishableKey).toBe("pk_safe");
    expect(at(handles, 0).disconnect).toHaveBeenCalled();

    integratorKey.set("missing");
    httpMock.expectNone(url);
    const missing = await capture(http.get(url));
    expect(missing.status).toBe(0);

    enabled.set(false);
    TestBed.tick();
    expect(at(handles, 1).disconnect).toHaveBeenCalled();
    const restored = firstValueFrom(http.get(url));
    httpMock.expectOne(url).flush({ via: "proxy" });
    await expect(restored).resolves.toEqual({ via: "proxy" });
  });

  it("maps the prefix root to the gateway root", async () => {
    const { http, calls } = setup({ upstreamPrefix: `${PREFIX}/` });

    await firstValueFrom(http.get(PREFIX));
    await firstValueFrom(http.get(`${PREFIX}/`));

    expect(at(calls, 0).path).toBe("/");
    expect(at(calls, 1).path).toBe("/");
  });

  it("passes a delegating session hook to the loader and omits it with no backend", async () => {
    const { http, options } = setup();

    await firstValueFrom(http.get(bridged()));

    expect(at(options, 0).auth).toEqual({ publishableKey: "pk_general" });
    expect(at(options, 0).auth).not.toHaveProperty("getSessionToken");
  });

  it("reaches a hook set after the connection opened without reconnecting", async () => {
    const { http, options, handles, setSessionHook } = setup();
    const first = jest.fn(() => Promise.resolve("token-1"));
    const second = jest.fn(() => Promise.resolve("token-2"));
    setSessionHook(first);

    await firstValueFrom(http.get(bridged()));
    const handed = at(options, 0).auth.getSessionToken;
    await expect(handed?.({ dpopJkt: "jkt" })).resolves.toBe("token-1");

    setSessionHook(second);
    await waitFor(() => handles.length === 1);

    // One handshake: the replacement travels through the same function.
    expect(options).toHaveLength(1);
    expect(at(handles, 0).disconnect).not.toHaveBeenCalled();
    await expect(handed?.({ dpopJkt: "jkt" })).resolves.toBe("token-2");
  });

  it("reconnects when the hook appears or disappears, leaving the transport alone", async () => {
    const { http, httpMock, options, handles, setSessionHook } = setup();

    await firstValueFrom(http.get(bridged()));
    expect(at(options, 0).auth).not.toHaveProperty("getSessionToken");

    const hook = jest.fn(() => Promise.resolve("token"));
    setSessionHook(hook);
    await waitFor(() => handles.length === 2);

    expect(at(handles, 0).disconnect).toHaveBeenCalled();
    await expect(at(options, 1).auth.getSessionToken?.({ dpopJkt: "jkt" })).resolves.toBe("token");

    // The next call still goes over the same bridge, with no host traffic.
    await expect(firstValueFrom(http.get(bridged()))).resolves.toEqual({ ok: true });
    httpMock.expectNone(bridged());
    expect(at(options, 1).widgetOrigin).toBe(ORIGIN);

    setSessionHook(undefined);
    await waitFor(() => handles.length === 3);
    expect(at(handles, 1).disconnect).toHaveBeenCalled();
    expect(at(options, 2).auth).not.toHaveProperty("getSessionToken");
  });

  it("makes three attempts when a swap build stays a 429 with no Retry-After", async () => {
    jest.spyOn(Math, "random").mockReturnValue(0);
    const { http, calls, setResponse } = setup();
    setResponse(() => Promise.resolve(new Response("slow down", { status: 429 })));

    const error = await capture(http.get(bridged("/swap/v6.1/8453/swap")));

    expect(calls).toHaveLength(3);
    expect(error.status).toBe(429);
    expect(error.headers.get("Retry-After")).toBeNull();
    // The adapter hands on the bridge's typed refusal, so the attempt count is the
    // one the policy made rather than the one the transport happened to see.
    expect(bridgeRefusalOn(error)).toMatchObject({ attempts: 3, code: "rate_limited", status: 429 });
  });

  it("does not retry a swap build whose Retry-After exceeds the interactive cap", async () => {
    const { http, calls, setResponse } = setup();
    setResponse(() =>
      Promise.resolve(
        new Response("Widget request limit exceeded. Please retry in 60 seconds", {
          status: 429,
          headers: { "retry-after": "60", "content-type": "text/plain" }
        })
      )
    );

    const began = Date.now();
    const error = await capture(http.get(bridged("/swap/v6.1/8453/swap")));

    expect(calls).toHaveLength(1);
    expect(Date.now() - began).toBeLessThan(500);
    expect(error.status).toBe(429);
    expect(error.headers.get("Retry-After")).toBe("60");
    // One attempt, and the advertised wait is on the typed refusal the caller gets,
    // so a surface can render "try again in 60 s" rather than a bare 429.
    expect(bridgeRefusalOn(error)).toMatchObject({
      attempts: 1,
      retryAfterMs: 60_000,
      retryAfterSeconds: 60,
      code: "rate_limited"
    });
  });

  it("retries a one-second Retry-After once and then returns the swap build", async () => {
    const answers = [
      new Response("refused", { status: 429, headers: { "retry-after": "1" } }),
      jsonResponse({ ok: true })
    ];
    let index = 0;
    const { http, calls, setResponse } = setup();
    setResponse(() => {
      const next = answers[Math.min(index, answers.length - 1)];
      index += 1;
      if (!next) return Promise.resolve(jsonResponse({ ok: true }));
      return Promise.resolve(next);
    });

    const began = Date.now();
    const body = await firstValueFrom(http.get(bridged("/swap/v6.1/8453/swap")));

    expect(body).toEqual({ ok: true });
    expect(calls).toHaveLength(2);
    expect(Date.now() - began).toBeGreaterThanOrEqual(950);
  });

  it("keeps a 401 body on the error path and does not retry it in the adapter", async () => {
    const { http, httpMock, setResponse, setSessionHook, options } = setup();
    const hook = jest.fn(() => Promise.resolve("token"));
    setSessionHook(hook);
    setResponse(jsonResponse({ code: "WIDGET_SESSION_REVOKED" }, 401));

    const unauthorized = await capture(http.get(bridged()));

    // The iframe owns refresh and retry; the adapter only reports what came back.
    expect(unauthorized.status).toBe(401);
    expect(unauthorized.error).toEqual({ code: "WIDGET_SESSION_REVOKED" });
    expect(hook).not.toHaveBeenCalled();
    expect(options).toHaveLength(1);
    httpMock.expectNone(bridged());
  });
});

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error("Timed out waiting for the widget bridge.");
}
