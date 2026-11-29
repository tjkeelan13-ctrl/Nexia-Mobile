# Nexia Mobile development requirements

- The sole end-user target is Apple ARM64 iPhone hardware running Safari/WebKit on iOS 27.0.1. Ship as a Home Screen PWA with fullscreen landscape gameplay. Prioritize responsive touch, safe-area layout, and operation within iOS memory limits.
- Keep APK importing as a source of original files and engine code for local execution on iPhone. Use desktop environments only for automated development testing. Do not spend development time on Android or desktop end-user compatibility.
- The first playable release must preserve the original Cartoon Wars 1 engine behavior, graphics, audio, menus, difficulty, and full progression without cheats. It must support offline gameplay, persistent saves, touchscreen controls, and consolidated diagnostic exports.
- Keep original packages, extracted executables, and proprietary game assets out of Git, CI, and public deployments. Use synthetic fixtures for automated tests.
- Report which requirements passed automated checks and which passed on a physical target iPhone. Require the physical-device checks before calling the build feature complete.
