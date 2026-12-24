# MD View 0.0.18 local acceptance build (not released)

Original PR #1 head: bef03bb8049cb6513ea419954a848639129a0799, fengweiyu.
Run:
```sh
npm ci --ignore-scripts
npm run bundle
npx playwright install chromium
npm test
npm audit --omit=dev
npm audit
```
Alternatively set CHROMIUM_PATH to an installed compatible Chromium executable.
The default test command compiles/lints, runs security unit tests, actual extension handlers against a mocked VS Code API, and real Chromium Webview/diagram regression tests.
Package using `npx --yes @vscode/vsce package --no-dependencies`. Do not publish.
Actual VS Code/Cursor desktop, macOS AppKit/Windows clipboard, and VS Code 1.70 integration are not exercised by these tests.
