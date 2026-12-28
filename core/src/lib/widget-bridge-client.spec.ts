import { WidgetBridgeClient, type WidgetBridgeClientOptions } from "./widget-bridge-client";
import type { WidgetBridgeGetSessionToken } from "./widget-bridge-session";

const ORIGIN = "https://widget.example";
const PREFIX = "https://proxy.example/v2.0";
const KEYS = { general: "pk_general", ledger: "pk_ledger" };

interface ConnectOptions {
  auth: { publishableKey: string; getSessionToken?: WidgetBridgeGetSessionToken };
}

interface HandleDouble {
  publishableKey: string;
  ready: Promise<void>;
  fetch: jest.Mock<
    Promise<Response>,
    [string, { headers?: Readonly<Record<string, string>>; signal?: AbortSignal } | undefined]
  >;
  disconnect: jest.Mock<void, []>;
}

function installWidget(options?: { deferReady?: boolean }): {
  connect: jest.Mock<HandleDouble, [ConnectOptions]>;
  handles: HandleDouble[];
  resolveReady: (index: number) => void;
} {
  const handles: HandleDouble[] = [];
  const resolvers: Array<() => void> = [];
  const connect = jest.fn((connectOptions: ConnectOptions): HandleDouble => {
    let resolve: () => void = () => undefined;
    const ready = options?.deferReady
      ? new Promise<void>((r) => {
          resolve = r;
        })
      : Promise.resolve();
    const handle: HandleDouble = {
      publishableKey: connectOptions.auth.publishableKey,
      ready,
      fetch: jest.fn(
        (_path: string, init?: { signal?: AbortSignal }) =>
          new Promise<Response>((res, rej) => {
            const signal = init?.signal;
            if (signal?.aborted) {
              rej(signal.reason);
              return;
            }
            signal?.addEventListener("abort", () => rej(signal.reason), { once: true });
            void res;
          })
      ),
      disconnect: jest.fn()
    };
    handles.push(handle);
    resolvers.push(() => resolve());
    return handle;
  });
  Object.defineProperty(window, "OneInchWidget", { configurable: true, writable: true, value: { connect } });
  return {
    connect,
    handles,
    resolveReady: (index: number) => {
      const resolve = resolvers[index];
      if (resolve) resolve();
    }
  };
}

function createClient(owner?: Partial<WidgetBridgeClientOptions>): WidgetBridgeClient {
  return new WidgetBridgeClient({
    widgetOrigin: ORIGIN,
    publishableKeys: KEYS,
    upstreamPrefix: PREFIX,
    isBrowser: true,
    ...owner
  });
}

function ready(client: WidgetBridgeClient): WidgetBridgeClient {
  client.setIntegratorKey("general");
  client.setEnabled(true);
  return client;
}

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

afterEach(() => {
  Reflect.deleteProperty(window, "OneInchWidget");
  jest.restoreAllMocks();
});

describe("WidgetBridgeClient.connect", () => {
  it("rejects on the server without touching the document", async () => {
    const createElement = jest.spyOn(document, "createElement");
    const client = createClient({ isBrowser: false });

    await expect(client.connect()).rejects.toThrow(/server rendering/);
    expect(createElement.mock.calls.filter(([tag]) => tag === "script")).toEqual([]);
  });

  it("rejects while disabled", async () => {
    const client = createClient();
    client.setIntegratorKey("general");

    await expect(client.connect()).rejects.toThrow(/disabled/);
  });

  it("resolves without a second connect when a connection already exists", async () => {
    const widget = installWidget();
    const client = ready(createClient());

    await client.connect();
    await client.connect();

    expect(widget.connect).toHaveBeenCalledTimes(1);
  });

  it("rejects once disposed and never opens a connection", async () => {
    const widget = installWidget();
    const client = ready(createClient());
    client.dispose();

    await expect(client.connect()).rejects.toThrow(/disposed/);
    expect(widget.connect).not.toHaveBeenCalled();
  });
});

