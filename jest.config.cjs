/** @type {import('jest').Config} */
module.exports = {
  displayName: "widgets",
  testEnvironment: "jsdom",
  testMatch: [
    "<rootDir>/core/src/**/*.spec.ts",
    "<rootDir>/core/src/**/*.test.ts",
    "<rootDir>/angular/src/**/*.spec.ts",
    "<rootDir>/angular/src/**/*.test.ts",
    "<rootDir>/react/src/**/*.spec.ts",
    "<rootDir>/react/src/**/*.test.ts",
    "<rootDir>/react/src/**/*.spec.tsx",
    "<rootDir>/react/src/**/*.test.tsx"
  ],
  setupFiles: ["<rootDir>/jest-fetch-polyfill.cjs"],
  setupFilesAfterEnv: ["<rootDir>/test-setup.ts"],
  coverageDirectory: "<rootDir>/coverage",
  moduleNameMapper: {
    "^@1inch/widgets$": "<rootDir>/core/src/index.ts",
    "^@1inch/widgets/core$": "<rootDir>/core/src/index.ts",
    "^@1inch/widgets/angular$": "<rootDir>/angular/src/index.ts",
    "^@1inch/widgets/react$": "<rootDir>/react/src/index.ts"
  },
  transform: {
    // `.tsx` first: a React tree is plain TypeScript with JSX and must not go
    // through the Angular compiler. The `.ts` pattern would otherwise claim it.
    "^.+\\.tsx$": ["ts-jest", { tsconfig: "<rootDir>/tsconfig.spec.json" }],
    "^.+\\.(ts|mjs|js|html)$": [
      "jest-preset-angular",
      {
        tsconfig: "<rootDir>/tsconfig.spec.json",
        stringifyContentPathRegex: "\\.(html|svg)$"
      }
    ]
  },
  transformIgnorePatterns: ["node_modules/(?!.*\\.mjs$)"],
  moduleFileExtensions: ["ts", "tsx", "js", "mjs", "html"],
  snapshotSerializers: [
    "jest-preset-angular/build/serializers/no-ng-attributes",
    "jest-preset-angular/build/serializers/ng-snapshot",
    "jest-preset-angular/build/serializers/html-comment"
  ]
};
