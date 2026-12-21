#!/usr/bin/env node
/**
 * Staging verification for the bridge 429 policy.
 *
 * Measures the policy against the real staging gateway. The client under test is
 * the shipping `core` code from this package; the only substitution is the
 * transport, which speaks HTTP instead of postMessage to an iframe. Everything
 * that decides what an integrator's app experiences — waiting out `Retry-After`,
 * the attempt cap, coalescing, the typed error — is the code this package ships.
 *
 * The gateway refuses widget traffic on two budgets. `web3:rpc` is 20 calls per
 * 60 s on staging (`apps/gateway/configs/staging.yaml` `scope_overrides`), so a
 * handful of calls past the twentieth forces a real 429 with a real
 * `Retry-After: 60`. That is what this script provokes.
 *
 * It needs a staging session. The demo key below mints one with no backend, but
 * the portal accepts that mint only from the widget document's own origin, so the
 * mint and every gateway call carry it — exactly what the browser sends from
 * inside the iframe.
 *
 *   pnpm build && node tools/staging-429.mjs
 *
 * Not part of `pnpm test`: it spends real staging budget and takes about five
 * minutes of deliberate 65-second cool-downs between runs.
 */
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";

// The built bundle, so the script runs under plain `node` with no loader or
// transpiler. `pnpm build` produces it; the policy under test is the same code
// the published package ships.
import { WidgetBridgeClient, WidgetBridgeRateLimitError } from "../dist/fesm2022/1inch-widgets.mjs";

const PORTAL = "https://api.business-staging.1inch.com";
const GATEWAY = "https://api-staging.1inch.com";
const WIDGET_ORIGIN = "https://widget.business-staging.1inch.com";
const PK = "pk_4HR3tJ90E3DwvzKoYMwly3J6RwQd1sju";

/** One window of the staging `web3:rpc` bucket. Both runs wait it out first. */
const WINDOW_MS = 60_000;
const COOLDOWN_MS = WINDOW_MS + 5_000;

// Chains the staging gateway serves. 534352, 7777777 and 81457 answer 400 here
// regardless of budget, so they are excluded: a malformed-route refusal is not a
// budget decision and would pollute the admitted/refused split.
const CHAINS = [1, 10, 137, 8453, 42161, 56, 43114, 250, 100, 324, 59144, 1284, 42220];
const TOKENS = [
  "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
  "0xdAC17F958D2ee523a2206206994597C13D831ec7",
  "0x6B175474E89094C44Da98b954EedeAC495271d0F",
  "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2",
  "0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599",
  "0x514910771AF9Ca656af840dff83E8264EcF986CA",
  "0x7Fc66500c84A76Ad7e9c93437bFc5Ac33E2DDaE9",
  "0x1f9840a85d5aF5bf1D1762F925BDADdC4201F984",
  "0x9f8F72aA9304c8B593d555F12eF6589cC3A579A2",
  "0xae7ab96520DE3A18E5e111B5EaAb095312D7fE84",
  "0xD533a949740bb3306d119CC777fa900bA034cd52",
  "0x5A98FcBEA516Cf06857215779Fd812CA3beF1B32",
  "0x111111111117dC0aa78b770fA6A738034120C302",
  "0x0000000000000000000000000000000000000000"
];

// ---------------------------------------------------------------------------
// DPoP, in about forty lines, so this script has no dependency on the app that
// hosts the iframe. The client under test never sees any of it.
// ---------------------------------------------------------------------------

function base64url(value) {
  return Buffer.from(value).toString("base64url");
}

const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const jwk = publicKey.export({ format: "jwk" });
/** RFC 7638 thumbprint: the required members, lexicographic, no whitespace. */
const JKT = base64url(
  createHash("sha256")
    .update(JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y }))
    .digest()
);

