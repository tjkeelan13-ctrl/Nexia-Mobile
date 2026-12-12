# Original-engine compatibility

Cartoon Wars 1's gameplay, difficulty, progression, rendering, audio, menus, and save format belong to the original executable. The launcher hands an imported package to a compatibility backend when one is available. It leaves the game's rules and media in the original package.

| Reference | Verified from the package | Role |
| --- | --- | --- |
| Android 1.1.7 | ZIP integrity passes, package ID is `com.gamevil.cartoonwars.one.global`, and the only native engine is a 32-bit ARM ELF in `lib/armeabi/libgameDSO.so`. The engine links against Android, logging, C and C++ libraries, and OpenGL ES 1 and 2. | Local source of original game files and an alternate engine for iPhone. |
| iOS 1.1.4 | The complete archive passes ZIP integrity and begins with the exact bytes in the truncated upload. Its executable contains armv7 and armv7s slices. The package declares iOS 4.3. | First original iOS engine candidate. |
| iOS 1.0.3 and 1.0.6 | The archives pass ZIP integrity and use the same bundle identifier. They declare iOS 2.2.1 and iOS 3.0, respectively. | Baseline comparison if a compatibility issue depends on the iOS framework version. |

The original iOS executable links UIKit, Foundation, OpenGL ES, Core Audio, Audio Toolbox, AVFoundation, Core Graphics, Core Foundation, StoreKit, and supporting libraries. The implementation target is Safari/WebKit on iOS 27.0.1 on Apple ARM64 iPhone hardware. The existing desktop emulator serves automated development tests.

## Desktop engine baseline

Unmodified touchHLE v0.3.0 on Linux starts the recovered 1.1.4 executable and initializes its graphics context, then crashes when the executable reads its unresolved `__stack_chk_guard` symbol. The [touchHLE compatibility patch](touchhle-v0.3.0.patch) supplies a randomized 32-bit guest guard and stops execution on a failed stack check. It also enables Microsoft ADPCM WAV decoding already provided by Symphonia. The original game package stays intact.

The patched emulator rendered the original intro and 1.1.4 main menu. Automated desktop input selected **Continue**, reached the **Stage 1** menu, and opened the original battle tutorial. A synthetic Microsoft ADPCM WAV test verifies the decoded PCM samples, and the emulator no longer reported the affected original WAV as undecodable during startup. The startup check used a null audio output driver, so audible playback and mixing still require a device test. Linux used Mesa software OpenGL through SDL's offscreen window driver.

Selecting **New Game** with a fresh emulator sandbox reached the original overwrite confirmation. The current `UIAlertView` implementation logs the prompt and its `show` method leaves the game waiting for a button selection. A compatible alert implementation needs to show the original buttons and dispatch the selected button index to the original delegate.

Apply the patch to touchHLE v0.3.0 (commit `8eb3418b3343bc1e3d1a330b55cb1d708a015721`) in a separate checkout. The patch is an external emulator change and is covered by its source files' MPL 2.0 license.

```sh
git apply /path/to/Nexia-Mobile/docs/touchhle-v0.3.0.patch
cargo test --release --locked --lib decodes_microsoft_adpcm_wav
cargo build --release --locked
./target/release/touchHLE /private/path/to/Cartoon-Wars.ipa
```

## iPhone engine startup

[Hardware test 001](iphone-test-001.md) confirmed APK import and launcher diagnostics. [Hardware test 002](iphone-test-002.md) confirmed IPA import. [Hardware test 003](iphone-test-003.md) confirmed the original iOS engine reached graphics context creation in the iPhone worker on build `2d1ef4d74c5c`.

The [WebAssembly startup check](../probes/browser-cpu/README.md) runs the original iOS engine first. The 1.1.4 executable advanced through 1,820 rebases, 395 bindings, and autorelease-pool creation to `UIApplicationMain`. The compatibility layer reads the package's main UIKit archive, resolves its Objective-C classes, and dispatches into the original game view's initializer.

Automated WebKit execution of the original iOS 1.1.4 IPA now completes all five Mach-O constructors and the original UIKit launch delegate, then enters the timer-driven game loop. Calling the original allocation method during UIKit archive loading connects the game view to its renderer. An extended automated run presented 421 frames and uploaded 193 textures. Pixel readback verified rendered game artwork. All 26 bundled WAV files decoded locally, including Microsoft ADPCM with a short final block. The startup check records audio requests while muted.

Automated fixtures verify textured drawing and framebuffer presentation, ARM and Thumb fault reporting, UIKit alerts and separate touch contacts, Web Audio mixing, and native file writes through the save adapter. In the automated WebKit build, Play drives a continuous original iOS game session with a landscape canvas and the original menu and confirmation actions. The startup worker remains available for packages outside the playable path.

