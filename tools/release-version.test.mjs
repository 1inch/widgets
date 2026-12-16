import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { bump, specifierFromMessage } from "./release-version.mjs";

describe("specifierFromMessage", () => {
  it("treats feat as minor and everything else as patch", () => {
    assert.equal(specifierFromMessage("feat: add a vue adapter\n"), "minor");
    assert.equal(specifierFromMessage("feat(widgets): add a vue adapter\n"), "minor");
    assert.equal(specifierFromMessage("fix: close the bridge on disable\n"), "patch");
    assert.equal(specifierFromMessage("chore: refresh the lockfile\n"), "patch");
  });

  it("takes major only from an anchored breaking marker", () => {
    assert.equal(specifierFromMessage("feat!: drop the session hook\n"), "major");
    assert.equal(specifierFromMessage("fix(widgets)!: drop the session hook\n"), "major");
    assert.equal(specifierFromMessage("fix: tidy\n\nBREAKING CHANGE: the hook is gone\n"), "major");
    assert.equal(specifierFromMessage("fix: tidy\n\nBREAKING-CHANGE: the hook is gone\n"), "major");
  });

  it("does not treat a squash bullet that mentions breaking as major", () => {
    const message = ["fix: tidy the readme", "", "- note the BREAKING CHANGE wording in review"].join("\n");
    assert.equal(specifierFromMessage(message), "patch");
  });
});

describe("bump", () => {
  it("moves 0.1.0 to 0.1.1, 0.2.0 or 1.0.0", () => {
    assert.equal(bump("0.1.0", "patch"), "0.1.1");
    assert.equal(bump("0.1.0", "minor"), "0.2.0");
    assert.equal(bump("0.1.0", "major"), "1.0.0");
  });

  it("rejects a version the release job cannot publish", () => {
    assert.throws(() => bump("0.1.0-rc.1", "patch"), /unsupported version/);
  });
});
