/**
 * @jest-environment node
 */
import { createElement } from "react";
import type { ReactNode } from "react";
import { renderToString } from "react-dom/server";

import { WIDGET_BRIDGE_SSR_MESSAGE } from "@1inch/widgets";
import { WidgetBridgeProvider, useWidgetBridge } from "../index";

/**
 * Server rendering, in a Node environment with no `window` and no `document`.
 *
 * This file exists separately because the main React spec runs in jsdom, where
 * `window` is present, so it can never exercise the provider's server branch.
 * A change that touched `window` or `document` during a Next.js render would
 * pass that suite and fail here.
 */
describe("WidgetBridgeProvider during server rendering", () => {
  it("renders without touching the DOM and reports no readiness", () => {
    const seen: Array<{ ready: boolean; error: Error | null }> = [];

    function Probe(): ReactNode {
      const bridge = useWidgetBridge();
      seen.push({ ready: bridge.ready, error: bridge.error });
      return createElement("span", null, "probe");
    }

    let html = "";
    expect(() => {
      html = renderToString(
        createElement(
          WidgetBridgeProvider,
          {
            widgetOrigin: "https://widget.business.1inch.com",
            publishableKeys: { dapp: "pk_dapp" },
            upstreamPrefix: "https://proxy.example/v2.0",
            integratorKey: "dapp"
          },
          createElement(Probe)
        )
      );
    }).not.toThrow();

    expect(html).toContain("probe");
    expect(seen).toHaveLength(1);
    expect(seen[0]).toEqual({ ready: false, error: null });
  });

  it("rejects a bridge call with the server-rendering message", async () => {
    let bridge: ReturnType<typeof useWidgetBridge> | null = null;

    function Probe(): ReactNode {
      bridge = useWidgetBridge();
      return null;
    }

    renderToString(
      createElement(
        WidgetBridgeProvider,
        {
          widgetOrigin: "https://widget.business.1inch.com",
          publishableKeys: { dapp: "pk_dapp" },
          upstreamPrefix: "https://proxy.example/v2.0",
          integratorKey: "dapp"
        },
        createElement(Probe)
      )
    );

    if (!bridge) throw new Error("provider did not render");

    await expect(bridge.fetch("/swap")).rejects.toThrow(WIDGET_BRIDGE_SSR_MESSAGE);
    // The URL form must fall through to the caller's own fetch, not throw.
    expect(bridge.fetchUrl("https://example.com/other")).toBeNull();
  });
});
