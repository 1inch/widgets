import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

/**
 * The standing rule this project holds: a browser learns what its own session
 * may call and nothing more. The scope catalog, the route patterns, the
 * required plans and the internal-plan scope names belong to the backend. A
 * published package that reaches them hands every integrator the whole map.
 *
 * This guard fails when any source file in the package imports the catalog, the
 * session constants that carry it, or the `internal` plan name.
 *
 * It does not scan the built artefact: the build directory is not an input of
 * `test`, so reading it here would be non-deterministic. That check is the
 * `build` target's own `verify-package` step, which runs on every build.
 */

// This spec lives at core/src/lib, so three levels up is the package root.
const LIB_ROOT = join(__dirname, "..", "..", "..");
const SOURCE_ROOTS = ["core/src", "angular/src", "react/src"];

/** Modules that hold the catalog or the server-only plan rules. Never importable here. */
const FORBIDDEN_MODULES = [
  "widget-scopes.catalog.json",
  "gateway/widget-scopes",
  "widgetSession.constants",
  "public-mint-scopes.model",
  "libs/shares"
];

/** Strings that only appear in the catalog or in an internal-plan decision. */
const CATALOG_MARKERS = [
  "governingRule",
  "widgetTypeDefaults",
  "widgetOpScopes",
  "unscopedRoutes",
  "portalRoutes",
  "undocumented_t5",
  "session-default",
  "documented-apis"
];

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
}

function sourceFiles(): string[] {
  return SOURCE_ROOTS.flatMap((root) => walk(join(LIB_ROOT, root))).filter(
    (file) =>
      (file.endsWith(".ts") || file.endsWith(".tsx")) &&
      !file.endsWith(".spec.ts") &&
      !file.endsWith(".test.ts") &&
      !file.endsWith(".spec.tsx") &&
      !file.endsWith(".test.tsx")
  );
}

function importSpecifiers(source: string): string[] {
  const specifiers: string[] = [];
  const pattern = /(?:from|import)\s*\(?\s*["']([^"']+)["']/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(source)) !== null) {
    if (match[1] !== undefined) specifiers.push(match[1]);
  }
  return specifiers;
}

describe("published package boundary", () => {
  it("finds the package sources, so an empty walk cannot pass silently", () => {
    expect(sourceFiles().length).toBeGreaterThan(5);
  });

  it.each(sourceFiles().map((file) => [relative(LIB_ROOT, file).split(sep).join("/"), file]))(
    "%s imports nothing from the scope catalog",
    (_name, file) => {
      const source = readFileSync(file, "utf8");
      for (const specifier of importSpecifiers(source)) {
        for (const forbidden of FORBIDDEN_MODULES) {
          expect(specifier).not.toContain(forbidden);
        }
      }
      // A catalog marker in a comment is still a copy of the taxonomy; a marker
      // in code is the defect. Neither belongs in a browser package.
      for (const marker of CATALOG_MARKERS) {
        expect(source).not.toContain(marker);
      }
    }
  );

  it("never names the internal plan, which is a backend-only decision", () => {
    for (const file of sourceFiles()) {
      const source = readFileSync(file, "utf8");
      expect(source).not.toMatch(/["'`]internal["'`]/);
    }
  });

  /**
   * The built artefact is verified by `pnpm build` (`build/verify-package.mjs`), not here.
   *
   * An earlier version of this file scanned `dist` and returned early when it
   * was absent. That passed with zero assertions on every CI
   * `test` run, because the test job never builds first, and it read whatever
   * stale `dist/` happened to be on disk, which is not an input of `test`, so a
   * cached result could be replayed. A check that can silently assert nothing
   * is worse than no check: it reads green.
   *
   * What can be asserted deterministically from source lives above. The
   * artefact check is a publish gate (`verify-package`), which fails loudly on
   * a real bundle.
   */
  it("delegates built-artefact scanning to the publish gate", () => {
    const verifyScript = join(LIB_ROOT, "build", "verify-package.mjs");
    expect(existsSync(verifyScript)).toBe(true);

    // The gate must actually look inside the shipped bundles, not only the manifest.
    const script = readFileSync(verifyScript, "utf8");
    expect(script).toContain("CATALOG_MARKERS");
    expect(script).toContain(".map");
  });
});
