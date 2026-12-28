import { sanitizeBridgeHeaders } from "./widget-bridge-request";

/**
 * A bridged call carries no credential of its own.
 *
 * The iframe is a separate origin, it owns DPoP authentication, and the host's
 * upstream tokens must never reach widget-origin code or cross postMessage into
 * the iframe. An adapter that accepts a `fetch` shaped init — a patched
 * `window.fetch`, React's `useBridgedFetch` — is handed the host's own headers,
 * so the allowlist is enforced in core where no caller can route around it.
 */
describe("sanitizeBridgeHeaders", () => {
  it("drops Authorization and cookies", () => {
    expect(
      sanitizeBridgeHeaders({
        Authorization: "Bearer SECRET",
        cookie: "session=1",
        accept: "application/json"
      })
    ).toEqual({ accept: "application/json" });
  });

  it("keeps content-type and normalizes the name to lower case", () => {
    expect(sanitizeBridgeHeaders({ "Content-Type": "application/json" })).toEqual({
      "content-type": "application/json"
    });
  });

  it("keeps an explicit accept", () => {
    expect(sanitizeBridgeHeaders({ Accept: "text/plain" })).toEqual({ accept: "text/plain" });
  });

  it("keeps x-locale and still drops an arbitrary header sent beside it", () => {
    expect(sanitizeBridgeHeaders({ "X-Locale": "de-DE", "x-foo-bar": "1" })).toEqual({ "x-locale": "de-DE" });
  });

  it("drops every other host header", () => {
    expect(
      sanitizeBridgeHeaders({
        "x-api-key": "k",
        "x-csrf-token": "t",
        "x-forwarded-for": "1.2.3.4",
        referer: "https://app.example",
        origin: "https://app.example"
      })
    ).toBeUndefined();
  });

  it("returns undefined for no headers, so the bridge sends none", () => {
    expect(sanitizeBridgeHeaders(undefined)).toBeUndefined();
    expect(sanitizeBridgeHeaders({})).toBeUndefined();
    expect(sanitizeBridgeHeaders({ Authorization: "Bearer SECRET" })).toBeUndefined();
  });

  it("ignores a non-string value rather than forwarding it", () => {
    const headers = { accept: 1, authorization: "Bearer SECRET" } as unknown as Record<string, string>;
    expect(sanitizeBridgeHeaders(headers)).toBeUndefined();
  });
});
