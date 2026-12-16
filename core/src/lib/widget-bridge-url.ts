export interface BridgedUrl {
  path: string;
  query?: Readonly<Record<string, string | readonly string[]>>;
}

/**
 * Returns the gateway path when `requestUrl` sits under `upstreamPrefix`.
 * The prefix is an origin plus a path (`https://proxy.example/v2.0`). Matching
 * requires the same origin and a path boundary, so `/v2.0` does not match
 * `/v2.0-extra`. A prefix of `/` matches every path on that origin.
 */
export function bridgeRequestUrl(requestUrl: string, upstreamPrefix: string): BridgedUrl | null {
  const request = parseUrl(requestUrl);
  const prefix = parseUrl(upstreamPrefix);
  if (!request || !prefix || request.origin !== prefix.origin) return null;

  const prefixPath = stripTrailingSlash(prefix.pathname);
  if (!matchesPrefix(request.pathname, prefixPath)) return null;

  const remainder = prefixPath === "/" ? request.pathname : request.pathname.slice(prefixPath.length);
  return {
    path: remainder === "" ? "/" : remainder,
    query: queryFromParams(request.searchParams)
  };
}

function parseUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

function matchesPrefix(path: string, prefixPath: string): boolean {
  if (prefixPath === "/") return true;
  return path === prefixPath || path.startsWith(`${prefixPath}/`);
}

function stripTrailingSlash(path: string): string {
  if (path.length > 1 && path.endsWith("/")) return path.slice(0, -1);
  return path;
}

function queryFromParams(params: URLSearchParams): Record<string, string | readonly string[]> | undefined {
  const grouped = new Map<string, string[]>();
  params.forEach((value, key) => {
    const existing = grouped.get(key);
    if (existing) {
      existing.push(value);
      return;
    }
    grouped.set(key, [value]);
  });
  if (grouped.size === 0) return undefined;

  const query: Record<string, string | readonly string[]> = {};
  for (const [key, values] of grouped) {
    const single = values[0];
    query[key] = values.length === 1 && single !== undefined ? single : values;
  }
  return query;
}
