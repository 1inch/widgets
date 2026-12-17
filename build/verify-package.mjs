#!/usr/bin/env node
/**
 * Verifies a built `@1inch/widgets` package before it is published.
 *
 * Checks that a plain build does not catch:
 *  1. Every expected subpath exists in `exports` and `sideEffects` is false.
 *  2. Every `exports` condition and every root field points at a file that is
 *     actually in the packed tarball (`npm pack --dry-run --json`), not merely
 *     one that a `files` glob appears to cover.
 *  3. No framework peer leaks into the wrong entry point: the core bundle must
 *     import no framework, the React bundle no Angular, the Angular bundle no
 *     React.
 *  4. No scope-catalog content is reachable from any entry point.
 *
 * Point 2 is the one that bites a publish: ng-packagr emits declarations under
 * `types/`, and a `files` list that only matches root `*.d.ts` publishes a
 * manifest whose `types` condition resolves to nothing.
 *
 * Usage: node build/verify-package.mjs [dist dir]
 */

import { readFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { execFileSync } from "node:child_process";

const EXPECTED_SUBPATHS = [".", "./core", "./angular", "./react", "./package.json"];

/**
 * What each entry point is allowed to import from a framework.
 * The Angular bundle may import `rxjs` only because `widgetBridgeInterceptor`
 * returns the `Observable` `HttpClient` requires. The config itself is signals.
 */
const ALLOWED_FRAMEWORKS = {
  core: [],
  angular: ["@angular/", "rxjs"],
  react: ["react"]
};

const CATALOG_MARKERS = [
  "governingRule",
  "widgetTypeDefaults",
  "widgetOpScopes",
  "unscopedRoutes",
  "portalRoutes",
  "undocumented_t5",
  "session-default",
  "documented-apis",
  "widget-scopes.catalog"
];

const failures = [];

function fail(message) {
  failures.push(message);
}

function walk(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((entry) => {
    const full = join(dir, entry);
    return statSync(full).isDirectory() ? walk(full) : [full];
  });
}

const distDir = process.argv[2] ?? "dist";
const manifestPath = join(distDir, "package.json");

if (!existsSync(manifestPath)) {
  console.error(`No built package at ${manifestPath}. Run the build first.`);
  process.exit(1);
}

const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));

// 1. Manifest shape.
if (manifest.sideEffects !== false) {
  fail(`sideEffects must be false for a tree-shakable package, found ${JSON.stringify(manifest.sideEffects)}.`);
}

for (const subpath of EXPECTED_SUBPATHS) {
  if (!manifest.exports?.[subpath]) fail(`Missing expected export subpath "${subpath}".`);
}

for (const [subpath, mapping] of Object.entries(manifest.exports ?? {})) {
  if (subpath === "./package.json") continue;
  for (const condition of ["types", "default"]) {
    const target = mapping?.[condition];
    if (!target) {
      fail(`Export "${subpath}" has no "${condition}" condition.`);
      continue;
    }
    if (!existsSync(join(distDir, target)))
      fail(`Export "${subpath}" ${condition} points at a missing file: ${target}`);
  }
}

// Every framework peer must be optional, or installing one adapter drags the other in.
for (const [name] of Object.entries(manifest.peerDependencies ?? {})) {
  if (manifest.peerDependenciesMeta?.[name]?.optional !== true) {
    fail(`Peer dependency "${name}" is not optional in peerDependenciesMeta.`);
  }
}

// 2. Publishability, against the REAL tarball.
//
// Pattern-matching `files` is only an approximation of what npm ships: a
// `files` entry can match a glob that no emitted file satisfies, and `files`
// alone does not account for `.npmignore`. `npm pack --dry-run --json` answers
// the actual question — which paths end up in the tarball — so every `exports`
// condition and every root field is checked against that list.
const referencedTargets = new Map();
for (const [subpath, mapping] of Object.entries(manifest.exports ?? {})) {
  for (const [condition, target] of Object.entries(mapping ?? {})) {
    if (typeof target === "string") {
      referencedTargets.set(relative(".", target).replace(/^\.\//, ""), `exports["${subpath}"].${condition}`);
    }
  }
}
for (const field of ["module", "typings", "main"]) {
  if (typeof manifest[field] === "string") referencedTargets.set(manifest[field], field);
}

let packedPaths = null;
try {
  const packed = JSON.parse(
    execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
      cwd: distDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"]
    })
  );
  packedPaths = new Set((packed[0]?.files ?? []).map((file) => file.path));
} catch (error) {
  fail(`Could not produce a tarball listing with "npm pack --dry-run": ${error.message.split("\n")[0]}`);
}

if (packedPaths) {
  for (const [target, source] of referencedTargets) {
    if (target === "package.json") continue;
    if (!packedPaths.has(target)) {
      fail(`"${target}" is referenced by ${source} but is NOT in the packed tarball.`);
    }
  }

  // The inverse matters too: a declaration the manifest advertises must be the
  // one that ships, so a stale `types/` entry cannot hide behind a same-named
  // file elsewhere in the tarball.
  const shippedDeclarations = [...packedPaths].filter((path) => path.endsWith(".d.ts"));
  if (shippedDeclarations.length === 0) fail("The tarball contains no .d.ts declarations at all.");

  const declaredInManifest = [...referencedTargets.keys()].filter((target) => target.endsWith(".d.ts"));
  for (const declaration of declaredInManifest) {
    if (!shippedDeclarations.includes(declaration)) {
      fail(`Declaration "${declaration}" is advertised but not shipped; shipped: ${shippedDeclarations.join(", ")}`);
    }
  }
}

