// An open version is its tab, its ×, its handle, its dot on the slider and its
// pages, with the marks that compare it: all of them or none of them, in the
// browser of whoever opened it or is linked to them, and nothing at all in
// anybody else's.

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/** Runs in the page: what there is of every old version, by the column it belongs to. */
function parts() {
  const shapes = window.__tldraw_editor__.getCurrentPageShapes()
  const tabs = [...document.querySelectorAll('.column-lane-tab[data-column-mode="whole-version"]')]
  const ids = found => [...new Set(found.filter(Boolean))].sort()
  return {
    tabs: ids(tabs.map(tab => tab.dataset.columnId)),
    front: ids(tabs.filter(tab => tab.dataset.active === 'true').map(tab => tab.dataset.columnId)),
    closes: ids(tabs.filter(tab => tab.querySelector('.column-lane-tab__close')).map(tab => tab.dataset.columnId)),
    dots: ids([...document.querySelectorAll('[data-version-column-dot]')].map(dot => dot.getAttribute('data-version-column-dot'))),
    handles: shapes.map(({ id }) => /^shape:shadow-col-handle-(.+)-shadow-/.exec(id)?.[1]).filter(Boolean).sort(),
    pages: ids(shapes.map(({ id }) => /^shape:col-(\d+)-shadow-/.exec(id)?.[1])),
    versions: ids(shapes.map(({ id }) => /^shape:col-(\d+-shadow-[0-9a-f]+)-/.exec(id)?.[1])).length,
    marks: shapes.filter(shape => shape.meta?.diffTrigger).length,
    failed: !!document.querySelector('.shadow-history-error'),
    coming: [...document.querySelectorAll('.shadow-scrubber-says [role="status"]')].some(said => said.innerText.includes('Getting')),
  }
}

/** What is there without the rest of it. `open` is how many versions there should be. */
function apart(now, open) {
  const same = (a, b) => a.join() === b.join(), problems = []
  const { tabs, front, closes, dots, handles, pages, versions, marks, failed } = now
  if (tabs.length !== open) problems.push(`${tabs.length} tabs for ${open} open`)
  if (!same(closes, tabs)) problems.push(`${closes.length} × on ${tabs.length} tabs`)
  if (!same(dots, tabs)) problems.push(`${dots.length} dots for ${tabs.length} tabs`)
  // One behind another in its lane has no handle, and may not have fetched its pages.
  if (!same(handles, front)) problems.push(`${handles.length} handles for ${front.length} tabs in front`)
  const stray = pages.filter(id => !tabs.includes(id))
  if (stray.length) problems.push(`pages of ${stray.length} with no tab`)
  if (!failed && front.some(id => !pages.includes(id))) problems.push('a tab in front with no pages')
  if (versions > pages.length) problems.push('pages of two versions under one tab')
  if (marks && !tabs.length) problems.push(`${marks} marks with nothing open`)
  return problems
}

