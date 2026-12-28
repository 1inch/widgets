/**
 * Request shaping and response reading for the bridge, framework-free.
 *
 * The bridge transport is a `fetch`-shaped call whose body must be a string and
 * whose only headers are `accept`, `content-type` and `x-locale`. This module
 * owns the conversion in both directions. An adapter maps its own request object
 * onto {@link bridgeFetchInit} and its own response object out of
 * {@link readBridgeResponseBody}; nothing here imports a framework.
 */

import { isBridgeMethod, type WidgetBridgeFetchInit } from "./widget-bridge-fetch";

const XSSI_PREFIX = /^\)\]\}',?\n/;

export const JSON_CONTENT_TYPE = "application/json";
export const TEXT_CONTENT_TYPE = "text/plain";
export const FORM_CONTENT_TYPE = "application/x-www-form-urlencoded;charset=UTF-8";

/** The four shapes the bridge can deliver. Matches Angular's `responseType` exactly. */
export type BridgeResponseType = "json" | "text" | "blob" | "arraybuffer";

/** `accept` per response shape. A JSON read also accepts text, as `HttpClient` does today. */
export const ACCEPT_BY_RESPONSE_TYPE: Record<BridgeResponseType, string> = {
  json: `${JSON_CONTENT_TYPE}, ${TEXT_CONTENT_TYPE}, */*`,
  text: `${TEXT_CONTENT_TYPE}, */*`,
  blob: "*/*",
  arraybuffer: "*/*"
};

/** A request the bridge refuses before it reaches the iframe. */
export class WidgetBridgeRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WidgetBridgeRequestError";
  }
}

/** A serialized body and the content type that describes it, or no body at all. */
export interface BridgeBody {
  body?: string;
  contentType: string | null;
}

/**
 * Renders a form body only the adapter understands, such as Angular's `HttpParams`.
 * Returning `null` means "not my type", and core continues its own checks.
 */
export type BridgeFormSerializer = (body: unknown) => string | null;

/** The parts of a request that shaping needs, independent of who built it. */
export interface BridgeRequestShape {
  method: string;
  responseType: BridgeResponseType;
  /** The body exactly as the adapter received it, before serialization. */
  body: unknown;
  /** A `Content-Type` the caller set explicitly. Any other request header is dropped. */
  explicitContentType?: string | null;
  /** A caller's `x-locale`. Passed through untouched; any other request header is dropped. */
  locale?: string | null;
  /** Query carried out of the URL, if the adapter parsed one. */
  query?: Readonly<Record<string, string | readonly string[]>>;
  signal: AbortSignal;
}

/**
 * The only request headers a bridged call may carry. Everything else is dropped.
 *
 * `x-locale` is here because the gateway answers in the caller's language and a
 * dapp states that preference per request. It carries no credential, so allowing
 * it does not widen what a host token can reach: every other header stays
 * refused, which is what keeps `Authorization` and `cookie` off the wire.
 */
export const BRIDGE_ALLOWED_REQUEST_HEADERS = ["accept", "content-type", "x-locale"] as const;

/**
 * Reduces a caller's headers to {@link BRIDGE_ALLOWED_REQUEST_HEADERS}.
 *
 * A bridged call carries no credential of its own: the iframe owns DPoP
 * authentication, and the host's upstream tokens must never reach widget-origin
 * code or cross postMessage into the iframe. Adapters that accept a `fetch`
 * shaped init (a patched `window.fetch`, for example) therefore cannot pass
 * `Authorization`, `cookie` or any other host header through, even by accident.
 *
 * Returns `undefined` when nothing survives, so the bridge sends no headers.
 */
export function sanitizeBridgeHeaders(
  headers: Readonly<Record<string, string | undefined>> | undefined
): Record<string, string> | undefined {
  if (!headers) return undefined;
  const sanitized: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if (!(BRIDGE_ALLOWED_REQUEST_HEADERS as readonly string[]).includes(lower)) continue;
    if (typeof value !== "string") continue;
    sanitized[lower] = value;
  }
  return Object.keys(sanitized).length > 0 ? sanitized : undefined;
}

/**
 * Maps a shaped request onto the bridge fetch init.
 * `accept` comes from the response type, and only an explicit `content-type` and
 * a caller's `x-locale` survive: a bridged request carries no credential and no
 * other header.
 */
