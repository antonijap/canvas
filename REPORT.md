# Pill spacing

Gaps compared with `baeaffc`. macOS values use the system font metrics. Web values are computed styles from headless Chromium. Fixed-height native controls use the label line box to derive vertical padding. The tool palette uses the keycap height.

| Component | Old gap | New gap |
| --- | ---: | ---: |
| macOS cloud chip, dot to label | 5 pt | 5 pt |
| macOS file tab, file icon to title | 6 pt | 9 pt |
| macOS file tab, title to close button | 4 pt | 9 pt |
| macOS toolbar tooltip, label to shortcut | 6 pt | 4.5 pt |
| macOS tool palette tooltip, label to keycap | 6 pt | 5 pt |
| macOS Spark tooltip, label to shortcut | 8 pt | 5 pt |
| macOS Spark progress tooltip, label to count | 8 pt | 8 pt |
| macOS toast, glyph to label, label to copy glyph or action group | 8 pt | 13 pt |
| macOS toast action, glyph to label | 5 pt | 9 pt |
| macOS search fields, font picker, and token picker | 8 pt | 9 pt |
| macOS color token badge, swatch to label | 5 pt | 3 pt |
| macOS resource readout, glyph to memory or CPU value | 4 pt | 7 pt |
| macOS sidebar section menu, base gap by the label | 6 pt | 3 pt |
| macOS zoom pill, between buttons | 4 pt | 4 pt |
| Web chart tooltip, swatch to series label | 6 px | 6 px |
| Web Spark tooltip, label to shortcut | 8 px | 6 px |
| Web Spark progress tooltip, label to count | 8 px | 8 px |
| Web comment hint, icon and keycap beside text | 10 px | 10 px |
| Web sticker tooltip, label to keycap | 6 px | 5 px |
| Web vote badge, icon to count | 3 px | 4 px |
| Web sidebar section menu, base gap by the label | 6 px | 1.5 px |
| Web message toast, label to action | 10 px | 12 px |
| Web widget toast, label to action | 10 px | 9.5 px |
| macOS text-only badges, numeric field, standalone keycaps and text buttons | N/A | N/A |
| Web cursor tag, scale and resize badges, placement hint, sticker count, standalone keycaps and text buttons | N/A | N/A |
| Web bridge toast, message only | N/A | N/A |

On web, the same radius value drives the rendered corner and text inset. The 8 px sticker tooltip inset rounds from 8.91563 px to 9 px. The 4 px comment keycap inset rounds from 5.38151 px to 5.5 px.

## Checks

- `pnpm typecheck` and 87 focused unit tests passed.
- `pnpm test` finished with 2,418 passed, 1 skipped, and 8 failures. All 8 reproduced on `baeaffc`: legacy Cloud startup, four comment people resync cases, Cmd-resizing an auto-layout frame, Undo during a reorder drag, and a comment button missing a title.
- Swift ShellLogic passed 863 checks. The windowless chip layout tests passed.
- `apps/macos/build.sh` produced a signed temporary bundle. Native QA and app launch were skipped per the brief.
- 16 headless scenarios passed across sticker and sticky placement, voting, comment hints, toast Undo, widget states and approvals, sidebar menus, scaling, the agent cursor, and conversation entry.
- The PostHog page-switch scenario passed its behavior assertions. Its screenshot differed from the stored baseline by 2,053 pixels (3.546%). The starting commit produced a byte-identical diff image.
- `node qa/release.ts --quick --only scrub` reported 20 passes, zero failures, and one maintainer note for the missing private names list.
