# Original-engine compatibility

Cartoon Wars 1's gameplay, difficulty, progression, rendering, audio, menus, and save format belong to the original executable. The launcher hands an imported package to a compatibility backend when one is available. It leaves the game's rules and media in the original package.

| Reference | Verified from the package | Role |
| --- | --- | --- |
| Android 1.1.7 | ZIP integrity passes, package ID is `com.gamevil.cartoonwars.one.global`, and the only native engine is a 32-bit ARM ELF in `lib/armeabi/libgameDSO.so`. The engine links against Android, logging, C and C++ libraries, and OpenGL ES 1 and 2. | Android behavior reference and fallback engine candidate. A browser backend needs ARM execution, Android/JNI services, and graphics and audio bridges. |
| iOS 1.1.4 | The complete archive passes ZIP integrity and begins with the exact bytes in the truncated upload. Its executable contains armv7 and armv7s slices. The package declares iOS 4.3. | First original iOS engine candidate. |
| iOS 1.0.3 and 1.0.6 | The archives pass ZIP integrity and use the same bundle identifier. They declare iOS 2.2.1 and iOS 3.0, respectively. | Baseline comparison if a compatibility issue depends on the iOS framework version. |

The original iOS executable links UIKit, Foundation, OpenGL ES, Core Audio, Audio Toolbox, AVFoundation, Core Graphics, Core Foundation, StoreKit, and supporting libraries. The [touchHLE compatibility database](https://appdb.touchhle.org/apps/1388) records an intro sound-service crash for Cartoon Wars 1.0.0 on an older desktop build. That report does not establish the status of 1.1.4. Upstream touchHLE targets desktop and Android, so a successful desktop reproduction would establish a baseline for engine behavior. A Safari backend still needs a browser-compatible CPU and platform implementation.

## Browser host contract

A runtime adapter provides an asynchronous `start({ canvas, packageFile, saves })` operation and returns a session with `touch(event)` and `close()`. The adapter reads the immutable input file locally, owns its rendering dimensions and game lifecycle, and sends opaque native save data to the host through `saves.commit(Uint8Array)`. The host namespaces saves by package contents and acknowledges commits after the storage transaction completes. Touch events use intrinsic canvas coordinates and retain distinct pointer IDs. The browser cache contains the launcher; runtime resources must be offline-capable before the game is advertised as playable offline.

## Feature-complete release gate

- Boot the original binary through the complete introductory sequence and original menus on the target iPhone.
- Compare the full set of original menus, difficulty choices, progression, graphics, music and effects against the same original version in its reference environment.
- Verify representative early, middle and late stages, including victory, loss, retries and original progression persistence after closing the app.
- Verify touch mapping, simultaneous touches, interruption and relaunch, game audio, and offline relaunch and play in airplane mode.
- Export one diagnostic report per session that identifies the build and relevant failures without exposing private data.
