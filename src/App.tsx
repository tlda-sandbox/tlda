import type { Editor } from 'tldraw'
import { ReaderLoadingScreen } from './ReaderLoadingScreen'
import { isReaderLaunch, lastReaderProject, rememberReaderProject } from './readerLaunch'
import { useState, useEffect, useMemo, useRef, useSyncExternalStore, Component, type CSSProperties, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import type { SvgDocument } from './loaders/types'
import { fetchDocumentManifest, loadDocumentByFormat } from './loaders/documentFormatLoader'
import { clearDocumentStores } from './stores'
import { initToken, fetchAuthLevel, canPublishRecording, isPresentPermissionKnown, subscribeCanPresent } from './authToken'
import { listenToProjectEvents } from './projectEvents'
import { attachAppRecordingEditor, isAppRecordingOn, recordsByDefault, setAppRecording } from './recording/recorder'
import { openPendingRoutedDocument, setPendingRoutedDocument } from './routedProjectDocument'
import { isClassroomSurface } from './classroom/classroomSurface'
import { WorkshopEffectsContext } from './workshopEffects'
import { buildFailureReason, emptyDocumentNotice } from './documentBuildNotice'
import ClearCacheButton from './ClearCacheButton'
import { log } from './logger'
import { watchViewportScale } from './index-viewport-scale'
import { SHAPE_RENDER_ERROR_EVENT, dispatchBuildFailureReport, errorFromShapeRenderEvent, isBuildFailureReport } from './shape-error-surface'
import { BookViewer } from './BookViewer'
import { DocumentWithLayers } from './classroom/DocumentWithLayers'
import { IdentityPicker } from './IdentityPicker'
import { getHeldFleetAgents, sendMessage, useFleetAgents, useFleetIdentity, useFleetProjectChoices } from './fleet-data-adapter'
import { projectPickerRows, duplicateProjectTitles } from '../shared/project-picker.mjs'
import { projectLinkHref } from '../shared/project-link.mjs'
import { useIndexTags } from './IndexTags'
import type { IndexTags } from './paperIndexModel'
import { subscribeChatArrivals } from './fleet/chat-subscription.mjs'
import { convertChatEvent } from './fleet/convert-chat-event.mjs'
import { getHumanId, sendViewingContext, subscribe as subscribeFleet } from './fleet/fleet-data.mjs'
import { inboxDmLabel } from './fleet/inbox-threads'
import { openOutlineFromLocation } from './outlineLink'
import { currentProjectName, urlWithRenamedProject } from './projectRename'
import { GradebookWorkspace } from './classroom/GradebookWorkspace'
import { ClassroomRegistration } from './classroom/ClassroomRegistration'
import { ClassroomDeviceTransferRedeem } from './classroom/ClassroomDeviceTransfer'
import { ClassroomInstructorHandoff } from './classroom/ClassroomInstructorHandoff'
import { classroomApi, type ClassroomIdentity } from './classroom/api'
import { StudentWork } from './classroom/StudentWork'
import { isSubmissionRef } from './classroom/submissionRoute'
import { PAGES_FROM, STORE_HTTP } from './activeConfig'
import { fetchBookCollections, fetchDocConfig, fetchManifest, joinServedBase, type BookCollection, type BookCollectionMember, type BookCollectionError, type DocConfig } from './pageSource'
import { requireProjectUpdate } from './projectUpdateResponse'
import type { BookMember, DerivedCollectionMember } from './BookContext'
import { resolveBookMembers } from './bookCollection'
import { groupBookIndexMembers, toggleBookPart, visibleBookMembers } from './bookIndexParts'
import { BookPartFoldButton } from './BookPartFoldButton'
import { logAgeDateTicks, SpaceTimeDots, type ChangelogCommit } from './overlays/SpaceTimeDots'
import { matchesProjectSearchText, parseProjectSearchQuery, type CommitCountFilter, type CreatedAgeFilter, type ProjectSearchQuery } from './projectSearch'
import { useFleetTheme } from './hooks/useFleetTheme'
import { presentationLocationMatchesPage, presentationRoute } from './presentationRoute'
// @ts-ignore — vanilla JS module
// @ts-ignore — vanilla JS module
import {
  getFleetAgentDirectoryRows,
  sortFleetAgentDirectoryRowsByRecency,
  type FleetAgentDirectoryRowModel,
} from './shapes/FleetAgentDirectoryModel'
import { PrettyName } from './shapes/PrettyName'
import { FleetAgentHoverHost, useFleetAgentHoverActions } from './shapes/FleetAgentHoverCard'
// @ts-ignore — vanilla JS module
import {
  IndexChatPanel,
  parseMessageLinkParam,
  resolveMessageDeepLink,
  type MessageDeepLinkState,
} from './fleet/StandaloneChatPanel'
import { PrefsTab } from './panels/PrefsTab'
import { WorkspaceIdentitySettings } from './workspace/WorkspaceIdentitySettings'
import { getPref, setPref, subscribePref } from './preferences'
import {
  isConversationalTrialEnabled,
  mintConversationalChatAgent,
  resolveDefaultIndexLayout,
  setChatPresentationOverride,
  setConversationalTrialSession,
  subscribeConversationalTrial,
  type ChatPresentation,
  type ProjectMoveChoice,
} from './fleet/conversationalMode'
import { ConversationalBrowseSidebar, type BrowseConversationRow } from './shapes/ConversationalBrowseSidebar'
import { getReadabilityProfile } from './readabilityProfile'
import { fleetChatTargetForMode, type FleetChatDefaultMode } from './shapes/fleet-agent-filter-choices'
import { resolveInitialChatAgent, resolveRecentConversationAgents } from './initialChatAgent'
// @ts-ignore — vanilla JS module
// @ts-ignore — vanilla JS module
// @ts-ignore — vanilla JS module
import { manifestLaunch } from './manifestLaunch.mjs'
import { maybeShowRadioSubtitleForIncomingChat, setRadioReplyHandler, setRadioDraftText, commitRadioDraft, setVoiceTarget, completeMessageSend } from './voice.mjs'
import { getAppConnectionRecovery, useConnectionRecovery } from './tailscale/appRecovery'
import { reportBackendFetchFailure } from './tailscale/connectionRecovery'
import { recoverySnapshotStore } from './tailscale/sessionSnapshot'
import { TailscaleStartupRecoveryPanel } from './tailscale/TailscaleRecoveryUI'
import './App.css'
import './shapes/fleet-chat.css'
import './shapes/conversational-chat.css'

// Initialize auth token from URL query param — patches fetch() to inject Authorization header
initToken()
function standaloneWorkspace() {
  return new URLSearchParams(window.location.search).get('workspace')
}
function isStandaloneWorkspaceRoute() {
  const workspace = standaloneWorkspace()
  // `classroom-problems` IS NOT A ROUTE. Marking happens on the ordinary
  // solution chapter and not in a mode of its own. Links carrying it still
  // work: they fall through to the document surface, where the handoff redeems
  // and marking happens on the homework page itself. The param is inert rather
  // than an error, so nothing minted earlier dead-ends.
  return workspace === 'classroom-gradebook' || workspace === 'classroom-work' || workspace === 'classroom-register' || workspace === 'classroom-transfer'
}
// Fetch auth level (presenter permission) — fire and forget, UI updates reactively.
// The standalone gradebook uses its classroom API request instead of viewer auth state.
if (!isStandaloneWorkspaceRoute()) fetchAuthLevel()

// Error boundary to prevent blank screen on errors
class ErrorBoundary extends Component<
  { children: ReactNode; onError?: () => void },
  { hasError: boolean; error: Error | null }
> {
  constructor(props: { children: ReactNode; onError?: () => void }) {
    super(props)
    this.state = { hasError: false, error: null }
  }

  static getDerivedStateFromError(error: Error) {
    return { hasError: true, error }
  }

  componentDidMount() {
    window.addEventListener(SHAPE_RENDER_ERROR_EVENT, this.handleShapeRenderError)
  }

  componentWillUnmount() {
    window.removeEventListener(SHAPE_RENDER_ERROR_EVENT, this.handleShapeRenderError)
  }

  private handleShapeRenderError = (event: Event) => {
    const error = errorFromShapeRenderEvent(event)
    if (!error) return
    // A build-failure report is recorded, not shown: the pages on screen are
    // the last success, and taking them down for the report would destroy the
    // thing the reader is looking at. Only a render crash takes the screen.
    if (isBuildFailureReport((event as CustomEvent).detail)) {
      log.error('build-failure', error.message, { stack: error.stack ?? null })
      return
    }
    this.props.onError?.()
    this.setState({ hasError: true, error })
  }

  componentDidCatch(error: Error, errorInfo: React.ErrorInfo) {
    // Same reason as the shape boundary in SvgDocument: raw console.error is
    // not forwarded, so a whole-app crash left no record either.
    log.error('app-error', 'app error boundary caught a render throw', {
      message: error?.message ?? String(error),
      stack: error?.stack ?? null,
      componentStack: errorInfo?.componentStack ?? null,
    })
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="ErrorScreen">
          <h2>Something went wrong</h2>
          <p>{this.state.error?.message}</p>
          <button onClick={() => window.location.reload()}>Reload</button>
        </div>
      )
    }
    return this.props.children
  }
}

type SvgDoc = SvgDocument

interface FleetConfigResponse {
  telemetryUrl?: unknown
}

type ErrorType = 'not-found' | 'auth' | 'build-failed' | 'generic'

const HISTORY_INDEX_BATCH_SIZE = 500
const HISTORY_CHANGELOG_BATCH_SIZE = 50


type State =
  | { phase: 'loading'; message: string; roomId: string }
  // `detail` is what the failure itself reported — a build log line, verbatim.
  // It sits under the sentence rather than inside it so the sentence a reader
  // acts on stays one sentence.
  | { phase: 'error'; message: string; errorType?: ErrorType; detail?: string; cacheFailure?: boolean; projectName?: string }
  | {
    phase: 'picker'
    manifest: Record<string, DocConfig>
    initialBookCollections?: BookCollection[]
    initialBookCollectionErrors?: BookCollectionError[]
    initialBookCollectionsError?: string | null
    initialArchivedKeys?: string[]
    initialMessageLink?: MessageDeepLinkState | null
  }
  | { phase: 'svg'; document: SvgDoc; roomId: string }
  | { phase: 'book'; bookName: string; members: BookMember[]; collection?: DerivedCollectionMember[]; manifestRev?: string }

// What the development environment asks its own server about itself. Pages do
// not come through here any more — see src/pageSource.ts.
const ASSET_BASE = STORE_HTTP

// Why the last build failed, in one line, for the screen that says it failed.
//
// Best effort on purpose: the sentence naming the failure is the part that
// matters and it is already on screen before this resolves. A reader who
// cannot reach this route still learns the build failed rather than watching a
// spinner, which is the whole defect.
async function fetchBuildFailureReason(projectName: string): Promise<{ reason: string | null; cacheFailure: boolean }> {
  try {
    const resp = await fetch(`${ASSET_BASE}/api/projects/${projectName}/build/errors`)
    if (!resp.ok) return { reason: null, cacheFailure: false }
    const data = await resp.json()
    return { reason: buildFailureReason(data.errors, data.logMissing), cacheFailure: data.cacheFailure === true }
  } catch {
    return { reason: null, cacheFailure: false }
  }
}


// Generation counter + abort controller for document loading — prevents stale async completions
let loadGeneration = 0
let loadAbort: AbortController | null = null

// Parse initial camera from URL params (?cx=...&cy=...&cz=...&page=...)
function parseInitialCamera(): { x: number; y: number; z: number; page?: string; sourcePath?: string; hasPosition?: boolean } | undefined {
  const params = new URLSearchParams(window.location.search)
  const cx = params.get('cx'), cy = params.get('cy'), cz = params.get('cz')
  const routed = presentationRoute(window.location.pathname, window.location.search)
  // An `item=` names a place too (openInitialPaperItem): without this, a
  // first visit's landing on the first document could run after the item's
  // move and leave the reader on the first document.
  if (cx == null && cy == null && cz == null && !params.get('page') && !params.get('item') && !routed?.location) return undefined
  return {
    x: cx ? parseFloat(cx) : 0,
    y: cy ? parseFloat(cy) : 0,
    z: cz ? parseFloat(cz) : 1,
    page: params.get('page') || undefined,
    sourcePath: routed?.location || undefined,
    hasPosition: cx != null || cy != null || cz != null,
  }
}

// A reader opened at `?item=<label>` goes to that paper item once the
// document is ready (shapes/fleet-chat-markdown-open.ts openInitialPaperItem).
// Loaded only for such an address, so the chat module stays out of the entry.
function openInitialPaperItemWhenNamed(editor: Editor | null, projectName: string) {
  if (!editor || !new URLSearchParams(window.location.search).get('item')) return
  void import('./shapes/fleet-chat-markdown-open').then(({ openInitialPaperItem }) => openInitialPaperItem(editor, projectName))
}

let initialMessageHandled = ''
function openInitialMessageWhenNamed(editor: Editor | null) {
  if (!editor) return
  const raw = new URLSearchParams(window.location.search).get('message')
  if (!raw || initialMessageHandled === window.location.href) return
  initialMessageHandled = window.location.href
  const showError = (message: string) => {
    log.error('message-link', message)
    void import('./document-pages/navigateToast').then(({ showNavigateToast }) => showNavigateToast(editor, 'shape:none' as import('tldraw').TLShapeId, message))
  }
  if (!parseMessageLinkParam(raw)) {
    showError(`Could not open message "${raw}": invalid message reference.`)
    return
  }
  void resolveMessageDeepLink(raw, ASSET_BASE, getHeldFleetAgents(), getHumanId()).then(async result => {
    if (editor.isDisposed) return
    if (result.status === 'error') {
      showError(`Could not open message ${result.ref}: ${result.error}`)
      return
    }
    const screen = { x: Math.round(Math.max(16, window.innerWidth / 2 - 180)), y: Math.round(Math.max(48, window.innerHeight * 0.15)) }
    const [{ getHudEditor }, { createHudPanel }, { panelPreview }, { FLEET_TOOL_DIMS }, { createMiniChat }, { clientPointToPage }] = await Promise.all([
      import('./wm/editor-host-bridge'),
      import('./shapes/fleet-utils'),
      import('./shapes/fleet-placement'),
      import('./shapes/fleet-panel-registry'),
      import('./shapes/MiniChatShape'),
      import('./wm/viewport-coordinates'),
    ])
    if (editor.isDisposed) return
    // Wait briefly for either the viewport-anchored HUD editor or the canvas
    // camera restore to settle so MiniChat never lands off-screen after restore.
    const started = Date.now()
    while (!editor.isDisposed && !getHudEditor() && !(window as Window & { __tldaCameraRestoredAt?: number }).__tldaCameraRestoredAt && Date.now() - started < 1500) {
      await new Promise(resolve => window.setTimeout(resolve, 100))
    }
    if (editor.isDisposed) return
    const hud = getHudEditor()
    if (hud && !hud.isDisposed) {
      const dims = FLEET_TOOL_DIMS['fleet-chat']
      // `panelPreview` centers the panel on the supplied point, unlike
      // `createMiniChat` (which takes a top-left point).
      const hudCenter = {
        x: Math.round(window.innerWidth / 2),
        y: Math.round(Math.max(dims.h / 2 + 48, window.innerHeight / 2)),
      }
      const rect = panelPreview(hud, hudCenter, dims)
      createHudPanel(hud, 'fleet-chat', rect, { filter: result.filter }, { homeMessage: result.homeMessage })
    } else {
      await createMiniChat(editor, clientPointToPage(editor, screen), result.filter, result.homeMessage, { composer: true })
    }
  }).catch(error => {
    if (!editor.isDisposed) showError(`Could not open message ${raw}: ${error instanceof Error ? error.message : String(error)}`)
  })
}

