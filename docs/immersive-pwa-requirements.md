# Immersive iPhone PWA

Provide an installable Home Screen PWA with an appropriate icon, stable manifest identity and scope, standalone/fullscreen display preference, landscape orientation preference, safe-area-aware viewport and no launcher chrome during gameplay. Respect WebKit limitations: orientation lock, fullscreen and audio activation may require user interaction or be unsupported; provide a minimal tap-to-start or rotate prompt only when needed. Automatically restore the locally imported package and original saved progression, boot the original title/menu flow without requiring repeated import or launcher navigation. Keep diagnostics and save backup accessible outside normal gameplay. Preserve offline startup and transactional saves across updates; test installed Home Screen storage separately from Safari, provide save migration via export/import if needed. No cheats or modified progression. See docs/save-persistence-requirements.md.

## Implementation

Standalone detection uses the installed display mode and `navigator.standalone`. The app opens the locally stored IPA at the original title, including offline. It shows game setup when a supported game is unavailable or startup fails. The install manifest retains the existing scope, start URL and ID, and includes a dedicated Nexia icon with an Apple touch icon. The game uses its existing safe-area landscape presentation and requests landscape where WebKit permits it. Portrait mode offers a rotate hint and the first game touch can activate audio.

Tapping the blank margin opens Device options without occupying the original scene. Backup and diagnostics operations are available there, along with a deliberate return to game setup. The incoming service worker waits for the current app page to close before switching builds, so a live game session keeps its matching cached runtime.

The Home Screen display mode, storage isolation and relaunch are simulated in automated WebKit tests. Fullscreen chrome, rotation, audio activation and Home Screen storage behavior need verification on the physical target device.
