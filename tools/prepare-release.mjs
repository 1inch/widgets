import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const version = process.argv[2];
if (!/^\d+\.\d+\.\d+$/.test(version ?? "")) {
  console.error("usage: node tools/prepare-release.mjs <x.y.z>");
  process.exit(1);
}

const pkgPath = "package.json";
const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
pkg.version = version;
writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);

const subject = execFileSync("git", ["log", "-1", "--format=%s"], { encoding: "utf8" }).trim();
const entry = `## ${version}\n\n- ${subject}\n`;
const changelogPath = "CHANGELOG.md";
const changelog = readFileSync(changelogPath, "utf8");
const next = changelog.startsWith("# Changelog\n")
  ? changelog.replace("# Changelog\n", `# Changelog\n\n${entry}`)
  : `# Changelog\n\n${entry}\n${changelog}`;
writeFileSync(changelogPath, next.endsWith("\n") ? next : `${next}\n`);

console.log(`Prepared @1inch/widgets@${version}`);