export function bridgeFetchInit(
  shape: BridgeRequestShape,
  serializeForm?: BridgeFormSerializer
): WidgetBridgeFetchInit {
  const methodName = shape.method.toUpperCase();
  if (!isBridgeMethod(methodName)) {
    throw new WidgetBridgeRequestError(`Widget bridge does not support ${shape.method}.`);
  }
  if (methodName === "GET" && shape.body !== null && shape.body !== undefined) {
    throw new WidgetBridgeRequestError("Widget bridge does not send a GET body.");
  }

  const serialized = methodName === "GET" ? { contentType: null } : bridgeRequestBody(shape.body, serializeForm);
  const resolved = shape.explicitContentType ?? serialized.contentType;
  const headers: Record<string, string> = { accept: ACCEPT_BY_RESPONSE_TYPE[shape.responseType] };
  if (resolved !== null) headers["content-type"] = resolved;
  if (typeof shape.locale === "string" && shape.locale.length > 0) headers["x-locale"] = shape.locale;

  // The allow-list is applied here too, so it is the one definition of what a
  // bridged call may carry. `accept` is always present, so nothing is dropped.
  const init: WidgetBridgeFetchInit = {
    method: methodName,
    headers: sanitizeBridgeHeaders(headers) ?? {},
    signal: shape.signal
  };
  if (shape.query) init.query = shape.query;
  if (serialized.body !== undefined) init.body = serialized.body;
  return init;
}

/**
 * The bridge sends text only. A string is passed through, a form is encoded, a
 * scalar is stringified, and an object is JSON. A binary body is refused rather
 * than silently mangled.
 */
export function bridgeRequestBody(body: unknown, serializeForm?: BridgeFormSerializer): BridgeBody {
  if (body === null || body === undefined) return { contentType: null };
  if (typeof body === "string") return { body, contentType: TEXT_CONTENT_TYPE };
  if (typeof body === "object" && isBinaryBody(body)) {
    throw new WidgetBridgeRequestError("Widget bridge only sends text request bodies.");
  }
  if (body instanceof URLSearchParams) {
    return { body: body.toString(), contentType: FORM_CONTENT_TYPE };
  }
  const encodedForm = serializeForm?.(body) ?? null;
  if (encodedForm !== null) {
    return { body: encodedForm, contentType: FORM_CONTENT_TYPE };
  }
  if (typeof body === "number" || typeof body === "bigint") {
    return { body: body.toString(), contentType: JSON_CONTENT_TYPE };
  }
  if (typeof body === "boolean" || typeof body === "object") {
    return { body: JSON.stringify(body), contentType: JSON_CONTENT_TYPE };
  }
  throw new WidgetBridgeRequestError("Widget bridge only sends text request bodies.");
}

/**
 * Reads a bridge `Response` the way Angular's fetch backend reads one.
 * A null body (including 204, 205 and 304) stays null. Empty JSON is null.
 * Invalid JSON on a 2xx response throws; on any other status the raw text is kept.
 */
export async function readBridgeResponseBody(response: Response, responseType: BridgeResponseType): Promise<unknown> {
  if (response.body === null) return null;
  switch (responseType) {
    case "json":
      return readJson(response);
    case "text":
      return response.text();
    case "blob":
      return response.blob();
    case "arraybuffer":
      return response.arrayBuffer();
    default: {
      const unexpected: never = responseType;
      throw new Error(`Unsupported response type ${String(unexpected)}`);
    }
  }
}

/** What a transport failure carries, as far as the bridge can tell. */
export interface BridgeTransportFailure {
  status: number;
  statusText?: string;
  /** Left untyped: an adapter converts it into its own header type. */
  headers?: unknown;
}

/**
 * Reads the status, status text and headers a rejected bridge call carries.
 * A plain error has no status, which becomes `0` the way a fetch failure does.
 */
export function readBridgeTransportFailure(error: unknown): BridgeTransportFailure {
  const failure: BridgeTransportFailure = { status: 0 };
  if (typeof error !== "object" || error === null) return failure;

  const record = error as Record<string, unknown>;
  if (typeof record["status"] === "number") failure.status = record["status"];
  if (typeof record["statusText"] === "string") failure.statusText = record["statusText"];
  if (record["headers"] !== undefined && record["headers"] !== null) failure.headers = record["headers"];
  return failure;
}

async function readJson(response: Response): Promise<unknown> {
  const text = (await response.text()).replace(XSSI_PREFIX, "");
  if (text === "") return null;
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    if (!response.ok) return text;
    throw error;
  }
}

function isBinaryBody(body: object): boolean {
  return (
    (typeof Blob !== "undefined" && body instanceof Blob) ||
    (typeof FormData !== "undefined" && body instanceof FormData) ||
    (typeof ArrayBuffer !== "undefined" && (body instanceof ArrayBuffer || ArrayBuffer.isView(body)))
  );
}
