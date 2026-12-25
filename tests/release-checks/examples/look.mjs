// An example for --try: opens the project and brings back a screenshot.
export default async ({ page, url, shot, save }) => {
  await page.goto(url)
  await page.waitForFunction(() => window.__tldraw_editor__ && window.__tldaCameraRestoredAt, null, { timeout: 60_000 })
  await page.waitForTimeout(4000)
  await shot('open')
  save('shapes.json', await page.evaluate(() => window.__tldraw_editor__.getCurrentPageShapes().map(shape => shape.type)))
}
