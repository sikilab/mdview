# Security test build (not published)
Original PR #1 head: bef03bb8049cb6513ea419954a848639129a0799, fengweiyu.
Run `npm ci --ignore-scripts`, `npm run compile`, `npm run bundle`, and `npm run test:security`.
Browser integration: install Playwright in the testing environment (not shipped), install Chromium or set CHROMIUM_PATH, then `npm run test:browser`.
Package using `npx --yes @vscode/vsce package --no-dependencies`. No publish operation.
Browser tests mock the extension host; VS Code 1.70 / Cursor / Windows 7 and actual OS clipboard operations must be checked on the desktop.
