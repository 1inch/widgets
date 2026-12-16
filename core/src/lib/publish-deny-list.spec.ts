import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * The publish gate denies a staging host or an internal ticket key in the
 * packed tarball, and it refuses a sourcemap. These tests build a real dist
 * directory and run the real gate, because a unit test of the pattern list
 * would pass while the gate itself never ran.
 *
 * `api.1inch.com`, `api.business.1inch.com`, `widget.business.1inch.com` and
 * the public repository URL stay allowed.
 */

const VERIFY_SCRIPT = join(__dirname, "..", "..", "..", "build", "verify-package.mjs");

/** A minimal dist tree that satisfies every existing assertion in the gate. */
function writeFixture(root: string, extra: Record<string, string> = {}): void {
  mkdirSync(join(root, "fesm2022"), { recursive: true });
  mkdirSync(join(root, "types"), { recursive: true });

  for (const name of ["1inch-widgets", "1inch-widgets-angular", "1inch-widgets-react"]) {
    writeFileSync(join(root, "fesm2022", `${name}.mjs`), "export const x = 1;\n");
  }

  writeFileSync(
    join(root, "types", "1inch-widgets.d.ts"),
    "export declare const x = 1;\n" + (extra["1inch-widgets.d.ts"] ?? "")
  );
  writeFileSync(join(root, "types", "1inch-widgets-angular.d.ts"), "export declare const y = 1;\n");
  writeFileSync(join(root, "types", "1inch-widgets-react.d.ts"), "export declare const z = 1;\n");

  writeFileSync(
    join(root, "package.json"),
    JSON.stringify(
      {
        name: "@1inch/widgets",
        version: "0.1.0",
        sideEffects: false,
        peerDependencies: { react: "^19.0.0" },
        peerDependenciesMeta: { react: { optional: true } },
        files: ["fesm2022/", "types/", "*.d.ts", "package.json", "README.md"],
        exports: {
          "./package.json": { default: "./package.json" },
          ".": { types: "./types/1inch-widgets.d.ts", default: "./fesm2022/1inch-widgets.mjs" },
          "./core": { types: "./types/1inch-widgets.d.ts", default: "./fesm2022/1inch-widgets.mjs" },
          "./angular": {
            types: "./types/1inch-widgets-angular.d.ts",
            default: "./fesm2022/1inch-widgets-angular.mjs"
          },
          "./react": {
            types: "./types/1inch-widgets-react.d.ts",
            default: "./fesm2022/1inch-widgets-react.mjs"
          }
        },
        module: "fesm2022/1inch-widgets.mjs",
        typings: "types/1inch-widgets.d.ts",
        type: "module"
      },
      null,
      2
    )
  );

  writeFileSync(join(root, "README.md"), `# @1inch/widgets\n\n${extra["README.md"] ?? ""}\n`);
}

/** Runs the gate against a fixture, returning its exit code and output. */
function runGate(root: string): { code: number; output: string } {
  try {
    const output = execFileSync("node", [VERIFY_SCRIPT, root], { encoding: "utf8", stdio: "pipe" });
    return { code: 0, output };
  } catch (error) {
    const failure = error as { status?: number; stdout?: string; stderr?: string };
    return { code: failure.status ?? 1, output: `${failure.stdout ?? ""}${failure.stderr ?? ""}` };
  }
}

describe("publish gate: internal content", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "widget-verify-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("passes a package that carries only public product hosts and the repository URL", () => {
    writeFixture(dir, {
      "README.md":
        "Call https://api.1inch.com, https://api.business.1inch.com and https://widget.business.1inch.com. Source: https://github.com/1inch/widgets."
    });

    const { code, output } = runGate(dir);

    expect(output).toContain("Package verification passed");
    expect(code).toBe(0);
  });

  it("fails on a staging host", () => {
    writeFixture(dir, { "README.md": "https://widget.business-staging.1inch.com" });

    const { code, output } = runGate(dir);

    expect(code).toBe(1);
    expect(output).toContain("contains internal");
    expect(output.toLowerCase()).toContain("staging");
  });

  it("fails on a ticket key in a shipped declaration", () => {
    writeFixture(dir, { "1inch-widgets.d.ts": "// See DPA2-1234 for the rationale.\n" });

    const { code, output } = runGate(dir);

    expect(code).toBe(1);
    expect(output).toContain('contains internal ticket key: "DPA2-1234"');
  });

  it("fails when the tarball ships a sourcemap", () => {
    writeFixture(dir);
    writeFileSync(join(dir, "fesm2022", "1inch-widgets.mjs.map"), "{}\n");

    const { code, output } = runGate(dir);

    expect(code).toBe(1);
    expect(output).toContain("ships sourcemaps");
  });
});
