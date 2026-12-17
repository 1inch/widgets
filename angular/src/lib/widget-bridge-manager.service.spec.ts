import { EnvironmentInjector, computed, createEnvironmentInjector, signal, type WritableSignal } from "@angular/core";
import { TestBed } from "@angular/core/testing";

import {
  WIDGET_BRIDGE_CONFIG,
  WidgetBridgeManagerService,
  provideWidgetBridge,
  widgetBridgeInterceptor,
  type WidgetBridgeConfig,
  type WidgetBridgeFetchInit,
  type WidgetBridgeGetSessionToken
} from "../index";

const ORIGIN = "https://widget.business.1inch.com";
const KEYS = {
  general: "pk_general",
  ledger: "pk_ledger",
  safe: "pk_safe",
  acme: "pk_acme"
} as const;

interface ConnectOptions {
  widgetOrigin: string;
  auth: { publishableKey: string; getSessionToken?: WidgetBridgeGetSessionToken };
}

interface ScriptedHandle {
  publishableKey: string;
  ready: Promise<void>;
  resolveReady: () => void;
  rejectReady: (error: Error) => void;
  fetch: jest.Mock<Promise<Response>, [string, WidgetBridgeFetchInit | undefined]>;
  disconnect: jest.Mock<void, []>;
}

interface WidgetDouble {
  connect: jest.Mock<ScriptedHandle, [ConnectOptions]>;
  handles: ScriptedHandle[];
}

function at<T>(items: readonly T[], index: number): T {
  const item = items[index];
  if (item === undefined) throw new Error(`Missing test item ${index}.`);
  return item;
}

function integratorFor(publishableKey: string): string {
  const found = Object.entries(KEYS).find(([, value]) => value === publishableKey);
  return found?.[0] ?? publishableKey;
}

function installWidget(options?: {
  deferReady?: boolean;
  fetch?: (path: string, init: WidgetBridgeFetchInit | undefined, handle: ScriptedHandle) => Promise<Response>;
}): WidgetDouble {
  const handles: ScriptedHandle[] = [];
  const connect = jest.fn((connectOptions: ConnectOptions) => {
    let resolveReady = (): void => undefined;
    let rejectReady: (error: Error) => void = () => undefined;
    let settled = false;
    const ready = new Promise<void>((resolve, reject) => {
      resolveReady = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      rejectReady = (error: Error) => {
        if (settled) return;
        settled = true;
        reject(error);
      };
    });
    const handle: ScriptedHandle = {
      publishableKey: connectOptions.auth.publishableKey,
      ready,
      resolveReady,
      rejectReady,
      fetch: jest.fn((path: string, init?: WidgetBridgeFetchInit) =>
        options?.fetch
          ? options.fetch(path, init, handle)
          : Promise.resolve(new Response(integratorFor(connectOptions.auth.publishableKey)))
      ),
      disconnect: jest.fn(() => {
        rejectReady(new Error("disconnected"));
      })
    };
    handles.push(handle);
    if (!options?.deferReady) handle.resolveReady();
    return handle;
  });

  Object.defineProperty(window, "OneInchWidget", {
    configurable: true,
    writable: true,
    value: { connect }
  });
  return { connect, handles };
}

/** Applies a signal change that happened while no request was in flight. */
function flushBridgeEffects(): void {
  TestBed.tick();
}

function setup(partial?: Partial<WidgetBridgeConfig>): {
  service: WidgetBridgeManagerService;
  enabled: WritableSignal<boolean>;
  integratorKey: WritableSignal<string>;
  config: WidgetBridgeConfig;
} {
  const enabled = signal(true);
  const integratorKey = signal("general");
  const config: WidgetBridgeConfig = {
    widgetOrigin: ORIGIN,
    publishableKeys: KEYS,
    upstreamPrefix: "https://proxy-app.1inch.com/v2.0",
    ...partial,
    enabled: partial?.enabled ?? enabled,
    integratorKey: partial?.integratorKey ?? integratorKey
  };
  TestBed.configureTestingModule({
    providers: [provideWidgetBridge(config)]
  });
  return {
    service: TestBed.inject(WidgetBridgeManagerService),
    enabled,
    integratorKey,
    config
  };
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error("Timed out waiting for the widget bridge.");
}

