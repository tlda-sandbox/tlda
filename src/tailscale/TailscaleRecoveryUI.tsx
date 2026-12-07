import { useState } from 'react'
import {
  ANDROID_TAILSCALE_URL,
  APPLE_SHORTCUT_NAME,
  buildAppleShortcutUrl,
} from './platform'
import type { ConnectionRecoverySnapshot } from './connectionRecovery'
import { TailscaleSetupGuide, useTailscalePlatformSelection } from './TailscaleSetupGuide'
import './TailscaleRecovery.css'

function recoveryCopy(snapshot: ConnectionRecoverySnapshot) {
  if (snapshot.status === 'auth-required') {
    return {
      title: 'Sign-in or access required',
      summary: snapshot.httpStatus
        ? `Your server responded (HTTP ${snapshot.httpStatus}), so the network connection reached it, but access was refused. Sign in or check your access link, then retry.`
        : 'Your server responded, but access was refused. Sign in or check your access link, then retry.',
      showTailscaleControls: false,
    }
  }
  if (snapshot.status === 'server-error') {
    return {
      title: 'Server error',
      summary: snapshot.httpStatus
        ? `Your server was reached, but returned HTTP ${snapshot.httpStatus}. Tailscale is connected; the server itself may be restarting or degraded.`
        : 'Your server was reached, but returned an error. Tailscale is connected; the server may be restarting.',
      showTailscaleControls: false,
    }
  }
  return {
    title: "Can't reach your server",
    summary: snapshot.tailnetHost
      ? `Couldn't reach ${snapshot.tailnetHost}. This can happen when Tailscale is disconnected, the network is offline, or DNS/TLS failed. Check your connection and retry.`
      : "Couldn't reach your server. Check your network or Tailscale connection and retry.",
    showTailscaleControls: true,
  }
}

function OpenTailscaleAction({
  platform,
  onOpenSetup,
}: {
  platform: 'ios' | 'macos' | 'android' | 'other'
  onOpenSetup?: () => void
}) {
  if (platform === 'android') {
    return (
      <a
        className="ts-btn ts-btn--primary"
        href={ANDROID_TAILSCALE_URL}
        data-testid="open-tailscale-action"
      >
        Open Tailscale
      </a>
    )
  }
  if (platform === 'ios' || platform === 'macos') {
    return (
      <a
        className="ts-btn ts-btn--primary"
        href="tailscale://"
        data-testid="open-tailscale-action"
      >
        Open Tailscale
      </a>
    )
  }
  return (
    <button
      type="button"
      className="ts-btn ts-btn--primary"
      data-testid="open-tailscale-action"
      onClick={onOpenSetup}
    >
      Open Tailscale
    </button>
  )
}