The fallback APK loader applied 39,894 relocations to the original 1.1.7 ELF image, completed all 64 native initializers, and returned JNI 1.4 from `JNI_OnLoad`. ARM Linux compare-and-exchange and the initial single-threaded Bionic runtime services let the native constructors run. Java activity startup, rendering and gameplay remain pending on the APK path.

## Cartoon Wars 2 compatibility

The iOS runtime supports the original unencrypted `CW2` bundle, build `111`, using its ARMv7 executable. The armv7 linker applies 1,949 rebases and 408 bindings, runs all five constructors, and initializes the original UIKit view. Encrypted copies remain gated on import.

The first device trace stopped in the byte-at-a-time animation loader. The asynchronous host-call budget accommodates the original animation table while letting the browser yield during startup. The Objective-C bridge caches stable selector and method lookups, implements the string comparison used in startup, and retains the original block captures across deferred main-queue callbacks. Offline Game Center authentication reports the unauthenticated state to the original code. The library uses the app's ordinary local game flow in that state.

The WAV decoder covers PCM, Microsoft ADPCM and GSM WAV49. A generated WAV49 fixture matches reference PCM sample-for-sample. All 73 original WAV effects from build `111` decode using the rates recorded in the game files.

The uploaded Android 1.1.2 archive supplies an ARM32 `libgameDSO.so`. The WebAssembly compatibility check applied 39,693 relocations, ran all 74 native initializers, and received JNI 1.4 from `JNI_OnLoad`. The original app still needs its Java-side initialization, Android asset services and graphics context before gameplay can be verified. The startup check stops at JNI and does not enable Play.

Game setup holds one local package per title and format, so importing the second game keeps the first game's IPA and save slot. The active selection survives offline reloads. Each save and backup remains tied to the exact package fingerprint. Neither uploaded archive is included in deployments.

The build's **Check engine startup** button runs the local package in a WebAssembly worker and adds the result to diagnostic exports. A live session also records its runtime outcome. The report includes the engine phase, missing call, faulting instruction and address when available, and graphics and audio counters. Exports use a fixed set of fields and exclude original package contents, local file paths, raw exception text, and saves.

## Browser host contract

A runtime adapter provides an asynchronous `start` operation and returns a session with `touch(event)` and `close()`. The iOS adapter accepts the supported Cartoon Wars 1 and Cartoon Wars 2 IPAs, reads them locally, renders to a safe-area landscape canvas, and routes native sound to Web Audio. The landscape game retains its 480 × 320 proportions. The drawable scales to the available area and renders at up to 1440 × 960 while guest sizing and touch mapping use the original framebuffer coordinates. The host namespaces opaque save bytes by package contents and acknowledges commits after IndexedDB transactions complete. Page visibility and lifecycle events pause and resume the engine and audio, and the service worker caches the launcher and runtime for offline relaunch.

The game surface suppresses WebKit selection, context callouts and browser zoom gestures while forwarding touch events to the engine. The scrolling battle tiles carry wrapped edge pixels in the unused texture padding, so linear filtering at a join samples the original artwork on both sides. This removes the vertical seam seen during automated WebKit camera scrolling.

The iOS run loop delivers queued touches before the next timer callback and yields to WebKit when a callback runs long. Cartoon Wars 1 advances its simulation by the original timer interval when WebKit misses a frame during a pause or stall. In WebKit, resuming after a multi-second pause or a 600 ms browser stall advanced the engine clock by about 59 ms.

The bridge releases temporary date objects and touch arrays at run-loop boundaries. Before the fix, both kinds of objects accumulated across frames and taps. An accelerated exhaustion test reproduced the missing-service stop from the long Cartoon Wars 1 session. A 70,000-cycle regression test now checks that the temporary objects reuse guest heap space. Diagnostic exports identify guest object heap exhaustion and include allocation size and object counts.

When WebKit waits for a gesture before allowing sound, the original game can reach its title screen silently. On the first permitted playback, the audio bridge skips expired effects and starts music at its current position. An iPhone-profile WebKit test with a simulated activation restriction reached the original title silently and played the title music on the first tap.

The text bridge measures and draws the font requested by the original engine using shared line layout, alignment, and clipping. It preserves glyph coverage when transferring grayscale and alpha-only bitmaps. Existing artwork textures come from the imported package. The original Ranking request can hand off its link after a user confirmation. The Store menu uses the browser's unavailable-payment capability, with StoreKit failures delivered to the guest.

## Automated gameplay verification

