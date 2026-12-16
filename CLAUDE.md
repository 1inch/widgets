# @1inch/widgets

`README.md` is published (`files` lists it). It describes how to consume the
package. Layout and release notes live here.

## Layout

```
core/      framework-agnostic: protocol, fetch, URL building, request shaping, types
angular/   Angular adapter: provideWidgetBridge, the manager service, the HTTP interceptor
react/     React adapter: provider + hooks
build/     verify-package.mjs — publish gate
tools/     release version bump and changelog formatting
```

`core` is the ng-packagr primary entry point, so a bare `import "@1inch/widgets"`
resolves to it. A new adapter is a sibling folder with its own `ng-package.json`.

## Scripts

| Script  | What it does                                                                 |
| :------ | :--------------------------------------------------------------------------- |
| `build` | ng-packagr, then `verify-package.mjs`. The build fails when the gate fails. |
| `test`  | Jest for the package, plus the release-version unit tests.                  |
| `lint`  | ESLint.                                                                      |

## Publish gate

`build/verify-package.mjs` checks the packed tarball, not the dist directory:

- expected export subpaths, `sideEffects: false`, every peer optional
- every `exports` condition and root field is inside `npm pack --dry-run`
- `.d.ts` files are present and match the manifest
- core imports no framework, react imports no Angular, angular imports no React
- no `.map` file in the tarball
- no staging host and no internal ticket key

`api.1inch.com`, `api.business.1inch.com` and `widget.business.1inch.com` are
public and are not denied.

## Release

`.github/workflows/release.yml` runs on `ubuntu-latest` and publishes with npm
trusted publishing. `package.json` is `0.1.0` until that version is published by
hand. The job then bumps from the commit message: `feat` is minor, a breaking
marker is major, anything else is patch. A version already on the registry is
skipped instead of failing the run.
