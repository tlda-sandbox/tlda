import { Router } from 'express'
import { AccessToken } from 'livekit-server-sdk'
import { requireRead } from '../lib/auth.mjs'
import { refuseStudents, rememberCallReader } from './call.mjs'

const router = Router()

function livekitConfig() {
  const url = process.env.LIVEKIT_URL || process.env.LIVEKIT_WS_URL || ''
  const apiKey = process.env.LIVEKIT_API_KEY || ''
  const apiSecret = process.env.LIVEKIT_API_SECRET || ''
  return { url, apiKey, apiSecret, configured: !!(url && apiKey && apiSecret) }
}

function cleanPart(value, fallback) {
  const s = String(value || fallback || '').trim().toLowerCase()
  return s.replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || fallback
}

// One call for the whole tlda: people meet in it from any project, or the index.
const CALL_ROOM = 'tlda-call'

router.get('/config', requireRead, rememberCallReader, (req, res) => {
  const cfg = livekitConfig()
  res.json({
    configured: cfg.configured,
    url: cfg.configured ? cfg.url : '',
  })
})

router.post('/token', requireRead, refuseStudents, async (req, res) => {
  const cfg = livekitConfig()
  if (!cfg.configured) {
    return res.status(503).json({
      error: 'LiveKit is not configured',
      required: ['LIVEKIT_URL', 'LIVEKIT_API_KEY', 'LIVEKIT_API_SECRET'],
    })
  }

  const identity = cleanPart(req.body?.identity, `viewer-${Date.now().toString(36)}`)
  const name = String(req.body?.name || identity).slice(0, 80)

  try {
    const token = new AccessToken(cfg.apiKey, cfg.apiSecret, {
      identity,
      name,
      ttl: '6h',
      metadata: JSON.stringify({
        app: 'tlda',
        role: 'collaborator',
      }),
      attributes: {
        'tlda.role': 'collaborator',
      },
    })
    token.addGrant({
      room: CALL_ROOM,
      roomJoin: true,
      canPublish: true,
      canSubscribe: true,
      canPublishData: true,
      canUpdateOwnMetadata: true,
    })

    res.json({
      url: cfg.url,
      room: CALL_ROOM,
      token: await token.toJwt(),
    })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

export default router