describe("WidgetBridgeManagerService", () => {
  afterEach(() => {
    Reflect.deleteProperty(window, "OneInchWidget");
    jest.restoreAllMocks();
    TestBed.resetTestingModule();
  });

  it("registers the bridge config and exports the interceptor", () => {
    const { config } = setup();

    expect(TestBed.inject(WIDGET_BRIDGE_CONFIG)).toBe(config);
    expect(typeof widgetBridgeInterceptor).toBe("function");
  });

  it("connects lazily with the active publishable key and reuses the iframe", async () => {
    const widget = installWidget();
    const { service } = setup();

    await expect(service.fetch("/swap").then((response) => response.text())).resolves.toBe("general");
    await expect(service.fetch("/quote").then((response) => response.text())).resolves.toBe("general");

    expect(widget.connect).toHaveBeenCalledTimes(1);
    expect(widget.connect).toHaveBeenCalledWith({
      widgetOrigin: ORIGIN,
      auth: { publishableKey: "pk_general" }
    });
    expect(at(widget.handles, 0).fetch).toHaveBeenNthCalledWith(
      2,
      "/quote",
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    );
  });

  it("passes a host session hook through and omits it for a no-backend integrator", async () => {
    const widget = installWidget();
    const getSessionToken: WidgetBridgeGetSessionToken = jest.fn(() => Promise.resolve("session-token"));
    const { service } = setup({ getSessionToken });

    await service.fetch("/swap");

    // The loader gets a stable delegate rather than the host's closure, so a
    // later hook replacement reaches an open iframe without a reconnect.
    const handed = at(widget.connect.mock.calls, 0)[0].auth.getSessionToken;
    expect(handed).toEqual(expect.any(Function));
    expect(handed).not.toBe(getSessionToken);
    await expect(handed?.({ dpopJkt: "jkt" })).resolves.toBe("session-token");
    expect(getSessionToken).toHaveBeenCalledWith({ dpopJkt: "jkt" });
  });

  it("reconnects when the config gains or loses its session hook, and keeps one transport otherwise", async () => {
    const widget = installWidget();
    const host: { hook: WidgetBridgeGetSessionToken | undefined } = { hook: undefined };
    const config: WidgetBridgeConfig = {
      widgetOrigin: ORIGIN,
      publishableKeys: KEYS,
      upstreamPrefix: "https://proxy-app.1inch.com/v2.0",
      enabled: signal(true),
      integratorKey: signal("general"),
      // A getter, so the manager's push reads the current value each time, the
      // way a host deriving the hook from its own state would expose it.
      get getSessionToken(): WidgetBridgeGetSessionToken | undefined {
        return host.hook;
      }
    };
    TestBed.configureTestingModule({ providers: [provideWidgetBridge(config)] });
    const service = TestBed.inject(WidgetBridgeManagerService);

    await service.fetch("/swap");
    expect(at(widget.connect.mock.calls, 0)[0].auth).not.toHaveProperty("getSessionToken");

    host.hook = jest.fn(() => Promise.resolve("token"));
    await service.fetch("/quote");

    expect(widget.handles).toHaveLength(2);
    expect(at(widget.handles, 0).disconnect).toHaveBeenCalled();
    await expect(at(widget.connect.mock.calls, 1)[0].auth.getSessionToken?.({ dpopJkt: "jkt" })).resolves.toBe("token");
  });

  it("reconnects when the integrator changes and stays lazy until the next request when the flag is off", async () => {
    const widget = installWidget();
    const { service, enabled, integratorKey } = setup();
    await service.fetch("/swap");

    integratorKey.set("general");
    expect(widget.connect).toHaveBeenCalledTimes(1);

    integratorKey.set("acme");
    await waitFor(() => widget.handles.length === 2);
    expect(at(widget.handles, 0).disconnect).toHaveBeenCalled();
    expect(at(widget.handles, 1).publishableKey).toBe("pk_acme");

    enabled.set(false);
    flushBridgeEffects();
    expect(at(widget.handles, 1).disconnect).toHaveBeenCalled();
    integratorKey.set("ledger");
    flushBridgeEffects();
    expect(widget.handles).toHaveLength(2);
    await expect(service.fetch("/swap")).rejects.toThrow(/disabled/);

    enabled.set(true);
    expect(widget.handles).toHaveLength(2);
    await expect(service.fetch("/swap").then((response) => response.text())).resolves.toBe("ledger");
    expect(at(widget.handles, 2).publishableKey).toBe("pk_ledger");
  });

  it("does not send a request that started before the handshake on the previous integrator", async () => {
    const widget = installWidget({ deferReady: true });
    const { service, integratorKey } = setup();
    const pending = service.fetch("/swap").then((response) => response.text());

    await waitFor(() => widget.handles.length === 1);
    integratorKey.set("ledger");
    await waitFor(() => widget.handles.length === 2);

    at(widget.handles, 0).resolveReady();
    at(widget.handles, 1).resolveReady();

    await expect(pending).resolves.toBe("ledger");
    expect(at(widget.handles, 0).fetch).not.toHaveBeenCalled();
    expect(at(widget.handles, 0).disconnect).toHaveBeenCalled();
    expect(at(widget.handles, 1).publishableKey).toBe("pk_ledger");
  });

  it("discards an in-flight response from the previous integrator", async () => {
    const gates: Array<{
      publishableKey: string;
      signal: AbortSignal;
      resolve: (body: string) => void;
    }> = [];
    const widget = installWidget({
      fetch: (_path, init, handle) =>
        new Promise<Response>((resolve) => {
          gates.push({
            publishableKey: handle.publishableKey,
            signal: init?.signal ?? new AbortController().signal,
            resolve: (body: string) => resolve(new Response(body))
          });
        })
    });
    const { service, integratorKey } = setup();
    const pending = service.fetch("/swap").then((response) => response.text());

    await waitFor(() => gates.length === 1);
    integratorKey.set("acme");
    flushBridgeEffects();
    expect(at(gates, 0).signal.aborted).toBe(true);
    at(gates, 0).resolve("stale");
    await waitFor(() => gates.length === 2);

    at(gates, 1).resolve("acme");
    await expect(pending).resolves.toBe("acme");
    expect(at(gates, 1).publishableKey).toBe("pk_acme");
    expect(widget.handles.length).toBeGreaterThanOrEqual(2);
  });

  it("waits for the new connection when a key change aborts the in-flight call", async () => {
    const gates: Array<{ publishableKey: string; signal: AbortSignal; resolve: (body: string) => void }> = [];
    installWidget({
      fetch: (_path, init, handle) =>
        new Promise<Response>((resolve, reject) => {
          const signal = init?.signal ?? new AbortController().signal;
          const resolveBody = (body: string): void => resolve(new Response(body));
          gates.push({ publishableKey: handle.publishableKey, signal, resolve: resolveBody });
          if (signal.aborted) {
            reject(signal.reason);
            return;
          }
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        })
    });
    const { service, integratorKey } = setup();
    const first = service.fetch("/swap").then((response) => response.text());
    const second = service.fetch("/quote").then((response) => response.text());

    await waitFor(() => gates.length === 2);
    integratorKey.set("safe");
    await waitFor(() => gates.length === 4);

    expect(at(gates, 0).signal.aborted).toBe(true);
    expect(at(gates, 1).signal.aborted).toBe(true);
    at(gates, 2).resolve("safe-a");
    at(gates, 3).resolve("safe-b");

    await expect(Promise.all([first, second])).resolves.toEqual(["safe-a", "safe-b"]);
    expect(at(gates, 2).publishableKey).toBe("pk_safe");
    expect(at(gates, 3).publishableKey).toBe("pk_safe");
  });

  it("finishes an in-flight call when the integrator signal changes during it, then follows the new key", async () => {
    const { service, integratorKey } = setup();
    const widget = installWidget({
      fetch: () => {
        integratorKey.set(integratorKey() === "general" ? "ledger" : "general");
        return Promise.resolve(new Response("x"));
      }
    });

    await expect(service.fetch("/swap").then((response) => response.text())).resolves.toBe("x");
    expect(widget.connect).toHaveBeenCalledTimes(1);

    flushBridgeEffects();
    await waitFor(() => widget.handles.length === 2);
    expect(at(widget.handles, 0).disconnect).toHaveBeenCalled();
    expect(at(widget.handles, 1).publishableKey).toBe("pk_ledger");
  });

  it("fails closed when the flag is on but the integrator has no publishable key", async () => {
    const widget = installWidget();
    const { service, integratorKey } = setup();

    integratorKey.set("");
    await expect(service.fetch("/swap")).rejects.toThrow(/no active integrator/);

    integratorKey.set("unknown");
    await expect(service.fetch("/swap")).rejects.toThrow(/no publishable key for "unknown"/);
    expect(widget.connect).not.toHaveBeenCalled();
  });

  it("rejects a request that is in flight when the feature turns off", async () => {
    const gates: Array<{ signal: AbortSignal }> = [];
    const widget = installWidget({
      fetch: (_path, init) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal ?? new AbortController().signal;
          gates.push({ signal });
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        })
    });
    const { service, enabled } = setup();
    const pending = service.fetch("/swap");

    await waitFor(() => gates.length === 1);
    enabled.set(false);

    await expect(pending).rejects.toThrow(/disabled/);
    expect(at(widget.handles, 0).disconnect).toHaveBeenCalled();
    expect(service.intercepts("https://proxy-app.1inch.com/v2.0/swap")).toBe(false);
  });

  it("forwards query values and rejects paths that smuggle a query string", async () => {
    const widget = installWidget();
    const { service } = setup();

    await service.fetch("/swap", {
      method: "POST",
      query: { chain: 1, native: true, tokens: ["0xa", "0xb"] },
      body: '{"amount":"1"}',
      headers: { accept: "application/json", "content-type": "application/json" }
    });

    expect(at(widget.handles, 0).fetch).toHaveBeenCalledWith(
      "/swap",
      expect.objectContaining({
        method: "POST",
        query: { chain: 1, native: true, tokens: ["0xa", "0xb"] },
        body: '{"amount":"1"}'
      })
    );
    await expect(service.fetch("/swap?src=1")).rejects.toThrow(/query parameters separately/);
    await expect(service.fetch("https://proxy-app.1inch.com/v2.0/swap")).rejects.toThrow(/relative gateway path/);
  });

  it("rejects unsupported methods before opening an iframe", async () => {
    const widget = installWidget();
    const { service } = setup();
    const init: WidgetBridgeFetchInit = { method: "GET" };
    (init as { method: string }).method = "HEAD";

    await expect(service.fetch("/swap", init)).rejects.toThrow(/does not support HEAD/);
    expect(widget.connect).not.toHaveBeenCalled();
  });

  it("surfaces a connect failure and retries on the next request", async () => {
    let attempts = 0;
    const widget = installWidget();
    widget.connect.mockImplementation((options) => {
      attempts += 1;
      if (attempts === 1) throw new Error("OneInchWidget.connect requires auth.getSessionToken");
      const handle = {
        publishableKey: options.auth.publishableKey,
        ready: Promise.resolve(),
        resolveReady: () => undefined,
        rejectReady: () => undefined,
        fetch: jest.fn(() => Promise.resolve(new Response("ok"))),
        disconnect: jest.fn()
      };
      widget.handles.push(handle);
      return handle;
    });
    const { service } = setup();

    await expect(service.fetch("/swap")).rejects.toThrow(/getSessionToken/);
    await expect(service.fetch("/swap").then((response) => response.text())).resolves.toBe("ok");
  });

  it("loads the loader script once and retries after a failed load", async () => {
    const scripts: HTMLScriptElement[] = [];
    let attempts = 0;
    const connect = jest.fn((options: ConnectOptions): ScriptedHandle => {
      const handle: ScriptedHandle = {
        publishableKey: options.auth.publishableKey,
        ready: Promise.resolve(),
        resolveReady: () => undefined,
        rejectReady: () => undefined,
        fetch: jest.fn(() => Promise.resolve(new Response("loaded"))),
        disconnect: jest.fn()
      };
      return handle;
    });
    const append = document.head.appendChild.bind(document.head);
    jest.spyOn(document.head, "appendChild").mockImplementation((node: Node) => {
      if (!(node instanceof HTMLScriptElement)) return append(node);
      scripts.push(node);
      attempts += 1;
      if (attempts === 1) {
        if (typeof node.onerror === "function") node.onerror.call(node, new Event("error"));
        return node;
      }
      Object.defineProperty(window, "OneInchWidget", { configurable: true, writable: true, value: { connect } });
      if (typeof node.onload === "function") node.onload.call(node, new Event("load"));
      return node;
    });
    const { service } = setup({ widgetOrigin: "https://widget.example/app/" });

    await expect(service.fetch("/swap")).rejects.toThrow(/failed to load/);
    await expect(service.fetch("/swap").then((response) => response.text())).resolves.toBe("loaded");
    await service.fetch("/quote");

    expect(scripts).toHaveLength(2);
    expect(at(scripts, 0).src).toBe("https://widget.example/loader.js");
    expect(at(scripts, 0).async).toBe(true);
    expect(connect).toHaveBeenCalledWith({
      widgetOrigin: "https://widget.example",
      auth: { publishableKey: "pk_general" }
    });
    expect(connect).toHaveBeenCalledTimes(1);
  });

  it("rejects an origin that is not http(s) before mounting a script", async () => {
    const append = jest.spyOn(document.head, "appendChild");
    const { service } = setup({ widgetOrigin: "ftp://widget.example" });

    await expect(service.fetch("/swap")).rejects.toThrow(/http\(s\) URL/);
    expect(append).not.toHaveBeenCalled();
  });

  it("accepts an http widget origin", async () => {
    const scripts: HTMLScriptElement[] = [];
    const append = document.head.appendChild.bind(document.head);
    jest.spyOn(document.head, "appendChild").mockImplementation((node: Node) => {
      if (!(node instanceof HTMLScriptElement)) return append(node);
      scripts.push(node);
      Object.defineProperty(window, "OneInchWidget", {
        configurable: true,
        writable: true,
        value: {
          connect: () => ({
            ready: Promise.resolve(),
            fetch: () => Promise.resolve(new Response("local")),
            disconnect: () => undefined
          })
        }
      });
      if (typeof node.onload === "function") node.onload.call(node, new Event("load"));
      return node;
    });
    const { service } = setup({ widgetOrigin: "http://localhost:4300" });

    await expect(service.fetch("/swap").then((response) => response.text())).resolves.toBe("local");
    expect(at(scripts, 0).src).toBe("http://localhost:4300/loader.js");
  });

  it("reports a loader that never registers the bridge", async () => {
    const append = document.head.appendChild.bind(document.head);
    jest.spyOn(document.head, "appendChild").mockImplementation((node: Node) => {
      if (!(node instanceof HTMLScriptElement)) return append(node);
      if (typeof node.onload === "function") node.onload.call(node, new Event("load"));
      return node;
    });
    const { service } = setup();

    await expect(service.fetch("/swap")).rejects.toThrow(/did not register/);
  });

  it("rejects an already-aborted signal without opening a connection", async () => {
    const widget = installWidget();
    const { service } = setup();
    const controller = new AbortController();
    const reason = new DOMException("stopped before send", "AbortError");
    controller.abort(reason);

    await expect(service.fetch("/swap", { signal: controller.signal })).rejects.toBe(reason);
    expect(widget.connect).not.toHaveBeenCalled();
  });

  it("rejects when the caller aborts a pending fetch and ignores the late response", async () => {
    let deliver: ((response: Response) => void) | undefined;
    const widget = installWidget({
      fetch: () =>
        new Promise<Response>((resolve) => {
          deliver = resolve;
        })
    });
    const { service } = setup();
    const controller = new AbortController();
    const reason = new Error("caller cancelled");
    let settled: "response" | "reject" | null = null;
    const pending = service.fetch("/swap", { signal: controller.signal }).then(
      () => {
        settled = "response";
      },
      (error: unknown) => {
        settled = "reject";
        throw error;
      }
    );

    await waitFor(() => widget.handles.length === 1 && at(widget.handles, 0).fetch.mock.calls.length === 1);
    controller.abort(reason);
    await waitFor(() => settled === "reject");

    deliver?.(new Response("late"));
    await Promise.resolve();

    await expect(pending).rejects.toBe(reason);
    expect(settled).toBe("reject");
  });

  it("rejects when the caller aborts during the handshake", async () => {
    const widget = installWidget({ deferReady: true });
    const { service } = setup();
    const controller = new AbortController();
    const reason = new Error("handshake aborted");
    let settled = false;
    const pending = service.fetch("/swap", { signal: controller.signal }).then(
      () => {
        settled = true;
      },
      (error: unknown) => {
        settled = true;
        throw error;
      }
    );

    await waitFor(() => widget.connect.mock.calls.length === 1);
    controller.abort(reason);
    await waitFor(() => settled);

    await expect(pending).rejects.toBe(reason);
    expect(at(widget.handles, 0).fetch).not.toHaveBeenCalled();
  });

  it("disconnects a half-open handle when the handshake fails and opens a fresh one next time", async () => {
    const widget = installWidget({ deferReady: true });
    const { service } = setup();
    const pending = service.fetch("/swap");

    await waitFor(() => widget.handles.length === 1);
    at(widget.handles, 0).rejectReady(new Error("handshake refused"));

    await expect(pending).rejects.toThrow("handshake refused");
    expect(at(widget.handles, 0).disconnect).toHaveBeenCalledTimes(1);

    const retry = service.fetch("/quote").then((response) => response.text());
    await waitFor(() => widget.handles.length === 2);
    at(widget.handles, 1).resolveReady();

    await expect(retry).resolves.toBe("general");
    expect(widget.connect).toHaveBeenCalledTimes(2);
    expect(at(widget.handles, 1).publishableKey).toBe("pk_general");
  });

  it("disconnects and stops reading host signals when the injector is destroyed", async () => {
    const widget = installWidget();
    const enabledSource = signal(true);
    const keySource = signal("general");
    const reads = { enabled: 0, key: 0 };
    const enabled = computed(() => {
      reads.enabled += 1;
      return enabledSource();
    });
    const integratorKey = computed(() => {
      reads.key += 1;
      return keySource();
    });
    TestBed.configureTestingModule({});
    const injector = createEnvironmentInjector(
      [
        provideWidgetBridge({
          widgetOrigin: ORIGIN,
          publishableKeys: KEYS,
          upstreamPrefix: "https://proxy-app.1inch.com/v2.0",
          enabled,
          integratorKey
        })
      ],
      TestBed.inject(EnvironmentInjector)
    );
    const service = injector.get(WidgetBridgeManagerService);

    await expect(service.fetch("/swap").then((response) => response.text())).resolves.toBe("general");
    expect(widget.connect).toHaveBeenCalledTimes(1);
    expect(reads.enabled).toBeGreaterThan(0);
    expect(reads.key).toBeGreaterThan(0);
    const readsAfterStart = { ...reads };

    injector.destroy();

    expect(at(widget.handles, 0).disconnect).toHaveBeenCalledTimes(1);

    keySource.set("acme");
    enabledSource.set(false);
    flushBridgeEffects();
    expect(widget.connect).toHaveBeenCalledTimes(1);
    expect(reads).toEqual(readsAfterStart);
  });

  it("matches the configured prefix and ignores the feature when it is off", () => {
    const { service, enabled } = setup();

    expect(service.intercepts("https://proxy-app.1inch.com/v2.0/swap/v6.0/1/quote?src=1")).toBe(true);
    expect(service.intercepts("https://proxy-app.1inch.com/v2.0")).toBe(true);
    expect(service.intercepts("https://proxy-app.1inch.com/v2.0-extra/swap")).toBe(false);
    expect(service.intercepts("https://example.com/v2.0/swap")).toBe(false);
    expect(service.intercepts("/swap")).toBe(false);

    enabled.set(false);
    expect(service.intercepts("https://proxy-app.1inch.com/v2.0/swap")).toBe(false);
  });
});