let initialConvAgentHandled = ''
function openInitialConversationalAgentWhenNamed(editor: Editor | null) {
  if (!editor) return
  const params = new URLSearchParams(window.location.search)
  const chatAgent = (params.get('chatAgent') || '').trim()
  if (!chatAgent || initialConvAgentHandled === window.location.href) return
  initialConvAgentHandled = window.location.href
  const rawPres = params.get('chatPresentation')
  if (rawPres === 'conversational' || rawPres === 'working') {
    setChatPresentationOverride({ agentId: chatAgent, presentation: rawPres as ChatPresentation })
  }
  void (async () => {
    const [{ getHudEditor }, { createHudPanel }, { panelPreview }, { FLEET_TOOL_DIMS }, { createMiniChat }, { clientPointToPage }, { fleetFilterForPillDrop }] = await Promise.all([
      import('./wm/editor-host-bridge'),
      import('./shapes/fleet-utils'),
      import('./shapes/fleet-placement'),
      import('./shapes/fleet-panel-registry'),
      import('./shapes/MiniChatShape'),
      import('./wm/viewport-coordinates'),
      import('./shapes/fleet-pill-drop-filter'),
    ])
    if (editor.isDisposed) return
    const filter = fleetFilterForPillDrop('agent', chatAgent)
    const started = Date.now()
    while (!editor.isDisposed && !getHudEditor() && !(window as Window & { __tldaCameraRestoredAt?: number }).__tldaCameraRestoredAt && Date.now() - started < 1500) {
      await new Promise(resolve => window.setTimeout(resolve, 100))
    }
    if (editor.isDisposed) return
    const hud = getHudEditor()
    if (hud && !hud.isDisposed) {
      const existingChat = hud.getCurrentPageShapes().find(shape => String(shape.type) === 'fleet-chat')
      if (existingChat) {
        hud.updateShape({ id: existingChat.id, type: existingChat.type, props: { filter } } as Parameters<typeof hud.updateShape>[0])
      } else {
        const dims = FLEET_TOOL_DIMS['fleet-chat']
        const hudCenter = {
          x: Math.round(window.innerWidth / 2),
          y: Math.round(Math.max(dims.h / 2 + 48, window.innerHeight / 2)),
        }
        const rect = panelPreview(hud, hudCenter, dims)
        createHudPanel(hud, 'fleet-chat', rect, { filter })
      }
    } else {
      const screen = { x: Math.round(Math.max(16, window.innerWidth / 2 - 180)), y: Math.round(Math.max(48, window.innerHeight * 0.15)) }
      await createMiniChat(editor, clientPointToPage(editor, screen), filter, undefined, { composer: true })
    }
  })().catch(error => {
    console.warn('[app] could not open initial conversational agent chat:', error instanceof Error ? error.message : String(error))
  })
}

const INDEX_EXPANDED_BOOKS_KEY = 'tlda:index-expanded-books'
const INDEX_EXPANDED_PARTS_KEY = 'tlda:index-expanded-parts'

function readSessionStringSet(key: string): Set<string> {
  try {
    const raw = window.sessionStorage.getItem(key)
    if (!raw) return new Set()
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? new Set(parsed.filter((item): item is string => typeof item === 'string')) : new Set()
  } catch {
    return new Set()
  }
}

function writeSessionStringSet(key: string, values: ReadonlySet<string>) {
  try {
    if (values.size === 0) window.sessionStorage.removeItem(key)
    else window.sessionStorage.setItem(key, JSON.stringify([...values]))
  } catch {
    // Private mode or storage quota failures are non-fatal.
  }
}

