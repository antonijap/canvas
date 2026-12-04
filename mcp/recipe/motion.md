## Hover motion

Use `set_motion` with the node ids in playback order. Each animation has an id, `on: "boardHover"`, and tracks. A track gives `prop` and can set `from`, `to`, `duration`, `delay` and `ease`. Canvas uses pixels, degrees and milliseconds. Hovering any part of the board plays the animation.

| Source | Canvas |
| --- | --- |
| Motion for React (`motion.div`) `whileHover` | Map x and y to translateX and translateY. Use the target values in tracks with `on: "boardHover"`. Use `transition` for timing. Convert seconds to milliseconds. Use `staggerChildren` as the tool's `stagger` argument. |
| CSS transitions or two-stop keyframes | Copy the start and end values, duration and delay. Convert `cubic-bezier(a,b,c,d)` to `[a,b,c,d]`. Write `ease-in-out` as `easeInOut`. |
| React Spring or Motion for React physical springs | Put `stiffness`, `damping` and `mass` inside `ease.spring`. For React Spring, use tension for stiffness and friction for damping. Match timing visually. |
| SwiftUI `.onHover` and `withAnimation` | Use the entered state for `to`. `.offset` maps to translateX/Y, `.scaleEffect` to scale/scaleX/scaleY, `.rotationEffect` to rotate, and `.opacity` to opacity. |
| SwiftUI `.spring(duration:bounce:)` | Use `ease.spring: {duration, bounce}` with duration in milliseconds. |
| SwiftUI `.spring(response:dampingFraction:)` | Use `ease.spring: {response, dampingFraction}` with response in seconds. |
| SwiftUI `.interpolatingSpring` | Use the physical spring form. Initial velocity is unsupported. |

A layer uses its stored opacity as the default for `from` and `to`. Translation and rotation default to zero, scale to one. `leave` defaults to `reverse`. Use `reset` for an immediate return or `hold` to retain the current pose. `repeat` counts extra cycles and takes `"infinite"` for a loop. `alternate` reverses every other cycle.

For keyframes, supply two to sixteen keys with strictly increasing times from 0 to 60000 ms, measured from the trigger. Keys take precedence. Canvas saves a two-point fallback for older peers using the first and last values, the first key time as the delay, the time between the first and last keys as the duration, and the last key's easing. A first key after 10000 ms requires updated Cloud hosts and clients. A key's easing applies to the segment ending at that key. Omitted easing is linear. Springs fit the segment's time. Before the first key the layer holds its first value. Repeats start from the first key and `stagger` offsets all key times.

```json
{"prop":"translateY","keys":[{"t":0,"v":0},{"t":150,"v":-16,"ease":"easeOut"},{"t":360,"v":-8,"ease":{"spring":{"stiffness":320,"damping":18,"mass":1}}}]}
```

Hovering the individual layer, pressing or appearing, gestures, layout, paint, corner radius and custom spring solvers are outside this format.

### What plays in the app

`set_motion`, `get_motion` and `render_motion` answer with `playback` and `skipped`:

- `lift`: each animated layer moves on its own. This is the cheapest playback.
- `redraw`: the board is drawn again every frame with each layer posed in place. It plays everything a lift can, plus layers that a later layer paints over, blend modes such as multiply, masks, background blur, clips and animated groups. `redrawBecause` names the layers that need it and why. It costs more on large boards.
- `skipped`: layers that stay still in the app, each with a reason. A skip is never silent: `check_design` flags it as `motion-skip`, `render_motion` leaves the layer at rest, and the timeline marks it "Stays still".

Skip reasons and fixes:

- `no layout box`: the layer has no width or height. Give it a size, or animate a parent that has one.
- `live web content stays in place`: browser and script layers don't move. Animate a picture of the content instead, or keep the web layer out of the animated subtree.
- `motion bounds exceed the renderer range`: a track value is too large to draw. Use smaller values.

For the cheapest playback, keep each animated layer clear of later layers along its whole path, keep blend modes, masks and background blur out of animated layers and their parents, and don't animate opacity on a parent of another animated layer. A normal stack (photo, card, highlight, caption) plays either way. Use `render_motion` for a timestamped PNG of what the app plays.
