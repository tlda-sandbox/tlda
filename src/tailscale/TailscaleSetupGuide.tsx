import { useState, useSyncExternalStore } from 'react'
import {
  ANDROID_CHROME_INTENT_URL,
  ANDROID_TAILSCALE_URL,
  TAILSCALE_DOCS,
  TAILSCALE_PLATFORM_OPTIONS,
  detectTailscalePlatform,
  getTailscalePlatformOverride,
  isAndroidChrome,
  resolveEffectivePlatform,
  setTailscalePlatformOverride,
  subscribeTailscalePlatformOverride,
  type TailscalePlatform,
} from './platform'
import './TailscaleRecovery.css'

async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    /* Fall back to execCommand below. */
  }
  try {
    if (typeof document === 'undefined') return false
    const input = document.createElement('textarea')
    input.value = text
    input.setAttribute('readonly', '')
    input.style.position = 'fixed'
    input.style.opacity = '0'
    document.body.appendChild(input)
    input.select()
    const ok = document.execCommand('copy')
    document.body.removeChild(input)
    return ok
  } catch {
    return false
  }
}

export function useTailscalePlatformSelection() {
  const detected = detectTailscalePlatform()
  const override = useSyncExternalStore(
    subscribeTailscalePlatformOverride,
    () => getTailscalePlatformOverride(),
    () => getTailscalePlatformOverride(),
  )
  const effective = resolveEffectivePlatform(detected, override)
  const selectPlatform = (next: TailscalePlatform) => {
    setTailscalePlatformOverride(next === detected ? null : next)
  }
  return { detected, override, effective, selectPlatform }
}

export function TailscaleSetupGuide({
  tailnetHost,
  compact = false,
}: {
  tailnetHost: string | null
  compact?: boolean
  currentUrl?: string | null
}) {
  const { detected, override, effective, selectPlatform } = useTailscalePlatformSelection()
  const [copiedHost, setCopiedHost] = useState(false)
  const androidChrome = isAndroidChrome()

  const handleCopyHost = async () => {
    if (!tailnetHost) return
    const ok = await copyTextToClipboard(tailnetHost)
    if (ok) {
      setCopiedHost(true)
      window.setTimeout(() => setCopiedHost(false), 1800)
    }
  }

  return (
    <div className={`ts-setup-guide${compact ? ' ts-setup-guide--compact' : ''}`} data-testid="tailscale-setup-guide">
      <div className="ts-platform-row">
        <span className="ts-platform-label">Device</span>
        <div className="ts-platform-pills" role="group" aria-label="Device platform">
          {TAILSCALE_PLATFORM_OPTIONS.map(opt => {
            const active = effective === opt.value
            const isDetected = detected === opt.value
            return (
              <button
                key={opt.value}
                type="button"
                className={`ts-platform-pill${active ? ' is-active' : ''}`}
                aria-pressed={active}
                data-platform={opt.value}
                onClick={() => selectPlatform(opt.value)}
              >
                {opt.label}
                {isDetected && !override ? ' (detected)' : ''}
              </button>
            )
          })}
        </div>
      </div>

      {tailnetHost ? (
        <div className="ts-host-box">
          <div className="ts-host-meta">Server MagicDNS hostname</div>
          <div className="ts-host-row">
            <code className="ts-host-code" data-testid="tailscale-host-value">{tailnetHost}</code>
            <button
              type="button"
              className="ts-copy-btn"
              onClick={() => { void handleCopyHost() }}
            >
              {copiedHost ? 'Copied' : 'Copy'}
            </button>
          </div>
        </div>
      ) : (
        <p className="ts-setup-note">
          This deployment is not using a <code>.ts.net</code> address. When connected to a Tailscale MagicDNS host, its exact hostname appears here for one-click copying.
        </p>
      )}

      {(effective === 'ios' || effective === 'macos') && (
        <div className="ts-setup-body" data-platform-guide={effective}>
          <div className="ts-setup-heading">Automatic connection with Tailscale VPN On Demand</div>
          <p className="ts-setup-note">
            Configured once per device so opening this server connects Tailscale automatically.
          </p>
          <ol className="ts-setup-steps">
            <li>
              Open <strong>Tailscale</strong> → <strong>Settings</strong> → <strong>VPN On Demand</strong> and enable <strong>VPN On Demand</strong>.
            </li>
            <li>
              Turn on <strong>Detect MagicDNS hostnames</strong> (if your {effective === 'ios' ? 'Wi-Fi or Cellular' : 'Wi-Fi or Ethernet'} rule isn’t set to{' '}
              <strong>Do Nothing</strong>, set it to <strong>Do Nothing</strong> so MagicDNS detection triggers automatically).
            </li>
          </ol>

          <div className="ts-doc-links">
            <a href={TAILSCALE_DOCS.iosVpnOnDemand} target="_blank" rel="noopener noreferrer">
              Tailscale VPN On Demand docs ↗
            </a>
          </div>
        </div>
      )}

      {effective === 'android' && (
        <div className="ts-setup-body" data-platform-guide="android">
          <div className="ts-setup-heading">Reconnecting on Android</div>
          <p className="ts-setup-note">
            Tap <strong>Open Tailscale</strong> to jump to the Tailscale app. Opening the app and toggling the VPN connection on are separate steps, and Android does not guarantee an automatic return — switch back to tlda once Tailscale shows connected and this page will reconnect automatically.
          </p>
          <div className="ts-setup-actions">
            <a className="ts-action-link" href={ANDROID_TAILSCALE_URL} data-testid="tailscale-android-link">
              Open Tailscale (<code>tailscale://navigate</code>)
            </a>
            <a
              className="ts-action-link ts-action-link--secondary"
              href={ANDROID_CHROME_INTENT_URL}
              data-testid="tailscale-android-intent-link"
            >
              {androidChrome ? 'Open via Chrome intent' : 'Chrome package intent link'}
            </a>
          </div>
          <p className="ts-setup-note">
            For always-on access, you can also enable Android’s system <strong>Always-on VPN</strong> for Tailscale in Android Settings → Network &amp; internet → VPN.
          </p>
          <div className="ts-doc-links">
            <a href={TAILSCALE_DOCS.androidManifest} target="_blank" rel="noopener noreferrer">
              Tailscale Android deep link reference ↗
            </a>
            <a href={TAILSCALE_DOCS.chromeIntents} target="_blank" rel="noopener noreferrer">
              Chrome Android Intents docs ↗
            </a>
          </div>
        </div>
      )}

      {effective === 'other' && (
        <div className="ts-setup-body" data-platform-guide="other">
          <div className="ts-setup-heading">Reconnecting on this device</div>
          <p className="ts-setup-note">
            Make sure the Tailscale client is running and connected to the tailnet that hosts{' '}
            {tailnetHost ? <code>{tailnetHost}</code> : 'your server'}, then return to this tab or tap <strong>Retry</strong>.
          </p>
          <p className="ts-setup-note">
            On desktop operating systems, enabling Tailscale at login keeps the connection ready automatically.
          </p>
        </div>
      )}
    </div>
  )
}
