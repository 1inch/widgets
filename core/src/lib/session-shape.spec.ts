import type { WidgetBridgeSessionPow } from "./widget-bridge-session";

/**
 * The proof the iframe asks the session hook to solve.
 *
 * The backend validates the same three fields (`epoch`, `nonce`, `difficulty`).
 * This package cannot import that type: ng-packagr pins each entry point's
 * `rootDir` to its own source directory, so a type-only import from outside
 * the package fails the build. The shape is locked here instead.
 */
type SessionPowSubmission = {
  epoch: number;
  nonce: string;
  difficulty: number;
};

const submission: SessionPowSubmission = { epoch: 1, nonce: "1", difficulty: 11 };
const bridgeShape: WidgetBridgeSessionPow = submission;
const backAgain: SessionPowSubmission = bridgeShape;

describe("session proof shape", () => {
  it("accepts the submission shape in both directions", () => {
    expect(bridgeShape).toEqual(submission);
    expect(backAgain).toEqual(submission);
  });

  it("keeps the fields the backend validates, at the same types", () => {
    expect(Object.keys(submission).sort()).toEqual(["difficulty", "epoch", "nonce"]);
    expect(typeof bridgeShape.epoch).toBe("number");
    expect(typeof bridgeShape.nonce).toBe("string");
    expect(typeof bridgeShape.difficulty).toBe("number");
  });
});