function DocumentApp() {
  const [state, setState] = useState<State | null>(null)
  const stateRef = useRef<State | null>(null)
  stateRef.current = state
  const startupLoaderRef = useRef<(() => void) | null>(null)
  const recovery = useConnectionRecovery()
  const viewingIdentity = useFleetIdentity()
  const readerProject = state?.phase === 'svg' ? state.roomId.slice('doc-'.length) : null
  useEffect(() => {
    if (!state || state.phase === 'loading' || state.phase === 'error') return
    const project = state.phase === 'svg'
      ? state.document.name
      : state.phase === 'book'
        ? state.bookName
        : null
    const roomId = state.phase === 'svg' ? state.roomId : null
    recoverySnapshotStore.saveRoute({
      pathname: window.location.pathname,
      search: window.location.search,
      hash: window.location.hash,
      project,
      roomId,
    })
  }, [state])
  useEffect(() => {
    const controller = getAppConnectionRecovery()
    return controller.onRecovered(() => {
      const current = stateRef.current
      if (!current || current.phase === 'loading' || current.phase === 'error') {
        startupLoaderRef.current?.()
      }
    })
  }, [])
  useEffect(() => {
    if (!readerProject || isClassroomSurface() || PAGES_FROM !== 'store') return
    const remember = () => {
      if (document.visibilityState === 'visible') rememberReaderProject(readerProject)
    }
    remember()
    document.addEventListener('visibilitychange', remember)
    return () => document.removeEventListener('visibilitychange', remember)
  }, [readerProject])
  const loadingProject = state?.phase === 'loading' && state.roomId.startsWith('doc-')
    ? state.roomId.slice(4)
    : null

  useEffect(() => {
    if (!viewingIdentity.id || !loadingProject) return
    const report = () => sendViewingContext({ doc: loadingProject, version: null, page: null, sourceFiles: [] })
    report()
    const heartbeat = window.setInterval(report, 6000)
    return () => window.clearInterval(heartbeat)
  }, [loadingProject, viewingIdentity.id])
  const [classroomRole, setClassroomRole] = useState<ClassroomIdentity['role'] | null>(null)
  const [initialCamera] = useState(parseInitialCamera)
  const isDark = useFleetTheme()
  const focusSalience = useSyncExternalStore(subscribePref, () => getReadabilityProfile().focus)
  useEffect(() => {
    document.body.dataset.focus = focusSalience
    return () => { delete document.body.dataset.focus }
  }, [focusSalience])
  const recordingPermission = useSyncExternalStore(subscribeCanPresent, canPublishRecording)
  const presenterPermissionKnown = useSyncExternalStore(subscribeCanPresent, isPresentPermissionKnown)
  const captureDoc = state?.phase === 'book'
    ? state.bookName
    : state?.phase === 'svg'
      ? state.document.name
      : new URLSearchParams(window.location.search).get('project')

  useEffect(() => {
    if (!isClassroomSurface()) return
    let active = true
    void classroomApi.me()
      .then(identity => { if (active) setClassroomRole(identity.role) })
      .catch(() => { if (active) setClassroomRole(null) })
    return () => { active = false }
  }, [])

  // The recording toggle's INITIAL value, and the only place context decides
  // anything about recording. A classroom instructor comes up on — the class is
  // captured without the instructor having to remember — and everywhere else
  // comes up off, so nothing reaches for the microphone until someone asks
  // through the audio menu's `toggle recording`.
  //
  // `startedOnce` is what keeps this an INITIAL value rather than a policy: once
  // the toggle exists it is the person's, and navigating between documents must
  // not turn recording back on under someone who turned it off.
  const startedOnce = useRef(false)
  useEffect(() => {
    if (startedOnce.current || !captureDoc) return
    if (!recordsByDefault({
      classroom: isClassroomSurface(),
      classroomRole,
      // Marking has its own recording: picking a student's answer opens a
      // sticky that records alongside whatever else runs. A homework page
      // opened from the gradebook to mark it (`marking` in its URL,
      // `returnedHomeworkLink.ts`) must not also start a lecture recording.
      marking: new URLSearchParams(window.location.search).has('marking'),
      permissionKnown: presenterPermissionKnown,
      canPublish: recordingPermission,
    })) return
    startedOnce.current = true
    setAppRecording(true, captureDoc)
  }, [captureDoc, classroomRole, recordingPermission, presenterPermissionKnown])

  useEffect(() => () => {
    if (isAppRecordingOn()) setAppRecording(false, null)
  }, [])

  // The browser's back button does not drive this app — see AGENTS.md
  // "Project as world". It used to reload the whole viewer on popstate, which
  // meant back had unknowable scope: it could rewind an in-document link you
  // had forgotten making, or throw away the entire session. In-app forward and
  // back are the controls with knowable scope.
  //
  // HtmlPageShape still owns same-document column navigation and restores
  // page/camera in place from its own history states; that is untouched.

  // A tab open on a project that is renamed moves to the new name: its URL
  // and its document, which the server now serves only under that name.
  useEffect(() => subscribeFleet('project-renamed', null, (event: { from?: string; to?: string }) => {
    if (!event?.from || !event?.to) return
    const next = urlWithRenamedProject(window.location.href, event.from, event.to)
    if (next) window.location.replace(next)
  }), [])

  useEffect(() => {
    const params = new URLSearchParams(window.location.search)
    const projectName = params.get('project') || presentationRoute(window.location.pathname, window.location.search)?.project
    let cancelled = false
    const recoveryController = getAppConnectionRecovery()
    if (recoveryController.getSnapshot().enabled) {
      void recoveryController.probeNow('startup')
    }

    if (projectName && params.get('project')) {
      const startProject = () => {
        // A ?project= naming a renamed project's former name: the record the
        // server returns for it carries the current name.
        setState({ phase: 'loading', message: 'Loading document...', roomId: `doc-${projectName}` })
        void currentProjectName(projectName, ASSET_BASE).then(current => {
          if (cancelled) return
          if (current !== projectName) {
            const next = urlWithRenamedProject(window.location.href, projectName, current)
            if (next) window.history.replaceState(window.history.state, '', next)
          }
          const roomId = `doc-${current}`
          setState({ phase: 'loading', message: 'Loading document...', roomId })
          loadDocument(current, roomId, undefined, true)
          void openOutlineFromLocation()
        })
      }
      startupLoaderRef.current = startProject
      startProject()
      return () => { cancelled = true }
    } else if (projectName) {
      const startRoutedProject = () => {
        const roomId = `doc-${projectName}`
        setState({ phase: 'loading', message: 'Loading document...', roomId })
        loadDocument(projectName, roomId, undefined, true)
      }
      startupLoaderRef.current = startRoutedProject
      startRoutedProject()
      return () => { cancelled = true }
    } else {
      const tryManifest = async (attempts = 4) => {
        const entry = new URL(window.location.href)
        const launcher = isReaderLaunch(entry) && !isClassroomSurface() && PAGES_FROM === 'store'
        const last = launcher ? lastReaderProject() : null
        setState({ phase: 'loading', message: 'Loading...', roomId: '' })
        // Retry manifest fetch a few times — server may still be initializing projects
        for (let i = 0; i < attempts && !cancelled; i++) {
          let manifest: Record<string, DocConfig>
          try {
            manifest = await fetchManifest()
          } catch (e) {
            if (cancelled) return
            const msg = (e as Error).message
            setState({ phase: 'error', message: msg, errorType: msg.includes('Authentication') ? 'auth' : 'generic' })
            return
          }
          if (cancelled) return
          // Only resume a project the current manifest still lists. Keep
          // credentials, shared links and camera coordinates out of the saved
          // launch target. With no projects at all, the index opens empty.
          const launch = manifestLaunch(Object.keys(manifest), last, i === attempts - 1)
          if ('retry' in launch) {
            await new Promise(r => setTimeout(r, 1000))
            continue
          }
          if (launcher) entry.searchParams.delete('resume')
          const name = 'open' in launch ? launch.open : null
          if (name) {
            entry.searchParams.set('project', name)
            window.history.replaceState(window.history.state, '', entry)
            const roomId = `doc-${name}`
            setState({ phase: 'loading', message: `Loading ${name}...`, roomId })
            loadDocument(name, roomId, undefined, true)
          } else {
            const rawMessage = entry.searchParams.get('message')
            const [collectionsResult, archivedKeys, initialMessageLink] = await Promise.all([
              fetchBookCollections().then(
                data => ({ collections: data.collections, errors: data.errors, error: null as string | null }),
                e => ({ collections: [] as BookCollection[], errors: [] as BookCollectionError[], error: e instanceof Error ? e.message : String(e) }),
              ),
              fetch(`${ASSET_BASE}/api/projects/archived`)
                .then(r => r.ok ? r.json() : { projects: [] })
                .then(data => (data.projects || []).map((p: ArchivedProject) => p.name))
                .catch(() => [] as string[]),
              rawMessage
                ? resolveMessageDeepLink(rawMessage, ASSET_BASE, getHeldFleetAgents(), getHumanId())
                : Promise.resolve(null),
            ])
            if (cancelled) return
            if (launcher) window.history.replaceState(window.history.state, '', entry)
            if (entry.pathname === '/' && !entry.search && !entry.hash && document.visibilityState === 'visible') {
              rememberReaderProject(null)
            }
            setState({
              phase: 'picker',
              manifest,
              initialBookCollections: collectionsResult.collections,
              initialBookCollectionErrors: collectionsResult.errors,
              initialBookCollectionsError: collectionsResult.error,
              initialArchivedKeys: archivedKeys,
              initialMessageLink,
            })
          }
          return
        }
      }
      startupLoaderRef.current = () => { void tryManifest() }
      void tryManifest()
      return () => { cancelled = true }
    }
  }, [])

  /**
   * `knownConfig` may ONLY be a config that came back from `fetchDocConfig`.
   *
   * A `manifest.json` entry is not a document config. `generateManifest` emits
   * name/pages/format/dates and nothing else — measured on the deployed box,
   * 0 of 1074 entries carry `targets` — so a manifest entry handed in here
   * loads an SVG project with no targets, and the layout throws because a
   * page's filename is keyed on the tex base and cannot be invented. Every
   * document opened from the picker took that path.
   */
  async function loadDocument(projectName: string, roomId: string, knownConfig?: DocConfig, includePageInfo = false) {
    // Bump generation and abort any in-flight load
    const gen = ++loadGeneration
    loadAbort?.abort()
    const abort = loadAbort = new AbortController()
    const { signal } = abort

    // A student submission is not a document and no longer opens as one. This
    // refuses before the first build-record read, so a submission whose build
    // failed shows this instead of the build-failure screen that burned half
    // an hour of grading night — and it is a refusal, not a redirect: the
    // gradebook cell into the solution chapter pane is the only submission
    // entry, and nothing here navigates to it.
    if (isSubmissionRef(projectName)) {
      setState({ phase: 'error', message: `"${projectName}" is a student submission, and submissions no longer open as documents. Open it from the gradebook.`, errorType: 'not-found' })
      return
    }

    // Fast path: fetch single doc config instead of full manifest
    let config: DocConfig | null
    try {
      config = knownConfig ?? await fetchDocConfig(projectName, includePageInfo)
    } catch (e) {
      const msg = (e as Error).message
      setState({ phase: 'error', message: msg, errorType: msg.includes('Authentication') ? 'auth' : 'generic' })
      return
    }
    if (gen !== loadGeneration) return  // superseded

    // Books open from the index's manifest collections, never from a project
    // address: a book is not a project, so `?project=` names a document only.
    // (A stored `format: 'book'` record that predates the deletion opens as a
    // document and shows whatever output it has, which is none.)

    // If project is missing or has no pages yet, poll until ready.
    //
    // A build in flight is NOT an empty document. `pages === 0` means
    // nothing has been rendered yet and there is genuinely nothing to show;
    // `building` with pages > 0 means the previous render is still on disk and
    // still being served, and blanking it for a spinner is the app lying about
    // its own state. For someone who writes continuously, every save rebuilds
    // an 87-page document, and this gate caught most of their navigations.
    //
    // A build that failed is not a build to wait for. `emptyDocumentNotice`
    // owns which of the two this is; the poll below only ever ends on pages
    // appearing, so entering it on a settled failure is a wait with no end.
    const showEmptyDocument = (label: string, buildStatus?: string) => {
      const showBuildFailure = async () => {
        const { message } = emptyDocumentNotice(label, 'error')
        setState({ phase: 'error', message, errorType: 'build-failed' })
        const { reason, cacheFailure } = await fetchBuildFailureReason(projectName)
        if (gen !== loadGeneration) return
        if (!reason && !cacheFailure) return
        setState({ phase: 'error', message, errorType: 'build-failed', detail: reason || undefined, cacheFailure, projectName })
      }
      const notice = emptyDocumentNotice(label, buildStatus)
      if (notice.kind === 'build-failed') {
        showBuildFailure()
        return
      }
      setState({ phase: 'loading', message: notice.message, roomId })
      const waitForBuild = async () => {
        let readyConfig: DocConfig | undefined
        while (gen === loadGeneration) {
          await new Promise(r => setTimeout(r, 2000))
          if (gen !== loadGeneration) return
          try {
            const c = await fetchDocConfig(projectName, includePageInfo)
            // Pages existing is the whole condition now: the moment there is a
            // render to show, show it, rather than waiting for the build that
            // produced it to also finish reporting.
            if (c && c.pages > 0) {
              readyConfig = c
              break
            }
            // The build we are waiting on has failed since we started. Same
            // reason as the entry gate above: nothing else will end this loop,
            // so a reader who arrived during a build that then died would wait
            // exactly as long as one who arrived after it.
            if (c && emptyDocumentNotice(label, c.buildStatus).kind === 'build-failed') {
              showBuildFailure()
              return
            }
          } catch (e) {
            if (e instanceof Error && e.message.includes('Authentication')) {
              setState({ phase: 'error', message: e.message })
              return
            }
          }
        }
        if (gen === loadGeneration) loadDocument(projectName, roomId, readyConfig)
      }
      waitForBuild()
    }
    if (!config || config.pages === 0) {
      if (!config) {
        setState({ phase: 'error', message: `Document "${projectName}" not found.`, errorType: 'not-found' })
        return
      }
      showEmptyDocument(config.name || projectName, config.buildStatus)
      return
    }

    setState(s => s ? { ...s, message: `Loading ${config.name}...` } : s)

    // Clear stale stores from any previous document before loading new one
    clearDocumentStores()

    try {
      // When basePath is already absolute (cross-origin asset server), use it directly.
      // File copies already resolve against their configured destination base.
      // Store-mode relative paths retain the app build's serving base.
      const isAbsolute = config.basePath.startsWith('http://') || config.basePath.startsWith('https://')
      const fullBasePath = isAbsolute || PAGES_FROM === 'files'
        ? config.basePath
        : joinServedBase(import.meta.env.BASE_URL, config.basePath)

      const manifest = await fetchDocumentManifest(fullBasePath, signal)
      const route = presentationRoute(window.location.pathname, window.location.search)
      if (PAGES_FROM === 'files' && route?.project === projectName && route.prefix === 'files'
        && !manifest.pages.some(page => presentationLocationMatchesPage(route, page.source?.file, `${fullBasePath}${page.file}`))) {
        throw new Error('This private document does not contain the requested page or your classroom sign-in cannot read it.')
      }
      if (PAGES_FROM !== 'files' && route?.mode === 'app' && route.project === projectName && route.location
        && !manifest.pages.some(page => presentationLocationMatchesPage(route, page.source?.file, `${fullBasePath}${page.file}`))) {
        // The workspace opens, and the page lands on its canvas: live when it
        // is a project document, else shown at once and linked (see
        // routedProjectDocument). Not a detached read-only page.
        const listing = await fetch(`${ASSET_BASE}/api/projects/${encodeURIComponent(projectName)}/files`, { signal })
          .then(response => response.ok ? response.json() : null).catch(() => null)
        const listed = Array.isArray(listing?.documents)
          ? listing.documents.find((document: { outputFile?: string }) => document.outputFile === route.location)
          : null
        if (listed) {
          if (gen !== loadGeneration) return
          setPendingRoutedDocument({ project: projectName, location: route.location, file: listed.sourceFile, title: listed.title })
        } else {
          const response = await fetch(`${ASSET_BASE}/api/projects/${encodeURIComponent(projectName)}/markdown-preview?page=${encodeURIComponent(route.location)}`, { signal })
          if (!response.ok) {
            const result = await response.json()
            throw new Error(result.error || `Could not open ${route.location}: HTTP ${response.status}`)
          }
          const preview = await response.json()
          if (gen !== loadGeneration) return
          setPendingRoutedDocument({ project: projectName, location: route.location, file: preview.file, title: preview.title })
        }
      }
      const targets = config.targets?.map(t => ({
        name: t.texBase,
        title: t.texBase.replace(/_/g, ' '),
        pages: t.pages,
        basePath: fullBasePath,
      }))
      // No `compareDoc` pair branch: the side-by-side marking canvas it built
      // was the submission-as-project view, deleted with the route. A document
      // loads as itself; a stray `compareDoc` param means nothing.
      let document = await loadDocumentByFormat({
        name: projectName,
        basePath: fullBasePath,
        manifest,
        targets,
      })

      if (gen !== loadGeneration) return  // superseded during fetch
      // The manifest's display name, which is a written title for some documents
      // and the slug for others. The spatial world labelled its own place with
      // the URL slug before this.
      document = { ...document, title: config.name || projectName, formerNames: config.formerNames }

      // A stale page count can admit a render that loads to zero pages
      // (e.g. wiped output): same empty states as the gate, not a mount
      // on nothing.
      if (document.pages.length === 0) {
        showEmptyDocument(config.name || projectName, config.buildStatus)
        return
      }

      setState({ phase: 'svg', document, roomId })
      // Pages are up but the newest build failed: the render going on screen
      // is the last success, not the current source. Report the failure
      // through the shape-error event so it lands in the error channel
      // instead of failing silently; the boundary records the report and
      // leaves these pages alone.
      if (config.buildStatus === 'error') {
        fetchBuildFailureReason(projectName).then(reason => {
          if (gen !== loadGeneration) return
          const label = config.name || projectName
          dispatchBuildFailureReport(
            reason
              ? `newest build of "${label}" failed: ${reason}`
              : `newest build of "${label}" failed`,
          )
        })
      }
    } catch (e) {
      if (signal.aborted) return  // expected abort, don't show error
      console.error('Failed to load document:', e)
      reportBackendFetchFailure({ error: e, source: 'loadDocument' })

      // Check if a build is in progress — if so, wait and retry
      try {
        const statusResp = await fetch(`/api/projects/${projectName}/build/status`)
        if (statusResp.ok) {
          const status = await statusResp.json()
          if (status.status === 'building') {
            setState({ phase: 'loading', message: status.queued === true ? `Waiting for a build of ${projectName} to start...` : `Building ${projectName}...`, roomId })
            // Poll until build completes, then retry
            const pollBuild = async () => {
              while (gen === loadGeneration) {
                await new Promise(r => setTimeout(r, 2000))
                if (gen !== loadGeneration) return
                try {
                  const r = await fetch(`/api/projects/${projectName}/build/status`)
                  if (!r.ok) break
                  const s = await r.json()
                  if (s.status !== 'building') break
                } catch { break }
              }
              if (gen === loadGeneration) loadDocument(projectName, roomId)
            }
            pollBuild()
            return
          }
        }
      } catch { /* ignore status check failure */ }

      const msg = (e as Error).message
      const isAuth = msg.includes('classroom sign-in') || msg.includes('Authentication')
      setState({
        phase: 'error',
        // The message from fetchDocConfig already names what is missing —
        // a bearer, a classroom sign-in, or a wrong classroom identity — so
        // it rides through verbatim. Rewriting it here to `?token=` is what
        // sent readers after a credential that could not help.
        message: isAuth ? msg : `Failed to load "${projectName}": ${msg}`,
        errorType: isAuth ? 'auth' : 'generic',
      })
    }
  }

  const hasRecoveryIssue = recovery.enabled
    && (recovery.status === 'unreachable' || recovery.status === 'auth-required' || recovery.status === 'server-error')
  const retryBackend = () => { void getAppConnectionRecovery().retryNow() }
  const isStartupRecovery = hasRecoveryIssue && (
    !state
    || state.phase === 'loading'
    || (state.phase === 'error' && state.errorType !== 'not-found' && state.errorType !== 'build-failed')
  )

  if (isStartupRecovery) {
    return (
      <div className="App">
        <TailscaleStartupRecoveryPanel snapshot={recovery} onRetry={retryBackend} />
      </div>
    )
  }

  if (!state) {
    return <><IdentityPicker /><div className="App"><ReaderLoadingScreen message="Loading…" /></div></>
  }

  switch (state.phase) {
    case 'loading':
      return (
        <div className="App">
          <ReaderLoadingScreen message={state.message} />
        </div>
      )
    case 'error':
      return (
        <div className="App">
          <div className="ErrorScreen">
            <div className="error-icon">
              {state.errorType === 'not-found' ? '404' : state.errorType === 'auth' ? '🔒' : '⚠'}
            </div>
            <h2 className="error-title">
              {state.errorType === 'not-found' ? 'Document not found'
                : state.errorType === 'auth' ? 'Authentication required'
                : state.errorType === 'build-failed' ? 'This document failed to build'
                : 'Something went wrong'}
            </h2>
            <p className="error-message">{state.message}</p>
            {state.detail && <pre className="error-detail">{state.detail}</pre>}
            {state.errorType === 'build-failed' && state.cacheFailure === true && state.projectName && (
              <ClearCacheButton projectName={state.projectName} apiBase={ASSET_BASE} />
            )}
            <a className="error-home-link" href="/">← All documents</a>
          </div>
        </div>
      )
    case 'picker':
      return (
        <div className="App">
          <IdentityPicker />
          <DocumentPicker
            isDark={isDark}
            manifest={state.manifest}
            initialBookCollections={state.initialBookCollections}
            initialBookCollectionErrors={state.initialBookCollectionErrors}
            initialBookCollectionsError={state.initialBookCollectionsError}
            initialArchivedKeys={state.initialArchivedKeys}
            initialMessageLink={state.initialMessageLink}
            onSelect={(key, config) => {
            const newUrl = new URL(window.location.href)
            newUrl.searchParams.set('project', key)
            newUrl.searchParams.delete('message')
            // replaceState, not pushState: the address bar keeps naming the
            // document you are in, so ?project= links, bookmarks and agent probes
            // keep working — but choosing a document does not put an entry on
            // the browser's stack, because back is not an in-app control.
            window.history.replaceState({}, '', newUrl.toString())
            const roomId = `doc-${key}`
            // The picker owns project-wide history requests. Finish unmounting it
            // before the selected document starts competing with those requests.
            flushSync(() => setState({ phase: 'loading', message: `Loading ${config.name}...`, roomId }))
            loadDocument(key, roomId, undefined, true)
          }} onOpenBook={async (collection) => {
            const linked = collection.members.filter(member => member.state === 'linked')
            const bookManifest = { ...state.manifest }
            try {
              await Promise.all(linked.filter(member => member.completed).map(async member => {
                const config = await fetchDocConfig(member.name)
                if (!config) throw new Error(`${member.name}: retained book page configuration is unavailable`)
                bookManifest[member.name] = { ...config, name: member.title }
              }))
            } catch (error) {
              setState({ phase: 'error', message: `Could not open ${collection.title || collection.owner}`, detail: String(error) })
              return
            }
            const members = resolveBookMembers(linked.map(member => member.name), bookManifest)
            const resolvedKeys = members.map(member => member.key)
            const missing = linked.filter(member => !resolvedKeys.includes(member.name))
            // The viewer only ever opens exactly the members it resolves. Any
            // linked member missing from this index load blocks the open by
            // name instead of silently opening a subset that orphans TOC rows.
            if (missing.length > 0) {
              const detail = missing.map(member => `${member.title} — expected at ${member.item}, not in this index load`).join('\n')
              setState({
                phase: 'error',
                message: `${collection.owner}: ${missing.length} of ${linked.length} linked members are missing from this index load. Reload the index and try again.`,
                detail,
              })
              return
            }
            if (members.length === 0) {
              const detail = collection.members.map(member => `${member.title} — ${member.state}`).join('\n')
              setState({
                phase: 'error',
                message: `${collection.owner}: none of its ${collection.members.length} manifest members resolve to a readable project.`,
                detail,
              })
              return
            }
            // In-memory state, like a member switch inside the viewer: the
            // address bar is left alone, so a reload returns to the index
            // rather than to a different view of this same address.
            setState({
              phase: 'book',
              bookName: collection.owner,
              members,
              manifestRev: collection.manifestRev,
              collection: collection.members.map(member => ({
                name: member.name,
                title: member.title,
                item: member.item,
                level: member.level,
                linked: member.state === 'linked',
              })),
            })
          }} />
        </div>
      )
    case 'book':
      return (
        <div className="App">
          <IdentityPicker />
          <ErrorBoundary>
            <WorkshopEffectsContext.Provider value={!isClassroomSurface() || classroomRole === 'instructor'}>
              <BookViewer bookName={state.bookName} members={state.members} collection={state.collection} manifestRev={state.manifestRev} onEditorMount={attachAppRecordingEditor} />
            </WorkshopEffectsContext.Provider>
          </ErrorBoundary>
        </div>
      )
    case 'svg':
      return (
        <div className="App">
          <IdentityPicker />
          <DocumentRadio />
          <ErrorBoundary>
            <WorkshopEffectsContext.Provider value={!isClassroomSurface() || classroomRole === 'instructor'}>
              <DocumentWithLayers document={state.document} roomId={state.roomId} initialCamera={initialCamera} onEditorMount={editor => { attachAppRecordingEditor(editor); openPendingRoutedDocument(editor); openInitialPaperItemWhenNamed(editor, state.document.name); openInitialMessageWhenNamed(editor); openInitialConversationalAgentWhenNamed(editor) }} />
            </WorkshopEffectsContext.Provider>
          </ErrorBoundary>
        </div>
      )
  }
}