Tests using the original 1.1.4 IPA drove the same Play button and game surface as the iPhone PWA. They verified the original New Game confirmation, Stage 1 tutorial, combat with units and the castle bow, mana use, earned gold, and Stage 1 victory. Further input reached Stage 2 and purchased a Warrior upgrade with earned gold. The original Save Game confirmation, offline relaunch, and original Continue action restored Stage 2 and the upgraded Warrior from IndexedDB. WebKit played the original logo sound and started the prepared music buffer by the first title frame.

The original-package visual review covered the title, settings, stage selection, upgrades, help and tutorial, battle HUD, pause, victory, defeat, and Store. The first battle reached defeat by letting the opponent win during normal play. Browser fixtures check asymmetric safe areas in both landscape directions, scaled touch alignment, glyph coverage, high-density drawable presentation, and game-session lifecycle events. Physical iPhone rendering and later stages remain pending verification.

For Cartoon Wars 2, iPhone-profile WebKit drove the original New Game confirmation, story, hero purchase and equip actions, Act I map and first battle. Touchscreen automation spawned units, operated the castle bow and viewed the opposing army. In-game sound was measured through Web Audio. Full campaign completion and physical-device gameplay remain unverified.

Cartoon Wars Blade uses the original iOS 1.0.1 executable and assets supplied by a local IPA. The original title, opening story, Stage 001 menu, tutorial, battle, defeat screen, and Stage Clear rewards ran in iPhone-profile WebKit. The test cleared Stage 001 with the original controls, earned 120 gold and one crystal, and entered the Stage 002 battle after an offline restart from the native save. The game uses a 2× UIKit drawable and the host still maps input in UIKit points. The original sound files play through Web Audio. Obsolete analytics and remote services use offline framework responses and have no access to the host clipboard or network interfaces. Physical iPhone gameplay remains unverified.

To run the gameplay suite locally after compiling the CPU module, supply the path to the compiled module and each available private IPA:

```sh
NEXIA_BROWSER=webkit NEXIA_ENGINE_WASM_FILE=/private/path/runtime.wasm \
  NEXIA_TEST_IPA=/private/path/Cartoon-Wars.ipa \
  NEXIA_TEST_CW2_IPA=/private/path/Cartoon-Wars-2.ipa \
  NEXIA_TEST_BLADE_IPA=/private/path/Cartoon-Wars-Blade.ipa npm run test:gameplay
```

## Infinity Blade I compatibility

The launcher recognizes the Infinity Blade I bundle identifier and accepts its IPA up to 1 GiB. Large archives are stored in the browser's private file system, linked to IndexedDB metadata by the same SHA-256 package ID used for smaller archives. A private test of v1.4.3 build 7982.136 imported the full 593,961,856-byte IPA and reopened it offline in a persistent iPhone-profile WebKit context.

The iPhone diagnostic from build `1e5b1f598e73` confirmed IPA import and recorded a 64 KiB `mmap` request during initializer seven. In a private iPhone-profile WebKit run with the same IPA, the updated bridge completes all 64 initializers, runs the original UIKit launch delegate and game thread, initializes OpenGL ES 2, and reads the original Unreal startup packages and shader cache. The browser tests exercise GLES2 shader drawing and framebuffer presentation with synthetic inputs.

Infinity Blade I uses a landscape UIKit view of 512 × 288 points. The fixed medium profile requests a 1.5× drawable in both Unreal and EAGL, giving 768 × 432 pixels. The 16:9 canvas fits inside the iPhone safe area and the engine receives touch coordinates in UIKit points. The launcher adjusts an in-memory copy of the iPhone 4S settings to use detail level 1 with dynamic shadows, light shafts and multisample anti-aliasing disabled. It preserves the original texture filtering and particle settings. The stored package stays intact. Nexia caps frame smoothing at 30 FPS and keeps graphics quality fixed when frames run long.

On the first import of a large IPA, the launcher computes its SHA-256 identifier while writing the file in 1 MiB chunks. Later imports for the same game check for an existing copy first. Large Unreal archives still pass the ZIP length and checksum checks before use. Nexia shares one 2 MiB read buffer across these archives for overlapping requests and uses a 64 KiB buffer per open file for small fields. This needs no extra persistent copy.

Tap the blank margin beside or above the game to open **Device options**. After at least one second of play, it shows the average FPS, sample duration and render resolution for the current session. The sample covers up to the latest 300 intervals between frames presented by the game. It excludes the intro movie, time in Device options and time spent in the background.

The `game-frame-timing` diagnostics event includes the build, render dimensions, number of intervals, active duration, average FPS, median frame time and 95th-percentile frame time. WebGL 2 samples also include average draw count, time spent in the resolve and presentation calls, and the number of frames submitted in batches. These timings measure host calls and can include waits for earlier work.

