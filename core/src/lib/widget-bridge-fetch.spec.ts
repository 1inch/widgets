import { isBridgeMethod, isGatewayPath, normalizeFetchInit } from "./widget-bridge-fetch";

describe("bridge method rules", () => {
  it.each(["GET", "POST", "PUT", "PATCH", "DELETE"])("accepts %s", (method) => {
    expect(isBridgeMethod(method)).toBe(true);
  });

  it.each(["HEAD", "OPTIONS", "TRACE", "CONNECT", "get"])("refuses %s", (method) => {
    expect(isBridgeMethod(method)).toBe(false);
  });
});

describe("isGatewayPath", () => {
  it("accepts one leading slash with no query or fragment", () => {
    expect(isGatewayPath("/swap/v6.0/1/quote")).toBe(true);
    expect(isGatewayPath("/")).toBe(true);
  });

  it("refuses an absolute URL, a scheme-relative path, a query and a fragment", () => {
    expect(isGatewayPath("https://proxy.example/v2.0/swap")).toBe(false);
    expect(isGatewayPath("//proxy.example/swap")).toBe(false);
    expect(isGatewayPath("/swap?src=1")).toBe(false);
    expect(isGatewayPath("/swap#x")).toBe(false);
    expect(isGatewayPath("swap")).toBe(false);
  });
});

describe("normalizeFetchInit", () => {
  it("upper-cases a supported method and returns the same object when already canonical", () => {
    const init = { method: "GET" as const };
    expect(normalizeFetchInit(init)).toBe(init);
    expect(normalizeFetchInit({ method: "get" as never })).toEqual({ method: "GET" });
  });

  it("passes an init with no method straight through", () => {
    expect(normalizeFetchInit(undefined)).toBeUndefined();
    const init = { body: "x" };
    expect(normalizeFetchInit(init)).toBe(init);
  });

  it("refuses an unsupported method", () => {
    expect(() => normalizeFetchInit({ method: "HEAD" as never })).toThrow(/does not support HEAD/);
  });
});