function dpopProof(url, method, token) {
  const header = { typ: "dpop+jwt", alg: "ES256", jwk: { crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y } };
  const parsed = new URL(url);
  const payload = {
    htm: method.toUpperCase(),
    htu: `${parsed.origin}${parsed.pathname}`,
    iat: Math.floor(Date.now() / 1000),
    jti: base64url(randomBytes(16)),
    ath: base64url(createHash("sha256").update(token).digest())
  };
  const signingInput = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(payload))}`;
  const signature = sign("sha256", Buffer.from(signingInput), { key: privateKey, dsaEncoding: "ieee-p1363" });
  return `${signingInput}.${base64url(signature)}`;
}

// ---------------------------------------------------------------------------
// Session
// ---------------------------------------------------------------------------

/** SHA-256(`1inch-widget-pow/v1` + jkt + epoch + nonce) with `difficulty` leading zero bits. */
function solvePow(epoch, difficulty) {
  const prefix = `1inch-widget-pow/v1${JKT}${epoch}`;
  for (let nonce = 0; ; nonce += 1) {
    const digest = createHash("sha256").update(`${prefix}${nonce}`).digest();
    let bits = 0;
    for (const byte of digest) {
      if (byte === 0) {
        bits += 8;
        continue;
      }
      bits += Math.clz32(byte) - 24;
      break;
    }
    if (bits >= difficulty) return String(nonce);
  }
}

async function mint() {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const response = await fetch(`${PORTAL}/widget/sessions/public`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: WIDGET_ORIGIN },
      body: JSON.stringify({ publishableKey: PK, dpopJkt: JKT })
    });
    const body = await response.json().catch(() => ({}));
    if (response.ok && typeof body.token === "string" && body.token.length > 0) return body.token;

    if (body.error === "pow_required" || body.error === "pow_wait") {
      const epoch = body.epoch ?? Math.floor(Date.now() / 60_000);
      const difficulty = body.difficulty ?? 11;
      const nonce = solvePow(epoch, difficulty);
      const solved = await fetch(`${PORTAL}/widget/sessions/public`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: WIDGET_ORIGIN },
        body: JSON.stringify({ publishableKey: PK, dpopJkt: JKT, pow: { epoch, nonce, difficulty } })
      });
      const solvedBody = await solved.json().catch(() => ({}));
      if (solved.ok && typeof solvedBody.token === "string" && solvedBody.token.length > 0) return solvedBody.token;
      if (solvedBody.error !== "pow_required") {
        throw new Error(`Staging mint refused: ${solved.status} ${JSON.stringify(solvedBody)}`);
      }
      continue;
    }
    throw new Error(`Staging mint refused: ${response.status} ${JSON.stringify(body)}`);
  }
  throw new Error("Could not mint a staging session after solving proof of work.");
}

// ---------------------------------------------------------------------------
// Transports
// ---------------------------------------------------------------------------

/** The iframe stand-in. Same `connect()` handle shape, answered over HTTP. */
function installHttpTransport(token) {
  const calls = [];
  let chainSeq = 0;
  const connect = () => ({
    ready: Promise.resolve(),
    fetch: async (path, init) => {
      const chain = `c${chainSeq++}`;
      const startedAt = Date.now();
      const method = init?.method ?? "GET";
      const response = await fetch(`${GATEWAY}${path}`, {
        method,
        headers: {
          "content-type": "application/json",
          origin: WIDGET_ORIGIN,
          authorization: `DPoP ${token}`,
          dpop: dpopProof(`${GATEWAY}${path}`, method, token)
        },
        ...(init?.body !== undefined ? { body: init.body } : {}),
        ...(init?.signal ? { signal: init.signal } : {})
      });
      calls.push({
        path,
        chain,
        status: response.status,
        startedAt,
        endedAt: Date.now(),
        bucket: response.headers.get("x-widget-limit-bucket"),
        retryAfter: response.headers.get("retry-after")
      });
      return response;
    },
    disconnect: () => undefined
  });
  const previous = globalThis.OneInchWidget;
  globalThis.OneInchWidget = { connect };
  return {
    calls,
    restore: () => {
      globalThis.OneInchWidget = previous;
    }
  };
}

/** One gateway call outside the client, for the baseline loop. */
async function directCall(question, token, chain) {
  const path = `/web3/${question.chainId}`;
  const startedAt = Date.now();
  const response = await fetch(`${GATEWAY}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: WIDGET_ORIGIN,
      authorization: `DPoP ${token}`,
      dpop: dpopProof(`${GATEWAY}${path}`, "POST", token)
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getCode", params: [question.token, "latest"] })
  });
  await response.text();
  return {
    path,
    chain,
    status: response.status,
    startedAt,
    endedAt: Date.now(),
    bucket: response.headers.get("x-widget-limit-bucket"),
    retryAfter: response.headers.get("retry-after")
  };
}

// ---------------------------------------------------------------------------
// Runs
// ---------------------------------------------------------------------------

/**
 * The baseline: a client that ignores `Retry-After` and re-issues a refused call
 * as soon as it gets one. This reproduces the behaviour the staging logs measured
 * (p50 gap of 7-92 ms, 45% of issued calls being retries of a refused signature),
 * so the comparison is like for like rather than against a claim.
 */
async function runStock(token, questions, repeats) {
  const began = Date.now();
  const calls = [];
  await Promise.all(
    questions.flatMap((question) =>
      Array.from({ length: repeats }, async (_unused, index) => {
        const chain = `${question.chainId}:${question.token}:${index}`;
        for (let tries = 0; tries < 20; tries += 1) {
          const call = await directCall(question, token, chain);
          calls.push(call);
          if (call.status !== 429) return;
          // No wait at all: the retry storm under measurement.
        }
      })
    )
  );
  return tally("stock (ignores Retry-After, retries immediately)", questions, calls, Date.now() - began, 0);
}