describe("WidgetBridgeClient.disconnect", () => {
  it("is a no-op with no connection and does not open one", async () => {
    const widget = installWidget();
    const client = ready(createClient());

    client.disconnect();

    expect(widget.connect).not.toHaveBeenCalled();
  });

  it("aborts an in-flight fetch, and the next fetch reconnects under the same key", async () => {
    const widget = installWidget();
    const client = ready(createClient());

    const pending = client.fetch("/swap");
    await tick();
    expect(widget.handles).toHaveLength(1);

    client.disconnect();
    await expect(pending).rejects.toBeDefined();
    expect(widget.handles[0]?.disconnect).toHaveBeenCalled();

    // Reconnects lazily on the next call, with the same key and no extra state.
    void client.fetch("/quote");
    await tick();
    expect(widget.connect).toHaveBeenCalledTimes(2);
    expect(widget.handles[1]?.publishableKey).toBe("pk_general");
  });

  it("leaves the enabled flag and integrator key alone", async () => {
    installWidget();
    const client = ready(createClient());
    await client.connect();

    client.disconnect();

    // Still enabled: a fetch would be intercepted rather than passed through.
    expect(client.intercepts(`${PREFIX}/swap`)).toBe(true);
  });
});

describe("WidgetBridgeClient.dispose", () => {
  it("is terminal: a disposed client opens no further connection", async () => {
    const widget = installWidget();
    const client = ready(createClient());

    void client.fetch("/swap").catch(() => undefined);
    await tick();
    client.dispose();
    await tick();

    expect(widget.connect).toHaveBeenCalledTimes(1);
    expect(widget.handles).toHaveLength(1);
    expect(client.intercepts(`${PREFIX}/swap`)).toBe(false);
    await expect(client.fetch("/swap")).rejects.toThrow(/disposed/);
  });

  it("rejects a call that was in flight at dispose time instead of reconnecting", async () => {
    const widget = installWidget();
    const client = ready(createClient());

    const pending = client.fetch("/swap");
    await tick();
    client.dispose();

    await expect(pending).rejects.toThrow(/disposed|aborted|Invalid state/i);
    // The important assertion: no second iframe was opened by the abort path.
    expect(widget.connect).toHaveBeenCalledTimes(1);
  });

  it("aborts an in-flight call and disconnects its handler", async () => {
    const widget = installWidget();
    const client = ready(createClient());

    const pending = client.fetch("/swap");
    await tick();
    client.dispose();

    await expect(pending).rejects.toBeDefined();
    expect(widget.handles[0]?.disconnect).toHaveBeenCalled();
  });

  it("does not throw when called twice", () => {
    const client = createClient();
    client.dispose();
    expect(() => client.dispose()).not.toThrow();
  });

  it("is a no-op after disposal for setEnabled and setIntegratorKey", () => {
    const widget = installWidget();
    const client = createClient();
    client.setIntegratorKey("general");
    client.setEnabled(true);
    client.dispose();

    client.setEnabled(false);
    client.setIntegratorKey("ledger");

    expect(client.intercepts(`${PREFIX}/swap`)).toBe(false);
    expect(widget.connect).not.toHaveBeenCalled();
  });
});