// 3. Framework isolation, by reading the actual bundle imports.
const bundleFor = (subpath) => {
  const target = manifest.exports?.[subpath]?.default;
  return target ? join(distDir, target) : null;
};

const ENTRIES = [
  ["core", "."],
  ["core", "./core"],
  ["angular", "./angular"],
  ["react", "./react"]
];

for (const [kind, subpath] of ENTRIES) {
  const bundle = bundleFor(subpath);
  if (!bundle || !existsSync(bundle)) continue;
  const source = readFileSync(bundle, "utf8");

  const specifiers = [...source.matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/g)].map((m) => m[1]);

  for (const specifier of specifiers) {
    if (specifier.startsWith("node:")) continue;
    const isSelf = specifier === "@1inch/widgets" || specifier.startsWith("@1inch/widgets/");
    if (isSelf) continue;

    const allowed = ALLOWED_FRAMEWORKS[kind].some((prefix) => specifier.startsWith(prefix));
    if (!allowed) {
      fail(`Entry "${subpath}" (${kind}) imports "${specifier}", which is not allowed for a ${kind} bundle.`);
    }
  }

  for (const marker of CATALOG_MARKERS) {
    if (source.includes(marker)) fail(`Entry "${subpath}" contains the catalog marker "${marker}".`);
  }
}

// A declaration file is part of the entry point too.
for (const mapping of Object.values(manifest.exports ?? {})) {
  const types = mapping?.types;
  if (!types) continue;
  const declarations = join(distDir, types);
  if (!existsSync(declarations)) continue;
  const content = readFileSync(declarations, "utf8");
  for (const marker of CATALOG_MARKERS) {
    if (content.includes(marker)) fail(`Declaration ${types} contains the catalog marker "${marker}".`);
  }
}

// A sourcemap is published too.
for (const file of walk(distDir)) {
  if (!file.endsWith(".map")) continue;
  const content = readFileSync(file, "utf8");
  for (const marker of CATALOG_MARKERS) {
    if (content.includes(marker)) fail(`Sourcemap ${file} contains the catalog marker "${marker}".`);
  }
}

// 4. Nothing internal reaches a public reader.
//
// Residual on purpose. This repository is public, so the old monorepo list
// (private hosts, tooling names, test-key prefixes) is not a control here.
// What still must not ship is a staging host or an internal ticket key.
//
// Public-by-design hosts are NOT listed, and must not be added: `api.1inch.com`,
// `api.business.1inch.com` and `widget.business.1inch.com` are the product
// endpoints a consumer is told to call. The public repository URL is not
// listed either. Only the `-staging` variants of a 1inch host are denied.
const DENY_LIST = [
  { label: "staging host", pattern: /[a-z0-9-]*staging[a-z0-9.-]*\.1inch\./i },
  { label: "ticket key", pattern: /\b(?:DPA2|DOPS|ITSM|KM|BI|WL)-\d{1,5}\b/ }
];

/** Matches a packed file's text against one deny-list entry. */
function denyMatches(text, pattern) {
  // A string entry is a literal host or token; matched case-insensitively so
  // `Grafana` or `LOCALHOST` in a comment cannot slip past.
  const source = typeof pattern === "string" ? pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : pattern.source;
  const found = text.match(new RegExp(source, "gi"));
  return found ? found[0] : null;
}

if (packedPaths) {
  // A sourcemap is not a leak on its own, but it embeds `sourcesContent` — the
  // full original source of every module, comments included — so it publishes
  // far more than the bundle does for no consumer benefit. `files` excludes
  // them; this asserts the exclusion still holds.
  const shippedMaps = [...packedPaths].filter((path) => path.endsWith(".map"));
  if (shippedMaps.length > 0) {
    fail(`The tarball ships sourcemaps (${shippedMaps.join(", ")}); exclude them in "files".`);
  }

  for (const packedPath of packedPaths) {
    const source = join(distDir, packedPath);
    if (!existsSync(source)) continue;
    const text = readFileSync(source, "utf8");
    for (const { label, pattern } of DENY_LIST) {
      const hit = denyMatches(text, pattern);
      if (hit) fail(`"${packedPath}" contains internal ${label}: ${JSON.stringify(hit)}`);
    }
  }
}

if (failures.length > 0) {
  console.error("Package verification failed:");
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}

console.log("Package verification passed:");
for (const subpath of EXPECTED_SUBPATHS) console.log(`  ${subpath}`);
for (const [kind, subpath] of ENTRIES) console.log(`  ${subpath} imports only ${kind} dependencies`);
console.log(`  every manifest target is present in the packed tarball (${referencedTargets.size} targets)`);
console.log("  no scope-catalog content in any entry point, declaration or sourcemap");
