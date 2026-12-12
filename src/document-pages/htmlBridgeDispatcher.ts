/**
 * The one door a page's bridge messages come through.
 *
 * A served page talks to the view around it by `postMessage` (the bridge the
 * server injects, server/lib/html-injector.mjs). Every frame showing a page
 * posts under that page's shape id, and `window` delivers each message to
 * every mounted copy, so a copy has to decide which messages are its own
 * before it acts on any of them. Those decisions are made here, in this
 * order, and a handler is reached no other way:
 *
 *   1. `foreign`: the one message a copy takes from a frame that is not its
 *      own. It runs first because the next gate would drop it.
 *   2. Own frame: a message from another frame is not this copy's.
 *   3. Layout ownership: a report about the page's layout (a row with
 *      `layout`) is taken only by the copy that owns the layout.
 *   4. Shape id, by the row's rule.
 *
 * Then the row's handler runs. A type with no row is ignored.
 */

/**
 * Whose message a row accepts, by the `shapeId` the bridge sent:
 * - `required`: this page's id, and nothing else.
 * - `optional`: this page's id, or none at all.
 * - `handler`: not checked here; the handler does it, after work that must
 *   happen whoever the message is for.
 */
export type HtmlBridgeShapeRule = 'required' | 'optional' | 'handler'

export interface HtmlBridgeMessage {
  shape: HtmlBridgeShapeRule
  /** A report about the page's layout: only the copy that owns it takes it. */
  layout?: true
  handle(e: MessageEvent): void
}

export interface HtmlBridgeDispatcherOptions {
  shapeId: string
  /** This copy's own frame, read at each message: the frame can be replaced. */
  ownWindow(): Window | null | undefined
  ownsPageLayout: boolean
  /** Another frame's message this copy acts on. True when it took the message. */
  foreign?(e: MessageEvent): boolean
  /** One row per message type. */
  messages: Readonly<Record<string, HtmlBridgeMessage>>
}

export function createHtmlBridgeDispatcher(options: HtmlBridgeDispatcherOptions): (e: MessageEvent) => void {
  const { shapeId, ownWindow, ownsPageLayout, foreign, messages } = options
  return (e) => {
    if (foreign?.(e)) return
    // Only this copy's own frame speaks to it. Every frame showing this page
    // posts under the same shape id, so the id alone let each copy act on
    // the other's reports.
    const own = ownWindow()
    if (e.source && own && e.source !== own) return
    const type = e.data?.type
    if (typeof type !== 'string' || !Object.hasOwn(messages, type)) return
    const message = messages[type]
    if (message.layout && !ownsPageLayout) return
    if (message.shape === 'required' && e.data.shapeId !== shapeId) return
    if (message.shape === 'optional' && e.data.shapeId && e.data.shapeId !== shapeId) return
    message.handle(e)
  }
}
