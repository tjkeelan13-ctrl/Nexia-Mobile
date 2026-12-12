# Browser ARM CPU proof of concept

This probe executes ARM and Thumb instructions in WebAssembly. It maps a validated ARM32 Mach-O image from a local IPA, initializes its ARM thread state, and runs with an instruction budget and a 12 MiB mapped-memory cap. Automated tests construct their own executables and archives and check mapping, entry execution, the supervisor-call handoff, and rejected archive data.

The upstream CPU core uses native memory mappings and takes a concrete native memory type. The attached MPL 2.0 patch excludes native mappings from the WebAssembly build and lets the CPU accept its existing guest memory interface. Game-specific interpreter options remain disabled.

From this directory, using Rust and Node.js 24 or newer:

```sh
rustup target add wasm32-unknown-unknown
git clone https://github.com/moleworld-dev/touchhle-arm-interpreter.git vendor/touchhle-arm-interpreter
git -C vendor/touchhle-arm-interpreter checkout c3df30cc84f64c618f0fef234b1792c8d2bafa8a
git -C vendor/touchhle-arm-interpreter apply ../../interpreter.patch
cargo test --release --locked
cargo build --release --locked --target wasm32-unknown-unknown
node verify.mjs
```

Use `node verify.mjs --ipa /private/path/to/Cartoon-Wars.ipa` or `node verify.mjs --apk /private/path/to/Cartoon-Wars.apk` to check the respective original engine locally. The iOS path links the Mach-O image through its compressed dyld fixups, dispatches Objective-C methods, and loads the main UIKit archive from the bundle. The EAGL bridge requires a browser WebGL context. The APK fallback maps the ELF image, processes dynamic relocations, and runs native initializers before JNI.

A build with `NEXIA_ENGINE_WASM_FILE` pointing to the compiled CPU module exposes the same checks in an offline-capable browser worker. GitHub Actions packages that module with the launcher and uses generated test packages.
