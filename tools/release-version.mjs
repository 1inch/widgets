import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

/**
 * Version bump for the release workflow.
 *
 * A breaking marker is major, `feat` is minor, everything else is patch.
 * `0.x` is not rewritten, so `feat` on 0.1.0 publishes 0.2.0.
 *
 * Major is only the first line `type!:` / `type(scope)!:`, or a
 * `BREAKING CHANGE:` / `BREAKING-CHANGE:` trailer at the start of a line.
 * A squash bullet that merely mentions the phrase stays a patch.
 */

export function specifierFromMessage(message) {
  const first = message.split(/\r?\n/, 1)[0] ?? "";
  if (/^[a-z]+(\([^)]*\))?!: /.test(first)) return "major";
  if (/^BREAKING[ -]CHANGE: /m.test(message)) return "major";
  if (/^feat(\(|:)/m.test(message)) return "minor";
  return "patch";
}

export function bump(version, specifier) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!match) throw new Error(`unsupported version ${version}`);
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (specifier === "major") return `${major + 1}.0.0`;
  if (specifier === "minor") return `${major}.${minor + 1}.0`;
  if (specifier === "patch") return `${major}.${minor}.${patch + 1}`;
  throw new Error(`unsupported specifier ${specifier}`);
}

function readStdin() {
  return new Promise((resolveStdin) => {
    if (process.stdin.isTTY) {
      resolveStdin("");
      return;
    }
    const chunks = [];
    process.stdin.on("data", (chunk) => chunks.push(chunk));
    process.stdin.on("end", () => resolveStdin(Buffer.concat(chunks).toString("utf8")));
  });
}

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (invokedDirectly) {
  const command = process.argv[2];
  if (command === "specifier") {
    const message = process.argv[3] ?? (await readStdin());
    process.stdout.write(specifierFromMessage(message));
  } else if (command === "bump") {
    const version = process.argv[3];
    const specifier = process.argv[4];
    if (!version || !specifier) {
      console.error("usage: node tools/release-version.mjs bump <version> <patch|minor|major>");
      process.exit(1);
    }
    process.stdout.write(bump(version, specifier));
  } else {
    console.error("usage: node tools/release-version.mjs specifier | bump <version> <specifier>");
    process.exit(1);
  }
}