/** Every way we know of to lose a part of one. `enter` opens a paper in a page and waits for its canvas. */
export async function wholeOrNoneSteps({ step, origin, page, press, enter, hash, newest, project, other, contextOptions, settled = 2000 }) {
  /**
   * Whole within a while, and still so after that. A tab changed to a version
   * that has yet to be typeset has no pages again for a time, and says so.
   */
  const whole = async (where, open, what) => {
    let now, problems
    const read = async () => { now = await where.evaluate(parts); problems = apart(now, open) }
    for (const end = Date.now() + 20_000; ;) {
      await read()
      if (problems.length && Date.now() < end) { await sleep(200); continue }
      if (problems.length) break
      await sleep(settled); await read()
      if (!problems.length || !now.coming || Date.now() > end) break
    }
    return problems.map(problem => `${what}: ${problem}`)
  }
  const closeTab = (where, at = 0) => press(where.locator('.column-lane-tab[data-column-mode="whole-version"] .column-lane-tab__close').nth(at))
  const showAt = (where, version) => where.evaluate(async ([project, hash]) => {
    const { hashes, times } = await (await fetch(`/api/projects/${project}/history/version-index`)).json()
    const all = hashes.match(/.{40}/g), at = all.findIndex(full => full.startsWith(hash))
    window.__shadowScrubVersion({ hash: all[at], timestamp: times.slice(0, at + 1).reduce((a, b) => a + b, 0) * 1000 })
  }, [project, version])
  const header = where => where.locator('.column-lane-header').first()
  /** The first draft, and the second beside it or on top of it. */
  const openTwo = async (where, beside) => {
    await enter(where, `&history=${hash}`)
    const problems = await whole(where, 1, 'one open')
    await press(header(where).getByRole('button', { name: 'Add column' }))
    await press(header(where).getByRole('menuitem', { name: 'Old version' }))
    if (beside) await press(header(where).getByRole('button', { name: 'Detach column side by side' }))
    await showAt(where, newest)
    // A lane has its tabs over it only while it is on the screen.
    if (beside) await where.evaluate(() => {
      const editor = window.__tldraw_editor__, { center, x, w } = editor.getViewportPageBounds(), z = editor.getZoomLevel()
      const columns = editor.getCurrentPageShapes().filter(({ id }) => id.startsWith('shape:shadow-col-handle-')), right = Math.max(...columns.map(({ x }) => x)) + 860
      const fit = Math.min(z, z * w / (right - Math.min(...columns.map(({ x }) => x)) + 160))
      editor.setCamera({ x: innerWidth / fit - right - 40, y: innerHeight / 2 / fit - center.y, z: fit })
    })
    return [...problems, ...await whole(where, 2, 'two open')]
  }

  for (const beside of [false, true]) for (const first of [0, 1]) {
    await step(`all or none: two versions ${beside ? 'side by side' : 'in one lane'}, the ${first ? 'second' : 'first'} closed first`, async () => {
      const problems = await openTwo(page, beside)
      await closeTab(page, first)
      problems.push(...await whole(page, 1, 'one closed'))
      await closeTab(page)
      return [...problems, ...await whole(page, 0, 'both closed')]
    })
  }
  await step('all or none: reloaded with two open', async () => {
    const problems = await openTwo(page, true)
    await enter.reload(page)
    await sleep(3000)
    const { tabs } = await page.evaluate(parts)
    problems.push(...await whole(page, tabs.length, 'reloaded'))
    for (let left = tabs.length; left > 0; left--) await closeTab(page)
    return [...problems, ...await whole(page, 0, 'closed after the reload')]
  })
  await step('all or none: one opened, changed and closed while it is on its way', async () => {
    const slow = async route => { await sleep(700); await route.continue().catch(() => {}) }
    await page.route(/\/history\/shadow/, slow)
    try {
      await enter(page)
      await showAt(page, hash); await sleep(300); await showAt(page, newest); await sleep(900); await showAt(page, hash)
      const problems = await whole(page, 1, 'changed twice')
      await showAt(page, newest); await sleep(400)
      await closeTab(page)
      return [...problems, ...await whole(page, 0, 'closed on its way')]
    } finally { await page.unroute(/\/history\/shadow/, slow) }
  })
  await step('all or none: one that can’t be typeset', async () => {
    const broken = route => route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"it did not typeset"}' })
    await page.route(/\/history\/shadow[/-]/, broken)
    try {
      await enter(page, `&history=${hash}`)
      const problems = await whole(page, 1, 'it failed')
      await closeTab(page)
      return [...problems, ...await whole(page, 0, 'it was closed')]
    } finally { await page.unroute(/\/history\/shadow[/-]/, broken) }
  })
  await step('all or none: two tabs of the browser on one paper', async () => {
    const second = await page.context().newPage()
    try {
      await enter(page); await enter(second)
      await showAt(page, hash)
      const problems = await whole(page, 1, 'where it was opened')
      problems.push(...await whole(second, 0, 'in the other tab'))
      await showAt(second, hash)
      problems.push(...await whole(second, 1, 'opened there too'))
      await enter.reload(page)
      problems.push(...await whole(second, 1, 'the first one reloaded'))
      await closeTab(second)
      problems.push(...await whole(second, 0, 'closed there'))
      const { tabs } = await page.evaluate(parts)
      return [...problems, ...await whole(page, tabs.length, 'where it was first open')]
    } finally { await second.close() }
  })
  await step('all or none: another paper and back, with one open', async () => {
    await enter(page, `&history=${hash}`)
    const problems = await whole(page, 1, 'open')
    await enter(page, '', other)
    problems.push(...await whole(page, 0, 'the other paper'))
    await enter(page)
    return [...problems, ...await whole(page, 0, 'the paper again')]
  })
  await step('all or none: what earlier sessions left in the paper goes, and what people drew stays', async () => {
    await enter(page)
    // As they were saved, for everybody, with nobody looking.
    const problems = [], paper = await page.evaluate(() => { const { x, y, props } = window.__tldraw_editor__.getCurrentPageShapes().find(({ type }) => type === 'svg-page'); return { x, y, w: props.w, h: props.h } })
    const old = (id, at) => ({ id, type: 'svg-page', x: paper.x + 1600, y: paper.y + at * 1100, isLocked: true, opacity: 0.9, props: { w: paper.w, h: paper.h, pageIndex: at } })
    const line = id => ({ id, type: 'line', x: paper.x + 1590, y: paper.y, props: { dash: 'solid', size: 's', color: 'grey', spline: 'line', scale: 1, points: { a1: { id: 'a1', index: 'a1', x: 0, y: 0 }, a2: { id: 'a2', index: 'a2', x: 0, y: 9000 } } } })
    // A person's own, over an old page and on the paper.
    const KEPT = ['shape:somebody-drew-this', 'shape:and-this']
    const drawn = (id, x) => ({ id, type: 'geo', x, y: paper.y + 60, props: { w: 40, h: 12, geo: 'rectangle', dash: 'draw', growY: 0, url: '', scale: 1, color: 'black', labelColor: 'black', fill: 'none', size: 'm', font: 'draw', align: 'middle', verticalAlign: 'middle', richText: { type: 'doc', content: [{ type: 'paragraph' }] } } })
    const seed = async () => {
      await page.goto('about:blank')
      for (const shape of [old(`shape:col-1-shadow-${hash}-p1`, 0), old(`shape:col-1-shadow-${hash}-p2`, 1), old(`shape:col-7-shadow-${newest}-p1`, 0),
        line(`shape:shadow-col-handle-1-shadow-${hash}`), line(`shape:shadow-col-handle-9-shadow-${newest}`), drawn(KEPT[0], paper.x + 1650), drawn(KEPT[1], paper.x + 100)]) {
        const answer = await fetch(`${origin}/api/projects/${project}/shapes`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ typeName: 'shape', index: 'a1', parentId: 'page:page', rotation: 0, isLocked: false, opacity: 1, meta: {}, ...shape }) })
        if (!answer.ok) problems.push(`${shape.id} could not be put there: ${(await answer.text()).slice(0, 200)}`)
      }
    }
    await seed()
    await enter(page, `&history=${hash}`)
    problems.push(...await whole(page, 1, 'the same version opened'))
    await closeTab(page)
    problems.push(...await whole(page, 0, 'and closed'))
    await enter(page)
    problems.push(...await whole(page, 0, 'the paper opened again'))
    await seed()
    await enter(page)
    problems.push(...await whole(page, 0, 'the paper opened with nothing beside it'))
    const kept = await page.evaluate(ids => { const editor = window.__tldraw_editor__, kept = ids.filter(id => editor.getShape(id)); editor.deleteShapes(kept); return kept.length }, KEPT)
    if (kept !== 2) problems.push(`${2 - kept} of the drawings went with them`)
    return problems
  })
  await step('all or none: with cameras linked, when one closes it, unlinks or drops out', async () => {
    const theirs = await page.context().browser().newContext(contextOptions), second = await theirs.newPage()
    const problems = []
    try {
      await enter(second, '&cameraLink=1')
      await enter(page, '&cameraLink=1')
      for (let i = 0; i < 4; i++) {
        await showAt(page, i % 2 ? newest : hash)
        problems.push(...await whole(page, 1, 'opened'), ...await whole(second, 1, 'opened, for the other'))
        // The other one moves as it closes: both are telling where they are.
        const moving = second.evaluate(async () => { const editor = window.__tldraw_editor__; for (let i = 0; i < 12; i++) { const { x, y, z } = editor.getCamera(); editor.setCamera({ x, y: y - 6, z }); await new Promise(r => setTimeout(r, 40)) } })
        await sleep(60 * i)
        await closeTab(page)
        await moving
        problems.push(...await whole(page, 0, 'closed'), ...await whole(second, 0, 'closed, for the other'))
      }
      const link = async (where, now) => {
        const button = where.getByRole('button', { name: now ? 'Share what you are looking at' : 'Stop sharing your viewport', includeHidden: true })
        await button.first().evaluate(button => button.click())
      }
      for (const [who, unlinks] of [['the one who opened it', page], ['the other', second]]) {
        await showAt(page, hash)
        problems.push(...await whole(second, 1, 'opened, for the other'))
        await link(unlinks, false)
        problems.push(...await whole(page, 1, `${who} unlinked`), ...await whole(second, 0, `${who} unlinked, for the other`))
        await closeTab(page)
        problems.push(...await whole(page, 0, `closed after ${who} unlinked`))
        await link(unlinks, true)
      }
      await showAt(page, hash)
      problems.push(...await whole(second, 1, 'opened again, for the other'))
      await page.context().setOffline(true)
      await closeTab(page)
      await sleep(1000)
      const { tabs } = await second.evaluate(parts)
      problems.push(...await whole(second, tabs.length, 'closed offline, for the other'))
      await page.context().setOffline(false)
      problems.push(...await whole(second, 0, 'back online, for the other'))
      return problems
    } finally {
      await page.context().setOffline(false)
      await theirs.close()
      await page.evaluate(() => localStorage.removeItem('tlda-camera-linked'))
    }
  })
}
