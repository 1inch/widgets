/** Methods the widget bridge iframe accepts. */
export const WIDGET_BRIDGE_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;

export type WidgetBridgeMethod = (typeof WIDGET_BRIDGE_METHODS)[number];

/** A query value. Repeated keys are a readonly list so `searchParams.set` cannot collapse them. */
export type WidgetBridgeQueryValue = string | number | boolean | readonly string[];

/**
 * Arguments for {@link WidgetBridgeManagerService.fetch}.
 * Callers that do not use HttpClient, such as an ethers provider, pass this directly.
 */
export interface WidgetBridgeFetchInit {
  method?: WidgetBridgeMethod;
  query?: Readonly<Record<string, WidgetBridgeQueryValue>>;
  headers?: Readonly<Record<string, string>>;
  body?: string;
  signal?: AbortSignal;
}

export function isBridgeMethod(method: string): method is WidgetBridgeMethod {
  return (WIDGET_BRIDGE_METHODS as readonly string[]).includes(method);
}

/** A gateway path: one leading slash, no scheme, and no query or fragment. */
export function isGatewayPath(path: string): boolean {
  return path.startsWith("/") && !path.startsWith("//") && !path.includes("?") && !path.includes("#");
}

export function normalizeFetchInit(init: WidgetBridgeFetchInit | undefined): WidgetBridgeFetchInit | undefined {
  if (!init?.method) return init;
  const method = init.method.toUpperCase();
  if (!isBridgeMethod(method)) {
    throw new Error(`Widget bridge does not support ${init.method}.`);
  }
  return method === init.method ? init : { ...init, method };
}