function DocumentRadio() {
  const identity = useFleetIdentity()
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  // The roster is read when a message arrives, never when the subscription is
  // established. It is not in the dependency list: the fleet emits agents
  // updates continuously (measured on one tab, 103 agents-delta frames and 100
  // subscribe/unsubscribe pairs in the same 60 seconds), and each one tore down
  // a live subscription for a byte-identical filter. Nor is it subscribed to:
  // this component renders nothing from it, and re-rendered on every update.

  useEffect(() => {
    const target = identity.name || identity.id
    if (!target || !identity.id) return
    return subscribeChatArrivals(
      [[['to', target]]],
      (events, meta) => {
        if (meta.reason !== 'live') return
        for (const raw of events) {
          maybeShowRadioSubtitleForIncomingChat(convertChatEvent(raw), getHeldFleetAgents(), identity.id)
        }
      },
      { humanId: identity.id, humanName: identity.name, correlationKey: 'radio:document' },
    )
  }, [identity.id, identity.name])

  useEffect(() => {
    setRadioReplyHandler((entry: { from: string; label: string }) => {
      const textarea = textareaRef.current
      if (!textarea || !entry.from) return false
      const submitCurrent = (submittedText?: string) => {
        const text = textarea.value.trim()
        if (!text) return false
        void sendMessage(entry.from, text)
        commitRadioDraft(text)
        textarea.value = ''
        setRadioDraftText('')
        completeMessageSend(submittedText ?? text)
        return true
      }
      setVoiceTarget(textarea, {
        getSendTargets: () => [entry.from],
        getAgentNames: () => ({ [entry.from]: entry.label }),
        submitCurrent,
      })
      return true
    })
    return () => setRadioReplyHandler(null)
  }, [])

  return <textarea ref={textareaRef} aria-hidden="true" tabIndex={-1} onInput={event => setRadioDraftText(event.currentTarget.value)} style={{ position: 'fixed', width: 1, height: 1, opacity: 0, pointerEvents: 'none', left: -9999 }} />
}

type ProjectMeta = Record<string, { lastBuild?: string; lastAnnotated?: string; indexTags?: IndexTags }>
type ProjectHistoryIndex = {
  projects: Record<string, { commitCount: number; oldest: { hash: string; timestamp: number } }>
  oldest: number | null
}
type ProjectChangelog = { commits: ChangelogCommit[]; totalPages: number; error?: string }
function matchesCommitFilters(info: ProjectHistoryIndex['projects'][string] | undefined, filters: CommitCountFilter[]) {
  if (filters.length === 0) return true
  if (!info) return false
  return filters.every(filter => {
    const count = info.commitCount
    return (filter.min === undefined || count >= filter.min)
      && (filter.max === undefined || count <= filter.max)
  })
}

function matchesCreatedAgeFilters(createdAt: string | undefined, filters: CreatedAgeFilter[]) {
  if (filters.length === 0) return true
  if (!createdAt) return false
  const createdMs = new Date(createdAt).getTime()
  if (!Number.isFinite(createdMs)) return false
  const ageMs = Date.now() - createdMs
  return filters.every(filter =>
    (filter.minAgeMs === undefined || ageMs >= filter.minAgeMs)
    && (filter.maxAgeMs === undefined || ageMs <= filter.maxAgeMs)
  )
}

function matchesProjectSearchQuery(
  key: string,
  config: DocConfig,
  info: ProjectHistoryIndex['projects'][string] | undefined,
  query: ProjectSearchQuery,
  extra?: string,
) {
  if (query.clauses.length === 0) return true
  return query.clauses.some(clause =>
    matchesCommitFilters(info, clause.commitFilters)
    && matchesCreatedAgeFilters(config.createdAt, clause.createdAgeFilters)
    && matchesProjectSearchText(key, config.name, clause.text, extra)
  )
}

function relativeTime(iso: string | undefined): string {
  if (!iso) return '—'
  const diff = Date.now() - new Date(iso).getTime()
  const mins = Math.floor(diff / 60000)
  if (mins < 1) return 'just now'
  if (mins < 60) return `${mins}m ago`
  const hrs = Math.floor(mins / 60)
  if (hrs < 24) return `${hrs}h ago`
  const days = Math.floor(hrs / 24)
  if (days < 30) return `${days}d ago`
  return `${Math.floor(days / 30)}mo ago`
}

interface ArchivedProject { name: string; title?: string; starred?: boolean }

type ProjectAction = 'star' | 'archive'
type PointerStart = { key: string; x: number; y: number; archived: boolean; dx: number; action: ProjectAction | null }
type FleetChatFilter = [string, string][][]

function projectLabelMatches(row: FleetAgentDirectoryRowModel, project: string) {
  if (!project) return false
  if (row.project === project) return true
  return row.labels.some(label => label === project || label === `project:${project}` || label.endsWith(`/${project}`))
}

function fleetChatFilterForAgent(
  row: FleetAgentDirectoryRowModel | null,
  humanLabel: string,
  mode: FleetChatDefaultMode,
): FleetChatFilter | null {
  if (!row?.exactName) return null
  return fleetChatTargetForMode(humanLabel, row.exactName, mode).filter
}

// The document table's agents cell: the project's agents, most recently active
// first. How many are visible is not decided here. The cell is as tall as the
// history cell beside it and clips on a whole line, so the count is a
// consequence of the history height rather than a number chosen against it.
// AGENT_CELL_RENDER_CAP bounds render cost only, well above what fits.
//
// Nice-to-have, specified but not built: hovering a name here should highlight
// that agent's edits in the history cell, when or if history carries edit
// attribution.
const AGENT_CELL_RENDER_CAP = 8

export function ProjectAgentCell({
  rows,
  selectedAgentId,
  onSelectAgent,
}: {
  rows: FleetAgentDirectoryRowModel[]
  selectedAgentId: string | null
  onSelectAgent: (row: FleetAgentDirectoryRowModel) => void
}) {
  const agentHover = useFleetAgentHoverActions()
  return (
    <div className="project-index-agents" onPointerDown={e => e.stopPropagation()}>
      {rows.map(row => (
        <span
          key={row.id || row.exactName}
          className={selectedAgentId === row.id || selectedAgentId === row.exactName ? 'project-index-agent selected' : 'project-index-agent'}
          style={{ color: row.color }}
          data-agent-id={row.id || undefined}
          data-agent-name={row.exactName}
          onMouseEnter={e => {
            agentHover.schedule(e.currentTarget, {
              agentId: row.id || row.exactName,
              agentName: row.displayName || row.exactName,
              agent: row.agent,
            })
          }}
          onMouseLeave={e => {
            const related = e.relatedTarget instanceof HTMLElement ? e.relatedTarget : null
            if (related?.closest('.fleet-skill-hover-pane, .fleet-agent-task-hover-popover')) return
            agentHover.scheduleHide()
          }}
          onPointerDown={() => { agentHover.dismiss() }}
          onClick={e => { e.stopPropagation(); onSelectAgent(row) }}
        >
          <PrettyName prettyName={row.prettyName} />
        </span>
      ))}
    </div>
  )
}

