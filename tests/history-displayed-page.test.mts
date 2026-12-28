import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import type { Editor, TLShapeId } from 'tldraw'
import { verifyHistoryPage, watchDiffPages, type DiffPageResult, type PanePage } from '../src/historyPageProof.ts'
import { clearSvgTextStore, setSvgText } from '../src/stores/svgTextStore.ts'

test('verify the exact displayed bytes on each side and again immediately before publication', async t => {
  t.after(clearSvgTextStore)
  const version = '0123456789abcdef0123456789abcdef01234567'
  const latest = { id:'shape:current' as TLShapeId, type:'svg-page', props:{pageIndex:0} }
  const old = { id:'shape:col-8-shadow-0123456-p1' as TLShapeId, type:'svg-page', props:{pageIndex:0,compareRef:version} }
  const rows=[latest,old]
  const editor={
    getCurrentPageShapes:()=>rows,
    getShape:(id: TLShapeId)=>rows.find(x=>x.id===id),
  } as unknown as Editor
  const pages=[{shapeId:latest.id}]
  setSvgText(latest.id,'first publication bytes')
  setSvgText(old.id,'historical cache bytes')
  const digest=(s:string)=>createHash('sha256').update(s).digest('hex')
  const current={pane:'current' as const,page:1,sha256:digest('first publication bytes')}
  const historical={pane:'historical' as const,page:1,sha256:digest('historical cache bytes')}
  const checkCurrent=await verifyHistoryPage(editor,current,pages,version)
  const checkOld=await verifyHistoryPage(editor,historical,pages,version)
  checkCurrent.check();checkOld.check()
  await assert.rejects(verifyHistoryPage(editor,{...current,sha256:historical.sha256},pages,version),/differs/)
  await assert.rejects(verifyHistoryPage(editor,historical,pages,'fedcba9'),/Cannot verify/)
  rows.push({...old,id:'shape:col-9-shadow-0123456-p1' as TLShapeId})
  await assert.rejects(verifyHistoryPage(editor,historical,pages,version),/Cannot verify/)
  const highlighted = new Promise<void>((resolve, reject) => {
    const watcher = watchDiffPages(editor, pages, version, () => true, shapes => {
      if (shapes.length) { watcher(); resolve() }
    }, reject, '8')
    watcher.add({ ...historical, shapes: changes('historical', 1).shapes })
  })
  await highlighted
  rows.pop()
  setSvgText(latest.id,'changed while another page was being checked')
  assert.throws(checkCurrent.check,/changed during comparison/)
  checkOld.check()
})

const digest = (bytes: string) => createHash('sha256').update(bytes).digest('hex')
const pages = Array.from({ length: 96 }, (_, i) => ({ shapeId: `shape:page-${i + 1}` as TLShapeId }))
const version = 'a'.repeat(40)
type Row = { id: TLShapeId; type: string; props: { compareRef?: string; pageIndex: number } }
const row = ({ pane, page }: PanePage): Row => pane === 'current'
  ? { id: pages[page - 1].shapeId, type: 'svg-page', props: { pageIndex: page - 1 } }
  : { id: `shape:col-8-shadow-aaaaaaa-p${page}` as TLShapeId, type: 'svg-page', props: { compareRef: version, pageIndex: page - 1 } }
const changes = (pane: PanePage['pane'], page: number): DiffPageResult => ({
  pane, page, sha256: digest(`${pane} ${page}`), shapes: [{ id: `shape:${pane}-${page}` } as DiffPageResult['shapes'][number]],
})

/** A canvas on which pages come and go, and what the watcher shows on it. */
function canvas(t: { after(done: () => void): void }) {
  const rows: Row[] = []
  let changed = () => {}, settled = () => {}
  const editor = {
    getShape: (id: TLShapeId) => rows.find(item => item.id === id), getCurrentPageShapes: () => rows,
    store: { listen(fn: Function) { changed = () => fn({ changes: { added: { s: { typeName: 'shape', type: 'svg-page' } }, removed: {}, updated: {} } }); return () => {} } },
  } as unknown as Editor
  const seen = { shown: [] as string[], prompt: null as PanePage | null, behind: [] as PanePage[], failure: null as unknown }
  const watcher = watchDiffPages(editor, pages, version, () => true, (shapes, prompt, behind) => {
    Object.assign(seen, { shown: shapes.map(shape => shape.id), prompt, behind }); settled()
  }, error => { seen.shown = []; seen.failure = error; settled() })
  t.after(() => { watcher(); clearSvgTextStore() })
  async function until(check: () => boolean) {
    for (const end = Date.now() + 2000; !check() && Date.now() < end;) await new Promise<void>(done => { settled = done; setTimeout(done, 20) })
    assert.ok(check(), JSON.stringify(seen))
  }
  return {
    seen, watcher, until,
    mount(at: PanePage, bytes = `${at.pane} ${at.page}`) { const shape = row(at); setSvgText(shape.id, bytes); if (!rows.some(item => item.id === shape.id)) rows.push(shape); changed() },
    async unmount(at: PanePage) { const { deleteSvgText } = await import('../src/stores/svgTextStore.ts'); const { id } = row(at); rows.splice(rows.findIndex(item => item.id === id), 1); deleteSvgText(id); changed() },
  }
}

test('a page’s highlights need only that page, and come and go with it', async t => {
  const { seen, watcher, until, mount, unmount } = canvas(t)
  watcher.add(changes('current', 73), changes('historical', 25))
  await until(() => seen.prompt?.page === 73)
  assert.deepEqual([seen.shown, seen.prompt], [[], { pane: 'current', page: 73 }])
  mount({ pane: 'historical', page: 25 })
  await until(() => seen.shown.length === 1)
  assert.deepEqual([seen.shown, seen.prompt], [['shape:historical-25'], null])
  mount({ pane: 'current', page: 73 })
  await until(() => seen.shown.length === 2)
  await unmount({ pane: 'historical', page: 25 })
  await until(() => seen.shown.length === 1)
  assert.deepEqual(seen.shown, ['shape:current-73'])
  mount({ pane: 'historical', page: 25 })
  await until(() => seen.shown.length === 2)
})

test('after a build the highlights wait for each rebuilt page to arrive', async t => {
  const { seen, watcher, until, mount } = canvas(t)
  const page = { pane: 'current' as const, page: 2 }
  // The page on screen is still the last build's when the comparison is ready.
  mount(page, 'the last build')
  watcher.add(changes('current', 2), changes('current', 73))
  await until(() => seen.behind.length === 1)
  assert.deepEqual([seen.shown, seen.behind, seen.failure], [[], [page], null])
  mount(page)
  await until(() => seen.shown.length === 1)
  assert.deepEqual([seen.shown, seen.behind, seen.prompt], [['shape:current-2'], [], null])
  // And the other way round: the next build's page arrives first.
  mount(page, 'the next build')
  await until(() => seen.behind.length === 1)
  assert.deepEqual([seen.shown, seen.failure], [[], null])
})

test('a page the build has only just added is waited for', async t => {
  const { seen, watcher, until } = canvas(t)
  watcher.add(changes('current', pages.length + 1))
  await until(() => seen.prompt !== null)
  assert.equal(seen.failure, null)
})