/** The policy: this package's client, with its shipping defaults. */
async function runPolicy(token, questions, repeats) {
  const transport = installHttpTransport(token);
  const client = new WidgetBridgeClient({
    widgetOrigin: WIDGET_ORIGIN,
    publishableKeys: { demo: PK },
    upstreamPrefix: GATEWAY,
    isBrowser: true
  });
  client.setIntegratorKey("demo");
  client.setEnabled(true);

  let typedErrors = 0;
  const began = Date.now();
  await Promise.all(
    questions.flatMap((question) =>
      Array.from({ length: repeats }, () =>
        client
          .fetch(`/web3/${question.chainId}`, {
            method: "POST",
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "eth_getCode",
              params: [question.token, "latest"]
            })
          })
          .then((response) => response.status)
          .catch((cause) => {
            if (cause instanceof WidgetBridgeRateLimitError) {
              typedErrors += 1;
              return cause.response.status;
            }
            throw cause;
          })
      )
    )
  );
  const wallMs = Date.now() - began;
  transport.restore();
  client.dispose();
  return tally("policy (shipping defaults)", questions, transport.calls, wallMs, typedErrors);
}

function tally(name, questions, calls, wallMs, typedErrors) {
  const buckets = {};
  const statuses = {};
  // Anything that is neither a success nor a budget refusal: a malformed route,
  // an unsupported chain. Surfaced so it can be removed rather than absorbed.
  const other = {};
  for (const call of calls) {
    statuses[String(call.status)] = (statuses[String(call.status)] ?? 0) + 1;
    if (call.status >= 400 && call.status !== 429) {
      const key = `${call.status} ${call.path}`;
      other[key] = (other[key] ?? 0) + 1;
    }
    if (call.status !== 429) continue;
    const bucket = call.bucket ?? "none";
    buckets[bucket] = (buckets[bucket] ?? 0) + 1;
  }

  // A retry gap is "the refusal arrived" to "the next call on the same chain was
  // issued". Pairing by path alone would mix concurrent chains, and a call's own
  // duration would measure round-trip latency instead of the wait.
  const byChain = new Map();
  for (const call of calls) {
    const list = byChain.get(call.chain) ?? [];
    list.push(call);
    byChain.set(call.chain, list);
  }
  const retryGapsMs = [];
  for (const list of byChain.values()) {
    const ordered = [...list].sort((a, b) => a.startedAt - b.startedAt);
    for (let i = 1; i < ordered.length; i += 1) {
      const previous = ordered[i - 1];
      const current = ordered[i];
      if (previous?.status === 429 && current) retryGapsMs.push(current.startedAt - previous.endedAt);
    }
  }

  return {
    name,
    distinctQuestions: questions.length,
    issued: calls.length,
    admitted: calls.filter((call) => call.status < 300).length,
    refused: calls.filter((call) => call.status === 429).length,
    wallMs,
    typedErrors,
    buckets,
    statuses,
    other,
    retryGapsMs
  };
}

function percentile(values, fraction) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))] ?? null;
}

function summarise(result) {
  const p50 = percentile(result.retryGapsMs, 0.5);
  return [
    `== ${result.name} ==`,
    `  distinct questions : ${result.distinctQuestions}`,
    `  calls issued       : ${result.issued} (${(result.issued / result.distinctQuestions).toFixed(1)} per question)`,
    `  admitted / refused : ${result.admitted} / ${result.refused}`,
    `  wall time          : ${result.wallMs} ms`,
    `  typed rate-limit   : ${result.typedErrors}`,
    `  statuses           : ${JSON.stringify(result.statuses)}`,
    `  non-2xx/429        : ${JSON.stringify(result.other)}`,
    `  refused by bucket  : ${JSON.stringify(result.buckets)}`,
    `  retry gap p50      : ${p50 === null ? "n/a" : `${p50} ms`} (n=${result.retryGapsMs.length})`
  ].join("\n");
}

function questionsFor(count) {
  const list = [];
  const first = TOKENS[0];
  if (first === undefined) return list;
  for (const chainId of CHAINS) {
    if (list.length >= count) break;
    list.push({ chainId, token: first });
  }
  for (const token of TOKENS) {
    if (list.length >= count) break;
    list.push({ chainId: 1, token });
  }
  return list.slice(0, count);
}

async function measured(label, run, questions, repeats) {
  console.log(`cooling down ${COOLDOWN_MS / 1000}s for a fresh web3:rpc window before ${label}`);
  await new Promise((resolve) => setTimeout(resolve, COOLDOWN_MS));
  // A fresh session per run: a session TTL is 15 minutes and a wide run plus its
  // cool-down can outlast it.
  const token = await mint();
  const result = await run(token, questions, repeats);
  console.log(summarise(result));
  return result;
}

async function main() {
  const repeats = 8;
  // Five questions fits inside even a penalised `web3:rpc` window, so both runs
  // answer the same questions instead of measuring different ceilings.
  const small = questionsFor(5);
  // The wide run: 30 questions, the shape that produced "140 eth_getCode calls
  // for 13 distinct questions" on staging.
  const wide = questionsFor(30);

  const stockSmall = await measured("stock small", runStock, small, repeats);
  const policySmall = await measured("policy small", runPolicy, small, repeats);
  const stockWide = await measured("stock wide", runStock, wide, repeats);
  const policyWide = await measured("policy wide", runPolicy, wide, repeats);

  console.log(JSON.stringify({ stockSmall, policySmall, stockWide, policyWide }, null, 2));
}

await main();
