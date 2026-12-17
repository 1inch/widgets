import { Component, act, createElement, useState } from "react";
import type { ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";

import type { WidgetBridgeFetchInit, WidgetBridgeGetSessionToken } from "@1inch/widgets";
import { WidgetBridgeProvider, useBridgedFetch, useWidgetBridge } from "../index";

const ORIGIN = "https://widget.business.1inch.com";
const PREFIX = "https://proxy-app.1inch.com/v2.0";
const KEYS = { general: "pk_general", ledger: "pk_ledger" } as const;

interface ConnectOptions {
  widgetOrigin: string;
  auth: { publishableKey: string; getSessionToken?: WidgetBridgeGetSessionToken };
}

interface HandleDouble {
  publishableKey: string;
  ready: Promise<void>;
  fetch: jest.Mock<Promise<Response>, [string, WidgetBridgeFetchInit | undefined]>;
  disconnect: jest.Mock<void, []>;
}

interface WidgetDouble {
  connect: jest.Mock<HandleDouble, [ConnectOptions]>;
  handles: HandleDouble[];
}

function installWidget(): WidgetDouble {
  const handles: HandleDouble[] = [];
  const connect = jest.fn((options: ConnectOptions): HandleDouble => {
    const handle: HandleDouble = {
      publishableKey: options.auth.publishableKey,
      ready: Promise.resolve(),
      fetch: jest.fn((path: string) => Promise.resolve(new Response(path))),
      disconnect: jest.fn()
    };
    handles.push(handle);
    return handle;
  });
  Object.defineProperty(window, "OneInchWidget", { configurable: true, writable: true, value: { connect } });
  return { connect, handles };
}

let container: HTMLDivElement;
let root: Root;
let captured: Error[];

/** A boundary that records what it caught, standing in for a host's error UI. */
class CatchingBoundary extends Component<{ children?: ReactNode }, { caught: boolean }> {
  override state = { caught: false };

  static getDerivedStateFromError(): { caught: boolean } {
    return { caught: true };
  }

  override componentDidCatch(error: Error): void {
    captured.push(error);
  }

  override render(): ReactNode {
    return this.state.caught ? "caught" : this.props.children;
  }
}

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  captured = [];
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
  Reflect.deleteProperty(window, "OneInchWidget");
  jest.restoreAllMocks();
});

async function render(node: ReactNode): Promise<void> {
  await act(async () => {
    root.render(node);
  });
}

/** Lets the provider's connect promise settle inside React's batching. */
async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function baseProps(overrides: Record<string, unknown> = {}) {
  return {
    widgetOrigin: ORIGIN,
    publishableKeys: KEYS,
    upstreamPrefix: PREFIX,
    integratorKey: "general",
    ...overrides
  };
}