function DocumentPicker({
  isDark,
  manifest,
  initialBookCollections,
  initialBookCollectionErrors,
  initialBookCollectionsError,
  initialArchivedKeys,
  initialMessageLink,
  onSelect,
  onOpenBook,
}: {
  isDark: boolean
  manifest: Record<string, DocConfig>
  initialBookCollections?: BookCollection[]
  initialBookCollectionErrors?: BookCollectionError[]
  initialBookCollectionsError?: string | null
  initialArchivedKeys?: string[]
  initialMessageLink?: MessageDeepLinkState | null
  onSelect: (key: string, config: DocConfig) => void
  onOpenBook: (collection: BookCollection) => void
}) {
  const identity = useFleetIdentity()
  const agents = useFleetAgents()
  const fontSize = useSyncExternalStore(subscribePref, () => getReadabilityProfile().fontSize)
  const agentRows = useMemo(() => sortFleetAgentDirectoryRowsByRecency(getFleetAgentDirectoryRows(agents)), [agents])
  const [meta, setMeta] = useState<ProjectMeta>({})
  const [tagState, setTagState] = useState<'loading' | 'ready' | 'failed'>('loading')
  const projectChoices = useFleetProjectChoices()
  const directoryParents = Object.fromEntries(projectChoices
    .filter(project => project.pickerParent !== undefined)
    .map(project => [project.name, project.pickerParent]))
  const directoryParentKeys = new Set(projectChoices.flatMap(project => project.pickerParent ? [project.pickerParent] : []))
  const [telemetryUrl, setTelemetryUrl] = useState<string | null>(null)
  const [hiddenKeys, setHiddenKeys] = useState<Set<string>>(() => new Set(initialArchivedKeys || []))
  const [starredKeys, setStarredKeys] = useState<Set<string>>(new Set(
    Object.entries(manifest).filter(([, config]) => config.starred).map(([key]) => key)
  ))
  const [search, setSearch] = useState('')
  const [convSearch, setConvSearch] = useState('')
  const [convSearchOpen, setConvSearchOpen] = useState(false)
  const convSearchWrapRef = useRef<HTMLDivElement>(null)
  const pickerRootRef = useRef<HTMLDivElement>(null)
  const belowFoldRef = useRef<HTMLElement>(null)
  const conversationalTrial = useSyncExternalStore(
    listener => {
      const unsubPref = subscribePref(listener)
      const unsubTrial = subscribeConversationalTrial(listener)
      return () => { unsubPref(); unsubTrial() }
    },
    () => isConversationalTrialEnabled({ prefEnabled: getPref('conversational-tlda-trial') }),
  )
  const [convViewportHeight, setConvViewportHeight] = useState<number | null>(null)
  const [convWindowWidth, setConvWindowWidth] = useState<number>(() => (typeof window !== 'undefined' ? window.innerWidth : 1024))
  // 'auto' follows David's responsive default (#12620165): Browse on >= 768px (11-inch iPad
  // portrait/landscape & desktop), Single on phone / narrow Split View (< 768px).
  const [browseSidebarOverride, setBrowseSidebarOverride] = useState<'auto' | 'open' | 'closed'>('auto')
  const [browseConversations, setBrowseConversations] = useState<BrowseConversationRow[]>([])
  const browseLoadedForRef = useRef<string | null>(null)
  const [browseCreatingChat, setBrowseCreatingChat] = useState(false)
  const [browseNewChatError, setBrowseNewChatError] = useState<string | null>(null)
  const isWideBrowseViewport = resolveDefaultIndexLayout(convWindowWidth) === 'browse'
  const browseSidebarOpen = isWideBrowseViewport
    ? browseSidebarOverride !== 'closed'
    : browseSidebarOverride === 'open'
  const dockedSidebarOpen = conversationalTrial && isWideBrowseViewport && browseSidebarOpen
  useEffect(() => {
    if (!conversationalTrial) { setConvViewportHeight(null); return }
    const vv = window.visualViewport
    let prevWide = resolveDefaultIndexLayout(window.innerWidth) === 'browse'
    const update = () => {
      const h = Math.round(vv?.height || window.innerHeight)
      if (h > 200) setConvViewportHeight(h)
      const w = Math.round(window.innerWidth)
      setConvWindowWidth(w)
      const nextWide = resolveDefaultIndexLayout(w) === 'browse'
      // Crossing the narrow Split View / tablet boundary automatically collapses
      // or restores the default layout so narrow Split View never traps the sidebar.
      if (nextWide !== prevWide) {
        prevWide = nextWide
        setBrowseSidebarOverride('auto')
      }
    }
    update()
    window.addEventListener('resize', update)
    vv?.addEventListener('resize', update)
    return () => {
      window.removeEventListener('resize', update)
      vv?.removeEventListener('resize', update)
    }
  }, [conversationalTrial])
  // Snapshot David's recent conversations once per identity so the Browse sidebar
  // stays completely stable while browsing and never reorders under live fleet noise.
  useEffect(() => {
    if (!conversationalTrial || !identity.id) return
    if (browseLoadedForRef.current === identity.id) return
    browseLoadedForRef.current = identity.id
    let live = true
    void resolveRecentConversationAgents(identity.id, 40).then(rows => {
      if (!live) return
      setBrowseConversations(prev => {
        if (prev.length > 0) return prev
        return rows
      })
    }).catch(() => { /* keep quiet empty list if search unavailable */ })
    return () => { live = false }
  }, [conversationalTrial, identity.id])
  useEffect(() => {
    if (!convSearchOpen) return
    const onPointerDown = (e: PointerEvent) => {
      if (!convSearchWrapRef.current?.contains(e.target as Node | null)) setConvSearchOpen(false)
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => document.removeEventListener('pointerdown', onPointerDown, true)
  }, [convSearchOpen])
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [settingsQuery, setSettingsQuery] = useState('')
  const settingsDrawerRef = useRef<HTMLDivElement>(null)
  const settingsButtonRef = useRef<HTMLButtonElement>(null)
  // Whether the page itself is zoomed: see src/index-viewport-scale.ts.
  useEffect(() => watchViewportScale(window.visualViewport, (msg, reading) => log.metric('index-viewport', msg, reading)), [])
  useEffect(() => {
    if (!settingsOpen) return
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null
      if (!target) return
      if (settingsDrawerRef.current?.contains(target)) return
      if (settingsButtonRef.current?.contains(target)) return
      setSettingsOpen(false)
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setSettingsOpen(false)
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [settingsOpen])
  const [archived, setArchived] = useState<ArchivedProject[]>([])
  const [restoredKeys, setRestoredKeys] = useState<Set<string>>(new Set())
  const [restoredProjects, setRestoredProjects] = useState<Record<string, DocConfig>>({})
  const [docHealth, setDocHealth] = useState<Record<string, { ok: boolean; error?: string; sync?: string; reason?: string }>>({})
  const [historyIndex, setHistoryIndex] = useState<ProjectHistoryIndex | null>(null)
  const [changelogs, setChangelogs] = useState<Record<string, ProjectChangelog>>({})
  const [historyError, setHistoryError] = useState<string | null>(null)
  const [timeAxisNow] = useState(() => Date.now())
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(null)
  const pointerStart = useRef<PointerStart | null>(null)
  const pointerSwiped = useRef(false)
  const requestedHistoriesRef = useRef(new Set<string>())
  const [dragPreview, setDragPreview] = useState<{ key: string; action: ProjectAction; dx: number } | null>(null)
  const parsedSearch = useMemo(() => parseProjectSearchQuery(search), [search])
  // Manifest-derived book collections. Refresh when returning to the index
  // so a repaired server error does not remain in an already-open picker.
  // A collection's container IS its owner's index entry —
  // the owner project row is suppressed wherever the container renders, so
  // the book appears exactly once, folded or unfolded.
  const [bookCollections, setBookCollections] = useState<BookCollection[]>(() => initialBookCollections || [])
  const [bookCollectionErrors, setBookCollectionErrors] = useState<BookCollectionError[]>(() => initialBookCollectionErrors || [])
  const [bookCollectionsError, setBookCollectionsError] = useState<string | null>(() => initialBookCollectionsError ?? null)
  const [bookItemErrors, setBookItemErrors] = useState<Record<string, string>>({})
  // Every book starts folded on a fresh tab; same-tab returns from a chapter
  // restore the fold state kept in sessionStorage.
  const [expandedBooks, setExpandedBooks] = useState<Set<string>>(() => readSessionStringSet(INDEX_EXPANDED_BOOKS_KEY))
  // Named parts inside a multi-part book also start folded until toggled or
  // auto-expanded by an active search / tag filter.
  const [expandedParts, setExpandedParts] = useState<Set<string>>(() => readSessionStringSet(INDEX_EXPANDED_PARTS_KEY))
  useEffect(() => {
    let active = true
    let pending = false
    const refresh = () => {
      if (pending) return
      pending = true
      void fetchBookCollections()
      .then(data => {
        if (!active) return
        setBookCollectionsError(null)
        setBookCollections(data.collections)
        setBookCollectionErrors(data.errors)
      })
      .catch(e => { if (active) setBookCollectionsError(e instanceof Error ? e.message : String(e)) })
      .finally(() => { pending = false })
    }
    const onVisibility = () => { if (document.visibilityState === 'visible') refresh() }
    if (initialBookCollections === undefined || initialBookCollectionsError != null) refresh()
    window.addEventListener('focus', refresh)
    window.addEventListener('pageshow', refresh)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      active = false
      window.removeEventListener('focus', refresh)
      window.removeEventListener('pageshow', refresh)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [])

  // Sync health is computed when asked: for every project at load and each
  // time the event stream reopens, since events sent while it was down were
  // missed, and for one project on its `sync-changed` event. The full read is
  // one pass per daemon, shared by every tab that asks while it runs. Fetched
  // once and kept, a red row outlived its cause.
  useEffect(() => {
    const readAll = () => fetch(`${ASSET_BASE}/api/projects/health`)
      .then(r => r.ok ? r.json() : {})
      .then(setDocHealth)
      .catch(e => console.warn('[app] projects/health fetch failed:', e.message))
    const readOne = (name: string) => fetch(`${ASSET_BASE}/api/projects/${encodeURIComponent(name)}/sync/health`)
      .then(r => (r.ok ? r.json() : null))
      .then(health => { if (health) setDocHealth(previous => ({ ...previous, [name]: health })) })
      .catch(e => console.warn(`[app] ${name} sync health fetch failed:`, e.message))
    let opened = false
    void readAll()
    return listenToProjectEvents({
      onOpen: () => { if (opened) void readAll(); opened = true },
      onEvent: event => { if (event.type === 'sync-changed' && typeof event.name === 'string') void readOne(event.name) },
    })
  }, [])

  useEffect(() => {
    fetch(`${ASSET_BASE}/api/projects/meta`)
      .then(r => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`)
        return r.json()
      })
      .then(data => { setMeta(data); setTagState('ready') })
      .catch(e => { setTagState('failed'); console.warn('[app] projects/meta fetch failed:', e.message) })
    fetch(`${ASSET_BASE}/api/fleet-config`)
      .then(r => r.ok ? r.json() as Promise<FleetConfigResponse> : Promise.resolve<FleetConfigResponse>({}))
      .then(data => {
        setTelemetryUrl(typeof data.telemetryUrl === 'string' ? data.telemetryUrl : null)
      })
      .catch(e => console.warn('[app] fleet-config fetch failed:', e.message))
  }, [])

  // Archived projects are hidden on the server, so seed the hidden set from it.
  // Without this the flag only survives the session that set it and the index
  // fills back up on reload.
  useEffect(() => {
    if (initialArchivedKeys !== undefined) return
    fetch(`${ASSET_BASE}/api/projects/archived`)
      .then(r => r.ok ? r.json() : { projects: [] })
      .then(data => {
        const keys = (data.projects || []).map((p: ArchivedProject) => p.name)
        if (keys.length) setHiddenKeys(prev => new Set([...prev, ...keys]))
      })
      .catch(e => console.warn('[app] archived seed fetch failed:', e.message))
  }, [])

  // Fetch archived list when search is non-empty
  useEffect(() => {
    const needsArchived = parsedSearch.clauses.some(clause => clause.text)
    if (!needsArchived) { setArchived([]); return }
    fetch(`${ASSET_BASE}/api/projects/archived`)
      .then(r => r.ok ? r.json() : { projects: [] })
      .then(data => setArchived(data.projects || []))
      .catch(e => console.warn('[app] archived fetch failed:', e.message))
  }, [parsedSearch])

  const indexProjectKey = Object.keys(manifest)
    .sort()
    .join('\n')

  useEffect(() => {
    if (!indexProjectKey) return
    const controller = new AbortController()
    const projectNames = indexProjectKey.split('\n')
    async function fetchHistoryIndex() {
      const batches: string[][] = []
      for (let i = 0; i < projectNames.length; i += HISTORY_INDEX_BATCH_SIZE) {
        batches.push(projectNames.slice(i, i + HISTORY_INDEX_BATCH_SIZE))
      }
      const parts = await Promise.all(batches.map(async batch => {
        const response = await fetch(`${ASSET_BASE}/api/projects/history/shadow/index`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ projects: batch }),
          signal: controller.signal,
        })
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        return response.json()
      }))
      return parts.reduce((acc, data) => {
        const oldest = Number.isFinite(data.oldest) ? data.oldest : null
        return {
          projects: { ...acc.projects, ...(data.projects || {}) },
          oldest: oldest == null ? acc.oldest : (acc.oldest == null ? oldest : Math.min(acc.oldest, oldest)),
        }
      }, { projects: {}, oldest: null } as ProjectHistoryIndex)
    }
    fetchHistoryIndex()
      .then(data => {
        setHistoryError(null)
        setHistoryIndex(data)
      })
      .catch(error => {
        // Best effort: keep the index usable if history indexing is unavailable.
        if (error.name !== 'AbortError') {
          setHistoryError('Project history unavailable')
          console.warn('[app] project history index fetch failed:', error.message)
        }
      })
    return () => controller.abort()
  }, [indexProjectKey])

  // Agent reports are artifacts, not projects. 560 of 626 manifest entries are
  // `report-*`, so listing them turns the project index into a task list.
  // Base entries carry every structural filter but no search and no book
  // grouping yet — search and grouping apply when rows render below.
  const documentEntries = Object.entries({ ...manifest, ...restoredProjects })
    .filter(([key]) => !hiddenKeys.has(key) && !key.startsWith('report-'))
  const indexTags = useIndexTags(ASSET_BASE, identity.id, documentEntries.map(([key]) => key),
    Object.fromEntries(Object.entries(meta).map(([key, info]) => [key, info.indexTags || {}])),
    (key, indexTags) => setMeta(old => ({ ...old, [key]: { ...old[key], indexTags } })))
  // Bound enclosing directories can group documents without a rendered page.
  const associationOnlyKeys = new Set([...directoryParentKeys].filter(parent =>
    !documentEntries.some(([key]) => key === parent)
    && documentEntries.some(([key]) => directoryParents[key] === parent)))
  const baseEntries: [string, DocConfig][] = [
    ...documentEntries,
    ...[...associationOnlyKeys].map(key => [key, { name: key, pages: 0, basePath: '' }] as [string, DocConfig]),
  ]
    .sort(([keyA, configA], [keyB, configB]) => {
      const starA = starredKeys.has(keyA) || !!configA.starred
      const starB = starredKeys.has(keyB) || !!configB.starred
      if (starA !== starB) return starA ? -1 : 1
      return String(meta[keyB]?.lastBuild || configB.lastBuild || '')
        .localeCompare(String(meta[keyA]?.lastBuild || configA.lastBuild || ''))
    })
  const baseEntriesByKey: Record<string, DocConfig> = Object.fromEntries(baseEntries)
  // Ordinary archived projects stay out of containers. Only the primary
  // collection's explicit completed members keep read/presentation rows;
  // their normal document configs are fetched without widening this picker.
  const addressableByKey: Record<string, DocConfig> = Object.fromEntries(Object.entries({ ...manifest, ...restoredProjects }))

  // The served collection made effective against this index load: a member the
  // server calls linked but this manifest cannot resolve is unlinked here, by
  // name, instead of vanishing from the container and the open path silently.
  // A stale load heals on reload; a deleted project reads as what it is.
  const effectiveCollections = bookCollections.map(collection => ({
    ...collection,
    members: collection.members.map(member => (
      member.state === 'linked' && !member.completed && addressableByKey[member.name] === undefined
        ? { ...member, state: 'no-project' as const }
        : member
    )),
  }))

  // A checkout inside another project is an item, even when its source closure
  // includes the enclosing book's manifest. Only the primary book overrides
  // directory nesting. An archived or hidden owner cannot anchor a container.
  const anchoredByOwner: Record<string, BookCollection> = Object.fromEntries(
    effectiveCollections
      .filter(collection => baseEntriesByKey[collection.owner]
        && (collection.primary || !directoryParents[collection.owner]))
      .map(collection => [collection.owner, collection]),
  )
  // The primary book keeps its linked members in manifest order, including
  // chapters whose checkouts also have a directory parent. Other collections
  // defer to directory grouping. A
  // member of several collections renders under each and still leaves the top
  // level. Unlinked members have no project row anywhere; they render only as
  // container children below, never dropped.
  const groupedNames = Object.values(anchoredByOwner).flatMap(collection =>
    collection.members.filter(member => member.state === 'linked'
      && (collection.primary || !Object.hasOwn(directoryParents, member.name))).map(member => member.name),
  )

  const rowMatches = (key: string, config: DocConfig, extra?: string) =>
    indexTags.matches(key) && matchesProjectSearchQuery(key, config, historyIndex?.projects[key], parsedSearch, extra)
  const memberTitles = new Map(effectiveCollections.flatMap(book => book.members.map(member => [member.name, member.title] as const)))
  const unlinkedMatches = (member: { name: string; title: string }) =>
    !indexTags.active && (parsedSearch.clauses.length === 0 ||
    parsedSearch.clauses.some(clause => matchesProjectSearchText(member.name, member.title, clause.text)))
  const containerMatches = (collection: BookCollection): boolean => {
    const ownerConfig = baseEntriesByKey[collection.owner]
    if (ownerConfig && rowMatches(collection.owner, ownerConfig)) return true
    return collection.members.some(member => {
      if (member.state === 'linked' && !member.completed) {
        const config = baseEntriesByKey[member.name]
        // The shown title is the member title, so it joins the haystack: a
        // search for the visible string must match the row showing it.
        return !!config && rowMatches(member.name, config, member.title)
      }
      return unlinkedMatches(member)
    })
  }

  type BookPartRowMeta =
    | { role: 'part-header'; partKey: string; childCount: number; expanded: boolean; foldable: boolean }
    | { role: 'part-child'; partKey: string }
  type IndexRow =
    | { kind: 'project'; key: string; config: DocConfig }
    | { kind: 'container'; owner: string; collection: BookCollection; expanded: boolean; partCount: number }
    | { kind: 'child'; owner: string; key: string; config: DocConfig; memberTitle: string; partMeta?: BookPartRowMeta }
    | { kind: 'completed'; owner: string; member: BookCollectionMember; partMeta?: BookPartRowMeta }
    | { kind: 'unlinked'; owner: string; member: { name: string; title: string; item: string; state: string }; partMeta?: BookPartRowMeta }
  const filtering = Boolean(search.trim()) || indexTags.active
  const directoryVisibleKeys = new Set(projectPickerRows(baseEntries.filter(([key]) => !groupedNames.includes(key)).map(([key]) => key), directoryParents,
    key => rowMatches(key, baseEntriesByKey[key])).map(row => row.project))
  const orderedRows: IndexRow[] = baseEntries.flatMap(([key, config]): IndexRow[] => {
    const rows: IndexRow[] = []
    const collection = anchoredByOwner[key]
    // One entry for the book: the container replaces the owner project row
    // rather than sitting beside it. The owner as a project is not openable
    // from the index — a book is not a project and keeps no project row.
    const showContainer = !!collection && (containerMatches(collection) || directoryVisibleKeys.has(key))
    if (showContainer) {
      const eligibleMembers = collection.members.filter(member => {
        if (member.completed) return true
        if (member.state === 'linked') {
          if (!collection.primary && Object.hasOwn(directoryParents, member.name)) return false
          return Boolean(baseEntriesByKey[member.name])
        }
        return true
      })
      const memberMatches = (member: BookCollectionMember) => {
        if (member.completed) return unlinkedMatches(member)
        if (member.state === 'linked') {
          const childConfig = baseEntriesByKey[member.name]
          return Boolean(childConfig) && rowMatches(member.name, childConfig, member.title)
        }
        return unlinkedMatches(member)
      }
      const { partCount } = groupBookIndexMembers(key, eligibleMembers)
      const visibleMembers = (expandedBooks.has(key) || filtering)
        ? visibleBookMembers(key, eligibleMembers, { expandedParts, filtering, matches: memberMatches })
        : []
      const bookExpanded = expandedBooks.has(key) || (filtering && visibleMembers.length > 0)
      rows.push({ kind: 'container', owner: key, collection, expanded: bookExpanded, partCount })
      if (bookExpanded) {
        for (const item of visibleMembers) {
          const { member } = item
          const partMeta: BookPartRowMeta | undefined = item.role === 'part-header'
            ? {
                role: 'part-header',
                partKey: item.partKey!,
                childCount: item.childCount ?? 0,
                expanded: Boolean(item.expanded),
                foldable: Boolean(item.foldable),
              }
            : item.role === 'part-child'
              ? { role: 'part-child', partKey: item.partKey! }
              : undefined
          if (member.completed) {
            rows.push({ kind: 'completed', owner: key, member, partMeta })
          } else if (member.state === 'linked') {
            const childConfig = baseEntriesByKey[member.name]
            if (childConfig) {
              rows.push({ kind: 'child', owner: key, key: member.name, config: childConfig, memberTitle: member.title, partMeta })
            }
          } else {
            rows.push({ kind: 'unlinked', owner: key, member, partMeta })
          }
        }
      }
    }
    if (!showContainer && !groupedNames.includes(key) && directoryVisibleKeys.has(key)) rows.push({ kind: 'project', key, config })
    return rows
  })
  // The primary book pins above everything else: its container, its chapters,
  // and its own owner row move as one contiguous group to the front, in their
  // existing relative order. Nothing else moves. Rows are contiguous per
  // owner by the flatMap above, so a stable partition keeps every group
  // whole; with no primary collection this is the identity.
  const primaryOwners = new Set(
    effectiveCollections.filter(collection => collection.primary).map(collection => collection.owner),
  )
  const rowAnchor = (row: IndexRow): string => row.kind === 'project' ? row.key : row.owner
  const bookOrderedRows: IndexRow[] = primaryOwners.size === 0
    ? orderedRows
    : [...orderedRows.filter(row => primaryOwners.has(rowAnchor(row))), ...orderedRows.filter(row => !primaryOwners.has(rowAnchor(row)))]
  const directoryRows = projectPickerRows([...new Set(bookOrderedRows.map(rowAnchor))], directoryParents)
  const rowsByAnchor = new Map<string, IndexRow[]>()
  for (const row of bookOrderedRows) {
    const anchor = rowAnchor(row)
    const rows = rowsByAnchor.get(anchor) || []
    rows.push(row)
    rowsByAnchor.set(anchor, rows)
  }
  let foldedDepth = Infinity
  const visibleDirectoryRows = directoryRows.filter(({ project, depth }) => {
    if (!indexTags.active && !search.trim() && depth > foldedDepth) return false
    foldedDepth = Infinity
    if (!search.trim() && (associationOnlyKeys.has(project) || Boolean(anchoredByOwner[project])) && !expandedBooks.has(project)) foldedDepth = depth
    return true
  })
  const directoryOrderRows = visibleDirectoryRows.flatMap(({ project, depth }) =>
    (rowsByAnchor.get(project) || []).map(row => ({ ...row, depth })))
  // Unfolded, a book lists the projects filed under it first, newest first as
  // everywhere on the index: this week's decks and homework are made there and
  // never join the book's chapter list. Its chapters follow, in book order.
  const isChapterRow = (row: IndexRow) => row.kind === 'child' || row.kind === 'completed' || row.kind === 'unlinked'
  const renderedRows: typeof directoryOrderRows = []
  for (let at = 0; at < directoryOrderRows.length;) {
    const row = directoryOrderRows[at]
    if (row.kind !== 'container') { renderedRows.push(row); at++; continue }
    // The container's own chapter rows come first at its depth, then the
    // projects filed under it, one level deeper.
    let end = at + 1
    while (end < directoryOrderRows.length && isChapterRow(directoryOrderRows[end]) && rowAnchor(directoryOrderRows[end]) === row.owner) end++
    const chapters = directoryOrderRows.slice(at + 1, end)
    const filedStart = end
    while (end < directoryOrderRows.length && directoryOrderRows[end].depth > row.depth) end++
    renderedRows.push(row, ...directoryOrderRows.slice(filedStart, end), ...chapters)
    at = end
  }

  const visibleEntries = renderedRows
    .filter(row => row.kind === 'project' || row.kind === 'child')
    .filter(row => !associationOnlyKeys.has(row.key))
    .map(row => [row.key, row.config] as [string, DocConfig])
  const visibleProjectNames = visibleEntries.map(([key]) => key)
  const visibleProjectKey = visibleProjectNames.join('\n')
  // Plain computation, not a memo: its inputs are rebuilt every render, so a
  // memo over them never hits — and the compiler cannot preserve one whose
  // inputs also render. Behavior is identical either way.
  const projectAgents: Record<string, FleetAgentDirectoryRowModel[]> = {}
  for (const [project] of visibleEntries) {
    projectAgents[project] = agentRows
      .filter(row => !row.agent?.parent_agent_id && projectLabelMatches(row, project))
      .slice(0, AGENT_CELL_RENDER_CAP)
  }
  const selectedAgent = useMemo(() => {
    if (!selectedAgentId) return null
    return agentRows.find(row => row.id === selectedAgentId || row.exactName === selectedAgentId) || null
  }, [agentRows, selectedAgentId])
  // The dep array is narrowed to `.exactName` on purpose, and `exhaustive-deps`
  // will tell you it is incomplete. It is not: `fleetChatFilterForAgent` reads
  // `row.exactName` and nothing else, so this is every value the closure
  // consumes. The rule tracks whole identifiers and cannot express
  // "only this property," which is why it ships as a warning.
  //
  // Widening it to `selectedAgent` is a regression, not a cleanup. This filter
  // feeds the `subscribeChat` effect below, and `agentRows` rebuilds its row
  // objects on every refresh — so depending on the object identity recomputes
  // the filter continuously, and tears down and re-establishes the index chat
  // subscription with it.
  const chatDefaultMode = useSyncExternalStore(subscribePref, () => getPref('fleet-chat-default-mode'))
  const humanChatLabel = identity.name || identity.id || ''
  const selectedAgentFilter = useMemo(
    () => fleetChatFilterForAgent(selectedAgent, humanChatLabel, chatDefaultMode)
      || (selectedAgentId ? fleetChatTargetForMode(humanChatLabel, selectedAgentId, chatDefaultMode).filter : null),
    [selectedAgent?.exactName, selectedAgentId, humanChatLabel, chatDefaultMode],
  )
  const [chromeChatOverride, setChromeChatOverride] = useState<{
    agentName: string | null
    filter: FleetChatFilter
  } | null>(null)
  const messageLinkActive = Boolean(initialMessageLink)
  const messageLinkFilter = initialMessageLink?.status === 'ready' ? initialMessageLink.filter : ([] as FleetChatFilter)
  // Resolved once, when identity lands. Suppressed when a `?message=` deep
  // link is active so we never override it (or its error) with an arbitrary agent.
  const [initialChatAgentId, setInitialChatAgentId] = useState<string | null>(null)
  useEffect(() => {
    if (!identity.id || messageLinkActive) return
    let live = true
    void resolveInitialChatAgent(identity.id).then(id => { if (live) setInitialChatAgentId(id) })
    return () => { live = false }
  }, [identity.id, messageLinkActive])
  // Two memos rather than one, because `agentRows` rebuilds on every roster
  // refresh: this one returns a string, so its value stops changing once the
  // roster knows the agent, and the filter below is keyed on that string instead
  // of on the churning array. A bare fleet id is addressable too — the filter
  // grammar takes one — so an agent the roster has not paged in yet still works,
  // it just reads as an id until it does.
  const initialChatAgentName = useMemo(
    () => {
      if (!initialChatAgentId) return null
      const row = agentRows.find(candidate => candidate.id === initialChatAgentId)
      return inboxDmLabel(initialChatAgentId, row?.exactName)
    },
    [initialChatAgentId, agentRows],
  )
  const initialChatFilter = useMemo(
    () => (initialChatAgentName ? fleetChatTargetForMode(humanChatLabel, initialChatAgentName, chatDefaultMode).filter : [] as FleetChatFilter),
    [initialChatAgentName, humanChatLabel, chatDefaultMode],
  )
  const defaultIndexTrafficMode = useMemo(
    () => fleetChatTargetForMode(humanChatLabel, 'probe', chatDefaultMode).trafficMode,
    [humanChatLabel, chatDefaultMode],
  )
  const selectedAgentName = selectedAgent?.exactName ?? null
  const chromeChatFilter = chromeChatOverride?.agentName === selectedAgentName
    ? chromeChatOverride.filter
    : selectedAgentFilter || (messageLinkActive ? messageLinkFilter : initialChatFilter)
  useEffect(() => {
    const controller = new AbortController()
    const requested = requestedHistoriesRef.current
    const projectNames = (visibleProjectKey ? visibleProjectKey.split('\n') : [])
      .filter(name => !requested.has(name))
    if (projectNames.length === 0) return
    // Track names still awaiting a batch response so a superseding run only
    // re-requests unfinished batches while keeping completed batches loaded.
    const pending = new Set(projectNames)
    for (const name of projectNames) requested.add(name)
    async function fetchChangelogs() {
      for (let i = 0; i < projectNames.length; i += HISTORY_CHANGELOG_BATCH_SIZE) {
        const batch = projectNames.slice(i, i + HISTORY_CHANGELOG_BATCH_SIZE)
        const response = await fetch(`${ASSET_BASE}/api/projects/history/shadow/changelog/batch`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ projects: batch }),
          signal: controller.signal,
        })
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        const data = await response.json()
        if (controller.signal.aborted) return
        for (const name of batch) pending.delete(name)
        setHistoryError(null)
        setChangelogs(current => ({ ...current, ...(data.projects || {}) }))
      }
    }
    fetchChangelogs()
      .catch(error => {
        if (controller.signal.aborted || error.name === 'AbortError') return
        for (const name of pending) requested.delete(name)
        pending.clear()
        setHistoryError('History unavailable')
        console.warn('[app] project history batch fetch failed:', error.message)
      })
    return () => {
      controller.abort()
      for (const name of pending) requested.delete(name)
      pending.clear()
    }
  }, [visibleProjectKey])

  const timeRange = historyIndex?.oldest
    ? { oldest: historyIndex.oldest, newest: timeAxisNow }
    : null

  const dateTicks = timeRange ? logAgeDateTicks(timeRange) : []

  const archivedFiltered = archived
    .filter(p => !indexTags.active || indexTags.matches(p.name))
    .filter(p => !restoredKeys.has(p.name))
    .filter(p => parsedSearch.clauses.some(clause => matchesProjectSearchText(p.name, p.title || p.name, clause.text)))

  const archiveProject = (key: string, e?: React.MouseEvent | React.PointerEvent) => {
    e?.stopPropagation()
    pointerSwiped.current = true
    setDragPreview(null)
    const wasRestored = restoredKeys.has(key)
    const wasListed = archived.some(p => p.name === key)
    const restoredConfig = restoredProjects[key]
    setBookItemErrors(prev => ({ ...prev, [key]: '' }))
    setHiddenKeys(prev => new Set(prev).add(key))
    setRestoredKeys(prev => {
      if (!prev.has(key)) return prev
      const next = new Set(prev)
      next.delete(key)
      return next
    })
    setArchived(prev => (
      prev.some(p => p.name === key)
        ? prev
        : [...prev, {
          name: key,
          title: manifest[key]?.name || restoredProjects[key]?.name || key,
          starred: starredKeys.has(key) || !!manifest[key]?.starred || !!restoredProjects[key]?.starred,
        }]
    ))
    setRestoredProjects(prev => {
      if (!prev[key]) return prev
      const next = { ...prev }
      delete next[key]
      return next
    })
    fetch(`${ASSET_BASE}/api/projects/${key}/archive`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ archived: true }),
    }).then(requireProjectUpdate).catch(error => {
      setHiddenKeys(prev => { const next = new Set(prev); next.delete(key); return next })
      if (wasRestored) setRestoredKeys(prev => new Set(prev).add(key))
      if (!wasListed) setArchived(prev => prev.filter(p => p.name !== key))
      if (restoredConfig) setRestoredProjects(prev => ({ ...prev, [key]: restoredConfig }))
      setBookItemErrors(prev => ({ ...prev, [key]: String(error) }))
    })
  }

  const restoreProject = (key: string, e?: React.MouseEvent | React.PointerEvent) => {
    e?.stopPropagation()
    pointerSwiped.current = true
    setDragPreview(null)
    setBookItemErrors(prev => ({ ...prev, [key]: '' }))
    setHiddenKeys(prev => { const next = new Set(prev); next.delete(key); return next })
    setRestoredKeys(prev => new Set(prev).add(key))
    const archivedProject = archived.find(p => p.name === key)
    if (archivedProject) {
      setRestoredProjects(prev => ({
        ...prev,
        [key]: {
          name: archivedProject.title || archivedProject.name,
          pages: 1,
          basePath: `${ASSET_BASE}/docs/${key}/`,
          format: 'markdown',
          starred: archivedProject.starred,
        },
      }))
    }
    fetch(`${ASSET_BASE}/api/projects/${key}/archive`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ archived: false }),
    }).then(requireProjectUpdate).catch(error => {
      setBookItemErrors(prev => ({ ...prev, [key]: String(error) }))
      setRestoredKeys(prev => { const next = new Set(prev); next.delete(key); return next })
      setRestoredProjects(prev => {
        if (!prev[key]) return prev
        const next = { ...prev }
        delete next[key]
        return next
      })
    })
  }

  const starProject = (key: string, archivedRow: boolean, e?: React.MouseEvent | React.PointerEvent) => {
    e?.stopPropagation()
    pointerSwiped.current = true
    setDragPreview(null)
    const wasStarred = starredKeys.has(key) || !!manifest[key]?.starred
    const nextStarred = archivedRow ? true : !wasStarred
    setBookItemErrors(prev => ({ ...prev, [key]: '' }))
    setStarredKeys(prev => {
      const next = new Set(prev)
      if (nextStarred) next.add(key)
      else next.delete(key)
      return next
    })
    if (archivedRow) {
      setRestoredKeys(prev => new Set(prev).add(key))
      const archivedProject = archived.find(p => p.name === key)
      if (archivedProject) {
        setRestoredProjects(prev => ({
          ...prev,
          [key]: {
            name: archivedProject.title || archivedProject.name,
            pages: 1,
            basePath: `${ASSET_BASE}/docs/${key}/`,
            format: 'markdown',
            starred: true,
          },
        }))
      }
    }
    fetch(`${ASSET_BASE}/api/projects/${key}/star`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ starred: nextStarred }),
    }).then(requireProjectUpdate).catch(error => {
      setBookItemErrors(prev => ({ ...prev, [key]: String(error) }))
      setStarredKeys(prev => {
        const next = new Set(prev)
        if (wasStarred) next.add(key)
        else next.delete(key)
        return next
      })
      if (archivedRow) {
        setRestoredKeys(prev => { const next = new Set(prev); next.delete(key); return next })
        setRestoredProjects(prev => {
          if (!prev[key]) return prev
          const next = { ...prev }
          delete next[key]
          return next
        })
      }
    })
  }

  const onRowPointerDown = (key: string, archivedRow: boolean, e: React.PointerEvent) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return
    pointerSwiped.current = false
    pointerStart.current = { key, x: e.clientX, y: e.clientY, archived: archivedRow, dx: 0, action: null }
  }

  const onRowPointerMove = (key: string, e: React.PointerEvent) => {
    const start = pointerStart.current
    if (!start || start.key !== key) return
    const dx = e.clientX - start.x
    const dy = e.clientY - start.y
    if (Math.abs(dx) < 18 || Math.abs(dx) < Math.abs(dy) * 1.4) {
      pointerStart.current = { ...start, dx, action: null }
      if (dragPreview?.key === key) setDragPreview(null)
      return
    }
    const action = dx > 0 ? 'star' : 'archive'
    pointerStart.current = { ...start, dx, action }
    setDragPreview({ key, action, dx: Math.max(-96, Math.min(96, dx)) })
  }

  const onRowPointerEnd = (key: string, e: React.PointerEvent) => {
    const start = pointerStart.current
    pointerStart.current = null
    setDragPreview(null)
    if (!start || start.key !== key || !start.action || Math.abs(start.dx) < 72) return
    pointerSwiped.current = true
    if (start.action === 'star') {
      starProject(key, start.archived, e)
    } else if (start.archived) {
      restoreProject(key, e)
    } else {
      archiveProject(key, e)
    }
  }

  const onRowClick = (key: string, config: DocConfig) => {
    if (pointerSwiped.current) {
      pointerSwiped.current = false
      return
    }
    onSelect(key, config)
  }

  const openHistoryPoint = (project: string, commit: ChangelogCommit, page: number) => {
    const url = new URL(window.location.href)
    const place = new URLSearchParams(projectLinkHref({ project, history: commit.hash, page }).slice(2))
    for (const [name, value] of place) url.searchParams.set(name, value)
    window.location.assign(url.toString())
  }

  // Collection-derivation failures render through the existing row-health
  // treatment on the preserved owner row, naming owner/revision/cause. Server
  // sync health wins when both speak; a derivation failure never overrides it.
  const bookErrorByOwner: Record<string, string> = Object.fromEntries(bookCollectionErrors.map(e => [e.owner, e.cause]))
  const toggleBook = (owner: string) => {
    setExpandedBooks(prev => {
      const next = new Set(prev)
      if (next.has(owner)) next.delete(owner)
      else next.add(owner)
      writeSessionStringSet(INDEX_EXPANDED_BOOKS_KEY, next)
      return next
    })
  }
  const togglePart = (partKey: string) => {
    setExpandedParts(prev => {
      const next = toggleBookPart(prev, partKey)
      writeSessionStringSet(INDEX_EXPANDED_PARTS_KEY, next)
      return next
    })
  }

  const duplicateTitles = duplicateProjectTitles([
    ...projectChoices,
    ...archived,
    ...baseEntries.map(([name, config]) => ({ name, title: config.name })),
    ...Object.values(anchoredByOwner).flatMap(collection => [
      { name: collection.owner, title: collection.title }, ...collection.members,
    ]),
  ])
  const pickerTitle = (name: string, title: string) => duplicateTitles.has(title) ? `${title} (${name})` : title

  const openCompletedBookItem = async (key: string) => {
    try {
      const config = await fetchDocConfig(key)
      if (!config) throw new Error(`${key}: retained page is unavailable`)
      onSelect(key, config)
    } catch (error) { setBookItemErrors(previous => ({ ...previous, [key]: String(error) })) }
  }

  const partRowClass = (partMeta?: BookPartRowMeta) => {
    if (!partMeta) return ''
    if (partMeta.role === 'part-child') return ' book-part-child-row'
    return partMeta.foldable ? ' book-part-row book-part-row--foldable' : ' book-part-row'
  }
  const partCountText = (partMeta?: BookPartRowMeta) =>
    partMeta?.role === 'part-header' && partMeta.childCount > 0
      ? `${partMeta.childCount} ${partMeta.childCount === 1 ? 'item' : 'items'}`
      : ''

  const renderProjectRow = (
    key: string,
    config: DocConfig,
    reactKey: string,
    extraClass = '',
    displayName?: string,
    depth = 0,
    partMeta?: BookPartRowMeta,
  ) => {
    // A collection-derivation failure surfaces on its owner row unless the
    // server already reports the project broken — it is never hidden behind
    // a healthy sync state, and server breakage keeps its own message.
    const serverHealth = docHealth[key]
    const health = (serverHealth && !serverHealth.ok)
      ? serverHealth
      : (bookErrorByOwner[key] !== undefined
        ? { ok: false, error: bookErrorByOwner[key] }
        : serverHealth)
    const isBroken = health && !health.ok
    const isStarred = starredKeys.has(key) || !!config.starred
    const preview = dragPreview?.key === key ? dragPreview : null
    const changelog = changelogs[key]
    const hasPageEdits = changelog?.commits.some(commit => commit.changedPages.length > 0)
    const labelText = pickerTitle(key, displayName || config.name || key)
    const countLabel = partCountText(partMeta)
    return (
      <div
        key={reactKey}
        className={`project-index-row${extraClass}${partRowClass(partMeta)}${isBroken ? ' picker-row-broken' : ''}${isStarred ? ' project-index-row-starred' : ''}${preview ? ` is-swiping is-swiping-${preview.action}` : ''}`}
        data-book-part-key={partMeta?.partKey}
        style={preview ? { transform: `translateX(${preview.dx}px)` } : undefined}
        onPointerDown={(e) => onRowPointerDown(key, false, e)}
        onPointerMove={(e) => onRowPointerMove(key, e)}
        onPointerUp={(e) => onRowPointerEnd(key, e)}
        onPointerCancel={() => { pointerStart.current = null; setDragPreview(null) }}
        onClick={() => onRowClick(key, config)}
      >
        <div
          className="project-index-name"
          style={depth ? { paddingLeft: 10 + depth * 18 } : undefined}
          // Whether saves reached the project could not be asked just now:
          // said quietly, never as a red row.
          title={health?.sync === 'unknown' ? `Sync state unknown: ${health.reason}` : undefined}
        >
          {partMeta?.role === 'part-header' && partMeta.foldable && (
            <BookPartFoldButton
              partKey={partMeta.partKey}
              partTitle={labelText}
              expanded={partMeta.expanded}
              onToggle={togglePart}
            />
          )}
          {isBroken && <span className="picker-health-dot" title={health.error || 'Sync error'} />}
          <a href={`?project=${key}`} onClick={e => e.preventDefault()}>{labelText}</a>
          <span className="picker-date">
            {countLabel && <span className="book-part-count">{countLabel} · </span>}
            {relativeTime(meta[key]?.lastBuild || config.lastBuild)}{displayName && displayName !== key ? ` · ${key}` : ''}
          </span>
          {tagState === 'ready' && indexTags.button(key)}
          {isBroken && <span className="picker-error-hint">{health.error?.substring(0, 60)}</span>}
        </div>
        <ProjectAgentCell
          rows={projectAgents[key] || []}
          selectedAgentId={selectedAgentId}
          onSelectAgent={(row) => {
            setSelectedAgentId(row.id || row.exactName)
            setChromeChatOverride(null)
            if (conversationalTrial) scrollBackToChat()
          }}
        />
        <div className="project-index-history">
          {!changelog && !historyError && (
            <span className="project-index-history-loading">Loading history...</span>
          )}
          {changelog && !hasPageEdits && !changelog.error && !historyError && (
            <span className="project-index-history-loading">No page edits</span>
          )}
          {changelog && hasPageEdits && timeRange && (
            <SpaceTimeDots
              changelog={changelog}
              timeRange={timeRange}
              timeScale="log-age"
              showPageLabels={false}
              className="project-index-spacetime"
              onSelect={(commit, page) => openHistoryPoint(key, commit, page)}
            />
          )}
          {(historyError || changelog?.error) && (
            <span className="project-index-history-status">
              {changelog?.error || historyError}
            </span>
          )}
        </div>
        <div className="project-row-actions" onPointerDown={e => e.stopPropagation()}>
          <button
            className={`project-row-action project-row-star${isStarred ? ' is-active' : ''}`}
            title={isStarred ? 'Unstar' : 'Star'}
            aria-label={isStarred ? 'Unstar project' : 'Star project'}
            onClick={(e) => starProject(key, false, e)}
          >★</button>
          <button
            className="project-row-action project-row-archive"
            title="Archive"
            aria-label="Archive project"
            onClick={(e) => archiveProject(key, e)}
          >×</button>
        </div>
      </div>
    )
  }

  const renderAssociationRow = (key: string, depth: number) => {
    const expanded = expandedBooks.has(key) || !!search.trim()
    const count = documentEntries.filter(([name]) => directoryParents[name] === key && !groupedNames.includes(name)).length
    return (
      <div key={`association:${key}`} className="project-index-row book-container-row"
        role="button" tabIndex={0} aria-expanded={expanded}
        aria-label={`${expanded ? 'Fold' : 'Unfold'} ${key} projects`}
        onClick={() => toggleBook(key)}
        onKeyDown={event => {
          if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); toggleBook(key) }
        }}>
        <div className="project-index-name" style={depth ? { paddingLeft: 10 + depth * 18 } : undefined}>
          <span className="book-container-fold">{expanded ? '▾' : '▸'}</span>
          <span>{key}</span>
          <span className="picker-date">{count} projects</span>
        </div>
        <ProjectAgentCell rows={projectAgents[key] || []} selectedAgentId={selectedAgentId}
          onSelectAgent={row => {
            setSelectedAgentId(row.id || row.exactName)
            setChromeChatOverride(null)
            if (conversationalTrial) scrollBackToChat()
          }} />
      </div>
    )
  }

  const renderContainerRow = (owner: string, collection: BookCollection, depth = 0, expanded = expandedBooks.has(owner), partCount = 0) => {
    const displayTitle = collection.title || 'Untitled'
    // The container carries the errors the suppressed owner row used to: a
    // collection that could not be derived, or an owner the server reports
    // broken. Server breakage keeps its own message, as on project rows.
    const serverHealth = docHealth[owner]
    const health = (serverHealth && !serverHealth.ok)
      ? serverHealth
      : (bookErrorByOwner[owner] !== undefined
        ? { ok: false, error: bookErrorByOwner[owner] }
        : serverHealth)
    const isBroken = health && !health.ok
    return (
      <div
        key={`book:${owner}`}
        className={`project-index-row book-container-row${isBroken ? ' picker-row-broken' : ''}`}
        onClick={() => onOpenBook(collection)}
        title={`Open ${displayTitle} as a continuous book (from ${owner}@${collection.manifestRev.slice(0, 8)})`}
      >
        <div className="project-index-name" style={depth ? { paddingLeft: 10 + depth * 18 } : undefined}>
          <button
            type="button"
            className="book-container-fold book-container-fold-button"
            onClick={(e) => { e.stopPropagation(); toggleBook(owner) }}
            aria-expanded={expanded}
            aria-label={expanded ? 'Fold chapters' : 'Unfold chapters'}
            title={expanded ? 'Fold chapters' : 'Unfold chapters'}
          >{expanded ? '▾' : '▸'}</button>
          {isBroken && <span className="picker-health-dot" title={health.error || 'Sync error'} />}
          <a href={`?project=${owner}`} onClick={e => e.preventDefault()}>{pickerTitle(owner, displayTitle)}</a>
          <span className="picker-date">
            {partCount > 0 ? `${partCount} ${partCount === 1 ? 'part' : 'parts'} · ` : ''}
            {collection.members.length} chapters · {owner}
          </span>
          {tagState === 'ready' && indexTags.button(owner)}
          {!collection.title && (
            <span className="picker-date">No book title declared</span>
          )}
          {isBroken && <span className="picker-error-hint">{health.error?.substring(0, 60)}</span>}
        </div>
        <div className="project-index-agents" />
        <div className="project-index-history" />
        <div className="project-row-actions" />
      </div>
    )
  }

  const renderUnlinkedRow = (owner: string, member: { name: string; title: string; state: string }, partMeta?: BookPartRowMeta) => {
    const labelText = pickerTitle(member.name, member.title)
    const countLabel = partCountText(partMeta)
    return (
      <div
        key={`book:${owner}:${member.name}`}
        className={`project-index-row book-child-row book-unlinked-row${partRowClass(partMeta)}`}
        data-book-part-key={partMeta?.partKey}
        title={member.state === 'no-project'
          ? `${member.name}: the manifest names it, but no such project exists`
          : member.state === 'unbound'
            ? `${member.name}: a project by that name binds this manifest item, but no live checkout is bound to it`
            : `${member.name}: a project by that name exists, but it is not bound to this manifest item`}
      >
        <div className="project-index-name">
          {partMeta?.role === 'part-header' && partMeta.foldable && (
            <BookPartFoldButton
              partKey={partMeta.partKey}
              partTitle={labelText}
              expanded={partMeta.expanded}
              onToggle={togglePart}
            />
          )}
          <span className="picker-health-dot" title="Unlinked chapter" />
          <span className="picker-archived-name">{labelText}</span>
          <span className="picker-date">
            {countLabel && <span className="book-part-count">{countLabel} · </span>}
            {member.state === 'no-project' ? 'No project' : member.state === 'unbound' ? 'Not bound' : 'Root mismatch'}
          </span>
        </div>
        <div className="project-index-agents" />
        <div className="project-index-history" />
        <div className="project-row-actions" />
      </div>
    )
  }

  const renderCompletedRow = (owner: string, member: BookCollectionMember, partMeta?: BookPartRowMeta) => {
    const labelText = pickerTitle(member.name, member.title)
    const countLabel = partCountText(partMeta)
    return (
      <div
        key={`book:${owner}:${member.name}`}
        className={`project-index-row book-child-row book-completed-row${partRowClass(partMeta)}`}
        data-book-part-key={partMeta?.partKey}
        onClick={() => void openCompletedBookItem(member.name)}
      >
        <div className="project-index-name">
          {partMeta?.role === 'part-header' && partMeta.foldable && (
            <BookPartFoldButton
              partKey={partMeta.partKey}
              partTitle={labelText}
              expanded={partMeta.expanded}
              onToggle={togglePart}
            />
          )}
          <a href={`?project=${encodeURIComponent(member.name)}`} onClick={event => { event.preventDefault(); event.stopPropagation(); void openCompletedBookItem(member.name) }}>{labelText}</a>
          <span className="picker-date">
            {countLabel && <span className="book-part-count">{countLabel} · </span>}
            Completed · Read
          </span>
          {bookItemErrors[member.name] && <span className="picker-error-hint" role="alert">{bookItemErrors[member.name]}</span>}
        </div>
        <div className="project-index-agents" />
        <div className="project-index-history" />
        <div className="project-row-actions" />
      </div>
    )
  }

  const moveProjectChoices: ProjectMoveChoice[] = documentEntries
    .filter(([key]) => !associationOnlyKeys.has(key))
    .map(([key, config]) => ({ key, title: pickerTitle(key, config.name || key) }))
    .sort((a, b) => a.title.localeCompare(b.title))

  const convSearchResults = (() => {
    const q = convSearch.trim().toLowerCase()
    if (!q) return [] as Array<
      | { kind: 'project'; key: string; title: string; config: DocConfig }
      | { kind: 'book'; key: string; title: string; collection: BookCollection }
    >
    const items: Array<
      | { kind: 'project'; key: string; title: string; config: DocConfig; score: number }
      | { kind: 'book'; key: string; title: string; collection: BookCollection; score: number }
    > = []
    for (const collection of effectiveCollections) {
      if (!anchoredByOwner[collection.owner]) continue
      const title = pickerTitle(collection.owner, collection.title || collection.owner)
      const haystack = `${collection.owner} ${title}`.toLowerCase()
      if (haystack.includes(q)) {
        items.push({
          kind: 'book',
          key: collection.owner,
          title,
          collection,
          score: title.toLowerCase().startsWith(q) || collection.owner.toLowerCase().startsWith(q) ? 0 : 1,
        })
      }
    }
    for (const [key, config] of documentEntries) {
      if (associationOnlyKeys.has(key) || anchoredByOwner[key]) continue
      const title = pickerTitle(key, config.name || key)
      const memberTitle = memberTitles.get(key) || ''
      const haystack = `${key} ${title} ${memberTitle}`.toLowerCase()
      if (haystack.includes(q)) {
        items.push({
          kind: 'project',
          key,
          title,
          config,
          score: key.toLowerCase() === q || title.toLowerCase() === q ? -1
            : (title.toLowerCase().startsWith(q) || key.toLowerCase().startsWith(q) ? 0 : 1),
        })
      }
    }
    items.sort((a, b) => a.score - b.score || a.title.localeCompare(b.title))
    return items.slice(0, 8)
  })()

  const openConvSearchItem = (item: (typeof convSearchResults)[number]) => {
    setConvSearchOpen(false)
    setConvSearch('')
    if (item.kind === 'book') onOpenBook(item.collection)
    else onSelect(item.key, item.config)
  }

  const jumpToProjects = () => {
    belowFoldRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }

  const scrollBackToChat = () => {
    pickerRootRef.current?.scrollTo({ top: 0, behavior: 'smooth' })
  }

  const exitConversationalTrial = () => {
    const nextUrl = new URL(window.location.href)
    if (nextUrl.searchParams.has('conversational')) {
      nextUrl.searchParams.delete('conversational')
      window.history.replaceState(window.history.state, '', nextUrl.toString())
    }
    setConversationalTrialSession(false)
    setPref('conversational-tlda-trial', false)
  }

  const handleSelectConversationalAgent = (agent: { id: string; name: string }) => {
    const id = agent.id || agent.name
    setSelectedAgentId(id)
    setChromeChatOverride(null)
    if (id && agent.name) {
      setBrowseConversations(prev => (
        prev.some(row => row.id === id) ? prev : [{ id, name: agent.name }, ...prev]
      ))
    }
  }

  const handleBrowseNewChat = async () => {
    if (browseCreatingChat) return
    setBrowseCreatingChat(true)
    setBrowseNewChatError(null)
    const names = [
      ...agentRows.map(r => r.exactName || r.displayName || ''),
      ...browseConversations.map(r => r.name),
    ]
    const result = await mintConversationalChatAgent(names)
    setBrowseCreatingChat(false)
    if (!result.ok) {
      setBrowseNewChatError(result.error)
      return
    }
    handleSelectConversationalAgent({ id: result.id, name: result.name })
    if (!isWideBrowseViewport) setBrowseSidebarOverride('closed')
  }

  const browseDisplayConversations = useMemo<BrowseConversationRow[]>(() => {
    const activeId = selectedAgent?.id || selectedAgentId || initialChatAgentId
    const activeName = selectedAgent?.exactName || initialChatAgentName
    if (!activeId || browseConversations.some(row => row.id === activeId || (activeName && row.name === activeName))) {
      return browseConversations
    }
    return [{ id: activeId, name: activeName || activeId }, ...browseConversations]
  }, [browseConversations, initialChatAgentId, initialChatAgentName, selectedAgent?.exactName, selectedAgent?.id, selectedAgentId])

  const toggleBrowseSidebar = () => {
    setBrowseSidebarOverride(curr => {
      const openNow = isWideBrowseViewport ? curr !== 'closed' : curr === 'open'
      return openNow ? 'closed' : 'open'
    })
  }

  const pickerStyle: CSSProperties = conversationalTrial && convViewportHeight
    ? { fontSize, ['--conv-vv-height' as string]: `${convViewportHeight}px` }
    : { fontSize }

  const indexProjectsContent = (
    <>
      <div className="project-index-search-row">
        {/* No autoFocus. Focus follows a deliberate action everywhere else in
            the app — the search shape focuses on applying an
            autocomplete, the agents panel on opening spawn — and never on
            mount. Focusing this on arrival raised the on-screen keyboard over
            the index before anyone had touched anything. */}
        <input
          className="picker-search"
          type="text"
          placeholder="Search projects..."
          value={search}
          onChange={e => setSearch(e.target.value)}
        />
        {tagState === 'ready' ? indexTags.controls(documentEntries.filter(([key, config]) =>
          rowMatches(key, config, memberTitles.get(key))).map(([key]) => key))
          : <div className="index-filters" role="status">{tagState === 'failed' ? 'Project tags unavailable' : 'Loading tags…'}</div>}
        {indexTags.editor}
      </div>

      <main>
        <div className="project-index">
          {bookCollectionsError && (
            <div className="project-index-books-error" role="alert">
              <span className="picker-error-hint">Book containers unavailable: {bookCollectionsError}</span>
            </div>
          )}
          <div className="project-index-axis" aria-hidden="true">
            <span className="project-index-axis-label">Project</span>
            <span className="project-index-axis-label">Agents</span>
            <div className="project-index-axis-ticks">
              {dateTicks.map(tick => (
                <span key={tick.timestamp} style={{ left: tick.left }}>{tick.label}</span>
              ))}
            </div>
            <span className="project-index-axis-spacer" />
          </div>
          <div className="project-index-rows">
            {renderedRows.map(row => {
              if (row.kind === 'project' && associationOnlyKeys.has(row.key)) return renderAssociationRow(row.key, row.depth)
              if (row.kind === 'container') return renderContainerRow(row.owner, row.collection, row.depth, row.expanded, row.partCount)
              if (row.kind === 'unlinked') return renderUnlinkedRow(row.owner, row.member, row.partMeta)
              if (row.kind === 'completed') return renderCompletedRow(row.owner, row.member, row.partMeta)
              if (row.kind === 'child') return renderProjectRow(row.key, row.config, `book:${row.owner}:${row.key}`, ' book-child-row', row.memberTitle, 0, row.partMeta)
              return renderProjectRow(row.key, row.config, row.key, '', undefined, row.depth)
            })}
          </div>
        </div>
      </main>
      {(identity.name || telemetryUrl) && (
        <div className="project-index-tools">
          {identity.name && <span>Signed in as {identity.name}</span>}
          {telemetryUrl && <a href={telemetryUrl} target="_blank" rel="noreferrer">Open telemetry dashboard ↗</a>}
        </div>
      )}
      {archivedFiltered.length > 0 && (
        <>
          <div className="picker-archived-header">Archived</div>
          <div className="project-index project-index-archived">
            <div className="project-index-rows">
              {archivedFiltered.map(p => {
                const preview = dragPreview?.key === p.name ? dragPreview : null
                const isStarred = starredKeys.has(p.name) || !!p.starred
                const completed = effectiveCollections.some(collection => collection.primary && collection.members.some(member => member.name === p.name && member.completed))
                return (
                  <div
                    key={p.name}
                    className={`project-index-row project-index-row-archived${isStarred ? ' project-index-row-starred' : ''}${preview ? ` is-swiping is-swiping-${preview.action}` : ''}`}
                    style={preview ? { transform: `translateX(${preview.dx}px)` } : undefined}
                    onPointerDown={(e) => { if (!completed) onRowPointerDown(p.name, true, e) }}
                    onPointerMove={(e) => { if (!completed) onRowPointerMove(p.name, e) }}
                    onPointerUp={(e) => { if (!completed) onRowPointerEnd(p.name, e) }}
                    onPointerCancel={() => { pointerStart.current = null; setDragPreview(null) }}
                  >
                    <div className="project-index-name">
                      <span className="picker-archived-name">{pickerTitle(p.name, p.title || p.name)}</span>
                      <span className="picker-date">{completed ? 'Completed book item' : 'Archived'}</span>
                      {bookItemErrors[p.name] && <span className="picker-error-hint" role="alert">{bookItemErrors[p.name]}</span>}
                    </div>
                    <div className="project-index-agents" />
                    <div className="project-index-history" />
                    <div className="project-row-actions" onPointerDown={e => e.stopPropagation()}>
                      {!completed && <>
                      <button
                        className={`project-row-action project-row-star${isStarred ? ' is-active' : ''}`}
                        title="Star and unarchive"
                        aria-label="Star and unarchive project"
                        onClick={(e) => starProject(p.name, true, e)}
                      >★</button>
                      <button
                        className="project-row-action project-row-archive"
                        title="Unarchive"
                        aria-label="Unarchive project"
                        onClick={(e) => restoreProject(p.name, e)}
                      >↩</button>
                      </>}
                    </div>
                  </div>
                )
              })}
            </div>
          </div>
        </>
      )}
    </>
  )

  return (
    <div
      ref={pickerRootRef}
      className={`PickerScreen${isDark ? ' tl-theme__dark' : ''}${conversationalTrial ? ' PickerScreen--conversational' : ''}`}
      style={pickerStyle}
    >
      <button
        ref={settingsButtonRef}
        type="button"
        className={`index-settings-btn${settingsOpen ? ' is-open' : ''}`}
        aria-label="Settings"
        aria-expanded={settingsOpen}
        title="Settings"
        onClick={() => setSettingsOpen(open => !open)}
      >
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" aria-hidden="true">
          <path d="M2.5 4.25H13.5M2.5 8H13.5M2.5 11.75H13.5" />
          <circle cx="5.5" cy="4.25" r="1.4" fill="currentColor" stroke="none" />
          <circle cx="10.5" cy="8" r="1.4" fill="currentColor" stroke="none" />
          <circle cx="6.5" cy="11.75" r="1.4" fill="currentColor" stroke="none" />
        </svg>
      </button>
      {settingsOpen && (
        // The workspace's own settings panel, open: its surface, type and
        // contrast come from the same `.doc-panel-open` rules, and PrefsTab's
        // content (a `.doc-panel-content`) is at full strength only inside it.
        <aside ref={settingsDrawerRef} className="doc-panel doc-panel-open index-settings-drawer" aria-label="Settings">
          <div className="search-input-wrap">
            <input
              type="search"
              className="search-input"
              placeholder="Search settings..."
              value={settingsQuery}
              onChange={e => setSettingsQuery(e.target.value)}
            />
          </div>
          <PrefsTab
            query={settingsQuery}
            identityContent={() => <WorkspaceIdentitySettings />}
            showEmergencyDump={false}
          />
        </aside>
      )}
      {conversationalTrial ? (
        <>
          <section
            className={`conv-index-stage${dockedSidebarOpen ? ' conv-index-stage--browse' : ''}`}
            data-conv-layout={dockedSidebarOpen ? 'browse' : 'single'}
            aria-label="Index conversation"
          >
            <ConversationalBrowseSidebar
              open={browseSidebarOpen}
              overlayMode={!isWideBrowseViewport}
              conversations={browseDisplayConversations}
              activeAgentId={selectedAgent?.id || selectedAgentId || initialChatAgentId}
              activeAgentName={selectedAgent?.exactName || initialChatAgentName}
              searchQuery={convSearch}
              projectHits={convSearchResults.map(item => ({ kind: item.kind, key: item.key, title: item.title }))}
              isCreatingChat={browseCreatingChat}
              newChatError={browseNewChatError}
              onSearchChange={setConvSearch}
              onSelectAgent={row => handleSelectConversationalAgent(row)}
              onOpenProjectHit={hit => {
                const full = convSearchResults.find(item => item.kind === hit.kind && item.key === hit.key)
                if (full) openConvSearchItem(full)
              }}
              onNewChat={() => void handleBrowseNewChat()}
              onJumpToProjects={jumpToProjects}
              onCollapse={() => setBrowseSidebarOverride('closed')}
            />
            <div className="conv-browse-main">
              {!dockedSidebarOpen && (
                <div ref={convSearchWrapRef} className="conv-index-search-shell">
                  <div className="conv-index-search-bar">
                    <svg className="conv-index-search-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
                      <circle cx="7" cy="7" r="4.5" />
                      <path d="M10.5 10.5L14 14" />
                    </svg>
                    <input
                      type="search"
                      className="conv-index-search-input"
                      placeholder="Jump to a project…"
                      aria-label="Jump to a project"
                      value={convSearch}
                      onFocus={() => setConvSearchOpen(true)}
                      onChange={e => { setConvSearch(e.target.value); setConvSearchOpen(true) }}
                      onKeyDown={e => {
                        if (e.key === 'Escape') {
                          setConvSearchOpen(false)
                          ;(e.currentTarget as HTMLInputElement).blur()
                        } else if (e.key === 'Enter' && convSearchResults.length > 0) {
                          e.preventDefault()
                          openConvSearchItem(convSearchResults[0])
                        }
                      }}
                    />
                    {convSearch && (
                      <button
                        type="button"
                        className="conv-index-search-clear"
                        aria-label="Clear search"
                        onClick={() => { setConvSearch(''); setConvSearchOpen(false) }}
                      >
                        ✕
                      </button>
                    )}
                  </div>
                  {convSearchOpen && convSearch.trim() && (
                    <div className="conv-index-search-dropdown" role="listbox" aria-label="Matching projects">
                      {convSearchResults.length > 0 ? convSearchResults.map(item => (
                        <button
                          key={`${item.kind}:${item.key}`}
                          type="button"
                          role="option"
                          className="conv-index-search-result"
                          onClick={() => openConvSearchItem(item)}
                        >
                          <span>{item.title}</span>
                          <span className="conv-index-search-result-slug">
                            {item.kind === 'book' ? 'Book' : item.key}
                          </span>
                        </button>
                      )) : (
                        <div className="conv-index-search-empty">
                          <span>No open project matches “{convSearch.trim()}”</span>
                          <button
                            type="button"
                            className="conv-text-btn"
                            onClick={() => {
                              setSearch(convSearch.trim())
                              setConvSearchOpen(false)
                              jumpToProjects()
                            }}
                          >
                            Search all ↓
                          </button>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}
              {initialMessageLink?.status === 'error' && (
                <div className="project-index-books-error" role="alert">
                  <span className="picker-error-hint">Could not open message {initialMessageLink.ref}: {initialMessageLink.error}</span>
                </div>
              )}
              <div className="conv-index-chat-slot">
                <IndexChatPanel
                  filter={chromeChatFilter}
                  trafficMode={messageLinkActive && !selectedAgentFilter ? 'normal' : defaultIndexTrafficMode}
                  homeMessage={initialMessageLink?.status === 'ready' ? initialMessageLink.homeMessage : undefined}
                  projects={moveProjectChoices}
                  browseSidebarOpen={dockedSidebarOpen}
                  onToggleBrowseSidebar={toggleBrowseSidebar}
                  onJumpToProjects={jumpToProjects}
                  onExitTrial={exitConversationalTrial}
                  onSelectConversationalAgent={handleSelectConversationalAgent}
                  onFilterCommit={filter => setChromeChatOverride(current => (
                    JSON.stringify(filter) === JSON.stringify(chromeChatFilter)
                      ? current
                      : { agentName: selectedAgentName, filter }
                  ))}
                />
              </div>
            </div>
          </section>
          <section id="index-projects-below" ref={belowFoldRef} className="conv-index-below-fold" aria-label="Projects and fleet">
            <div className="conv-below-fold-header">
              <span className="conv-below-fold-title">Projects &amp; Fleet</span>
              <button type="button" className="conv-back-up-btn" onClick={scrollBackToChat}>
                ↑ Back to chat
              </button>
            </div>
            {indexProjectsContent}
          </section>
        </>
      ) : (
        <>
          {/* The real chat, in an index editor. It brings its own header, filter
              pane, composer and voice control — the hand-rolled versions that used
              to be here are gone with it. See src/fleet/StandaloneChatPanel.tsx. */}
          {initialMessageLink?.status === 'error' && (
            <div className="project-index-books-error" role="alert">
              <span className="picker-error-hint">Could not open message {initialMessageLink.ref}: {initialMessageLink.error}</span>
            </div>
          )}
          <IndexChatPanel
            filter={chromeChatFilter}
            trafficMode={messageLinkActive && !selectedAgentFilter ? 'normal' : defaultIndexTrafficMode}
            homeMessage={initialMessageLink?.status === 'ready' ? initialMessageLink.homeMessage : undefined}
            projects={moveProjectChoices}
            onSelectConversationalAgent={handleSelectConversationalAgent}
            // A filter the panel hands back that is the one we just handed IT is our
            // own write coming home, not something the user edited — the panel writes
            // `filter` into its shape on every change, and the shape's update calls
            // this. Recording it as an override is how the initial filter got
            // shadowed: at mount the filter is [] because the agent has not resolved
            // yet, the echo recorded an override of [], and `agentName` matched, so
            // the override branch won from then on and the resolved filter was never
            // read. Measured on the deployed index: "No filter set", forever.
            onFilterCommit={filter => setChromeChatOverride(current => (
              JSON.stringify(filter) === JSON.stringify(chromeChatFilter)
                ? current
                : { agentName: selectedAgentName, filter }
            ))}
          />
          {indexProjectsContent}
        </>
      )}
      <FleetAgentHoverHost />
    </div>
  )
}

function App() {
  if (isStandaloneWorkspaceRoute()) {
    return (
      <ErrorBoundary>
        {/* A HANDOFF REDEEMS WHEREVER IT ARRIVES. The redeem used to live only
            inside the problem-marking mode, so the gradebook -- which is where an
            instructor actually starts -- asked the classroom API with no identity
            and rendered "Unauthorized". It looked like it worked only if some
            earlier page in the same browser had already redeemed one. Registration
            and device-transfer do their own token exchange and are left alone. */}
        {standaloneWorkspace() === 'classroom-register' ? <ClassroomRegistration />
          : standaloneWorkspace() === 'classroom-transfer' ? <ClassroomDeviceTransferRedeem />
          : <ClassroomInstructorHandoff>
              {standaloneWorkspace() === 'classroom-work' ? <StudentWork /> : <GradebookWorkspace />}
            </ClassroomInstructorHandoff>}
      </ErrorBoundary>
    )
  }

  // AN INSTRUCTOR OPENS THE SOLUTION CHAPTER, NOT A MODE. An instructor goes
  // to the homework or solution page and marks there. The handoff redeem was
  // mounted only under `workspace=classroom-problems`, so the sole way to
  // become an instructor was that separate surface: with the mode you got it,
  // and without it `/api/classroom/me` answered 401 and the marking layer
  // never mounted. Redeeming here makes a handoff link open the document as
  // instructor. With no `handoff` param this wrapper is inert -- `ready`
  // starts true and children render immediately.
  return <ClassroomInstructorHandoff><DocumentApp /></ClassroomInstructorHandoff>
}

export default App
