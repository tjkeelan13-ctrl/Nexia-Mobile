# Nexia Mobile

Nexia Mobile runs original mobile games locally on Apple ARM64 iPhones. The sole release target is Safari/WebKit on iOS 27.0.1 as a fullscreen landscape Home Screen web app. Cartoon Wars 1 is the first target. The [project requirements](AGENTS.md) define the first playable release.

## Current build

Nexia runs the original Cartoon Wars 1 iOS 1.1.4 engine through WebAssembly. Game setup can also retain Cartoon Wars 2 IPA and APK files alongside it. Cartoon Wars 2's Android 1.1.2 engine reaches JNI startup through the compatibility check. Its iOS executable is encrypted in the tested upload, and Cartoon Wars 2 gameplay is pending.

1. Open the site in Safari and choose **Add to Home Screen** with **Open as Web App** enabled.
2. Open Nexia from its icon and import the original IPA once in that app. Later launches reuse the local IPA and open the original title. Use the original **Continue** button to resume saved progression.
3. Tap the blank margin to the left of the game in landscape or above it in portrait to open **Device options**. That menu has save backups, recovery, diagnostics and game setup.

To move progress from Safari into the Home Screen app or to another device, export a `.nexiasave` backup. Import the same IPA there first, then select the backup in **Device options** and choose **Restore selected backup**. The backup contains save data only. iPhone storage can be removed by the operating system or by clearing website data.

Original game files are imported on the device. Project publications contain the compatibility runtime, Nexia launcher assets and synthetic test fixtures. Diagnostic reports contain build and package version information and a bounded event list. They omit filenames, package data, hashes, saves, and host error messages.

## Development

Use Node.js 24 or newer.

```sh
npm ci
npm test
npx playwright install webkit
NEXIA_BROWSER=webkit npm run test:browser
npm run build
```

Serve `dist/` over HTTPS or localhost to test the service worker. The browser tests use Playwright WebKit and serve the launcher from a project subpath to match GitHub Pages. Verify the Home Screen experience on a physical iPhone before release.

GitHub Actions runs the tests and publishes the allowlisted launcher output to Pages after a successful build. The repository must have **Settings → Pages → Source → GitHub Actions** enabled. A workflow run can also be started manually.

See [Original-engine compatibility](docs/original-engine.md) for package observations and release criteria.