Infinity Blade launches automatically after import. Nexia requests game audio during the original file-picker tap. The 66-second movie tries audible playback first. If WebKit denies video audio and the game already has an active audio context, Nexia plays the original embedded AAC track on the game mixer in sync with the movie. If both paths are blocked, playback continues muted.

Tap anywhere in the movie or its black margins to turn on sound at the current position. If sound is already playing, a tap skips the movie once Unreal has presented its first frame. An early tap never queues a skip. If WebKit still denies sound after a tap, another tap can skip when ready. Leaving the movie alone lets it finish normally. The runtime invokes the original Start control when the movie finishes or is skipped and the control is visible. If a blob stalls or fails to decode, the media bridge retries with the same bytes and reports a native playback failure if recovery fails.

The launcher requests a screen wake lock while Infinity Blade is starting in the foreground. After 20 seconds of startup, it shows the build and a diagnostic export on the splash. The report records whether the original intro played or failed and whether the engine presented a frame. The splash controls hide during normal video playback and once the engine presents a frame. The same 1.4.3 IPA reached the original engine after an offline Home Screen relaunch in iPhone-profile WebKit with playback allowed and with both autoplay attempts denied.

The ARM interpreter reuses validated memory mappings, fetches adjacent Thumb instruction halves together and processes consecutive ARM register transfers in one memory access when the entire range is mapped. Common byte and wide string functions, including bounded string copies and byte comparisons, run inside WebAssembly during package loading. Split mappings and unusual encodings use the original host handlers. ZIP checksums are verified four bytes at a time, including a final short block. Devices without native PVRTC support decode textures directly to RGBA in WebAssembly. A test compares both PVRTC bit rates with the reference decoder.

WebGL 2 reuses the guest's buffer bindings between draws and checks for graphics errors at resolve and presentation. If those calls take at least 4 ms combined for three consecutive frames with at least 32 draws each, Nexia submits work every 32 draws, up to eight times per frame. After 60 consecutive frames at or below 1 ms, it returns to normal submission. This changes when commands reach the GPU and preserves draw order and resolution.

The game syncs each 4 KiB block when replacing its Bloodline. The host keeps the new bytes on the open descriptor until the game closes it, then commits the complete file and settings to local IndexedDB. An interrupted write leaves the previous checkpoint in place. Settings changes alone do not count as progress. **Device options** reports whether a Bloodline is present and can export a local backup. The launcher records checkpoint load and save events without file contents. Use the same Home Screen installation and the same IPA for each session. Export a backup before deleting site data or changing installations.

The local gameplay test imports the package offline and checks that the original intro leads into the opening encounter automatically. It requires an H.264/AAC-capable WebKit build and the local Infinity Blade I v1.4.3 IPA. Browser fixtures also check the automatic launch, the original Start control, and intro recovery when media playback is blocked or stalls.

```sh
NEXIA_BROWSER=webkit NEXIA_ENGINE_WASM_FILE=/private/path/runtime.wasm \
  NEXIA_TEST_INFINITY_BLADE_IPA=/private/path/Infinity-Blade.ipa npm run test:gameplay
```

The opening combat tutorial registered shield blocks and a damaging sword swipe in iPhone-profile WebKit. The original defeat sequence led to **Start Bloodline** and wrote the game's native `SwordSave.bin`. The original engine read that checkpoint on an offline relaunch, loaded the castle gate, and registered both dodge directions and a damaging sword swipe in the first Bloodline fight. Unreal can retain level archives and mappings during scene transitions, so Infinity Blade uses separate disk staging and guest-memory limits.

The 1024 × 576 WebKit test created a Bloodline and returned to the castle after closing the browser and opening it again. At 768 × 432, offline WebKit tests verified the complete intro with audio enabled, progression through the shield tutorial into the next scene, loading the existing Bloodline at the castle and exporting 300 frame intervals. The physical iPhone measurements so far used reduced settings at 480 × 320. Medium frame times and later Bloodlines still need on-device testing.

## Feature-complete release gate

- Boot the original binary through the complete introductory sequence and original menus in the fullscreen landscape Home Screen app on a physical ARM64 iPhone running iOS 27.0.1. Verify both landscape directions, safe areas, and rotation during play.
- Compare the full set of original menus, difficulty choices, progression, graphics, music and effects against the same original version in its reference environment.
- Verify representative early, middle and late stages, including victory, loss, retries and original progression persistence after closing the app.
- Verify responsive touch mapping, simultaneous touches, interruption and relaunch, original game audio, and offline relaunch and play in airplane mode. Measure memory on the target device during loading, long sessions, and repeated reloads.
- Export one diagnostic report per session that identifies the build and relevant failures without exposing private data.
