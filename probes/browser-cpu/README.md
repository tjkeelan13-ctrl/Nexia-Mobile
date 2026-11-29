# Browser ARM CPU proof of concept

This probe executes ARM and Thumb instructions in WebAssembly. It maps a validated ARM32 Mach-O image from a local IPA, initializes its ARM thread state, and runs with an instruction budget and an 8 MiB mapped-memory cap. Automated tests construct their own executables and archives and check mapping, entry execution, the supervisor-call handoff, and rejected archive data.

The upstream CPU core uses native memory mappings and takes a concrete native memory type. The attached MPL 2.0 patch excludes native mappings from the WebAssembly build and lets the CPU accept its existing guest memory interface. Game-specific interpreter options remain disabled.

From this directory, using Rust and Node.js 24 or newer:

```sh
rustup target add wasm32-unknown-unknown
git clone https://github.com/moleworld-dev/touchhle-arm-interpreter.git vendor/touchhle-arm-interpreter
git -C vendor/touchhle-arm-interpreter checkout c3df30cc84f64c618f0fef234b1792c8d2bafa8a
git -C vendor/touchhle-arm-interpreter apply ../../interpreter.patch
cargo build --release --locked --target wasm32-unknown-unknown
node verify.mjs
```

Use `node verify.mjs --ipa /private/path/to/Cartoon-Wars.ipa` to run the same entry probe against a locally available game package. In a private run, the original 1.1.4 executable advanced from its entry point and halted at an unmapped address during startup. The probe still needs dynamic linking and iOS platform services to start the game.