export function TailscaleStartupRecoveryPanel({
  snapshot,
  onRetry,
}: {
  snapshot: ConnectionRecoverySnapshot
  onRetry: () => void
}) {
  const { effective } = useTailscalePlatformSelection()
  const [autoSetupOpen, setAutoSetupOpen] = useState(false)
  const copy = recoveryCopy(snapshot)
  const shortcutUrl = buildAppleShortcutUrl(APPLE_SHORTCUT_NAME)

  return (
    <div className="ts-recovery-screen" role="alert" data-testid="tailscale-startup-recovery" data-status={snapshot.status}>
      <div className="ts-recovery-card">
        <div className="ts-recovery-header">
          <img
            className="ts-recovery-mark"
            src={`${(import.meta as { env?: { BASE_URL?: string } }).env?.BASE_URL ?? '/'}tlda-mark.svg`}
            width={36}
            height={36}
            alt=""
          />
          <h1 className="ts-recovery-title">{copy.title}</h1>
        </div>

        <p className="ts-recovery-summary">{copy.summary}</p>

        <div className="ts-recovery-actions">
          {copy.showTailscaleControls && (
            <OpenTailscaleAction
              platform={effective}
              onOpenSetup={() => setAutoSetupOpen(true)}
            />
          )}
          <button
            type="button"
            className={`ts-btn${copy.showTailscaleControls ? '' : ' ts-btn--primary'}`}
            onClick={onRetry}
            disabled={snapshot.checking}
            data-testid="recovery-retry-btn"
          >
            {snapshot.checking ? 'Checking…' : 'Retry'}
          </button>
          {copy.showTailscaleControls && (effective === 'ios' || effective === 'macos') && (
            <a
              className="ts-btn ts-btn--ghost"
              href={shortcutUrl}
              data-testid="recovery-shortcut-btn"
            >
              Run &ldquo;{APPLE_SHORTCUT_NAME}&rdquo;
            </a>
          )}
        </div>

        <div className="ts-recovery-status-line" aria-live="polite">
          {snapshot.checking
            ? 'Checking server reachability…'
            : snapshot.status === 'unreachable'
              ? 'Your work is preserved locally. Returning to this tab retries automatically.'
              : snapshot.status === 'server-error'
                ? 'Retrying automatically while this tab is open.'
                : 'Waiting for access before retrying.'}
        </div>

        {copy.showTailscaleControls && (
          <div className="ts-auto-disclosure">
            <button
              type="button"
              className="ts-auto-toggle"
              aria-expanded={autoSetupOpen}
              onClick={() => setAutoSetupOpen(v => !v)}
              data-testid="make-automatic-toggle"
            >
              <span aria-hidden="true">{autoSetupOpen ? '▾' : '▸'}</span>
              <span>Make this automatic on this device</span>
            </button>
            {autoSetupOpen && (
              <div className="ts-auto-body">
                <TailscaleSetupGuide tailnetHost={snapshot.tailnetHost} />
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  )
}

/**
 * Small, non-shifting fixed banner shown while a document/picker is already
 * open and mounted. Uses `position: fixed` above the viewport so document
 * pixels never move by even 1px (UI stillness).
 */
export function TailscaleConnectionBanner({
  snapshot,
  onRetry,
}: {
  snapshot: ConnectionRecoverySnapshot
  onRetry: () => void
}) {
  const { effective } = useTailscalePlatformSelection()
  const [autoSetupOpen, setAutoSetupOpen] = useState(false)
  const copy = recoveryCopy(snapshot)

  return (
    <div className="ts-banner-host" role="status" aria-live="polite" data-testid="tailscale-connection-banner" data-status={snapshot.status}>
      <div
        className={`ts-banner ts-banner--${snapshot.status}`}
        onWheel={(e) => e.stopPropagation()}
        onPointerDown={(e) => e.stopPropagation()}
        onTouchMove={(e) => e.stopPropagation()}
      >
        <div className="ts-banner-row">
          <span className="ts-banner-dot" aria-hidden="true" />
          <span className="ts-banner-title">{copy.title}</span>
          {snapshot.status === 'server-error' && snapshot.httpStatus && (
            <span className="ts-banner-meta">HTTP {snapshot.httpStatus}</span>
          )}
          {snapshot.status === 'auth-required' && snapshot.httpStatus && (
            <span className="ts-banner-meta">HTTP {snapshot.httpStatus}</span>
          )}
          <div className="ts-banner-actions">
            {copy.showTailscaleControls && (
              <OpenTailscaleAction
                platform={effective}
                onOpenSetup={() => setAutoSetupOpen(true)}
              />
            )}
            <button
              type="button"
              className="ts-btn ts-btn--compact"
              onClick={onRetry}
              disabled={snapshot.checking}
              data-testid="banner-retry-btn"
            >
              {snapshot.checking ? 'Checking…' : 'Retry'}
            </button>
            {copy.showTailscaleControls && (
              <button
                type="button"
                className="ts-btn ts-btn--compact ts-btn--ghost"
                aria-expanded={autoSetupOpen}
                onClick={() => setAutoSetupOpen(v => !v)}
                data-testid="banner-make-automatic-toggle"
              >
                {autoSetupOpen ? 'Hide setup' : 'Make this automatic on this device'}
              </button>
            )}
          </div>
        </div>
        {copy.showTailscaleControls && autoSetupOpen && (
          <div className="ts-banner-drawer">
            <TailscaleSetupGuide tailnetHost={snapshot.tailnetHost} compact />
          </div>
        )}
      </div>
    </div>
  )
}