describe("WidgetBridgeProvider", () => {
  it("rejects a hook used outside the provider", async () => {
    function Orphan(): ReactNode {
      useWidgetBridge();
      return null;
    }
    const consoleError = jest.spyOn(console, "error").mockImplementation(() => undefined);

    // The assertion is what a host sees: the render fails and an error boundary
    // catches it. A silent no-op bridge would render cleanly instead.
    await render(createElement(CatchingBoundary, null, createElement(Orphan)));

    expect(captured[0]?.message).toBe("useWidgetBridge must be used inside a WidgetBridgeProvider.");
    expect(container.textContent).toBe("caught");
    expect(consoleError).toHaveBeenCalled();
  });

  it("connects once per integrator and reports readiness", async () => {
    const widget = installWidget();
    let seen: ReturnType<typeof useWidgetBridge> | null = null;

    function Probe(): ReactNode {
      seen = useWidgetBridge();
      return null;
    }

    await render(createElement(WidgetBridgeProvider, baseProps(), createElement(Probe)));
    await flush();

    expect(widget.connect).toHaveBeenCalledTimes(1);
    expect(widget.connect).toHaveBeenCalledWith({
      widgetOrigin: ORIGIN,
      auth: { publishableKey: "pk_general" }
    });
    expect(seen?.ready).toBe(true);
    expect(seen?.error).toBeNull();
  });

  it("reconnects under the new publishable key when the integrator prop changes", async () => {
    const widget = installWidget();
    const tree = (key: string): ReactNode =>
      createElement(
        WidgetBridgeProvider,
        baseProps({ integratorKey: key }),
        createElement(() => {
          useWidgetBridge();
          return null;
        })
      );

    await render(tree("general"));
    await flush();
    expect(widget.handles).toHaveLength(1);

    await render(tree("ledger"));
    await flush();

    expect(widget.handles).toHaveLength(2);
    expect(widget.handles[0]?.disconnect).toHaveBeenCalled();
    expect(widget.handles[1]?.publishableKey).toBe("pk_ledger");
  });

  it("does not connect while disabled and disconnects when switched off", async () => {
    const widget = installWidget();
    const tree = (enabled: boolean): ReactNode =>
      createElement(
        WidgetBridgeProvider,
        baseProps({ enabled }),
        createElement(() => {
          useWidgetBridge();
          return null;
        })
      );

    await render(tree(false));
    await flush();
    expect(widget.connect).not.toHaveBeenCalled();

    await render(tree(true));
    await flush();
    expect(widget.connect).toHaveBeenCalledTimes(1);

    await render(tree(false));
    await flush();
    expect(widget.handles[0]?.disconnect).toHaveBeenCalled();
  });

  it("surfaces a connect failure as an error and clears it on retry", async () => {
    const widget = installWidget();
    widget.connect.mockImplementationOnce(() => {
      throw new Error("handshake refused");
    });
    let seen: ReturnType<typeof useWidgetBridge> | null = null;

    function Probe(): ReactNode {
      seen = useWidgetBridge();
      return null;
    }

    await render(createElement(WidgetBridgeProvider, baseProps(), createElement(Probe)));
    await flush();
    expect(seen?.error?.message).toContain("handshake refused");
    expect(seen?.ready).toBe(false);

    await act(async () => {
      seen?.connect();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(seen?.error).toBeNull();
    expect(seen?.ready).toBe(true);
  });

  it("disposes the connection on unmount", async () => {
    const widget = installWidget();

    await render(
      createElement(
        WidgetBridgeProvider,
        baseProps(),
        createElement(() => {
          useWidgetBridge();
          return null;
        })
      )
    );
    await flush();
    expect(widget.handles).toHaveLength(1);

    act(() => {
      root.unmount();
    });

    expect(widget.handles[0]?.disconnect).toHaveBeenCalled();
    // A second unmount in afterEach must not throw.
    container.remove();
  });

  it("routes a bridged call by gateway path and rejects an absolute URL or an inline query", async () => {
    const widget = installWidget();
    let seen: ReturnType<typeof useWidgetBridge> | null = null;

    function Probe(): ReactNode {
      seen = useWidgetBridge();
      return null;
    }

    await render(createElement(WidgetBridgeProvider, baseProps(), createElement(Probe)));
    await flush();

    await act(async () => {
      const response = await seen?.fetch("/swap", { method: "GET" });
      expect(await response?.text()).toBe("/swap");
    });
    expect(widget.handles[0]?.fetch).toHaveBeenCalledWith(
      "/swap",
      expect.objectContaining({ method: "GET", signal: expect.any(AbortSignal) })
    );

    await expect(seen?.fetch("https://proxy-app.1inch.com/v2.0/swap")).rejects.toThrow(/relative gateway path/);
    await expect(seen?.fetch("/swap?src=1")).rejects.toThrow(/query parameters separately/);
  });
});

describe("useBridgedFetch", () => {
  it("bridges a URL under the prefix and hands the rest to the fallback", async () => {
    const widget = installWidget();
    const fallback = jest.fn(() => Promise.resolve(new Response("plain")));
    let bridgedFetch: ((input: string) => Promise<Response>) | null = null;

    function Probe(): ReactNode {
      bridgedFetch = useBridgedFetch(fallback as unknown as typeof fetch);
      return null;
    }

    await render(createElement(WidgetBridgeProvider, baseProps(), createElement(Probe)));
    await flush();

    if (!bridgedFetch) throw new Error("hook did not run");

    await act(async () => {
      const response = await bridgedFetch?.(`${PREFIX}/swap/v6.0/1/quote?src=1&src=56`);
      expect(await response?.text()).toBe("/swap/v6.0/1/quote");
    });

    expect(widget.handles[0]?.fetch).toHaveBeenCalledWith(
      "/swap/v6.0/1/quote",
      expect.objectContaining({ query: { src: ["1", "56"] } })
    );
    expect(fallback).not.toHaveBeenCalled();

    await act(async () => {
      const response = await bridgedFetch?.("https://example.com/other");
      expect(await response?.text()).toBe("plain");
    });

    expect(fallback).toHaveBeenCalledWith("https://example.com/other", undefined);
  });

  it("never forwards host credentials to the loader", async () => {
    const widget = installWidget();
    let bridgedFetch: ((input: string, init?: Record<string, unknown>) => Promise<Response>) | null = null;

    function Probe(): ReactNode {
      bridgedFetch = useBridgedFetch() as unknown as typeof bridgedFetch;
      return null;
    }

    await render(createElement(WidgetBridgeProvider, baseProps(), createElement(Probe)));
    await flush();

    await act(async () => {
      await bridgedFetch?.(`${PREFIX}/swap`, {
        headers: {
          Authorization: "Bearer HOST_SECRET",
          cookie: "session=1",
          "x-api-key": "k",
          "content-type": "application/json"
        }
      });
    });

    const passed = widget.handles[0]?.fetch.mock.calls[0]?.[1];
    // A bridged call carries no credential of its own: the iframe owns DPoP, and
    // host tokens must never reach widget-origin code or cross postMessage.
    expect(JSON.stringify(passed)).not.toContain("HOST_SECRET");
    expect(passed?.headers ?? {}).not.toHaveProperty("authorization");
    expect(passed?.headers ?? {}).not.toHaveProperty("cookie");
    expect(passed?.headers ?? {}).not.toHaveProperty("x-api-key");
    // The one header the bridge does need still survives.
    expect(passed?.headers).toEqual({ "content-type": "application/json" });
  });

  it("keeps the fallback identity across a re-render, so a host cannot thrash", async () => {
    installWidget();
    const identities: unknown[] = [];

    function Probe(): ReactNode {
      const [count, setCount] = useState(0);
      const bridgedFetch = useBridgedFetch();
      identities.push(bridgedFetch);
      if (count === 0) setCount(1);
      return null;
    }

    await render(createElement(WidgetBridgeProvider, baseProps(), createElement(Probe)));
    await flush();

    expect(identities.length).toBeGreaterThan(1);
    expect(new Set(identities).size).toBe(1);
  });

  it("keeps one client when the host re-renders with fresh inline props", async () => {
    const widget = installWidget();
    const identities: unknown[] = [];

    function Probe(): ReactNode {
      identities.push(useBridgedFetch());
      return null;
    }

    // A host that inlines `publishableKeys` and `getSessionToken`, as the README
    // example does, hands the provider a new object and a new arrow on every
    // parent render. Neither may rebuild the client: that would tear down the
    // iframe, abort in-flight calls and churn every hook identity.
    const tree = (tick: number): ReactNode =>
      createElement(
        WidgetBridgeProvider,
        {
          ...baseProps(),
          publishableKeys: { general: "pk_general", ledger: "pk_ledger" },
          getSessionToken: () => Promise.resolve(`token-${tick}`)
        },
        createElement(Probe)
      );

    await render(tree(0));
    await flush();
    const handlesAfterFirst = widget.handles.length;

    await render(tree(1));
    await flush();
    await render(tree(2));
    await flush();

    // One handshake for the provider's lifetime, not one per render.
    expect(widget.connect).toHaveBeenCalledTimes(1);
    expect(widget.handles).toHaveLength(handlesAfterFirst);
    expect(widget.handles[0]?.disconnect).not.toHaveBeenCalled();
    // And one stable identity for a host that installed the patched fetch once.
    expect(identities.length).toBeGreaterThan(1);
    expect(new Set(identities).size).toBe(1);
  });

  it("mints through the latest getSessionToken after the host re-renders", async () => {
    const widget = installWidget();
    const minted: string[] = [];

    function Probe(): ReactNode {
      useWidgetBridge();
      return null;
    }

    const tree = (tick: number): ReactNode =>
      createElement(
        WidgetBridgeProvider,
        {
          ...baseProps(),
          getSessionToken: () => {
            minted.push(`token-${tick}`);
            return Promise.resolve(`token-${tick}`);
          }
        },
        createElement(Probe)
      );

    await render(tree(0));
    await flush();

    const handed = widget.connect.mock.calls[0]?.[0].auth.getSessionToken;
    expect(handed).toEqual(expect.any(Function));
    await expect(handed?.({ dpopJkt: "jkt" })).resolves.toBe("token-0");

    // A new inline arrow on the next render is the normal React shape. The
    // iframe keeps calling the one function it was given, which now resolves
    // through the new closure: a proactive or 401 refresh never mints with the
    // closure captured at connect time.
    await render(tree(1));
    await flush();

    expect(widget.connect).toHaveBeenCalledTimes(1);
    expect(widget.handles[0]?.disconnect).not.toHaveBeenCalled();
    await expect(handed?.({ dpopJkt: "jkt" })).resolves.toBe("token-1");
    expect(minted).toEqual(["token-0", "token-1"]);
  });

  it("reconnects when getSessionToken appears or disappears", async () => {
    const widget = installWidget();

    function Probe(): ReactNode {
      useWidgetBridge();
      return null;
    }

    const tree = (withHook: boolean): ReactNode =>
      createElement(
        WidgetBridgeProvider,
        {
          ...baseProps(),
          ...(withHook ? { getSessionToken: () => Promise.resolve("token") } : {})
        },
        createElement(Probe)
      );

    await render(tree(false));
    await flush();
    expect(widget.handles).toHaveLength(1);
    expect(widget.connect.mock.calls[0]?.[0].auth).not.toHaveProperty("getSessionToken");

    // Adding a hook changes the session mode the iframe was connected in, so the
    // bridge reconnects rather than leaving a no-backend iframe in place.
    await render(tree(true));
    await flush();
    expect(widget.handles).toHaveLength(2);
    expect(widget.handles[0]?.disconnect).toHaveBeenCalled();
    expect(widget.connect.mock.calls[1]?.[0].widgetOrigin).toBe(ORIGIN);
    await expect(widget.connect.mock.calls[1]?.[0].auth.getSessionToken?.({ dpopJkt: "jkt" })).resolves.toBe("token");

    await render(tree(false));
    await flush();
    expect(widget.handles).toHaveLength(3);
    expect(widget.handles[1]?.disconnect).toHaveBeenCalled();
    expect(widget.connect.mock.calls[2]?.[0].auth).not.toHaveProperty("getSessionToken");
  });

  it("hands a 401 back to the caller unchanged", async () => {
    const widget = installWidget();
    let seen: ReturnType<typeof useWidgetBridge> | null = null;

    function Probe(): ReactNode {
      seen = useWidgetBridge();
      return null;
    }

    await render(createElement(WidgetBridgeProvider, baseProps(), createElement(Probe)));
    await flush();

    const unauthorized = new Response(JSON.stringify({ code: "WIDGET_SESSION_REVOKED" }), { status: 401 });
    widget.handles[0]?.fetch.mockResolvedValueOnce(unauthorized);

    await act(async () => {
      const response = await seen?.fetch("/swap");
      // The iframe owns refresh and retry. The adapter neither retries nor
      // rewrites the response, so a caller sees exactly what the gateway sent.
      expect(response).toBe(unauthorized);
      expect(response?.status).toBe(401);
    });
    expect(widget.handles[0]?.fetch).toHaveBeenCalledTimes(1);
  });
});
