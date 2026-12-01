# Native QA fixes

The supplied run reported 24 failures. The maintainer's native rerun is pending.

| Failure | Disposition |
|---|---|
| 1. Bottom tool palette height | Code fixed. Keyframes joins the second compact row. The palette measures 68 pt again. |
| 2. First-run agent status | Scenario updated. Its simulated hello omitted the version and root. It now sends the running server's identity to model a current agent. |
| 3. Hosting resume and Stop | QA code fixed. A background alert click activates the button under the pointer. |
| 4. Late manual hosting replies after Stop or Delete | QA code fixed. Clicks reach the confirmation buttons. |
| 5. Canceled hosting resume and replacement | QA code fixed. Clicks reach Stop Hosting. |
| 6. Keychain retry and Stop | QA code fixed. Clicks reach Stop Hosting during the retry delay. |
| 7. Late first hosting reply after Stop | QA code fixed. Clicks reach Stop Hosting while the first reply is held. |
| 8. Home New file and Cloud gear alignment | Code fixed. Home search uses the 28 pt header size. |
| 9. Dark comment hint keycap | Code fixed. The hint has balanced outer insets. QA filters out the board edge visible through the translucent keycap. Replaying the saved crop reduced the measured left-right difference from 5.42 to 0.14 pt. |
| 10. Sidebar section menu position | Code fixed. The menu opens 2 pt below the title button. |
| 11. Sidebar resize beside Layers | Scenario updated. It drags beside the measured editor header, below the title bar. The width and clamp assertions are intact. |
| 12. Layout guide Grid 10px | Scenario updated. The grid was visible in the capture. The scroll helper now uses the inspector's actual viewport. |
| 13. Contrast ratings | QA code and scenario updated. Marks locate the solid swatch and both rating chips. The scenario checks the ratio and APCA score. |
| 14. Cloud file menu actions | Scenario updated. Move to Local Files predates the consolidation and appears even when disabled. The test now checks its position and owner/editor permissions. |
| 15. Cloud files header controls | Code fixed. The search field matches the 28 pt New file button. |
| 16. Viewer page fails to settle | QA code fixed. The old WebKit call left occlusion detection enabled in covered windows. The viewer scenario starts at Home and still waits for the viewer file to draw. |
| 17. First-launch empty line | Scenario updated. It measures the text's position under the header. The old assertion measured the entire empty-state region. |
| 18. Confirmed Leave Cloud | QA code fixed. Clicks reach both Cancel and Leave on the background alert. |
| 19. Home search and button height | Code fixed. Search and buttons measure 28 pt in the light and dark offscreen renders. |
| 20. Comment name defaults to Anna | Scenario updated. The runner seeds Anna before each scenario. This case resets that fixture before checking the Mac default and saving a new value. |
| 21. Truncate text Max lines field | QA code fixed. QA reads SwiftUI's attributed placeholder. Max lines was visible in the failure capture. |
| 22. Styled text font size Mixed | QA code fixed. The offscreen probe confirmed that the styled prompt exposes Mixed through AppKit's attributed placeholder. |
| 23. Layer padlock unlock | Code fixed. Only the glyph fades, so the padlock keeps its hit area during clicks and drag sweeps. |
| 24. Letter spacing page fails to settle | QA code fixed. The failure capture was still at the playground load. The WebKit occlusion fix applies to those views, and a remaining timeout will report renderer state. |

## Files changed

- macOS layout and controls in `Shell.swift`, `Home.swift`, `CloudFiles.swift`, `Layers.swift` and `DesignSystem/SearchField.swift`.
- Contrast marks in `PaintEditor.swift` and `DesignSystem/ColorPicker.swift`.
- macOS QA in `QA.swift`, `QAAlert.swift`, `QAWebView.swift`, `main.swift` and `build.sh`.
- Swift tests in `Tests/ChromeOffscreen.swift`, `Tests/InputsOffscreen.swift`, `Tests/QAAlertTests.swift` and `Tests/QAWebViewTests.swift`. The Swift paths above are under `apps/macos/`.
- Native scenarios and helpers in `qa/native/harness.ts`, `scenarios.ts` and `scenarios-{alignment,cloud-files,context,fills,firstrun,home,leftovers,sidebar}.ts`.
- Comment hint padding in `src/page/comments.js` and pixel measurement in `qa/ink.ts`, `qa/ink-page.ts` and `test/ink.test.ts`.

## Verification

- Passed `pnpm typecheck` and both Swift typechecks targeting macOS 26, with and without `CANVAS_QA`.
- Passed 86 targeted Node tests covering ink, onboarding, version, layout guides, text spans, comment layout, Cloud moves and the engine view.
- Passed Swift units `QAAlertTests`, `QAKeyTests`, `QAWebViewTests`, `ShellLogicTests`, `LayersLogicTests`, `SettingsTests`, `HomeLogicTests`, `InputLogicTests` and `ColorMathTests`.
- Passed offscreen `ChromeOffscreen`, `InputsOffscreen`, `DSLabelsOffscreen`, `DSCleanupOffscreen` and `CloudAccountRefreshTests`. The palette check failed at 100 pt on the original code. The WebKit probe showed the old call left detection enabled and the new call disabled it.
- Passed five headless scenarios covering comment alignment, comment mode in light and dark, hint centering, layout guides and welcome registration.
- `pnpm test` finished with 2,452 passes, 12 failures and 1 skip. Nine failures reproduced at the base commit in `cloud-native-alerts`, `cloud-startup`, `comments-people`, `hunt4` and `icon-help`. The two Cloud cache tests passed on isolated retry. The missing-engine onboarding test passed without the engine override used for the full run.
- The privacy scrub found no failures. The maintainer's private-name list was absent.
