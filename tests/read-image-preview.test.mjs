import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import express from 'express'
import { JSDOM } from 'jsdom'
import { agyNativeToolInput } from '../agent-runtime/agy-activity.mjs'
import { parseCodexLine } from '../agent-runtime/codex-activity.mjs'
import { createActivityExtractor, parseSessionRecord } from '../agent-runtime/jsonl-event-extract.mjs'
import { createMuseRecordParser } from '../agent-runtime/muse-activity.mjs'
import { createLocalArtifacts } from '../daemon/local-artifacts.mjs'
import {
  buildDaemonActivityRecord,
  isPreviewableImagePath,
  READ_IMAGE_MAX_BYTES,
  readImagePathForUpload,
  resolveActivityFileLinks,
} from '../server/lib/daemon-activity-ingest.mjs'
import { processMessageText } from '../shared/message-processing.mjs'
import { foldToolCompletions } from '../src/fleet/activity-duplicate.mjs'
import { dedupTools, renderActivityGroup } from '../src/fleet/activity-render.mjs'
import { convertChatEvent } from '../src/fleet/convert-chat-event.mjs'
import { activityRenderCacheIdentity } from '../src/fleet/view-result.mjs'

// Minimal valid 1x1 PNG bytes for real upload + serve verification.
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ZkAAAAASUVORK5CYII=',
  'base64',
)

const RENDER_CTX = {
  agentLabel: id => id,
  getNickClass: () => 'nick-agent',
  getAgents: () => [],
  renderMarkdown: text => text,
}

async function startUploadServer(t) {
  const dir = await mkdtemp(join(tmpdir(), 'read-image-preview-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const uploadDir = join(dir, 'uploads')
  const agentCwd = join(dir, 'agent-workspace')
  await mkdir(uploadDir, { recursive: true })
  await mkdir(agentCwd, { recursive: true })

  process.env.TLDA_CONFIG_DIR = dir
  await writeFile(join(dir, 'server.yaml'), `uploadDir: ${uploadDir}\n`)
  const { createFleetRouter } = await import('../server/routes/fleet.mjs')

  let uploadRequests = 0
  const app = express()
  app.use((req, _res, next) => {
    if (req.method === 'POST' && req.path === '/api/upload') uploadRequests++
    next()
  })
  app.use(createFleetRouter({
    requireOperationRead: (_req, _res, next) => next(),
    fleetStore: {},
  }))

  const server = createServer(app)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    server.closeAllConnections()
    return new Promise(resolve => server.close(resolve))
  })
  const base = `http://127.0.0.1:${server.address().port}`
  const { handlers } = createLocalArtifacts({
    getServerUrl: () => base,
    resolveAgentCwd: id => (id === 'fleet:worker' ? agentCwd : null),
  })
  return {
    dir,
    uploadDir,
    agentCwd,
    base,
    rechat: handlers.rechat,
    getUploadCount: () => uploadRequests,
  }
}

