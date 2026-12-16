import type { Signal } from "@angular/core";

import * as angular from "../index";
import type {
  WidgetBridgeConfig,
  WidgetBridgeFetchInit,
  WidgetBridgeGetSessionToken,
  WidgetBridgeMethod,
  WidgetBridgeOptions,
  WidgetBridgeQueryValue,
  WidgetBridgeSessionPow,
  WidgetBridgeSessionRequest
} from "../index";

/**
 * Locks the public surface of the Angular adapter.
 *
 * The library it replaces shipped these names from one entry point. A host that
 * migrates should change the package specifier and nothing else, so a name that
 * disappears here is a breaking change disguised as a refactor.
 *
 * The import is relative on purpose: a `@1inch/widgets/angular` specifier inside
 * this package is a self-import, which Nx's module-boundary rule resolves back to
 * this project and then fails to autofix. `../index` is the same module.
 */
describe("@1inch/widgets/angular public surface", () => {
  it("exports the provider, the service, the interceptor and the config token", () => {
    expect(typeof angular.provideWidgetBridge).toBe("function");
    expect(typeof angular.widgetBridgeInterceptor).toBe("function");
    expect(typeof angular.WidgetBridgeManagerService).toBe("function");
    expect(angular.WIDGET_BRIDGE_CONFIG).toBeDefined();
  });
});

/**
 * Types are erased at runtime, so this tuple is the compile-time assertion: the
 * spec stops compiling if any of these names stops being exported.
 */
const typeSurface = null as unknown as
  | [
      WidgetBridgeConfig,
      WidgetBridgeFetchInit,
      WidgetBridgeGetSessionToken,
      WidgetBridgeMethod,
      WidgetBridgeOptions,
      WidgetBridgeQueryValue,
      WidgetBridgeSessionPow,
      WidgetBridgeSessionRequest
    ]
  | null;

it("re-exports the framework-free types a host already imports", () => {
  expect(typeSurface).toBeNull();
});

/**
 * `enabled` and `integratorKey` are signals. The observable field names are not
 * part of the config, so a host cannot pass `enabled$` and still typecheck.
 */
type ConfigSignals =
  WidgetBridgeConfig["enabled"] extends Signal<boolean>
    ? WidgetBridgeConfig["integratorKey"] extends Signal<string>
      ? "enabled$" extends keyof WidgetBridgeConfig
        ? never
        : "integratorKey$" extends keyof WidgetBridgeConfig
          ? never
          : true
      : never
    : never;

const configSignals: ConfigSignals = true;

it("takes enabled and integratorKey as signals", () => {
  expect(configSignals).toBe(true);
});