describe("WidgetBridgeClient in-place option updates", () => {
  it("uses a replaced publishable key map on the next connection", async () => {
    const widget = installWidget();
    const client = ready(createClient());

    client.setPublishableKeys({ general: "pk_replaced" });
    await client.connect();

    expect(widget.handles[0]?.publishableKey).toBe("pk_replaced");
  });

  it("hands the loader a delegating session hook rather than the host's closure", async () => {
    const widget = installWidget();
    const client = ready(createClient());
    const hook = jest.fn(() => Promise.resolve("token"));

    client.setSessionTokenHook(hook);
    await client.connect();

    const handed = widget.connect.mock.calls[0]?.[0].auth.getSessionToken;
    expect(handed).toEqual(expect.any(Function));
    expect(handed).not.toBe(hook);
    await expect(handed?.({ dpopJkt: "jkt" })).resolves.toBe("token");
    expect(hook).toHaveBeenCalledWith({ dpopJkt: "jkt" });
  });

  it("omits the session hook entirely for a no-backend integrator", async () => {
    const widget = installWidget();
    const client = ready(createClient());

    await client.connect();

    expect(widget.connect.mock.calls[0]?.[0].auth).not.toHaveProperty("getSessionToken");
  });

  it("reaches a replaced hook through the open connection without reconnecting", async () => {
    const widget = installWidget();
    const first = jest.fn(() => Promise.resolve("token-1"));
    const second = jest.fn(() => Promise.resolve("token-2"));
    const client = ready(createClient({ getSessionToken: first }));
    await client.connect();

    const handed = widget.connect.mock.calls[0]?.[0].auth.getSessionToken;
    expect(await handed?.({ dpopJkt: "jkt" })).toBe("token-1");

    client.setSessionTokenHook(second);

    // The iframe keeps the one function it was given; only its target moved.
    expect(widget.connect).toHaveBeenCalledTimes(1);
    expect(widget.handles).toHaveLength(1);
    expect(widget.handles[0]?.disconnect).not.toHaveBeenCalled();
    await expect(handed?.({ dpopJkt: "jkt" })).resolves.toBe("token-2");
    expect(second).toHaveBeenCalledTimes(1);
    expect(first).toHaveBeenCalledTimes(1);
  });

  it("reconnects when a hook is added to a no-backend connection", async () => {
    const widget = installWidget();
    const client = ready(createClient());
    await client.connect();
    expect(widget.connect.mock.calls[0]?.[0].auth).not.toHaveProperty("getSessionToken");

    const hook = jest.fn(() => Promise.resolve("token"));
    client.setSessionTokenHook(hook);
    await tick();

    expect(widget.handles).toHaveLength(2);
    expect(widget.handles[0]?.disconnect).toHaveBeenCalled();
    const handed = widget.connect.mock.calls[1]?.[0].auth.getSessionToken;
    await expect(handed?.({ dpopJkt: "jkt" })).resolves.toBe("token");
    expect(hook).toHaveBeenCalledTimes(1);
  });

  it("reconnects when the hook is removed, and the stale delegate stops minting", async () => {
    const widget = installWidget();
    const hook = jest.fn(() => Promise.resolve("token"));
    const client = ready(createClient({ getSessionToken: hook }));
    await client.connect();
    const stale = widget.connect.mock.calls[0]?.[0].auth.getSessionToken;

    client.setSessionTokenHook(undefined);
    await tick();

    expect(widget.handles).toHaveLength(2);
    expect(widget.handles[0]?.disconnect).toHaveBeenCalled();
    expect(widget.connect.mock.calls[1]?.[0].auth).not.toHaveProperty("getSessionToken");
    // A handle that outlived the transition cannot mint with a hook nobody owns.
    await expect(stale?.({ dpopJkt: "jkt" })).rejects.toThrow(/no session token hook/);
    expect(hook).not.toHaveBeenCalled();
  });

  it("stays lazy on a mode change while no connection exists", async () => {
    const widget = installWidget();
    const client = ready(createClient());

    client.setSessionTokenHook(() => Promise.resolve("token"));
    await tick();

    expect(widget.connect).not.toHaveBeenCalled();
    await client.connect();
    expect(widget.connect.mock.calls[0]?.[0].auth.getSessionToken).toEqual(expect.any(Function));
  });

  it("stays lazy on a mode change while the bridge is disabled", async () => {
    const widget = installWidget();
    const client = createClient({ getSessionToken: () => Promise.resolve("token") });
    client.setIntegratorKey("general");

    client.setSessionTokenHook(undefined);
    await tick();

    expect(widget.connect).not.toHaveBeenCalled();
  });

  it("ignores a mode change after disposal", async () => {
    const widget = installWidget();
    const client = ready(createClient());
    await client.connect();
    client.dispose();

    client.setSessionTokenHook(() => Promise.resolve("token"));
    await tick();

    expect(widget.connect).toHaveBeenCalledTimes(1);
  });
});

describe("WidgetBridgeClient.fetch", () => {
  it("carries a caller's x-locale through to the outgoing request and drops x-foo-bar", async () => {
    const widget = installWidget();
    const client = ready(createClient());

    void client.fetch("/swap", { headers: { "X-Locale": "de-DE", "x-foo-bar": "1" } }).catch(() => undefined);
    await tick();

    const sent = widget.handles[0]?.fetch.mock.calls[0]?.[1];
    expect(sent?.headers).toEqual({ "x-locale": "de-DE" });
  });

  it("rejects after 8 attempts when the integrator changes on every call", async () => {
    const client = ready(createClient());
    const attempts: string[] = [];
    let key = "general";
    const connect = jest.fn((options: { auth: { publishableKey: string } }) => ({
      publishableKey: options.auth.publishableKey,
      ready: Promise.resolve(),
      fetch: jest.fn(() => {
        attempts.push(key);
        key = key === "general" ? "ledger" : "general";
        client.setIntegratorKey(key);
        return Promise.resolve(new Response("x"));
      }),
      disconnect: jest.fn()
    }));
    Object.defineProperty(window, "OneInchWidget", { configurable: true, writable: true, value: { connect } });

    await expect(client.fetch("/swap")).rejects.toThrow(/changed too many times/);
    expect(attempts).toEqual(["general", "ledger", "general", "ledger", "general", "ledger", "general", "ledger"]);
  });
});
