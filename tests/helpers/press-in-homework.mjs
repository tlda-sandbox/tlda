/** Press something in a homework, with a finger if `touch`, once it is on screen: the canvas under it moves for a wheel, and not for a test's own scrolling. */
export async function press(locator, touch = false) {
  await locator.waitFor()
  for (let tries = 0; ; tries++) {
    const away = await locator.evaluate(node => {
      const frame = window.frameElement.getBoundingClientRect(), scale = frame.width / window.frameElement.offsetWidth
      const box = node.getBoundingClientRect(), top = frame.top + box.top * scale, bottom = frame.top + box.bottom * scale
      const room = window.parent.innerHeight
      const by = top < 60 ? top - 60 : bottom > room - 60 ? Math.min(bottom - room + 60, top - 60) : 0
      if (Math.abs(by) > 1) node.dispatchEvent(new WheelEvent('wheel', { deltaY: by, bubbles: true, cancelable: true }))
      return Math.abs(by)
    })
    if (away <= 1) return touch ? locator.tap() : locator.click()
    if (tries === 20) throw new Error('The canvas never brought it on screen.')
    await new Promise(resolve => setTimeout(resolve, 100))
  }
}
