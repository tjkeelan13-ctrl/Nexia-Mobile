# Nexia Mobile

Nexia Mobile is a local compatibility project for running original mobile games on a modern iPhone. Cartoon Wars 1 is the first target.

## Current build

The launcher recognizes the Android 1.1.7 APK and legacy iOS packages, stores the active package locally, opens offline after its initial load, and exports a consolidated JSON diagnostic report. Original game execution remains in development. The save and touch interfaces are available to a compatibility backend.

Original game files are imported on the device. The repository, test fixtures, and deployment package contain project code and generated fixtures only. Diagnostic reports contain build and package version information and a bounded event list. They omit filenames, package data, hashes, saves, and host error messages.

## Development

Use Node.js 24 or newer.

```sh
npm ci
npm test
npx playwright install chromium
npm run test:browser
npm run build
```

Serve `dist/` over HTTPS or localhost to test the service worker. The browser tests serve it from a project subpath to exercise the same layout as GitHub Pages.

GitHub Actions runs the tests and publishes the allowlisted launcher output to Pages after a successful build. The repository must have **Settings → Pages → Source → GitHub Actions** enabled. A workflow run can also be started manually.

See [Original-engine compatibility](docs/original-engine.md) for package observations and release criteria.