test('Claude, Agy, Codex (read_file + view_image), and Muse image reads upload once on completion and render clickable thumbnails', async t => {
  const env = await startUploadServer(t)
  const spacedPng = join(env.agentCwd, 'Screen Shot (1).png')
  const relJpg = 'figures/Chart_01.JPEG'
  const webpFile = join(env.agentCwd, 'preview.webp')
  const gifFile = join(env.agentCwd, 'anim.gif')
  const codexImgFile = join(env.agentCwd, 'view-check.png')
  await mkdir(join(env.agentCwd, 'figures'), { recursive: true })
  await writeFile(spacedPng, TINY_PNG)
  await writeFile(join(env.agentCwd, relJpg), TINY_PNG)
  await writeFile(webpFile, TINY_PNG)
  await writeFile(gifFile, TINY_PNG)
  await writeFile(codexImgFile, TINY_PNG)

  let nextDbId = 100
  const ingestEvents = async (evts) => {
    const converted = []
    for (const evt of evts) {
      const wire = {
        agent_id: 'fleet:worker',
        tool: evt.tool,
        arg: evt.arg,
        input: evt.input,
        ts: evt.ts || '2026-12-06T18:00:00Z',
        status: evt.status,
        correlationId: evt.correlationId || evt.id,
        result: evt.result,
      }
      const resolved = await resolveActivityFileLinks(wire, env.rechat)
      const record = { ...buildDaemonActivityRecord(resolved), id: nextDbId++ }
      converted.push(convertChatEvent(record))
    }
    return converted
  }

  // 1. Claude Read: started + completed with spaces/parens in filename
  const claudeExtractor = createActivityExtractor()
  const claudeStarted = claudeExtractor.extractActivityEvents([
    parseSessionRecord({
      type: 'assistant',
      timestamp: '2026-12-06T18:00:01Z',
      message: {
        content: [{ type: 'tool_use', id: 'toolu_claude_1', name: 'Read', input: { file_path: spacedPng } }],
      },
    }),
  ])
  const claudeDone = claudeExtractor.extractActivityEvents([
    parseSessionRecord({
      type: 'user',
      timestamp: '2026-12-06T18:00:02Z',
      message: {
        content: [{ type: 'tool_result', tool_use_id: 'toolu_claude_1', content: 'image loaded' }],
      },
    }),
  ])
  const claudeBeforeUploads = env.getUploadCount()
  const claudeMsgs = await ingestEvents([...claudeStarted, ...claudeDone])
  assert.equal(env.getUploadCount() - claudeBeforeUploads, 1, 'Claude Read started+completed must upload exactly once')
  assert.equal(claudeMsgs[0]._inlineAttachments, undefined, 'started record must not carry uploaded attachment')
  assert.equal(claudeMsgs[1]._inlineAttachments?.length, 1, 'completed record must carry uploaded image attachment')

  const uploadedUrl = claudeMsgs[1]._inlineAttachments[0].url
  assert.ok(uploadedUrl.startsWith(`${env.base}/api/file?path=`), 'attachment must use server /api/file URL')
  assert.ok(decodeURIComponent(uploadedUrl).includes(env.uploadDir), 'URL must point to server uploadDir, not agent workspace')
  const served = await fetch(uploadedUrl)
  assert.equal(served.status, 200)
  assert.deepEqual(Buffer.from(await served.arrayBuffer()), TINY_PNG)

  const foldedClaude = foldToolCompletions(claudeMsgs)
  assert.equal(foldedClaude.length, 1)
  const dom = new JSDOM(renderActivityGroup(foldedClaude, RENDER_CTX))
  const claudeImgs = dom.window.document.querySelectorAll('.tool-read-images img.chat-image')
  assert.equal(claudeImgs.length, 1)
  assert.equal(claudeImgs[0].getAttribute('src'), uploadedUrl)
  assert.equal(claudeImgs[0].getAttribute('alt'), 'Screen Shot (1).png')
  assert.equal(dom.window.document.querySelectorAll('.tool-read-image-caption').length, 0, 'single image omits redundant caption')
  assert.equal(dom.window.document.querySelector('.tool-line')?.getAttribute('data-fold-id'), 'toolu_claude_1')
  assert.equal(dom.window.document.querySelector('.tool-read-images')?.getAttribute('data-block-id'), 'read-img:toolu_claude_1')

  // 2. Agy read_file -> Read (relative path + toolSummary in arg instead of path)
  const agyInput = agyNativeToolInput('read_file', { Path: relJpg, toolSummary: 'Inspect regression chart' })
  const agyBefore = env.getUploadCount()
  const agyMsgs = await ingestEvents([
    { tool: 'Read', arg: 'Inspect regression chart', input: agyInput, id: 'agy_step_1', status: 'started' },
    { tool: 'Read', arg: 'Inspect regression chart', input: agyInput, id: 'agy_step_1', status: 'completed' },
  ])
  assert.equal(env.getUploadCount() - agyBefore, 1, 'Agy read_file must upload once on completion even when arg is toolSummary')
  assert.match(agyMsgs[1]._inlineAttachments[0].url, /Chart_01\.JPEG/)

  // 3. Codex read_file & view_image (both path and image_path) -> Read
  const codexExtractor = createActivityExtractor()
  const codexEvents = codexExtractor.extractActivityEvents([
    parseCodexLine(JSON.stringify({
      type: 'response_item',
      timestamp: '2026-12-06T18:01:00Z',
      payload: { type: 'function_call', name: 'read_file', call_id: 'call_codex_rf', arguments: JSON.stringify({ path: webpFile }) },
    })),
    parseCodexLine(JSON.stringify({
      type: 'response_item',
      timestamp: '2026-12-06T18:01:01Z',
      payload: { type: 'function_call_output', call_id: 'call_codex_rf', output: 'ok' },
    })),
    parseCodexLine(JSON.stringify({
      type: 'response_item',
      timestamp: '2026-12-06T18:01:02Z',
      payload: { type: 'function_call', name: 'view_image', call_id: 'call_codex_vi', arguments: JSON.stringify({ image_path: codexImgFile }) },
    })),
    parseCodexLine(JSON.stringify({
      type: 'response_item',
      timestamp: '2026-12-06T18:01:03Z',
      payload: { type: 'function_call_output', call_id: 'call_codex_vi', output: 'ok' },
    })),
  ].filter(Boolean))
  const codexBefore = env.getUploadCount()
  const codexMsgs = await ingestEvents(codexEvents)
  assert.equal(env.getUploadCount() - codexBefore, 2, 'Codex read_file + view_image must each upload once')
  const codexDom = new JSDOM(renderActivityGroup(foldToolCompletions(codexMsgs), RENDER_CTX))
  assert.equal(codexDom.window.document.querySelectorAll('.tool-read-images img.chat-image').length, 2)

  // 4. Muse read_file -> Read
  const parseMuse = createMuseRecordParser()
  const museExtractor = createActivityExtractor()
  const museParsed = [
    parseMuse({
      recorded_at: 1765044100000000,
      payload_type: 'runtime.session',
      payload: {
        kind: 'run',
        event: {
          kind: 'assistant_tool_calls_committed',
          tool_calls: [{ call_id: 'muse_call_1', name: 'read_file', args: JSON.stringify({ path: gifFile }) }],
        },
      },
    }),
    parseMuse({
      recorded_at: 1765044101000000,
      payload_type: 'tool_batch.effect.started',
      payload: { record: { call_id: 'muse_call_1', tool_name: 'read_file' } },
    }),
    parseMuse({
      recorded_at: 1765044102000000,
      payload_type: 'tool_batch.effect.terminal',
      payload: { record: { call_id: 'muse_call_1', tool_name: 'read_file', outcome: { kind: 'succeeded' } } },
    }),
  ].filter(Boolean)
  const museEvts = museExtractor.extractActivityEvents(museParsed)
  const museBefore = env.getUploadCount()
  const museMsgs = await ingestEvents(museEvts)
  assert.equal(env.getUploadCount() - museBefore, 1, 'Muse read_file must upload once')
  const museDom = new JSDOM(renderActivityGroup(museMsgs, RENDER_CTX))
  assert.equal(museDom.window.document.querySelectorAll('.tool-read-images img.chat-image').length, 1)
})

