# UI stillness

Developer guidance. Stillness is a governing UI principle for tlda: **nothing
painted under a person's eyes or pointer moves unless they asked it to.**
Background arrivals, measurement passes, asynchronous refreshes, and status
transitions may add information off-screen or in reserved space, never push or
pull the content a person is reading or about to click.

## Reading under the pointer

Never change how text looks just because the pointer passes over it. This
includes links, names, status, code and tool output in chat. Keep ink, opacity,
underlines, borders and backgrounds steady. A parent hover rule that lights up
the row or fades in a handle beside the words also breaks stillness. Slowing
the transition still changes what the reader sees.

Keep links recognizable at rest. Preserve keyboard focus cues, explicit
selection and controls such as the preview eye. In the browser, move the
pointer across real messages and links, pause, then move away. Compare the
same text and its surroundings throughout the pass, including any delayed
effects. Check that the link or control still works.

## The governing physical metaphor

Treat a scrolling view as a **physical sheet of paper behind a fixed window**:

- **The reader owns the window.** Only the reader's hand (wheel, touch drag,
  momentum glide, scrollbar, keyboard) or an explicit navigation action (such as
  clicking a jump-to-bottom control) moves what is in view.
- **Growth above the window pushes upward; growth below pushes downward.** When
  scrolled up (reading, not following the tail), new messages, streaming
  activity, image loads, and row measurements change only the distance left to
  scroll — never the pixels currently painted in the window.
- **The boundary is the top edge of the window, not a row boundary.** A tall row
  that straddles the top edge of the window (such as an active multi-block
  activity card) can grow *above* the window or *below* it. Measure how far the
  visible content at the top of the window actually moved inside that row rather
  than applying a whole-row heuristic that treats bottom appends as upward
  growth.
- **The reader's own action stays under their hand.** Expanding or collapsing a
  control the person just clicked grows downward from that control (or lands the
  collapsed remnant where the control was).
- **Never fight the compositor.** Do not write `scrollTop` while touch, pointer,
  or momentum scrolling is in flight.

## Beyond scrolling lists

The same principle applies across every surface:

- **Loading and state transitions hold landmarks fixed.** During startup and
  route loads, keep the mark at the exact same screen coordinate from the static
  HTML boot shell through React's loading screen and any multi-line status text
  below it (for example, a `minmax(0, 1fr) auto minmax(0, 1fr)` grid rather than
  flex-centering the logo together with text that appears later).
- **Refresh in place; never flash a placeholder over live content.** When a
  mounted card or embedded view receives updated metadata or a new page of
  results, preserve its mounted DOM and React root by stable semantic identity
  and keep the rendered content visible while refreshing instead of unmounting
  to a one-line `"loading..."` state and re-expanding.
- **Interactive lists hold their order.** While a person is hovering, dragging,
  or interacting with a list (such as the agents directory), freeze reordering
  until the interaction ends so targets do not shift under the pointer.
- **One coordinate system per surface.** Keep layout measurements, observer
  callbacks (`ResizeObserverEntry.borderBoxSize`), and DOM offset reads in one
  consistent CSS-pixel coordinate space so zoomed or transformed views never
  oscillate between scaled and unscaled values.

## Performance work and stillness

Performance optimizations (layout batching, measurement caching, deferred writes,
shared observers) must preserve every stillness invariant:

- Never trade a coordinate-unit mismatch, stale box cache, or unguarded
  `scrollTop` write for fewer layout reads.
- When changing scroll or layout machinery, verify stillness directly on the
  real browser surface (both desktop and mobile viewports): assert 0px shift of
  the painted anchor across arrivals, straddling-row appends, async refreshes,
  and loading-screen transitions.