test('non-image reads, failed reads, missing/empty/protected/oversized files, and missing cwd fail open without uploads or errors', async t => {
  const env = await startUploadServer(t)
  const codeFile = join(env.agentCwd, 'app.ts')
  const svgFile = join(env.agentCwd, 'diagram.svg')
  const emptyPng = join(env.agentCwd, 'empty.png')
  const bigPng = join(env.agentCwd, 'oversized.png')
  const sshDir = join(env.agentCwd, '.ssh')
  const secretPng = join(sshDir, 'id_rsa.png')
  const dirPng = join(env.agentCwd, 'folder.png')
  await mkdir(sshDir, { recursive: true })
  await mkdir(dirPng, { recursive: true })
  await writeFile(codeFile, 'export const x = 1\n')
  await writeFile(svgFile, '<svg></svg>')
  await writeFile(emptyPng, Buffer.alloc(0))
  await writeFile(bigPng, Buffer.alloc(512, 0x41))
  await writeFile(secretPng, TINY_PNG)

  let rechatCalls = 0
  const countingRechat = async (params) => {
    rechatCalls++
    return env.rechat(params)
  }

  // Non-image, started, failed, cancelled, and already-attached reads never even invoke rechat.
  const skipped = [
    { agent_id: 'fleet:worker', tool: 'Read', arg: codeFile, input: { file_path: codeFile }, status: 'completed' },
    { agent_id: 'fleet:worker', tool: 'Read', arg: svgFile, input: { file_path: svgFile }, status: 'completed' },
    { agent_id: 'fleet:worker', tool: 'Read', arg: 'https://example.com/a.png', input: { file_path: 'https://example.com/a.png' }, status: 'completed' },
    { agent_id: 'fleet:worker', tool: 'Read', arg: '/tmp/shot.png', input: { file_path: '/tmp/shot.png' }, status: 'started' },
    { agent_id: 'fleet:worker', tool: 'Read', arg: '/tmp/shot.png', input: { file_path: '/tmp/shot.png' }, status: 'error' },
    { agent_id: 'fleet:worker', tool: 'Read', arg: '/tmp/shot.png', input: { file_path: '/tmp/shot.png' }, status: 'cancelled' },
    { agent_id: 'fleet:worker', tool: 'Read', arg: '/tmp/shot.png', input: { file_path: '/tmp/shot.png' }, status: 'completed', result: { error: 'ENOENT' } },
    { agent_id: 'fleet:worker', tool: 'Read', arg: '/tmp/shot.png', input: { file_path: '/tmp/shot.png' }, status: 'completed', inlineAttachments: [{ type: 'file', url: 'https://example/img.png' }] },
  ]
  for (const msg of skipped) {
    assert.equal(readImagePathForUpload(msg), null)
    const out = await resolveActivityFileLinks(msg, countingRechat)
    assert.equal(out, msg)
  }
  assert.equal(rechatCalls, 0)
  assert.equal(isPreviewableImagePath('report.pdf'), false)
  assert.equal(isPreviewableImagePath('photo.PNG'), true)
  assert.equal(READ_IMAGE_MAX_BYTES, 10 * 1024 * 1024)

  // Missing, 0-byte, directory, protected secret path, and unbound cwd silently fall back to plain Read row.
  const fallbacks = [
    { agent_id: 'fleet:worker', tool: 'Read', arg: join(env.agentCwd, 'missing.png'), input: { file_path: join(env.agentCwd, 'missing.png') }, status: 'completed' },
    { agent_id: 'fleet:worker', tool: 'Read', arg: emptyPng, input: { file_path: emptyPng }, status: 'completed' },
    { agent_id: 'fleet:worker', tool: 'Read', arg: dirPng, input: { file_path: dirPng }, status: 'completed' },
    { agent_id: 'fleet:worker', tool: 'Read', arg: secretPng, input: { file_path: secretPng }, status: 'completed' },
    { agent_id: 'fleet:unknown-cwd', tool: 'Read', arg: bigPng, input: { file_path: bigPng }, status: 'completed' },
  ]
  for (const msg of fallbacks) {
    const out = await resolveActivityFileLinks(msg, env.rechat)
    assert.equal(out, msg)
    assert.equal(out.inlineAttachments, undefined)
  }
  assert.equal(env.getUploadCount(), 0, 'none of the invalid/fallback reads should hit /api/upload')

  // Size guard in processMessageText / rechat rejects oversized files before uploading.
  const oversizedResult = await processMessageText(`![image](${bigPng})`, env.agentCwd, env.base, { maxBytes: 128 })
  assert.equal(oversizedResult.inlineAttachments.length, 1)
  assert.equal(oversizedResult.inlineAttachments[0].broken, true)
  assert.equal(oversizedResult.inlineAttachments[0].oversized, true)
  assert.equal(oversizedResult.inlineAttachments[0].url, undefined)
  assert.equal(env.getUploadCount(), 0, 'oversized file must be rejected before POST /api/upload')

  // Passing an oversized rechat response through resolveActivityFileLinks falls back silently.
  const oversizedMsg = { agent_id: 'fleet:worker', tool: 'Read', arg: bigPng, input: { file_path: bigPng }, status: 'completed' }
  const oversizedOut = await resolveActivityFileLinks(oversizedMsg, params => env.rechat({ ...params, maxBytes: 128 }))
  assert.equal(oversizedOut, oversizedMsg)
  assert.equal(oversizedOut.inlineAttachments, undefined)
})

test('dedupTools and renderActivityGroup keep consecutive image reads compact, separate from code reads, and safe on bad URLs', () => {
  const mkRead = (id, path, status, url = null, dbId = 1) => ({
    _activity: true,
    _dbId: dbId,
    from: 'fleet:worker',
    timestamp: '2026-12-06T18:05:00Z',
    _toolName: 'Read',
    _toolArg: path,
    _toolInput: { file_path: path },
    _toolCallId: id,
    _toolStatus: status,
    ...(url ? {
      _inlineAttachments: [{
        type: 'file',
        id: 0,
        name: path.split('/').pop(),
        path,
        url,
        mimeType: 'image/png',
      }],
    } : {}),
  })

  // Cache identity changes when _inlineAttachments arrives on a Read item.
  const bareItem = mkRead('c0', '/w/a.png', 'completed', null, 10)
  const withImgItem = mkRead('c0', '/w/a.png', 'completed', 'https://fleet.example/api/file?path=a.png', 10)
  assert.notEqual(activityRenderCacheIdentity(bareItem), activityRenderCacheIdentity(withImgItem))

  // Code read + 4 interleaved parallel image reads -> 1 code row + 1 merged image strip of 4.
  const items = [
    mkRead('c-code', '/w/index.ts', 'completed', null, 1),
    mkRead('c-img-1', '/w/s1.png', 'started', null, 2),
    mkRead('c-img-2', '/w/s2.png', 'started', null, 3),
    mkRead('c-img-1', '/w/s1.png', 'completed', 'https://fleet.example/api/file?path=s1.png', 4),
    mkRead('c-img-3', '/w/s3.png', 'completed', 'https://fleet.example/api/file?path=s3.png', 5),
    mkRead('c-img-2', '/w/s2.png', 'completed', 'https://fleet.example/api/file?path=s2.png', 6),
    mkRead('c-img-4', '/w/s4.png', 'completed', 'https://fleet.example/api/file?path=s4.png', 7),
  ]

  const deduped = dedupTools(items)
  assert.equal(deduped.length, 2, 'code read stays separate from merged 4-image read row')
  assert.equal(deduped[0]._toolArg, '/w/index.ts')
  assert.equal(deduped[1]._count, 4)
  assert.equal(deduped[1]._toolArg, 's1.png, s2.png, s3.png, s4.png')
  assert.equal(deduped[1]._inlineAttachments?.length, 4)

  const dom = new JSDOM(renderActivityGroup(items, RENDER_CTX))
  const lines = dom.window.document.querySelectorAll('.tool-line')
  assert.equal(lines.length, 2)
  assert.match(lines[0].textContent, /index\.ts/)
  assert.match(lines[1].textContent, /s1\.png, s2\.png, s3\.png, s4\.png/)
  const strip = dom.window.document.querySelector('.tool-read-images')
  assert.ok(strip)
  assert.equal(strip.getAttribute('data-read-image-count'), '4')
  const imgs = strip.querySelectorAll('img.chat-image.tool-read-image')
  assert.equal(imgs.length, 4)
  const captions = [...strip.querySelectorAll('.tool-read-image-caption')].map(el => el.textContent)
  assert.deepEqual(captions, ['s1.png', 's2.png', 's3.png', 's4.png'])

  // Unsafe / non-server / broken / failed-read attachments never render an <img>.
  const unsafeGroup = [
    mkRead('c-unsafe', '/w/bad.png', 'completed', '/tmp/local-only.png', 20),
    { ...mkRead('c-broken', '/w/broken.png', 'completed', 'https://fleet.example/api/file?path=broken.png', 21), _inlineAttachments: [{ type: 'file', name: 'broken.png', url: 'https://fleet.example/api/file?path=broken.png', broken: true }] },
    mkRead('c-err', '/w/err.png', 'error', 'https://fleet.example/api/file?path=err.png', 22),
  ]
  const unsafeDom = new JSDOM(renderActivityGroup(unsafeGroup, RENDER_CTX))
  assert.equal(unsafeDom.window.document.querySelectorAll('.tool-read-images').length, 0)
  assert.equal(unsafeDom.window.document.querySelectorAll('img').length, 0)
})
