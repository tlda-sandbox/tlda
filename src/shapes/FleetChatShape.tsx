import { handleReviewedCardClick } from '../fleet/reviewed-action-card.mjs'
/**
 * FleetChatShape — tldraw canvas shape that renders fleet chat messages.
 *
 * Uses fleet-data.mjs (via adapter) for live SSE updates — no polling.
 * Renders with chat-render.mjs from the fleet dashboard.
 */
import { agentNickClass, agentNickColor } from '../fleet/agent-palette.mjs'
import {
  BaseBoxShapeUtil,
  DefaultColorStyle,
  EditorContext,
  HTMLContainer,
  createShapeId,
  stopEventPropagation,
  useEditor,
  useValue,
  type Editor,
  type TLShapeId,
} from 'tldraw'
import { useToasts } from './shapeToasts'
import { fleetChatProps } from '../../shared/shapes/fleet-panel-schema.mjs'
import { timeShort } from '../../shared/time-short.mjs'
import { useState, useEffect, useEffectEvent, useLayoutEffect, useCallback, useRef, useMemo, useContext, memo, useSyncExternalStore, useId } from 'react'
import { createPortal, flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { probe } from '../perf-probe'
import { updateReferenceDocviews } from '../docviewReference'
import { beginJump } from '../canvasJump'
import { allLabels } from '../sourceMap'
import { composerMicAppearance } from '../composerMicAppearance'
import { isPhoneViewport } from '../phoneViewport'
import { composerFontSize, focusSilencesTickers, getChatLook, getReadabilityProfile, readabilityStyleVars, type FocusSalience } from '../readabilityProfile'
// @ts-ignore — vanilla JS module
import { buildFailureRetentionText } from '../../shared/build-failure-retention.mjs'

// @ts-ignore — vanilla JS module
import { chatMessageVersion, delegationDirection, delegationPairs, renderChatLine, renderChatText, reconcileTaskAndReportCards, resolveInlineAttachments, esc, chatLineAttachmentRenderSignature, agentNameTitle, agentLaunchWarningIcon } from '../fleet/chat-render.mjs'
// @ts-ignore — vanilla JS module
import { compareCardLiveStatusKey, latestCompareProjectInMessages } from '../fleet/compare-card.mjs'
import { addCompareContext } from '../fleet/compareContext'
import { useEditsSummary } from '../columns/editsSummaryStore'
// @ts-ignore — vanilla JS module
import { sortChatMessagesChronologically } from '../fleet/chat-ordering.mjs'
// @ts-ignore — vanilla JS module
import { activityPreambleDoc } from '../fleet/activity-preamble.mjs'
// @ts-ignore — vanilla JS module
import { foldCollapseShell, renderActivityGroup, renderThreadRows, renderTaskCallCard, resolveTaskCall, scheduleTimeLabel, timerCountdownLabel, waitingElapsedLabel } from '../fleet/activity-render.mjs'
import { foldToolCompletions } from '../fleet/activity-duplicate.mjs'
import { projectViewResults } from '../fleet/view-result.mjs'
import { activityGroupCacheKey } from './chat-render-cache-key'
// @ts-ignore — vanilla JS module
import { bindChatProposal, highlightSyntax, langFromFilePath, renderMarkdown as renderMarkdownUtil } from '../fleet/utils.mjs'
import { ANCHORED_SENSOR_MID, MessageList, type MessageListHandle, type MessageListPaint } from '../MessageList'
import { fitKatexDisplayEquations } from '../../shared/katex-shrink-to-fit.mjs'
// @ts-ignore — vanilla JS module
import { initVoice, setVoiceTarget, resetTranscript, toggleRecording, stopRecording, sendCurrentText, submitWhenVoiceFinal, stopPendingVoiceInput, isRecording, isRecordingInto, onVoiceTargetChange, onRecordingChange, dumpVoiceTarget, onVoiceIndicatorChange, getVoiceIndicatorState, activateVoiceIndicatorStatus, setVoiceAccumulator, clearVoiceAccumulator, ownsVoiceAccumulator, retryQuietMicrophone, onMicLevelChange, getVoiceStatusSnapshot, subscribeVoiceInput } from '../voice.mjs'
import './conversational-chat.css'
import {
  applyDeferredDictationEdit,
  dictationBetween,
  getRoomyFocus,
  roomyConversation,
  roomyWaitingQuestions,
  type RoomyWaitingQuestion,
  setRoomyFocus,
  formatReadableAgentTitle,
  FRESH_MINT_GRACE_MS,
  isConversationalTrialEnabled,
  insertDictation,
  mintConversationalChatAgent,
  partitionConversationalEvents,
  resolveChatPresentation,
  setChatPresentationOverride,
  shouldSuppressTransientMintImpossibleFilter,
  subscribeChatPresentation,
  subscribeConversationalTrial,
  type ChatPresentation,
  type ChatSurface,
  type PendingFreshMint,
} from '../fleet/conversationalMode'
import {
  ConversationalActivityBar,
  ConversationalHeader,
  type RoomyPickerProps,
  type ConversationalDetailItem,
} from './ConversationalChatChrome'
import { FrontInboxContext } from './FrontInboxContext'
// @ts-ignore — vanilla JS module
import { getAgents, getHumanId, getHumanName, getDeviceId, getLastViewingContext, isDeviceReady, updateEventById, sendViewingContext, setViewingEnrichFn, setFleetEventsLiveTailPinned, clearFleetEventsLiveTailPinned, oldestBufferedEventCursor, requestEarlierBufferedChatHistory, chatTailWindowHandler, emptyChatOnlyState, recordBrowserActivityRendered, fleetDurable, fleetEphemeral, sendKey, getLastEventId, convertChatEvent, noteRenameFilterRewrite } from '../fleet/fleet-data.mjs'
import { openOutlineLink } from '../outlineLink'
import { outlineLinkTarget } from '../../shared/outline-link.mjs'
import { previewPaperPlace } from '../paperPlacePreview'
// Deliberately NOT calling forgetPanel() on unmount: a panel's tail state
// surviving a remount is informative — the viewport-driven unmount at the bottom
// of this file tears down every subscription, and a remount whose tail goes
// BACKWARDS is exactly what that would look like.
import { noteFollowTransition, notePanelPaint, notePanelTail } from '../fleet/chat-freeze-probe.mjs'
import { hasHistoryClock, historyNow } from '../historyClock'
import { chatHistoryBoundary, chatHistoryContinuationVersion, chatHistoryStatus, subscribeChat, subscribeChatHistoryContinuation } from '../fleet/chat-subscription.mjs'
// @ts-ignore — vanilla JS module
import { installChatImageRetry } from '../fleet/chat-image-retry.mjs'
// @ts-ignore — vanilla JS module
import {
  foldScroller,
  registerFloatingCollapse,
  scheduleFloatingCollapseForScroller,
  syncFloatingCollapseFor,
  syncFloatingCollapseTree,
} from './floatingCollapseController.mjs'
import { collapseLandingScrollTop, isReaderInputInFlight } from './chatViewportAnchor.mjs'
import { measureCssScale } from './anchoredScrollPhysics.mjs'
import { useProjectPreambleMacros } from '../fleet/useProjectPreambleMacros'
import { watchRejectedOutboxChats } from '../fleet/fleet-data.mjs'
// @ts-ignore — vanilla JS module
import {
  FLEET_TEAM_FROM_ROLE,
  FLEET_TEAM_TO_ROLE,
  classifyFleetComposerTrafficMode,
  fleetSearchResultAgentChatFilter,
  resolveChatSendTargets,
  filterForFleetComposerTrafficMode,
  matchesFleetFilter,
  nextFleetComposerTrafficMode,
  chatOnlyTrafficHidesEvent,
  chatOnlyTrafficSuppressesRows,
  quietTrafficHidesEvent,
  quietTrafficSuppressesActivity,
} from '../../shared/filter-semantics.mjs'
import { openTerminalTransport, type TerminalTransport } from '../fleet/terminal-transport'
import { labelsForAgent } from '../../shared/fleet-labels.mjs'
import { chatTargetsInView } from '../fleet/chat-targets-in-view.mjs'
import { runtimeStatusName } from '../../shared/fleet-runtime-status.mjs'
import { ACTIVITY_DELIVERY_STAGES } from '../../shared/activity-delivery-counters.mjs'
import { chatFilterAgentRows, fleetAgentExactName, fleetAgentListed, formatFleetAgentSpawnOptions, getFleetAgentNickColor } from './FleetAgentDirectoryModel'
import { clickColumn, normalizeAgentsView, type AgentPanelView } from './fleet-agent-panel-order'
import { choiceTaskChips } from './fleet-task-inbox.mjs'
import { answerChoiceTask, dismissChoiceTask, useFleetAgents, useFleetAgentsSelection, useFleetChatAgents, useFleetEvents, useFleetIdentity, useFleetTasks, useFleetThinking, useFleetCompacting, useFleetContext, useFleetStatusTargets, useFleetFilterHasMatchingAgent, useSuggestions, clearGroup, sendMessage, receiveFilterEvents, resolveFleetAgentLabelIds, ensureFleetAgentsHeld, fetchRecentCorrespondents, findAgentsByName, findFleetAgents, loadAwakeFleetAgents, loadNextAgentsPage, injectOptimisticEvent, updateOptimisticEvent, removeOptimisticEvent, searchFleet, getFleetSearchContinuation } from '../fleet-data-adapter'
import { rankSearchResults } from '../fleet/search-query'
import { semanticSearchRequest, threadSearchRequests } from '../fleet/thread-search-request.mjs'
// @ts-ignore — vanilla JS module
import { CANONICAL_REFERENCE_SOURCE, canonicalEventReference, parseCanonicalEventRangeReference, parseCanonicalEventReference, parseCanonicalSearchReference } from '../../shared/canonical-references.mjs'
import { autoDereferenceChatHtml, findReferencedAgent, loadCommitReferencePreview, loadDocumentLinkPreview, loadFileReferencePreview, loadGuidanceSkillNames, loadProjectLinkPreview, loadRangeReferencePreview, loadReferencePreview, loadTaskReferencePreview, parseFileReference, projectLinkTarget, referenceTimeHtml, renderLinkDestinationPreview, renderReferencePreview, slidePreviewTarget } from '../fleet/reference-preview.mjs'
import { loadPaperItemPreview } from '../fleet/paper-item-preview'
import { paperItemHref } from '../../shared/paper-item-link.mjs'
import { isTerminalAvailableForAgent, recipientIds, visibleChatEvents } from '../fleet/fleet-chat-visibility.mjs'
import type { Suggestion } from '../fleet-data-adapter'
import { useUsageLimitStatus } from './FleetUsageLimitNotice'
import { usageLimitedTarget } from '../fleet/usage-limited-target'
import { dropPillOnTarget, commitRegisteredChatFilterDrop, chatInsertBus, filterDropPreview, chipContentStore, focusExistingAgentChat, defaultAgentChatTarget, agentTargetInChat } from './FleetPillShape'
import { fleetFilterForPillDrop } from './fleet-pill-drop-filter'
import { applyFilterPreviewWithIntent, type FleetChatShapeRecord, type FleetFilterIntentEditor } from './fleet-filter-intent-telemetry'
import {
  addedPreviewTerms,
  buildFilterPreview,
  FLEET_DROP_ENTER_PAD,
  groupPreviewForDrop,
  groupZoneNames,
  hitTestFleetDropZone,
  resolveDropCommit,
  seePreviewForRole,
  sendZoneNames,
  type FleetFilterDropRole,
} from './fleet-filter-drop-preview'
import { agentDisplayLabel, agentExactName, consumePendingVoiceClaim, createFleetShape, searchResultHomeMessage, isFleetShapeForOwnerKey, nudgeFleetPanelResize, nudgeFleetPanelTranslate, settleFleetPanelTranslate } from './fleet-utils'
import { useAgentDirectoryFamilies, useAgentDirectoryOrder, usePillDrag, type FleetPillDropData } from './FleetAgentsShape'
import { useHeldRows } from './held-order'

import { FleetPanelButtonGroup, type PanelMaximizeControl } from './FleetPanelChrome'
import { ChatToFile } from './ChatToFile'
import { ChatComposer, type VoiceTargetHandle } from './ChatComposer'
import { ComposerField } from './ComposerField'
import { PersistentCornerButtonSlider } from '../CornerButtonSlider'
import { PrettyName } from './PrettyName'
import { dragCoordinator } from './dragCoordinator'
import { cancelDragBeforeRelease } from './fleet-pill-lifecycle'
import { deleteFleetPill } from './fleet-pill-forensics'
import { hasActiveFleetPill, markFleetPillActive, markFleetPillInactive, transientFleetPillProps } from './fleet-pill-transient'
import { ProjectContext, PanelContext } from '../PanelContext'
import { getPageRenderHash, getBuiltPageCount } from '../stores'
import { loadLookup, type LookupData } from '../synctexLookup'
import { getSourceAnchor } from '../synctexAnchor'
import { hasSourceMapping } from '../../shared/document-formats.mjs'
import { log } from '../logger'
import { allowNativeLinkContextMenu } from '../nativeLinkContextMenu'

import { bindTouchGhostClickGuard, CHAT_CONTROL_SELECTOR, isChatRowAction, isSingleTouchOnControl } from './chatControlTouch.mjs'
import { linkifyDocRefs, linkifyArrowRefs, linkifyAtRefs, linkifyLabelRefs, linkifyRefCommands, buildRefResolver, refToCanvas, type DocRef, type ResolvedRef, type LabelRegionInfo, type TheoremMapEntry } from '../docLinks'
import { prettyFoldKey } from './fleet-chat-fold-key.mjs'
import { fetchProofInfo, fetchTheoremMap } from '../docInfoCache'
import { PDF_HEIGHT } from '../layoutConstants'
import type { Terminal } from 'xterm'
import { useXterm } from './lazyXterm'
// @ts-ignore — vanilla JS module
import { effectiveTerminalInputAllowed } from '../fleet/daemon-capabilities.mjs'
import { FleetAgentHoverHost, useFleetAgentHoverActions, useSharedSpawnModels } from './FleetAgentHoverCard'
// @ts-ignore — vanilla JS module
import {
  INTERACTION_MODE_OPTIONS,
  postAgentInteractionMode,
} from '../fleet/interaction-mode-control.mjs'
import { FleetHudRenderGate } from './useIsInViewport'
import {
  dispatchManagedAnnotationViewerHide,
  dispatchManagedAnnotationViewerRequest,
} from '../wm/annotation-viewer-surface'
import { hideSlideUnlessIntoViewer, resolveCanvasPlaceHref, showAnySlidePreview } from '../sourceSlideHover'
import { bindPreviewEyes, eyeOpenDelayMs, insertPreviewEyes } from '../previewEye'
import { chipFileTitle, notePreviewChipSource, markdownChipViewerContent } from './markdown-chip-hover.mjs'
import { createLightboxSurfaceRequest } from '../wm/lightbox-surface'
import {
  dismissManagedSurface,
  managedSurfaceEventOwner,
  requestManagedSurface,
} from '../wm/managed-surfaces'
import { clientPointToPage } from '../wm/viewport-coordinates'
import { fleetInteractionFrame, fleetPointerEventPagePoint, type FleetInteractionFrame } from '../wm/fleet-interaction-frame'
import { useFleetInteractionFrame } from '../wm/useFleetInteractionFrame'
import { cancelWMDrop, finishWMDrop, registerWMDropTarget, updateWMDrop, type WMDropPayload } from '../wm/drop-targets'
import { CHAT_DOC_LINK_SELECTOR, chatPlaceLink, chatRecordReference, followLink, type ChatLinkActions } from '../tlda-ui/chatLinks'
import { openChatRecordReference, openChatFileCard, openChatPlaceLink, prefetchChatDocument, forgetPrefetchedChatDocument, noteSharedChatMessages, preopenSharedChatDocuments, openChatMarkdownColumn, openMarkdownChipFromTarget as openMarkdownChipFromTargetElement, openProjectPageLink, openVersionReference, paperItemViewerContent, openSourceLineChip, openSourcePlaceChip } from './fleet-chat-markdown-open'
import { MINI_CHAT_TYPE, miniChatClassName } from './miniChatType'
import { consumeBulletContexts, subscribeBulletContext, getBulletContexts } from '../stores/bulletContextStore'
import { chatDraftKey, clearComposerDraft, flushComposerDraft, getComposerDraft, saveComposerDraft, peekClearedComposerDraft, stashClearedComposerDraft, takeClearedComposerDraft, dropClearedComposerDraft } from '../stores/composerDraftStore'
import { getPref, newChatRoomyFocus, subscribePref } from '../preferences'
import { beginUiIntent, hashUiIntentState } from '../uiIntentTelemetry'
import { DATABASE_HTTP } from '../activeConfig'
import {
  FleetAgentDirectoryHeader,
  FleetAgentDirectoryList,
  FleetAgentDirectoryNameColumn,
  getFleetAgentDirectoryRows,
  toFleetAgentDirectoryRow,
  fleetAgentLabelColor,
} from './FleetAgentDirectoryRow'
import { AgentMoveHeading, AgentMoveLine, AgentMoveProjects, AgentMoveReview, moveProjectRows, useAgentProjectMove } from './AgentProjectMove'
import {
  clearChatDisplayedUnreadSenders,
  finishUnreadRailDrag,
  getSharedDisplayedUnreadSenders,
  getUnreadAgentRailRows,
  INITIAL_UNREAD_RAIL_STATE,
  normalizeUnreadRailVisibilityMode,
  nextUnreadRailMode,
  resetUnreadRailIfEmpty,
  sizeUnreadRail,
  UNREAD_RAIL_MODES,
  setChatDisplayedUnreadSenders,
  shouldShowUnreadRail,
  subscribeDisplayedUnreadSenders,
  type UnreadRailMode,
  type UnreadRailState,
} from './fleet-unread-agent-rail'
import { inboxDmLabel, inboxThreadBuckets, isUnreadForMe } from '../fleet/inbox-threads'
import { FleetSearchResultsView } from './FleetSearchResultsView'
import './fleet-chat.css'
import { installPenCorrectionConsumer } from '../tools/PenTool/penCorrectionConsumer'
import { recognizeShapes } from '../handwritingRecognize'
import { resolveViewerDeckSlide, type ViewerDeckShapeRecord } from '../loaders/bookDeckInView'
import { applyChatMarks, cycleChatMark, eraseChatMark, markChatSelection, reyankChatMark, yankChatSelection, yankMarkFor, type YankReport } from '../fleet/chat-marks-dom'
import { bulletsAskForDictation, pressIsOnTextRow } from '../touchFocusPolicy'
import { tagTerminalFirstRender } from './terminalFirstRender'

const DEFAULT_W = 400
const DEFAULT_H = 600
const FLEET_API = DATABASE_HTTP
let consumedShareTargetToken: string | null = null
const ANCHORED_STATUS_ITEM_KEY = '__status__'
const ANCHORED_EMPTY_ITEM_KEY = '__empty__'
type ChatTrafficMode = 'normal' | 'quiet' | 'chat'
type ComposerTrafficFilterMode = 'dm-chat' | 'dm-quiet' | 'dm' | 'agent' | 'custom'

function ComposerIconFrame({ children }: { children: React.ReactNode }) {
  return (
    <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor"
      strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="1.5" y="2.5" width="13" height="11" rx="1.5" />
      {children}
    </svg>
  )
}

// Two nodes and a wire between them. The wire is flat and *carries* a spike
// where there is activity; it is not itself a spike. It is meant to be a subtle
// detail, so the spike is small and smaller again once the graph is drawn around
// it. `agent` adds the edges running off both nodes: the graph, for traffic from
// other sources.
//
// Every line in the mark is one weight, the svg's, matching the edges rather
// than sitting heavier than them. The nodes are circles, and they are the only
// weight in an otherwise elongated drawing.
const COMPOSER_TRAFFIC_WIRE = 'M3.4 8 H7.25 L7.69 5.4 L8.32 10.6 L8.75 8 H12.6'
const COMPOSER_TRAFFIC_WIRE_IN_GRAPH = 'M3.4 8 H7.35 L7.73 5.4 L8.27 10.6 L8.65 8 H12.6'

function ComposerTrafficGlyph({ mode }: { mode: ComposerTrafficFilterMode }) {
  // Chat only draws the two nodes with no wire: nothing but the messages.
  const path = mode === 'dm'
    ? COMPOSER_TRAFFIC_WIRE
    : mode === 'agent'
      ? COMPOSER_TRAFFIC_WIRE_IN_GRAPH
      : mode === 'dm-chat'
        ? ''
        : 'M3.4 8 H12.6'

  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="0.55"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="3.4" cy="8" r="1.4" fill="currentColor" stroke="none" />
      <circle cx="12.6" cy="8" r="1.4" fill="currentColor" stroke="none" />
      {mode === 'agent' && (
        <g>
          <path d="M3.4 8 C2.9 6.83 2.7 6.18 2.4 5.4" />
          <path d="M3.4 8 C2.9 9.17 2.7 9.82 2.4 10.6" />
          <path d="M3.4 8 C4 6.83 4.4 6.05 5 5.4" />
          <path d="M3.4 8 C4 9.17 4.4 9.95 5 10.6" />
          <path d="M12.6 8 C13.1 6.83 13.3 6.18 13.6 5.4" />
          <path d="M12.6 8 C13.1 9.17 13.3 9.82 13.6 10.6" />
          <path d="M12.6 8 C12 6.83 11.6 6.05 11 5.4" />
          <path d="M12.6 8 C12 9.17 11.6 9.95 11 10.6" />
        </g>
      )}
      {path && <path d={path} />}
    </svg>
  )
}

type TerminalAgent = {
  id?: string
  dead?: boolean
  human?: boolean
  friendly_name?: string
  name?: string
  tmux_session?: string | null
  runtime_status?: unknown
  terminalInputAllowed?: boolean
  status_reason?: string | null
  activity?: string | null
} & Record<string, unknown>
type TerminalComposerControl = {
  id: string
  agent: TerminalAgent | null
  label: string
  unavailableReason: string | null
}
type FleetChatRenderCounter = {
  active?: boolean
  renderCount?: number
  events?: Array<{ type: 'render'; t: number; shapeId?: string }>
}
type TldrawEditorWindow = Window & { __tldraw_editor__?: Editor }
type ChatRenderProbeKind =
  | 'shape-render'
  | 'row-render'
  | 'row-mount'
  | 'row-unmount'
  | 'row-postprocess'
  | 'markdown-render'
  | 'chat-line-render'
  | 'chat-line-cache-hit'
  | 'activity-render'
  | 'activity-cache-hit'
  | 'render-cache-clear'

type ChatRenderProbe = {
  active?: boolean
  counts?: Record<string, number>
  byKey?: Record<string, Record<string, number>>
  events?: Array<{ type: ChatRenderProbeKind; key?: string; t: number; detail?: Record<string, unknown> }>
}

function recordChatRenderProbe(type: ChatRenderProbeKind, key?: string, detail?: Record<string, unknown>) {
  if (typeof window === 'undefined') return
  const probeWindow = window as Window & { __tldaChatRenderProbe?: ChatRenderProbe }
  const counter = probeWindow.__tldaChatRenderProbe
  if (!counter?.active) return
  const counts = (counter.counts ??= {})
  counts[type] = (counts[type] || 0) + 1
  if (key) {
    const byKey = (counter.byKey ??= {})
    const keyCounts = (byKey[key] ??= {})
    keyCounts[type] = (keyCounts[type] || 0) + 1
  }
  const events = (counter.events ??= [])
  events.push({
    type,
    key,
    t: typeof performance !== 'undefined' ? performance.now() : Date.now(),
    detail,
  })
  if (events.length > 20_000) events.splice(0, events.length - 20_000)
}

function recordFleetChatRender(shape: any) {
  if (typeof window === 'undefined') return
  recordChatRenderProbe('shape-render', shape?.id)
  const testWindow = window as Window & { __tldaFleetChatRenderCounter?: FleetChatRenderCounter }
  const counter = testWindow.__tldaFleetChatRenderCounter
  if (!counter?.active) return
  counter.renderCount = (counter.renderCount || 0) + 1
  if (!counter.events) counter.events = []
  counter.events.push({
    type: 'render',
    t: typeof performance !== 'undefined' ? performance.now() : Date.now(),
    shapeId: shape?.id,
  })
}

function terminalUnavailableReason(agent: TerminalAgent | null): string | null {
  if (!agent) return 'No terminal target selected'
  if (!agent.id) return 'Terminal unavailable: target is unresolved'
  if (agent.dead) return 'Terminal unavailable: agent is dead'
  return null
}

// Bind a handler that fires on both mouse click and a touch tap. On touch a tap
// on a text element (e.g. the lightbox ✕ or a chip) never synthesizes a `click`,
// so click-only handlers are dead on iPad; add a movement-guarded pointerup so a
// genuine tap (not a drag) also fires. Handlers used here are idempotent
// (overlay.remove()), so a redundant mouse/touch double-call is harmless.
function addTap(el: Element | null | undefined, fn: (e: Event) => void) {
  if (!el) return
  let dx = 0, dy = 0
  el.addEventListener('click', fn)
  // Track both finger (touch) AND stylus (pen) — Apple Pencil taps also fire no
  // synthesized click. Guard is 16px (not 10): a thumb drifts more than 10px on
  // a genuine tap, so 10 dropped real taps.
  el.addEventListener('pointerdown', (e: any) => { if (e.pointerType === 'touch' || e.pointerType === 'pen') { dx = e.clientX; dy = e.clientY } })
  el.addEventListener('pointerup', (e: any) => {
    if (e.pointerType !== 'touch' && e.pointerType !== 'pen') return
    if (Math.abs(e.clientX - dx) > 16 || Math.abs(e.clientY - dy) > 16) return
    fn(e)
  })
}

/** Roomy's text, in px over Font size in Settings. */
const ROOMY_TEXT_STEP = 2

/** What can be open over a chat and closes on Escape: a picture, an agent's
 *  mode menu, a link's preview, a Conversational menu, an agent's card. */
const ESCAPE_CLOSES = '.chat-lightbox, .agent-mode-picker, .annotation-viewer--hovering, .chip-hover-popover, .conv-popover, .fleet-skill-hover-pane, .fleet-agent-task-hover-popover'

// On touch devices, the shared ChatComposer suppresses the iOS keyboard while an
// app voice backend is selected (Browser/Deepgram/Whisper). With Voice Off, the
// keyboard stays available for ordinary typing or native dictation.
// maxTouchPoints (not pointer:coarse) — a Magic Keyboard/trackpad makes the
// iPad's primary pointer "fine", which would wrongly drop the no-keyboard rule.
const _isTouchDevice = (typeof navigator !== 'undefined' && navigator.maxTouchPoints > 0)
  || (typeof location !== 'undefined' && new URLSearchParams(location.search).has('forcetouch'))

// Phone (narrow screen). iOS Safari auto-zooms any focused input under 16px, so
// the composer font must be ≥16px on phone — and it's set as an INLINE style
// (below), which CSS can't override, so the value is chosen here.
const _isPhone = isPhoneViewport()

function getFleetStyleVars(): React.CSSProperties {
  return readabilityStyleVars() as React.CSSProperties
}

function useFleetStyleVars() {
  const [vars, setVars] = useState(getFleetStyleVars)
  useEffect(() => subscribePref(() => setVars(getFleetStyleVars())), [])
  return vars
}

// Bumps on any pref change so memoized values (e.g. the render ctx, which bakes
// fold heights) rebuild when the user changes a preference.
function usePrefTick() {
  const [tick, setTick] = useState(0)
  useEffect(() => subscribePref(() => setTick(t => t + 1)), [])
  return tick
}

function isNonHumanAgentLabel(agents: any[], label: string) {
  const agent = agents.find((a: any) => labelsForAgent(a).includes(label))
  return !!agent && !agent.human
}

function activeComposerAgentLabel(filter: [string, string][][], sendTargets: string[], agents: any[]) {
  for (const clause of filter) {
    for (const [, label] of clause) {
      if (isNonHumanAgentLabel(agents, label)) return label
    }
  }
  for (const label of sendTargets) {
    if (isNonHumanAgentLabel(agents, label)) return label
  }
  return ''
}

function isManagedSurfaceProofFixtureEnabled() {
  if (typeof window === 'undefined') return false
  return new URLSearchParams(window.location.search).get('wmManagedSurfaceProof') === '1'
}

function currentManagedSurfaceOwner() {
  if (!isDeviceReady()) return { userId: '', deviceId: '' }
  return { userId: getHumanId(), deviceId: getDeviceId() }
}

function managedViewportSize() {
  return {
    w: typeof window === 'undefined' ? 1200 : window.innerWidth,
    h: typeof window === 'undefined' ? 800 : window.innerHeight,
  }
}

const MANAGED_SURFACE_PROOF_BULLET_ID = 'wm-managed-surface-proof-bullet'

function createManagedSurfaceProofMessage(targetShapeId: string) {
  const now = Date.now()
  return {
    type: 'chat',
    _tempId: 'wm-managed-surface-proof-chip',
    timestamp: new Date(now).toISOString(),
    from: getHumanId() || 'fleet:wm-managed-surface-proof',
    to: getHumanId() || 'fleet:wm-managed-surface-proof',
    text: [
      '# WM managed surface proof',
      '',
      'This query-gated proof row uses FleetChatShape source-chip rendering and the normal source-chip click handler.',
      '',
      'Managed doc-link proof: [->thm:main].',
      '',
      `Managed annotation ref-chip proof: «annotation:Proof note#${targetShapeId}».`,
      '',
      'Managed bullet-card proof: «bullet:wm-managed-surface-proof-bullet».',
      '',
      'Managed lightbox proof:',
      '',
      '![WM managed lightbox proof](data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=)',
      '',
      'Expected path: real chip click -> temporary markdown surface descriptor -> managed AnnotationViewer request -> cleanup on close.',
    ].join('\n'),
    metadata: {
      source: {
        file: 'wm-managed-surface-proof.md',
        section: 'proof-chip',
      },
    },
    _bullets: [{
      id: MANAGED_SURFACE_PROOF_BULLET_ID,
      text: '- Managed bullet-card proof target',
      noteShapeId: targetShapeId,
      tuplePath: [0],
      bulletIndex: 0,
    }],
  }
}

// ---- Terminal hover pane ----

// Terminal peek overlay — shown when hovering the terminal icon on a chat shape.
// Fixed grid for the peek. MUST match the daemon's tmux-attach PTY size in
// fleet-daemon.mjs (rpcStartTerminalWatch spawns at cols:120, rows:40). The
// agent's TUI repaints at the PTY column count with absolute cursor moves, so
// the xterm grid has to be the same width or every frame garbles.
const PEEK_COLS = 120
const PEEK_ROWS = 40

const TERM_FONT = "'SF Mono', 'Fira Code', Menlo, monospace"
const TERM_THEME = {
  background: '#0d0d14',
  foreground: '#c8c8d8',
  cursor: '#c8c8d8',
  black: '#1e1e1e', brightBlack: '#555',
  red: '#f44747', brightRed: '#f44747',
  green: '#6a9955', brightGreen: '#6a9955',
  yellow: '#dcdcaa', brightYellow: '#dcdcaa',
  blue: '#569cd6', brightBlue: '#569cd6',
  magenta: '#c678dd', brightMagenta: '#c678dd',
  cyan: '#4ec9b0', brightCyan: '#4ec9b0',
  white: '#d4d4d4', brightWhite: '#ffffff',
}

// One xterm Terminal is kept for the peek and reused by the next pane that
// opens. Only the display object is shared: each pane opens and closes its own
// socket exactly as before, and a closed pane leaves the terminal reset and
// detached, holding no agent's content.
//
// The reason is xterm's glyph-width cache. A new Terminal starts it empty, and
// the agent's first frame then measures every distinct glyph by writing a span
// and reading its offsetWidth: one forced layout of the whole page per glyph,
// about 390 for one Claude Code screen. In one tab (77 shapes) that was 97% of
// the terminal's main-thread time, and one hover-open cost 0.4-0.9 s. A reused
// Terminal keeps its cache and measures nothing.
//
// One instance, no pool: a second pane open at the same time (two pinned)
// gets a fresh Terminal of its own, disposed when it closes, as before.
type PeekTerminal = InstanceType<typeof import('xterm').Terminal>
type PeekTerminalCtor = typeof import('xterm').Terminal
type PeekTerminalLease = { term: PeekTerminal, release: () => void, surface: 'peek' | 'peek-second', fresh: boolean }
type SharedPeekTerminal = { term: PeekTerminal, Terminal: PeekTerminalCtor, leased: boolean, reveal: { dispose: () => void } | null }
let sharedPeekTerminal: SharedPeekTerminal | null = null

function leasePeekTerminal(Terminal: PeekTerminalCtor, container: HTMLElement): PeekTerminalLease {
  const peekFontSize = getReadabilityProfile().fontSize
  const shared = sharedPeekTerminal
  if (shared && !shared.leased && shared.Terminal === Terminal && shared.term.element) {
    shared.leased = true
    if (shared.term.options.fontSize !== peekFontSize) {
      shared.term.options.fontSize = peekFontSize
    }
    // A detached terminal does not render, so its rows still hold the last
    // agent's screen until the first render after it is back in the page.
    // Keep it hidden until then; that render draws the reset buffer.
    const element = shared.term.element
    element.style.visibility = 'hidden'
    container.appendChild(element)
    shared.reveal = shared.term.onRender(() => {
      element.style.visibility = ''
      shared.reveal?.dispose()
      shared.reveal = null
    })
    return { term: shared.term, release: () => releaseSharedPeekTerminal(shared), surface: 'peek', fresh: false }
  }
  const term = new Terminal({
    cols: PEEK_COLS,
    rows: PEEK_ROWS,
    fontSize: peekFontSize,
    fontFamily: TERM_FONT,
    theme: TERM_THEME,
    scrollback: 200,
    cursorBlink: false,
    disableStdin: true,
  })
  term.open(container)
  if (shared) return { term, release: () => term.dispose(), surface: 'peek-second', fresh: true }
  const entry: SharedPeekTerminal = { term, Terminal, leased: true, reveal: null }
  sharedPeekTerminal = entry
  return { term, release: () => releaseSharedPeekTerminal(entry), surface: 'peek', fresh: true }
}

// Clear everything the last agent left (screen, scrollback, modes, selection)
// and take the terminal out of the page. The next lease resizes it to its own
// agent's grid before anything is written.
function releaseSharedPeekTerminal(entry: SharedPeekTerminal) {
  entry.reveal?.dispose()
  entry.reveal = null
  entry.term.clearSelection()
  entry.term.reset()
  entry.term.element?.remove()
  entry.leased = false
}

type TerminalOutputFrame = {
  data: string
  encoding?: string
}

// Hover mode: read-only snapshot that resets on each server push.
// Pinned mode: stays open, shows input bar for sending commands, resizable.
type TerminalHoverPaneProps = {
  overChat?: boolean
  agentId: string
  agentName: string
  pinned: boolean
  terminalInputAllowed: boolean
  anchorRef: React.RefObject<HTMLElement | null>
  onDismiss: () => void
  onMouseEnter: () => void
  onMouseLeave: () => void
}

// The pane appears once xterm has loaded; until then there is nothing to show.
// A failed load is shown where the pane would open, with a retry.
function TerminalHoverPane(props: TerminalHoverPaneProps) {
  const { xterm, error, retry } = useXterm()
  if (xterm) return <TerminalHoverPaneLoaded key={props.agentId} {...props} Terminal={xterm.Terminal} />
  if (!error) return null
  const rect = props.anchorRef.current?.getBoundingClientRect()
  return createPortal(
    <div
      className="fleet-terminal-load-failed"
      role="alert"
      style={{ position: 'fixed', left: rect?.left ?? 16, top: rect ? rect.bottom + 4 : 16, zIndex: 100000, background: '#1a1a1a', color: '#ddd', font: "12px 'SF Mono', Menlo, monospace", padding: '6px 10px', borderRadius: 4, display: 'flex', gap: 8, alignItems: 'center' }}
      onMouseEnter={props.onMouseEnter}
      onMouseLeave={props.onMouseLeave}
    >
      <span>Terminal failed to load: {error}</span>
      <button type="button" onClick={retry}>Retry</button>
      {props.overChat && <button type="button" onClick={props.onDismiss}>Close</button>}
    </div>,
    document.body,
  )
}

function TerminalHoverPaneLoaded({ agentId, agentName, pinned, overChat, terminalInputAllowed: advertisedTerminalInputAllowed, anchorRef, onDismiss, onMouseEnter, onMouseLeave, Terminal }: TerminalHoverPaneProps & { Terminal: typeof import('xterm').Terminal }) {
  // The pane is portaled to <body> so it's OUTSIDE the chat shape's opacity group
  // (the chat sits at a semi-transparent resting opacity; a child can't be more
  // opaque than its parent). Rendered fixed, anchored to the chat input's bottom
  // edge, re-measured each frame so it tracks the panel as the canvas pans/zooms.
  const [anchor, setAnchor] = useState<{ left: number; top: number; width: number; height?: number } | null>(null)
  useEffect(() => {
    const remeasure = () => {
      const el = overChat ? anchorRef.current?.closest('.fleet-chat-shape') : anchorRef.current
      if (el) {
        const r = el.getBoundingClientRect()
        const viewport = window.visualViewport
        let box: { left: number; top: number; width: number; height?: number } = { left: r.left, top: r.bottom, width: r.width }
        if (overChat && isPhoneViewport()) {
          box = { left: viewport?.offsetLeft ?? 0, top: viewport?.offsetTop ?? 0, width: viewport?.width ?? innerWidth, height: viewport?.height ?? innerHeight }
        } else if (overChat) {
          const width = Math.min(r.width, 860)
          const height = Math.min(r.height, 560, viewport?.height ?? innerHeight)
          box = { left: r.left + (r.width - width) / 2, top: r.top + (r.height - height) / 2, width, height }
        }
        setAnchor(prev => prev && prev.left === box.left && prev.top === box.top && prev.width === box.width && prev.height === box.height ? prev : box)
      }
    }
    let raf = 0
    const measure = () => {
      remeasure()
      raf = requestAnimationFrame(measure)
    }
    raf = requestAnimationFrame(measure)
    // Raising the on-screen keyboard shifts visualViewport without moving the
    // anchor element's layout box, so a rAF-only loop observes the pane drag a
    // frame late (or never, while the keyboard animates). Re-pin synchronously
    // on every viewport signal so the portaled pane stays under the input area
    // with the keyboard raised. This is what lets the terminal field converge
    // on the recording-gated keyboard policy without reopening the a52619b59
    // pane-drag bug.
    const vv = (window as any)?.visualViewport as VisualViewport | undefined
    vv?.addEventListener('resize', remeasure)
    vv?.addEventListener('scroll', remeasure)
    window.addEventListener('resize', remeasure)
    window.addEventListener('scroll', remeasure, true)
    return () => {
      cancelAnimationFrame(raf)
      vv?.removeEventListener('resize', remeasure)
      vv?.removeEventListener('scroll', remeasure)
      window.removeEventListener('resize', remeasure)
      window.removeEventListener('scroll', remeasure, true)
    }
  }, [anchorRef, overChat])
  const containerRef = useRef<HTMLDivElement>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  const termRef = useRef<Terminal | null>(null)
  const terminalTransportRef = useRef<TerminalTransport | null>(null)
  const latestSubmit = useRef(0)
  const [submitNotice, setSubmitNotice] = useState('')
  const pinnedRef = useRef(pinned)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const [status, setStatus] = useState<'connecting' | 'connected' | 'error'>('connecting')
  const [height, setHeight] = useState(210)
  const [terminalInputAllowed, setTerminalInputAllowed] = useState(advertisedTerminalInputAllowed === true)
  const [scale, setScale] = useState(1)
  // The peek renders a fixed grid sized to the agent's REAL tmux window width
  // (reported by the daemon via a 'size' message), then CSS-scales it to fit the
  // panel. PEEK_COLS/ROWS are only the fallback until the first 'size' arrives —
  // a grid narrower than the window would garble the absolute-positioned stream.
  const [gridCols, setGridCols] = useState(PEEK_COLS)
  const [gridRows, setGridRows] = useState(PEEK_ROWS)
  const gridColsRef = useRef(gridCols)
  const gridRowsRef = useRef(gridRows)
  useEffect(() => { gridColsRef.current = gridCols }, [gridCols])
  useEffect(() => { gridRowsRef.current = gridRows }, [gridRows])
  const dragRef = useRef<{ startY: number; startH: number } | null>(null)
  const paneRef = useRef<HTMLDivElement>(null)

  useEffect(() => { pinnedRef.current = pinned }, [pinned])
  useEffect(() => {
    setTerminalInputAllowed(advertisedTerminalInputAllowed === true)
  }, [advertisedTerminalInputAllowed])

  // Create at the PEEK_COLS×PEEK_ROWS fallback, then resize to the agent's real
  // tmux window size when the 'size' message arrives (see the WS handler below).
  // The grid MUST match the window: the agent's TUI repaints at the window's
  // column count using absolute cursor positioning, so a mismatched grid garbles
  // every frame. We never reflow the grid to fit the popup — instead we scale the
  // rendered terminal visually (see the scale effect below).
  useEffect(() => {
    if (!containerRef.current) return
    const { term, release, surface, fresh } = leasePeekTerminal(Terminal, containerRef.current)
    const tag = tagTerminalFirstRender(term, surface, fresh)
    termRef.current = term
    try {
      term.resize(gridColsRef.current, gridRowsRef.current)
    } catch (e) {
      setStatus('error')
      const message = e instanceof Error ? e.message : String(e)
      term.write(`\r\nTerminal resize failed: ${message}\r\n`)
    }
    return () => {
      tag.dispose()
      release()
      termRef.current = null
    }
  }, [Terminal])

  // Scale the fixed-grid terminal to fit the pane width (no horizontal scroll).
  useEffect(() => {
    let raf = 0
    const measure = () => {
      const inner = containerRef.current?.querySelector('.xterm') as HTMLElement | null
      const body = bodyRef.current
      if (!inner || !body) return
      const natW = inner.offsetWidth
      if (!natW) { raf = requestAnimationFrame(measure); return }
      setScale(Math.min(1, body.clientWidth / natW))
    }
    raf = requestAnimationFrame(measure)
    const ro = new ResizeObserver(() => measure())
    if (bodyRef.current) ro.observe(bodyRef.current)
    return () => { cancelAnimationFrame(raf); ro.disconnect() }
  }, [height, status, gridCols])

  useEffect(() => {
    if (!agentId) return
    let cancelled = false
    let retryTimer: ReturnType<typeof setTimeout> | null = null
    let activeFallbackTimer: ReturnType<typeof setTimeout> | null = null

    const clearActiveFallbackTimer = () => {
      if (activeFallbackTimer) {
        clearTimeout(activeFallbackTimer)
        activeFallbackTimer = null
      }
    }

    const writeOutput = (msg: TerminalOutputFrame) => {
      const term = termRef.current
      if (!term) return
      if (msg.encoding === 'base64') {
        const bytes = Uint8Array.from(atob(msg.data), c => c.charCodeAt(0))
        term.write(bytes)
      } else {
        term.write(msg.data)
      }
    }

    const connect = (attempt = 0) => {
      if (cancelled) return
      clearActiveFallbackTimer()
      const previousTransport = terminalTransportRef.current
      terminalTransportRef.current = null
      previousTransport?.close()
      termRef.current?.clear()
      setStatus('connecting')
      let sawAuthoritativeSize = false
      let fallbackFlushed = false
      const pendingOutput: TerminalOutputFrame[] = []
      const flushPendingOutput = () => {
        if (!termRef.current) return
        for (const msg of pendingOutput) writeOutput(msg)
        pendingOutput.length = 0
      }
      activeFallbackTimer = setTimeout(() => {
        if (sawAuthoritativeSize || cancelled) return
        fallbackFlushed = true
        for (const msg of pendingOutput) writeOutput(msg)
      }, 1500)

      // /ws/terminal must hit the fleet server (where the daemon is connected),
      // NOT the page origin — on the local copy the page is served from 5176 but
      // the daemon talks to Fly, so the page-origin socket had no daemon behind it.
      const terminalTransport = openTerminalTransport({
        agentId,
        onOpen: () => {
          if (cancelled) { terminalTransport.close(); return }
          setStatus('connected')
        },
        onFrame: (msg) => {
          if (cancelled) return
          if (msg.type === 'size' && msg.cols && msg.rows) {
            // The daemon reports the agent's real tmux window size. Resize the live
            // grid to match so the absolute-positioned stream renders cleanly; the
            // scale effect then re-fits it to the panel width.
            setGridCols(msg.cols)
            setGridRows(msg.rows)
            try {
              const term = termRef.current
              term?.resize(msg.cols, msg.rows)
              clearActiveFallbackTimer()
              if (!sawAuthoritativeSize) {
                sawAuthoritativeSize = true
                term?.clear()
                flushPendingOutput()
              }
            } catch { void 0 }
          } else if (msg.type === 'output' && msg.data && termRef.current) {
            const output = { type: 'output', data: msg.data, encoding: msg.encoding }
            if (sawAuthoritativeSize) {
              writeOutput(output)
            } else {
              pendingOutput.push(output)
              if (fallbackFlushed) writeOutput(output)
            }
          } else if (msg.type === 'capabilities') {
            setTerminalInputAllowed(msg.terminalInputAllowed === true || msg.capabilities?.terminalInputAllowed === true)
          } else if (msg.type === 'error') {
            setStatus('error')
          }
        },
        onError: () => {
          if (!cancelled) setStatus('error')
        },
        onClose: () => {
          if (cancelled) return
          if (terminalTransportRef.current !== terminalTransport) return
          clearActiveFallbackTimer()
          const delay = Math.min(5000, 500 * Math.max(1, attempt + 1))
          setStatus('connecting')
          retryTimer = setTimeout(() => connect(attempt + 1), delay)
        },
      })
      terminalTransportRef.current = terminalTransport
    }

    connect()
    return () => {
      cancelled = true
      if (retryTimer) clearTimeout(retryTimer)
      clearActiveFallbackTimer()
      terminalTransportRef.current?.close()
      terminalTransportRef.current = null
    }
  }, [agentId])

  const sendInput = (data: string) => {
    if (!terminalInputAllowed) return
    terminalTransportRef.current?.input(data)
  }

  const submitInput = async (text: string) => {
    const attempt = ++latestSubmit.current
    setSubmitNotice('Waiting for terminal confirmation…')
    try {
      if (!terminalInputAllowed) throw new Error('Terminal text input is disabled. Input was not sent.')
      const transport = terminalTransportRef.current
      if (!transport) throw new Error('Terminal connection unavailable. Input was not sent.')
      const sent = await transport.submit(text)
      if (latestSubmit.current === attempt) setSubmitNotice('')
      return sent
    } catch (error) {
      if (latestSubmit.current === attempt) setSubmitNotice(error instanceof Error ? error.message : String(error))
      return false
    }
  }

  const interruptTerminal = () => {
    fleetEphemeral('interrupt', { agent: agentId }).catch((e: unknown) => {
      setStatus('error')
      const message = e instanceof Error ? e.message : String(e)
      termRef.current?.write(`\r\nInterrupt failed: ${message}\r\n`)
    })
  }

  // Jump the terminal to its newest output. This deliberately does NOT go
  // through sendInput(): that writes raw bytes to the attached PTY, and the
  // scrollback being jumped out of belongs to tmux, not to the program inside
  // it. Ctrl+End has to arrive as a tmux key, which is what send-key does.
  const jumpToBottom = () => {
    sendKey(agentId, 'C-End').catch((e: unknown) => {
      // A control that silently does nothing is the complaint that started
      // this, so a failed jump has to be visible in the pane.
      setStatus('error')
      const message = e instanceof Error ? e.message : String(e)
      termRef.current?.write(`\r\nJump to bottom failed: ${message}\r\n`)
    })
  }

  const shortId = agentId.replace('fleet:', '')
  // Unsent terminal text is scoped per agent so pinning a second agent's pane
  // does not offer the first one's half-typed command.
  const terminalDraftKey = `terminal:${agentId}`

  const handleResizePointerDown = (e: React.PointerEvent) => {
    stopEventPropagation(e)
    dragRef.current = { startY: e.clientY, startH: height }
    dragCoordinator.claim(
      (ev) => {
        if (!dragRef.current) return
        const delta = ev.clientY - dragRef.current.startY
        setHeight(Math.max(100, dragRef.current.startH + delta))
      },
      () => { dragRef.current = null },
    )
  }

  return createPortal((
    // Carrier provides the .fleet-chat-shape scoped CSS + custom properties the
    // pane styles depend on (it's portaled out of the real chat shape). display:
    // contents so it adds no box and no opacity group — the pane stays fully opaque.
    <div className="fleet-chat-shape" style={{ display: 'contents' }}>
    <div
      ref={paneRef}
      data-over-chat={overChat || undefined}
      className={`fleet-terminal-hover-pane${pinned ? ' fleet-terminal-hover-pane-pinned' : ''}`}
      style={{
        position: 'fixed',
        left: anchor?.left ?? 0,
        top: anchor?.top ?? 0,
        width: anchor?.width ?? 0,
        height: anchor?.height,
        right: 'auto',
        visibility: anchor ? 'visible' : 'hidden',
      }}
      onMouseEnter={onMouseEnter}
      onMouseLeave={pinned ? undefined : onMouseLeave}
      onPointerDown={stopEventPropagation}
      onPointerMove={stopEventPropagation}
    >
      {/* No header bar — wasted space. Pinned peeks keep a tiny floating close. */}
      {pinned && (
        <button
          className="fleet-terminal-hover-close"
          title="Close terminal"
          onPointerDown={stopEventPropagation}
          onClick={(e) => { stopEventPropagation(e as any); onDismiss() }}
          style={{ position: 'absolute', top: 2, right: 4, zIndex: 3 }}
        >
          ×
        </button>
      )}
      <div
        ref={bodyRef}
        className="fleet-terminal-hover-body"
        style={overChat ? { flex: 1, minHeight: 0 } : { height, flex: 'none' }}
      >
        {/* Live scaled screen for the hover/pinned peek. */}
        <div
          className="fleet-terminal-hover-scale"
          style={{ transform: `scale(${scale})`, transformOrigin: 'bottom left', position: 'absolute', left: 0, bottom: 0 }}
        >
          <div ref={containerRef} />
        </div>
      </div>
      {pinned && (
        // Pinned read-only terminals keep dedicated controls but no text field.
        <div className="fleet-terminal-hover-input-bar"
          onPointerDown={stopEventPropagation}
          onPointerMove={stopEventPropagation}
        >
          {terminalInputAllowed && (
            <>
              <span className="fleet-terminal-hover-prompt">$</span>
              {/* Shared ComposerField with the terminal key policy: the same
                textarea + voice registration + recording-gated touch keyboard
                + draft persistence + sent-history as the chat composer. The
                pane stays anchored above via the visualViewport-tracked anchor
                (see above), so the converged keyboard no longer drags it.
                Transport stays PTY (submitInput), Tab/Ctrl-C/Ctrl-D/Escape
                still send control bytes, and arrows now walk sent-history. */}
              <ComposerField
                sendTargets={[agentId]}
                agentNames={{ [agentId]: agentName || shortId }}
                onSend={submitInput}
                onTerminalControl={(data) => sendInput(data)}
                inputRef={inputRef}
                className="fleet-terminal-hover-input"
                // The pane can now be pinned by a terminal-card notification for an
                // agent this panel is not addressing, so it has to say whose
                // terminal this is. Carried in the existing placeholder — which
                // already reported connection state — rather than a new header.
                placeholder={status === 'connected' ? `${agentName} — type or speak a command…` : status === 'error' ? `${agentName} — terminal unavailable, reconnecting…` : `${agentName} — connecting…`}
                isTouchDevice={_isTouchDevice}
                draftKey={terminalDraftKey}
                keyPolicy="terminal"
                voiceKind="terminal"
                submitViaVoiceFinal={false}
                clearVoiceOnBlur
                claimVoiceOnMount={pinned}
                style={{
                  width: '100%',
                  background: 'transparent',
                  border: '1px solid rgba(128, 128, 128, 0.15)',
                  borderRadius: 4,
                  padding: '3px 50px 3px 18px',
                  fontSize: composerFontSize(_isPhone),
                  color: 'inherit',
                  outline: 'none',
                  resize: 'none',
                  lineHeight: 1.4,
                  fontFamily: 'inherit',
                  fieldSizing: 'content',
                  maxHeight: 120,
                  boxSizing: 'border-box',
                } as any}
              />
            </>
          )}
          {submitNotice && <div role="status">{submitNotice}</div>}
          <button
            className="fleet-terminal-hover-jump-bottom"
            title="Send Ctrl+End"
            onPointerDown={(e) => { stopEventPropagation(e); jumpToBottom() }}
          >
            ^End
          </button>
          <button
            className="fleet-terminal-hover-ctrl-c"
            title="Send Ctrl+C"
            onPointerDown={(e) => { stopEventPropagation(e as any); interruptTerminal() }}
          >
            ^C
          </button>
        </div>
      )}
      {pinned && !overChat && (
        <div
          className="fleet-terminal-hover-resize-handle"
          onPointerDown={handleResizePointerDown}
          title="Drag to resize"
        />
      )}
    </div>
    </div>
  ), document.body)
}

// Recursively read a FileSystemDirectoryEntry, returning { file, path } pairs
// where path is relative to the dropped folder root (e.g. "figures/foo.png")
async function traverseDirectory(entry: FileSystemEntry, prefix = ''): Promise<{ file: File, path: string }[]> {
  if (entry.isFile) {
    const file = await new Promise<File>((res, rej) => (entry as FileSystemFileEntry).file(res, rej))
    return [{ file, path: prefix + entry.name }]
  }
  const dirEntry = entry as FileSystemDirectoryEntry
  const reader = dirEntry.createReader()
  const results: { file: File, path: string }[] = []
  let batch: FileSystemEntry[]
  do {
    batch = await new Promise<FileSystemEntry[]>((res, rej) => reader.readEntries(res, rej))
    for (const child of batch) {
      results.push(...await traverseDirectory(child, prefix + entry.name + '/'))
    }
  } while (batch.length > 0)
  return results
}

// Upload a markdown file, rewriting local image refs to stable URLs for any
// companion files present in the same drop event.
// companions: { file, path } pairs where path is relative to the drop root.
// mdRelPath: path of the md file itself relative to the drop root (for resolving relative image refs).
// warnOnUnresolved: if true and some image refs couldn't be matched, appends a hint to the returned link.
async function uploadMarkdownWithImages(
  mdFile: File,
  companions: { file: File, path: string }[],
  mdRelPath?: string,
  warnOnUnresolved?: boolean,
): Promise<string> {
  const text = await mdFile.text()
  // Find local image paths: ![alt](path) where path is not http
  const localPathRe = /!\[[^\]]*\]\(([^)]+)\)/g
  const localPaths = new Set<string>()
  let m: RegExpExecArray | null
  while ((m = localPathRe.exec(text)) !== null) {
    if (!m[1].startsWith('http')) localPaths.add(m[1])
  }
  // Directory of the md file relative to the drop root (e.g. "report/" or "")
  const mdDir = mdRelPath ? mdRelPath.split('/').slice(0, -1).join('/') : ''
  // Upload companions that match a local path by relative path or basename fallback
  const urlMap = new Map<string, string>()
  const failedUploads = new Set<string>()
  for (const localPath of localPaths) {
    const ref = localPath.replace(/^\.\//, '')
    const resolvedPath = mdDir ? `${mdDir}/${ref}` : ref
    const base = ref.split('/').pop() || ref
    const match =
      companions.find(c => c.path === resolvedPath) ||
      companions.find(c => c.file.name === base)
    if (!match) continue
    try {
      const fd = new FormData()
      fd.append('file', match.file, match.file.name)
      const r = await fetch(`${FLEET_API}/api/upload`, { method: 'POST', body: fd })
      if (!r.ok) { failedUploads.add(localPath); continue }
      const { url } = await r.json()
      urlMap.set(localPath, `${FLEET_API}${url}`)
    } catch {
      failedUploads.add(localPath)
    }
  }
  // Rewrite markdown and upload
  let rewritten = text
  for (const [orig, stable] of urlMap) {
    rewritten = rewritten.split(`](${orig})`).join(`](${stable})`)
  }
  const rewrittenFile = new File([new Blob([rewritten], { type: 'text/markdown' })], mdFile.name, { type: 'text/markdown' })
  const fd = new FormData()
  fd.append('file', rewrittenFile, rewrittenFile.name)
  const r = await fetch(`${FLEET_API}/api/upload`, { method: 'POST', body: fd })
  if (!r.ok) throw new Error(`markdown upload failed: ${r.status}`)
  const { url, name } = await r.json()
  let link = `[${name}](${FLEET_API}${url})`
  if (warnOnUnresolved && localPaths.size > 0) {
    const hasUnresolved = [...localPaths].some(p => !urlMap.has(p) || failedUploads.has(p))
    if (hasUnresolved) {
      link += '\n⚠️ Some images couldn\'t be uploaded — drag the containing folder instead of the file.'
    }
  }
  return link
}

async function uploadFileAsChatLink(file: File): Promise<string> {
  const formData = new FormData()
  formData.append('file', file, file.name)
  const resp = await fetch(`${FLEET_API}/api/upload`, { method: 'POST', body: formData })
  if (!resp.ok) throw new Error(`upload failed: ${resp.status}`)
  const { url, name } = await resp.json()
  return file.type.startsWith('image/')
    ? `![${name}](${FLEET_API}${url})`
    : `[${name}](${FLEET_API}${url})`
}

async function uploadEntriesAsChatLinks(entries: { file: File, path: string }[], isFlat: boolean): Promise<string[]> {
  const links: string[] = []
  const mdEntries = entries.filter(({ file: f }) => f.name.endsWith('.md') || f.type === 'text/markdown')
  const otherEntries = entries.filter(({ file: f }) => !f.name.endsWith('.md') && f.type !== 'text/markdown')

  for (const { file, path } of mdEntries) {
    const companions = entries.filter(entry => entry.path !== path)
    links.push(await uploadMarkdownWithImages(file, companions, path, isFlat))
  }
  for (const { file } of otherEntries) {
    if (mdEntries.length > 0 && /\.(png|jpg|jpeg|gif|svg|webp)$/i.test(file.name)) continue
    links.push(await uploadFileAsChatLink(file))
  }
  return links
}

function insertIntoTextarea(ta: HTMLTextAreaElement, text: string) {
  const pos = ta.selectionStart ?? ta.value.length
  ta.value = ta.value.slice(0, pos) + text + ta.value.slice(pos)
  ta.setSelectionRange(pos + text.length, pos + text.length)
  ta.dispatchEvent(new Event('input', { bubbles: true }))
}

function insertAttachmentIntoTextarea(ta: HTMLTextAreaElement, text: string) {
  const pos = ta.selectionStart ?? ta.value.length
  const before = ta.value.slice(0, pos)
  const after = ta.value.slice(pos)
  insertIntoTextarea(ta, (before && !before.endsWith('\n') ? '\n' : '') + text + (after && !after.startsWith('\n') ? '\n' : ''))
  ta.focus()
}

function shareTargetTokenFromLocation(): string | null {
  if (typeof window === 'undefined') return null
  return new URL(window.location.href).searchParams.get('shareTarget')
}

function clearShareTargetTokenFromLocation() {
  if (typeof window === 'undefined') return
  const url = new URL(window.location.href)
  if (!url.searchParams.has('shareTarget')) return
  url.searchParams.delete('shareTarget')
  window.history.replaceState(window.history.state, '', url.toString())
}

function dataTransferHasFiles(dataTransfer: DataTransfer | null | undefined): boolean {
  if (!dataTransfer) return false
  const types = [...(dataTransfer.types || [])]
  if (types.includes('Files')) return true
  if ([...(dataTransfer.items || [])].some(item => item.kind === 'file')) return true
  return (dataTransfer.files?.length || 0) > 0
}

function composerDropContent(dataTransfer: DataTransfer): { text: string; imageUrl?: string } {
  const text = dataTransfer.getData('text/plain')
  const uri = dataTransfer.getData('text/uri-list').split(/\r?\n/).find(line => line && !line.startsWith('#')) || ''
  const html = dataTransfer.getData('text/html')
  if (html) {
    const image = new DOMParser().parseFromString(html, 'text/html').querySelector('img[src]')
    if (image) {
      try {
        const url = new URL(image.getAttribute('src')!, uri || undefined)
        if (text && text.trim() !== uri && text.trim() !== url.href) return { text }
        if (url.href.startsWith('data:image/')) return { text: '', imageUrl: url.href }
        if (url.protocol === 'https:' || url.protocol === 'http:') {
          const alt = (image.getAttribute('alt') || 'Image').replace(/([\\\[\]])/g, '\\$1')
          return { text: `![${alt}](<${url.href.replace(/>/g, '%3E')}>)`, imageUrl: url.href }
        }
      } catch {
        // A non-URL image source can still carry ordinary dragged text.
      }
    }
  }
  const fallback = text || uri
  return fallback.startsWith('data:image/') ? { text: '', imageUrl: fallback } : { text: fallback }
}

async function dataImageEntries(url: string): Promise<{ entries: { file: File; path: string }[]; isFlat: boolean }> {
  const response = await fetch(url)
  const blob = await response.blob()
  const extension = ({ 'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp', 'image/svg+xml': 'svg' } as Record<string, string>)[blob.type] || 'img'
  const file = new File([blob], `dropped-image.${extension}`, { type: blob.type })
  return { entries: [{ file, path: file.name }], isFlat: true }
}

async function dataTransferEntries(dataTransfer: DataTransfer | null | undefined): Promise<{ entries: { file: File, path: string }[], isFlat: boolean }> {
  // Read every item before awaiting a directory: the browser protects the
  // transfer once drop dispatch ends. Virtual image files need not have an entry.
  const items = [...(dataTransfer?.items || [])]
    .filter(item => item.kind === 'file')
    .map(item => ({ file: item.getAsFile(), entry: item.webkitGetAsEntry?.() }))
  const files = [...(dataTransfer?.files || [])]
  const entries: { file: File, path: string }[] = []
  let isFlat = true

  if (items.length > 0) {
    for (const { file, entry } of items) {
      if (entry?.isDirectory) {
        isFlat = false
        entries.push(...await traverseDirectory(entry))
      } else if (file) {
        entries.push({ file, path: file.name })
      } else if (entry) {
        entries.push(...await traverseDirectory(entry))
      }
    }
  } else {
    for (const file of files) {
      entries.push({ file, path: file.name })
    }
  }

  return { entries, isFlat }
}

// --- Voice + trackpad input (global, one-time init) ---
initVoice()



// --- Markdown renderer using markdown-it + KaTeX ---

// Chat and delegation cards pass esc()'d Markdown. The shared renderer
// decodes it once, including in the source used by Copy.
export function tldaRenderMarkdown(escapedInput: string, macros?: Record<string, string>, proposals = false): string {
  // Extract «...» chip tokens before KaTeX rendering — math inside tokens
  // (e.g. «highlight:text $x^2$#shape:ID») would otherwise be converted to
  // HTML spans, breaking the postProcess regex.
  const chipSlots: string[] = []
  const safeInput = escapedInput.replace(/«[^»]+»/g, (tok) => {
    chipSlots.push(tok)
    return `\x00CHIP${chipSlots.length - 1}\x00`
  })
  let rendered = renderMarkdownUtil(safeInput, macros, { proposals })
  for (let i = 0; i < chipSlots.length; i++) {
    rendered = rendered.replace(`\x00CHIP${i}\x00`, chipSlots[i])
    rendered = rendered.replace(`CHIP${i}`, chipSlots[i])
  }
  return rendered
}

// Both a task and a chat open the same files and copy from the authored source.
export function useChatMessageLinks(
  shapeId: TLShapeId,
  shapeContainerRef: { current: HTMLElement | null },
  links?: Partial<ChatLinkActions>,
) {
  const editor = useEditor()
  const doc = useContext(ProjectContext)
  const { addToast } = useToasts()
  const openMarkdownColumn = useCallback((title: string, sourceEl: HTMLElement, source?: { path?: string; section?: string; url?: string }) => {
    return openChatMarkdownColumn({
      editor,
      sourceShapeId: shapeId,
      title,
      sourceEl,
      placementEl: shapeContainerRef.current,
      sourcePath: source?.path,
      sourceUrl: source?.url,
      logPrefix: 'fleet-chat',
      showError: (message) => addToast({ title: message, severity: 'error' }),
      projectName: doc?.projectName ?? null,
    })
  }, [addToast, editor, shapeId, doc?.projectName])

  const openMarkdownChipFromTarget = useCallback((target: HTMLElement, stopPropagation: () => void): boolean => {
    return openMarkdownChipFromTargetElement({
      target,
      stopPropagation,
      openMarkdownColumn,
      showError: (message) => addToast({ title: message, severity: 'error' }),
    })
  }, [addToast, openMarkdownColumn])

  const openTask = useCallback((taskId: string, element: HTMLElement) => {
    const mainEditor = (window as Window & { __tldraw_editor__?: Editor }).__tldraw_editor__ || editor
    const beside = (shapeContainerRef.current || element).getBoundingClientRect()
    const at = element.getBoundingClientRect()
    void openChatRecordReference(mainEditor, { x: beside.right + 16, y: at.top }, taskId, 'press', { shapeId: String(shapeId), rect: beside })
      .catch(error => addToast({ title: `Could not open ${taskId}: ${error instanceof Error ? error.message : String(error)}`, severity: 'error' }))
  }, [addToast, editor, shapeId])

  // What a click on anything in chat opens. A click asks this, and so does a
  // press on something draggable that never became a drag. The page hosting the
  // chat supplies `links` for whatever it does differently.
  const followChatLink = useCallback((pressed: HTMLElement) => {
    const showError = (message: string) => { addToast({ title: message, severity: 'error' }) }
    const beside = shapeContainerRef.current
    const actions: Partial<ChatLinkActions> = {
      openPage: link => { openChatPlaceLink(editor, link.element, beside, showError) },
      // A link to a page of the project being read moves this reader there.
      goToProjectPlace: link => openProjectPageLink(editor, link, doc, showError),
      openVersion: reference => openVersionReference(reference, doc?.projectName),
      // An outline link opens its outline here, over the chat it was sent in.
      openOutline: openOutlineLink,
      openFile: target => openSourceLineChip(target)
        || openMarkdownChipFromTarget(target, () => {})
        || openSourcePlaceChip(editor, target, beside, showError)
        || openChatFileCard(editor, target, beside),
      openTask,
      openAgent: agentId => {
        const agent = findReferencedAgent(agentId, getAgents())
        if (agent) focusExistingAgentChat(editor, fleetAgentExactName(agent))
      },
      ...links,
    }
    return followLink(pressed, actions)
  }, [addToast, doc, editor, links, openMarkdownChipFromTarget, openTask, shapeContainerRef])

  const handleDocLinkClick = useCallback((e: MouseEvent) => {
    if (e.button !== 0) return
    if ((e.target as HTMLElement).closest('a[href]') && (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey)) return
    const followed = followChatLink(e.target as HTMLElement)
    if (followed) {
      if (followed === 'opened') e.preventDefault()
      e.stopPropagation()
      return
    }

    // Copy button on code blocks and unified Bash tool headers
    const copyBtn = (e.target as HTMLElement).closest('.code-block-copy') as HTMLElement | null
    if (copyBtn) {
      const toolLine = copyBtn.closest('.tool-line') as HTMLElement | null
      const nextWrap = toolLine?.nextElementSibling?.classList.contains('code-block-wrap')
        ? toolLine.nextElementSibling
        : null
      const wrap = copyBtn.closest('.code-block-wrap') ?? nextWrap
      const source = wrap?.querySelector('template.code-block-copy-source') as HTMLTemplateElement | null
      const fallback = wrap?.querySelector('pre, .fold-body, .diff-tex') as HTMLElement | null
      const text = source?.content.textContent ?? toolLine?.dataset.cmd ?? fallback?.innerText ?? fallback?.textContent
      if (text != null) {
        navigator.clipboard.writeText(text).then(() => {
          copyBtn.textContent = '✓'
          copyBtn.classList.add('code-block-copy-success')
          setTimeout(() => { copyBtn.textContent = '⎘'; copyBtn.classList.remove('code-block-copy-success') }, 1500)
        })
      }
      return
    }
  }, [followChatLink])
  return { followChatLink, handleDocLinkClick }
}

export function useChatMessagePresses(chatLogEl: HTMLDivElement | null, handleDocLinkClick: (e: MouseEvent) => void) {
  const suppressNativeChipClickUntilRef = useRef(0)
  // A press has already followed the link under it, so the click the browser
  // sends afterwards must not open the address again.
  const pressFollowedLinkRef = useRef(false)
  // Attach click/tap handlers to the chat scroll container.
  // Listener-based (not JSX prop) because the handlers need delegated access to
  // HTML rows rendered from message markup.
  useEffect(() => {
    const el = chatLogEl
    if (!el) return
    // Touch: a tap on a text chip never synthesizes a `click`, so the
    // click-delegated chip/link handlers below are dead on iPad. Drive them
    // from a movement-guarded pointerup for touch instead. The movement guard
    // means a drag-to-scroll that lifts off on a chip does NOT fire an open;
    // the timestamp dedupe stops a mouse `click` from double-firing.
    let downX = 0, downY = 0, lastTouchHandled = 0
    // Keep the writer's selection. WebKit sends a compatibility mousedown
    // to the newly opened panel, so cancel that sequence on the link's
    // touchend once its pointerup has actually handled the tap.
    const keepWriterFocus = (e: MouseEvent | TouchEvent) => {
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
      if ('button' in e ? e.button !== 0 : !pressFollowedLinkRef.current || e.touches.length) return
      if (!document.activeElement?.closest('.fleet-source-editor .cm-editor')) return
      const link = (e.target as Element).closest<HTMLAnchorElement>('a.chat-link[href]')
      if (link && outlineLinkTarget(link.href, window.location.href)) e.preventDefault()
    }
    const onPointerDown = (e: PointerEvent) => {
      if (e.pointerType !== 'touch' && e.pointerType !== 'pen') return
      pressFollowedLinkRef.current = false
      downX = e.clientX; downY = e.clientY
    }
    const onPointerUp = (e: PointerEvent) => {
      // Finger AND stylus: a tap on a markdown/file chip never synthesizes a
      // `click`, so the mouse-only open handler was dead on iPad/pen. 16px guard
      // so a drag-to-scroll that lifts off on a chip does NOT open it (a thumb
      // drifts >10px on a real tap).
      if (e.pointerType !== 'touch' && e.pointerType !== 'pen') return
      if (Math.abs(e.clientX - downX) > 16 || Math.abs(e.clientY - downY) > 16) return
      lastTouchHandled = e.timeStamp
      handleDocLinkClick(e)
      pressFollowedLinkRef.current = e.defaultPrevented
    }
    const onClick = (e: Event) => {
      // A reference is a real link now (chat-render.mjs referenceTag), so a
      // plain left-click must not also navigate: it keeps the open it always
      // did. A modified click (new tab, download) is the browser's.
      const mouse = e as MouseEvent
      if ((e.target as Element | null)?.closest?.('a.ref-chip')) {
        if (mouse.metaKey || mouse.ctrlKey || mouse.shiftKey || mouse.altKey || mouse.button !== 0) return
        e.preventDefault()
      }
      if ((e.target as Element | null)?.closest?.(CHAT_DOC_LINK_SELECTOR)) {
        if (mouse.metaKey || mouse.ctrlKey || mouse.shiftKey || mouse.altKey || mouse.button !== 0) return
        e.preventDefault()
      }
      if (Date.now() < suppressNativeChipClickUntilRef.current || e.timeStamp - lastTouchHandled < 700) {
        // Left alone, the browser would open a followed link's address a
        // second time, in a new tab.
        if (pressFollowedLinkRef.current && (e.target as Element | null)?.closest?.('.chat-link')) e.preventDefault()
        return
      }
      handleDocLinkClick(mouse)
    }
    el.addEventListener('pointerdown', onPointerDown)
    el.addEventListener('pointerup', onPointerUp)
    el.addEventListener('mousedown', keepWriterFocus, true)
    el.addEventListener('touchend', keepWriterFocus, { capture: true, passive: false })
    el.addEventListener('click', onClick)
    return () => {
      el.removeEventListener('pointerdown', onPointerDown)
      el.removeEventListener('pointerup', onPointerUp)
      el.removeEventListener('mousedown', keepWriterFocus, true)
      el.removeEventListener('touchend', keepWriterFocus, true)
      el.removeEventListener('click', onClick)
    }
  }, [chatLogEl, handleDocLinkClick])
  return { pressFollowedLinkRef, suppressNativeChipClickUntilRef }
}

// --- Viewer context helper ---

function gatherViewerContext(editor: any, doc: any, chatShapeId?: string, version?: string | null) {
  if (!editor || !doc) return null
  const mainEd = (window as any).__tldraw_editor__ || editor
  const camera = mainEd.getCamera()
  const viewport = mainEd.getViewportPageBounds()
  const visiblePages: number[] = []
  const viewportEdges: { page: number; topY: number; bottomY: number }[] = []
  // Multi-map book docs lay each chapter out on its own tldraw page in
  // per-map-local coordinates, so unscoped bounds coincide near the origin
  // and every chapter matches any viewport there. Scope the hit test to the
  // viewed page via each shape record's parentId (BookDeckNavWrapper's
  // pattern: the loader's tldrawPageId is a pre-map id that must not be
  // compared against the editor). Entries without a shape record keep the
  // bounds-only behavior.
  const currentPageId = mainEd.getCurrentPageId?.() ?? null
  if (doc.pages && viewport) {
    doc.pages.forEach((page: any, i: number) => {
      const b = page.bounds
      if (!b) return
      if (currentPageId && page.shapeId) {
        const rec = mainEd.store?.get?.(page.shapeId)
        if (rec && rec.parentId !== currentPageId) return
      }
      const bw = b.w ?? b.width ?? 0
      const bh = b.h ?? b.height ?? 0
      if (b.x + bw > viewport.minX && b.x < viewport.maxX &&
          b.y + bh > viewport.minY && b.y < viewport.maxY) {
        visiblePages.push(i + 1)
        const topY = Math.max(viewport.minY - b.y, 0)
        const bottomY = Math.min(viewport.maxY - b.y, bh)
        viewportEdges.push({ page: i + 1, topY, bottomY })
      }
    })
  }
  const compareRef = (window as any).__tlda_compare_ref__ || null
  // The open SOURCE files, for build scheduling: the client already resolved
  // its laid-out pages to sources, so it reports them rather than making the
  // server re-derive page → source (which also breaks in one-doc deck mode,
  // where pages are slides, not page-info entries — there the deck behind
  // slideInfo is the open document).
  const openSources: string[] = []
  for (const pageNumber of visiblePages) {
    const file = doc.pages?.[pageNumber - 1]?.source?.file
    if (typeof file === 'string' && file) openSources.push(file)
  }
  if (openSources.length === 0 && Array.isArray((doc as any).slideInfo)) {
    const deck = (doc as any).slideInfo[0]?.source?.file
    if (typeof deck === 'string' && deck) openSources.push(deck)
  }
  const ctx: any = {
    // The docview's project identity is `name` (`projectName` is never set on
    // book docs); without the fallback every book view reports doc:null and
    // server-side presence matching drops it.
    doc: doc.projectName || doc.name || null,
    version: version || null,
    compareRef,
    compareRefs: (window as any).__tlda_compare_refs__ ?? (compareRef ? [compareRef] : []),
    page: visiblePages.length === 1 ? visiblePages[0] : visiblePages.length > 1 ? visiblePages : null,
    sourceFiles: [...new Set(openSources)],
    camera: { x: Math.round(camera.x), y: Math.round(camera.y), z: Math.round(camera.z * 100) / 100 },
    chatShapeId: chatShapeId || undefined,
    chatTargetsInView: chatTargetsInView(mainEd, viewport, getAgents() || []),
    browser: /Chrome/.test(navigator.userAgent) ? 'chrome' : /Safari/.test(navigator.userAgent) ? 'safari' : /Firefox/.test(navigator.userAgent) ? 'firefox' : 'unknown',
    _viewportEdges: hasSourceMapping(doc) ? viewportEdges : [],
  }
  // Resolve the slide in view across standalone horizontal decks, Writing
  // vertical strips (<shapeId>-writing), and embedded book deck pages.
  const deckResolution = resolveViewerDeckSlide(doc, viewport, {
    currentPageId,
    getShape: (id: string) => (mainEd.getShape?.(id) ?? mainEd.store?.get?.(id)) as ViewerDeckShapeRecord | null | undefined,
  })
  if (deckResolution) {
    const { slide, pageNumber, sourceFile } = deckResolution
    ctx.slide = { n: slide.index + 1, h: slide.indexh, v: slide.indexv, title: slide.title, id: slide.id, ...(slide.near ? { near: true } : {}) }
    if (!visiblePages.includes(pageNumber)) {
      visiblePages.push(pageNumber)
      ctx.page = visiblePages.length === 1 ? visiblePages[0] : visiblePages
    }
    if (sourceFile && !ctx.sourceFiles.includes(sourceFile)) {
      ctx.sourceFiles = [...ctx.sourceFiles, sourceFile]
    }
  }
  const stale = computeStaleness(mainEd, doc, version, visiblePages, viewport)
  if (stale) ctx.stale = stale
  sendViewingContext(ctx)
  return ctx
}

// Scheduler-facing viewing report: the docview calls this on camera and
// document changes so viewing presence exists even when nobody is chatting
// (chat used to be the only reporter). Sends throttle to one per 5s inside.
export function reportDocviewViewing(editor: any, doc: any) {
  if (!editor || !doc) return
  gatherViewerContext(editor, doc, undefined, currentDocVersion(null, editor) ?? undefined)
}

/**
 * Detect whether the pages under the camera have drifted from the current build
 * (Built). The version stamp is always Built; this is the *exceptional* flag
 * that rides on the location only when Displayed != Built. Returns null in the
 * normal (caught-up) case. Skips entirely when the user has scrubbed to another
 * version (the stamp won't equal Built then) — drift-vs-Built isn't meaningful.
 */
function computeStaleness(
  editor: any, doc: any, version: string | null | undefined,
  visiblePages: number[], viewport: any,
): { kinds: string[]; pages?: number[]; builtHash: string; note: string } | null {
  const sent = editor?.store?.get?.('shape:doc-version--sentinel' as TLShapeId)
  const rawHash = (sent as any)?.props?.commitHash
  const builtHash = rawHash && rawHash !== 'unknown' ? String(rawHash).slice(0, 7) : null
  if (!builtHash) return null
  // Scrubbed to a non-Built version → drift-vs-Built doesn't apply.
  if (version && version !== builtHash) return null

  const builtCount = getBuiltPageCount()
  const laidOutCount = doc?.pages?.length ?? 0
  const kinds = new Set<string>()
  const stalePages: number[] = []

  for (const pn of visiblePages) {
    const idx0 = pn - 1
    if (builtCount != null && idx0 >= builtCount) {        // doc shrank: page past the built end
      kinds.add('phantom'); stalePages.push(pn); continue
    }
    const shapeId = doc?.pages?.[idx0]?.shapeId
    const rh = shapeId ? getPageRenderHash(shapeId) : undefined
    if (rh == null) { kinds.add('unrendered'); stalePages.push(pn) }     // never rendered in this viewer yet
    else if (rh !== builtHash) { kinds.add('stale'); stalePages.push(pn) } // showing an older render
  }

  // doc grew: more built pages than are laid out, and the camera sits past the last laid-out page.
  if (builtCount != null && builtCount > laidOutCount && viewport) {
    const lb = doc?.pages?.[laidOutCount - 1]?.bounds
    const lastBottom = lb ? lb.y + (lb.h ?? lb.height ?? 0) : 0
    if (viewport.maxY > lastBottom) kinds.add('missing')
  }

  if (kinds.size === 0) return null
  return {
    kinds: [...kinds],
    pages: stalePages.length ? stalePages : undefined,
    builtHash,
    note: 'pages under the camera have not caught up to the build; source anchor is provisional until reload',
  }
}

async function enrichContextWithSourceLines(context: any): Promise<void> {
  const edges = context?._viewportEdges
  delete context?._viewportEdges
  if (!context?.doc || !edges?.length) return
  const first = edges[0]
  const last = edges[edges.length - 1]
  try {
    const [topAnchor, bottomAnchor] = await Promise.all([
      getSourceAnchor(context.doc, first.page, 300, first.topY),
      getSourceAnchor(context.doc, last.page, 300, last.bottomY),
    ])
    if (topAnchor) {
      context.sourceLine = {
        file: topAnchor.file,
        startLine: topAnchor.line,
        endLine: bottomAnchor?.line || topAnchor.line,
        endFile: bottomAnchor?.file,
      }
    }
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e)
    context.sourceLineError = `source line lookup failed: ${message}`
  }
  delete context._viewportEdges
}

setViewingEnrichFn(async (ctx: any) => {
  await enrichContextWithSourceLines(ctx)
  return ctx
})

/**
 * Resolve the document version the user is currently viewing, as a short hash
 * for chat metadata. If the user has scrubbed back with the shadow slider, the
 * stamp reflects that historical version. Otherwise — the common
 * case, viewing the live build — it reads the version straight from the
 * doc-version sentinel, the convergent source that also drives the rendered
 * pages and corner timestamp, so the stamp can't lag behind the actual build.
 */
function currentDocVersion(panel: any, editor?: Editor | null): string | null {
  // Scrubbed back via the shadow slider → the historical version you're comparing against.
  const sav = panel?.shadowActiveVersion
  if (sav?.hash) return String(sav.hash).slice(0, 7)

  // Not scrubbed → the current build (Built). Single canonical source: the
  // doc-version sentinel, which the build writes on every build. Never the lazy
  // history list, which can drift out of date.
  // Read from the MAIN editor: the chat shape can render in the HUD's copy
  // store, which does not contain the doc-room sentinel shape.
  const mainEd = (typeof window !== 'undefined' && (window as any).__tldraw_editor__) || editor
  if (mainEd) {
    const s = mainEd.store.get('shape:doc-version--sentinel' as TLShapeId)
    const hash = (s as any)?.props?.commitHash
    if (hash && hash !== 'unknown') return String(hash).slice(0, 7)
  }
  return null
}

/**
 * Scan message text for «highlight:...#shape:ID» and «annotation:...#shape:ID» tokens,
 * look up each shape in the editor, and return an attachments array for sendMessage().
 * The receiving side (fleet.mjs resolveChipTokens) looks up attachments by token to
 * expand them into formatted source-line references for agents.
 */
function buildRefAttachments(text: string, _editor: any): Array<{
  token: string; type: string; label: string;
  color?: string; file?: string; sourceLines?: any[]; content?: string
}> {
  if (!text || !text.includes('«')) return []
  const chipPattern = /«(.+?)»/g
  const attachments = []
  for (const match of text.matchAll(chipPattern)) {
    const inner = match[1]
    const colonIdx = inner.indexOf(':')
    if (colonIdx < 0) continue
    const type = inner.slice(0, colonIdx)
    if (type !== 'highlight' && type !== 'annotation') continue

    const token = match[0]
    const hashIdx = inner.lastIndexOf('#')
    if (hashIdx < 0) continue
    const shapeRef = inner.slice(hashIdx + 1)  // e.g. "shape:V2nwXJKv2uYjzQia8ll1E"
    const label = inner.slice(colonIdx + 1, hashIdx)

    const mainEditor = (window as any).__tldraw_editor__
    if (!mainEditor) continue
    const shape = mainEditor.getShape(shapeRef as any)
    if (!shape) continue
    const meta = shape.meta as any

    // sourceLines: [{line, content, file, highlighted, hlStart?, hlEnd?}]
    // hlStart/hlEnd are character offsets within the line for precise column ranges.
    const sourceLines: any[] = meta?.sourceLines || []
    const anchoredLines = sourceLines.filter((sl: any) => sl?.anchored !== false && Number.isFinite(Number(sl?.line)))
    const highlighted = anchoredLines.filter((sl: any) => sl.highlighted === true)
    const firstLine = highlighted.length > 0 ? highlighted[0] : anchoredLines[0]

    const attachment: any = {
      token,
      type,
      label,
      color: meta?.glowColor,
      file: firstLine?.file,
      sourceLines,
      content: meta?.highlightText || label,
    }
    // Include screenshot for unresolved highlights
    if (meta?.unresolved && meta?.screenshotDataUrl) {
      attachment.screenshotDataUrl = meta.screenshotDataUrl
      attachment.unresolved = true
    }
    attachments.push(attachment)
  }
  return attachments
}

// --- Shape definition ---

export class FleetChatShapeUtil extends BaseBoxShapeUtil<any> {
  static override type = 'fleet-chat' as const
  static override props = fleetChatProps

  getDefaultProps() {
    return { w: DEFAULT_W, h: DEFAULT_H, filter: [], trafficMode: 'normal', userId: '', deviceId: '' }
  }

  override canEdit = () => false
  override canResize = () => true
  override onTranslate = (initial: any, current: any) => nudgeFleetPanelTranslate(this.editor, initial, current)
  override onTranslateEnd = (_initial: any, current: any) => settleFleetPanelTranslate(this.editor, current)
  override onResize = (shape: any, info: any) => nudgeFleetPanelResize(this.editor, shape, info)
  override canSnap = () => true
  override canBind = () => false
  override hideRotateHandle = () => true

  component(shape: any) {
    return <FleetHudRenderGate><FleetChatComponent shape={shape} /></FleetHudRenderGate>
  }

  getIndicatorPath() {
    return undefined
  }

  indicator() {
    return null
  }
}

function formatElapsedTime(startMs: number): string {
  const secs = Math.max(0, Math.floor((historyNow() - startMs) / 1000))
  return secs >= 60 ? `${Math.floor(secs / 60)}m ${secs % 60}s` : `${secs}s`
}

// --- Elapsed time display (memoized leaf so only the ticker re-renders) ---
const ElapsedTime = memo(function ElapsedTime({ startMs }: { startMs: number }) {
  const silenceTickers = useSyncExternalStore(subscribePref, () => focusSilencesTickers(getReadabilityProfile().focus))
  const [, setTick] = useState(0)
  useEffect(() => {
    if (silenceTickers) return
    const id = setInterval(() => setTick(t => t + 1), 1000)
    return () => clearInterval(id)
  }, [startMs, silenceTickers])
  if (silenceTickers) return null
  return <span className="thinking-elapsed">{`(${formatElapsedTime(startMs)})`}</span>
})

function setTickerText(span: HTMLElement, text: string) {
  if (span.textContent !== text) span.textContent = text
}

function ContextBadge({ percent }: { percent?: number }) {
  if (percent == null) return null
  return (
    <span style={{ fontSize: 'var(--fleet-font-secondary, calc(var(--fleet-base-font, 11px) * 0.88))', opacity: 0.8, flexShrink: 0, marginLeft: 8 }}>
      {percent}%
    </span>
  )
}

type VoiceStripStatus = { text: string; title: string | null; action: 'resume' | 'details' | 'stop' | null }

function VoiceStrip({ voiceStatus }: { voiceStatus: VoiceStripStatus }) {
  const VoiceStatusElement = voiceStatus?.action ? 'button' : 'span'
  return (
    <VoiceStatusElement
      className="fleet-voice-strip"
      data-voice-strip={voiceStatus.action ?? 'info'}
      title={voiceStatus.title ?? undefined}
      type={voiceStatus.action ? 'button' : undefined}
      onPointerDown={voiceStatus.action ? (e: React.PointerEvent<HTMLElement>) => e.stopPropagation() : undefined}
      onMouseDown={voiceStatus.action ? (e: React.MouseEvent<HTMLElement>) => {
        // Keep focus off the textarea so tapping resume/details never opens a
        // mobile keyboard. Cancelling touch pointerdown also loses the tap in WebKit.
        e.preventDefault()
      } : undefined}
      onClick={voiceStatus.action ? (e: React.MouseEvent<HTMLElement>) => {
        e.stopPropagation()
        e.preventDefault()
        activateVoiceIndicatorStatus()
      } : undefined}
      style={voiceStatus.action ? { cursor: 'pointer' } : undefined}
    >
      {voiceStatus.text}
    </VoiceStatusElement>
  )
}

/**
 * ThinkingStatus — one status line per agent (thinking / compacting /
 * hibernating). The slot reserves one row of height unconditionally so the line
 * fading in/out never shifts the stack (no bounce); content shows when a status
 * is active, blank otherwise. (A reserve-then-consume variant was tried but
 * fought the virtualized chat layout — flashed on every message — and was
 * reverted; see scratch/status-line-spec.md.)
 */
function ThinkingStatus({ thinkingAgents, compactingAgents, contextPercent, hibernatingAgents, statusTargetIds, ctx, itemCount: _itemCount, escalationState, suggestions, voiceStatus, usage }: {
  usage: ReturnType<typeof useUsageLimitStatus>
  thinkingAgents: Map<string, number>
  compactingAgents: Map<string, number>
  contextPercent: Map<string, number>
  hibernatingAgents: Set<string>
  statusTargetIds: Set<string> | null
  ctx: any
  itemCount: number
  escalationState?: Record<string, { level: number; confirmed: number }>
  suggestions: Suggestion[]
  voiceStatus?: VoiceStripStatus | null
}) {
  // Build status display from server-authoritative agent status field.
  // thinkingAgents/compactingAgents are pre-filtered to chat targets and provide elapsed timestamps.
  // hibernatingAgents is pre-filtered to chat targets.
  const statusAgents = useMemo(() => {
    const isRelevant = (id: string) => !statusTargetIds || statusTargetIds.has(id)
    const merged = new Map<string, { status: 'thinking' | 'compacting' | 'hibernating' | 'waking', startTs: number }>()
    for (const [id, ts] of thinkingAgents) {
      if (!isRelevant(id)) continue
      merged.set(id, { status: 'thinking', startTs: ts })
    }
    for (const [id, ts] of compactingAgents) {
      if (!isRelevant(id)) continue
      if (!merged.has(id)) merged.set(id, { status: 'compacting', startTs: ts })
    }
    for (const id of hibernatingAgents) {
      if (!isRelevant(id)) continue
      if (!merged.has(id)) merged.set(id, { status: 'hibernating', startTs: 0 })
    }
    return merged
  }, [thinkingAgents, compactingAgents, hibernatingAgents, statusTargetIds])

  // Suggestions live in the per-agent status row, keyed by the agent that
  // posted them. An agent with no thinking/compacting status (e.g. a bot like
  // todd) still gets a row the moment it has a suggestion — the suggestion IS
  // its status. The row set is the union of agents-with-status and
  // agents-with-suggestions.
  const suggestionsByAgent = useMemo(() => {
    const m = new Map<string, Suggestion[]>()
    for (const s of suggestions) {
      const owner = suggestionOwnerId(s)
      if (!owner) continue
      // Standalone suggestions can be posted under a friendly name. Join
      // that name to its live holder's status without rewriting the action.
      const key = owner.startsWith('fleet:') ? owner
        : ctx.getAgents().find((a: any) => !a.dead && a.friendly_name === owner)?.id ?? owner
      if (!m.has(key)) m.set(key, [])
      m.get(key)!.push(s)
    }
    return m
  }, [suggestions, ctx])
  const rowAgentIds = useMemo(() => {
    const ids = new Set<string>(statusAgents.keys())
    if (usage) ids.add(usage.id)
    for (const k of suggestionsByAgent.keys()) ids.add(k)
    // A row with suggestions but no status and no context% is a bot (e.g. todd) —
    // float it above the working agents. Order within each group is preserved.
    const isBot = (id: string) =>
      (suggestionsByAgent.get(id)?.length ?? 0) > 0 &&
      !statusAgents.has(id) &&
      contextPercent.get(id) === undefined
    const all = [...ids]
    return [...all.filter(isBot), ...all.filter((id) => !isBot(id))]
  }, [statusAgents, suggestionsByAgent, contextPercent, usage?.id])

  const statusKeysStr = [...statusAgents.keys()].join(',')
  useEffect(() => {
    // Log only when the set of shown statuses changes — NOT per message. (A
    // previous version read offsetHeight on every itemCount change, forcing a
    // layout reflow on each keystroke → the screen flash.)
    log.info('thinking-line', 'render', {
      keys: statusKeysStr ? statusKeysStr.split(',') : [],
      rows: statusAgents.size,
    })
  }, [statusKeysStr])

  const voiceStatusEl = voiceStatus ? <VoiceStrip voiceStatus={voiceStatus} /> : null

  return (
    <div style={{
      padding: '0 8px',
      fontSize: 'var(--fleet-font-body, var(--fleet-base-font, 11px))',
      flexShrink: 0,
      // One row of reserved height, always — the anti-bounce floor. One
      // thinking line is exactly this tall (line-height 1.5 plus its 2px
      // padding), so thinking starting or stopping does not change the row's
      // height, and the bottom of the chat does not move with it.
      minHeight: 'calc(var(--fleet-base-font, 11px) * 1.5 + 4px)',
    }}>
      {rowAgentIds.length === 0 && voiceStatusEl && (
        <div className="chat-line chat-thinking" style={{ padding: '2px 0', lineHeight: 1.5, display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) auto', alignItems: 'baseline', gap: 6 }}>
          <span />
          <span style={{ justifySelf: 'end', minWidth: 0 }}>{voiceStatusEl}</span>
        </div>
      )}
      {rowAgentIds.map((agentId, rowIdx) => {
        const statusEntry = statusAgents.get(agentId)
        const status = statusEntry?.status
        const startTs = statusEntry?.startTs ?? 0
        const chips = suggestionsByAgent.get(agentId) || []
        const esc = escalationState?.[agentId]
        const escLevel = esc?.level || 0
        const escConfirmed = esc?.confirmed || 0
        function tierOpacity(tier: number) {
          if (escLevel < tier) return 0.15
          if (escConfirmed >= tier) return 1
          return 0.55
        }
        const statusText = status === 'hibernating' ? (ctx.agentNotStarted(agentId) ? 'has not started yet' : 'is hibernating')
          : status === 'waking' ? 'waking up…'
          : status === 'compacting' ? 'compacting…'
          : status === 'thinking' ? 'thinking…'
          : null
        const showVoiceOnRow = voiceStatusEl && rowIdx === rowAgentIds.length - 1
        return [
          <div key={agentId} className="chat-line chat-thinking" style={{ padding: '2px 0', lineHeight: 1.5, display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) auto', alignItems: 'baseline', gap: 6 }}>
            {/* left: agent + status */}
            {usage?.id === agentId ? usage.notice : <span style={{ justifySelf: 'start', minWidth: 0 }}>
              <span className="thinking-text">
                <PrettyName prettyName={ctx.agentPrettyName(agentId) ?? ctx.agentFullName(agentId)} />
              </span>
              {statusText && <>{' '}<span className="thinking-text">{statusText}</span></>}
              {status && status !== 'hibernating' && status !== 'waking' && <>{' '}<ElapsedTime startMs={startTs} /></>}
              {escLevel > 0 && (
                <span className="escalation-meter" style={{ marginLeft: 6, letterSpacing: 2, fontSize: '0.9em' }}>
                  <span style={{ opacity: tierOpacity(1), transition: 'opacity 0.15s' }}>↑</span>
                  <span style={{ opacity: tierOpacity(2), transition: 'opacity 0.15s' }}>⏸</span>
                  <span style={{ opacity: tierOpacity(3), transition: 'opacity 0.15s' }}>💀</span>
                </span>
              )}
            </span>}
            {/* right: voice status (composer mode) + context info */}
            <span style={{ justifySelf: 'end', display: 'inline-flex', alignItems: 'baseline', gap: 8, minWidth: 0 }}>
              {showVoiceOnRow && voiceStatusEl}
              <ContextBadge percent={contextPercent.get(agentId)} />
            </span>
          </div>,
          // suggestion groups: own line(s) below the status line, one line per group
          ...[...groupChips(chips)].map(([gkey, items]) => (
            <div key={`${agentId}::sug::${gkey}`} className="chat-line chat-thinking" style={{ padding: '2px 0', display: 'flex', alignItems: 'baseline' }}>
              <SuggestionGroup chips={items} agentName={ctx.agentLabel(suggestionTargetId(items[0]))} />
            </div>
          )),
        ]
      })}
    </div>
  )
}

// The suggestion tooltip can't live inside the chip: the fleet-chat shape is
// dimmed (opacity < 1) and CSS opacity caps every descendant. It also must not
// be a portal (breaks TLDraw), so the HUD layer renders this shared store.
type TipOption = { label: string; text: string }
type TipData = {
  left: number; bottom: number; agentName: string
  vars: Record<string, string>
  options: TipOption[]
} | null
let _tipData: TipData = null
const _tipSubs = new Set<() => void>()
function setSuggestionTip(d: TipData) { _tipData = d; _tipSubs.forEach(f => f()) }
const TIP_VARS = ['--surface', '--border', '--shadow-lg', '--text', '--text-bright', '--accent', '--text-dim']

// groupKey: suggestions sharing a `group` tag are one disjunctive group; an
// untagged suggestion is its own singleton group (keyed by its id).
function groupKeyOf(s: Suggestion): string { return `${s.messageId || ''}::${s.group || String(s.id)}` }
function suggestionOwnerId(s?: Suggestion): string { return s?.from || s?.targetId || '' }
function suggestionTargetId(s: Suggestion): string {
  // Only standalone actions can address someone other than the author.
  if (s.taskId || s.messageId != null) return suggestionOwnerId(s)
  return s.targetId || suggestionOwnerId(s)
}
function suggestionDisplayGroup(s: Suggestion): string {
  // A row can contain actions posted under both a name and an ID. Each
  // tooltip has one destination and each dismissal clears one original owner.
  return `${groupKeyOf(s)}::${suggestionTargetId(s)}::${suggestionOwnerId(s)}`
}
function groupChips(chips: Suggestion[]): Map<string, Suggestion[]> {
  const m = new Map<string, Suggestion[]>()
  for (const c of chips) {
    const k = suggestionDisplayGroup(c)
    if (!m.has(k)) m.set(k, [])
    m.get(k)!.push(c)
  }
  return m
}

export function SuggestionTip() {
  const tip = useSyncExternalStore(
    (cb) => { _tipSubs.add(cb); return () => _tipSubs.delete(cb) },
    () => _tipData,
  )
  useEffect(() => {
    if (!tip) return
    const hide = () => setSuggestionTip(null)
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') hide() }
    window.addEventListener('pointerdown', hide, true)
    window.addEventListener('wheel', hide, true)
    window.addEventListener('scroll', hide, true)
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('pointerdown', hide, true)
      window.removeEventListener('wheel', hide, true)
      window.removeEventListener('scroll', hide, true)
      window.removeEventListener('keydown', onKey, true)
    }
  }, [tip])
  if (!tip) return null
  return (
    <span
      className="suggestion-chip-tip"
      style={{ position: 'fixed', left: tip.left, bottom: tip.bottom, ...tip.vars } as React.CSSProperties}
    >
      {tip.options.map((o, i) => (
        <span key={i} className="suggestion-tip-trigger">
          <b>{o.label}</b>{o.text ? <> — {o.text}</> : null}
        </span>
      ))}
      <span className="suggestion-tip-target">→ {tip.agentName} · click an option to pick it</span>
    </span>
  )
}

// One disjunctive group: ✕ on the left (dismiss the group), then the options
// `|`-separated (each clickable to pick → sends its command + clears the group).
// One shared hover on the whole group → a single tooltip listing the options.
function SuggestionGroup({ chips, agentName }: { chips: Suggestion[], agentName: string }) {
  const ref = useRef<HTMLSpanElement>(null)
  const { addToast } = useToasts()
  const fromAgent = suggestionOwnerId(chips[0])
  const key = groupKeyOf(chips[0])
  const showTip = () => {
    const el = ref.current
    if (!el) return
    const r = el.getBoundingClientRect()
    const cs = getComputedStyle(el)
    const vars: Record<string, string> = {}
    for (const v of TIP_VARS) vars[v] = cs.getPropertyValue(v)
    setSuggestionTip({
      left: r.left, bottom: window.innerHeight - r.top + 6, agentName, vars,
      options: chips.map(c => ({ label: c.label, text: c.text || '' })),
    })
  }
  const hideTip = () => setSuggestionTip(null)
  const pick = (c: Suggestion) => (e: React.SyntheticEvent) => {
    stopEventPropagation(e as any)
    hideTip()
    if (c.taskId && c.optionIndex !== undefined) {
      answerChoiceTask(c.taskId, { optionIndex: c.optionIndex })
        .catch((err: Error) => addToast({ title: err.message, severity: 'error' }))
      return
    }
    if (c.command) sendMessage(suggestionTargetId(c), c.command)
    clearGroup(fromAgent, key)
  }
  const dismiss = (e: React.SyntheticEvent) => {
    stopEventPropagation(e as any)
    hideTip()
    if (chips[0].taskId) {
      dismissChoiceTask(chips[0].taskId)
        .catch((err: Error) => addToast({ title: err.message, severity: 'error' }))
      return
    }
    clearGroup(fromAgent, key)
  }
  return (
    <span
      className="suggestion-group"
      ref={ref}
      onPointerDown={stopEventPropagation}
      onMouseEnter={showTip}
      onMouseLeave={hideTip}
    >
      {/* onPointerUp not onClick: these are text <span>s, dead on touch (a tap
          synthesizes no click). pointerup fires for mouse + finger + stylus. */}
      <span className="suggestion-chip-x" title="Dismiss" onPointerUp={dismiss}>✕</span>
      {chips.map((c, i) => (
        <span key={c.id}>
          {i > 0 ? <span className="suggestion-group-sep"> | </span> : ' '}
          <span className="suggestion-chip-label" onPointerUp={pick(c)}>{c.label}</span>
        </span>
      ))}
    </span>
  )
}

function makeCtx(agents: any[], tasks: any[], preambleMacros: Record<string, string>, viewerIsHuman: boolean) {
  const agentMap = new Map<string, any>(agents.map((agent: any) => [agent.id, agent]))
  const agentById = (id: string) => agentMap.get(id)
  const agentLabel = (id: string) => {
    if (!id) return '[unknown]'
    const a = agentById(id)
    if (a) return agentDisplayLabel(a)
    return typeof id === 'string' ? id : String(id)
  }
  const getNickClass = (id: string) => {
    if (!id) return 'nick-agent-0'
    const a = agentById(id)
    if (a?.human) return 'nick-human'
    if (id === 'keepalive') return 'nick-keepalive'
    return agentNickClass(id)
  }
  const getAgentColor = agentNickColor
  // Exact friendly_name for routing/filtering; pretty_name is display-only.
  const agentFullName = (id: string) => {
    if (!id) return ''
    const a = agentById(id)
    return a?.friendly_name || (typeof id === 'string' ? id : String(id))
  }
  const agentPrettyName = (id: string) => {
    if (!id) return null
    const a = agentById(id)
    return a?.pretty_name ?? null
  }
  const agentSpawnOptions = (id: string) => formatFleetAgentSpawnOptions(agentById(id)?.metadata)
  // Reserved, but it has never logged in.
  const agentNotStarted = (id: string) => !!agentById(id)?.metadata?.shell
  const agentLaunchWarnings = (id: string) => {
    const warnings = agentById(id)?.metadata?.launchWarnings
    return Array.isArray(warnings) ? warnings : []
  }
  return {
    viewerIsHuman,
    viewerId: getHumanId(),
    agentLabel,
    agentFullName,
    agentPrettyName,
    agentSpawnOptions,
    agentLaunchWarnings,
    agentNotStarted,
    getNickClass,
    getAgentColor,
    isHumanId: (id: string) => {
      const a = agentById(id)
      return !!(a?.human)
    },
    getAgents: () => agents,
    getTasks: () => tasks,
    tldaToken: null as string | null,
    renderMarkdown: (input: string) => tldaRenderMarkdown(input, preambleMacros),
    highlightSyntax,
    langFromFilePath,
    preambleMacros,
    // Per-tool fold heights (lines; 0 = never fold). Monitoring/tool content only.
    foldHeights: {
      bash: getPref('fold-bash-lines'),
      write: getPref('fold-write-lines'),
      md: getPref('fold-md-lines'),
      diff: getPref('fold-diff-lines'),
      reasoning: getPref('fold-reasoning-lines'),
    },
    // The thread card's range view, in rows. Not a fold height -- the card is a
    // picture of what was read, and its bound is a count of things, not lines.
    threadRange: {
      front: getPref('thread-front-messages'),
      tail: getPref('thread-tail-messages'),
    },
  }
}

function addEventParticipantIds(ids: Set<string>, event: any) {
  if (!event) return
  for (const id of [event.from, event.from_id, event.agent, event.agent_id, event._agent, event._agentId]) {
    if (typeof id === 'string' && id) ids.add(id)
  }
  if (Array.isArray(event.recipients)) {
    for (const id of event.recipients) {
      if (typeof id === 'string' && id) ids.add(id)
    }
  }
}

function agentRenderSignature(agent: any) {
  return [
    agent.id,
    agent.friendly_name,
    !!agent.dead,
    agent.name,
    !!agent.human,
    agent.metadata?.model,
    agent.metadata?.modelOptions,
    agent.metadata?.effort,
    agent.metadata?.permissionGrant,
    agent.metadata?.optionsRecorded,
    agent.metadata?.launchWarnings,
    !!agent.metadata?.shell,
    // The mode glyph on the name reads these two.
    agent.metadata?.kind,
    agent.metadata?.interactionMode?.mode,
  ]
}

function taskRenderSignature(task: any) {
  return [
    task.id,
    task.status,
    task.agent,
    task.delegated_by,
  ]
}


// Apply a text transform only to non-code regions of HTML.
// Iterates alternating tag and text segments; tracks <code>/<pre> nesting depth
// so that transforms are never applied to content inside code spans or blocks.
function transformNonCode(html: string, transform: (text: string) => string): string {
  let inCode = 0
  return html.replace(/((?:<[^>]*>)|(?:[^<]+))/g, (segment) => {
    if (segment.startsWith('<')) {
      if (/^<(code|pre)\b/i.test(segment)) inCode++
      else if (/^<\/(code|pre)>/i.test(segment)) inCode = Math.max(0, inCode - 1)
      return segment
    }
    return inCode > 0 ? segment : transform(segment)
  })
}

function decodeSemanticOperation(el: HTMLElement): any | null {
  const raw = el.getAttribute('data-semantic-operation')
  if (!raw) return null
  try { return JSON.parse(raw) } catch { return null }
}

// `threadWindow` and `threadSearchRequest` moved to
// `../fleet/thread-search-request.mjs` so the Markdown export can make the
// same query from the same descriptor. Imported at the top of this file.

// `semanticSearchRequest` moved to `../fleet/thread-search-request.mjs`
// alongside the thread request builder, for the same reason.

// The nick a thread row shows: the name its sender held at send time, plus the
// durable fleet id, and `→now:X` when the agent has since rotated — the same
// provenance tag the thread transcript carried.
function threadNick(id: any, periodName: any, nowName: any, agentLabel: (id: any) => string) {
  if (!id) return ''
  const nm = periodName === undefined ? (agentLabel(id) || null) : periodName
  let s = `${nm || '(nameless)'} ${id}`
  if (nowName != null && nowName !== nm) s += ` →now:${nowName}`
  return s
}

// One event, many recipients. A `fleet-search` row carries `recipients` with
// parallel `toNames` / `toNamesNow`, and has carried no scalar `to_id` since the
// recipients table replaced it on 2026-07-31 (`cc3d1d3db`). Reading the scalar
// got `undefined`, `threadNick` returns '' on a falsy id, and every thread row
// drew `from →` with nothing after the arrow — the recipient silently gone from
// a transcript whose whole job is who said what to whom.
//
// Verified against a live `fleet-search` result rather than the type: the row's
// keys are `from, fromName, recipients, toNames, toNamesNow` — no `to_id`, no
// `to`, and the singular `toName`/`toNameNow` this used to read do not exist
// either.
function threadNicks(ids: any, periodNames: any, nowNames: any, agentLabel: (id: any) => string) {
  const list = Array.isArray(ids) ? ids.filter(Boolean) : [ids].filter(Boolean)
  return list
    .map((id: any, i: number) => threadNick(
      id,
      Array.isArray(periodNames) ? periodNames[i] : periodNames,
      Array.isArray(nowNames) ? nowNames[i] : nowNames,
      agentLabel,
    ))
    .filter(Boolean)
    .join(', ')
}

// Fleet events → the rows renderThreadRows draws. An activity event becomes the
// item renderActivityGroup already knows how to draw; everything else is one
// chat line.
function threadRowsFromEvents(events: any[], agentLabel: (id: any) => string) {
  return events.map((e: any) => {
    const timestamp = e.timestamp ? new Date(e.timestamp).toLocaleString() : ''
    if ((e.event_type || e.type) === 'activity') {
      return { timestamp, activity: convertChatEvent({ ...e }) }
    }
    const body = e.type === 'delegate'
      ? `[DELEGATE] ${e.description || ''}\n${e.message || e.text || ''}`
      : e.type === 'task_done'
        ? `[DONE] ${e.description || ''}`
        : (e.text || e.message || '')
    return {
      timestamp,
      from: threadNick(e.from_id || e.from, e.fromName, e.fromNameNow, agentLabel),
      to: threadNicks(e.recipients ?? (e.to_id || e.to), e.toNames ?? e.toName, e.toNamesNow ?? e.toNameNow, agentLabel),
      body,
      message: convertChatEvent({ ...e }),
    }
  })
}

// A chat row rebuilds its React roots whenever its own HTML changes, which on a
// live stream is constantly -- measured at 15 rebuilds of one thread card during
// a single page load. A thread call is a point-in-time read, so keeping its
// drawn rows lets a rebuilt card redraw instead of re-reading the database and
// re-rendering every message. Bounded because a chat can scroll past many
// distinct threads.
//
// Keyed by the read, not by the semanticKey. semanticKey deliberately drops the
// range keys so paginated calls merge onto one card, and it never saw
// currentProject at all -- but both shape the request threadSearchRequest
// builds. Keyed on semanticKey alone, `thread(agent:"x", since:"1h")` and
// `thread(agent:"x")` over all history share one slot, and the first render
// wins for the life of the page. That is a card showing another call's thread.
const THREAD_HTML_CACHE = new Map<string, string>()
const THREAD_HTML_CACHE_MAX = 50
const THREAD_HTML_CACHE_MAX_ENTRY_CHARS = 262_144
const EMPTY_SUGGESTIONS: Suggestion[] = []

function rememberThreadHtml(key: string, html: string) {
  if (!key) return
  THREAD_HTML_CACHE.delete(key)
  if (html.length > THREAD_HTML_CACHE_MAX_ENTRY_CHARS) return
  THREAD_HTML_CACHE.set(key, html)
  while (THREAD_HTML_CACHE.size > THREAD_HTML_CACHE_MAX) {
    THREAD_HTML_CACHE.delete(THREAD_HTML_CACHE.keys().next().value as string)
  }
}

// The read itself, kept by the same key for the page's life. THREAD_HTML_CACHE
// only holds a finished read that drew small enough, so a rebuilt card searched
// again whenever its read was still in flight, had failed, or drew more than
// THREAD_HTML_CACHE_MAX_ENTRY_CHARS -- and the row rebuilds its cards on every
// new message in its activity group. Slow searches made more reads in flight,
// which made searches slower. Keeping the pending read, settled or not, makes a
// rebuild join the read its key already made. A failure stays until Retry,
// which is the one path that asks the server again.
const THREAD_READS = new Map<string, Promise<string>>()

function threadRead(key: string, force: boolean, read: () => Promise<string>) {
  if (force) THREAD_READS.delete(key)
  const existing = THREAD_READS.get(key)
  if (existing) return existing
  const pending = read()
  THREAD_READS.set(key, pending)
  while (THREAD_READS.size > THREAD_HTML_CACHE_MAX) {
    THREAD_READS.delete(THREAD_READS.keys().next().value as string)
  }
  return pending
}

// Floats the card's collapse control at mid-scroller, clamped to its own card.
//
// It used to be `position: sticky`, and that stopped working when ba3031d23
// replaced the chat scroller with the anchored list. In that list every
// `.chat-row-wrap` laid out at the slice origin and was painted where it
// belonged by `transform: translateY(y)`. Sticky takes its constraint
// rectangle from the containing block's LAYOUT box, which knew nothing about
// ancestor transforms, so it evaluated the card against a box nowhere near the
// scroll position, pinned the button at the card's edge, and the button rode
// the card off screen. So the button did not follow the reader through the
// card.
//
// Rows are back in flow now, so sticky's constraint rectangle is honest
// again — but this control stays hand-positioned: it works, it is out of
// flow, and replacing it is a separate change with its own verification.
//

// So it floats by hand, from the scroll handler, in painted coordinates,
// which transforms do not lie about. `getBoundingClientRect()` is the whole
// reason this works where sticky cannot.
//
// This is a new write on the scroll path, which docs/chat-rendering.md exists
// because of, so: it writes nothing but `top` on an element that is
// `position: absolute` and therefore out of flow. It cannot change the row's
// height, so it cannot wake the item-list ResizeObserver or reach
// reconcileViewportGeometry, and it never touches `scrollTop`. Keep it that
// way -- the moment this control affects layout it becomes a participant in
// the re-entrancy map rather than a passenger.
//
// The collapse LANDING is the one sanctioned scrollTop write on this path,
// and it lives here rather than in either handler so thread and card share
// one rule. Callers capture the control's viewport Y BEFORE hiding (the
// button unmounts/hides with the collapse), then call this after: it
// measures the shrunken remnant and, only if the remnant is not fully
// visible, moves the scroller so the remnant's top lands where the control
// was. Synchronous, so the anchored list's height-change pass preserves
// the written offset rather than the stale one.
function landCollapsedRemnant(scroller: HTMLElement | null, remnant: HTMLElement | null, controlViewportY: number | null) {
  if (!scroller || !remnant || controlViewportY == null) return
  const scale = measureCssScale(scroller)
  const s = scroller.getBoundingClientRect()
  const r = remnant.getBoundingClientRect()
  const scrollTop = scroller.scrollTop
  const next = collapseLandingScrollTop({
    remnantTop: (r.top - s.top) / scale,
    remnantBottom: (r.bottom - s.top) / scale,
    viewportHeight: scroller.clientHeight,
    controlViewportY,
    scrollTop,
    maxScrollTop: Math.max(0, scroller.scrollHeight - scroller.clientHeight),
  })
  if (next != null) {
    ;(scroller as HTMLElement & { __tldaNoteCollapseLanding?: (top: number | null) => void })
      .__tldaNoteCollapseLanding?.(Math.abs(next - scrollTop) > 0.5 ? next : null)
    scroller.scrollTop = next
  }
}

function collapseControlY(control: HTMLElement | null): number | null {
  if (!control || control.offsetParent === null) return null
  const scroller = foldScroller(control)
  if (!scroller) return null
  const scale = measureCssScale(scroller)
  return (control.getBoundingClientRect().top - scroller.getBoundingClientRect().top) / scale
}

function useFloatingCollapse(host: HTMLElement) {
  const ref = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => {
    const btn = ref.current
    if (!btn) return
    const unregister = registerFloatingCollapse(host, btn)
    const unguard = bindTouchGhostClickGuard(btn)
    return () => {
      unguard()
      unregister()
    }
  }, [host])
  return ref
}

// A thread renders open, drawn by the same visualization the transcript used to
// feed. The messages come out of the database instead, so the gap marker in the
// middle expands to the actual messages rather than to another ellipsis.
// The brief of a task, read from the task itself when its card is opened. The
// text the delegation was sent with, if any, shows until then, and stays if the
// stored brief is no longer or can't be read.
const TASK_BRIEF_CACHE = new Map<string, string>()
function TaskBriefView({ taskId, sentHtml, sentLength, renderCtx, expandedRows }: {
  taskId: string; sentHtml: string; sentLength: number; renderCtx: any; expandedRows: Set<string>
}) {
  const [brief, setBrief] = useState(TASK_BRIEF_CACHE.get(taskId) ?? '')
  const [error, setError] = useState('')
  const [open, setOpen] = useState(false)
  const holder = useRef<HTMLDivElement>(null)
  // A closed card isn't displayed, so it never intersects anything.
  useEffect(() => {
    if (open || !holder.current) return
    const seen = new IntersectionObserver(entries => { if (entries.some(entry => entry.isIntersecting)) setOpen(true) })
    seen.observe(holder.current)
    return () => seen.disconnect()
  }, [open])
  useEffect(() => {
    if (!taskId || !open) return
    let live = true
    fleetEphemeral('task-by-id', { task_id: taskId }).then((reply: any) => {
      const task = reply?.task
      if (!task) throw new Error(`Task ${taskId} not found`)
      const text = String(task.message || task.description || '')
      TASK_BRIEF_CACHE.set(taskId, text)
      if (live) setBrief(text)
    }).catch((err: any) => { if (live) setError(err?.message || 'task read failed') })
    return () => { live = false }
  }, [taskId, open])
  const html = useMemo(() => {
    if (!brief || (sentLength && brief.length <= sentLength)) return ''
    const md = renderCtx?.renderMarkdown ? autoDereferenceChatHtml(renderChatText(brief, renderCtx.renderMarkdown), {
      agents: getAgents(), getNickClass: renderCtx.getNickClass,
    }) : esc(brief)
    return sentLength ? md : `<div class="tool-pretty-result tool-pretty-markdown code-block-wrap">`
      + `<div class="code-block-header"><span class="code-block-lang">brief · ${esc(taskId)}</span></div>`
      + `<div class="pretty-msg-body fold-body">${md}</div>`
      + `</div>`
  }, [brief, sentLength, taskId, renderCtx])
  const rendered = useRenderedFolds(html || sentHtml, expandedRows)
  return (
    <div ref={holder}>
      {(html || sentHtml) ? <div data-semantic-key={taskId} {...rendered} /> : null}
      {!html && !brief && !error && !sentHtml ? <div className="tool-detail">{`loading the brief of ${taskId}…`}</div> : null}
      {error && !html ? <div className="tool-detail">{`${sentHtml ? 'the rest of the brief' : 'brief'} of ${taskId} unavailable: ${error}`}</div> : null}
    </div>
  )
}

// A single activity row can hold thousands of messages inside folded threads.
// Keep their original nodes in the template until needed. Only live rows need
// collapse controls or should participate in the chat's DOM measurements.
type ThreadMiddle = HTMLElement & { foldMounts?: ReturnType<typeof mountFoldCollapses> }
function showThreadMiddle(middle: ThreadMiddle, open: boolean, expandedRows: Set<string>) {
  const template = middle.querySelector<HTMLTemplateElement>(':scope > template')
  if (template && open && !middle.foldMounts) {
    middle.append(template.content)
    middle.foldMounts = mountFoldCollapses(middle, expandedRows)
  } else if (template && !open && middle.foldMounts) {
    for (const mount of middle.foldMounts) mount.unmount()
    delete middle.foldMounts
    while (template.nextSibling) template.content.append(template.nextSibling)
  }
  middle.style.display = open ? '' : 'none'
}

function ThreadChatOperationView({
  descriptor,
  renderCtx,
  currentProject,
  host,
  restoreExpansions,
  expandedRows,
  forgetExpansion,
}: {
  descriptor: any
  renderCtx: any
  currentProject?: string
  host: HTMLElement
  expandedRows: Set<string>
  restoreExpansions: (root: HTMLElement) => void
  forgetExpansion: (moreRows: HTMLElement, index: number) => void
}) {
  const semanticKey = String(descriptor?.semanticKey || '')
  const pagesKey = JSON.stringify([descriptor?.generatedAt, descriptor?.inspected, descriptor?.view?._semanticInspectedPages])
  const cacheKey = `${semanticKey}|${currentProject || ''}|${pagesKey}|${renderCtx.viewerIsHuman}`
  const cached = THREAD_HTML_CACHE.get(cacheKey)
  const [html, setHtml] = useState(cached ?? '')
  const [loading, setLoading] = useState(cached == null)
  const [error, setError] = useState('')
  const collapseRef = useFloatingCollapse(host)
  const viewRef = useRef<HTMLDivElement>(null)
  const activeCacheKeyRef = useRef(cacheKey)
  activeCacheKeyRef.current = cacheKey

  const load = useCallback(async (force = false) => {
    const targetCacheKey = cacheKey
    if (!force && THREAD_HTML_CACHE.has(targetCacheKey)) {
      const hit = THREAD_HTML_CACHE.get(targetCacheKey) ?? ''
      setHtml(prev => (prev === hit ? prev : hit))
      setLoading(false)
      setError('')
      return
    }
    setLoading(true)
    setError('')
    try {
      const drawn = await threadRead(targetCacheKey, force, async () => {
        const view = descriptor?.view || {}
        const agentArg = view.agent || (view.task_id
          ? (await fleetEphemeral('task-by-id', { task_id: view.task_id }))?.task?.agent
          : null)
        if (view.task_id && !view.agent && !agentArg) throw new Error(`Task ${view.task_id} not found`)
        const requests = threadSearchRequests(descriptor, agentArg ? String(agentArg) : null, currentProject)
        const fetched = []
        for (const request of requests) {
          fetched.push(...await searchFleet(request.query, request.limit, request.filters))
        }
        const events = visibleChatEvents(fetched, renderCtx.viewerIsHuman)
          .filter((r: any) => r.source === 'fleet')
          .sort((a: any, b: any) => String(a.timestamp || '').localeCompare(String(b.timestamp || '')))
        const seen = new Set<string>()
        const deduped = events.filter((e: any) => {
          const key = e.id != null ? `id:${e.id}` : `${e.timestamp}|${e.from}|${e.type || ''}|${e.text ?? ''}`
          if (seen.has(key)) return false
          seen.add(key)
          return true
        })
        // An empty read says so. Rendering the empty wrapper instead leaves a
        // blank box, which is the thing that reads as broken rather than empty.
        return deduped.length
          ? renderThreadRows(threadRowsFromEvents(deduped, renderCtx.agentLabel), renderCtx)
          : ''
      })
      rememberThreadHtml(targetCacheKey, drawn)
      if (activeCacheKeyRef.current !== targetCacheKey) return
      setHtml(prev => (prev === drawn ? prev : drawn))
    } catch (err: any) {
      if (activeCacheKeyRef.current !== targetCacheKey) return
      setError(err?.message || 'thread read failed')
    } finally {
      if (activeCacheKeyRef.current === targetCacheKey) setLoading(false)
    }
  }, [currentProject, descriptor, renderCtx, cacheKey])

  useEffect(() => { void load() }, [load])

  // The rows a thread reads carry their own folds; their collapse mounts here.
  useLayoutEffect(() => {
    const root = viewRef.current
    if (!root || !html) return
    const middle = root.querySelector<HTMLElement>('.pretty-more-rows')
    const roots = mountFoldCollapses(root, expandedRows)
    return () => {
      if (middle) showThreadMiddle(middle, false, expandedRows)
      for (const r of roots) r.unmount()
    }
  }, [html, expandedRows])

  useLayoutEffect(() => {
    const root = viewRef.current
    if (!root || !html) return
    restoreExpansions(root)
    syncFloatingCollapseTree(root.closest('.thread-shell') || root)
  }, [html, restoreExpansions])

  // Two controls: the gap marker in the middle expands, and this floats at the
  // left edge to collapse. It floats because the thing it undoes is what pushes
  // it off screen, so a reader can collapse the card back to its top and bottom
  // from wherever they are.
  //
  // It collapses to the range view, not to nothing. Blanking the card
  // destroyed the only thing the card is for -- seeing the range an agent read.
  //
  // It is only present while the middle is open, because that is the only
  // state where it does anything. Collapsed, it would be a control that looks
  // dead, so it is invisible then.
  const collapseToRange = useCallback((event: any) => {
    stopEventPropagation(event)
    const root = viewRef.current
    if (!root) return
    const shell = root.closest('.thread-shell') as HTMLElement | null
    const scroller = shell?.closest('.fleet-chat-log') as HTMLElement | null
    const controlY = collapseControlY(collapseRef.current)
    root.querySelectorAll<HTMLElement>('.pretty-more-rows').forEach((moreRows, index) => {
      if (moreRows.closest('.thread-shell') !== shell) return
      // The row-height change re-renders the anchored list; clear the remembered
      // fold first so its restore pass does not immediately reopen this middle.
      forgetExpansion(moreRows, index)
      showThreadMiddle(moreRows, false, expandedRows)
      const btn = moreRows.parentElement?.querySelector('.pretty-expand-btn') as HTMLElement | null
      if (btn) {
        if (btn.dataset.collapsedLabel) btn.textContent = btn.dataset.collapsedLabel
        btn.classList.remove('thread-fold-open')
      }
    })
    root.closest('.thread-shell')?.classList.remove('thread-middle-open')
    syncFloatingCollapseFor(shell)
    landCollapsedRemnant(scroller, shell, controlY)
  }, [forgetExpansion, expandedRows])

  return (
    <div className="semantic-operation-expanded-shell thread-shell">
      <button ref={collapseRef} type="button" className="semantic-operation-collapse" onPointerUp={collapseToRange}
        onClick={event => { if (event.detail === 0) collapseToRange(event) }}>Collapse</button>
      <div className="semantic-operation-view">
        {error ? <div className="semantic-operation-status">{error} <button type="button" className="semantic-operation-more" onPointerUp={(e) => { stopEventPropagation(e); void load(true) }}>Retry</button></div> : null}
        {!error && !loading && !html ? <div className="semantic-operation-status">no results</div> : null}
        {loading && !html ? <div className="semantic-operation-status">loading...</div> : null}
        {html ? <div ref={viewRef} dangerouslySetInnerHTML={{ __html: html }} /> : null}
      </div>
    </div>
  )
}

// Delegate-card collapse: the borrowed thread control, nothing else. Same hook
// (useFloatingCollapse) and same CSS (.semantic-operation-collapse) as the
// thread card, so it rides the left edge tracking the viewport exactly as
// threads do. Only the collapse target is card-specific: the card's.lc-more
// body and its.lc-open gate. A collapse at the top of a giant expanded card is
// out of reach, which is why it rides the left edge at your view position.
// Mounted per card into.lc-collapse-shell; thread's own code is untouched.
function LcCollapseButton({ host, onCollapse }: {
  host: HTMLElement
  onCollapse: (event: any) => void
}) {
  const ref = useFloatingCollapse(host)
  return <button ref={ref} type="button" className="semantic-operation-collapse" onPointerUp={onCollapse}
    onClick={event => { if (event.detail === 0) onCollapse(event) }}>Collapse</button>
}

// A chat's log carries this mark while it follows its newest message.
function readerIsAwayFromTail(log: HTMLElement | null) {
  return !!log && !log.hasAttribute('data-chat-tail-pinned')
}

// A card waiting for its reader folds when they are back at the newest message.
// One too far above to be drawn there can't fold itself, so as they leave, what
// was due is no longer open, and it is folded when it is next drawn.
function forgetDueActivityCards(expandedRows: Set<string>, activityAutoFoldSeconds: number) {
  for (const key of expandedRows) {
    if (!key.startsWith('["auto-open"')) continue
    if (JSON.parse(key)[2] + activityAutoFoldSeconds * 1000 <= historyNow()) expandedRows.delete(key)
  }
}

function mountActivityFoldCountdown(host: HTMLElement, deadline: number, onExpire: () => void, onKeepOpen: () => void) {
  const badge = host.querySelector(':scope > .activity-detail > .activity-badge')
  const cancel = host.ownerDocument.createElement('button')
  cancel.type = 'button'
  cancel.className = 'activity-fold-keep-open'
  cancel.setAttribute('aria-label', 'Cancel automatic collapse')
  cancel.title = 'Keep this activity open'
  cancel.textContent = 'Cancel'
  const count = host.ownerDocument.createElement('span')
  cancel.append(count)
  badge?.append(cancel)
  let timer: ReturnType<typeof setTimeout> | undefined
  let returned: MutationObserver | undefined
  const stop = () => {
    clearTimeout(timer)
    returned?.disconnect()
    cancel.removeEventListener('pointerup', keepOpen)
    cancel.removeEventListener('click', keepOpenWithKeyboard)
    cancel.remove()
  }
  const keepOpen = (event: MouseEvent) => {
    stopEventPropagation(event)
    stop()
    onKeepOpen()
    if (event.type === 'click') host.querySelector<HTMLElement>(':scope > .fold-collapse-shell > button')?.focus({ preventScroll: true })
  }
  const keepOpenWithKeyboard = (event: MouseEvent) => { if (event.detail === 0) keepOpen(event) }
  cancel.addEventListener('pointerup', keepOpen)
  cancel.addEventListener('click', keepOpenWithKeyboard)
  const expire = () => {
    stop()
    onExpire()
  }
  const tick = () => {
    const left = deadline - historyNow()
    if (left > 0) {
      count.textContent = ` · ${Math.ceil(left / 1000)}s`
      // History can pause, change speed, or jump ahead.
      timer = setTimeout(tick, hasHistoryClock ? 200 : left % 1000 || 1000)
      return
    }
    // Keep the same width while waiting for the reader to return to the tail.
    const log = host.closest<HTMLElement>('.fleet-chat-log-anchored')
    if (!log || !readerIsAwayFromTail(log)) return expire()
    count.textContent = ' · 1s'
    count.style.visibility = 'hidden'
    returned = new MutationObserver(() => { if (!readerIsAwayFromTail(log)) expire() })
    returned.observe(log, { attributes: true, attributeFilter: ['data-chat-tail-pinned'] })
  }
  tick()
  return stop
}

function setReasoningExpanded(fold: HTMLElement, open: boolean) {
  fold.classList.toggle('activity-reasoning-folded', !open)
  const short = fold.querySelector<HTMLElement>(':scope > .reasoning-short')
  const full = fold.querySelector<HTMLElement>(':scope > .reasoning-full')
  const expand = fold.querySelector<HTMLElement>(':scope > .reasoning-expand')
  if (short) short.style.display = open ? 'none' : ''
  if (full) full.style.display = open ? '' : 'none'
  if (expand) expand.style.display = open ? 'none' : ''
  syncFloatingCollapseFor(fold)
}

function setActivityProseExpanded(fold: HTMLElement, open: boolean) {
  fold.classList.toggle('collapsed', !open)
  fold.querySelector(':scope > .activity-header')?.setAttribute('aria-expanded', String(open))
  if (open) syncFloatingCollapseTree(fold)
  else syncFloatingCollapseFor(fold)
}

// Closes one fold the way its own expand control left it open. Each fold kept
// its own expand; this is the other half, run by the floating control.
function closeFold(fold: HTMLElement, kind: string) {
  if (kind === 'code') {
    // The header toggle is the fold's own close: it restores the fold height
    // and its label, and the chat's click handler forgets the open state.
    const body = fold.querySelector(':scope > .code-collapsed')
    const toggle = fold.querySelector(':scope > .code-block-header .code-block-toggle') as HTMLElement | null
    if (!body && toggle) toggle.click()
  } else if (kind === 'reasoning') {
    setReasoningExpanded(fold, false)
  } else if (kind === 'activity-prose') {
    setActivityProseExpanded(fold, false)
  } else if (kind === 'tool-line') {
    if (!fold.classList.contains('tool-line-expanded')) return
    fold.classList.remove('tool-line-expanded')
    const arg = fold.querySelector('.tool-arg')
    if (arg) arg.innerHTML = fold.getAttribute('data-short-arg-html') ?? ''
  } else if (kind === 'delegate') {
    fold.classList.remove('lc-open')
    const more = fold.querySelector<HTMLElement>('.lc-more')
    if (more) more.style.display = 'none'
  } else if (kind === 'build') {
    fold.classList.remove('build-result-expanded')
  }
  syncFloatingCollapseFor(fold)
}

// Mounts the floating collapse into every fold shell under `root`. The row
// mounts the folds it draws; a thread card mounts the folds inside the rows it
// reads, which arrive after the row's own pass.
function mountFoldCollapses(root: HTMLElement, expandedRows: Set<string>, resultPortals?: React.ReactPortal[], activityAutoFoldSeconds = 0) {
  const roots: Array<{ unmount: () => void }> = []
  const semanticBody = root.closest('.semantic-operation-body')
  const item = root.closest<HTMLElement>('[data-item-key]')?.dataset.itemKey
  const scope = root.closest<HTMLElement>('[data-semantic-key]')?.dataset.semanticKey
  const result = root.classList.contains('pretty-more-rows') ? 'thread-middle' : root.dataset.searchResultKey
  // Markdown is also rendered outside chat. Attach its floating control only
  // in the chat and search surfaces that own the scroll position.
  root.querySelectorAll<HTMLElement>('.code-block-wrap').forEach((wrap, index) => {
    if (wrap.closest('.semantic-operation-body') !== semanticBody) return
    const toggle = wrap.querySelector<HTMLElement>(':scope > .code-block-header .code-block-toggle')
    const body = wrap.querySelector<HTMLElement>(':scope > .fold-body, :scope > pre')
    if (!toggle || !body) return
    if (!wrap.querySelector(':scope > .fold-collapse-shell')) {
      wrap.classList.add('fold-collapsible')
      wrap.insertAdjacentHTML('afterbegin', foldCollapseShell('code'))
    }
    // A tool's result cards follow its line. Earlier streamed tools can move
    // the card within the group, so count only its own sibling result cards.
    let tool: Element | null = null
    let withinTool = 0
    if (wrap.parentElement?.classList.contains('tool-run-body')) {
      tool = wrap.previousElementSibling
      while (tool && !tool.classList.contains('tool-line')) {
        if (tool.classList.contains('code-block-wrap')) withinTool++
        tool = tool.previousElementSibling
      }
    }
    const source = tool?.getAttribute('data-fold-id')
    const key = JSON.stringify([source && !scope ? null : item, scope, result, 'code', source || null, source ? withinTool : index])
    if (expandedRows.has(key)) {
      body.classList.remove('code-collapsed')
      body.style.maxHeight = ''
      toggle.textContent = 'collapse'
      if (toggle.hasAttribute('aria-expanded')) toggle.setAttribute('aria-expanded', 'true')
    }
    const remember = () => {
      if (body.classList.contains('code-collapsed')) expandedRows.delete(key)
      else expandedRows.add(key)
      syncFloatingCollapseFor(wrap)
    }
    toggle.addEventListener('click', remember)
    roots.push({ unmount: () => toggle.removeEventListener('click', remember) })
  })
  root.querySelectorAll<HTMLElement>('.schedule-loop').forEach((loop, index) => {
    if (loop.closest('.semantic-operation-body') !== semanticBody) return
    const toggle = loop.querySelector<HTMLButtonElement>(':scope > .schedule-loop-summary .schedule-loop-toggle')
    const body = loop.querySelector<HTMLElement>(':scope > .schedule-loop-items')
    if (!toggle || !body) return
    const source = loop.dataset.foldId || ''
    const key = JSON.stringify([source && !scope ? null : item, scope, result, 'schedule-loop', source || index])
    const apply = (open: boolean) => {
      loop.classList.toggle('schedule-loop-open', open)
      body.style.display = open ? '' : 'none'
      toggle.setAttribute('aria-expanded', String(open))
      const chev = toggle.querySelector('.schedule-loop-chevron')
      if (chev) chev.textContent = open ? '▾' : '▸'
    }
    if (expandedRows.has(key)) apply(true)
    const onToggle = (event: MouseEvent) => {
      event.stopPropagation()
      const nextOpen = !loop.classList.contains('schedule-loop-open')
      apply(nextOpen)
      if (nextOpen) expandedRows.add(key)
      else expandedRows.delete(key)
    }
    toggle.addEventListener('click', onToggle)
    roots.push({ unmount: () => toggle.removeEventListener('click', onToggle) })
  })
  root.querySelectorAll<HTMLElement>('.fold-collapse-shell, .lc-collapse-shell').forEach((shell, index) => {
    const fold = shell.parentElement
    if (!fold || shell.dataset.foldMounted || fold.closest('.semantic-operation-body') !== semanticBody) return
    shell.dataset.foldMounted = '1'
    const kind = shell.dataset.foldKind || 'delegate'
    const source = fold.dataset.foldId || (kind === 'delegate' ? fold.closest<HTMLElement>('[data-msg-id]')?.dataset.msgId : '')
    const key = JSON.stringify([source && !scope ? null : item, scope, result, kind, source || index])
    const closedKey = key + ':closed'
    const remember = (open: boolean) => {
      if (open) expandedRows.add(key)
      else expandedRows.delete(key)
      // A failed build is open by default. Preserve an explicit close, too.
      if (kind === 'build') {
        if (open) expandedRows.delete(closedKey)
        else expandedRows.add(closedKey)
      }
    }
    let control: HTMLElement | null = null
    let deadline = 0
    let autoOpenKey = ''
    let clicked: (event: MouseEvent) => void = () => remember(true)
    if (kind === 'activity-prose') {
      control = fold.querySelector(':scope > .activity-header')
      const liveAt = Number(fold.dataset.liveActivityAt)
      const work = fold.classList.contains('roomy-work')
      if (!work && activityAutoFoldSeconds > 0 && liveAt > 0 && !expandedRows.has(key) && !expandedRows.has(closedKey)) {
        const proposed = liveAt + activityAutoFoldSeconds * 1000
        // The row is drawn again on every arrival in its group. A card still
        // open for its countdown stays open while the reader is scrolled up,
        // even past the deadline. Older history joining the group changes its
        // first event, so remember the card by its latest live one.
        autoOpenKey = JSON.stringify(['auto-open', fold.dataset.agent, liveAt])
        const waiting = expandedRows.has(autoOpenKey)
          && readerIsAwayFromTail(fold.closest<HTMLElement>('.fleet-chat-log-anchored'))
        if (proposed > historyNow() || waiting) {
          deadline = proposed
          expandedRows.add(autoOpenKey)
        } else if (expandedRows.delete(autoOpenKey)) {
          // This pass can keep the same open card. It is due, so fold it now.
          setActivityProseExpanded(fold, false)
        }
      }
      if (expandedRows.has(key) || deadline) setActivityProseExpanded(fold, true)
      clicked = event => {
        event.stopPropagation()
        if (work) {
          const open = fold.classList.contains('collapsed')
          setActivityProseExpanded(fold, open)
          remember(open)
          return
        }
        setActivityProseExpanded(fold, true)
        expandedRows.delete(closedKey)
        remember(true)
        if (event.detail === 0) shell.querySelector<HTMLElement>('button')?.focus({ preventScroll: true })
      }
    } else if (kind === 'reasoning') {
      control = fold.querySelector(':scope > .reasoning-expand')
      if (expandedRows.has(key)) setReasoningExpanded(fold, true)
      clicked = event => {
        remember(true)
        syncFloatingCollapseFor(fold)
        if (event.detail === 0) shell.querySelector<HTMLElement>('button')?.focus({ preventScroll: true })
      }
    } else if (kind === 'tool-line') {
      control = fold
      if (expandedRows.has(key)) {
        fold.classList.add('tool-line-expanded')
        const arg = fold.querySelector('.tool-arg')
        if (arg) arg.innerHTML = fold.dataset.fullArgHtml ?? ''
      }
      clicked = () => {
        remember(fold.classList.contains('tool-line-expanded'))
        syncFloatingCollapseFor(fold)
      }
    } else if (kind === 'delegate') {
      control = fold.querySelector('.lc-expand-btn')
      const more = fold.querySelector<HTMLElement>('.lc-more')
      const open = () => {
        fold.classList.add('lc-open')
        if (more) more.style.display = ''
        syncFloatingCollapseFor(fold)
      }
      if (expandedRows.has(key)) open()
      clicked = () => {
        open()
        remember(true)
      }
    } else if (kind === 'build') {
      control = fold.querySelector(':scope > .build-result-header')
      if (expandedRows.has(key)) fold.classList.add('build-result-expanded')
      if (expandedRows.has(closedKey)) fold.classList.remove('build-result-expanded')
      clicked = () => {
        remember(fold.classList.toggle('build-result-expanded'))
        syncFloatingCollapseFor(fold)
      }
    }
    control?.addEventListener('click', clicked)
    const stopActivityPress = (event: PointerEvent) => event.stopPropagation()
    if (kind === 'activity-prose') {
      control?.addEventListener('pointerdown', stopActivityPress)
      control?.addEventListener('pointerup', stopActivityPress)
    }
    let stopCountdown: (() => void) | undefined
    const onCollapse = (event: any) => {
      stopEventPropagation(event)
      const scroller = foldScroller(fold)
      const keepTail = kind === 'activity-prose' && scroller?.hasAttribute('data-chat-tail-pinned')
      const controlY = keepTail ? null : collapseControlY(shell.querySelector('.semantic-operation-collapse') as HTMLElement | null)
      stopCountdown?.()
      if (control) remember(false)
      if (kind === 'activity-prose') {
        expandedRows.add(closedKey)
        expandedRows.delete(autoOpenKey)
      }
      closeFold(fold, kind)
      landCollapsedRemnant(scroller, fold, controlY)
      if (event.type === 'click') {
        const opener = kind === 'code'
          ? fold.querySelector<HTMLElement>(':scope > .code-block-header .code-block-toggle')
          : control
        opener?.focus({ preventScroll: true })
      }
    }
    const onExpire = () => {
      expandedRows.delete(autoOpenKey)
      closeFold(fold, kind)
    }
    let unmountNative: (() => void) | undefined
    // The Roomy heading remains the toggle when open.
    const usesFloatingControl = !fold.classList.contains('roomy-work')
    if (usesFloatingControl && resultPortals) {
      resultPortals.push(createPortal(<LcCollapseButton host={fold} onCollapse={onCollapse} />, shell, key))
    } else if (usesFloatingControl) {
      // Plain DOM button avoids spawning a React root + microtask layout flush
      // for every collapsed fold in every chat row.
      const nativeBtn = shell.ownerDocument.createElement('button')
      nativeBtn.type = 'button'
      nativeBtn.className = 'semantic-operation-collapse'
      nativeBtn.textContent = 'Collapse'
      const onPointerUp = (event: PointerEvent) => onCollapse(event)
      const onKeyboardClick = (event: MouseEvent) => { if (event.detail === 0) onCollapse(event) }
      nativeBtn.addEventListener('pointerup', onPointerUp)
      nativeBtn.addEventListener('click', onKeyboardClick)
      shell.appendChild(nativeBtn)
      const unguardTouch = bindTouchGhostClickGuard(nativeBtn)
      const unregister = registerFloatingCollapse(fold, nativeBtn)
      unmountNative = () => {
        unguardTouch()
        unregister()
        nativeBtn.removeEventListener('pointerup', onPointerUp)
        nativeBtn.removeEventListener('click', onKeyboardClick)
        nativeBtn.remove()
      }
    }
    // A row restores its folds in a layout effect. Native controls are
    // removed immediately, before the same shell can be wired again.
    if (deadline) stopCountdown = mountActivityFoldCountdown(fold, deadline, onExpire, () => remember(true))
    roots.push({ unmount: () => {
      control?.removeEventListener('click', clicked)
      if (kind === 'activity-prose') {
        control?.removeEventListener('pointerdown', stopActivityPress)
        control?.removeEventListener('pointerup', stopActivityPress)
      }
      delete shell.dataset.foldMounted
      unmountNative?.()
      stopCountdown?.()
    } })
  })
  return roots
}

export function useMountResultFolds(expandedRows: Set<string>) {
  return useCallback((root: HTMLElement, portals: React.ReactPortal[]) => {
    const mounts = mountFoldCollapses(root, expandedRows, portals)
    return () => { for (const mount of mounts) mount.unmount() }
  }, [expandedRows])
}

// These semantic bodies render their own HTML after their asynchronous reads.
function useRenderedFolds(html: string, expandedRows: Set<string>) {
  const ref = useRef<HTMLDivElement>(null)
  const contents = useMemo(() => ({ __html: html }), [html])
  useLayoutEffect(() => {
    if (!ref.current) return
    const mounts = mountFoldCollapses(ref.current, expandedRows)
    return () => { for (const mount of mounts) mount.unmount() }
  }, [html, expandedRows])
  return { ref, dangerouslySetInnerHTML: contents }
}

function TaskCallView({ descriptor, renderCtx, host, expandedRows, foldKey }: {
  descriptor: any
  renderCtx: any
  host: HTMLElement
  expandedRows: Set<string>
  foldKey: string
}) {
  const [resolved, setResolved] = useState<any>(null)
  const [error, setError] = useState('')
  const [expanded, setExpanded] = useState(() => expandedRows.has(foldKey + ':message'))
  const [details, setDetails] = useState(() => expandedRows.has(foldKey + ':details'))
  const call = descriptor.call
  useEffect(() => {
    let live = true
    void resolveTaskCall(call, fleetEphemeral, searchFleet).then(value => {
      if (!live) return
      setResolved(value)
      // The block names its caller and the task's owner, and the owner is not
      // among the row's own participants; hold both so neither shows as a bare ID.
      ensureFleetAgentsHeld([value?.task?.agent, call.from].filter((id: any) => typeof id === 'string' && id.startsWith('fleet:')))
    }).catch(err => { if (live) setError(err?.message || 'Task details unavailable.') })
    return () => { live = false }
  }, [call])
  // Names the owner once ensureFleetAgentsHeld brings it in; the row's own
  // context was built before that agent was held.
  const agents = useFleetAgents()
  const labelCtx = useMemo(() => ({
    ...renderCtx,
    agentLabel: (id: string) => {
      const agent = agents.find((a: any) => a.id === id)
      return agent ? agentDisplayLabel(agent) : renderCtx.agentLabel?.(id)
    },
  }), [agents, renderCtx])
  const rendered = useRenderedFolds(renderTaskCallCard(resolved || call, labelCtx, {
    expanded, details, error, loading: !resolved && !error,
  }), expandedRows)
  const open = expanded || details
  const collapse = (event: any) => {
    stopEventPropagation(event)
    const scroller = host.closest('.fleet-chat-log') as HTMLElement | null
    const y = collapseControlY(event.currentTarget)
    expandedRows.delete(foldKey + ':message')
    expandedRows.delete(foldKey + ':details')
    flushSync(() => { setExpanded(false); setDetails(false) })
    landCollapsedRemnant(scroller, host, y)
    if (event.type === 'click') host.querySelector<HTMLElement>('[data-task-call-open]')?.focus({ preventScroll: true })
  }
  // The shell and its gutter stay mounted, as the delegate card's do, so opening
  // never re-wraps the card; only the control comes and goes.
  return <div className="semantic-operation-expanded-shell">
    {open ? <LcCollapseButton host={host} onCollapse={collapse} /> : null}
    <div className="semantic-operation-view" onClick={event => {
      const button = (event.target as HTMLElement).closest('[data-task-call-open]') as HTMLElement | null
      if (!button) return
      stopEventPropagation(event)
      expandedRows.add(foldKey + ':' + button.dataset.taskCallOpen)
      const reveal = button.dataset.taskCallOpen === 'message' ? setExpanded : setDetails
      if (event.detail === 0) {
        flushSync(() => reveal(true))
        host.querySelector<HTMLElement>(':scope > .semantic-operation-expanded-shell > button')?.focus({ preventScroll: true })
      } else reveal(true)
    }} data-semantic-key={foldKey} {...rendered} />
  </div>
}

// A search card's first page, kept for the page's life the way THREAD_HTML_CACHE
// keeps a thread card. A virtualized chat row can remount its cards,
// and each mount used to search again: one burst sent
// 48 requests for 6 distinct searches to the shared search workers. A card is
// the record of a search, so a remount shows the page it already loaded;
// "show more" still asks the server. The pending request is what is kept, so
// two mounts racing before the first answer share one request. An empty page is
// dropped once it arrives: searchFleet reports a failed search as no results,
// and a failure must not stand as the card's answer.
const SEARCH_CARD_CACHE = new Map<string, Promise<any[]>>()
const SEARCH_CARD_CACHE_MAX = 50

function searchCardFirstPage(request: { query: string; limit: number; filters: any }) {
  const key = JSON.stringify([request.query, request.limit, request.filters])
  const cached = SEARCH_CARD_CACHE.get(key)
  if (cached) return cached
  const pending = searchFleet(request.query, request.limit, request.filters)
  SEARCH_CARD_CACHE.set(key, pending)
  const drop = () => { if (SEARCH_CARD_CACHE.get(key) === pending) SEARCH_CARD_CACHE.delete(key) }
  pending.then(rows => { if (!rows.length) drop() }, drop)
  while (SEARCH_CARD_CACHE.size > SEARCH_CARD_CACHE_MAX) {
    SEARCH_CARD_CACHE.delete(SEARCH_CARD_CACHE.keys().next().value as string)
  }
  return pending
}

function SemanticChatOperationView({
  descriptor,
  renderCtx,
  currentProject,
  hostShapeId,
  pageSize,
  expandedRows,
  itemKey,
}: {
  expandedRows: Set<string>
  itemKey: string
  descriptor: any
  renderCtx: any
  currentProject?: string
  hostShapeId: TLShapeId
  pageSize: number
}) {
  const editor = useEditor()
  const { startDrag: startCanonicalPillDrag } = usePillDrag()
  const [results, setResults] = useState<any[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [searched, setSearched] = useState(false)
  const [hasMore, setHasMore] = useState(true)
  const groupPrefix = JSON.stringify([itemKey, descriptor.semanticKey, 'search-group']) + ':'
  const [expandedSearchGroups, setExpandedSearchGroups] = useState<Record<string, boolean>>(() =>
    Object.fromEntries([...expandedRows].filter(key => key.startsWith(groupPrefix)).map(key => [key.slice(groupPrefix.length), true])))
  const mountResultFolds = useMountResultFolds(expandedRows)
  const loadedRef = useRef(false)
  const searchVisibleLimitRef = useRef(pageSize)
  const nextBeforeRef = useRef<string | null>(null)
  const accumulatedRowsRef = useRef<unknown[]>([])

  const loadSearch = useCallback(async (reset = false) => {
    setLoading(true)
    setError('')
    setSearched(true)
    try {
      const dedupeRows = (rows: unknown[]) => {
        const seen = new Set<string>()
        return rows.filter((result: any) => {
          const key = `${result.source || ''}:${result.id || `${result.timestamp || ''}:${result.text || result.snippet || ''}`}`
          if (seen.has(key)) return false
          seen.add(key)
          return true
        })
      }
      if (!reset && nextBeforeRef.current) {
        const request = semanticSearchRequest(descriptor, Math.max(pageSize, 50), currentProject, nextBeforeRef.current)
        const fetched = await searchFleet(request.query, request.limit, request.filters)
        const continuation = getFleetSearchContinuation(fetched)
        const orderedOlder = rankSearchResults(fetched, request.query)
        const merged = dedupeRows([...accumulatedRowsRef.current, ...orderedOlder])
        accumulatedRowsRef.current = merged
        setResults(merged)
        nextBeforeRef.current = continuation.nextBefore
        setHasMore(Boolean(continuation.nextBefore))
        return
      }
      if (reset) {
        nextBeforeRef.current = null
        accumulatedRowsRef.current = []
      }
      const displayLimit = reset ? pageSize : searchVisibleLimitRef.current + pageSize
      searchVisibleLimitRef.current = displayLimit
      const request = semanticSearchRequest(descriptor, displayLimit + 1, currentProject, null)
      const fetched = await searchCardFirstPage(request)
      const continuation = getFleetSearchContinuation(fetched)
      const page = fetched.slice(0, displayLimit)
      const ordered = dedupeRows(rankSearchResults(page, request.query))
      accumulatedRowsRef.current = ordered
      setResults(ordered)
      if (fetched.length > displayLimit) {
        nextBeforeRef.current = null
        setHasMore(true)
      } else if (continuation.nextBefore) {
        nextBeforeRef.current = continuation.nextBefore
        setHasMore(true)
      } else {
        nextBeforeRef.current = null
        setHasMore(false)
      }
    } catch (err: any) {
      setError(err?.message || 'search failed')
    } finally {
      setLoading(false)
    }
  }, [currentProject, descriptor, pageSize])

  useEffect(() => {
    setResults([])
    setSearched(false)
    setError('')
    setHasMore(true)
    loadedRef.current = false
    searchVisibleLimitRef.current = pageSize
    nextBeforeRef.current = null
    accumulatedRowsRef.current = []
  }, [descriptor?.semanticKey, currentProject, pageSize])

  // Loads on mount, unconditionally. It used to also wait on a
  // `semantic-operation-expand` event for the case where the body was hidden
  // behind the expand control — nothing hides a search body and nothing
  // dispatches that event now that the control is gone.
  useEffect(() => {
    if (loadedRef.current) return
    loadedRef.current = true
    void loadSearch(true)
  }, [loadSearch])

  const openChatForResult = useCallback(async (result: any) => {
    const agents = renderCtx.getAgents?.() || []
    const filter = fleetSearchResultAgentChatFilter(result, { agents }) as [string, string][][]
    if (!filter.length) return
    const rec = editor.getShape(hostShapeId) as { x: number; y: number; props: { w: number; h: number } } | undefined
    if (!rec) return
    const newId = await createFleetShape(editor, 'fleet-chat', rec.x, rec.y, {
      w: rec.props.w,
      h: rec.props.h,
      filter,
    }, searchResultHomeMessage(result))
    if (newId) editor.bringToFront([newId as TLShapeId])
  }, [editor, hostShapeId, renderCtx])

  return (
    // No collapse control either, and it is a SECOND control with its own
    // condition rather than the same one twice: it appeared only while
    // `semantic-operation-expanded` was set, which only the expand button ever
    // set. With nothing to expand from, there is nothing to collapse to. The
    // gutter column stays -- the card's appearance is not in scope here.
    <div className="semantic-operation-expanded-shell">
      <div className="semantic-operation-view">
        <FleetSearchResultsView
          results={results}
          loading={loading}
          searched={searched}
          queryError={error}
          expandedSearchGroups={expandedSearchGroups}
          setExpandedSearchGroups={update => {
            const groups = typeof update === 'function' ? update(expandedSearchGroups) : update
            for (const [id, open] of Object.entries(groups)) {
              if (open) expandedRows.add(groupPrefix + id)
              else expandedRows.delete(groupPrefix + id)
            }
            setExpandedSearchGroups(groups)
          }}
          mountResultFolds={mountResultFolds}
          ctx={renderCtx}
          agents={renderCtx.getAgents?.() || []}
          onOpenChatForResult={openChatForResult}
          onStartAgentDrag={(e, value, displayName, color) => startCanonicalPillDrag(e, 'agent', value, displayName, color)}
          hasMore={!loading && !error && hasMore}
          onLoadMore={() => { void loadSearch(false) }}
        />
      </div>
    </div>
  )
}

// Virtual rows mount well outside the window. Only acknowledge the start
// of a message that has reached the foreground, even for a page-tall reply.
function watchChatRead(row: HTMLElement, reader: string, eventId: number) {
  let frame = 0
  let intersecting = false
  function check() {
    frame = 0
    if (!intersecting || !row.isConnected || row.closest('[inert]') || getHumanId() !== reader ||
        document.visibilityState !== 'visible' || !document.hasFocus()) return
    const line = row.querySelector('.chat-line') ?? row
    const rect = line.getBoundingClientRect()
    const x = rect.left + rect.width / 2
    const y = rect.top + Math.min(10, rect.height / 2)
    // Intersection alone includes a row underneath an open task or menu.
    if (!row.contains(document.elementFromPoint(x, y))) return
    stop()
    fleetDurable('mark-event-read', { event_id: eventId, agent: reader }).catch((error: unknown) => {
      log.warn('chat', 'read receipt failed', { eventId, reader, error: String(error) })
    })
  }
  function schedule() {
    if (intersecting && !frame) frame = requestAnimationFrame(check)
  }
  const observer = new IntersectionObserver(entries => {
    intersecting = entries[entries.length - 1].isIntersecting
    schedule()
  })
  observer.observe(row)
  // Scrolling to the start of a long message or uncovering the chat
  // needn't change whether the row intersects the viewport.
  document.addEventListener('scroll', schedule, true)
  document.addEventListener('visibilitychange', schedule)
  document.addEventListener('click', schedule, true)
  document.addEventListener('keyup', schedule, true)
  window.addEventListener('focus', schedule)
  function stop() {
    intersecting = false
    observer.disconnect()
    cancelAnimationFrame(frame)
    document.removeEventListener('scroll', schedule, true)
    document.removeEventListener('visibilitychange', schedule)
    document.removeEventListener('click', schedule, true)
    document.removeEventListener('keyup', schedule, true)
    window.removeEventListener('focus', schedule)
  }
  return stop
}

// --- Virtual chat message row ---
// Defined outside FleetChatInner so React.memo comparisons are stable.
// Receives raw rendered HTML from renderChatLine/renderActivityGroup and a
// postProcess function (useCallback-stable) for chip/link resolution.
export const ChatMessageRow = memo(function ChatMessageRow({
  html,
  postProcess,
  itemKey,
  reader,
  expandedRowsRef,
  semanticRenderCtx,
  currentProject,
  hostShapeId,
  semanticOperationPageSize,
  activityAutoFoldSeconds = 0,
  editor,
}: {
  html: string
  postProcess: (html: string) => string
  itemKey: string
  reader?: string
  expandedRowsRef: React.RefObject<Set<string>>
  semanticRenderCtx: any
  currentProject?: string
  hostShapeId: TLShapeId
  semanticOperationPageSize: number
  activityAutoFoldSeconds?: number
  editor: Editor
}) {
  recordChatRenderProbe('row-render', itemKey, { htmlLength: html.length })
  const processed = useMemo(() => probe.time('chat', 'chat-row-postprocess', () => postProcess(html), {
    itemKey,
    htmlLength: html.length,
  }), [html, postProcess, itemKey])
  // One object per string. React rewrites the row's HTML whenever this
  // object changes, even to the same string, and the effect below that wires
  // the row's folds re-runs only when the string does: a fresh object per
  // render left the rewritten folds unwired, so they would not open.
  const innerHtml = useMemo(() => ({ __html: processed }), [processed])
  const divRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (reader && divRef.current) return watchChatRead(divRef.current, reader, Number(itemKey))
  }, [reader, itemKey])
  const reportedActivityIdsRef = useRef<Set<string>>(new Set())
  // Replacing a row's HTML must not briefly empty an unchanged nested card.
  // The list measures that transient height and moves the reader mid-fold.
  type CardMount = { body: HTMLElement; root: ReturnType<typeof createRoot>; descriptor: any; sentHtml: string }
  const cardMounts = useRef<Map<string, CardMount[]>>(new Map())
  useLayoutEffect(() => () => {
    for (const mounts of cardMounts.current.values()) {
      for (const mount of mounts) mount.root.unmount()
    }
    cardMounts.current.clear()
  }, [itemKey, currentProject, hostShapeId])

  useEffect(() => {
    recordChatRenderProbe('row-mount', itemKey, { htmlLength: html.length })
    return () => recordChatRenderProbe('row-unmount', itemKey)
  }, [itemKey, html.length])

  useEffect(() => {
    recordChatRenderProbe('row-postprocess', itemKey, { htmlLength: html.length, processedLength: processed.length })
  }, [itemKey, html.length, processed.length])

  useLayoutEffect(() => {
    if (!processed.includes('class="chat-proposal"')) return
    const controller = new AbortController()
    divRef.current?.querySelectorAll<HTMLElement>('.chat-proposal')
      .forEach(block => bindChatProposal(block, controller.signal))
    return () => controller.abort()
  }, [processed])

  useLayoutEffect(() => {
    if (!processed.includes('data-compare-passages=')) return
    // A source line break in the paper is a soft wrap.
    return addCompareContext(divRef.current!, itemKey, (text, macros) => renderMarkdownUtil(esc(text), macros, { breaks: false }))
  }, [processed, itemKey])

  const lastWorkText = useRef('')
  // Restore expand state after dangerouslySetInnerHTML replaces the DOM.
  useLayoutEffect(() => {
    const t0 = probe.isEnabled('chat') ? performance.now() : 0
    const el = divRef.current
    if (!el) return
    const mountedAtMs = Date.now()
    const reportedIds = reportedActivityIdsRef.current
    const newlyRendered: Array<{ from?: string; _dbId?: string; timestamp?: string }> = []
    el.querySelectorAll<HTMLElement>('.chat-activity-card').forEach(card => {
      if (card.classList.contains('roomy-work')) {
        const summary = card.querySelector<HTMLElement>('.activity-latest-prose')
        const text = summary?.textContent || ''
        if (summary && (lastWorkText.current || summary.classList.contains('roomy-live')) && lastWorkText.current !== text) {
          summary.classList.add('roomy-updated')
        }
        lastWorkText.current = text
      }
      if (!card.dataset.browserMountedAtMs) {
        card.dataset.browserMountedAtMs = String(mountedAtMs)
      }
      const cardKey = card.dataset.msgId || `${card.dataset.agent || ''}:${card.dataset.ts || ''}`
      if (!reportedIds.has(cardKey)) {
        reportedIds.add(cardKey)
        newlyRendered.push({
          from: card.dataset.agent,
          _dbId: card.dataset.msgId,
          timestamp: card.dataset.ts,
        })
      }
    })
    if (newlyRendered.length > 0) {
      recordBrowserActivityRendered(ACTIVITY_DELIVERY_STAGES.BROWSER_RENDERED, newlyRendered, newlyRendered.length)
    }
    const expanded = expandedRowsRef.current
    // A thread's rows arrive after its read resolves, so the same restore runs
    // again once the view has drawn them.
    const restorePrettyExpansions = (root: HTMLElement) => {
      root.querySelectorAll<HTMLElement>('.pretty-more-rows').forEach((moreRows, i) => {
        const key = prettyFoldKey(itemKey, moreRows, i)
        if (expanded.has(key) || expanded.has(itemKey)) {
          showThreadMiddle(moreRows, true, expanded)
          const btn = moreRows.parentElement?.querySelector('.pretty-expand-btn') as HTMLElement | null
          if (btn) {
            if (!btn.dataset.collapsedLabel) btn.dataset.collapsedLabel = btn.textContent || 'Expand'
            btn.textContent = ''
            btn.classList.add('thread-fold-open')
          }
          moreRows.closest('.thread-shell')?.classList.add('thread-middle-open')
          syncFloatingCollapseFor(moreRows.closest('.thread-shell'))
        }
      })
    }
    restorePrettyExpansions(el)
    applyChatMarks(el)
    preopenSharedChatDocuments(el)
    // No `:semantic:` expansion state to restore: the only control that wrote
    // those keys was the search card's expand button, and it is gone along with
    // the clipped preview it toggled. (`semantic-chat-operation-open`, the other
    // half of this restore, has not been emitted by anything since 0ebaf3f50.)
    const previousCards = cardMounts.current
    const nextCards = new Map<string, CardMount[]>()
    el.querySelectorAll<HTMLElement>('.semantic-operation-body').forEach(slot => {
      if (slot.parentElement?.closest('.semantic-operation-body') !== el.closest('.semantic-operation-body')) return
      const rawOp = slot.dataset.semanticOperation
      if (!rawOp) return
      const descriptor = decodeSemanticOperation(slot)
      if (!descriptor) return
      // Key by stable semantic identity rather than the full JSON payload:
      // merged repeat tlda/thread and tlda/search calls append to
      // _semanticInspectedPages and update generatedAt, which used to change
      // dataset.semanticOperation, unmount the rendered card to "loading...",
      // and cause massive 20k-60kpx height swings.
      const identity = slot.dataset.semanticKey
        || slot.closest<HTMLElement>('[data-semantic-key]')?.dataset.semanticKey
        || (descriptor.semanticKey ? String(descriptor.semanticKey) : '')
        || (descriptor.kind === 'task-call' && descriptor.call
          ? `task-call:${descriptor.call.callId || descriptor.call.eventId || descriptor.call.timestamp || ''}`
          : '')
        || rawOp
      // Identical operations in separate slots still own separate React roots.
      const retained = previousCards.get(identity)?.shift()
      const body = retained?.body ?? slot
      // The text the row was drawn with. A slot already mounted holds the view
      // drawn over that text, so it is read once and kept.
      const sentHtml = retained && body === slot ? retained.sentHtml : slot.innerHTML
      if (body !== slot) {
        body.dataset.semanticOperation = rawOp
        if (slot.dataset.semanticKey) body.dataset.semanticKey = slot.dataset.semanticKey
        slot.replaceWith(body)
        // Re-sync any open thread or nested fold inside the retained card now
        // that it is re-attached at its updated position in the row.
        syncFloatingCollapseTree(body)
      }
      const root = retained?.root ?? createRoot(body)
      const mounts = nextCards.get(identity) ?? []
      mounts.push({ body, root, descriptor, sentHtml })
      nextCards.set(identity, mounts)
      // createRoot mounts a React tree with no ancestors of its own, so it does
      // not inherit context from the surrounding app -- EditorContext included.
      // SemanticChatOperationView calls useEditor()/usePillDrag() (which itself
      // calls useEditor()), so without this provider every render throws
      // "useEditor must be used inside of the <Tldraw/> or <TldrawEditor/>
      // components" before it commits any DOM, leaving `.semantic-operation-body`
      // permanently empty. ThreadChatOperationView needs no editor access -- scope
      // the provider to the branch that actually needs it rather than wrapping
      // both, since wrapping the thread branch too broke its floating collapse
      // button (regressed in 9c3bdb6ac, fixed here).
      root.render(
        descriptor.kind === 'task-call'
          ? <TaskCallView descriptor={descriptor} renderCtx={semanticRenderCtx} host={body} expandedRows={expanded}
              foldKey={JSON.stringify([itemKey, 'task-call', descriptor.call.callId || descriptor.call.eventId || descriptor.call.timestamp])} />
          : descriptor.kind === 'task'
          ? <TaskBriefView taskId={String(descriptor.task_id || '')} sentHtml={sentHtml} sentLength={Number(descriptor.sentLength) || 0} renderCtx={semanticRenderCtx} expandedRows={expanded} />
          : descriptor.kind === 'thread'
          ? <ThreadChatOperationView
              descriptor={descriptor}
              renderCtx={semanticRenderCtx}
              currentProject={currentProject}
              host={body}
              expandedRows={expanded}
              restoreExpansions={restorePrettyExpansions}
              forgetExpansion={(moreRows, index) => {
                expanded.delete(prettyFoldKey(itemKey, moreRows, index))
              }}
            />
          : <EditorContext.Provider value={editor}>
            <SemanticChatOperationView
              descriptor={descriptor}
              renderCtx={semanticRenderCtx}
              currentProject={currentProject}
              hostShapeId={hostShapeId}
              pageSize={semanticOperationPageSize}
              expandedRows={expanded}
              itemKey={itemKey}
            />
          </EditorContext.Provider>,
      )
    })
    for (const mounts of previousCards.values()) {
      for (const mount of mounts) mount.root.unmount()
    }
    cardMounts.current = nextCards
    const foldRoots = mountFoldCollapses(el, expanded, undefined, activityAutoFoldSeconds)
    if (probe.isEnabled('chat')) {
      const dt = performance.now() - t0
      if (dt > 1) probe.record('chat', 'chat-row-layout-restore', dt, { itemKey })
    }
    return () => {
      for (const root of foldRoots) root.unmount()
    }
  }, [processed, itemKey, expandedRowsRef, semanticRenderCtx, currentProject, hostShapeId, semanticOperationPageSize, activityAutoFoldSeconds, editor])

  const toggleThreadMiddle = (event: React.MouseEvent<HTMLDivElement>) => {
    const button = (event.target as HTMLElement).closest<HTMLElement>('.pretty-expand-btn')
    const more = button?.parentElement?.querySelector<HTMLElement>(':scope > .pretty-more-rows')
    if (!button || !more) return
    const open = more.style.display === 'none'
    button.dataset.collapsedLabel ||= button.textContent || 'Expand'
    showThreadMiddle(more, open, expandedRowsRef.current)
    button.textContent = open ? '' : button.dataset.collapsedLabel
    button.classList.toggle('thread-fold-open', open)
    const threadShell = button.closest('.thread-shell')
    threadShell?.classList.toggle('thread-middle-open', open)
    if (open) syncFloatingCollapseTree(threadShell)
    else syncFloatingCollapseFor(threadShell)
    const index = Array.from(event.currentTarget.querySelectorAll('.pretty-expand-btn')).indexOf(button)
    const key = prettyFoldKey(itemKey, button, Math.max(0, index))
    if (open) expandedRowsRef.current.add(key)
    else expandedRowsRef.current.delete(key)
  }
  return (
    <div ref={divRef} data-item-key={itemKey} onClick={toggleThreadMiddle} dangerouslySetInnerHTML={innerHtml} />
  )
}, (prev, next) => prev.reader === next.reader && prev.html === next.html && prev.postProcess === next.postProcess && prev.itemKey === next.itemKey && prev.expandedRowsRef === next.expandedRowsRef && prev.currentProject === next.currentProject && prev.semanticRenderCtx === next.semanticRenderCtx && prev.hostShapeId === next.hostShapeId && prev.semanticOperationPageSize === next.semanticOperationPageSize && prev.activityAutoFoldSeconds === next.activityAutoFoldSeconds && prev.editor === next.editor)

/**
 * A yank's outcome, as a toast: the markdown that went to the clipboard, or why
 * nothing did. A new yank -- or hovering a yank mark -- replaces the last yank
 * toast rather than stacking: the previous one is removed and a new one added.
 */
let lastYankToastId: string | null = null
function showYankToast(toasts: Pick<ReturnType<typeof useToasts>, 'addToast' | 'removeToast'>, report: YankReport) {
  if (lastYankToastId) toasts.removeToast(lastYankToastId)
  if ('error' in report) {
    lastYankToastId = toasts.addToast({ title: report.error, severity: 'error' })
    return
  }
  const shown = report.text.length > 600 ? `${report.text.slice(0, 600)}…` : report.text
  lastYankToastId = toasts.addToast({
    title: report.exact ? 'Copied markdown' : 'Copied markdown, widened over what could not be traced to the source',
    description: shown,
    severity: 'success',
  })
}

export type FleetChatDragCanvas = { editor: Editor; frame: FleetInteractionFrame }
type FleetChatMountedProps = {
  shape: any
  standalone?: boolean
  surface?: ChatSurface
  maximize?: PanelMaximizeControl
  senderDragCanvas?: FleetChatDragCanvas
  links?: Partial<ChatLinkActions>
  browseSidebarOpen?: boolean
  onToggleBrowseSidebar?: () => void
  onJumpToProjects?: () => void
  onExitTrial?: () => void
  onSelectConversationalAgent?: (agent: { id: string; name: string }) => void
}

let activeConversationalChatCount = 0

function FleetChatInner({
  shape,
  standalone,
  surface = 'canvas',
  maximize,
  senderDragCanvas,
  links,
  onSelectConversationalAgent,
  showUnreadRail,
}: FleetChatMountedProps & { showUnreadRail: boolean }) {
  const toasts = useToasts()
  const { addToast } = toasts
  // The chat log's listeners are registered once; they read the current one.
  const toastsRef = useRef(toasts)
  useEffect(() => { toastsRef.current = toasts }, [toasts])
  recordFleetChatRender(shape)
  const editor = useEditor()
  const interactionFrame = useFleetInteractionFrame()
  const doc = useContext(ProjectContext)
  const panel = useContext(PanelContext)
  const fleetStyleVars = useFleetStyleVars()
  const { w, h, filter, trafficMode = 'normal' } = shape.props as { w: number; h: number; filter: [string, string][][]; trafficMode?: ChatTrafficMode }
  const quietDmTraffic = quietTrafficSuppressesActivity(filter, trafficMode)
  const chatOnlyDmTraffic = chatOnlyTrafficSuppressesRows(filter, trafficMode)
  void useValue('editing', () => editor.getEditingShapeId() === shape.id, [editor, shape.id])
  const highlighterActive = useValue('highlighter-active', () => editor.getCurrentToolId() === 'highlight', [editor])
  const [claimVoiceOnMount] = useState(() => consumePendingVoiceClaim(String(shape.id)))
  const pendingFilterVoiceClaimRef = useRef(false)
  const [filterOpen, setFilterOpen] = useState(false)
  const filterOpenRef = useRef(filterOpen)
  filterOpenRef.current = filterOpen
  const [filterOpenByPill, setFilterOpenByPill] = useState(false)
  const { startDrag: startUnreadRailDrag, grabbing: unreadRailGrabbing } = usePillDrag(surface !== 'index')

  // Keep a ref to the current filter so the rename effect can read it without a stale closure
  const filterRef = useRef(filter)
  filterRef.current = filter
  // The filter key the rename effect last rewrote to. A rename-only rewrite
  // preserves the conversation, so the filter-change effect below skips the
  // new-view treatment (transition note + tail jump) when it sees its own
  // key come through. Consumed on match: any other change is genuine.
  const renameRewriteKeyRef = useRef<string | null>(null)

  // Track previous agent friendly names to detect renames (populated after agents is declared below)
  const prevAgentNamesRef = useRef<Record<string, string>>({})

  const activeBullets = useSyncExternalStore(subscribeBulletContext, getBulletContexts)

  // DNF filter: [[[role,label],...],...]  — OR of AND-groups of [role, label] tuples
  const dnfFilter = filter.length > 0 ? filter : null
  const filterKey = JSON.stringify(filter)

  // Load lookup data for doc reference resolution
  const [lookup, setLookup] = useState<LookupData | null>(null)
  const [labelRegions, setLabelRegions] = useState<Record<string, LabelRegionInfo>>({})
  const [theoremMap, setTheoremMap] = useState<Record<string, TheoremMapEntry>>({})
  // Which bare backticked names are skills: the guidance project's skill files.
  const [skillNames, setSkillNames] = useState<string[]>([])
  useEffect(() => {
    let cancelled = false
    loadGuidanceSkillNames().then(names => { if (!cancelled) setSkillNames(names) },
      error => log.warn('chat-reference', 'skill names unavailable; bare skill names stay code', { error: error instanceof Error ? error.message : String(error) }))
    return () => { cancelled = true }
  }, [])
  useEffect(() => {
    if (!doc?.projectName) return
    loadLookup(doc.projectName).then(setLookup)
    fetchProofInfo(doc.projectName).then(data => {
      if (data?.labelRegions) setLabelRegions(data.labelRegions)
    })
    fetchTheoremMap(doc.projectName).then(data => {
      if (data) setTheoremMap(data)
    })
  }, [doc?.projectName])

  const refResolver = useMemo(() => lookup ? buildRefResolver(lookup, theoremMap, allLabels) : null, [lookup, theoremMap])

  // Live data from fleet-data.mjs via SSE (or playback data if inside a PlaybackFrame)
  const frameId = shape.parentId as string | undefined
  const railIdentity = useFleetIdentity()
  const agents = useFleetChatAgents(frameId)
  const agentById = useMemo(() => new Map(agents.map((agent: any) => [agent.id, agent])), [agents])
  const viewer = railIdentity.id ? agentById.get(railIdentity.id) : null
  const viewerIsHuman = !viewer || !!viewer.human
  // Effective send targets: an explicitly configured list wins verbatim;
  // legacy shapes without one keep derived routing from the read filter.
  // Declared here, above the render memos, because the chat line renderer
  // needs the panel's default target set to decide whether a message's
  // recipients are worth printing.
  const explicitSendTargetsKey = JSON.stringify((shape.meta as any)?.sendTargets ?? null)
  const sendTargets = useMemo(() => {
    return resolveChatSendTargets((shape.meta as any)?.sendTargets, filter, { agents })
    // Keyed memo: content keys keep the list identity stable across renders
    // (raw filter/list identities would churn it); the keys cover every read.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filterKey, agents, explicitSendTargetsKey])
  // Keep sendTargets accessible from native event listeners without re-registering
  const sendTargetsRef = useRef<string[]>([])
  sendTargetsRef.current = sendTargets
  const sendTargetsKey = sendTargets.join(' ')

  // --- Conversational TLDA opt-in presentation & trial state (#12616411) ---
  const prefTrialEnabled = useSyncExternalStore(
    subscribePref,
    () => Boolean(getPref('conversational-tlda-trial')),
  )
  const [convStoreTick, setConvStoreTick] = useState(0)
  useEffect(() => {
    const bump = () => setConvStoreTick(t => t + 1)
    const unsubTrial = subscribeConversationalTrial(bump)
    const unsubPres = subscribeChatPresentation(bump)
    return () => { unsubTrial(); unsubPres() }
  }, [])
  const trialEnabled = isConversationalTrialEnabled({ prefEnabled: prefTrialEnabled })
  const primaryTargetRaw = sendTargets[0] || null
  const primaryAgent = useMemo(() => {
    if (!primaryTargetRaw) return null
    return agentById.get(primaryTargetRaw)
      ?? agents.find((a: any) => a?.id === primaryTargetRaw || a?.friendly_name === primaryTargetRaw || a?.name === primaryTargetRaw)
      ?? null
  }, [agentById, agents, primaryTargetRaw])
  const primaryAgentId = primaryAgent?.id ? String(primaryAgent.id) : primaryTargetRaw
  const moveTarget = sendTargets.length === 1 && !primaryAgent?.human ? primaryAgent : null
  const [moveReview, setMoveReview] = useState<{ id: string; project: string } | null>(null)
  useEffect(() => setMoveReview(null), [filterKey, sendTargetsKey])
  const activeConversationalParticipantIds = useMemo(() => {
    const ids = new Set<string>()
    for (const target of sendTargets) {
      if (!target) continue
      ids.add(target)
      const resolved = agentById.get(target)
        ?? agents.find((a: any) => a?.id === target || a?.friendly_name === target || a?.name === target)
      if (resolved) {
        if (resolved.id) ids.add(String(resolved.id))
        if (resolved.friendly_name) ids.add(String(resolved.friendly_name))
        if (resolved.name) ids.add(String(resolved.name))
      }
    }
    if (primaryAgentId) ids.add(primaryAgentId)
    return ids
  }, [agentById, agents, primaryAgentId, sendTargets])
  const presentation: ChatPresentation = resolveChatPresentation({
    surface,
    trialEnabled,
    agentId: primaryAgentId,
    panelKey: String(shape.id),
  })
  const roomy = useSyncExternalStore(subscribePref, getChatLook) === 'roomy'
  const visitKey = sendTargets.length === 1 ? primaryAgentId : filterKey
  const conversationKey = JSON.stringify([surface, visitKey])
  const panelKey = standalone ? undefined : JSON.stringify([surface, doc?.projectName, shape.id])
  // Carry a menu choice across a change of recipient on the front page.
  // On a fresh visit only the choice for that person survives.
  const [visitFocus, setVisitFocus] = useState<FocusSalience>()
  const initialFocus = standalone ? visitFocus ?? newChatRoomyFocus() : shape.meta?.roomyDefault
  const roomyFocus = useMemo(() => roomy ? getRoomyFocus({
    panel: panelKey, conversation: conversationKey, initial: initialFocus,
  }) : null, [roomy, panelKey, conversationKey, initialFocus, convStoreTick])
  const isConversational = !roomy && surface === 'index' && trialEnabled && presentation === 'conversational'
  useEffect(() => {
    if (!roomy) return
    activeConversationalChatCount += 1
    document.body.classList.add('conv-chat-active')
    return () => {
      activeConversationalChatCount = Math.max(0, activeConversationalChatCount - 1)
      if (activeConversationalChatCount === 0) {
        document.body.classList.remove('conv-chat-active')
      }
    }
  }, [roomy])
  const [convDetailsOpen, setConvDetailsOpen] = useState(false)
  const [convCreatingChat, setConvCreatingChat] = useState(false)
  const [convNewChatError, setConvNewChatError] = useState<string | null>(null)
  const [convPendingMint, setConvPendingMint] = useState<PendingFreshMint | null>(null)
  const [convComposerMultiline, setConvComposerMultiline] = useState(false)
  const { statusTargetIds, hibernatingAgents } = useFleetStatusTargets(dnfFilter, frameId)
  // The chat owns its subscription-fed event buffer.
  const chatEventBufferKey = dnfFilter ? `chat:${shape.id}` : null
  const onTailWindowChange = useMemo(() => chatTailWindowHandler(chatEventBufferKey), [chatEventBufferKey])
  const liveEvents = useFleetEvents(dnfFilter, frameId, chatEventBufferKey)
  const liveEventsRef = useRef(liveEvents)
  useLayoutEffect(() => { liveEventsRef.current = liveEvents }, [liveEvents])
  // Read off the same buffer the older-page request reads its boundary from,
  // and moved by a history page that held nothing for this buffer: the
  // server's cursor stands in until the buffer moves (chatHistoryBoundary).
  const historyContinuationVersion = useSyncExternalStore(subscribeChatHistoryContinuation, chatHistoryContinuationVersion)
  const historyBoundary = useMemo(
    () => chatHistoryBoundary(chatEventBufferKey, oldestBufferedEventCursor(chatEventBufferKey)),
    [liveEvents, chatEventBufferKey, historyContinuationVersion],
  )
  // A sender or recipient the tab does not hold would show as a bare ID; fetch it.
  useEffect(() => {
    const ids: string[] = []
    if (railIdentity.id) ids.push(railIdentity.id)
    for (const ev of liveEvents) {
      if (typeof ev.from === 'string') ids.push(ev.from)
      if (Array.isArray(ev.recipients)) ids.push(...ev.recipients)
    }
    ensureFleetAgentsHeld(ids)
  }, [liveEvents, railIdentity.id])
  const tasks = useFleetTasks(frameId)
  const thinkingAgents = useFleetThinking(dnfFilter, frameId)
  const compactingAgents = useFleetCompacting(dnfFilter, frameId)
  const contextPercent = useFleetContext(dnfFilter, frameId)
  const standaloneSuggestions = useSuggestions()
  const taskChips = useMemo(() => choiceTaskChips(tasks, railIdentity.id), [tasks, railIdentity.id])
  const suggestionsAll: Suggestion[] = [...standaloneSuggestions, ...taskChips]

  // When an agent renames itself, auto-update any filter terms or explicit
  // send-list entries that used the old name.
  useEffect(() => {
    const prev = prevAgentNamesRef.current
    const curr: Record<string, string> = {}
    for (const a of agents) {
      if (a.id && a.friendly_name) curr[a.id] = a.friendly_name
    }
    const currentFilter = filterRef.current
    const currentTargets = (shape.meta as any)?.sendTargets as string[] | undefined
    const rewritten = rewriteRenamedFilterAndTargets(currentFilter, currentTargets, prev, curr)
    prevAgentNamesRef.current = curr
    if (rewritten.changed) {
      const props: Record<string, unknown> = {}
      const meta: Record<string, any> = {}
      if (rewritten.filter !== currentFilter) {
        // Rename-only: same conversation, new labels. Record the rewrite so
        // the filter-change treatment below stands down (no jump) and the
        // event buffer keeps its rows (no wipe-and-refill). The server
        // subscription still updates to the new text — that is what keeps
        // future traffic matching, the May feature itself.
        const fromKey = JSON.stringify(currentFilter)
        const toKey = JSON.stringify(rewritten.filter)
        renameRewriteKeyRef.current = toKey
        noteRenameFilterRewrite(`chat:${shape.id}`, fromKey, toKey)
        props.filter = rewritten.filter
      }
      if (rewritten.sendTargets !== currentTargets) meta.sendTargets = rewritten.sendTargets
      editor.updateShape({
        id: shape.id,
        type: shape.type,
        ...(Object.keys(props).length ? { props } : null),
        ...(Object.keys(meta).length ? { meta } : null),
      })
    }
    // Full deps: extra fires on shape edits are no-ops (the name diff decides).
  }, [agents, editor, shape.id, shape.type, (shape.meta as any)?.sendTargets])

  // Terminal card — hover to show, click to pin. Replaces the old auto-open set.
  const termCardHideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // Hover-intent: cursor must rest on a terminal card before the peek opens, so a
  // cursor merely passing through never triggers it.
  const termCardShowTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const termCardPendingIdRef = useRef<string | null>(null)

  const dismissTerminalNotification = useCallback((agentId: string) => {
    // Mark terminal events from this agent as read when dismissed, so they do
    // not re-pop on reload. Other unread chats for the recipient are untouched.
    const unreadEventIds = liveEvents
      .filter((e: any) =>
        (e._evType === 'terminal_card' || e._evType === 'terminal_attention') &&
        e.from === agentId &&
        e.read !== true && (e._dbId || e.id)
      )
      .map((e: any) => e._dbId || e.id)
    for (const eid of unreadEventIds) {
      fleetDurable('mark-event-read', { event_id: eid, agent: getHumanId() })
        .catch((e: Error) => console.warn('[fleet-chat] mark-read failed:', e.message))
    }
    setTermHoverPinned(false)
    setTermHoverVisible(false)
    pickTerminalHover(null)
  }, [liveEvents])

  // Esc interrupt: track last Esc timestamp for soft/hard distinction
  const escCountRef = useRef<number>(0)
  const interruptTempCounterRef = useRef<number>(0)
  // Set below, so the document-level Escape listener (deps []) always calls the
  // current function without re-binding.
  const runInterruptTierRef = useRef<(count: number, source: 'esc' | 'rail') => void>(() => {})
  // Track whether the user last clicked inside this fleet chat shape.
  // Voice/touch users don't focus the textarea, so activeElement-based checks fail.
  const chatActiveRef = useRef(false)
  // Per-agent escalation state: tracks Esc presses for thinking indicator display.
  // { [agentId]: { level, confirmed } } — level = optimistic (on keypress), confirmed = server ack'd
  const [escalationState, setEscalationState] = useState<Record<string, { level: number; confirmed: number }>>({})

  // Clear escalation state when an agent stops thinking
  useEffect(() => {
    setEscalationState(prev => {
      let changed = false
      const next = { ...prev }
      for (const agentId of Object.keys(next)) {
        if (!thinkingAgents.has(agentId) && !compactingAgents.has(agentId)) {
          delete next[agentId]
          changed = true
        }
      }
      return changed ? next : prev
    })
  }, [thinkingAgents, compactingAgents])
  const setEscLevel = (agentId: string, level: number) => {
    setEscalationState(prev => ({ ...prev, [agentId]: { level, confirmed: prev[agentId]?.confirmed || 0 } }))
  }
  const confirmEscLevel = (agentId: string, level: number) => {
    setEscalationState(prev => {
      const cur = prev[agentId]
      if (!cur) return prev
      return { ...prev, [agentId]: { ...cur, confirmed: Math.max(cur.confirmed, level) } }
    })
  }
  const clearEscState = (agentId: string) => {
    setEscalationState(prev => { const next = { ...prev }; delete next[agentId]; return next })
  }

  // Escape un-queues messages: messages sent before this timestamp are above the divider
  const [unqueuedAt, setUnqueuedAt] = useState(0)

  // One buffer per chat: liveEvents is the id-keyed event view for this chat's
  // buffer. Live websocket events and history loads are inputs to that buffer.
  const homeMessage = String(shape.meta?.homeMessage || '')
  const homeEvents = useReferencedChatMessage(homeMessage)
  const events = useMemo(() => {
    if (!homeEvents) return liveEvents
    const heldIds = new Set(liveEvents.map(event => String(event._dbId ?? event.id)))
    return homeEvents.length ? [...liveEvents, ...homeEvents.filter(event => !heldIds.has(String(event._dbId)))] : liveEvents
  }, [homeEvents, liveEvents])

  // Resolve a friendly name/label to fleet IDs for UI interactions such as
  // drag/drop. Chat/history/status scoping uses the maintained live-store target
  // view so roster heartbeat churn does not reopen filtered render paths.
  const resolveToFleetIds = useCallback((label: string): string[] => {
    if (label.startsWith('fleet:')) return [label]
    const matched = resolveFleetAgentLabelIds(label)
    return matched.length > 0 ? matched : [label]
  }, [])

  const resolveToFleetId = useCallback((label: string): string => {
    if (label.startsWith('fleet:')) return label
    return resolveToFleetIds(label)[0] || label
  }, [resolveToFleetIds])

  const suggestionsPending = useMemo(() => {
    if (suggestionsAll.length === 0) return EMPTY_SUGGESTIONS
    let filtered = suggestionsAll
    if (dnfFilter && dnfFilter.length > 0) {
      filtered = filtered.filter(n => {
        const targetId = suggestionTargetId(n)
        if (!targetId) return false
        return matchesFleetFilter(dnfFilter, { agent: targetId, from: targetId, to: targetId }, {
          agents,
          humanId: getHumanId(),
          humanName: getHumanName(),
        })
      })
    }
    if (filtered.length === 0) return EMPTY_SUGGESTIONS
    const seen = new Set<string>()
    const deduped = filtered.filter(n => {
      // Key on target too: the same label (e.g. "hand off") can be pending for
      // multiple agents at once, and each must stay clickable against its own target.
      const key = n.taskId ? n.id : `${suggestionDisplayGroup(n)}::${n.label}`
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
    return deduped.length === 0 ? EMPTY_SUGGESTIONS : deduped
  }, [suggestionsAll, dnfFilter, agents])

  const anchoredListRef = useRef<MessageListHandle | null>(null)
  const reportPaint = useCallback((sample: MessageListPaint) => {
    notePanelPaint(shape.id ?? 'unknown', { ...sample, lastEventId: getLastEventId(), filterKey })
  }, [filterKey, shape.id])
  const reportScrollAnomaly = useCallback((msg: string, data: Record<string, unknown>) => {
    const payload = { panelId: shape.id ?? 'unknown', ...data }
    log.metric('chat-scroll', msg, payload)
    // Until chat-scroll metrics are remotely readable, anomaly events also
    // go to the console so any Playwright/console read sees them.
    console.warn(`[chat-scroll] ${msg}`, payload)
  }, [shape.id])

  const chatLogRef = useRef<HTMLDivElement>(null)
  // chatLogEl tracks the scroller element in state so effects can attach
  // listeners as soon as the chat list mounts its scroll container.
  const [chatLogEl, setChatLogEl] = useState<HTMLDivElement | null>(null)
  const setAnchoredChatScroller = useCallback((el: HTMLDivElement | null) => {
    chatLogRef.current = el
    setChatLogEl(el)
  }, [])
  const inputRef = useRef<HTMLTextAreaElement>(null)

  // Reactive map of image asset ID → src URL (populated from tldraw store).
  // Image chips use tldraw asset IDs for persistence — assets survive page reload.
  const [imageSrcs, setImageSrcs] = useState<Map<string, string>>(() => {
    const map = new Map<string, string>()
    for (const record of editor.store.allRecords()) {
      const r = record as any
      if (r.typeName === 'asset' && r.type === 'image' && r.props?.src) {
        map.set(r.id, r.props.src)
      }
    }
    return map
  })
  useEffect(() => {
    return editor.store.listen(({ changes }) => {
      const added = Object.values(changes.added).filter((r: any) => r.typeName === 'asset' && r.type === 'image')
      if (!added.length) return
      setImageSrcs(prev => {
        const next = new Map(prev)
        for (const r of added) {
          const a = r as any
          if (a.props?.src) next.set(a.id, a.props.src)
        }
        return next
      })
    }, { source: 'all', scope: 'document' })
  }, [editor])

  const preambleMacros = useProjectPreambleMacros(doc?.projectName)

  // Per-sender preamble: each message carries metadata.preambleRef.doc (the
  // sender's preamble document). We render that message's math with that doc's
  // macros so it looks the same for everyone, regardless of what the viewer has
  // loaded. Cache macros per doc; fetch any referenced doc we haven't seen yet.
  const [macrosByDoc, setMacrosByDoc] = useState<Record<string, Record<string, string>>>({})

  // Build context and render messages
  const prefTick = usePrefTick()
  const activityAutoFoldDelay = Number(getPref('activity-auto-fold-seconds'))
  const activityAutoFoldSeconds = Number.isFinite(activityAutoFoldDelay) ? Math.max(0, activityAutoFoldDelay) : 0
  const ctxRelevantAgentIds = useMemo<Set<string> | null>(() => {
    if (!dnfFilter || dnfFilter.length === 0) return null
    const ids = new Set<string>()
    for (const event of events) addEventParticipantIds(ids, event)
    for (const id of statusTargetIds || []) ids.add(id)
    for (const id of hibernatingAgents) ids.add(id)
    for (const id of thinkingAgents.keys()) ids.add(id)
    for (const id of compactingAgents.keys()) ids.add(id)
    for (const id of contextPercent.keys()) ids.add(id)
    for (const suggestion of suggestionsPending) {
      const ownerId = suggestionOwnerId(suggestion)
      if (ownerId) ids.add(ownerId)
      const targetId = suggestionTargetId(suggestion)
      if (targetId) ids.add(targetId)
    }
    return ids
  }, [filterKey, events, statusTargetIds, hibernatingAgents, thinkingAgents, compactingAgents, contextPercent, suggestionsPending])
  const ctxAgentsRef = useRef<any[]>([])
  const ctxAgents = useMemo(() => {
    if (!ctxRelevantAgentIds) return agents
    const next = [...ctxRelevantAgentIds]
      .map(id => agentById.get(id))
      .filter(Boolean)
    const prev = ctxAgentsRef.current
    if (prev.length === next.length && prev.every((agent, idx) => agent === next[idx])) {
      return prev
    }
    ctxAgentsRef.current = next
    return next
  }, [agents, agentById, ctxRelevantAgentIds])
  const ctxAgentById = useMemo(
    () => (ctxAgents === agents ? agentById : new Map(ctxAgents.map((agent: any) => [agent.id, agent]))),
    [ctxAgents, agents, agentById],
  )
  const ctxTasks = useMemo(() => {
    if (!ctxRelevantAgentIds) return tasks
    const eventTaskIds = new Set<string>()
    for (const ev of events) {
      const tid = ev?._taskId || ev?.task_id || ev?.metadata?.taskId || ev?._toolInput?.task_id || ev?._resultTaskId
      if (typeof tid === 'string' && tid) eventTaskIds.add(tid)
    }
    return tasks.filter((task: any) =>
      ctxRelevantAgentIds.has(task.agent) ||
      ctxRelevantAgentIds.has(task.delegated_by) ||
      eventTaskIds.has(task.id)
    )
  }, [tasks, ctxRelevantAgentIds, events])
  const ctxRenderKey = useMemo(() => JSON.stringify({
    viewerIsHuman,
    agents: ctxAgents.map(agentRenderSignature),
    tasks: ctxTasks.map(taskRenderSignature),
    macros: Object.entries(preambleMacros).sort(),
    prefTick,
  }), [ctxAgents, ctxTasks, preambleMacros, prefTick, viewerIsHuman])
  const contentRenderKey = useMemo(() => JSON.stringify({
    macros: Object.entries(preambleMacros).sort(),
    prefTick,
  }), [preambleMacros, prefTick])
  const ctx = useMemo(() => makeCtx(ctxAgents, ctxTasks, preambleMacros, viewerIsHuman), [ctxRenderKey])
  const ctxRef = useRef(ctx)
  ctxRef.current = ctx
  // What a line draws from the task list, which can arrive after the line does.
  const lineTasks = useMemo(() => {
    const list = ctx.getTasks()
    return { pairs: delegationPairs(list), byId: new Map<string, any>(list.map((task: any) => [task.id, task])) }
  }, [ctx])
  const semanticOperationPageSize = Math.max(5, Number(getPref('semantic-operation-page-size')) || 40)

  const shapeContainerRef = useRef<HTMLDivElement | null>(null)

  // Incremental render cache: non-activity messages are independent and can be
  // cached by (msgKey, ctxVersion). When ctx changes (agent rename, task done),
  // bump ctxVersion to invalidate stale lines. This turns O(N) re-render on
  // every new message into O(1) for the common case of appending one message.
  const msgLineCache = useRef<Map<string, string>>(new Map())
  const activityGroupCache = useRef<Map<string, string>>(new Map())
  const prevContentRenderKeyRef = useRef(contentRenderKey)
  const capRenderCache = useCallback((cache: Map<string, string>, maxEntries: number) => {
    while (cache.size > maxEntries) {
      const first = cache.keys().next()
      if (first.done) break
      cache.delete(first.value)
    }
  }, [])
  if (prevContentRenderKeyRef.current !== contentRenderKey) {
    recordChatRenderProbe('render-cache-clear', shape.id, {
      prevLength: prevContentRenderKeyRef.current.length,
      nextLength: contentRenderKey.length,
      agentCount: ctxAgents.length,
      taskCount: ctxTasks.length,
    })
    prevContentRenderKeyRef.current = contentRenderKey
    msgLineCache.current.clear()
    activityGroupCache.current.clear()
  }

  const { chatMessages: messages, conversationalDetails, convHasRunningTool } = useMemo(() => {
    const chatSortTimer = probe.start('chat', 'chat-sort')
    const visible = visibleChatEvents(events, viewerIsHuman)
      .filter((m: any) => {
        const t = m.type
        if (!roomyFocus && !isConversational && quietDmTraffic && quietTrafficHidesEvent(m)) return false
        if (!roomyFocus && !isConversational && chatOnlyDmTraffic && chatOnlyTrafficHidesEvent(m)) return false
        return t === 'chat' || t === 'delegate' || t === 'task_done' || t === 'report' || t === 'activity' || t === 'kill-session' || t === 'interrupt' || t === 'terminal_attention' || t === 'terminal_card' || t === 'plan_approval' || t === 'timer'
      })
      .filter((m: any) => !m._timer) // skip legacy timer-expired messages (fired→_timerFired and cancelled→_timerCancelled still render)
    const sorted = sortChatMessagesChronologically(visible)

    if (isManagedSurfaceProofFixtureEnabled()) {
      sorted.push(createManagedSurfaceProofMessage(shape.id))
    }

    probe.stop(chatSortTimer, { eventCount: events.length, resultCount: sorted.length })
    const tail: any = sorted.length ? sorted[sorted.length - 1] : null
    notePanelTail(String(shape.id), {
      messageCount: sorted.length,
      eventCount: events.length,
      lastDbId: tail?._dbId ?? null,
      lastEventId: getLastEventId(),
      filterKey,
      bufferKey: chatEventBufferKey,
    })
    const reconciled = reconcileTaskAndReportCards(foldToolCompletions(projectViewResults(sorted)), {
      tasks: ctxTasks,
      agents: ctxAgents,
    })
    if (!isConversational) {
      return { chatMessages: reconciled, conversationalDetails: [] as ConversationalDetailItem[], convHasRunningTool: false }
    }
    const humanId = getHumanId()
    const { primary, details } = partitionConversationalEvents(
      reconciled,
      activeConversationalParticipantIds.size > 0 ? activeConversationalParticipantIds : null,
      humanId,
    )
    let hasRunningTool = false
    const mappedDetails: ConversationalDetailItem[] = details.map((ev: any, idx: number) => {
      const meta = typeof ev?.metadata === 'string' ? (() => { try { return JSON.parse(ev.metadata) } catch { /* ignore malformed metadata */ return null } })() : ev?.metadata
      const status = String(ev?._toolStatus || meta?.status || '').toLowerCase()
      if (ev?.type === 'activity' && status === 'started') hasRunningTool = true
      const label = String(ev?._toolName || ev?._tool || meta?.tool || (ev?._isText ? 'note' : ev?.type) || 'step')
      const rawText = String(
        ev?._text
        || ev?._toolArg
        || ev?._toolInput?.command
        || ev?._toolInput?.file_path
        || meta?.arg
        || meta?.summary
        || ev?.text
        || label,
      ).replace(/\s+/g, ' ').trim()
      const ts = ev?.timestamp ? new Date(ev.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : ''
      return {
        key: String(ev?._dbId || ev?._tempId || `${ev?.timestamp || idx}:${idx}`),
        label,
        text: rawText.slice(0, 140),
        time: ts,
      }
    })
    return { chatMessages: primary, conversationalDetails: mappedDetails, convHasRunningTool: hasRunningTool }
  }, [events, quietDmTraffic, chatOnlyDmTraffic, viewerIsHuman, ctxTasks, ctxAgents, isConversational, activeConversationalParticipantIds, roomyFocus])
  // Keep a quiet reply on screen if work resumes. Only remember answers
  // still in this chat's window, and only for this visit.
  const visit = useMemo(() => ({
    shown: new Set<number>(), repliesWithoutWork: new Set<number>(), working: new Map<string, number>(),
    lines: new Map() as ReturnType<typeof roomyConversation>['live'],
    sent: null as { id: string; height: number; event: { _tempId?: string; _dbId?: number | string } } | null,
  }), [visitKey])
  const [quietTick, checkQuiet] = useState(0)
  const working = useMemo(() => new Map([...thinkingAgents, ...compactingAgents]), [thinkingAgents, compactingAgents])
  const transcript = useMemo(() => {
    if (!roomyFocus) return null
    const ended = new Set(hibernatingAgents)
    for (const id of visit.working.keys()) if (!working.has(id)) ended.add(id)
    return roomyConversation(messages, roomyFocus, {
      reader: getHumanId(), working, ended, shown: visit.shown, repliesWithoutWork: visit.repliesWithoutWork,
      previousLines: visit.lines, now: historyNow(),
    })
  }, [messages, roomyFocus, working, hibernatingAgents, visit, quietTick])
  const chatMessages = transcript?.lines ?? messages
  // Questions agents in this chat are blocked on right now. Derived from the
  // same terminal_attention mail Compact cards, but Roomy shows the live one
  // as a plain tail row instead of a card in the transcript.
  const startupWaitClearedAtByAgent = useMemo(() => {
    const marks = new Map<string, string>()
    for (const agent of agents) {
      const clearedAt = agent?.runtime_status?.evidence?.startup_wait_cleared_at
      if (agent?.id && clearedAt) marks.set(String(agent.id), String(clearedAt))
    }
    return marks
  }, [agents])
  const sent = roomy && visit.sent
  // The filtered echo carries the send id. The receipt binds the original
  // event to its database id and drops its temporary id. Either can arrive
  // first, and the space below the question must survive both and retries.
  const sentItem = sent && chatMessages.find(m => m._tempId === sent.id
    || (sent.event._dbId != null && m._dbId === sent.event._dbId))
  const sentKey = sentItem && String(sentItem._dbId || sentItem._tempId)
  const replySpace = useMemo(() => sent && sentKey ? { key: sentKey, height: sent.height } : undefined, [sent, sentKey])
  useLayoutEffect(() => {
    visit.working = working
    visit.lines = transcript?.live ?? new Map()
    visit.repliesWithoutWork = transcript?.repliesWithoutWork ?? new Set()
    if (transcript) visit.shown = new Set(transcript.lines
      .filter(m => m._isText && !m._activity && m._dbId != null)
      .map(m => m._dbId))
  }, [visit, working, transcript])
  const revisitAt = transcript?.revisitAt
  useEffect(() => {
    if (revisitAt == null || !Number.isFinite(revisitAt)) return
    const timer = window.setTimeout(() => checkQuiet(tick => tick + 1), Math.max(0, revisitAt - historyNow()))
    return () => window.clearTimeout(timer)
  }, [revisitAt, quietTick])
  const chatMessagesRef = useRef(chatMessages)
  chatMessagesRef.current = chatMessages

  useEffect(() => {
    if (!chatLogEl) return
    return installPenCorrectionConsumer({
      element: chatLogEl,
      messages: () => chatMessagesRef.current,
      humanId: () => getHumanId(),
      send: sendMessage,
      recognize: inkShapeId => recognizeShapes(editor, [inkShapeId as TLShapeId]),
    })
  }, [chatLogEl, editor])

  // Unread-per-sender for the rail (and the quiet single static dot on the
  // Conversational top-left thread-picker icon), read from the shared chat
  // buffer only when either is active.
  const watchOtherUnread = showUnreadRail || roomy
  const frontInbox = useContext(FrontInboxContext)
  const railMe = railIdentity.name || railIdentity.id || ''
  const railEvents = useFleetEvents(
    watchOtherUnread ? unreadRailFilter(railMe) : null,
    undefined,
    watchOtherUnread ? unreadRailBufferKey(railMe) : null,
  )
  const waitingHistory = frontInbox && 'waitingHistory' in frontInbox && Array.isArray(frontInbox.waitingHistory)
    ? frontInbox.waitingHistory : undefined
  const waiting = useMemo(
    () => roomy ? roomyWaitingQuestions([...(waitingHistory ?? []), ...railEvents, ...messages], { startupWaitClearedAtByAgent }) : [],
    [roomy, waitingHistory, railEvents, messages, startupWaitClearedAtByAgent],
  )
  const waitingQuestions = useMemo(
    () => waiting.filter(question => activeConversationalParticipantIds.has(question.agentId)),
    [waiting, activeConversationalParticipantIds],
  )
  const unreadRailCounts = useMemo(() => {
    const humanId = getHumanId()
    const counts: Record<string, number> = {}
    if (!watchOtherUnread || !humanId) return counts
    if (roomy) {
      const fresh = frontInbox?.newByPartner ?? inboxThreadBuckets(railEvents, id => typeof id === 'string' ? id : null, humanId).newByPartner
      for (const sender of fresh) counts[sender] = 1
      // Waiting questions are delivered as read. They light the same dot.
      for (const question of waiting) counts[question.agentId] = 1
      return counts
    }
    for (const event of railEvents) {
      if (event.type !== 'chat' || !recipientIds(event).includes(humanId) || !isUnreadForMe(event, humanId) || !event.from) continue
      counts[event.from] = (counts[event.from] || 0) + 1
    }
    return counts
  }, [watchOtherUnread, railEvents, roomy, frontInbox?.newByPartner, waiting])

  const displayedUnreadSenderIds = useMemo(() => {
    const humanId = getHumanId()
    const ids = new Set<string>()
    if (!humanId) return ids
    for (const message of chatMessages) {
      const toMe = message.to === humanId || (Array.isArray(message.recipients) && message.recipients.includes(humanId))
      if (message.type === 'chat' && isUnreadForMe(message, humanId) && toMe && message.from) {
        ids.add(message.from)
      }
    }
    // Roomy keeps the question out of the transcript lines, but its tail row
    // is on screen here all the same, so its sender counts as displayed.
    for (const question of waitingQuestions) ids.add(question.agentId)
    return ids
  }, [chatMessages, waitingQuestions])

  useEffect(() => {
    setChatDisplayedUnreadSenders(shape.id, displayedUnreadSenderIds)
  }, [shape.id, displayedUnreadSenderIds])

  useEffect(() => () => {
    clearChatDisplayedUnreadSenders(shape.id)
  }, [shape.id])

  const sharedDisplayedUnreadSenderIds = useSyncExternalStore(
    subscribeDisplayedUnreadSenders,
    getSharedDisplayedUnreadSenders,
  )

  const effectiveDisplayedUnreadSenderIds = useMemo(() => {
    if (displayedUnreadSenderIds.size === 0) return sharedDisplayedUnreadSenderIds
    if (sharedDisplayedUnreadSenderIds.size === 0) return displayedUnreadSenderIds
    let allPresent = true
    for (const id of displayedUnreadSenderIds) {
      if (!sharedDisplayedUnreadSenderIds.has(id)) {
        allPresent = false
        break
      }
    }
    if (allPresent) return sharedDisplayedUnreadSenderIds
    const merged = new Set<string>(sharedDisplayedUnreadSenderIds)
    for (const id of displayedUnreadSenderIds) merged.add(id)
    return merged
  }, [displayedUnreadSenderIds, sharedDisplayedUnreadSenderIds])

  // The scroller is durable for the shape lifetime. A second non-null identity
  // is therefore an invariant violation rather than a routine render event.
  const mountedChatLogRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    if (!chatLogEl) return
    if (mountedChatLogRef.current && mountedChatLogRef.current !== chatLogEl) {
      log.metric('chat-scroll', 'durable chat viewport was replaced', { panelId: String(shape.id) })
    }
    mountedChatLogRef.current = chatLogEl
  }, [chatLogEl])

  // Fetch macros for any preamble doc referenced by a message we haven't cached.
  useEffect(() => {
    const needed = new Set<string>()
    chatMessages.forEach((m: any) => {
      const d = m._activity ? activityPreambleDoc(m) : m?.metadata?.preambleRef?.doc
      if (d && !(d in macrosByDoc)) needed.add(d)
    })
    if (needed.size === 0) return
    for (const d of needed) {
      fetch(`/api/projects/${encodeURIComponent(d)}/macros`)
        .then(r => r.ok ? r.json() : null)
        .then(data => setMacrosByDoc(prev => (d in prev ? prev : { ...prev, [d]: data?.macros || {} })))
        .catch(() => setMacrosByDoc(prev => (d in prev ? prev : { ...prev, [d]: {} })))
    }
  }, [chatMessages, macrosByDoc])

  // Amend events (type 'amend', metadata.amends = original id) are folded into
  // their original message as version history — they never render standalone
  // (chatMessages excludes type 'amend'). Grouped here off the full events list.
  const amendsByOrig = useMemo(() => {
    const map = new Map<number, any[]>()
    for (const e of events as any[]) {
      if (e.type !== 'amend') continue
      const orig = e.metadata?.amends
      if (orig == null) continue
      if (!map.has(orig)) map.set(orig, [])
      map.get(orig)!.push(e)
    }
    for (const list of map.values()) list.sort((a, b) => (a._dbId || 0) - (b._dbId || 0))
    return map
  }, [events])
  // Which version index the user is viewing, per original message id (default:
  // latest). The ◀▶ stepper arrows step through.
  const [amendView, setAmendView] = useState<Map<number, number>>(new Map())

  // Build per-item raw HTML array — each item is an independent renderable unit.
  // This replaces the old joined renderedHtml string and enables windowing.
  // Items tagged _queued render below the thinking indicator; _interrupt items
  // render between the indicator and the queue (they "jump the line"). The
  // status row is a real measured item so the anchored list remains the scroll
  // authority when status/suggestions change height.
  type RawItem = {
    reader?: string
    key: string; html: string; _queued?: boolean; _interrupt?: boolean; _divider?: boolean; _status?: boolean; _empty?: boolean
    turn?: boolean; afterGap?: boolean; own?: boolean; answer?: boolean; thinking?: string; waiting?: RoomyWaitingQuestion; choices?: Suggestion[]
  }
  const msgLineCacheLimit = useMemo(
    () => Math.min(20_000, Math.max(1_000, chatMessages.length + 500)),
    [chatMessages.length],
  )
  const activityGroupCacheLimit = useMemo(
    () => Math.min(5_000, Math.max(250, Math.ceil(chatMessages.length / 4) + 250)),
    [chatMessages.length],
  )
  // Live Edits summary for the open document (or the latest compare() card's
  // project on the index/inbox) so compare() badges reflect Applied / Reverted /
  // Superseded / Passage changed in place without invalidating non-compare lines.
  const compareSummaryProject = useMemo<string | null>(
    () => (doc?.projectName || latestCompareProjectInMessages(chatMessages) || null),
    [doc?.projectName, chatMessages],
  )
  const editsSummary = useEditsSummary(compareSummaryProject)

  // Short hash of the version currently shown in the viewer (accounts for
  // scrubbing to a historical version). Build cards compare against this to
  // style themselves green (you're viewing this build) vs gray (stale).
  const viewingVersion = currentDocVersion(panel, editor)
  const rawItems = useMemo(() => {
    const rawItemsT0 = probe.isEnabled('chat') ? performance.now() : 0
    // Extend ctx with thinking state so renderChatLine can apply queued styling
    // sendTargets goes in so a line can tell whether its recipients ARE this
    // panel's default target — the set whose printing is omitted.
    const renderCtx = { ...ctx, thinkingAgents, sendTargets, editsSummary }
    const thinkingKey = [...(thinkingAgents?.entries?.() ?? [])]
      .map(([id, since]: any[]) => `${id}:${since}`)
      .join('|')
    const items: RawItem[] = []
    let firstFailedIdx = -1
    let activityGroup: any[] = []
    let activityGroupHasVisible = false
    let activityGroupCount = 0
    let chatLineCount = 0
    let buildResultCount = 0
    let specialCount = 0
    function flushActivity() {
      if (activityGroup.length === 0) return
      if (!activityGroupHasVisible) {
        activityGroup = []
        activityGroupHasVisible = false
        return
      }
      const t0 = probe.isEnabled('chat') ? performance.now() : 0
      const a0: any = activityGroup[0]
      const activityPreamble = activityPreambleDoc(a0)
      const activityMacros = activityPreamble && activityPreamble in macrosByDoc
        ? macrosByDoc[activityPreamble]
        : preambleMacros
      const activityCtx = activityMacros === preambleMacros
        ? renderCtx
        : {
            ...renderCtx,
            preambleMacros: activityMacros,
            renderMarkdown: (input: string) => tldaRenderMarkdown(input, activityMacros),
          }
      const aid = a0._dbId != null ? `db${a0._dbId}` : a0._tempId ? `tmp${a0._tempId}` : `${a0.from}:${a0.timestamp}`
      const key = `activity:${aid}`
      const groupSize = activityGroup.length
      const active = a0._roomyWork === 'Working' ? transcript?.live.get(a0.from) : null
      const roomyWork = !roomy ? null : active?.label || a0._roomyWork || ''
      const cacheKey = activityGroupCacheKey(roomy ? `roomy:${!!active}:${roomyWork}:${contentRenderKey}` : contentRenderKey, activityPreamble, activityMacros, activityGroup)
      let html = activityGroupCache.current.get(cacheKey)
      const cached = html !== undefined
      if (html === undefined) {
        recordChatRenderProbe('activity-render', key, { groupSize })
        const browserRenderQueuedAtMs = Date.now()
        for (const activity of activityGroup) {
          activity._activityLatency = {
            ...(activity._activityLatency || {}),
            browserRenderQueuedAt: new Date(browserRenderQueuedAtMs).toISOString(),
            browserRenderQueuedAtMs,
          }
        }
        const card = renderActivityGroup(activityGroup, activityCtx, {
          proseFoldId: aid,
          foldReasoningOnly: activityAutoFoldSeconds > 0,
          roomyWork,
          liveWork: !!active,
        })
        html = card ? `<div class="chat-activity-inline-wrap">${card}</div>` : ''
        activityGroupCache.current.set(cacheKey, html)
        capRenderCache(activityGroupCache.current, activityGroupCacheLimit)
      } else {
        recordChatRenderProbe('activity-cache-hit', key, { groupSize })
      }
      if (html) {
        items.push({
          key,
          html,
        })
        activityGroupCount++
      }
      if (probe.isEnabled('chat')) {
        const dt = performance.now() - t0
        if (dt > 2) probe.record('chat', 'chat-render-activity-group', dt, { key, groupSize, cached })
      }
      activityGroup = []
      activityGroupHasVisible = false
    }

    // Helper: is this message queued behind a thinking agent?
    function isMessageQueued(m: any): boolean {
      const isFromUser = renderCtx.isHumanId?.(m.from)
      if (!isFromUser) return false
      const msgTs = m.timestamp ? new Date(m.timestamp).getTime() : 0
      // One event, many recipients: it is queued while ANY recipient it was
      // addressed to started thinking before it arrived.
      const queuedBehind = (m.recipients || []).some((id: string) => {
        const since = thinkingAgents?.get?.(id)
        return since && msgTs >= since
      })
      if (!queuedBehind) return false
      if (unqueuedAt && msgTs <= unqueuedAt) return false
      return true
    }

    let previousChatLineTimestamp: string | null = null
    let previousSpeaker: string | null = null
    for (let i = 0; i < chatMessages.length; i++) {
      const m = chatMessages[i]
      if (m._activity) {
        if (activityGroup.length > 0 && (
          activityGroup[0].from !== m.from ||
          activityGroup[0]._roomyWork !== m._roomyWork ||
          activityPreambleDoc(activityGroup[0]) !== activityPreambleDoc(m)
        )) flushActivity()
        activityGroup.push(m)
        activityGroupHasVisible = true
      } else if (m.metadata?.type === 'build_result') {
        flushActivity()
        buildResultCount++
        // `warnings` and `buildFiles` are on every card the server sends
        // (`unified-server.mjs`, the `build-card` branch) and neither was read
        // here, so a build that produced only warnings drew a header and
        // nothing else — the card was present and said nothing.
        const { name: projectName, hash, summary, lintFindings = [], mirrorFailed, buildFailed, buildCancelled, katexError, runtimeError, runtimeErrorKind, errors = [], warnings = [], buildFiles, lastBuildSuccess } = m.metadata
        const sourceFiles: string[] = Array.isArray(buildFiles) ? buildFiles : []
        const hasDetails = !!(summary || lintFindings.length > 0 || mirrorFailed || buildFailed || katexError || runtimeError || errors.length > 0 || warnings.length > 0 || sourceFiles.length > 0)
        const lintCount = lintFindings.length
        const lintBadge = lintCount > 0
          ? `<span class="build-result-lint-badge">${lintCount} finding${lintCount !== 1 ? 's' : ''}</span>`
          : ''
        // On the HEADER, because the header is the whole card until somebody
        // clicks it. A count that only appears once the body is open tells him
        // nothing about whether to open it.
        const warningBadge = warnings.length > 0
          ? `<span class="build-result-warning-badge">${warnings.length} warning${warnings.length !== 1 ? 's' : ''}</span>`
          : ''
        const summaryHtml = summary ? renderCtx.renderMarkdown(esc(summary)) : ''
        const lintHtml = lintFindings.map((f: any) => renderCtx.renderMarkdown(esc(f.text))).join('')
        const failureText = buildFailed || mirrorFailed || katexError || runtimeError
        const failureHtml = failureText ? `<p class="build-result-error">${esc(failureText)}</p>` : ''
        const lastGoodHtml = buildFailed
          ? `<p class="build-result-last-good">${esc(buildFailureRetentionText(lastBuildSuccess))}</p>`
          : ''
        const errorHtml = errors
          .filter((e: any) => {
            const msg = typeof e === 'string' ? e : (e?.message || String(e))
            return !failureText || msg !== failureText || e?.line != null || e?.context
          })
          .map((e: any) => {
            const loc = e?.file && e?.line != null ? `${e.file}:${e.line}: ` : e?.line != null ? `line ${e.line}: ` : ''
            const body = typeof e === 'string' ? e : (e?.message || String(e))
            const ctxText = e?.context ? `\n${e.context}` : ''
            return `<p class="build-result-error">${esc(`${loc}${body}${ctxText}`)}</p>`
          })
          .join('')
        const warningHtml = warnings.map((w: any) => `<p class="build-result-warning">${esc(w.message || String(w))}</p>`).join('')
        // What the build read, which is the answer to "is this build of the
        // thing I just changed". Absolute paths inside the project say nothing
        // a reader wants, so they go as names.
        const sourceHtml = sourceFiles.length > 0
          ? `<p class="build-result-sources">From ${sourceFiles.length} source file${sourceFiles.length !== 1 ? 's' : ''}: ` +
            `${esc(sourceFiles.map((f: string) => f.split('/').pop() || f).join(', '))}</p>`
          : ''
        const toggle = hasDetails ? `<span class="build-result-toggle">▾</span>` : ''
        // Folded, the header is the card: one summary line of the result, its
        // counts and when the build finished. It wraps rather than clipping.
        const builtAt = m.timestamp ? new Date(m.timestamp) : null
        const timeHtml = builtAt && !Number.isNaN(builtAt.getTime())
          ? `<span class="build-result-time">${esc(builtAt.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }))}</span>`
          : ''
        // Status color: red = mirror/build failed; green = the version you're
        // viewing is this build; gray = a newer build you haven't loaded (or a
        // card for a doc you're not currently viewing).
        const builtHash = String(hash || '').slice(0, 7)
        let statusCls = 'build-result-neutral'
        if (mirrorFailed || buildFailed || katexError || runtimeError || errors.length > 0) statusCls = 'build-result-failed'
        else if (!buildCancelled && projectName === doc) statusCls = (viewingVersion && viewingVersion === builtHash) ? 'build-result-current' : 'build-result-stale'
        const title = buildCancelled
          ? `Build cancelled — <strong>${esc(projectName)}</strong>`
          : buildFailed
          ? `Build failed — <strong>${esc(projectName)}</strong>`
          : katexError
          ? `Math failed to render — <strong>${esc(projectName)}</strong>`
          : runtimeError
          ? `${runtimeErrorKind === 'capability' ? 'Document capability failed' : 'Runtime error'} — <strong>${esc(projectName)}</strong>`
          : `Built <strong>${esc(projectName)}</strong>`
        // A failure opens with its reason showing. Collapsed, a failed card was
        // only "Build failed — <project>" over a hidden body, which looks like
        // an empty card; nothing marked the header as clickable.
        const openCls = statusCls === 'build-result-failed' && hasDetails ? ' build-result-expanded' : ''
        const html = `<div class="build-result-card ${statusCls}${openCls}${hasDetails ? ' fold-collapsible' : ''}">` +
          (hasDetails ? foldCollapseShell('build') : '') +
          `<div class="build-result-header">` +
          `<span class="build-result-icon">🔨</span>` +
          `<span class="build-result-title">${title}</span>` +
          lintBadge +
          warningBadge +
          timeHtml +
          toggle +
          `</div>` +
          (hasDetails
            ? `<div class="build-result-body">${failureHtml}${lastGoodHtml}${errorHtml}${warningHtml}${summaryHtml}${lintHtml}${sourceHtml}</div>`
            : '') +
          `</div>`
        items.push({ key: m._dbId || m._tempId || `${m.timestamp}:${m.from}:build`, html })
      } else if (m._evType === 'plan_approval' || m.type === 'plan_approval') {
        flushActivity()
        specialCount++
        const agentId: string = m.from || ''
        const agentObjs: any[] = renderCtx.getAgents()
        const agentObj = agentObjs.find((a: any) => a.id === agentId)
        const agentName = agentObj?.friendly_name || agentId.replace('fleet:', '')
        const planBodyHtml = renderCtx.renderMarkdown(esc(m.text || ''))
        const planResponseCls = m._planResponse === 'approved' ? ' plan-card-approved' : m._planResponse === 'supervised' ? ' plan-card-supervised' : m._planResponse === 'rejected' ? ' plan-card-rejected' : ''
        const planAgentAttrs = agentId ? ` class="agent-nick" data-agent-id="${esc(agentId)}" data-agent-name="${esc(agentName)}"${agentNameTitle(agentId, renderCtx)}` : agentNameTitle(agentId, renderCtx)
        const html = `<div class="plan-card${planResponseCls}" data-agent-id="${esc(agentId)}">` +
          `<div class="plan-card-header"><span class="plan-card-icon">📋</span>` +
          `<span class="plan-card-title">Plan from <strong${planAgentAttrs}>${esc(agentName)}</strong>${agentLaunchWarningIcon(agentId, renderCtx)}</span></div>` +
          `<div class="plan-card-body">${planBodyHtml}</div>` +
          `<div class="plan-card-actions">` +
          `<button class="plan-approve-btn" data-agent-id="${esc(agentId)}">✓ Auto</button>` +
          `<button class="plan-supervised-btn" data-agent-id="${esc(agentId)}">✓ Supervised</button>` +
          `<button class="plan-reject-btn" data-agent-id="${esc(agentId)}">✗</button>` +
          `</div></div>`
        items.push({ key: m._dbId || m._tempId || `${m.timestamp}:${m.from}:plan`, html })
      } else if (m.type === 'kill-session') {
        flushActivity()
        specialCount++
        const agentObjs: any[] = renderCtx.getAgents()
        // A kill-session addresses exactly one agent.
        const targetId = m.recipients?.[0] || ''
        const targetAgent = agentObjs.find((a: any) => a.id === targetId)
        const targetName = targetAgent?.friendly_name || targetId.replace('fleet:', '')
        // Who asked, when the server recorded it (kills from a logged-in
        // connection since 1a3a005e0). An older event names no one, and the
        // card then says nothing rather than guessing.
        const requesterId = typeof m.metadata?.requested_by === 'string' ? m.metadata.requested_by : ''
        const requesterName = requesterId
          ? (agentObjs.find((a: any) => a.id === requesterId)?.friendly_name || requesterId.replace('fleet:', ''))
          : ''
        const requesterAttrs = requesterId ? ` class="agent-nick" data-agent-id="${esc(requesterId)}" data-agent-name="${esc(requesterName)}"${agentNameTitle(requesterId, renderCtx)}` : agentNameTitle(requesterId, renderCtx)
        const targetAttrs = targetId ? ` class="agent-nick" data-agent-id="${esc(targetId)}" data-agent-name="${esc(targetName)}"${agentNameTitle(targetId, renderCtx)}` : agentNameTitle(targetId, renderCtx)
        const requesterHtml = requesterName ? ` by <strong${requesterAttrs}>${esc(requesterName)}</strong>` : ''
        const html = `<div class="kill-session-card"><span class="kill-session-icon">⚡</span><span class="kill-session-text">Session killed: <strong${targetAttrs}>${esc(targetName)}</strong>${agentLaunchWarningIcon(targetId, renderCtx)}${requesterHtml}</span></div>`
        items.push({ key: m._dbId || m._tempId || `${m.timestamp}:${m.from}:kill`, html })
      } else if (m.type === 'interrupt') {
        flushActivity()
        specialCount++
        const agentObjs: any[] = renderCtx.getAgents()
        // An interrupt addresses exactly one agent.
        const targetId = m.recipients?.[0] || ''
        const targetAgent = agentObjs.find((a: any) => a.id === targetId)
        const targetName = targetAgent?.friendly_name || targetId.replace('fleet:', '')
        const targetAttrs = targetId ? ` class="agent-nick" data-agent-id="${esc(targetId)}" data-agent-name="${esc(targetName)}"${agentNameTitle(targetId, renderCtx)}` : agentNameTitle(targetId, renderCtx)
        const html = `<div class="kill-session-card"><span class="kill-session-icon">⏸</span><span class="kill-session-text">Interrupted: <strong${targetAttrs}>${esc(targetName)}</strong>${agentLaunchWarningIcon(targetId, renderCtx)}</span></div>`
        items.push({ key: m._dbId || m._tempId || `${m.timestamp}:${m.from}:interrupt`, html })
      } else {
        flushActivity()
        // Fold amends: if this message has amend events, show the viewed
        // version's text (+ its own source, so the chip is per-version) and a
        // V{n} ◀▶ stepper. Un-amended messages render untouched.
        let renderM = m
        const amends = (m._dbId != null) ? amendsByOrig.get(m._dbId) : undefined
        if (amends && amends.length) {
          renderM = chatMessageVersion(m, amends, amendView.get(m._dbId) ?? amends.length)
        }
        // Render this message's math with the SENDER's preamble (preambleRef.doc),
        // not the viewer's. Fall back to the viewer's preamble for messages with no
        // ref, or while the referenced doc's macros are still loading.
        const senderPreambleDoc = m?.metadata?.preambleRef?.doc
        const lineMacros = (senderPreambleDoc && senderPreambleDoc in macrosByDoc)
          ? macrosByDoc[senderPreambleDoc]
          : preambleMacros
        const lineCtx = lineMacros === preambleMacros
          ? renderCtx
          : { ...renderCtx, renderMarkdown: (input: string) => tldaRenderMarkdown(input, lineMacros) }
        const itemKey = m._dbId || m._tempId || `${m.timestamp}:${m.from}`
        const participantRenderKey = JSON.stringify(
          [m.from, ...(m.recipients || []), m.agent, m.agent_id, m._agent, m._agentId]
            .filter(Boolean)
            .map((id: string) => {
              const agent = ctxAgentById.get(id)
              return agent ? [id, agentRenderSignature(agent)] : id
            }),
        )
        const instrumentedLineCtx = {
          ...lineCtx,
          previousMessageTimestamp: previousChatLineTimestamp,
          renderMarkdown: (input: string) => {
            recordChatRenderProbe('markdown-render', String(itemKey), { inputLength: input.length })
            if (input.includes('```proposal')) return tldaRenderMarkdown(input, lineMacros, true)
            return lineCtx.renderMarkdown(input)
          },
        }
        const lineTask = lineTasks.byId.get(m._taskId || m.task_id || m.metadata?.taskId || '')
        const cacheKey = [
          contentRenderKey,
          delegationDirection(renderM, lineTasks.pairs),
          lineTask ? `${lineTask.description || ''}:${String(lineTask.message || '').length}` : '',
          thinkingKey,
          sendTargetsKey,
          itemKey,
          participantRenderKey,
          renderM.text || '',
          renderM._summary || '',
          renderM._description || '',
          renderM._message || '',
          renderM._amendStepper || '',
          renderM._failed ? 'failed' : '',
          renderM._queued ? 'queued' : '',
          renderM._reviewedAction?.revision ?? '',
          renderM._reviewedAction?.digest || '',
          renderM._reviewedAction?.result?.at || '',
          renderM._promptResponse || '',
          senderPreambleDoc || '',
          lineMacros === preambleMacros ? 'viewer' : senderPreambleDoc || 'sender',
          previousChatLineTimestamp || '',
          JSON.stringify(renderM.metadata?.source || null),
          JSON.stringify(renderM.metadata?.compare || null),
          compareCardLiveStatusKey(renderM, editsSummary),
          renderM.metadata?.via || '',
          // A mark made or changed on this message redraws it.
          JSON.stringify(renderM.metadata?.chat_marks || null),
          chatLineAttachmentRenderSignature(renderM),
        ].join('::')
        let html = msgLineCache.current.get(cacheKey)
        const t0 = probe.isEnabled('chat') ? performance.now() : 0
        const cached = !!html
        if (!html) {
          recordChatRenderProbe('chat-line-render', String(itemKey), {
            type: m.type,
            evType: m._evType || '',
            textLength: String(renderM.text || '').length,
          })
          html = renderChatLine(renderM, instrumentedLineCtx)
          msgLineCache.current.set(cacheKey, html)
          capRenderCache(msgLineCache.current, msgLineCacheLimit)
        } else {
          recordChatRenderProbe('chat-line-cache-hit', String(itemKey), {
            type: m.type,
            evType: m._evType || '',
            textLength: String(renderM.text || '').length,
          })
        }
        chatLineCount++
        if (probe.isEnabled('chat')) {
          const dt = performance.now() - t0
          if (dt > 2) {
            probe.record('chat', 'chat-render-line', dt, {
              key: itemKey,
              type: m.type,
              evType: m._evType || '',
              textLength: String(renderM.text || '').length,
              cached,
            })
          }
        }
        if (html) {
          const item: RawItem = { key: itemKey, html }
          if (!hasHistoryClock && ctx.viewerIsHuman && ctx.viewerId && m.type === 'chat' &&
              m._dbId && m.from !== ctx.viewerId && recipientIds(m).includes(ctx.viewerId) &&
              isUnreadForMe(m, ctx.viewerId)) item.reader = ctx.viewerId
          if (roomy) {
            item.own = m.from === ctx.viewerId
            item.answer = !!m._isText
            const followsWork = !!chatMessages[i - 1]?._roomyWork
            item.turn = !followsWork && !!previousSpeaker && previousSpeaker !== m.from
            item.afterGap = !followsWork && !!previousChatLineTimestamp && Date.parse(renderM.timestamp) - Date.parse(previousChatLineTimestamp) >= 5 * 60_000
            previousSpeaker = m.from
          }
          if (renderM.timestamp) previousChatLineTimestamp = renderM.timestamp
          // Tag interrupt system_notices so they jump ahead of queued messages
          if (m._evType === 'system_notice' && m._isInterrupt) {
            item._interrupt = true
          }
          // Tag queued messages so they render below the thinking indicator
          if (isMessageQueued(m)) {
            item._queued = true
          }
          if (firstFailedIdx < 0 && renderM._failed && html.includes('chat-resend-btn')) {
            firstFailedIdx = items.length
          }
          items.push(item)
        }
      }
    }
    flushActivity()
    if (firstFailedIdx >= 0) {
      items.splice(firstFailedIdx, 0, {
        key: 'resend-all-failed',
        html: '<div class="chat-line from-user chat-failed-actions"><button class="chat-resend-all-btn" title="Resend all not sent messages">resend all</button></div>',
      })
    }
	    if (probe.isEnabled('chat')) {
      const dt = performance.now() - rawItemsT0
      const detail = {
        messageCount: chatMessages.length,
        itemCount: items.length,
        chatLineCount,
        activityGroupCount,
        buildResultCount,
        specialCount,
        eventCount: events.length,
      }
      probe.record('chat', 'chat-build-raw-items', dt, detail)
      probe.record('chat', 'chat-build-items', dt, detail)
    }
    return items
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chatMessages, ctx, thinkingAgents, sendTargetsKey, unqueuedAt, viewingVersion, doc, amendsByOrig, amendView, macrosByDoc, preambleMacros, msgLineCacheLimit, activityGroupCacheLimit, contentRenderKey, ctxAgentById, lineTasks, activityAutoFoldSeconds, editsSummary, roomy, transcript])

  // Per-item post-processing: applies chip replacement, URL linkification, and
  // doc-link resolution to a single item's HTML. Called by ChatMessageRow only
  // for visible items, so the cost scales with the viewport not the message count.
  const postProcess = useCallback((html: string): string => {
    html = autoDereferenceChatHtml(html, { agents: getAgents(), skills: skillNames, getNickClass: ctxRef.current.getNickClass })
    // Turn «type:label» reference tokens into chips — only in non-code regions
    // and not when immediately preceded by a quote character (quoted = literal).
    html = transformNonCode(html, (text) => text.replace(/(?<!["'])«(.+?)»/g, (_match, inner) => {
      const token = `«${inner}»`
      const colonIdx = inner.indexOf(':')
      const typePrefix = colonIdx >= 0 ? inner.slice(0, colonIdx) : ''
      const display = (colonIdx >= 0 ? inner.slice(colonIdx + 1) : inner).replace(/#[^#»]+$/, '')
      if (typePrefix === 'msg' || typePrefix === 'activity' || typePrefix === 'tool') {
        return token.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      }
      if (typePrefix === 'bullet') {
        // Bullet cards are rendered server-side in chat-render.mjs using metadata.
        // If a «bullet:ID» token reaches here, the metadata was missing — show as plain text.
        return `<span class="bullet-card-fallback">[bullet ref]</span>`
      }
      const shapeIdMatch = inner.match(/#(shape:[^»]+)$/)
      const embeddedShapeId = shapeIdMatch?.[1]
      let ref: any = undefined
      if (embeddedShapeId) {
        const mainEditor = (window as any).__tldraw_editor__
        const srcShape = (editor.getShape(embeddedShapeId as any) || mainEditor?.getShape(embeddedShapeId as any)) as any
        if (srcShape) {
          const highlightId = srcShape.props?.highlightId
          const highlight = highlightId ? (editor.getShape(highlightId as any) || mainEditor?.getShape(highlightId as any)) as any : null
          const refShape = highlight || srcShape
          const shapeEditor = mainEditor?.getShape(refShape.id) ? mainEditor : editor
          const refBounds = shapeEditor.getShapePageBounds(refShape.id)
          const meta = (highlight?.meta || srcShape.meta) as any
          const srcLineArr: any[] = meta?.sourceLines || []
          const anchoredSrcLines = srcLineArr.filter((sl: any) => sl?.anchored !== false && Number.isFinite(Number(sl?.line)))
          const hlSrcLines = anchoredSrcLines.filter((sl: any) => sl.highlighted)
          const firstSrcLine = hlSrcLines.length > 0 ? hlSrcLines[0] : anchoredSrcLines[0]
          const anchor = meta?.sourceAnchor  // fallback for old shapes
          const anchoredAnchor = anchor?.anchored !== false && Number.isFinite(Number(anchor?.line)) ? anchor : null
          ref = {
            type: typePrefix || 'annotation',
            label: display,
            content: srcShape.props?.text || meta?.highlightText || '',
            color: srcShape.props?.color || meta?.glowColor,
            canvasBounds: refBounds ? { x: refBounds.x, y: refBounds.y, w: refBounds.w, h: refBounds.h } : undefined,
            shapeId: embeddedShapeId,
            highlightShapeId: highlight?.id,
            screenshotRef: refBounds ? `tlda-screenshot:page:page:${refBounds.x.toFixed(0)},${refBounds.y.toFixed(0)},${refBounds.w.toFixed(0)},${refBounds.h.toFixed(0)}` : undefined,
            file: firstSrcLine?.file || anchoredAnchor?.file,
            lineno: firstSrcLine?.line || anchoredAnchor?.line,
          }
        }
      }
      const displayEsc = display.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      const content = ref?.content || chipContentStore.get(token) || ''
      const contentEsc = content.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      const isAnnotation = ref?.type === 'annotation' || ref?.type === 'highlight'
      const isImage = typePrefix === 'img'
      if (isImage) {
        const uid = inner.split('#')[1] || ''
        const src = imageSrcs.get('asset:' + uid) || content
        if (src) {
          const nameEsc = display.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
          return `<img src="${src}" alt="${nameEsc}" style="display:block;width:75%;max-width:100%;border-radius:4px;margin:4px 0;" />`
        }
        return `<span class="ref-chip ref-chip-image">${displayEsc}</span>`
      }
      const preview = !isAnnotation && content ? `<span class="ref-chip-preview">${contentEsc}</span>` : ''
      const colorDot = isAnnotation && ref?.color ? `<span class="ref-chip-dot" style="background:${ref.color}"></span>` : ''
      const locBadge = isAnnotation && ref?.file
        ? `<span class="ref-chip-loc">${ref.file.split('/').pop()}${ref.lineno ? ':' + ref.lineno : ''}</span>` : ''
      const boundsAttr = ref?.canvasBounds
        ? ` data-bounds="${ref.canvasBounds.x},${ref.canvasBounds.y},${ref.canvasBounds.w},${ref.canvasBounds.h}"` : ''
      const shapeAttr = ref?.shapeId ? ` data-shape-ref="${ref.shapeId}"` : ''
      const highlightAttr = isAnnotation && ref?.highlightShapeId ? ` data-highlight-ref="${ref.highlightShapeId}"` : ''
      const screenshotAttr = ref?.screenshotRef ? ` data-screenshot-ref="${ref.screenshotRef}"` : ''
      const cls = isAnnotation ? 'ref-chip ref-chip-annotation' : 'ref-chip'
      const tokenAttr = ` data-token="${token.replace(/"/g, '&quot;')}"`
      return `<span class="${cls}"${tokenAttr}${boundsAttr}${shapeAttr}${highlightAttr}${screenshotAttr}>${colorDot}${displayEsc}${locBadge}${preview}</span>`
    }))
    // Process [->ref] arrow links BEFORE auto-detection (linkifyDocRefs)
    // so that [->Theorem 3.2] is consumed before "Theorem 3.2" gets auto-linked
    if (doc && Object.keys(labelRegions).length > 0) {
      // Raw \ref/\eqref/\cref commands first — convert to their compiled form
      // so the inner label isn't double-processed by the passes below.
      html = linkifyRefCommands(html, labelRegions, theoremMap)
      html = linkifyAtRefs(html, labelRegions)
      html = linkifyArrowRefs(html, labelRegions)
      html = linkifyLabelRefs(html, labelRegions)
    }
    if (doc) html = linkifyDocRefs(html)
    return html
  }, [doc, labelRegions, theoremMap, imageSrcs, editor, skillNames, agents.length])

  // Mark the queue divider position inline — the last non-queued item before
  // the first queued item gets _divider: true. Status/suggestions stay in the
  // measured list as the trailing row instead of a flex footer below the scroller.
  // The empty-state text is the leading row when there are no rendered items,
  // gated on message state only: thinking/compacting/hibernating/suggestion
  // sets are live and flap, so gating the text on them flashed it on every
  // thinking burst (the flicker). As a row the text stacks with the status row
  // in layout instead of painting over it — no overlap and no toggle.
  const allItems = useMemo(() => {
    const items = [...rawItems]
    if (rawItems.length === 0) {
      items.unshift({ key: ANCHORED_EMPTY_ITEM_KEY, html: '', _empty: true })
    }
    let firstQueuedIdx = -1
    for (let i = 0; i < items.length; i++) {
      if (items[i]._queued) { firstQueuedIdx = i; break }
    }
    if (firstQueuedIdx > 0) {
      items[firstQueuedIdx - 1] = { ...items[firstQueuedIdx - 1], _divider: true }
    }
    if (!roomy) {
      items.push({ key: ANCHORED_STATUS_ITEM_KEY, html: '', _status: true })
    } else {
      // A choice travels with its question. Standalone actions have no
      // parent and stay available until resolved.
      const lastQuestion = suggestionsPending.length ? items.map(item => item.own).lastIndexOf(true) : -1
      for (const chip of suggestionsPending) {
        const parent = chip.messageId == null ? items.length - 1 : items.findIndex(item => String(item.key) === String(chip.messageId))
        if (parent < 0 || parent < lastQuestion) continue
        const item = items[parent]
        items[parent] = { ...item, choices: [...(item.choices || []), chip] }
      }
      const waitingIds = new Set(waitingQuestions.map(question => question.agentId))
      for (const id of transcript?.thinking || []) {
        if (statusTargetIds && !statusTargetIds.has(id)) continue
        // Waiting is the truer word for an agent stopped at its own question.
        if (waitingIds.has(id)) continue
        items.push({ key: 'thinking:' + id, html: '', thinking: id })
      }
      // A question nothing can proceed without stays below everything, new
      // messages included, until it is answered from wherever.
      for (const question of waitingQuestions) {
        items.push({ key: `waiting:${question.agentId}:${question.key}`, html: '', waiting: question })
      }
    }
    return items
  }, [rawItems, roomy, suggestionsPending, transcript, statusTargetIds, waitingQuestions])
  const rawActivityItemKeys = useMemo(
    () => rawItems
      .filter(item => String(item.key).startsWith('activity:'))
      .map(item => String(item.key)),
    [rawItems],
  )
  const previousActivityRenderStateRef = useRef('')
  useEffect(() => {
    const logEl = chatLogEl
    if (!logEl) return
    const mountedActivityCards = logEl.querySelectorAll('.chat-activity-card, [data-activity-card]').length
    const mountedItemKeys = Array.from(logEl.querySelectorAll<HTMLElement>('[data-chat-item-key]'))
      .map(el => el.dataset.chatItemKey || '')
      .filter(Boolean)
    const state = JSON.stringify({
      rawActivityItems: rawActivityItemKeys.length,
      mountedActivityCards,
      mountedItemKeys,
    })
    if (state === previousActivityRenderStateRef.current) return
    previousActivityRenderStateRef.current = state
    log.metric('chat-activity-render', 'activity render state changed', {
      panelId: String(shape.id),
      filterKey,
      bufferKey: chatEventBufferKey,
      messageCount: chatMessages.length,
      itemCount: allItems.length,
      rawActivityItems: rawActivityItemKeys.length,
      rawActivityItemKeys: rawActivityItemKeys.slice(-12),
      mountedActivityCards,
      mountedItemKeys: mountedItemKeys.slice(-20),
      lastEventId: getLastEventId(),
    })
  }, [allItems.length, chatEventBufferKey, chatLogEl, chatMessages.length, filterKey, rawActivityItemKeys, shape.id])
  // Anchored scroll — only mount DOM nodes for visible messages.
  // An annotation chip shows its place in the viewer. The eye before it and a
  // click on its words ask for the same thing; the click keeps it open.
  const showAnnotationChip = useCallback((chip: HTMLElement, pinned: boolean) => {
    const boundsStr = chip.dataset.bounds
    if (!boundsStr) return
    const [x, y, w, h] = boundsStr.split(',').map(Number)
    if (![x, y, w, h].every(n => isFinite(n))) return
    const dotEl = chip.querySelector('.ref-chip-dot') as HTMLElement | null
    const shapeIds = [chip.dataset.shapeRef, chip.dataset.highlightRef].filter((id): id is string => !!id)
    // Anchor viewer to the chip element, not the cursor
    const chipRect = chip.getBoundingClientRect()
    dispatchManagedAnnotationViewerRequest({
      surfaceKey: `${shape.id}:annotation:${chip.dataset.shapeRef || chip.dataset.highlightRef || boundsStr}`,
      bounds: { x, y, w, h },
      shapeIds,
      label: chip.textContent?.trim() || 'Annotation',
      color: dotEl?.style.background || undefined,
      chipRect: { left: chipRect.left, top: chipRect.top, right: chipRect.right, bottom: chipRect.bottom, width: chipRect.width, height: chipRect.height },
      owner: currentManagedSurfaceOwner(),
      source: `${shape.id}:annotation-chip`,
      viewport: managedViewportSize(),
      ...(pinned ? { pinned: true } : {}),
    })
  }, [shape.id])

  // The interaction-mode glyph on an agent's chat name is that agent's mode
  // control: a tap opens a picker of the three glyphs, and a choice posts the
  // agent's new mode. The rest of the name can focus an existing chat.
  const [modePicker, setModePicker] = useState<null | {
    agentId: string
    mode: string
    left: number
    top: number
    pending: boolean
    error: string | null
  }>(null)
  const openAgentMode = useCallback((agentId: string, glyph: HTMLElement) => {
    const rect = glyph.getBoundingClientRect()
    // Opening is idempotent: the tap and the browser's follow-up click both land here.
    setModePicker({
      agentId,
      mode: glyph.dataset.mode || '',
      left: rect.left,
      top: rect.bottom + 2,
      pending: false,
      error: null,
    })
  }, [])

  // A theorem, page or label recognized in the text of a message.
  const followRecognizedReference = useCallback((target: HTMLElement): boolean => {
    if (!doc) return false

    const refType = target.dataset.refType

    let resolved: ResolvedRef | null = null

    if (refType === 'label') {
      // Label-based ref — page/y are in data attributes
      const page = parseInt(target.dataset.refPage || '')
      const yTop = parseFloat(target.dataset.refYTop || '')
      if (!isNaN(page)) {
        resolved = { page, pdfY: !isNaN(yTop) ? yTop : undefined }
      }
    } else if (refResolver) {
      const refValue = target.dataset.refValue || ''
      const envType = target.dataset.envType
      const ref: DocRef = { type: refType as DocRef['type'], value: refValue, text: target.textContent || '', envType }
      resolved = refResolver(ref)
    }

    if (!resolved) return false

    const canvasPos = refToCanvas(resolved, doc.pages, PDF_HEIGHT)
    if (!canvasPos) return false

    // Update docview shape directly if one exists
    const mainEd = (window as any).__tldraw_editor__ || editor
    const lbl = target.dataset.refLabel || resolved.label || ''
    const region = labelRegions[lbl]
    const top = resolved.pdfY ?? (region?.page === resolved.page ? region.yTop : 0)
    const bottom = resolved.pdfYBottom ?? (region?.page === resolved.page ? region.yBottom : top + 200)
    if (updateReferenceDocviews(mainEd, {
      label: lbl, page: resolved.page, yTop: top,
      yBottom: bottom, title: target.textContent || lbl || `p.${resolved.page}`,
    }) === 0) beginJump(mainEd).centerOnPoint(canvasPos, { animation: { duration: 300 } })
    return true
  }, [doc, refResolver, labelRegions, editor])

  const messageLinks = useMemo(() => ({
    showAnnotation: (chip: HTMLElement) => showAnnotationChip(chip, true),
    openAgentMode,
    showReference: followRecognizedReference,
    ...links,
  }), [links, openAgentMode, followRecognizedReference, showAnnotationChip])
  const { followChatLink, handleDocLinkClick } = useChatMessageLinks(shape.id, shapeContainerRef, messageLinks)
  // The drag handlers stay attached while a document loads or changes.
  const followChatLinkRef = useRef(followChatLink)
  followChatLinkRef.current = followChatLink

  const inputAreaRef = useRef<HTMLDivElement>(null)
  const terminalTopRef = useRef<HTMLDivElement>(null)
  const dragClearTimerRef = useRef<number | null>(null)
  const [dragLozenges, setDragLozenges] = useState<Array<'image' | 'file'> | null>(null)
  const [composerUploads, setComposerUploads] = useState<Array<{ id: number; label: string; error?: string }>>([])
  const composerUploadId = useRef(0)
  const clearComposerUploadFailures = useCallback(() => {
    setComposerUploads(current => current.filter(upload => !upload.error))
  }, [])
  useEffect(clearComposerUploadFailures, [filterKey, clearComposerUploadFailures])
  const uploadComposerEntries = useCallback(async (
    source: Promise<{ entries: { file: File; path: string }[]; isFlat: boolean }>,
    label: string,
  ) => {
    const id = ++composerUploadId.current
    const uploadDraftKey = chatDraftKey(shape.id, sendTargetsRef.current)
    setComposerUploads(current => [...current, { id, label }])
    try {
      const { entries, isFlat } = await source
      if (!entries.length) throw new Error('No readable files were provided')
      const links = await uploadEntriesAsChatLinks(entries, isFlat)
      const ta = inputRef.current as HTMLTextAreaElement | null
      if (links.length && JSON.stringify(filterRef.current) !== filterKey) {
        // The panel has moved on to somebody else; the picture was for this one.
        const draft = getComposerDraft(uploadDraftKey)
        saveComposerDraft(uploadDraftKey, `${draft}${draft ? '\n' : ''}${links.join('\n')}`)
      } else if (links.length && ta) insertAttachmentIntoTextarea(ta, links.join('\n'))
      setComposerUploads(current => current.filter(upload => upload.id !== id))
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      if (JSON.stringify(filterRef.current) !== filterKey) {
        setComposerUploads(current => current.filter(upload => upload.id !== id))
        return
      }
      setComposerUploads(current => current.filter(upload => !upload.error).map(upload => upload.id === id ? { ...upload, error: reason } : upload))
    }
  }, [filterKey, shape.id])
  const [shapeDropActive, setShapeDropActive] = useState(false)
  const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    const logEl = chatLogEl
    if (!logEl) return
    let chipHoverSeq = 0
    let chipHoverAbort: AbortController | null = null
    const referenceHoverSelector = '.ref-chip[data-token], .apply-ref[data-token], .file-line-ref[data-file], .md-file-card[data-path], .ref-chip-doc[data-path]'
    // A reference owns its label, even when that label contains a link; a
    // plain link previews only outside references.
    const chipPreviewSelector = `${referenceHoverSelector}, a[href]`
    function chipPreviews(link: HTMLElement) {
      if (link.matches(referenceHoverSelector)) return true
      if (link.parentElement?.closest('.doc-link, .ref-chip, .apply-ref') || link.matches('.ref-chip, .apply-ref, .compare-card__open')) return false
      const href = link.getAttribute('href') || ''
      if (!href || href === '#') return false
      try { return /^https?:$/.test(new URL(href, window.location.href).protocol) } catch { return false }
    }
    // The eye before a link is its preview trigger (src/previewEye.ts). Its
    // words are not: resting on them previews nothing.
    const eyeLinkSelector = `.doc-link:not(.doc-link-unresolved), ${chipPreviewSelector}, .ref-chip[data-bounds]`
    const eyeLinkAccepted = (link: HTMLElement) => link.matches('.doc-link, .ref-chip[data-bounds]') || chipPreviews(link)

    function onMouseOver(target: HTMLElement) {
      if (!doc) return
      if (target.classList.contains('doc-link-unresolved')) return

      if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current)
      hoverTimerRef.current = setTimeout(() => {
        const refType = target.dataset.refType

        let resolved: ResolvedRef | null = null

        if (refType === 'label') {
          const page = parseInt(target.dataset.refPage || '')
          const yTop = parseFloat(target.dataset.refYTop || '')
          if (!isNaN(page)) {
            resolved = { page, pdfY: !isNaN(yTop) ? yTop : undefined }
          }
        } else if (refResolver) {
          const refValue = target.dataset.refValue || ''
          const envType = target.dataset.envType
          const ref: DocRef = { type: refType as DocRef['type'], value: refValue, text: target.textContent || '', envType }
          resolved = refResolver(ref)
        }
        if (!resolved) return

        previewPaperPlace({ link: target, place: resolved, pages: doc.pages, from: shape.id })
	      }, 800)
    }

    function onMouseOut(e: MouseEvent) {
      const target = e.target as HTMLElement
      if (!target.closest('.screenshot-inline')) return
	      const related = e.relatedTarget as HTMLElement | null
	      if (related?.closest('.annotation-viewer')) return
	      if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current)
	      dispatchManagedAnnotationViewerHide()
	    }

    function onDocLinkEyeOut(related: Element | null) {
      if (related?.closest('.annotation-viewer')) return false
      if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current)
      dispatchManagedAnnotationViewerHide()
    }

    // Chip hover — show popover for msg/activity/tool reference chips. The
    // apply-line's proposal ref (.apply-ref) opts into this same machinery via a
    // data-token, so we don't maintain a second hover handler.
    function mountChipPreview(popover: HTMLDivElement, paperAnchor?: DOMRect) {
      popover.addEventListener('mouseleave', () => popover.remove())
      popover.style.boxSizing = 'border-box'
      const viewportWidth = window.innerWidth - 16
      popover.style.maxWidth = `${Math.max(0, paperAnchor ? viewportWidth : Math.min(w, viewportWidth))}px`
      document.body.appendChild(popover)
      let bounds = popover.getBoundingClientRect()
      if (paperAnchor && bounds.top < 8) {
        const above = paperAnchor.top - 12
        const below = window.innerHeight - paperAnchor.bottom - 12
        if (below > above) {
          popover.style.bottom = 'auto'
          popover.style.top = `${paperAnchor.bottom + 4}px`
        }
        popover.style.maxHeight = `${Math.max(0, Math.min(bounds.height, Math.max(above, below)))}px`
        bounds = popover.getBoundingClientRect()
      }
      if (bounds.right > window.innerWidth - 8 || bounds.left < 8) {
        popover.style.left = `${Math.max(8, window.innerWidth - bounds.width - 8)}px`
      }
      if (bounds.top < 8) {
        popover.style.bottom = 'auto'
        popover.style.top = '8px'
        popover.style.maxHeight = `${Math.max(0, Math.min(200, window.innerHeight - 16))}px`
      }
    }

    async function onChipOver(chip: HTMLElement, eye: HTMLElement, trigger: 'hover' | 'click') {
      if (dragCoordinator.isActive || hasActiveFleetPill()) return
      if (!chipPreviews(chip)) return
      // Don't handle annotation chips here (they use AnnotationViewer)
      if (chip.classList.contains('ref-chip-annotation')) return
      const hoverSeq = ++chipHoverSeq
      chipHoverAbort?.abort()
      const controller = new AbortController()
      chipHoverAbort = controller
      document.querySelector('.chip-hover-popover')?.remove()
      // Resting on the eye waits, to avoid accidental triggers; a click or a
      // tap opens at once.
      await new Promise(r => setTimeout(r, eyeOpenDelayMs(trigger, 500)))
      if (hoverSeq !== chipHoverSeq) return
      if (dragCoordinator.isActive || hasActiveFleetPill()) return
      prefetchChatDocument(chip)
      // The message the chip is in, read before anything is awaited.
      const chipRow = chip.closest('[data-msg-id]') as HTMLElement | null
      const msgId = chipRow?.dataset.msgId || ''
      const chipIndex = chipRow ? Array.from(chipRow.querySelectorAll(chipPreviewSelector)).indexOf(chip) : -1
      // A row is drawn again while its chip is open: a person's own message to
      // an agent turns queued and back as that agent starts and stops thinking
      // (chat-render.mjs isQueued). The chip is then the same chip in the new
      // row, at the same place, with the same markup.
      const liveChip = (): HTMLElement | null => {
        if (chip.isConnected) return chip
        if (!/^\d+$/.test(msgId) || chipIndex < 0) return null
        const again = logEl?.querySelector(`[data-msg-id="${msgId}"]`)?.querySelectorAll<HTMLElement>(chipPreviewSelector)[chipIndex]
        return again && again.outerHTML === chip.outerHTML ? again : null
      }
      const chipBox = () => (liveChip() || chip).getBoundingClientRect()
      const liveEye = () => {
        const sibling = liveChip()?.previousElementSibling as HTMLElement | null | undefined
        return sibling?.classList.contains('tlda-preview-eye') ? sibling : eye
      }
      // Still wanted until the eye's leave or dismissal path (onChipOut) moves
      // the sequence on. Not `:hover`: a tap on the eye sets no hover on a
      // touch screen, since the eye cancels the press the mouse events come from.
      const stillHovered = () => hoverSeq === chipHoverSeq && !!liveChip()
      const showPopover = (content: string | HTMLImageElement) => {
        const popover = document.createElement('div')
        popover.className = 'chip-hover-popover fleet-chat-shape'
        const paper = typeof content !== 'string'
        if (paper) {
          popover.classList.add('paper-item-preview')
          popover.appendChild(content)
        } else {
          popover.innerHTML = content
        }
        const chipRect = chipBox()
        Object.assign(popover.style, { position: 'fixed', left: `${chipRect.left}px`,
          bottom: `${window.innerHeight - chipRect.top + 4}px`, zIndex: '10000' })
        mountChipPreview(popover, paper ? chipRect : undefined)
      }
      const showLoaded = async (load: Promise<string>) => {
        const html = await load
        if (html && stillHovered()) showPopover(html)
      }
      const ref = chip.dataset
      const markdown = notePreviewChipSource(chip)
      if (markdown) {
        const mainEditor = (window as Window & { __tldraw_editor__?: Editor }).__tldraw_editor__ || editor
        const content = await markdownChipViewerContent(mainEditor, chip, markdown, {
          projectName: doc?.projectName || '', sourceShapeId: shape.id, eventId: Number(ref.fileEvent || msgId) || null,
          base: window.location.href, signal: controller.signal,
        })
        if (!content || !stillHovered() || controller.signal.aborted) return
        dispatchManagedAnnotationViewerRequest({
          ...content, label: chip.textContent?.trim() || markdown.path, chipRect: chipBox(),
          owner: currentManagedSurfaceOwner(), source: `${shape.id}:markdown-chip`, viewport: managedViewportSize(),
        })
        liveEye().addEventListener('mouseleave', hideSlideUnlessIntoViewer, { once: true })
        return
      }
      if (ref.taskRef) return showLoaded(loadTaskReferencePreview(ref.taskRef, getAgents()))
      if (ref.canonicalRangeRef) {
        const range = parseCanonicalEventRangeReference(ref.canonicalRangeRef)
        if (range) return showLoaded(loadRangeReferencePreview(range, ctxRef.current))
      }
      if (ref.commitRef) return showLoaded(loadCommitReferencePreview(ref.commitRef))
      if (ref.fileRef || chip.classList.contains('file-line-ref') || chip.classList.contains('md-file-card')) {
        const file = ref.fileRef ? parseFileReference(ref.fileRef)
          : chip.classList.contains('file-line-ref') ? { path: ref.file || '', line: Number(ref.line) || null, endLine: Number(ref.endLine) || null }
          : { path: ref.path || '', line: null, endLine: null }
        return showLoaded(loadFileReferencePreview({ eventId: Number(ref.fileEvent || msgId) || null, ...file }))
      }
      if (ref.canvasPlaceRef) {
        const place = ref.canvasPlaceRef
        const [slide, frame] = place.startsWith('slide-num:') ? place.slice('slide-num:'.length).split(':') : []
        const href = place.startsWith('anchor:')
          ? resolveCanvasPlaceHref('anchor', place.slice('anchor:'.length))
          : resolveCanvasPlaceHref('slide-num', slide, Number(frame) || null)
        if (href && await showAnySlidePreview(href, chipBox(), `${shape.id}:canvas-place`, stillHovered)) {
          liveEye().addEventListener('mouseleave', hideSlideUnlessIntoViewer, { once: true })
          return
        }
        if (stillHovered()) {
          showPopover(`<div class="reference-preview-unavailable">${href
            ? `${esc(href)} could not be shown.`
            : `No document open on this canvas has ${esc(chip.textContent || place)}.`}</div>`)
        }
        return
      }
      // A place link (shared/doc-place.mjs). Its behaviour follows its data,
      // not its look: a slide, or a line of a deck, shows its slide (live
      // from the canvas when its deck is there, from its own page otherwise),
      // and a heading of any other page shows that section; anything else
      // says whether the document is there.
      // The address alone decides: a relative route, this origin's absolute
      // URL and the app route all name the same place.
      const linkHref = chip.getAttribute('href') || ''
      if (chip.tagName === 'A' && !chip.hasAttribute('data-token')
        && slidePreviewTarget(linkHref, window.location.href)) {
        const opened = await showAnySlidePreview(chip.getAttribute('href') || '', chipBox(), `${shape.id}:slide-link`,
          stillHovered)
        if (opened) {
          liveEye().addEventListener('mouseleave', hideSlideUnlessIntoViewer, { once: true })
          return
        }
        if (!stillHovered()) return
      }
      const projectLink = chip.tagName === 'A' && !chip.hasAttribute('data-token') ? projectLinkTarget(linkHref, window.location.href) : null
      if (projectLink?.item) {
        const { project, item, target } = projectLink
        const href = paperItemHref({ project, label: item, target })
        const content = project === doc?.projectName
          ? paperItemViewerContent((window as TldrawEditorWindow).__tldraw_editor__ || editor, item, target)
          : {
              surfaceKey: `paper-item:${href}`, label: chip.textContent?.trim() || item,
              bounds: { x: 0, y: 0, w: 650, h: 450 }, frame: { mode: 'paper' as const, href },
            }
        if (content) {
          if (!stillHovered()) return
          dispatchManagedAnnotationViewerRequest({
            ...content, chipRect: chipBox(), owner: currentManagedSurfaceOwner(),
            source: `${shape.id}:paper-item`, viewport: managedViewportSize(),
          })
          liveEye().addEventListener('mouseleave', hideSlideUnlessIntoViewer, { once: true })
          return
        }
        const { name, image } = await loadPaperItemPreview({ ...projectLink, item: projectLink.item }, chip.textContent?.trim() || '', controller.signal)
        if (stillHovered()) showPopover(image || `<div class="chat-line">${esc(name)}</div>`)
        return
      }
      if (projectLink) return showLoaded(loadProjectLinkPreview(projectLink))
      if (chip.dataset.docUrl) {
        const href = chip.getAttribute('href') || chip.dataset.docUrl
        const result = await loadDocumentLinkPreview(href, window.location.href)
        if (!stillHovered()) return
        chip.dataset.linkState = result.state
        const popover = document.createElement('div')
        popover.className = 'chip-hover-popover fleet-chat-shape'
        popover.innerHTML = result.html
        const chipRect = chipBox()
        Object.assign(popover.style, { position: 'fixed', left: `${chipRect.left}px`,
          bottom: `${window.innerHeight - chipRect.top + 4}px`, zIndex: '10000' })
        mountChipPreview(popover)
        return
      }
      if (chip.tagName === 'A' && !chip.hasAttribute('data-token')) {
        const html = renderLinkDestinationPreview(chip.getAttribute('href') || '', window.location.href)
        if (!html) return
        const popover = document.createElement('div')
        popover.className = 'chip-hover-popover fleet-chat-shape'
        popover.innerHTML = html
        const chipRect = chipBox()
        Object.assign(popover.style, { position: 'fixed', left: `${chipRect.left}px`,
          bottom: `${window.innerHeight - chipRect.top + 4}px`, zIndex: '10000' })
        mountChipPreview(popover)
        return
      }
      const token = chip.getAttribute('data-token') || ''
      const hoverEvents = liveEventsRef.current
      const canonicalEvent = parseCanonicalEventReference(chip.dataset.canonicalEventRef || token)
      const canonicalSearch = parseCanonicalSearchReference(token)
      if (canonicalEvent || canonicalSearch) {
        const rendered = await loadReferencePreview(canonicalEvent, canonicalSearch, hoverEvents, ctxRef.current)
        if (!stillHovered()) return
        const popover = document.createElement('div')
        popover.className = 'chip-hover-popover fleet-chat-shape'
        popover.innerHTML = rendered
        const chipRect = chipBox()
        popover.style.position = 'fixed'
        popover.style.left = `${chipRect.left}px`
        popover.style.bottom = `${window.innerHeight - chipRect.top + 4}px`
        popover.style.zIndex = '10000'
        popover.style.maxWidth = `${w}px`
        mountChipPreview(popover)
        return
      }
      const refId = token.replace(/^«/, '').replace(/»$/, '').split('#')[1]
      if (!refId) return
      // Proposal ref (apply line): the full diff is on the propose card already in
      // the chat DOM, stamped with data-proposal-id. Clone it into the standard
      // chip-hover popover — the proposal store itself is in-process in the MCP
      // server, not reachable from the browser, so there's nothing to fetch.
      if (refId.startsWith('proposal:')) {
        const pid = refId.slice('proposal:'.length)
        if (!logEl) return
        const card = logEl.querySelector(`.edit-diff-wrap[data-proposal-id="${pid}"]`) as HTMLElement | null
        if (!card) return
        const popover = document.createElement('div')
        popover.className = 'chip-hover-popover fleet-chat-shape'
        popover.innerHTML = `<div class="chat-activity-inline-wrap">${card.outerHTML}</div>`
        const chipRect = chipBox()
        popover.style.position = 'fixed'
        popover.style.left = `${chipRect.left}px`
        popover.style.bottom = `${window.innerHeight - chipRect.top + 4}px`
        popover.style.zIndex = '10000'
        popover.style.maxWidth = `${w}px`
        mountChipPreview(popover)
        return
      }
      // Find matching event by timestamp embedded in the refId
      // New format: msg:<dbId> or activity:<dbId> or activity:<dbId>:line<N>
      // Legacy format: msg:fleet:skip:2026-04-18T... or activity:fleet:xxx:ISO
      const chipType = refId.match(/^(msg|activity|tool)/)?.[1] || ''
      if (!chipType) return
      const lineMatch = refId.match(/:line(\d+)$/)
      const highlightLine = lineMatch ? lineMatch[1] : null
      const refBody = refId.replace(/^(msg|activity|tool):/, '').replace(/:line\d+$/, '')
      // Legacy timestamp references can only be resolved in the loaded events.
      const matchEvent = hoverEvents.find(ev => {
        const isActivity = !!ev._activity
        if (chipType === 'activity' && !isActivity) return false
        if (chipType === 'msg' && isActivity) return false
        if (ev._dbId?.toString() === refBody) return true
        const tsPart = refBody.replace(/^fleet:[^:]+:/, '')
        if (ev.timestamp === tsPart) return true
        return false
      })
      // Render the event as chat HTML
      const popover = document.createElement('div')
      popover.className = 'chip-hover-popover fleet-chat-shape'
      let rendered: string
      const messageId = chipType === 'msg' ? (Number(refBody) || matchEvent?._dbId) : null
      if (messageId) {
        rendered = await loadReferencePreview({ id: messageId, canonical: `#${messageId}` }, null, hoverEvents, ctxRef.current)
        if (!stillHovered()) return
      } else if (!matchEvent) {
        rendered = '<div class="reference-preview-unavailable">Reference unavailable in loaded messages.</div>'
      } else if (matchEvent._activity && ctxRef.current) {
        const matchIdx = hoverEvents.indexOf(matchEvent)
        const agentId = matchEvent.from
        let start = matchIdx
        while (start > 0 && hoverEvents[start - 1]._activity && hoverEvents[start - 1].from === agentId) start--
        let end = matchIdx
        while (end < hoverEvents.length - 1 && hoverEvents[end + 1]._activity && hoverEvents[end + 1].from === agentId) end++
        const group = hoverEvents.slice(start, end + 1)
        const { renderActivityGroup } = await import('../fleet/activity-render.mjs')
        if (hoverSeq !== chipHoverSeq) return
        rendered = referenceTimeHtml(matchEvent) + `<div class="chat-activity-inline-wrap">${renderActivityGroup(group.length > 0 ? group : [matchEvent], ctxRef.current)}</div>`
      } else {
        rendered = renderReferencePreview(matchEvent, ctxRef.current)
      }
      popover.innerHTML = rendered

      const chipRect = chipBox()
      popover.style.position = 'fixed'
      popover.style.left = `${chipRect.left}px`
      popover.style.bottom = `${window.innerHeight - chipRect.top + 4}px`
      popover.style.zIndex = '10000'
      popover.style.maxWidth = `${w}px`
      mountChipPreview(popover)

      // Scroll to and highlight the specific tool line
      if (highlightLine) {
        const targetLine = popover.querySelector(`.tool-line[data-line="${highlightLine}"]`) as HTMLElement
        if (targetLine) {
          targetLine.style.background = 'rgba(147, 112, 219, 0.2)'
          targetLine.style.borderRadius = '3px'
          targetLine.scrollIntoView({ block: 'center' })
        }
      }
    }

    function onChipOut(chip: HTMLElement, _eye: HTMLElement, related: Element | null, dismiss: boolean) {
      forgetPrefetchedChatDocument(chip)
      ++chipHoverSeq
      chipHoverAbort?.abort()
      if (related?.closest('.chip-hover-popover')) return false
      // Dismissed: gone now, whatever a phone still counts as hovered.
      if (dismiss) {
        document.querySelector('.chip-hover-popover')?.remove()
        // Its preview may be in the viewer, which leaves a press on another eye to us.
        if (!related?.closest('.annotation-viewer')) dispatchManagedAnnotationViewerHide()
        return
      }
      const leaveSeq = chipHoverSeq
      setTimeout(() => {
        if (leaveSeq === chipHoverSeq && !document.querySelector('.chip-hover-popover:hover')) {
          document.querySelector('.chip-hover-popover')?.remove()
        }
      }, 200)
    }

    insertPreviewEyes(logEl, eyeLinkSelector, eyeLinkAccepted)
    const eyeObserver = new MutationObserver(records => {
      for (const record of records) {
        for (const node of Array.from(record.addedNodes)) {
          if (node instanceof Element) insertPreviewEyes(node, eyeLinkSelector, eyeLinkAccepted)
        }
      }
    })
    eyeObserver.observe(logEl, { childList: true, subtree: true })
    const unbindDocLinkEyes = bindPreviewEyes(logEl, '.doc-link', {
      open: link => onMouseOver(link),
      close: (_link, _eye, related) => onDocLinkEyeOut(related),
    })
    const unbindChipEyes = bindPreviewEyes(logEl, chipPreviewSelector, {
      open: (chip, eye, trigger) => { void onChipOver(chip, eye, trigger) },
      close: onChipOut,
    })
    logEl.addEventListener('mouseout', onMouseOut)
    return () => {
      ++chipHoverSeq
      chipHoverAbort?.abort()
      eyeObserver.disconnect()
      unbindDocLinkEyes()
      unbindChipEyes()
      logEl.removeEventListener('mouseout', onMouseOut)
      if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current)
      document.querySelector('.chip-hover-popover')?.remove()
    }
  }, [chatLogEl, doc, refResolver, w, shape.id, editor])

  // Native capture handles files and image drops on controls over the textarea,
  // before tldraw can create a canvas image or bookmark. A file only
  // ATTACHES when dropped over the input field; over the rest of the shape it's
  // swallowed (does nothing). While dragging over the field, ghost lozenges
  // preview the incoming attachment(s). Files upload to the fleet server and are
  // referenced by stable URL.
  useEffect(() => {
    const el = shapeContainerRef.current
    if (!el) return

    // True when the pointer is over the input field's drop zone.
    function overInput(e: DragEvent) {
      const r = inputAreaRef.current?.getBoundingClientRect()
      if (!r) return false
      return e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom
    }

    function clearDrag() {
      if (dragClearTimerRef.current) { clearTimeout(dragClearTimerRef.current); dragClearTimerRef.current = null }
      setDragLozenges(null)
    }

    function onDragOver(e: DragEvent) {
      const dataTransfer = e.dataTransfer
      if (!dataTransfer) return
      if (!dataTransferHasFiles(dataTransfer)) {
        // Payload text is protected until drop. These formats may carry an
        // image; inspect the actual payload before claiming the drop below.
        const types = [...dataTransfer.types]
        if (overInput(e) && types.some(type => type === 'text/html' || type === 'text/uri-list')) {
          e.preventDefault()
          e.stopPropagation()
          dataTransfer.dropEffect = 'copy'
        }
        return
      }
      e.preventDefault()
      e.stopPropagation()
      if (overInput(e)) {
        dataTransfer.dropEffect = 'copy'
        // dataTransfer.items is only readable inside the event — snapshot the
        // per-file kind (image vs other) now so we can render ghost lozenges.
        const kinds = [...(dataTransfer.items || [])]
          .filter(it => it.kind === 'file')
          .map(it => (it.type.startsWith('image/') ? 'image' : 'file') as 'image' | 'file')
        setDragLozenges(kinds.length ? kinds : ['file'])
        if (dragClearTimerRef.current) clearTimeout(dragClearTimerRef.current)
        dragClearTimerRef.current = window.setTimeout(clearDrag, 250)
      } else {
        dataTransfer.dropEffect = 'none'
        clearDrag()
      }
    }

    async function onDrop(e: DragEvent) {
      const dataTransfer = e.dataTransfer
      if (!dataTransfer) return
      const hasFiles = dataTransferHasFiles(dataTransfer)
      const wasOverInput = overInput(e)
      const image = !hasFiles && wasOverInput ? composerDropContent(dataTransfer) : null
      if (!hasFiles && !image?.imageUrl) return
      e.preventDefault()
      e.stopPropagation()
      clearDrag()
      // Only the input field accepts the drop; elsewhere on the shape, swallow it.
      if (!wasOverInput) return

      if (hasFiles) {
        const label = [...dataTransfer.files].map(file => file.name).join(', ') || 'files'
        await uploadComposerEntries(dataTransferEntries(dataTransfer), label)
      } else if (image?.imageUrl?.startsWith('data:image/')) {
        await uploadComposerEntries(dataImageEntries(image.imageUrl), 'image')
      } else if (image?.imageUrl && inputRef.current) {
        insertAttachmentIntoTextarea(inputRef.current, image.text)
      }
    }

    el.addEventListener('dragover', onDragOver, true)
    el.addEventListener('drop', onDrop, true)
    el.addEventListener('dragleave', clearDrag, true)
    return () => {
      el.removeEventListener('dragover', onDragOver, true)
      el.removeEventListener('drop', onDrop, true)
      el.removeEventListener('dragleave', clearDrag, true)
      if (dragClearTimerRef.current) clearTimeout(dragClearTimerRef.current)
    }
  }, [shape.id, editor, uploadComposerEntries])

  useEffect(() => {
    const element = inputAreaRef.current
    if (!element) return
    return registerWMDropTarget<{ commit: (chatId: string) => void }>(element, {
      accepts: (payload: WMDropPayload): payload is WMDropPayload<{ commit: (chatId: string) => void }> =>
        payload.kind === 'chat-composer-item',
      preview: () => setShapeDropActive(true),
      leave: () => setShapeDropActive(false),
      drop: (payload) => payload.data.commit(shape.id),
    })
  }, [shape.id])

  // Hover events on annotation ref-chips → dispatch to AnnotationViewer
  const annotationHoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => {
    const logEl = chatLogEl
    if (!logEl) return

    // Annotation chips AND any ref-chip with bounds data (doc region refs),
    // from the eye before the chip (src/previewEye.ts).
    function onAnnotationOver(chip: HTMLElement) {
      if (annotationHoverTimerRef.current) clearTimeout(annotationHoverTimerRef.current)
      annotationHoverTimerRef.current = setTimeout(() => showAnnotationChip(chip, false), 500)
    }

    function onAnnotationOut(related: Element | null) {
      // Check if moving into the viewer itself
	      if (related?.closest('.annotation-viewer')) return false
	      if (annotationHoverTimerRef.current) clearTimeout(annotationHoverTimerRef.current)
	      dispatchManagedAnnotationViewerHide()
	    }

    const unbindAnnotationEyes = bindPreviewEyes(logEl, '.ref-chip[data-bounds]', {
      open: chip => onAnnotationOver(chip),
      close: (_chip, _eye, related) => onAnnotationOut(related),
    })
    return () => {
      unbindAnnotationEyes()
      if (annotationHoverTimerRef.current) clearTimeout(annotationHoverTimerRef.current)
    }
  }, [chatLogEl, showAnnotationChip])

  const agentHover = useFleetAgentHoverActions()
  const chatSpawnModels = useChatSpawnModels()
  const chatSpawnModelsRef = useRef(chatSpawnModels)
  useEffect(() => {
    chatSpawnModelsRef.current = chatSpawnModels
  }, [chatSpawnModels])
  const agentByIdRef = useRef(agentById)
  useEffect(() => {
    agentByIdRef.current = agentById
  }, [agentById])

  // Hover an agent's name in chat (header or inline prose) → show unified FleetAgentHoverCard.
  useEffect(() => {
    const logEl = chatLogEl
    if (!logEl) return
    function onNickOver(e: MouseEvent) {
      // Native tldraw pill translation does not use dragCoordinator. Both drag
      // paths suppress the name hover that would otherwise cover the filter UI.
      if (dragCoordinator.isActive || hasActiveFleetPill()) return
      if ((e.target as HTMLElement | null)?.closest?.('.agent-mode-glyph')) return
      const nick = (e.target as HTMLElement | null)?.closest?.('.agent-nick[data-agent-id]') as HTMLElement | null
      if (!nick) return
      const related = e.relatedTarget instanceof Node ? e.relatedTarget : null
      if (related && nick.contains(related)) return
      const agentId = nick.dataset.agentId
      if (!agentId) return
      const knownAgent = agentByIdRef.current.get(agentId)
      agentHover.schedule(nick, {
        agentId,
        agentName: agentHover.extractNickLabel(nick) || agentId,
        nowName: nick.dataset.agentNow || null,
        agent: knownAgent || null,
        agentMetadata: knownAgent?.metadata || null,
        spawnModels: chatSpawnModelsRef.current,
      })
    }
    function onNickOut(e: MouseEvent) {
      const nick = (e.target as HTMLElement | null)?.closest?.('.agent-nick[data-agent-id]') as HTMLElement | null
      if (!nick) return
      const related = e.relatedTarget instanceof HTMLElement ? e.relatedTarget : null
      if (related && nick.contains(related)) return
      if (related?.closest('.fleet-skill-hover-pane, .fleet-agent-task-hover-popover')) return
      agentHover.scheduleHide()
    }
    logEl.addEventListener('mouseover', onNickOver)
    logEl.addEventListener('mouseout', onNickOut)
    return () => {
      logEl.removeEventListener('mouseover', onNickOver)
      logEl.removeEventListener('mouseout', onNickOut)
    }
  }, [chatLogEl, agentHover])

  useEffect(() => {
    if (!modePicker) return
    function onOutside(e: PointerEvent) {
      const target = e.target as HTMLElement | null
      if (target?.closest?.('.agent-mode-picker, .agent-mode-glyph')) return
      setModePicker(null)
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') setModePicker(null)
    }
    // The picker is fixed where the glyph was; a pan or scroll moves the glyph.
    const close = () => setModePicker(null)
    document.addEventListener('pointerdown', onOutside, true)
    document.addEventListener('keydown', onKey, true)
    document.addEventListener('wheel', close, { capture: true, passive: true })
    return () => {
      document.removeEventListener('pointerdown', onOutside, true)
      document.removeEventListener('keydown', onKey, true)
      document.removeEventListener('wheel', close, true)
    }
  }, [modePicker])
  const chooseAgentMode = useCallback((agentId: string, mode: string) => {
    setModePicker(current => current && { ...current, pending: true, error: null })
    postAgentInteractionMode(agentId, mode, {
      setBy: railIdentity.name || railIdentity.id || 'ui',
      apiBase: FLEET_API,
    })
      .then(() => setModePicker(null))
      .catch((err: any) => setModePicker(current => current && {
        ...current,
        pending: false,
        error: `Mode not changed: ${err?.message || err}`,
      }))
  }, [railIdentity.name, railIdentity.id])

  // Live countdown ticker: timer-countdown lines render a frozen number, so each
  // second we recompute remaining from data-timer-until and update the text in
  // place. Pure DOM — doesn't fight the dangerouslySetInnerHTML items. Terminal
  // states (cancelled/fired) arrive via event-update and re-render the item.
  const silenceTickers = useSyncExternalStore(subscribePref, () => focusSilencesTickers(getReadabilityProfile().focus))
  const runTickersRef = useRef<(() => void) | null>(null)
  useEffect(() => {
    const logEl = chatLogEl
    if (!logEl) return
    const tick = () => {
      const nowMs = historyNow()
      const bodyFocus = typeof document !== 'undefined' ? document.body.dataset.focus : undefined
      const isQuiet = silenceTickers || bodyFocus === 'discussion-thinking' || bodyFocus === 'discussion'
      const nodes = logEl.querySelectorAll<HTMLElement>('.chat-timer-countdown[data-timer-until], .lc-task-schedule[data-timer-until]')
      for (const node of nodes) {
        const until = node.getAttribute('data-timer-until')
        const span = node.querySelector<HTMLElement>('.ticker-countdown')
        if (!until || !span) continue
        const untilMs = new Date(until).getTime()
        setTickerText(span, timerCountdownLabel(untilMs, { quiet: isQuiet, nowMs }))
      }
      // ScheduleWakeup cards: recompute "in Xm Ys" each second under Everything;
      // under narrower Focus tiers hold a calm static "scheduled" until fireAt elapses.
      const schedNodes = logEl.querySelectorAll<HTMLElement>('.tool-pretty-schedule[data-fire-at]')
      for (const node of schedNodes) {
        const fireAt = parseInt(node.getAttribute('data-fire-at') || '0', 10)
        const span = node.querySelector<HTMLElement>('.schedule-time')
        if (!fireAt || !span) continue
        setTickerText(span, scheduleTimeLabel(fireAt, { quiet: isQuiet, nowMs }))
      }
      // In-flight waiting badges and poll-waiting rows: a live status rather
      // than a log entry. Silence the 1Hz elapsed ticker under narrower Focus tiers.
      const waitNodes = logEl.querySelectorAll<HTMLElement>('[data-waiting-since]')
      for (const node of waitNodes) {
        const since = parseInt(node.getAttribute('data-waiting-since') || '0', 10)
        const span = node.querySelector<HTMLElement>('.waiting-elapsed')
        if (!since || !span) continue
        if (isQuiet) {
          if (node.classList.contains('tool-waiting-badge') && node.firstChild?.nodeType === 3) {
            if (node.firstChild.nodeValue !== 'waiting') node.firstChild.nodeValue = 'waiting'
          }
          setTickerText(span, '')
        } else {
          if (node.classList.contains('tool-waiting-badge') && node.firstChild?.nodeType === 3) {
            if (node.firstChild.nodeValue !== 'waiting · ') node.firstChild.nodeValue = 'waiting · '
          }
          setTickerText(span, waitingElapsedLabel(since, nowMs))
        }
      }
    }
    runTickersRef.current = tick
    tick()
    const id = setInterval(tick, 1000)
    return () => {
      clearInterval(id)
      if (runTickersRef.current === tick) runTickersRef.current = null
    }
  }, [chatLogEl, silenceTickers])

  // Apply Focus ticker suppression before paint whenever rows mount/update
  // so new schedule/waiting cards never flash a 1Hz countdown when silenced.
  useLayoutEffect(() => {
    runTickersRef.current?.()
  }, [allItems, silenceTickers])

  // Hover events on bullet cards → dispatch to AnnotationViewer
  const bulletHoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => {
    const logEl = chatLogEl
    if (!logEl) return

    function onBulletOver(e: MouseEvent) {
      const card = (e.target as HTMLElement).closest('.bullet-card') as HTMLElement | null
      if (!card) return
      if (bulletHoverTimerRef.current) clearTimeout(bulletHoverTimerRef.current)
      bulletHoverTimerRef.current = setTimeout(() => {
        const shapeId = card.dataset.shapeId
        if (!shapeId) return
        const mainEd = (window as any).__tldraw_editor__ || editor
        const noteShape = mainEd.getShape(shapeId as any)
        if (!noteShape) return
        const bounds = mainEd.getShapePageBounds(noteShape.id)
        if (!bounds) return
	        const chipRect = card.getBoundingClientRect()
	        const label = card.querySelector('.bullet-card-source')?.textContent?.trim() || 'Note'
	        const bulletIdx = parseInt(card.dataset.bulletIdx || '', 10)
	        dispatchManagedAnnotationViewerRequest({
	          surfaceKey: `${shape.id}:bullet:${shapeId}:${isNaN(bulletIdx) ? 'all' : bulletIdx}`,
	          bounds: { x: bounds.x, y: bounds.y, w: bounds.w, h: bounds.h },
	          shapeIds: [shapeId],
	          label,
	          chipRect: { left: chipRect.left, top: chipRect.top, right: chipRect.right, bottom: chipRect.bottom, width: chipRect.width, height: chipRect.height },
	          useFullBounds: true,
	          bulletIdx: isNaN(bulletIdx) ? undefined : bulletIdx,
	          owner: currentManagedSurfaceOwner(),
	          source: `${shape.id}:bullet-card`,
	          viewport: managedViewportSize(),
	        })
	      }, 500)
    }

    function onBulletOut(e: MouseEvent) {
      const target = e.target as HTMLElement
      if (!target.closest('.bullet-card')) return
	      const related = e.relatedTarget as HTMLElement | null
	      if (related?.closest('.annotation-viewer')) return
	      if (bulletHoverTimerRef.current) clearTimeout(bulletHoverTimerRef.current)
	      dispatchManagedAnnotationViewerHide()
	    }

    logEl.addEventListener('mouseover', onBulletOver)
    logEl.addEventListener('mouseout', onBulletOut)
    return () => {
      logEl.removeEventListener('mouseover', onBulletOver)
      logEl.removeEventListener('mouseout', onBulletOut)
      if (bulletHoverTimerRef.current) clearTimeout(bulletHoverTimerRef.current)
    }
  }, [chatLogEl, editor, shape.id])

  // Reader mode is the only scroll-intent state. Content/layout never changes it.
  const userScrolledUpRef = useRef(false)
  const viewportAnchorRef = useRef<{ key: string; top: number } | null>(null)
  // True while a finger-driven scroll is in flight: from touchdown through the
  // momentum glide that follows the release, until the scroller goes quiet.
  const touchScrollActiveRef = useRef(false)
  // A scrollTop delta is not evidence of reader intent: the invisible native
  // scroller supplies physics, while the anchored list owns reader position.
  const explicitScrollInputRef = useRef(false)
  const explicitScrollInputTimerRef = useRef(0)
  const followInvariantTimerRef = useRef(0)
  const goToTailRunRef = useRef(0)
  // Telemetry for the go-to-tail loop: which runs fight his hand. The loop
  // pins to the tail every frame while alive, so a scroll gesture landing
  // inside a run gets re-yanked until the loop ends. Each run logs one
  // summary line; the first fight event in a run logs immediately so a
  // superseded run still leaves a trace. Behavior-neutral by construction —
  // these refs are write/record only, never read for control flow.
  const goToTailActiveRef = useRef<{
    run: number
    reason: string
    panelId: string
    filterKey: string | null
    startedAtTail: boolean
    frames: number
    fightEvents: number
    fightPeakPx: number
  } | null>(null)
  const panelPointerIdsRef = useRef<Set<number>>(new Set())
  const deferredGeometryReconcileRef = useRef(false)
  const [atBottom, setAtBottom] = useState(true)
  const [showRoomyArrow, setShowRoomyArrow] = useState(false)
  useEffect(() => {
    if (!roomy || atBottom) {
      setShowRoomyArrow(false)
      return
    }
    const timer = window.setTimeout(() => setShowRoomyArrow(true), 200)
    return () => window.clearTimeout(timer)
  }, [roomy, atBottom])
  const [termHoverVisible, setTermHoverVisible] = useState(false)
  const [termHoverPinned, setTermHoverPinned] = useState(false)
  // An explicit pick — an icon click or hover, a transcript terminal card, or
  // /terminal — names an agent this panel's filter need not name, so it is
  // recorded together with the filter it was made under. termHoverAgentId is
  // derived from it further down and falls back to the filter's own terminal
  // target, which is what makes the hover follow the filter instead of holding
  // whoever happened to be picked first.
  const [termHoverPick, setTermHoverPick] = useState<{ agentId: string; filterKey: string; overChat?: boolean } | null>(null)
  // The transcript listeners are attached once per chatLogEl, so they read the
  // live filter key from a ref rather than a closure that would go stale.
  const filterKeyRef = useRef(filterKey)
  filterKeyRef.current = filterKey
  const pickTerminalHover = useCallback((agentId: string | null) => {
    setTermHoverPick(agentId ? { agentId, filterKey: filterKeyRef.current } : null)
  }, [])
  // Which agent the hover is currently PINNED to, readable from the delegated
  // transcript click listener. That listener is attached once per chatLogEl, so
  // it cannot read termHoverPinned/termHoverAgentId from its closure without
  // going stale — the card code it replaces used a functional setState for the
  // same reason.
  const termHoverPinnedIdRef = useRef<string | null>(null)
  const [composerDraftVersion, setComposerDraftVersion] = useState(0)
  const flushDeferredGeometry = useCallback(() => {
    if (isReaderInputInFlight({
      touchScrollActive: touchScrollActiveRef.current,
      explicitScrollInput: explicitScrollInputRef.current,
      pointerHeldInPanel: panelPointerIdsRef.current.size > 0,
    })) return
    deferredGeometryReconcileRef.current = false
  }, [])

  useEffect(() => {
    const el = chatLogEl
    if (!el) return
    const active = panelPointerIdsRef.current
    const flushDeferred = flushDeferredGeometry
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target
      const panel = shapeContainerRef.current ?? el
      if (target instanceof Node && panel.contains(target)) active.add(e.pointerId)
    }
    const onPointerDone = (e: PointerEvent) => {
      if (!active.delete(e.pointerId)) return
      flushDeferred()
    }
    const onPointerMove = (e: PointerEvent) => {
      if (e.buttons !== 0 || !active.delete(e.pointerId)) return
      flushDeferred()
    }
    const clearAll = () => {
      if (active.size === 0) return
      active.clear()
      flushDeferred()
    }
    el.addEventListener('pointerdown', onPointerDown, { capture: true })
    document.addEventListener('pointermove', onPointerMove, { capture: true })
    document.addEventListener('pointerup', onPointerDone, { capture: true })
    document.addEventListener('pointercancel', onPointerDone, { capture: true })
    window.addEventListener('blur', clearAll)
    window.addEventListener('pagehide', clearAll)
    return () => {
      el.removeEventListener('pointerdown', onPointerDown, { capture: true })
      document.removeEventListener('pointermove', onPointerMove, { capture: true })
      document.removeEventListener('pointerup', onPointerDone, { capture: true })
      document.removeEventListener('pointercancel', onPointerDone, { capture: true })
      window.removeEventListener('blur', clearAll)
      window.removeEventListener('pagehide', clearAll)
      active.clear()
      deferredGeometryReconcileRef.current = false
    }
  }, [chatLogEl, flushDeferredGeometry])

  const termHideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // This panel's composer text survives any shape recreation, and stays with
  // whom it was written to. See composerDraftStore.
  const composerDraftKey = chatDraftKey(shape.id, sendTargets)
  useEffect(() => watchRejectedOutboxChats(composerDraftKey), [composerDraftKey, railIdentity.id])
  // Who the box sends to can also change within one conversation: the agent was
  // renamed, the agents list arrived, or the send target was picked by hand.
  const composerDraftHeldRef = useRef({ filterKey, untargeted: sendTargets.length === 0 })
  const composerDraftFollows = composerDraftHeldRef.current.untargeted
    || composerDraftHeldRef.current.filterKey === filterKey || renameRewriteKeyRef.current === filterKey
  useEffect(() => { composerDraftHeldRef.current = { filterKey, untargeted: sendTargets.length === 0 } }, [filterKey, sendTargets])
  // What was cleared can be put back in this panel, whomever it points at.
  const composerClearedKey = `chat:${shape.id}`
  const composerVoiceTargetSnapshotRef = useRef<(() => VoiceTargetHandle) | null>(null)
  const imageFileInputRef = useRef<HTMLInputElement | null>(null)
  const termAutoPinnedRef = useRef(false)
  const lastAttentionTsRef = useRef<string | null>(null)
  // Tracks which chat rows have been expanded (by item key) so the state
  // survives dangerouslySetInnerHTML re-renders.
  const expandedRowsRef = useRef<Set<string>>(new Set())
  const onAtBottomChange = useCallback((next: boolean) => {
    if (!next) forgetDueActivityCards(expandedRowsRef.current, activityAutoFoldSeconds)
    setAtBottom(next)
  }, [activityAutoFoldSeconds])
  useEffect(() => {
    setFleetEventsLiveTailPinned(shape.id, !userScrolledUpRef.current, chatEventBufferKey)
    return () => clearFleetEventsLiveTailPinned(shape.id, chatEventBufferKey)
  }, [shape.id, chatEventBufferKey])

  const goToTail = useCallback((reason: 'open' | 'filter-change' | 'jump-button', detail?: { filterKey?: string }) => {
    // The list restores its saved anchor as messages arrive. An automatic
    // tail jump must yield even when it was scheduled before the restore.
    const preserveScroll = () => reason !== 'jump-button' && anchoredListRef.current?.shouldPreserveScroll()
    if (preserveScroll()) return
    const prev = goToTailActiveRef.current
    if (prev) {
      // A new run supersedes the old one mid-flight; the old step aborts
      // silently at its next frame check. If it fought his hand, leave the
      // trace here — it will never reach its own end.
      goToTailActiveRef.current = null
      if (prev.fightEvents > 0) {
        log.metric('chat-scroll', 'go-to-tail run', {
          panelId: String(shape.id),
          reason: prev.reason,
          filterKey: prev.filterKey,
          outcome: 'superseded',
          frames: prev.frames,
          fightEvents: prev.fightEvents,
          fightPeakPx: Math.round(prev.fightPeakPx),
          startedAtTail: prev.startedAtTail,
        })
      }
    }
    const run = ++goToTailRunRef.current
    userScrolledUpRef.current = false
    viewportAnchorRef.current = null
    setFleetEventsLiveTailPinned(shape.id, true, chatEventBufferKey)
    // MessageList already jumped once in its resetKey layout effect. The new
    // run number cancels any older jump. Leave subsequent frames to the list
    // so a drag during measurement stays where the reader left it.
    if (reason === 'filter-change') return
    goToTailActiveRef.current = {
      run,
      reason,
      panelId: String(shape.id),
      filterKey: detail?.filterKey ?? null,
      startedAtTail: anchoredListRef.current?.isAtTail() ?? false,
      frames: 0,
      fightEvents: 0,
      fightPeakPx: 0,
    }
    let frame = 0
    let stableBottomFrames = 0
    let lastHeight = -1

    const endRun = (outcome: 'stable' | 'timeout', extra?: Record<string, unknown>) => {
      const active = goToTailActiveRef.current
      if (active && active.run === run) goToTailActiveRef.current = null
      log.metric('chat-scroll', 'go-to-tail run', {
        panelId: String(shape.id),
        reason,
        filterKey: active?.filterKey ?? detail?.filterKey ?? null,
        outcome,
        frames: frame,
        fightEvents: active?.fightEvents ?? 0,
        fightPeakPx: Math.round(active?.fightPeakPx ?? 0),
        startedAtTail: active?.startedAtTail ?? false,
        ...extra,
      })
    }

    const step = () => {
      if (goToTailRunRef.current !== run) return
      if (preserveScroll()) {
        goToTailActiveRef.current = null
        return
      }

      try {
        anchoredListRef.current?.scrollToTail()
      } catch (e) {
        log.metric('chat-scroll', 'go-to-tail scrollToTail failed', {
          panelId: String(shape.id), reason, e: String(e),
        })
        return
      }

      requestAnimationFrame(() => {
        if (goToTailRunRef.current !== run) return
        const el = chatLogRef.current
        const height = el?.scrollHeight ?? -1
        const modelAtTail = anchoredListRef.current?.isAtTail() ?? false
        stableBottomFrames = modelAtTail && height === lastHeight ? stableBottomFrames + 1 : 0
        lastHeight = height

        const active = goToTailActiveRef.current
        if (active && active.run === run) active.frames = frame + 1

        if (stableBottomFrames >= 1) {
          endRun('stable', { modelAtTail, height })
          return
        }

        frame += 1
        if (frame < 12) {
          requestAnimationFrame(step)
        } else {
          log.metric('chat-scroll', 'go-to-tail stopped before stable true bottom', {
            panelId: String(shape.id),
            reason,
            modelAtTail,
            height,
            fightEvents: active?.fightEvents ?? 0,
            fightPeakPx: Math.round(active?.fightPeakPx ?? 0),
          })
          endRun('timeout', { modelAtTail, height })
        }
      })
    }

    requestAnimationFrame(step)
  }, [shape.id, chatEventBufferKey])

  const scrollToBottom = useCallback(() => {
    goToTail('jump-button')
  }, [goToTail])

  useEffect(() => {
    const el = chatLogEl
    if (!el) return
    const handleAnchoredScroll = () => {
      // Fight detection for the go-to-tail loop above. The loop's own writes
      // land exactly on ANCHORED_SENSOR_MID (recenter); anything else moving
      // the native scroller mid-run is his hand or its momentum, and the
      // loop's next frame will re-yank it. Record-only.
      const active = goToTailActiveRef.current
      if (active && Math.abs(el.scrollTop - ANCHORED_SENSOR_MID) > 1) {
        active.fightEvents += 1
        active.fightPeakPx = Math.max(active.fightPeakPx, Math.abs(el.scrollTop - ANCHORED_SENSOR_MID))
        if (active.fightEvents === 1) {
          log.metric('chat-scroll', 'go-to-tail fight', {
            panelId: active.panelId,
            reason: active.reason,
            run: active.run,
            frame: active.frames,
          })
        }
      }
      explicitScrollInputRef.current = true
      if (explicitScrollInputTimerRef.current) clearTimeout(explicitScrollInputTimerRef.current)
      explicitScrollInputTimerRef.current = window.setTimeout(() => {
        explicitScrollInputTimerRef.current = 0
        explicitScrollInputRef.current = false
        flushDeferredGeometry()
      }, 250)
    }
    el.addEventListener('scroll', handleAnchoredScroll, { passive: true })
    return () => {
      el.removeEventListener('scroll', handleAnchoredScroll)
      if (explicitScrollInputTimerRef.current) clearTimeout(explicitScrollInputTimerRef.current)
      if (followInvariantTimerRef.current) clearTimeout(followInvariantTimerRef.current)
      explicitScrollInputTimerRef.current = 0
      followInvariantTimerRef.current = 0
      explicitScrollInputRef.current = false
      touchScrollActiveRef.current = false
    }
  }, [chatLogEl, flushDeferredGeometry])

  // A committed filter change is a new conversation view and starts following —
  // unless it is the rename effect's own rewrite coming through, in which
  // case the conversation is unchanged and the view must not move.
  const firstFilterRunRef = useRef(true)
  useEffect(() => {
    // Both a reference panel and a peeled mini chat open at the cited message.
    const first = firstFilterRunRef.current
    firstFilterRunRef.current = false
    if (first && homeMessage) return
    if (renameRewriteKeyRef.current !== null && renameRewriteKeyRef.current === filterKey) {
      renameRewriteKeyRef.current = null
      return
    }
    renameRewriteKeyRef.current = null
    noteFollowTransition(String(shape.id), 'filter-reset', {
      filterKey,
      bufferKey: chatEventBufferKey,
    })
    goToTail(first ? 'open' : 'filter-change', { filterKey })
  }, [filterKey, shape.id, goToTail, chatEventBufferKey])

  // Terminal card hover — mouseover on .lc-terminal-card shows the terminal overlay.
  useEffect(() => {
    const el = chatLogEl
    if (!el) return
    const onOver = (e: MouseEvent) => {
      const card = (e.target as HTMLElement).closest('.lc-terminal-card') as HTMLElement | null
      const agentId = card?.dataset.agentId || null
      if (!agentId) return
      if (termCardHideTimerRef.current) { clearTimeout(termCardHideTimerRef.current); termCardHideTimerRef.current = null }
      // Already open or already scheduled for this card — let it ride (don't reset the
      // intent timer on every mouseover bubbling up from child nodes).
      if (termCardPendingIdRef.current === agentId) return
      if (termCardShowTimerRef.current) { clearTimeout(termCardShowTimerRef.current); termCardShowTimerRef.current = null }
      termCardPendingIdRef.current = agentId
      termCardShowTimerRef.current = setTimeout(() => {
        termCardShowTimerRef.current = null
        // Only open if the cursor is still resting on this same card.
        const overId = (document.querySelector('.lc-terminal-card:hover') as HTMLElement | null)?.dataset.agentId
        if (overId === agentId) { pickTerminalHover(agentId); setTermHoverVisible(true) }
      }, 600)
    }
    const onOut = (e: MouseEvent) => {
      const leaving = (e.target as HTMLElement).closest('.lc-terminal-card')
      const entering = (e.relatedTarget as HTMLElement | null)?.closest?.('.lc-terminal-card')
      if (leaving && !entering) {
        // Cancel a pending open so a passthrough never resolves into a popup.
        if (termCardShowTimerRef.current) { clearTimeout(termCardShowTimerRef.current); termCardShowTimerRef.current = null }
        termCardPendingIdRef.current = null
        termCardHideTimerRef.current = setTimeout(() => {
          // A pinned pane stays; only the passthrough peek closes on mouse-out.
          if (!termHoverPinnedIdRef.current) setTermHoverVisible(false)
        }, 200)
      }
    }
    el.addEventListener('mouseover', onOver)
    el.addEventListener('mouseout', onOut)
    return () => { el.removeEventListener('mouseover', onOver); el.removeEventListener('mouseout', onOut) }
  }, [chatLogEl])

	  useEffect(() => {
	    if (!chatLogEl) return
	    return installChatImageRetry(chatLogEl)
	  }, [chatLogEl])

	  const sendWithFailedRetry = useCallback(async (to: string, text: string, tempId: string, opts: any = {}, attempt = 1): Promise<boolean> => {
	    try {
	      const result: any = await sendMessage(to, text, { ...opts, _tempId: tempId, keepOnRejection: attempt < 3 })
	      if (result?.queued) {
	        updateOptimisticEvent(tempId, { _failed: false, _queued: true }, chatEventBufferKey)
	        return true
	      }
	      if (result?.ok) {
	        updateOptimisticEvent(tempId, { _failed: false, _queued: false }, chatEventBufferKey)
	        return true
	      }
	      throw new Error('send failed')
	    } catch {
	      if (attempt < 3) {
	        await new Promise(resolve => setTimeout(resolve, 2000 * attempt))
	        return sendWithFailedRetry(to, text, tempId, opts, attempt + 1)
	      }
	      updateOptimisticEvent(tempId, { _failed: true, _queued: false }, chatEventBufferKey)
	      return false
	    }
	  }, [chatEventBufferKey])

	  // Lightbox: click on chat-image opens full-size overlay
	  useEffect(() => {
	    const logEl = chatLogEl
	    if (!logEl) return
	    const resendRoot = logEl
	    let suppressResendClickUntil = 0
	    const resendFailedMessage = (resendBtn: HTMLElement) => {
	      const to = resendBtn.dataset.resendTo
	      const text = resendBtn.dataset.resendText
	      const tempId = resendBtn.dataset.resendTempid
	      if (!to || !text || !tempId) return
	      const line = resendBtn.closest('.chat-line') as HTMLElement | null
	      if (!line || line.dataset.failedTempid !== tempId || line.dataset.msgId) return
	      if (resendBtn.dataset.resending === 'true') return
	      resendBtn.dataset.resending = 'true'
	      updateOptimisticEvent(tempId, { _failed: false, _queued: false }, chatEventBufferKey)
	      sendWithFailedRetry(to, text, tempId)
	    }
	    function onClick(e: Event) {
      // With the eraser out, a tap on any mark — yank included — removes it.
      const eraseTarget = (e.target as HTMLElement).closest('mark.chat-mark, [class*="chat-mark-"][class*="-atom"]') as HTMLElement | null
      if (eraseTarget && editor.getCurrentToolId() === 'eraser') {
        e.stopPropagation()
        eraseChatMark(eraseTarget, fleetDurable, getHumanId())
        return
      }
      // A highlighter mark on a message: a tap moves it live → cut → question
      // → erased (src/fleet/chat-marks-dom.ts).
      // A yank mark copies again; it has no status to move through.
      if (yankMarkFor(e.target as Element)) {
        e.stopPropagation()
        reyankChatMark(e.target as Element, report => showYankToast(toastsRef.current, report))
        return
      }
      const markEl = (e.target as HTMLElement).closest('mark.chat-mark') as HTMLElement | null
      if (markEl) {
        e.stopPropagation()
        cycleChatMark(markEl, fleetDurable, getHumanId())
        return
      }
      // Amend version stepper ◀▶ — step through a message's versions in place.
      const amendArrow = (e.target as HTMLElement).closest('.amend-arrow') as HTMLElement | null
      if (amendArrow) {
        e.stopPropagation()
        if (amendArrow.hasAttribute('disabled')) return
        const orig = Number(amendArrow.dataset.orig)
        const total = Number(amendArrow.dataset.total) || 1
        const dir = amendArrow.dataset.dir
        if (!orig) return
        setAmendView(prev => {
          const next = new Map(prev)
          const cur = next.get(orig) ?? (total - 1)
          const nv = dir === 'back' ? Math.max(0, cur - 1) : Math.min(total - 1, cur + 1)
          next.set(orig, nv)
          return next
        })
        return
      }
      // Resend a failed ("not sent") message — re-send with the same _tempId so
      // the existing optimistic-echo reconcile clears it on success; re-mark
      // failed if it fails again.
	      const resendBtn = (e.target as HTMLElement).closest('.chat-resend-btn') as HTMLElement
	      if (resendBtn) {
	        e.stopPropagation()
	        if (Date.now() >= suppressResendClickUntil) resendFailedMessage(resendBtn)
	        return
	      }
	      const resendAllBtn = (e.target as HTMLElement).closest('.chat-resend-all-btn') as HTMLElement
	      if (resendAllBtn) {
	        e.stopPropagation()
	        resendRoot.querySelectorAll<HTMLElement>('.chat-resend-btn').forEach(resendFailedMessage)
	        return
	      }
      const dismissFailedBtn = (e.target as HTMLElement).closest('.chat-dismiss-failed-btn') as HTMLElement
      if (dismissFailedBtn) {
        e.stopPropagation()
        const tempId = dismissFailedBtn.dataset.dismissTempid
        if (tempId) removeOptimisticEvent(tempId)
        return
      }
      const review = (e.target as HTMLElement).closest<HTMLElement>('button[data-review-move]')
      if (review) {
        e.stopPropagation()
        const id = review.closest<HTMLElement>('[data-msg-from]')?.dataset.msgFrom
        if (id && review.dataset.reviewMove) setMoveReview({ id, project: review.dataset.reviewMove })
        return
      }
      // Plan approval buttons
      const approveBtn = (e.target as HTMLElement).closest('.plan-approve-btn') as HTMLElement
      if (approveBtn) {
        e.stopPropagation()
        const agentId = approveBtn.dataset.agentId
        if (agentId) {
          fleetEphemeral('plan-mode-respond', { agent: agentId, response: 'approve' })
            .catch((err: Error) => sendMessage(getHumanId(), `⚠️ plan approve failed: ${err.message}`, {}))
        }
        return
      }
      const supervisedBtn = (e.target as HTMLElement).closest('.plan-supervised-btn') as HTMLElement
      if (supervisedBtn) {
        e.stopPropagation()
        const agentId = supervisedBtn.dataset.agentId
        if (agentId) {
          fleetEphemeral('plan-mode-respond', { agent: agentId, response: 'supervised' })
            .catch((err: Error) => sendMessage(getHumanId(), `⚠️ plan supervised-approve failed: ${err.message}`, {}))
        }
        return
      }
      const rejectBtn = (e.target as HTMLElement).closest('.plan-reject-btn') as HTMLElement
      if (rejectBtn) {
        e.stopPropagation()
        const agentId = rejectBtn.dataset.agentId
        if (agentId) {
          fleetEphemeral('plan-mode-respond', { agent: agentId, response: 'reject' })
            .catch((err: Error) => sendMessage(getHumanId(), `⚠️ plan reject failed: ${err.message}`, {}))
        }
        return
      }
      if (handleReviewedCardClick(e, liveEventsRef.current, FLEET_API)) return
      // Approve/deny buttons on permission prompt cards
      const lcApproveBtn = (e.target as HTMLElement).closest('.lc-approve-btn') as HTMLElement | null
      const lcDenyBtn = !lcApproveBtn ? (e.target as HTMLElement).closest('.lc-deny-btn') as HTMLElement | null : null
      const lcPromptBtn = lcApproveBtn || lcDenyBtn
      if (lcPromptBtn) {
        const agentId = lcPromptBtn.dataset.agentId
        if (agentId) {
          const isApprove = Boolean(lcApproveBtn)
          const response = isApprove ? 'approved' : 'rejected'
          const tsField = isApprove ? 'approvedAt' : 'rejectedAt'
          const cardEl = lcPromptBtn.closest('.lifecycle-card') as HTMLElement | null
          if (cardEl?.classList.contains('lc-responded')) return
          const eventId = lcPromptBtn.dataset.eventId || lcPromptBtn.closest('[data-msg-id]')?.getAttribute('data-msg-id')
          const appliedAt = new Date().toISOString()
          // Apply chosen state immediately so the card turns green/red and
          // hides the non-chosen button without waiting for round-trips; revert
          // and surface the error if delivering the keystroke fails.
          if (eventId) {
            updateEventById(eventId, { _promptResponse: response, metadata: { [tsField]: appliedAt } })
          } else if (cardEl) {
            cardEl.classList.add('lc-responded', isApprove ? 'lc-approved' : 'lc-rejected')
          }
          void Promise.resolve(fleetEphemeral('send-text', { agent: agentId, text: isApprove ? '1' : '3', enter: true }))
            .then(() => {
              if (!eventId) return
              return fleetDurable('prompt-respond', { eventId, response })
                .catch((err: Error) => console.warn(`[fleet-chat] prompt ${response} persist failed:`, err.message))
            })
            .catch((err: Error) => {
              console.warn(`[fleet-chat] prompt ${response} send-text failed:`, err.message)
              if (eventId) {
                updateEventById(eventId, { _promptResponse: '', metadata: { [tsField]: null } })
              } else if (cardEl) {
                cardEl.classList.remove('lc-responded', 'lc-approved', 'lc-rejected')
              }
              addToast({
                title: `Could not ${isApprove ? 'approve' : 'deny'} permission prompt`,
                description: err.message,
                severity: 'error',
              })
            })
          return
        }
      }
      // Bullet card "go" button — navigate to note shape + highlight bullet
      const bulletGoBtn = (e.target as HTMLElement).closest('.bullet-card-go') as HTMLElement | null
      if (bulletGoBtn) {
        e.stopPropagation()
        const sid = bulletGoBtn.dataset.shapeId
        const tupleStr = bulletGoBtn.dataset.bulletTuple
        const idx = parseInt(bulletGoBtn.dataset.bulletIdx || '', 10)
        if (sid) {
          const mainEd = (window as any).__tldraw_editor__ || editor
          const noteShape = mainEd.getShape(sid as any)
          if (noteShape) {
            const bounds = mainEd.getShapePageBounds(noteShape.id)
            if (bounds) {
              beginJump(mainEd, { withSelection: true }).centerOnPoint({ x: bounds.midX, y: bounds.midY }, { animation: { duration: 300 } })
              mainEd.select(noteShape.id)
              setTimeout(() => {
                const el = document.querySelector(`[data-shape-id="${sid}"]`)
                if (!el) return
                let targetLi: Element | null = null
                if (tupleStr) {
                  // Follow tuple path: [i, j, k] → root list → i-th li → nested list → j-th li → ...
                  try {
                    const tuple = JSON.parse(tupleStr) as number[]
                    let scope: Element = el.querySelector('.math-note-prose') || el
                    for (const idx of tuple) {
                      const list = scope.tagName === 'LI' ? scope.querySelector('ul, ol') : scope.querySelector('ul, ol')
                      if (!list) break
                      const lis = Array.from(list.children).filter(c => c.tagName === 'LI')
                      if (idx < lis.length) {
                        targetLi = lis[idx]
                        scope = lis[idx]
                      } else break
                    }
                  } catch {}
                } else if (!isNaN(idx) && idx >= 0) {
                  // Legacy flat index
                  const lis = el.querySelectorAll('.math-note-prose li')
                  targetLi = lis[idx] || null
                }
                if (targetLi) {
                  targetLi.classList.add('bullet-flash')
                  setTimeout(() => targetLi!.classList.remove('bullet-flash'), 1500)
                }
              }, 400)
            }
          }
        }
        return
      }
      // Terminal lifecycle card — click to pin/unpin terminal
      const termCard = (e.target as HTMLElement).closest('.lc-terminal-card') as HTMLElement | null
      if (termCard) {
        const agentId = termCard.dataset.agentId
        if (agentId) {
          if (termHoverPinnedIdRef.current === agentId) {
            setTermHoverPinned(false)
            setTermHoverVisible(false)
            pickTerminalHover(null)
          } else {
            pickTerminalHover(agentId)
            setTermHoverPinned(true)
          }
          return
        }
      }

	      const img = (e.target as HTMLElement).closest('img') as HTMLImageElement
	      if (!img) return
	      e.stopPropagation()
	      const imgRect = img.getBoundingClientRect()
	      const request = createLightboxSurfaceRequest({
	        surfaceKey: `${shape.id}:chat-image:${img.currentSrc || img.src}`,
	        owner: currentManagedSurfaceOwner(),
	        source: `${shape.id}:chat-image:${img.currentSrc || img.src}`,
	        anchor: { left: imgRect.left, top: imgRect.top, right: imgRect.right, bottom: imgRect.bottom, width: imgRect.width, height: imgRect.height },
	        viewport: managedViewportSize(),
	      })
	      const activeRequest = requestManagedSurface(window, request)
	      const overlay = document.createElement('div')
	      overlay.className = 'chat-lightbox'
	      overlay.dataset.managedSurfaceId = activeRequest.surfaceId
	      overlay.dataset.managedLayerId = activeRequest.layerId
	      overlay.dataset.managedKind = activeRequest.kind
	      overlay.dataset.managedHitPolicy = activeRequest.hitPolicy
	      overlay.dataset.managedOwnerUserId = activeRequest.owner.userId
	      overlay.dataset.managedOwnerDeviceId = activeRequest.owner.deviceId
	      overlay.dataset.managedSource = activeRequest.source || ''
	      Object.assign(overlay.style, {
	        left: `${activeRequest.extent.x}px`,
	        top: `${activeRequest.extent.y}px`,
	        width: `${activeRequest.extent.w}px`,
	        height: `${activeRequest.extent.h}px`,
	      })
	      overlay.innerHTML = `<img src="${img.src}" alt="${img.alt || ''}">`
	      const catchModalEvent = (event: Event) => {
	        if (managedSurfaceEventOwner(activeRequest.hitPolicy, 'content') === 'surface') {
	          event.stopPropagation()
	        }
	      }
	      overlay.addEventListener('pointerdown', catchModalEvent)
	      overlay.addEventListener('pointermove', catchModalEvent)
	      overlay.addEventListener('pointerup', catchModalEvent)
	      overlay.addEventListener('wheel', catchModalEvent)
	      const closePicture = () => {
	        window.removeEventListener('keydown', onPictureKey, true)
	        dismissManagedSurface(window, activeRequest.kind)
	        overlay.remove()
	      }
	      const onPictureKey = (event: KeyboardEvent) => {
	        if (event.key !== 'Escape') return
	        event.preventDefault()
	        event.stopPropagation()
	        closePicture()
	      }
	      // Closing it on a tap leaves the browser's click for that tap to fall on
	      // whatever is behind, which can be the picture itself.
	      overlay.addEventListener('touchend', event => event.preventDefault(), { passive: false })
	      addTap(overlay, event => {
	        // The browser's own click for the tap that opened the picture lands here.
	        if (event.type === 'click' && Date.now() < redispatchedTapUntil) return
	        closePicture()
	      })
	      window.addEventListener('keydown', onPictureKey, true)
	      document.body.appendChild(overlay)
    }
    // Touch/stylus: the toggles handled above are text <div>/<span> elements
    // (code-block fold, build-result header, pretty-expand, lifecycle/terminal
    // cards, delegation-message collapse) or pictures — a tap synthesizes
    // no `click`, so the delegated handler is dead on iPad/pen. On a deliberate
    // tap, re-dispatch a real .click() on the nearest such element: that fires
    // the inline onclick (code-block fold) AND this delegated handler, exactly
    // like a mouse click. <button> targets (resend/approve/deny/plan-action/
    // amend) already get a native click on touch, so they are excluded — both to
    // avoid a double-fire and so a tap on a button inside an .lc-message doesn't
    // redispatch onto the message (which would collapse it).
    let tapDownX = 0, tapDownY = 0
    const onTapDown = (e: PointerEvent) => {
      tapDownX = e.clientX
      tapDownY = e.clientY
    }
    // The re-dispatch below is not the only click the tap produces: a browser
    // sends its own compatibility click afterwards for ANY element it considers
    // clickable, not only the <button> targets excluded there. So the handler
    // ran twice on one tap and every toggle undid itself -- expand then
    // collapse, which is the thread card growing and snapping back. Swallow the
    // follow-up in the capture phase, above the target, so it reaches neither
    // this delegated handler nor an inline onclick (the code-block fold has
    // one, and it would otherwise fold straight back).
    let redispatchedTapUntil = 0
    let redispatchedTapTarget: HTMLElement | null = null
    const onClickCapture = (e: MouseEvent) => {
      if (!e.isTrusted || Date.now() >= redispatchedTapUntil) return
      const target = redispatchedTapTarget
      const clicked = e.target as Node | null
      if (!target || !clicked || !target.contains(clicked)) return
      redispatchedTapUntil = 0
      redispatchedTapTarget = null
      e.stopPropagation()
      e.preventDefault()
    }
    const onTapUp = (e: PointerEvent) => {
      if ((e.target as Element).closest('.chat-proposal > button')) return
      // Words selected in a message with the highlighter become a mark in its
      // color: green live, orange question. Black yanks: it copies the markdown
      // behind the words and marks where it came from.
      const mainEd = (window as any).__tldraw_editor__
      if (mainEd?.getCurrentToolId?.() === 'highlight') {
        const color = mainEd.getStyleForNextShape?.(DefaultColorStyle)
        // The mark lands on the slide he is looking at now; re-highlighting a
        // passage moves it there. Not viewing a deck: the server falls back to
        // the slide he was on when he sent the message.
        const viewing = getLastViewingContext()
        const here = viewing?.slide && viewing.doc
          ? { n: viewing.slide.n, ...(viewing.slide.id ? { id: viewing.slide.id } : {}), ...(viewing.slide.title ? { title: viewing.slide.title } : {}), deck: viewing.doc }
          : null
        if (typeof color === 'string' && yankChatSelection(color, fleetDurable, getHumanId(), report => showYankToast(toastsRef.current, report))) return
        if (typeof color === 'string' && markChatSelection(color, fleetDurable, getHumanId(), here)) return
      }
      if (Math.abs(e.clientX - tapDownX) > 16 || Math.abs(e.clientY - tapDownY) > 16) return
      const t = e.target as HTMLElement
      const resend = t.closest('.chat-resend-btn') as HTMLButtonElement | null
      if (resend) {
        e.preventDefault()
        e.stopPropagation()
        suppressResendClickUntil = Date.now() + 500
        resendFailedMessage(resend)
        return
      }
      if (e.pointerType !== 'touch' && e.pointerType !== 'pen') return
      if (t.closest('button')) return
      const hit = t.closest(
        'mark.chat-mark, .code-block-toggle, .build-result-header, .pretty-expand-btn, .lc-message, .lc-terminal-card, .bullet-card-go, img:not(a img)',
      ) as HTMLElement | null
      const expandableToolLine = !hit && !t.closest('.fold-collapse-shell, .ref-chip')
        ? t.closest('.tool-line-expandable') as HTMLElement | null
        : null
      const tapHit = hit || expandableToolLine
      if (tapHit) {
        redispatchedTapUntil = Date.now() + 700
        redispatchedTapTarget = tapHit
        tapHit.click()
      }
    }
    logEl.addEventListener('pointerdown', onTapDown)
    logEl.addEventListener('pointerup', onTapUp)
    logEl.addEventListener('click', onClickCapture, true)
    logEl.addEventListener('click', onClick)
    return () => {
      logEl.removeEventListener('pointerdown', onTapDown)
      logEl.removeEventListener('pointerup', onTapUp)
      logEl.removeEventListener('click', onClickCapture, true)
      logEl.removeEventListener('click', onClick)
    }
	  }, [chatLogEl, chatEventBufferKey, sendWithFailedRetry])

  // Unquote: double-click on <code> spans inside chat messages.
  // TLDraw intercepts the native dblclick event in its capture-phase handler on .tl-canvas,
  // so we detect double-click via two consecutive click events on the same <code> element.
  // click events reach bubble phase normally (markEventAsHandled on pointerdown handles TLDraw).
  useEffect(() => {
    const logEl = chatLogEl
    if (!logEl) return

    // Unquote = amend the message by removing the backticks around the clicked
    // span, then re-render the WHOLE message as if it had never been quoted —
    // including file attachments. ONE behavior for ANY quoted block (path, label,
    // prose, code): the full interior is sent through the amend/upload path
    // (/api/unquote-file → daemon rechat → processMessageText), which resolves and
    // uploads any file paths inside it. The server patches the stored event and
    // broadcasts event-update, which re-renders the entire message in place — that
    // broadcast is the authoritative whole-message re-render. The local span-swap
    // below is just immediate feedback (and the terminal state when the message
    // isn't persisted server-side, so no broadcast comes back).
    async function unquoteSpan(codeEl: HTMLElement, text: string, eventId: string, agentId: string) {
      const spinner = document.createElement('span')
      spinner.textContent = '⏳'
      spinner.style.opacity = '0.6'
      codeEl.replaceWith(spinner)

      // Bound the wait: the server fails a dead daemon by ~180s, but a hung
      // socket would spin forever (measured 2026-09-26: no response past 120s).
      // Abort above the server total so a working request is never killed first;
      // the abort lands in the same unavailable UI as any other failure.
      const controller = new AbortController()
      const abortTimer = setTimeout(() => controller.abort(), 200000)
      try {
        const resp = await fetch('/api/unquote-file', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ eventId: parseInt(eventId, 10), quoted: text, agentId }),
          signal: controller.signal,
        })
        if (!resp.ok) {
          const detail = await resp.json().catch(() => null)
          throw new Error(detail?.error || `HTTP ${resp.status}`)
        }
        const { resolvedMessage, inlineAttachments } = await resp.json()
        const rendered = resolveInlineAttachments(resolvedMessage, inlineAttachments || [], renderMarkdownUtil)
        const wrapper = document.createElement('span')
        wrapper.innerHTML = rendered
        spinner.replaceWith(...Array.from(wrapper.childNodes))
      } catch (err) {
        const wrapper = document.createElement('span')
        wrapper.className = 'att-upload-failed'
        const reason = err instanceof Error
          ? (err.name === 'AbortError' ? 'timed out' : err.message)
          : String(err || 'unquote failed')
        wrapper.title = `Reference unavailable: ${reason}`
        wrapper.textContent = `⚠ ${text} unavailable: ${reason}`
        spinner.replaceWith(wrapper)
      } finally {
        clearTimeout(abortTimer)
      }
    }

    let lastClickEl: HTMLElement | null = null
    let lastClickTime = 0
    let pendingTimer: ReturnType<typeof setTimeout> | null = null

    function clearPending() {
      if (lastClickEl) lastClickEl.classList.remove('code-unquote-pending')
      lastClickEl = null
      lastClickTime = 0
      if (pendingTimer) { clearTimeout(pendingTimer); pendingTimer = null }
    }

    function onClick(e: MouseEvent) {
      const target = e.target as HTMLElement
      const codeEl = target.closest('code') as HTMLElement | null
      if (!codeEl) { clearPending(); return }

      const chatLine = codeEl.closest('.chat-line') as HTMLElement | null
      if (!chatLine) { clearPending(); return }

      const text = codeEl.textContent || ''
      // Any non-empty quoted block is unquotable.
      if (!text || text.length > 2000) { clearPending(); return }

      const now = Date.now()
      if (lastClickEl === codeEl && now - lastClickTime < 1000) {
        // Second click within 500ms on the same element = double-click
        clearPending()
        e.preventDefault()
        e.stopPropagation()
        const eventId = chatLine.dataset.msgId || ''
        const agentId = chatLine.dataset.msgFrom || ''
        unquoteSpan(codeEl, text, eventId, agentId)
      } else {
        clearPending()
        lastClickEl = codeEl
        lastClickTime = now
        codeEl.classList.add('code-unquote-pending')
        pendingTimer = setTimeout(clearPending, 1000)
      }
    }

    // Touch/stylus double-TAP parity: on touch there are no clicks, so the
    // double-click-to-unquote above is dead. Route a movement-guarded touch/pen
    // pointerup through the SAME handler — two taps on the same <code> within the
    // window trigger the unquote exactly like a double-click. Mouse keeps its
    // native double-click (touch/pen only here, so no double-count).
    let uqDownX = 0, uqDownY = 0
    const onUqDown = (e: PointerEvent) => {
      if (e.pointerType === 'touch' || e.pointerType === 'pen') { uqDownX = e.clientX; uqDownY = e.clientY }
    }
    const onUqUp = (e: PointerEvent) => {
      if (e.pointerType !== 'touch' && e.pointerType !== 'pen') return
      if (Math.abs(e.clientX - uqDownX) > 16 || Math.abs(e.clientY - uqDownY) > 16) return
      onClick(e)
    }
    logEl.addEventListener('pointerdown', onUqDown)
    logEl.addEventListener('pointerup', onUqUp)
    logEl.addEventListener('click', onClick)
    return () => {
      logEl.removeEventListener('pointerdown', onUqDown)
      logEl.removeEventListener('pointerup', onUqUp)
      logEl.removeEventListener('click', onClick)
    }
  }, [chatLogEl])

  // Track clicks to determine which fleet chat shape the user is interacting with.
  // Escape interrupt scopes to the shape the user last clicked on.
  useEffect(() => {
    function onPointerDownForEsc(e: PointerEvent) {
      const container = shapeContainerRef.current
      if (!container) return
      chatActiveRef.current = container.contains(e.target as Node)
    }
    document.addEventListener('pointerdown', onPointerDownForEsc, true)
    return () => document.removeEventListener('pointerdown', onPointerDownForEsc, true)
  }, [])

  // Esc interrupt — document-level listener, scoped to fire only when the user
  // last clicked inside this fleet chat shape (chatActiveRef).
  // Tiers: 1 = soft (promote a queued message above the spinner; the daemon
  // no-ops if nothing is queued, so a single Esc never hard-interrupts),
  // 2 = hard (one Escape that stops the agent), 3 = kill session.
  // The tiers, as one function, so the keyboard and the composer rail's
  // upward slider drive the same thing rather than two implementations that
  // drift. `count` is the tier, not a keypress tally -- the keyboard derives it
  // by counting Escapes, the slider by how far you drag.
  //
  // Only the slider reaches tier 3, and only when the drag leaves the chat by
  // its top edge. A collaborator once killed an agent twice without meaning to
  // (three Escapes, or three lines of drag, with no confirmation), and a killed
  // agent could not be brought back from the page. So the kill gesture is the
  // same pull up, but very large: past the top of the chat. And Escape stops at
  // tier 2.
  const runInterruptTier = useCallback((count: number, source: 'esc' | 'rail') => {
    const targets = sendTargetsRef.current
    if (targets.length === 0) return
    const now = Date.now()
    setUnqueuedAt(now)
    const agent = resolveToFleetIdRef.current(targets[0])
    const agentLabel = agentNamesRef.current[agent] || agent.replace('fleet:', '')
    log.info('esc', 'interrupt', { count, agent, agentLabel, source })
    const tempId = `esc-${++interruptTempCounterRef.current}-${now}`
    const ts = new Date().toISOString()
    setEscLevel(agent, count >= 3 ? 3 : count)
    if (count >= 3) {
      escCountRef.current = 0
      injectOptimisticEvent({ _tempId: tempId, _evType: 'system_notice', _isInterrupt: true, from: 'system', to: agent, text: `💀 Killing ${agentLabel}…`, timestamp: ts })
      fleetDurable('kill-session', { agent })
        .then((d: { error?: string }) => {
          updateOptimisticEvent(tempId, { text: d.error ? `⚠ Kill failed: ${d.error}` : `💀 Killed ${agentLabel}` })
          if (!d.error) confirmEscLevel(agent, 3)
          setTimeout(() => clearEscState(agent), 2000)
        })
        .catch(() => { updateOptimisticEvent(tempId, { text: `⚠ Kill failed (server unreachable)` }) })
    } else if (count === 2) {
      fleetEphemeral('interrupt', { agent })
        .then((d: { error?: string }) => {
          if (d.error) injectOptimisticEvent({ _tempId: tempId, _evType: 'system_notice', _isInterrupt: true, from: 'system', to: agent, text: `⚠ Interrupt failed: ${d.error}`, timestamp: ts })
          else confirmEscLevel(agent, 2)
        })
        .catch(() => { injectOptimisticEvent({ _tempId: tempId, _evType: 'system_notice', _isInterrupt: true, from: 'system', to: agent, text: `⚠ Interrupt failed (server unreachable)`, timestamp: ts }) })
    } else {
      // Soft interrupt: promote a queued message above the spinner without
      // stopping the agent. The daemon no-ops when nothing is queued — a single
      // Esc must never hard-interrupt. Confirm the card off the real result
      // (promoted / nothing-queued), not optimistically.
      injectOptimisticEvent({ _tempId: tempId, _evType: 'system_notice', _isInterrupt: true, from: 'system', to: agent, text: `⏸ Soft interrupt → ${agentLabel}…`, timestamp: ts })
      fleetEphemeral('soft-interrupt', { agent })
        .then((d: { error?: string; promoted?: boolean; reason?: string }) => {
          if (d.error) { updateOptimisticEvent(tempId, { text: `⚠ Soft interrupt failed: ${d.error}` }) }
          else if (d.promoted) { updateOptimisticEvent(tempId, { text: `⏸ Promoted queued message → ${agentLabel}` }); confirmEscLevel(agent, 1) }
          else if (d.reason === 'nothing-queued') { updateOptimisticEvent(tempId, { text: `· nothing queued for ${agentLabel} — no-op` }) }
          else { updateOptimisticEvent(tempId, { text: `⏸ Soft interrupt → ${agentLabel} (unconfirmed)` }) }
        })
        .catch(() => { updateOptimisticEvent(tempId, { text: `⚠ Soft interrupt failed (server unreachable)` }) })
    }
  }, [])
  runInterruptTierRef.current = runInterruptTier

  useEffect(() => {
    function onEscKey(e: KeyboardEvent) {
      if (e.key !== 'Escape') return
      if (!chatActiveRef.current) return
      // Escape closes what is open over the chat, and only that.
      if (filterOpenRef.current || [...document.querySelectorAll(ESCAPE_CLOSES)].some(el => el.getClientRects().length)) {
        e.preventDefault()
        setFilterOpen(false)
        setFilterOpenByPill(false)
        return
      }
      const ta = inputRef.current as HTMLTextAreaElement | null
      if (ta && ta.value !== '') return
      const targets = sendTargetsRef.current
      if (targets.length === 0) return
      e.preventDefault()
      e.stopPropagation()
      // Escalation is action-based: each Esc increments; any non-Esc action
      // (keydown, pointer, message send) resets. No timing window. The keyboard
      // never reaches the kill tier: a third Escape repeats the hard interrupt.
      escCountRef.current = Math.min(2, escCountRef.current + 1)
      runInterruptTierRef.current(escCountRef.current, 'esc')
    }
    function resetEscState() {
      if (escCountRef.current === 0) return
      escCountRef.current = 0
      setEscalationState({})
    }
    function onNonEscKey(e: KeyboardEvent) {
      if (e.key === 'Escape') return
      resetEscState()
    }
    function onPointerDownReset() {
      if (!chatActiveRef.current) return
      resetEscState()
    }
    // On the window: ahead of whatever is open, which goes on this same key.
    window.addEventListener('keydown', onEscKey, true)
    document.addEventListener('keydown', onNonEscKey, true)
    document.addEventListener('pointerdown', onPointerDownReset, true)
    return () => {
      window.removeEventListener('keydown', onEscKey, true)
      document.removeEventListener('keydown', onNonEscKey, true)
      document.removeEventListener('pointerdown', onPointerDownReset, true)
    }
  }, [])

  const agentNames = useMemo(() => {
    const map: Record<string, string> = {}
    for (const a of agents) {
      if (a.id) map[a.id] = agentDisplayLabel(a)
    }
    if (getHumanId()) map[getHumanId()] = getHumanName() || 'user'
    return map
  }, [agents])

  const agentExactNames = useMemo(() => {
    const map: Record<string, string> = {}
    for (const a of agents) {
      if (a.id) map[a.id] = agentExactName(a)
    }
    if (getHumanId()) map[getHumanId()] = getHumanName() || 'user'
    return map
  }, [agents])

  const [pillOver, setPillOver] = useState<{ role: 'to' | 'from'; value: string; displayName: string; pillType: string; clientPoint: { x: number; y: number } } | null>(null)

  // The drop target is registered against THIS DOM node, so the registration has
  // to follow the node. An effect reading `shapeContainerRef.current` does not:
  // a ref assignment re-runs nothing, so when React replaced the node the
  // registration kept pointing at the detached one, `isConnected` went false,
  // and the resolver returned null forever — the chat silently stopped opening
  // its filter overlay, no error, recoverable only by remount.
  //
  // Registering inside the callback ref itself is the fix. React invokes it with
  // the new node and with null on teardown, which is exactly the lifecycle the
  // registration needs — and nothing here touches state or render, so it cannot
  // participate in an update cascade. An earlier version drove this through
  // `useState`; that was reverted during a live `#185` investigation and is not
  // coming back, because "the registration must follow the node" never required
  // a render in the first place.
  const dropRegistrationRef = useRef<(() => void) | null>(null)
  const isMiniChat = shape.type === MINI_CHAT_TYPE
  const setShapeContainer = useCallback((element: HTMLDivElement | null) => {
    shapeContainerRef.current = element
    // Detach the old registration first. Do not call the target's leave()
    // from this ref callback: leave() clears React hover state, and this
    // callback runs while React is attaching/replacing the DOM node.
    dropRegistrationRef.current?.()
    dropRegistrationRef.current = null
    if (!element) return
    // A mini chat is history with a fixed conversation: no filter to drop on.
    if (isMiniChat) return
    dropRegistrationRef.current = registerWMDropTarget<FleetPillDropData>(element, {
      accepts: (payload: WMDropPayload): payload is WMDropPayload<FleetPillDropData> => {
        if (payload.kind !== 'fleet-pill') return false
        const pillType = (payload.data as FleetPillDropData).pillType
        return pillType === 'agent' || pillType === 'label' || pillType === 'team'
      },
      preview: (payload, point) => {
        const rect = element.getBoundingClientRect()
        setPillOver({
          role: point.y < rect.top + rect.height / 2 ? 'to' : 'from',
          value: payload.data.value,
          displayName: payload.data.displayName,
          pillType: payload.data.pillType,
          clientPoint: point,
        })
      },
      leave: () => setPillOver(null),
      // This registration has already resolved the destination. In particular,
      // an inbox chat belongs to its own editor, not the drag source's editor.
      drop: (payload, point) => commitRegisteredChatFilterDrop(
        editor, shape.id, payload.data.pillType, point,
      ),
    }, { notifyLeaveOnUnregister: false })
  }, [isMiniChat, editor, shape.id])

  // Auto-open filter mode when pill hovers over this chat
  useEffect(() => {
    if (pillOver && !filterOpen) {
      setFilterOpenByPill(true)
      setFilterOpen(true)
    } else if (!pillOver && filterOpenByPill) {
      setFilterOpenByPill(false)
      setFilterOpen(false)
    }
  }, [!!pillOver])

  const humanFilterLabel = getHumanName() || getHumanId() || 'user'
  const composerAgentLabel = useMemo(
    () => activeComposerAgentLabel(filter, sendTargets, agents),
    [filterKey, sendTargets, agents],
  )
  const composerTrafficMode = useMemo<ComposerTrafficFilterMode>(
    () => classifyFleetComposerTrafficMode(filter, trafficMode, humanFilterLabel, composerAgentLabel),
    [filterKey, trafficMode, humanFilterLabel, composerAgentLabel],
  )
  // Between you and one other: Roomy can leave out who is speaking.
  const twoPeople = sendTargets.length === 1 && /^dm(-|$)/.test(composerTrafficMode)
  const selectComposerTrafficMode = useCallback((nextMode: ComposerTrafficFilterMode) => {
    if (!composerAgentLabel) return
    pendingFilterVoiceClaimRef.current = true
    editor.updateShape({
      id: shape.id,
      type: shape.type,
      props: {
        filter: filterForFleetComposerTrafficMode(nextMode, humanFilterLabel, composerAgentLabel),
        trafficMode: nextMode === 'dm-quiet' ? 'quiet' : nextMode === 'dm-chat' ? 'chat' : 'normal',
      },
    })
  }, [composerAgentLabel, editor, humanFilterLabel, shape.id, shape.type])
  // Takes this chat to somebody else, showing as much as it shows now.
  const moveChatToAgent = useCallback((name: string) => {
    const chat = editor.getShape(shape.id) as unknown as FleetChatShapeRecord | undefined
    if (!chat) return
    pendingFilterVoiceClaimRef.current = true
    editor.markHistoryStoppingPoint?.()
    applyFilterPreviewWithIntent(
      editor as unknown as FleetFilterIntentEditor, chat,
      filterForFleetComposerTrafficMode(composerTrafficMode === 'agent' ? 'agent' : 'dm', humanFilterLabel, name) as [string, string][][],
      null, undefined, { clearSendTargets: true },
    )
  }, [composerTrafficMode, editor, humanFilterLabel, shape.id])
  const cycleComposerTrafficMode = useCallback(() => {
    if (!composerAgentLabel) return
    selectComposerTrafficMode(nextFleetComposerTrafficMode(composerTrafficMode))
  }, [composerAgentLabel, composerTrafficMode, selectComposerTrafficMode])

  // --- Composer host callbacks ---------------------------------------------
  // The shared ChatComposer owns the textarea + voice registration + send-on-
  // enter; everything chat-specific (viewer context, ref attachments, plan-mode,
  // /terminal, file-drop, escalation reset) lives here and is passed back in.
  // Defined as a plain closure (recreated each render, like the old inline
  // handler) so there's no memoization-induced staleness. Every submit trigger
  // uses this one path.
  const composerSend = (text: string, targets: string[]) => {
    // The send gate lives below, after dispatch: the live path stays exactly as
    // it was, and only labels with no live match take the async branch.
    const dispatch = () => {
      clearComposerUploadFailures()
      expireClearedComposerDraft()
      const tempId = `opt-${Date.now()}-${Math.random().toString(36).slice(2)}`
      const event = {
        _tempId: tempId,
        type: 'chat',
        event_type: 'chat',
        from: getHumanId(),
        // ONE event for the whole send. The optimistic row carries every target,
        // so a group send is one line here and reconciles against the one real
        // row the server writes for it.
        recipients: targets,
        text,
        timestamp: new Date().toISOString(),
        read: false,
      }
      if (roomy && chatLogEl) {
        const style = getComputedStyle(chatLogEl)
        const line = parseFloat(style.fontSize) * 1.62
        // Where the resting gap shares the reply space, allow one turn
        // break so a short answer, Worked and a second line fit together.
        const turn = style.getPropertyValue('--chat-end-clearance') ? parseFloat(style.getPropertyValue('--conv-turn-space')) : 0
        visit.sent = { id: tempId, event, height: Math.round(Math.min(chatLogEl.clientHeight / 3, 6 * line + turn)) }
      }
      injectOptimisticEvent(event, chatEventBufferKey)
      let queued = false
      const settlement = (async () => {
        const context = gatherViewerContext(editor, doc, shape.id, currentDocVersion(panel, editor))
        const viewportEdges = context?._viewportEdges
        if (context) delete context._viewportEdges
        const bullets = consumeBulletContexts()
        if (bullets.length > 0 && context) {
          ;(context as any).bullets = bullets
        }
        const lc = text.toLowerCase().replace(/[.,!?]+$/, '').trim()
        const APPROVE_PHRASES = new Set([
          'go for it', 'do it', 'proceed', 'implement it', 'implement', 'approve',
          'yes', 'yes do it', "let's go", 'lets go', 'sounds good', 'looks good',
          'go ahead', 'yeah go for it', 'yep', 'yeah', 'ok', 'okay', 'ship it',
        ])
        const REJECT_PHRASES = new Set([
          'stop', 'abort', "don't do it", 'cancel', 'no', 'reject', 'hold off',
          'wait', 'hold on', 'never mind', 'nevermind', 'nope', 'nah',
        ])
        if (APPROVE_PHRASES.has(lc) || REJECT_PHRASES.has(lc)) {
          const planResponse = APPROVE_PHRASES.has(lc) ? 'approve' : 'reject'
          for (const agentId of targets) {
            const chatLog = chatLogRef.current
            const hasCard = chatLog
              ? Array.from(chatLog.querySelectorAll(`.plan-card[data-agent-id="${CSS.escape(agentId)}"]`))
                  .some(el => !el.classList.contains('plan-card-approved') && !el.classList.contains('plan-card-rejected'))
              : false
            if (hasCard) {
              fleetEphemeral('plan-mode-respond', { agent: agentId, response: planResponse })
                .catch((e: Error) => console.warn('[fleet-chat] plan-mode-respond failed:', e.message))
            }
          }
        }
        const refAttachments = buildRefAttachments(text, editor)
        const sendOpts: any = {
          context, _tempId: tempId, onQueued: () => { queued = true },
          composer: { draftKey: composerDraftKey, bufferKey: chatEventBufferKey },
        }
        if (viewportEdges?.length) {
          sendOpts.preparePayload = async (payload: { context: any }) => {
            const enriched = { ...payload.context, _viewportEdges: viewportEdges }
            await enrichContextWithSourceLines(enriched)
            return { ...payload, context: enriched }
          }
        }
        if (refAttachments.length > 0) sendOpts.attachments = refAttachments
        if (doc?.projectName) sendOpts.preambleRef = { doc: doc.projectName, version: currentDocVersion(panel, editor) || null }
        // ONE send for the whole target set. `to` is a filter expression, so the
        // union of the targets is the expression that ORs them — one message, one
        // event, every recipient, instead of N independent sends nothing rejoins.
  	      return sendWithFailedRetry(targets.join('|'), text, tempId, sendOpts)
  	    })()
      return queued ? { accepted: true as const, settlement } : settlement
    }
    // The client roster is alive-only, so a send target with no roster match is
    // dead, missing, or mistyped — and dead is indistinguishable from unknown
    // here. A label with no live match is asked of the server, which sees dead
    // rows: a name the server resolves proceeds — the server accepts addressing
    // a dead agent and receipts it undelivered — while a name nothing resolves
    // is refused here instead (returning false keeps the field and its draft,
    // honestly unsent, where a server rejection would resurrect the text via
    // the failed-send restore). Only once the roster has loaded (non-empty):
    // before the first agents-page arrives every label is unknown, and the
    // server — which has the data — decides.
    if (agents.length > 0) {
      const sendTargetsLive = targets.some(label => {
        const matches = resolveTargetAgents(label, agents)
        return matches.length > 0 && matches.some(a => !a?.dead)
      })
      if (!sendTargetsLive) {
        return (async () => {
          for (const label of targets) {
            try {
              const found: any = await fleetEphemeral('resolve-agent', { agent: label })
              if (found?.agent && !found.agent.dead) return dispatch()
            } catch {
              // Unresolvable until proven otherwise; try the next label.
            }
          }
          // Every target is dead or unknown. A message to a dead agent lands
          // in an inbox nobody reads (2026-11-10: a "Hello?" to dead
          // prec-scribe went without a word), so it stays in the field, under
          // the chat's dead-agent notice.
          return false
        })()
      }
    }
    return dispatch()
	  }

  const composerCommand = (text: string, targets: string[], ta: HTMLTextAreaElement): boolean => {
    const termMatch = text.match(/^\/terminal\s*(.*)$/i)
    if (!termMatch) return false
    const arg = termMatch[1].trim()
    let targetId = ''
    if (arg) {
      const match = agents.find((a: any) =>
        a.friendly_name === arg || a.id === arg || a.id?.endsWith(arg)
      )
      targetId = match?.id || arg
    } else if (targets.length > 0) {
      targetId = targets[0]
    }
    if (targetId) {
      expireClearedComposerDraft()
      pickTerminalHover(targetId)
      setTermHoverPinned(true)
      if (ta.dataset.composerDraftKey !== composerDraftKey) {
        clearComposerDraft(composerDraftKey)
        return true
      }
      ta.value = ''
      ta.style.height = ''
      // Consumed like a send: the draft must go with the field, or the next
      // remount or reload resurrects the command text in the composer (ghost).
      clearComposerDraft(composerDraftKey)
      ta.dispatchEvent(new Event('input', { bubbles: true }))
    }
    return true
  }

  const composerKeyActivity = () => {
    setComposerDraftVersion(v => v + 1)
    if ((inputRef.current as HTMLTextAreaElement | null)?.value) {
      expireClearedComposerDraft()
    }
    if (escCountRef.current > 0) {
      escCountRef.current = 0
      setEscalationState({})
    }
  }

  const composerDragOver = (e: React.DragEvent<HTMLTextAreaElement>) => {
    e.preventDefault()
    e.stopPropagation()
  }

  const composerDrop = async (e: React.DragEvent<HTMLTextAreaElement>) => {
    e.preventDefault()
    e.stopPropagation()
    if (dragClearTimerRef.current) { clearTimeout(dragClearTimerRef.current); dragClearTimerRef.current = null }
    setDragLozenges(null)
    const ta = e.currentTarget
    // Drag data is readable only while the browser is dispatching the event.
    const { text, imageUrl } = composerDropContent(e.dataTransfer)

    // External file drops — upload to fleet server, insert markdown link
    if (dataTransferHasFiles(e.dataTransfer)) {
      const label = [...e.dataTransfer.files].map(file => file.name).join(', ') || 'files'
      await uploadComposerEntries(dataTransferEntries(e.dataTransfer), label)
      return
    }

    if (imageUrl?.startsWith('data:image/')) {
      await uploadComposerEntries(dataImageEntries(imageUrl), 'image')
      return
    }

    // Text/attachment drops (from other chat elements)
    if (text) {
      if (imageUrl) insertAttachmentIntoTextarea(ta, text)
      else insertIntoTextarea(ta, text)
    }
  }

  const composerPaste = async (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const imageFiles = [...(e.clipboardData?.items || [])]
      .filter(item => item.kind === 'file' && item.type.startsWith('image/'))
      .map(item => item.getAsFile())
      .filter((file): file is File => !!file)
    if (!imageFiles.length) return
    e.preventDefault()
    e.stopPropagation()
    const entries = imageFiles.map((file, index) => ({
      file: file.name ? file : new File([file], `pasted-image-${index + 1}.png`, { type: file.type || 'image/png' }),
      path: file.name || `pasted-image-${index + 1}.png`,
    }))
    await uploadComposerEntries(Promise.resolve({ entries, isFlat: true }), entries.map(({ file }) => file.name).join(', '))
  }

  const composerImagePick = async (files: FileList | null) => {
    const imageFiles = [...(files || [])].filter(file => file.type.startsWith('image/'))
    if (!imageFiles.length) return
    const entries = imageFiles.map(file => ({ file, path: file.name }))
    await uploadComposerEntries(Promise.resolve({ entries, isFlat: true }), imageFiles.map(file => file.name).join(', '))
  }

  useEffect(() => {
    const token = shareTargetTokenFromLocation()
    if (!token || consumedShareTargetToken === token) return
    const ta = inputRef.current as HTMLTextAreaElement | null
    if (!ta) return
    consumedShareTargetToken = token
    let cancelled = false
    fetch(`${FLEET_API}/api/share-target/${encodeURIComponent(token)}`)
      .then(resp => {
        if (!resp.ok) throw new Error(`share target fetch failed: ${resp.status}`)
        return resp.json()
      })
      .then(({ markdown }) => {
        if (cancelled || !markdown) return
        const current = inputRef.current as HTMLTextAreaElement | null
        if (!current) return
        insertIntoTextarea(current, markdown)
        setComposerDraftVersion(v => v + 1)
        expireClearedComposerDraft()
      })
      .catch(err => console.error('[fleet-chat] share target consume failed:', err))
      .finally(clearShareTargetTokenFromLocation)
    return () => { cancelled = true }
  }, [])

  const agentRouteName = useCallback((agent: any) => (
    agent?.friendly_name || agent?.name || agent?.id || ''
  ), [])

  const agentDisplayName = useCallback((agent: any) => (
    agent?.friendly_name || agent?.name?.replace?.(/^fleet:/, '') || agent?.id?.replace?.(/^fleet:/, '') || ''
  ), [])

  // Resolve a send-target label to one agent. The agent name is an opaque
  // atom — you address an agent by its exact full name (or id, or a label it
  // carries). No suffix games: dawn is "base", day is "base:day", etc.
  const resolveTargetAgent = useCallback((label: string, agentList: any[]) => {
    if (label.startsWith('fleet:')) return agentList.find((a: any) => a.id === label) || null
    // A route name can have a LIVE holder plus one or more DEAD former holders:
    // a dead agent keeps its name for provenance (spec G.18), so the name
    // string outlives any single holder. The live holder IS the agent (G.22), so
    // prefer a non-dead match; fall back to a dead one only when the name has no
    // live holder (which keeps reanimate-by-name working for an all-dead name).
    const byName = agentList.filter((a: any) => agentRouteName(a) === label || a.id === label)
    if (byName.length) return byName.find((a: any) => !a.dead) || byName[0]
    const matched = agentList.filter((a: any) => !a.human && labelsForAgent(a).includes(label))
    return matched.length === 1 ? matched[0] : null
  }, [agentRouteName])

  const resolveTargetAgents = useCallback((label: string, agentList: any[]) => {
    if (label.startsWith('fleet:')) {
      const agent = agentList.find((a: any) => a.id === label)
      return agent ? [agent] : []
    }
    const byName = agentList.filter((a: any) => agentRouteName(a) === label || a.id === label)
    if (byName.length) return [byName.find((a: any) => !a.dead) || byName[0]]
    return agentList.filter((a: any) => !a.human && labelsForAgent(a).includes(label))
  }, [agentRouteName])

  const terminalComposerControls = useMemo<TerminalComposerControl[]>(() => {
    const seen = new Set<string>()
    const controls: TerminalComposerControl[] = []
    const diag: any[] = []
    for (const label of sendTargets) {
      const matches = resolveTargetAgents(label, agents)
      diag.push({
        label,
        matches: matches.map((agent: any) => ({
          fleetId: agent?.id || label,
          found: !!agent,
          tmux: agent?.tmux_session || null,
          dead: agent?.dead ?? null,
          hibernating: runtimeStatusName(agent) === 'hibernating',
          terminalReady: isTerminalAvailableForAgent(agent),
        })),
      })
      for (const agent of matches) {
        if (!agent?.id || seen.has(agent.id)) continue
        seen.add(agent.id)
        controls.push({
          id: agent.id,
          agent,
          label: agentDisplayName(agent) || agent.id.replace('fleet:', ''),
          unavailableReason: terminalUnavailableReason(agent),
        })
      }
    }
    if (!controls.length) {
      controls.push({
        id: '__no-terminal-target',
        agent: null,
        label: 'Terminal',
        unavailableReason: terminalUnavailableReason(null),
      })
    }
    log.info('terminal-icon', controls.some(control => !control.unavailableReason) ? 'resolved targets' : 'no available terminal target', {
      sendTargets,
      source: 'send-targets',
      fleetIds: controls.map(control => control.agent?.id).filter(Boolean),
      diag,
      agentCount: agents.length,
    })
    return controls
  }, [sendTargets, agents, resolveTargetAgents, agentDisplayName])

  // The hover's target is derived, not held: an explicit pick wins only while
  // the filter it was made under is still in force, and otherwise the target is
  // the filter's own terminal target. So re-filtering the chat re-aims the
  // terminal hover, the same way it re-aims the composer's send targets.
  const termHoverAgentId = useMemo(() => {
    if (termHoverPick && termHoverPick.filterKey === filterKey) return termHoverPick.agentId
    return terminalComposerControls.find(control => control.agent && !control.unavailableReason)?.agent?.id ?? null
  }, [termHoverPick, filterKey, terminalComposerControls])
  useEffect(() => {
    termHoverPinnedIdRef.current = termHoverPinned ? termHoverAgentId : null
  }, [termHoverPinned, termHoverAgentId])

  void composerDraftVersion
  const composerHasText = !!((inputRef.current as HTMLTextAreaElement | null)?.value ?? getComposerDraft(composerDraftKey))
  const canUnclearComposer = !composerHasText && !!peekClearedComposerDraft(composerClearedKey)

  const expireClearedComposerDraft = () => {
    dropClearedComposerDraft(composerClearedKey)
  }

  const resizeComposerTextarea = (ta: HTMLTextAreaElement) => {
    ta.style.height = ''
    ta.style.height = `${Math.min(ta.scrollHeight, 140)}px`
  }

  // Dictation from the composer itself. The mic button sits just to the right
  // of the composer.
  //
  // The panel is the chat on every surface now, including the project index and
  // the inbox, where there is no Right Shift to hold. This is that capability
  // coming back: the index page had a mic before its own chat was replaced.
  const [composerRecording, setComposerRecording] = useState(() => isRecording())
  useEffect(() => onRecordingChange(setComposerRecording), [])
  const voiceIndicator = useVoiceComposerIndicator(inputRef)
  const voiceStatus = voiceIndicator.mode === 'composer' && voiceIndicator.stripText ? {
    text: voiceIndicator.stripText, title: voiceIndicator.stripTitle, action: voiceIndicator.stripAction,
  } : null

  // The shortcut and a tap from another chat initially target the textarea.
  const convLiveVoice = composerRecording && voiceIndicator.isTarget

  const toggleComposerVoice = () => {
    const ta = inputRef.current as HTMLTextAreaElement | null
    if (ta && !isRecording()) {
      ta.focus()
      setVoiceTarget(ta, composerVoiceTargetSnapshotRef.current?.() ?? undefined)
    }
    toggleRecording(ta)
  }

  // --- Conversational dictation: the words stay hidden until you stop ---
  // The waveform shares the space of the field, so the draft and its controls
  // keep their places while listening.
  const [convDictating, setConvDictating] = useState(false)
  const [convDictFailure, setConvDictFailure] = useState<string | null>(null)
  const [convDictRetry, setConvDictRetry] = useState(false)
  const [hasSpoken, setHasSpoken] = useState(false)
  const convMicNeedsTap = convDictRetry || (convLiveVoice && voiceIndicator.stripAction === 'resume')
  const convMicFailure = convDictFailure || (!convDictating && voiceStatus?.text)
  const showWave = convDictating
  const stopAfterRetry = convDictating && getVoiceStatusSnapshot().stopAfterRetry
  const convMicListening = (convDictating || convLiveVoice) && !convMicNeedsTap && !stopAfterRetry
  const convMicLabel = convMicNeedsTap ? 'Retry microphone'
    : stopAfterRetry ? 'Stop dictation'
    : convDictating && hasSpoken ? 'Stop recording'
    : convDictating ? 'Listening' : convLiveVoice ? 'Stop dictation' : 'Record'
  const convWaveRef = useRef<HTMLSpanElement | null>(null)
  const convDictatingRef = useRef(false)
  const convDictStoppingRef = useRef<{ key: string, send?: () => void, keepRecording: boolean } | null>(null)
  const [finishingVoice, setFinishingVoice] = useState<{ key: string, sending: boolean } | null>(null)
  const waitingForWords = finishingVoice?.key === composerDraftKey
  const sendingVoice = waitingForWords && finishingVoice.sending
  const finishVoice = useCallback((finish: () => void, sending: boolean) => {
    const done = () => {
      setFinishingVoice(null)
      finish()
    }
    const onPending = () => setFinishingVoice({ key: composerDraftKey, sending })
    if (!submitWhenVoiceFinal(done, { draftKey: composerDraftKey, onPending, stopInput: !sending })) finish()
  }, [composerDraftKey])
  const convDictBufferRef = useRef('')
  const dictation = useRef<{
    key: string
    applyEdit: (from: number, to: number, insert: string) => void
    save: (discard?: boolean) => void
    send: (words: string, submit: () => void) => void
    startedAt: number
    retried: boolean
    heard: boolean
  } | null>(null)

  const finishConversationalDictation = useCallback((then?: () => void, discard = false, interrupted = false) => {
    const session = dictation.current
    if (!convDictatingRef.current || !session) return
    convDictatingRef.current = false
    const stopping = { key: session.key, send: then, keepRecording: !!then }
    convDictStoppingRef.current = stopping
    // Send waits for the same final as Stop, but keeps this input open.
    if (!then) setConvDictating(false)
    setConvDictRetry(false)
    setConvDictFailure(interrupted ? 'Stopped listening' : null)
    const putIn = () => {
      convDictStoppingRef.current = null
      // A different box may have taken the mic while the last words travelled.
      if (dictation.current === session) {
        const ta = inputRef.current as HTMLTextAreaElement | null
        const words = convDictBufferRef.current
        if (stopping.keepRecording && then && ta?.dataset.composerDraftKey === session.key && ownsVoiceAccumulator(session.applyEdit) && isRecording()) {
          convDictatingRef.current = true
          session.send(words, then)
          return
        }
        setConvDictating(false)
        if (ownsVoiceAccumulator(session.applyEdit) && isRecording()) stopRecording()
        clearVoiceAccumulator(session.applyEdit)
        dictation.current = null
        if (discard && words.trim()) stashClearedComposerDraft(composerClearedKey, { text: words.trim() })
        session.save(discard)
        convDictBufferRef.current = ''
        if (ta && ta.dataset.composerDraftKey === session.key) {
          if (!discard) insertDictation(ta, words, !interrupted)
          if (!isRecording()) setVoiceTarget(ta, composerVoiceTargetSnapshotRef.current?.() ?? undefined)
        }
      }
      stopping.send?.()
    }
    if (discard || interrupted) return putIn()
    finishVoice(putIn, !!then)
  }, [finishVoice, composerClearedKey])

  const startConversationalDictation = useCallback(() => {
    const field = inputRef.current as HTMLTextAreaElement | null
    if (!field || dictation.current || convDictStoppingRef.current) return
    convDictBufferRef.current = ''
    setHasSpoken(false)
    setConvDictFailure(null)
    // Roomy hides the words while listening. Keep the same recoverable draft
    // that Stop would put in the box, including the selection it replaces.
    let { value, selectionStart: from, selectionEnd: to } = field
    const save = (discard = false) => {
      if (field.dataset.composerDraftKey === session.key) {
        value = field.value
        from = field.selectionStart
        to = field.selectionEnd
      }
      const before = value.slice(0, from), after = value.slice(to)
      const words = discard ? '' : dictationBetween(before, convDictBufferRef.current, after)
      flushComposerDraft(session.key, words ? before + words + after : value)
    }
    const applyEdit = (start: number, end: number, insert: string) => {
      convDictBufferRef.current = applyDeferredDictationEdit(convDictBufferRef.current, start, end, insert)
      const spoken = !!convDictBufferRef.current.trim()
      if (spoken) session.heard = true
      setHasSpoken(spoken)
      save()
    }
    // Only the composer clears the draft and advances voice after dispatch.
    // Keep the input, recognizer and recipient for the next message.
    const send = (words: string, submit: () => void) => {
      // Insertion fires input synchronously. Its draft listener must see
      // the words in the field exactly once, not also in the hidden buffer.
      convDictBufferRef.current = ''
      insertDictation(field, words, false)
      setHasSpoken(false)
      submit()
    }
    const session = { key: composerDraftKey, applyEdit, save, send, heard: false, startedAt: Date.now(), retried: false }
    dictation.current = session
    setVoiceAccumulator({
      applyEdit,
      getCursor: () => convDictBufferRef.current.length,
      label: 'conversational-dictation',
      onSend: (words: string, spoken: string) => {
        const target = composerVoiceTargetSnapshotRef.current?.()
        if (!target || !convDictatingRef.current || dictation.current !== session ||
            field.dataset.composerDraftKey !== session.key || !target.getSendTargets().length) return false
        if (!words && !field.value.trim()) return false
        send(words, () => target.submitCurrent(spoken))
        return true
      },
      field,
      onTaken: () => {
        if (dictation.current !== session) return
        dictation.current = null
        convDictatingRef.current = false
        setConvDictating(false)
        setConvDictRetry(false)
        setConvDictFailure('Stopped listening')
        save()
        if (field.dataset.composerDraftKey === session.key) insertDictation(field, convDictBufferRef.current, false)
        convDictBufferRef.current = ''
      },
    })
    convDictatingRef.current = true
    setConvDictating(true)
    if (!isRecording()) toggleRecording()
  }, [composerDraftKey])

  // A tap in another box moves the mic there. Use the same hidden draft
  // as its own Record button, before the recognizer can write into the field.
  useLayoutEffect(() => {
    if (!roomy) return
    const followMic = () => {
      if (isRecordingInto(inputRef.current)) startConversationalDictation()
    }
    followMic()
    return onVoiceTargetChange(followMic)
  }, [roomy, composerRecording, startConversationalDictation])

  useEffect(() => {
    const wave = convWaveRef.current
    if (!showWave || !wave) return
    // Every width shows the same eight seconds. Resizing changes only the
    // number of bars between the first and last sample.
    const levels = Array<number>(32).fill(0)
    let bars: HTMLSpanElement[] = []
    const draw = () => {
      bars.forEach((bar, i) => {
        const at = i * (levels.length - 1) / (bars.length - 1)
        const left = Math.floor(at)
        const right = Math.ceil(at)
        const level = levels[left] + (levels[right] - levels[left]) * (at - left)
        bar.style.transform = `scaleY(${Math.max(0.12, Math.sqrt(level)).toFixed(2)})`
      })
    }
    const observer = new ResizeObserver(([entry]) => {
      const count = Math.max(2, Math.round(entry.contentRect.width / 6))
      if (count === bars.length) return
      bars = Array.from({ length: count }, () => document.createElement('span'))
      wave.replaceChildren(...bars)
      draw()
    })
    observer.observe(wave)
    let sum = 0, samples = 0
    let quiet: number
    const unsubLevel = onMicLevelChange((heard: number) => {
      if (heard >= 0.035 && dictation.current) {
        dictation.current.heard = true
        sum += heard
        if (!wave.hasAttribute('data-speaking')) wave.setAttribute('data-speaking', '')
        // A pause hides the drawing alone. Keep the mic and the words.
        window.clearTimeout(quiet)
        quiet = window.setTimeout(() => {
          wave.removeAttribute('data-speaking')
          levels.fill(0)
        }, 1500)
      }
      samples++
    })
    // Average the real input in quarter-second windows. Only the bars paint.
    const paint = window.setInterval(() => {
      levels.shift()
      levels.push(samples ? sum / samples : 0)
      samples = sum = 0
      draw()
    }, 250)
    return () => {
      observer.disconnect()
      unsubLevel()
      window.clearTimeout(quiet)
      window.clearInterval(paint)
    }
  }, [showWave])

  useEffect(() => {
    if (!convDictating) return
    const session = dictation.current
    if (!session) return
    const interrupted = () => finishConversationalDictation(undefined, false, true)
    // The front page can learn its first recipient while the device is
    // opening. The untargeted draft follows them. Keep an empty mic with
    // that draft, never move a pending Send or speech to another recipient.
    if (session.key !== composerDraftKey && session.key === chatDraftKey(shape.id, []) &&
        !convDictStoppingRef.current && !session.heard && !convDictBufferRef.current &&
        !getVoiceStatusSnapshot().soundPending) {
      session.key = composerDraftKey
      // ComposerField may have just merged this recipient’s saved text.
      // Remember it before a switch takes the field away.
      session.save()
    }
    if (session.key !== composerDraftKey) {
      // A tap still owns its pending final, even after a switch.
      if (convDictStoppingRef.current?.key === session.key) setConvDictating(false)
      else interrupted()
      return
    }
    let missingSince: number | null = null
    const checkFailure = () => {
      if (!convDictatingRef.current || session !== dictation.current) return
      const voice = getVoiceStatusSnapshot()
      if (!voice.recording || !ownsVoiceAccumulator(session.applyEdit)) {
        interrupted()
        if (voice.backend === 'none') setConvDictFailure('Voice is off in Settings')
        return
      }
      if (voice.paused || voice.stopAfterRetry || voice.retryMic) {
        missingSince = null
        session.startedAt = Date.now()
        session.retried = true // The device recovery path already owns the retry.
        session.heard = false
        setConvDictRetry(!voice.stopAfterRetry)
        setConvDictFailure(voice.reason)
        return
      }
      // Quiet room samples are a working input. Only missing frames or
      // digital zeros warrant reopening it, never a gap between words.
      if (voice.micOpening) return
      const now = Date.now()
      if (voice.soundPending && voice.capturing) session.heard = true
      if (!voice.inputMissing) {
        missingSince = null
        session.retried = false
        setConvDictRetry(false)
        if (session.heard || now - session.startedAt >= 2000) setConvDictFailure(voice.reason)
        return
      }
      missingSince ??= now
      const elapsed = now - Math.max(missingSince, session.startedAt)
      if (!session.retried && elapsed >= 2000) {
        session.retried = true
        retryQuietMicrophone(session.applyEdit)
      }
      if (elapsed >= 5000) {
        setConvDictRetry(true)
        setConvDictFailure('The microphone isn’t working. Tap to try again.')
      }
    }
    const unsubInput = subscribeVoiceInput(checkFailure)
    const unsubRecording = onRecordingChange((active: boolean) => {
      if (!active && convDictatingRef.current) interrupted()
    })
    checkFailure()
    const watch = window.setInterval(checkFailure, 150)
    return () => {
      unsubInput()
      unsubRecording()
      window.clearInterval(watch)
    }
  }, [convDictating, composerDraftKey, finishConversationalDictation, shape.id])

  // Tapping the mic can leave focus on its button or the page. A hardware
  // keyboard still belongs to this recording, including on a touch screen.
  const sendDictation = useEffectEvent(() => submitComposer())
  useEffect(() => {
    if (!convDictating) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Enter' || e.shiftKey || e.isComposing || e.defaultPrevented) return
      const field = inputRef.current
      const session = dictation.current
      if (!field || !session || !ownsVoiceAccumulator(session.applyEdit)) return
      const target = e.target
      if (target instanceof Element && target !== field &&
          target.closest('input, textarea, select, button, a, [contenteditable="true"], [role="button"]') &&
          !field.closest('.conv-composer-capsule')?.querySelector('.conv-mic-btn')?.contains(target)) return
      e.preventDefault()
      e.stopPropagation()
      if (!e.repeat) sendDictation()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [convDictating])
  // If user switches to Compact while dictating, commit cleanly so
  // live word-by-word transcription resumes without losing buffered words.
  useEffect(() => {
    if (!roomy && convDictatingRef.current) finishConversationalDictation()
  }, [roomy, finishConversationalDictation])

  useEffect(() => () => {
    const session = dictation.current
    if (convDictatingRef.current && session) {
      convDictatingRef.current = false
      if (ownsVoiceAccumulator(session.applyEdit) && isRecording()) stopRecording()
      clearVoiceAccumulator(session.applyEdit)
      session.save()
      dictation.current = null
    }
  }, [])

  // --- Conversational actions: New Chat, Switch Presentation ---
  // The placeholder follows Send, even when the reading filter names somebody else.
  const roomyRecipients = roomy ? sendTargets.map(target => {
    const agent = agentById.get(target)
    return agent?.friendly_name || agent?.name || formatReadableAgentTitle(target)
  }) : []
  // Unread senders for David in OTHER threads (excludes currently open thread
  // and routine agent activity — drives at most one static dot on top-left icon).
  const otherUnreadSenderIds = useMemo(() => {
    const set = new Set<string>()
    for (const [senderId, count] of Object.entries(unreadRailCounts)) {
      if (count <= 0) continue
      if (activeConversationalParticipantIds.has(senderId)) continue
      set.add(senderId)
    }
    return set
  }, [unreadRailCounts, activeConversationalParticipantIds])

  const [convAddMenuOpen, setConvAddMenuOpen] = useState(false)
  const convAddMenuRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!convAddMenuOpen) return
    const onPointerDown = (e: PointerEvent) => {
      if (convAddMenuRef.current?.contains(e.target as Node)) return
      setConvAddMenuOpen(false)
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setConvAddMenuOpen(false)
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [convAddMenuOpen])

  useEffect(() => {
    if (!roomy) {
      setConvComposerMultiline(false)
      return
    }
    const ta = inputRef.current
    if (!ta) return
    const syncMultiline = (event?: Event) => {
      const val = ta.value || ''
      // Live speech can retract the last few words. Keep the height those
      // words occupied until the reader deletes text or sends the draft.
      if (!val || (event instanceof InputEvent && event.inputType.startsWith('delete'))) {
        ta.style.removeProperty('--conv-draft-height')
      } else if (convLiveVoice) {
        ta.style.setProperty('--conv-draft-height', ta.offsetHeight + 'px')
      }
      if (!val.trim()) {
        setConvComposerMultiline(false)
        return
      }
      setConvComposerMultiline(prev => {
        if (val.includes('\n')) return true
        if (ta.scrollHeight > 44) return true
        if (prev && val.length > 24) return true
        return false
      })
    }
    syncMultiline()
    ta.addEventListener('input', syncMultiline)
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => syncMultiline()) : null
    ro?.observe(ta)
    return () => {
      ta.removeEventListener('input', syncMultiline)
      ro?.disconnect()
    }
  }, [roomy, composerHasText, primaryAgentId, convLiveVoice])

  useEffect(() => {
    if (!convPendingMint) return
    const alreadyKnown = agents.some(a =>
      a?.id === convPendingMint.id
      || a?.friendly_name === convPendingMint.name
      || a?.name === convPendingMint.name,
    )
    if (alreadyKnown) {
      setConvPendingMint(null)
      return
    }
    const remaining = Math.max(0, FRESH_MINT_GRACE_MS - (Date.now() - convPendingMint.mintedAt))
    const timer = window.setTimeout(() => setConvPendingMint(null), remaining)
    return () => window.clearTimeout(timer)
  }, [convPendingMint, agents])

  const selectConversationalAgent = useCallback((name: string, id: string) => {
    setConvNewChatError(null)
    setConvPendingMint(null)
    moveChatToAgent(name)
    onSelectConversationalAgent?.({ id, name })
  }, [moveChatToAgent, onSelectConversationalAgent])

  const handleConversationalNewChat = useCallback(async (): Promise<boolean> => {
    if (convCreatingChat) return false
    setConvCreatingChat(true)
    setConvNewChatError(null)
    try {
      const result = await mintConversationalChatAgent(
        agents.map(a => String(a?.friendly_name || a?.name || '')),
      )
      if (!result.ok) throw new Error(result.error)
      setConvPendingMint({ id: result.id, name: result.name, mintedAt: Date.now() })
      setChatPresentationOverride({ surface, presentation: 'conversational', agentId: result.id, panelKey: String(shape.id) })
      pendingFilterVoiceClaimRef.current = true
      if (panelKey) setRoomyFocus(panelKey, null)
      else setVisitFocus(undefined)
      editor.updateShape({
        id: shape.id,
        type: shape.type,
        props: defaultAgentChatTarget(result.name),
        meta: { sendTargets: null, roomyDefault: newChatRoomyFocus() },
      })
      onSelectConversationalAgent?.({ id: result.id, name: result.name })
      return true
    } catch (error) {
      setConvNewChatError(error instanceof Error ? error.message : 'Could not start New Chat')
      return false
    } finally {
      setConvCreatingChat(false)
    }
  }, [agents, convCreatingChat, editor, panelKey, onSelectConversationalAgent, shape.id, shape.type, surface])

  const convBusyStatus = useMemo<{ isBusy: boolean; label: string | null }>(() => {
    const relevantIds = activeConversationalParticipantIds.size > 0 ? activeConversationalParticipantIds : null
    for (const [id] of thinkingAgents) {
      if (!relevantIds || relevantIds.has(id)) return { isBusy: true, label: 'Thinking…' }
    }
    for (const [id] of compactingAgents) {
      if (!relevantIds || relevantIds.has(id)) return { isBusy: true, label: 'Compacting context…' }
    }
    if (convHasRunningTool) return { isBusy: true, label: 'Working…' }
    return { isBusy: false, label: null }
  }, [thinkingAgents, compactingAgents, activeConversationalParticipantIds, convHasRunningTool])

  const toggleComposerClear = () => {
    const ta = inputRef.current as HTMLTextAreaElement | null
    if (!ta) return
    if (ta.value !== '') {
      stashClearedComposerDraft(composerClearedKey, {
        text: ta.value,
        voiceTarget: composerVoiceTargetSnapshotRef.current?.() ?? null,
      })
      ta.value = ''
      ta.style.height = ''
      ta.dispatchEvent(new Event('input', { bubbles: true }))
      dumpVoiceTarget()
      return
    }
    const draft = takeClearedComposerDraft(composerClearedKey)
    if (!draft?.text) return
    ta.value = draft.text
    resizeComposerTextarea(ta)
    ta.dispatchEvent(new Event('input', { bubbles: true }))
    ta.focus()
    ta.setSelectionRange(ta.value.length, ta.value.length)
    if (draft.voiceTarget) setVoiceTarget(ta, draft.voiceTarget as VoiceTargetHandle)
  }

  const activateComposerRailAction = (action: string, value: string | null) => {
    if (action === 'image') {
      imageFileInputRef.current?.click()
      return
    }
    if (action.startsWith('terminal-')) {
      const controlId = action.slice('terminal-'.length)
      const control = terminalComposerControls.find(candidate => candidate.id === controlId)
      if (!control?.agent?.id || control.unavailableReason) return
      const agentId = control.agent.id
      if (termHoverPinned && termHoverAgentId === agentId) {
        setTermHoverPinned(false)
        setTermHoverVisible(false)
        pickTerminalHover(null)
      } else {
        pickTerminalHover(agentId)
        setTermHoverPinned(true)
        setTermHoverVisible(true)
      }
      return
    }
    if (action === 'traffic') {
      if (!composerAgentLabel) return
      if (value) selectComposerTrafficMode(value as ComposerTrafficFilterMode)
      else cycleComposerTrafficMode()
      return
    }
    if (action === 'clear') {
      toggleComposerClear()
      setComposerDraftVersion(v => v + 1)
    }
  }

  const listDeadTargetAgent = useMemo(() => {
    for (const label of sendTargets) {
      const agent = resolveTargetAgent(label, agents)
      if (agent?.dead) {
        // Spec G.22: a dead agent that shares its friendly name with a LIVE
        // holder is just provenance, never a reanimate target — the live holder
        // IS the agent. Only offer reanimate when the name has NO live holder
        // (the legitimate "the only holder is dead" case). This is what stops
        // dead namesakes nagging "reanimate?" in a chat with the live holder.
        const name = agentRouteName(agent)
        const hasLiveHolder = !!name && agents.some((a: any) => !a.dead && agentRouteName(a) === name)
        if (hasLiveHolder) continue
        return { id: agent.id, name: agentDisplayName(agent) || agent.id.replace('fleet:', '') }
      }
    }
    return null
  }, [sendTargets, agents, resolveTargetAgent, agentRouteName, agentDisplayName])
  // The chat holds the agents its filter names, dead ones included
  // (holdFleetAgentsForFilter), so the list answers dead or alive.
  const deadTargetAgent = listDeadTargetAgent
  const [reanimateStatus, setReanimateStatus] = useState<null | { agentId: string; state: 'pending' | 'queued' | 'error'; message?: string }>(null)
  useEffect(() => {
    setReanimateStatus(current => (
      !deadTargetAgent || current?.agentId !== deadTargetAgent.id ? null : current
    ))
  }, [deadTargetAgent?.id])

  const usageLimitTarget = useMemo(
    () => usageLimitedTarget(sendTargets, agents, resolveTargetAgent, agentDisplayName),
    [sendTargets, agents, resolveTargetAgent, agentDisplayName],
  )
  const loadUsageLimitOffer = useCallback((agentId: string) => fleetEphemeral('agent-accounts', { agent: agentId, usage_limit_move: true }), [])
  const moveUsageLimitedAgent = useCallback((agentId: string, account: string) => fleetDurable('move-account', { agent: agentId, account }), [])
  const usage = useUsageLimitStatus({
    target: deadTargetAgent ? null : usageLimitTarget,
    scope: sendTargetsKey,
    events,
    loadOffer: loadUsageLimitOffer,
    move: moveUsageLimitedAgent,
  })

  const triggerReanimate = useCallback((agent: { id: string; name: string }) => {
    setReanimateStatus({ agentId: agent.id, state: 'pending' })
    fleetDurable('reanimate', { agent: agent.id })
      .then((result: any) => {
        if (result?.queued) {
          setReanimateStatus({ agentId: agent.id, state: 'queued', message: 'queued' })
        } else if (result?.error) {
          setReanimateStatus({ agentId: agent.id, state: 'error', message: result.error })
        } else {
          setReanimateStatus({ agentId: agent.id, state: 'queued', message: 'waking' })
        }
      })
      .catch((err: any) => {
        setReanimateStatus({
          agentId: agent.id,
          state: 'error',
          message: String(err?.message || err || 'reanimate failed'),
        })
      })
  }, [])

  // Resolve against the whole roster rather than the composer's send targets.
  // A terminal-card notification pins the hover for whichever agent raised it,
  // and that agent is usually not the one this panel is addressing; scoping the
  // lookup to send targets would close the pane the instant it opened.
  const selectedTerminalHoverAgent = useMemo(() => {
    if (!termHoverAgentId) return null
    const agent = agents.find((candidate: any) => candidate.id === termHoverAgentId)
    return agent && !terminalUnavailableReason(agent) ? (agent as TerminalAgent) : null
  }, [agents, termHoverAgentId])

  // Narrowed once here so the pane and its dismiss handler share one id.
  const activeTerminalHoverId = selectedTerminalHoverAgent?.id

  // Close the pane when its agent stops offering a terminal at all — the reason
  // the old scoped check existed, kept without the send-target coupling.
  useEffect(() => {
    if (!termHoverAgentId || selectedTerminalHoverAgent) return
    pickTerminalHover(null)
    setTermHoverPinned(false)
    setTermHoverVisible(false)
  }, [termHoverAgentId, selectedTerminalHoverAgent])

  // Reset auto-pin tracking when the selected terminal agent changes
  useEffect(() => {
    termAutoPinnedRef.current = false
    lastAttentionTsRef.current = null
  }, [termHoverAgentId])

  // (Terminal auto-pin on permission prompts removed — chat cards handle this now)

  // Detect impossible filter: filter is set but no AND group can match any known agent.
  // Suppress ONLY during the brief startup grace window for a freshly minted New Chat agent
  // so genuine broken/nonexistent filters always surface their real warning.
  const filterHasMatchingAgent = useFleetFilterHasMatchingAgent(dnfFilter, frameId)
  const suppressTransientMintWarning = shouldSuppressTransientMintImpossibleFilter({
    pendingMint: convPendingMint,
    activeTargetTokens: [primaryTargetRaw, ...sendTargets].filter(Boolean),
    knownAgents: agents,
  })
  const isImpossibleFilter = filter.length > 0 && !filterHasMatchingAgent && !suppressTransientMintWarning
  const emptyChatOnly = (roomy ? roomyFocus !== 'everything' : chatOnlyDmTraffic) && !rawItems.length && !isImpossibleFilter
  const emptyState = emptyChatOnly && chatEventBufferKey ? emptyChatOnlyState(chatEventBufferKey, historyBoundary) : null
  const emptyAfterFailedRead = !rawItems.length && !!chatEventBufferKey && filter.length > 0
    && chatHistoryStatus(chatEventBufferKey, historyBoundary) === 'error'

  // Switching between All and Direct empties the subscription buffer before
  // its first page arrives. Keep only the displayed rows for that interval,
  // including their speaker labels, scroll position and space below a send.
  const rows = { filterKey, allItems, replySpace, twoPeople, visit, reader: railIdentity.id, agent: composerAgentLabel }
  const previousRows = useRef<(typeof rows & { waiting: boolean }) | null>(null)
  const previous = previousRows.current
  const canKeepRows = roomy && sendTargets.length === 1 && composerTrafficMode !== 'custom'
    && !!composerAgentLabel && !isImpossibleFilter && !homeMessage
  const held = canKeepRows && previous && previous.visit === visit && previous.reader === rows.reader
    && previous.agent === rows.agent && (previous.filterKey !== filterKey || previous.waiting)
    && !rawItems.length && chatHistoryStatus(chatEventBufferKey, historyBoundary, filterKey) === 'loading'
    ? previous : null
  const displayed = held ?? rows
  useLayoutEffect(() => {
    previousRows.current = held ? { ...held, waiting: true }
      : canKeepRows && rawItems.length ? { ...rows, waiting: false } : null
  })

  const { pressFollowedLinkRef, suppressNativeChipClickUntilRef } = useChatMessagePresses(chatLogEl, handleDocLinkClick)

  // --- Chat log drag → ghost pill ---
  // Uses native capture-phase listeners because tldraw intercepts React events
  const DRAG_THRESHOLD = 5
  // UIKit's long-press recognizer defaults to 0.5s; Android's default long-press
  // timeout is 500ms.
  const TOUCH_DRAG_HOLD_MS = 500
  const dragRef = useRef<{
    pillId: string | null
    pillType: string
    value: string
    displayName: string
    color: string
    content?: string
    sourceAgent?: string
    sourceFilter?: string
    sourceMessage?: string
    filePath?: string
    fileUrl?: string
    markdownChip?: boolean
    startX: number
    startY: number
    started: boolean
    captureEl: HTMLElement | null
    pointerId: number
    canvas?: FleetChatDragCanvas
    _onMain?: boolean
    held?: boolean
  } | null>(null)
  // Set by the drag effect below so the unmount-only cleanup can reach the
  // current cancelDrag closure without taking the effect's deps.
  const cancelDragRef = useRef<null | (() => void)>(null)

  // Tears down any hover pane already showing when a drag starts here. Whether a
  // drag is in flight is dragCoordinator.isActive, not a flag of our own.
  const suppressSkillHoverDuringChatDrag = useCallback(() => {
    agentHover.dismiss()
  }, [agentHover])

  // Store agent name maps in refs so native listeners can access current values.
  const agentNamesRef = useRef(agentNames)
  agentNamesRef.current = agentNames
  const agentExactNamesRef = useRef(agentExactNames)
  agentExactNamesRef.current = agentExactNames
  const resolveToFleetIdRef = useRef(resolveToFleetId)
  resolveToFleetIdRef.current = resolveToFleetId

  // Store shape.id in a ref so document-level listeners can access it
  const shapeIdRef = useRef(shape.id)
  shapeIdRef.current = shape.id

  // Track selection state via ref so native capture listeners can read it.
  // useValue makes this reactive — component re-renders when selection changes,
  // keeping isSelectedRef.current fresh. Without this, the ref is always stale
  // because tldraw doesn't re-render shapes on selection changes.
  const isSelectedRef = useRef(false)
  isSelectedRef.current = useValue('isSelected', () => editor.getSelectedShapeIds().includes(shape.id), [editor, shape.id])

  const senderDragEditor = senderDragCanvas?.editor
  const senderDragFrame = senderDragCanvas?.frame
  useEffect(() => {
    const logEl = chatLogEl
    if (!logEl) return

    // Document-level capture listeners: fires before tldraw's tl-container
    // listener can intercept. We scope to this chat by checking if the target
    // is inside our logEl.

    // The element a drag-claim started on — so a no-move TAP on a draggable
    // chip/link can re-fire its click on touch/stylus (see onPointerUp).
    let downTargetEl: HTMLElement | null = null
    let pendingDrag: typeof dragRef.current = null
    let pendingHoldTimer: ReturnType<typeof window.setTimeout> | null = null
    let heldTouchActionEl: HTMLElement | null = null
    let heldTouchActionValue = ''
    const isTouchLikePointer = (e: PointerEvent) => e.pointerType === 'touch' || e.pointerType === 'pen'
    const immediateTouchDragSelector = `.drag-handle, .chat-ts, .pretty-search-ts, .agent-nick, .tool-ref, .md-file-card, .ref-chip, ${CHAT_DOC_LINK_SELECTOR}`

    function clearPendingDrag() {
      if (pendingHoldTimer !== null) {
        window.clearTimeout(pendingHoldTimer)
        pendingHoldTimer = null
      }
      pendingDrag = null
      downTargetEl = null
    }

    function armHeldTouchAction(el: HTMLElement) {
      heldTouchActionEl = el
      heldTouchActionValue = el.style.touchAction
      el.style.touchAction = 'none'
    }

    function restoreHeldTouchAction() {
      if (!heldTouchActionEl) return
      heldTouchActionEl.style.touchAction = heldTouchActionValue
      heldTouchActionEl = null
      heldTouchActionValue = ''
    }

    function claimDrag(drag: NonNullable<typeof dragRef.current>, target: HTMLElement, e: PointerEvent) {
      clearPendingDrag()
      e.stopImmediatePropagation()
      e.preventDefault()
      suppressSkillHoverDuringChatDrag()
      // Let the previous claim clean up its own drag before replacing the ref.
      dragCoordinator.claim(onPointerMove, onPointerUp, cancelDrag, e.pointerId)
      dragRef.current = drag
      downTargetEl = target
    }

    function onPointerDown(e: PointerEvent) {
      const target = e.target as HTMLElement
      if (!logEl!.contains(target)) return
      if (e.button !== 0) return
      if (target.closest('a[href]') && (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey)) return

      // Only proceed with drag logic on draggable elements.
      // Large items (activity cards, code block headers, tool lines) require
      // clicking on their .drag-handle left-edge element. Small inline items
      // (chips, timestamps) are draggable from the whole element.
      const isDraggable = target.closest(
        `.drag-handle, .chat-ts, .tool-ref, .md-file-card, .tlda-card, .build-result-card, .ref-chip-annotation, .ref-chip:not(.ref-chip-annotation), .pretty-search-ts, .agent-nick, ${CHAT_DOC_LINK_SELECTOR}`
      )

      // With the highlight tool, a drag over message text selects words for a
      // mark (or a yank, in black). That selection must happen even when the
      // panel is selected for layout; otherwise TLDraw starts a canvas
      // highlight stroke over the panel and no chat mark is made.
      const highlightSelectsText =
        editor.getCurrentToolId() === 'highlight' && !isDraggable && !!target.closest('.message-body')
      if (isSelectedRef.current && !highlightSelectsText) return

      if (!isDraggable) {
        // Non-drag click — mark handled so tldraw skips setPointerCapture,
        // but let the event propagate to the target so the browser can start
        // text selection naturally (requires user-select:text on .chat-line).
        editor.markEventAsHandled(e)
        return
      }
      editor.markEventAsHandled(e)

      const names = agentNamesRef.current
      const exactNames = agentExactNamesRef.current
      const eventReference = (id: string, fallbackType: string) => {
        if (!id) return null
        const event = liveEvents.find((candidate: any) => String(candidate._dbId ?? candidate.id) === id)
        return canonicalEventReference(event?.type || fallbackType, id)
      }

      let drag: typeof dragRef.current = null

      // Agent nick → drag as agent filter pill. Resolved before every container
      // branch: a name dereferenced inside an activity card, tool line or other
      // container is the same agent label (it shows the agent card on hover), so
      // it drags as the agent, as from the Agents panel, not as its container.
      if (!drag) {
        const nickEl = target.closest('.agent-nick') as HTMLElement
        if (nickEl) {
          const agentId = nickEl.dataset.agentId || ''
          const fallbackName = nickEl.dataset.agentName || agentId.replace('fleet:', '')
          const displayName = names[agentId] || fallbackName
          const exactName = exactNames[agentId] || fallbackName
          senderDragEditor?.markEventAsHandled(e)
          drag = {
            pillId: null, pillType: 'agent' as any, value: exactName,
            displayName, color: ctxRef.current.getAgentColor?.(agentId) || getFleetAgentNickColor(agentId),
            startX: e.clientX, startY: e.clientY,
            started: false, captureEl: logEl, pointerId: e.pointerId,
            canvas: senderDragEditor && senderDragFrame ? { editor: senderDragEditor, frame: senderDragFrame } : undefined,
          }
        }
      }

      const place = drag ? null : chatPlaceLink(target)
      if (place) {
        drag = {
          pillId: null, pillType: 'doc', value: `tlda:${place.placeHref}`,
          displayName: place.title, color: '#9370db', content: place.href,
          startX: e.clientX, startY: e.clientY,
          started: false, captureEl: logEl, pointerId: e.pointerId,
        }
      }
      const reference = chatRecordReference(target)
      if (!drag && reference) {
        drag = {
          pillId: null, pillType: reference.pillType, value: reference.value,
          displayName: reference.element.textContent?.trim() || reference.value,
          color: '#8888a0', content: reference.value,
          startX: e.clientX, startY: e.clientY,
          started: false, captureEl: logEl, pointerId: e.pointerId,
        }
      }

      // Lifecycle cards (delegate, task_done, bounced) — drag from their drag-handle
      {
        const lcCard = target.closest('.lifecycle-card') as HTMLElement
        if (!drag && lcCard && target.closest('.drag-handle')) {
          const chatLine = lcCard.closest('.chat-line') as HTMLElement
          const lcDbId = chatLine?.dataset.msgId || ''
          const lcFrom = chatLine?.dataset.msgFrom || ''
          const lcTs = chatLine?.dataset.msgTs || ''
          const lcType = lcCard.dataset.lcType || 'delegate'
          const lcNick = names[lcFrom] || lcFrom.replace('fleet:', '')
          const lcTime = timeShort(lcTs)
          const lcTitle = lcCard.querySelector('.lc-title')?.textContent || lcType
          drag = {
            pillId: null, pillType: 'msg', value: eventReference(lcDbId, lcType) || `msg:${lcFrom}:${lcTs}`,
            displayName: `${lcNick} ${lcTime} ${lcTitle}`.trim(),
            color: '#c8b060', content: lcCard.textContent?.slice(0, 300)?.trim() || '',
            startX: e.clientX, startY: e.clientY,
            started: false, captureEl: logEl, pointerId: e.pointerId,
          }
        }
      }

      // Timestamp → message reference (works in main chat, search results, thread views)
      {
        const tsEl = target.closest('.chat-ts, .pretty-search-ts, .pretty-ts') as HTMLElement
        if (!drag && tsEl) {
          const line = tsEl.closest('.chat-line, .pretty-search-row, .pretty-thread-msg') as HTMLElement
          if (line) {
            const from = line.dataset.msgFrom || ''
            const ts = line.dataset.msgTs || tsEl.getAttribute('title') || tsEl.textContent || ''
            const dbId = line.dataset.msgId || ''
            const text = line.textContent?.slice(0, 200)?.trim() || ''
            const nick = from ? (names[from] || from.replace('fleet:', '')) : ''
            drag = {
              pillId: null, pillType: 'msg', value: eventReference(dbId, 'chat') || `msg:${from}:${ts}`,
              displayName: `${nick} ${tsEl.textContent || ''} chat`.trim(),
              color: '#8888a0', content: text,
              // Dropped on the canvas, this peels the conversation into a mini
              // chat: the sender's, or this chat's own when the sender is you.
              sourceAgent: from || undefined,
              sourceFilter: JSON.stringify(filterRef.current),
              sourceMessage: dbId || undefined,
              startX: e.clientX, startY: e.clientY,
              started: false, captureEl: logEl, pointerId: e.pointerId,
            }
          }
        }
      }

      // Tool line (individual tool call row in activity card) — must check BEFORE
      // activity card since tool lines are nested inside activity cards.
      if (!drag) {
        const toolLine = target.closest('.tool-line') as HTMLElement
        if (toolLine) {
          const toolName = toolLine.dataset.toolName || toolLine.querySelector('.tool-name')?.textContent || 'tool'
          const toolArg = toolLine.dataset.toolArg || toolLine.querySelector('.tool-arg')?.textContent || ''
          // Get DB ID from the parent activity card + line number for highlighting
          const activityCard = toolLine.closest('.chat-activity-card') as HTMLElement
          const toolDbId = activityCard?.dataset.msgId || ''
          const toolTs = activityCard?.dataset.ts || ''
          const toolNick = names[activityCard?.dataset.agent || ''] || ''
          const toolTime = timeShort(toolTs)
          drag = {
            pillId: null, pillType: 'tool', value: eventReference(toolDbId, 'activity') || `tool:unknown`,
            displayName: `${toolNick} ${toolTime} ${toolName}`.trim(),
            color: '#c8b060', content: toolArg ? `${toolName}: ${toolArg}` : toolName,
            startX: e.clientX, startY: e.clientY,
            started: false, captureEl: logEl, pointerId: e.pointerId,
          }
        }
      }

      // Activity card (only when NOT dragging from inside a tool line or md-file chip)
      if (!drag) {
        const actCard = target.closest('.chat-activity-card') as HTMLElement
        if (actCard && !target.closest('.md-file-card')) {
          const agentId = actCard.dataset.agent || ''
          const ts = actCard.dataset.ts || ''
          const actDbId = actCard.dataset.msgId || ''
          const text = actCard.textContent?.slice(0, 300)?.trim() || ''
          const nick = names[agentId] || agentId.replace('fleet:', '')
          const actTime = timeShort(ts)
          drag = {
            pillId: null, pillType: 'activity', value: eventReference(actDbId, 'activity') || `activity:${agentId}:${ts}`,
            displayName: `${nick} ${actTime} activity`.trim(),
            color: '#c8b060', content: text,
            startX: e.clientX, startY: e.clientY,
            started: false, captureEl: logEl, pointerId: e.pointerId,
          }
        }
      }

      // Code block header (but not the copy button or md-file chip — let those through)
      if (!drag) {
        const codeHeader = target.closest('.code-block-header') as HTMLElement
        if (codeHeader && !target.closest('.code-block-copy') && !target.closest('.md-file-card')) {
          const wrap = codeHeader.closest('.code-block-wrap')
          const code = wrap?.querySelector('pre code')
          if (code) {
            const langEl = codeHeader.querySelector('.code-block-lang')
            drag = {
              pillId: null, pillType: 'code', value: 'code',
              displayName: langEl?.textContent || 'code',
              color: '#6aafb0', content: code.textContent || '',
              startX: e.clientX, startY: e.clientY,
              started: false, captureEl: logEl, pointerId: e.pointerId,
            }
          }
        }
      }

      // Tool ref
      if (!drag) {
        const toolRef = target.closest('.tool-ref') as HTMLElement
        if (toolRef) {
          const preview = toolRef.querySelector('.tool-ref-preview')
          drag = {
            pillId: null, pillType: 'tool', value: 'tool',
            displayName: toolRef.querySelector('.tool-ref-type')?.textContent || 'tool',
            color: '#c8b060', content: (preview?.textContent || toolRef.textContent || '').trim(),
            startX: e.clientX, startY: e.clientY,
            started: false, captureEl: logEl, pointerId: e.pointerId,
          }
        }
      }

      // MD file card → drag as a doc reference
      if (!drag) {
        const mdCard = target.closest('.md-file-card') as HTMLElement
        if (mdCard) {
          const filePath = mdCard.dataset.path || ''
          const fileUrl = mdCard.dataset.url || ''
          const name = chipFileTitle(filePath) || 'file'
          const wrap = mdCard.closest('.code-block-wrap')
          const source = wrap?.querySelector('template.code-block-copy-source') as HTMLTemplateElement | null
          const markdown = source?.content.textContent || filePath
          const value = `file:${filePath}`
          // The drop resolves the file through the same chain as clicking the
          // chip (the live versioned document via the parts resolve), so the
          // drag carries the same identity a click reads.
          const chatLine = mdCard.closest('[data-msg-from]') as HTMLElement | null
          drag = {
            pillId: null, pillType: 'doc' as any, value,
            displayName: name, color: '#63a0db', content: markdown,
            filePath, fileUrl, sourceAgent: chatLine?.dataset.msgFrom || undefined, sourceMessage: chatLine?.dataset.msgId,
            markdownChip: true,
            startX: e.clientX, startY: e.clientY,
            started: false, captureEl: logEl, pointerId: e.pointerId,
          }
        }
      }
      if (!drag) {
        const tldaCard = target.closest('.tlda-card') as HTMLElement
        if (tldaCard) {
          const tldaSrc = tldaCard.dataset.tldaSrc || ''
          const projectName = tldaCard.querySelector('.doc-name')?.textContent || ''
          // Use 'tlda:URL' to carry the full src URL for inline-doc creation
          drag = {
            pillId: null, pillType: 'doc' as any, value: `tlda:${tldaSrc}`,
            displayName: projectName, color: '#9370db', content: projectName,
            startX: e.clientX, startY: e.clientY,
            started: false, captureEl: logEl, pointerId: e.pointerId,
          }
        }
      }

      // Annotation ref-chip → drag as note (creates collapsed math-note on canvas drop)
      if (!drag) {
        const refChip = target.closest('.ref-chip-annotation') as HTMLElement
        if (refChip) {
          // Get label text excluding location badge and dot elements
          const clone = refChip.cloneNode(true) as HTMLElement
          clone.querySelectorAll('.ref-chip-loc, .ref-chip-dot, .ref-chip-preview').forEach(el => el.remove())
          const label = clone.textContent?.trim() || 'note'
          // Use the stored token (contains embedded shapeId for new chips)
          const token = refChip.dataset.token || `«annotation:${label}»`
          const embShapeId = token.match(/#(shape:[^»]+)»/)?.[1]
          const srcShape = embShapeId ? editor.getShape(embShapeId as any) as any : null
          const dotEl = refChip.querySelector('.ref-chip-dot') as HTMLElement | null
          const chipColor = dotEl?.style.background || srcShape?.props?.color || '#3b82f6'
          drag = {
            pillId: null, pillType: 'annotation' as any, value: token,
            displayName: label, color: chipColor,
            content: srcShape?.props?.text || label,
            startX: e.clientX, startY: e.clientY,
            started: false, captureEl: logEl, pointerId: e.pointerId,
          }
        }
      }

      // File ref-chip → drag as note (creates collapsed math-note on canvas drop)
      if (!drag) {
        const fileChip = target.closest('.ref-chip:not(.ref-chip-annotation)') as HTMLElement
        if (fileChip) {
          const filePath = fileChip.dataset.path || ''
          const token = filePath ? `file:${filePath}` : (fileChip.dataset.token || '')
          const fileUrl = fileChip.dataset.url || ''
          const clone = fileChip.cloneNode(true) as HTMLElement
          clone.querySelectorAll('.ref-chip-preview').forEach(el => el.remove())
          const label = clone.textContent?.trim() || 'file'
          // Fetch file content from URL for the drop (async, updates content before drop)
          // Resolve absolute image paths in the markdown; warn about relative paths
          let fileContent = label
          if (fileUrl) {
            fetch(fileUrl).then(r => r.ok ? r.text() : label).then(async (text) => {
              const imgRe = /!\[([^\]]*)\]\(([^)]+)\)/g
              let resolved = text
              let hasUnresolved = false
              const uploads: Promise<void>[] = []
              let match: RegExpExecArray | null
              while ((match = imgRe.exec(text)) !== null) {
                const imgPath = match[2]
                if (imgPath.startsWith('http')) continue
                if (!imgPath.startsWith('/')) { hasUnresolved = true; continue }
                uploads.push((async () => {
                  try {
                    const readRes = await fetch(`/api/read-file?path=${encodeURIComponent(imgPath)}`)
                    if (!readRes.ok) { hasUnresolved = true; return }
                    const blob = await readRes.blob()
                    const fd = new FormData()
                    fd.append('file', blob, imgPath.split('/').pop() || 'image.png')
                    const upRes = await fetch(`${FLEET_API}/api/upload`, { method: 'POST', body: fd })
                    if (!upRes.ok) { hasUnresolved = true; return }
                    const { url } = await upRes.json()
                    resolved = resolved.split(`](${imgPath})`).join(`](${FLEET_API}${url})`)
                  } catch { hasUnresolved = true }
                })())
              }
              await Promise.all(uploads)
              if (hasUnresolved) {
                resolved += '\n\n⚠️ Some embedded images couldn\'t be resolved. Drag the containing folder instead of the file to include all images.'
              }
              if (dragRef.current) dragRef.current.content = resolved
            }).catch(e => console.warn('[fleet-chat] file content resolve failed:', e.message))
          }
          const chatLine = fileChip.closest('[data-msg-from]') as HTMLElement | null
          drag = {
            pillId: null, pillType: filePath ? 'doc' : 'file', value: token,
            displayName: label, color: '#9370db',
            content: fileContent, sourceAgent: chatLine?.dataset.msgFrom || undefined, sourceMessage: chatLine?.dataset.msgId,
            filePath, fileUrl,
            markdownChip: /\.(?:md|markdown)(?:$|[?#])/i.test(fileUrl || filePath),
            startX: e.clientX, startY: e.clientY,
            started: false, captureEl: logEl, pointerId: e.pointerId,
          }
        }
      }

      if (!drag) return

      if (isTouchLikePointer(e) && !target.closest(immediateTouchDragSelector)) {
        pendingDrag = drag
        downTargetEl = target
        pendingHoldTimer = window.setTimeout(() => {
          pendingHoldTimer = null
          const heldDrag = pendingDrag
          const heldTarget = downTargetEl
          if (!heldDrag || !heldTarget) return
          pendingDrag = null
          downTargetEl = null
          heldDrag.held = true
          armHeldTouchAction(heldTarget)
          claimDrag(heldDrag, heldTarget, e)
        }, TOUCH_DRAG_HOLD_MS)
        return
      }
      claimDrag(drag, target, e)
    }

    function onPendingPointerMove(e: PointerEvent) {
      const drag = pendingDrag
      if (!drag || e.pointerId !== drag.pointerId) return
      const dx = e.clientX - drag.startX
      const dy = e.clientY - drag.startY
      if (Math.abs(dx) < DRAG_THRESHOLD && Math.abs(dy) < DRAG_THRESHOLD) return
      clearPendingDrag()
    }

    function clearPendingPointer(e: PointerEvent) {
      const drag = pendingDrag
      if (!drag || e.pointerId !== drag.pointerId) return
      clearPendingDrag()
    }

    function cancelDrag() {
      const drag = dragRef.current
      dragRef.current = null
      restoreHeldTouchAction()
      // Now that a chat drag enters the WM drop system, a cancelled one has to
      // leave it too, or the filter zone keeps the preview it was showing.
      cancelWMDrop()
      if (drag?.pillId) {
        const mainEditor = (window as TldrawEditorWindow).__tldraw_editor__
        const onMain = !!drag._onMain
        const deleteEditor = onMain && mainEditor ? mainEditor : drag.canvas?.editor ?? editor
        // Delete (and so record) before clearing ACTIVE — see fleet-pill-forensics.
        deleteFleetPill(deleteEditor, drag.pillId as TLShapeId, 'drag-cancel', { surface: 'chat' })
        markFleetPillInactive(String(drag.pillId))
      }
      const shapeEl = logEl!.closest('.fleet-shape') as HTMLElement | null
      if (shapeEl) shapeEl.style.boxShadow = ''
    }

    // Every preview shape for one drag carries the same meta, including the two
    // re-creations at the panel/main membrane. The main→panel re-creation used to
    // build no meta at all, so a chip dragged out of the chat and back in lost
    // markdownChip and filePath and stopped being a markdown chip on drop.
    function dragPreviewMeta(drag: NonNullable<typeof dragRef.current>) {
      return {
        ...(drag.sourceAgent ? { sourceAgent: drag.sourceAgent } : {}),
        ...(drag.sourceFilter ? { sourceFilter: drag.sourceFilter } : {}),
        ...(drag.sourceMessage ? { sourceMessage: drag.sourceMessage } : {}),
        ...(drag.filePath ? { filePath: drag.filePath } : {}),
        ...(drag.fileUrl ? { fileUrl: drag.fileUrl } : {}),
        ...(drag.markdownChip ? { markdownChip: true } : {}),
        // What the ghost renders. Bounded: this rides on a synced shape. A chip
        // outside a code block has no source template, and there `content` is
        // the file path — a path is not a preview of the document, so the ghost
        // shows its frame and title alone rather than the path as a body.
        ...(drag.markdownChip && drag.content && drag.content !== drag.filePath && drag.content !== drag.value
          ? { markdownPreview: drag.content.slice(0, 2000) }
          : {}),
      }
    }

    function onPointerMove(e: PointerEvent) {
      const drag = dragRef.current
      if (!drag) return
      const dragEditor = drag.canvas?.editor ?? editor
      const frame = drag.canvas?.frame ?? interactionFrame
      // stopImmediatePropagation/preventDefault handled by dragCoordinator
      const dx = e.clientX - drag.startX
      const dy = e.clientY - drag.startY
      if (!drag.started) {
        if (Math.abs(dx) < DRAG_THRESHOLD && Math.abs(dy) < DRAG_THRESHOLD) return
        drag.started = true
        const pagePos = fleetPointerEventPagePoint(dragEditor, frame, e)
        const pillId = createShapeId()
        dragEditor.createShape({
          id: pillId,
          type: 'fleet-pill' as any,
          x: pagePos.x - 35,
          y: pagePos.y - 9,
          props: transientFleetPillProps({
            w: 70, h: 18,
            pillType: drag.pillType,
            value: drag.value,
            displayName: drag.displayName,
            color: drag.color,
          }),
          meta: dragPreviewMeta(drag),
        })
        drag.pillId = pillId as unknown as string
        markFleetPillActive(String(pillId))
        // Reset tldraw's state machine via API — avoids cancelling the real pointer stream.
        dragEditor.cancel()
      }
      if (drag.pillId) {
        const pagePos = fleetPointerEventPagePoint(dragEditor, frame, e)
        dragEditor.updateShape({
          id: drag.pillId as any,
          type: 'fleet-pill' as any,
          x: pagePos.x - 35,
          y: pagePos.y - 9,
        })
        // Offer the drag to the WM drop system, exactly as FleetAgentsShape does.
        // Without this a pill dragged out of a chat never enters that system at
        // all, so the filter drop zones never preview and never resolve — which is
        // the whole of "dragging a pill from the agents panel filters, dragging the
        // same pill from a chat does nothing". The zone's own `accepts` limits this
        // to agent/label/team pills, so doc, file, annotation and markdown chips
        // still fall through to dropPillOnTarget untouched.
        updateWMDrop({
          kind: 'fleet-pill',
          data: {
            editor: dragEditor,
            pillId: String(drag.pillId),
            pillType: drag.pillType,
            value: drag.value,
            displayName: drag.displayName,
            pagePoint: pagePos,
          },
        }, { x: e.clientX, y: e.clientY })
      }

      // Membrane handoff: when pointer leaves the chat, move the pill
      // from the panel editor to the main editor (and vice versa)
      const isMembraneType = drag.pillType === 'doc' || drag.pillType === 'annotation' || drag.pillType === 'file'
      if (drag.started && isMembraneType && drag.pillId) {
        const mainEditor = (window as any).__tldraw_editor__ as any
        const chatEl = logEl!.closest('[data-shape-id]') as HTMLElement | null
        const chatRect = chatEl?.getBoundingClientRect()
        const outside = chatRect && (
          e.clientX < chatRect.left || e.clientX > chatRect.right ||
          e.clientY < chatRect.top || e.clientY > chatRect.bottom
        )
        const movePill = (targetEditor: Editor, x: number, y: number) => {
          const update = {
            id: drag.pillId as TLShapeId,
            type: 'fleet-pill',
            x,
            y,
          } as unknown as Parameters<typeof targetEditor.updateShape>[0]
          targetEditor.updateShape(update)
        }

        if (mainEditor === editor) {
          const onMain = !!drag._onMain
          if (outside && !onMain) {
            const mainPos = clientPointToPage(mainEditor, { x: e.clientX, y: e.clientY })
            movePill(mainEditor, mainPos.x - 5, mainPos.y - 5)
            drag._onMain = true
            return
          } else if (!outside && onMain) {
            const panelPos = fleetPointerEventPagePoint(editor, frame, e)
            movePill(editor, panelPos.x - 35, panelPos.y - 9)
            drag._onMain = false
          } else if (onMain) {
            const mainPos = clientPointToPage(mainEditor, { x: e.clientX, y: e.clientY })
            movePill(mainEditor, mainPos.x - 5, mainPos.y - 5)
            return
          }
        } else if (mainEditor) {
          const onMain = !!drag._onMain
          if (outside && !onMain) {
            // Handoff: panel → main
            try {
              deleteFleetPill(editor, drag.pillId as TLShapeId, 'editor-handoff', { surface: 'chat' })
            } catch {
              // Drag-preview cleanup has no owned non-modal surface here. Do not
              // create the second preview if deleting the first one failed.
              return
            }
            const mainPos = clientPointToPage(mainEditor, { x: e.clientX, y: e.clientY })
            mainEditor.createShape({
              id: drag.pillId as any,
              type: 'fleet-pill' as any,
              x: mainPos.x - 5,
              y: mainPos.y - 5,
              props: transientFleetPillProps({
                w: 10, h: 10,
                pillType: drag.pillType,
                value: drag.value,
                displayName: drag.displayName,
                color: drag.color,
              }),
              meta: dragPreviewMeta(drag),
            })
            drag._onMain = true
          } else if (!outside && onMain) {
            // Handoff back: main → panel
            try {
              deleteFleetPill(mainEditor, drag.pillId as TLShapeId, 'editor-handoff', { surface: 'chat' })
            } catch {
              // Drag-preview cleanup has no owned non-modal surface here. Do not
              // create the second preview if deleting the first one failed.
              return
            }
            const panelPos = fleetPointerEventPagePoint(editor, frame, e)
            editor.createShape({
              id: drag.pillId as any,
              type: 'fleet-pill' as any,
              x: panelPos.x - 35,
              y: panelPos.y - 9,
              props: transientFleetPillProps({
                w: 70, h: 18,  // chip form inside panel
                pillType: drag.pillType,
                value: drag.value,
                displayName: drag.displayName,
                color: drag.color,
              }),
              meta: dragPreviewMeta(drag),
            })
            drag._onMain = false
          } else if (onMain) {
            // Move on main editor
            const mainPos = clientPointToPage(mainEditor, { x: e.clientX, y: e.clientY })
            mainEditor.updateShape({
              id: drag.pillId as any,
              type: 'fleet-pill' as any,
              x: mainPos.x - 5,
              y: mainPos.y - 5,
            })
            // Skip the panel updateShape below
            return
          }
        }
      }

      // Membrane glow: when dragging an annotation/doc pill near the fleet-chat edge
      if (drag.started && (drag.pillType === 'annotation' || drag.pillType === 'doc')) {
        const shapeEl = logEl!.closest('.fleet-shape') as HTMLElement | null
        if (shapeEl) {
          const rect = shapeEl.getBoundingClientRect()
          const edgeDist = Math.min(
            e.clientX - rect.left, rect.right - e.clientX,
            e.clientY - rect.top, rect.bottom - e.clientY,
          )
          const inside = e.clientX >= rect.left && e.clientX <= rect.right &&
                         e.clientY >= rect.top && e.clientY <= rect.bottom
          if (inside && edgeDist < 60) {
            const intensity = Math.max(0, 1 - edgeDist / 60)
            shapeEl.style.boxShadow = `0 0 ${12 + intensity * 12}px rgba(59, 130, 246, ${0.1 + intensity * 0.35})`
          } else {
            shapeEl.style.boxShadow = ''
          }
        }
      }
    }

    function onPointerUp(e: PointerEvent) {
      // Coordinator handles listener cleanup and stopImmediatePropagation
      const drag = dragRef.current
      if (!drag) return
      // Clear membrane glow
      const shapeEl = logEl!.closest('.fleet-shape') as HTMLElement | null
      if (shapeEl) shapeEl.style.boxShadow = ''
      dragRef.current = null
      restoreHeldTouchAction()
      suppressNativeChipClickUntilRef.current = Date.now() + 700
      pressFollowedLinkRef.current = false
      if (!drag.started) {
        if (drag.held) {
          downTargetEl = null
          return
        }
        // No drag happened = a TAP on a draggable chip/link. This handler claimed
        // the pointer (capture-phase stopImmediatePropagation on pointerdown), so
        // the element's own click handler may never run. Open the chip directly
        // for every pointer type; suppress a follow-up native mouse click if the
        // browser still emits one.
        if (downTargetEl) {
          pressFollowedLinkRef.current = followChatLinkRef.current(downTargetEl) === 'opened'
        }
        downTargetEl = null
        return
      }
      downTargetEl = null
      if (!drag.pillId) return
      markFleetPillInactive(String(drag.pillId))

      const onMain = !!drag._onMain
      const mainEditor = (window as TldrawEditorWindow).__tldraw_editor__
      const dropEditor = (onMain && mainEditor) ? mainEditor : drag.canvas?.editor ?? editor
      // The drag left this panel and landed on the main canvas, so it is a main
      // canvas gesture from here on. The frame has to move with the point: the
      // conversion below and everything downstream — the drop's hit test, its
      // page/client round trips — must be told the same frame, or the point is
      // in one and the probe is in another.
      const dropFrame = onMain ? fleetInteractionFrame(dropEditor, undefined) : (drag.canvas?.frame ?? interactionFrame)
      const pagePos = fleetPointerEventPagePoint(dropEditor, dropFrame, e)
      // Give a registered WM drop target — the chat filter zones — first refusal,
      // then fall back. This is the same order FleetAgentsShape uses, and the
      // fallback is what keeps every other pill type behaving as before: a zone
      // that does not accept this payload returns false and dropPillOnTarget runs.
      const handledByDropTarget = finishWMDrop({
        kind: 'fleet-pill',
        data: {
          editor: dropEditor,
          pillId: String(drag.pillId),
          pillType: drag.pillType,
          value: drag.value,
          displayName: drag.displayName,
          pagePoint: pagePos,
        },
      }, { x: e.clientX, y: e.clientY })
      if (!handledByDropTarget) {
        dropPillOnTarget(
          dropEditor,
          drag.pillId as TLShapeId,
          drag.value,
          pagePos,
          dropFrame,
          drag.content,
          (message: string) => addToast({ title: message, severity: 'error' }),
        )
      }
      try {
        deleteFleetPill(dropEditor, drag.pillId as TLShapeId, 'drag-drop', { surface: 'chat' })
      } catch {
        // The drop already ran; leftover transient preview cleanup has no owned
        // non-modal surface in this drag coordinator.
      }
    }

    document.addEventListener('pointerdown', onPointerDown, { capture: true })
    document.addEventListener('pointermove', onPendingPointerMove, { capture: true })
    document.addEventListener('pointerup', clearPendingPointer, { capture: true })
    document.addEventListener('pointercancel', clearPendingPointer, { capture: true })
    cancelDragRef.current = cancelDrag

    return () => {
      clearPendingDrag()
      restoreHeldTouchAction()
      document.removeEventListener('pointerdown', onPointerDown, { capture: true })
      document.removeEventListener('pointermove', onPendingPointerMove, { capture: true })
      document.removeEventListener('pointerup', clearPendingPointer, { capture: true })
      document.removeEventListener('pointercancel', clearPendingPointer, { capture: true })
    }
  }, [addToast, chatLogEl, editor, interactionFrame, senderDragEditor, senderDragFrame, suppressSkillHoverDuringChatDrag])

  // Deleting an in-flight pill belongs to unmount alone, so it is its own effect.
  // It used to sit in the cleanup above, which re-runs on every dep change --
  // and chatLogEl is a dep. Dragging a pill over a chat opens filter mode, filter
  // mode unmounts the message list, the scroller's ref callback sets chatLogEl to
  // null, and the cleanup fired mid-drag and deleted the pill the user was still
  // holding. A drag is owned by the document-level dragCoordinator, so swapping
  // the log element out from under it is not a reason to end it.
  useEffect(() => () => {
    if (dragRef.current) cancelDragBeforeRelease(() => cancelDragRef.current?.(), () => dragCoordinator.release())
  }, [])

  // --- chatInsertBus listener: content drops insert into textarea ---
  useEffect(() => {
    const handler = (e: Event) => {
      const { chatId, text, owner, focus } = (e as CustomEvent).detail
      if (chatId && chatId !== shape.id) return
      if (owner && !sendTargetsRef.current.includes(owner)) return
      const ta = inputRef.current as HTMLTextAreaElement | null
      if (!ta) return
      const pos = ta.selectionStart ?? ta.value.length
      const before = ta.value.slice(0, pos)
      const after = ta.value.slice(pos)
      const insert = (before && !before.endsWith('\n') ? '\n' : '') + text + (after && !after.startsWith('\n') ? '\n' : '')
      ta.value = before + insert + after
      // Recorded as a draft like any other edit to the field.
      ta.dispatchEvent(new Event('input', { bubbles: true }))
      if (focus !== false) ta.focus()
    }
    const filterHandler = (e: Event) => {
      const { chatId } = (e as CustomEvent).detail
      if (chatId !== shape.id) return
      pendingFilterVoiceClaimRef.current = true
      setFilterOpen(false)
      setFilterOpenByPill(false)
      const ta = inputRef.current as HTMLTextAreaElement | null
      if (ta) {
        setVoiceTarget(ta, composerVoiceTargetSnapshotRef.current?.() ?? undefined)
      }
    }
    // SEND drops address without touching the read filter: same post-drop UX
    // (close the overlay, voice follows the new addressing) under its own
    // honest event name.
    const sendTargetsHandler = (e: Event) => {
      const { chatId } = (e as CustomEvent).detail
      if (chatId !== shape.id) return
      pendingFilterVoiceClaimRef.current = true
      setFilterOpen(false)
      setFilterOpenByPill(false)
      const ta = inputRef.current as HTMLTextAreaElement | null
      if (ta) {
        setVoiceTarget(ta, composerVoiceTargetSnapshotRef.current?.() ?? undefined)
      }
    }
    // An existing chat chosen as the place to talk to someone takes the input.
    const focusHandler = (e: Event) => {
      if ((e as CustomEvent).detail?.chatId !== shape.id) return
      const ta = inputRef.current as HTMLTextAreaElement | null
      if (!ta) return
      ta.focus()
      setVoiceTarget(ta, composerVoiceTargetSnapshotRef.current?.() ?? undefined)
    }
    chatInsertBus.addEventListener('insert', handler)
    chatInsertBus.addEventListener('filter-applied', filterHandler)
    chatInsertBus.addEventListener('send-targets-applied', sendTargetsHandler)
    chatInsertBus.addEventListener('focus-input', focusHandler)
    return () => {
      chatInsertBus.removeEventListener('insert', handler)
      chatInsertBus.removeEventListener('filter-applied', filterHandler)
      chatInsertBus.removeEventListener('send-targets-applied', sendTargetsHandler)
      chatInsertBus.removeEventListener('focus-input', focusHandler)
    }
  }, [shape.id])

  const prevFilterVoiceStateRef = useRef({ filterKey, filterOpen })
  useEffect(() => {
    const prev = prevFilterVoiceStateRef.current
    const filterEditedWhileOpen = (prev.filterOpen || filterOpen) && prev.filterKey !== filterKey
    const filterOverlayClosed = prev.filterOpen && !filterOpen && !filterOpenByPill
    prevFilterVoiceStateRef.current = { filterKey, filterOpen }
    if (filterEditedWhileOpen || filterOverlayClosed) {
      pendingFilterVoiceClaimRef.current = true
    }
    if (!pendingFilterVoiceClaimRef.current) return
    const ta = inputRef.current as HTMLTextAreaElement | null
    if (!ta) return
    pendingFilterVoiceClaimRef.current = false
    setVoiceTarget(ta, composerVoiceTargetSnapshotRef.current?.() ?? undefined)
  }, [filterKey, sendTargetsKey, filterOpen, filterOpenByPill])

  // Auto-focus textarea + start voice when a bullet tap targets this chat
  useEffect(() => {
    if (activeBullets.length === 0) return
    const myTargets = sendTargetsRef.current
    // A bullet chosen by finger or pen is quoted, not dictated into.
    const relevant = bulletsAskForDictation(activeBullets, myTargets)
    if (!relevant) return
    const ta = inputRef.current as HTMLTextAreaElement | null
    if (!ta || ta.getBoundingClientRect().width === 0) return
    ta.focus()
    if (!isRecording()) toggleRecording()
  }, [activeBullets])

  // Purple lozenges per dragged file (picture glyph for images, document glyph
  // otherwise), shown while a file is dragged over the field.
  const dropGhost = (dragLozenges || shapeDropActive) && (
    <div className="fleet-drop-ghost">
      {(dragLozenges ?? ['file']).map((kind, i) => (
        <span key={i} className="fleet-drop-lozenge">
          {kind === 'image' ? (
            <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3">
              <rect x="1.5" y="2.5" width="13" height="11" rx="1.5" />
              <circle cx="5.5" cy="6" r="1.3" fill="currentColor" stroke="none" />
              <path d="M2 12 L6 8 L9 11 L11 9 L14 12" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          ) : (
            <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3">
              <path d="M4 1.5 H9.5 L13 5 V14 a0.5 0.5 0 0 1 -0.5 0.5 H4 a0.5 0.5 0 0 1 -0.5 -0.5 V2 a0.5 0.5 0 0 1 0.5 -0.5 Z" strokeLinejoin="round" />
              <path d="M9.5 1.5 V5 H13" strokeLinejoin="round" />
            </svg>
          )}
        </span>
      ))}
    </div>
  )
  const submitComposer = () => {
    const target = composerVoiceTargetSnapshotRef.current?.()
    if (!target) {
      sendTapLog('submit without composer handle')
      if (roomy) setConvDictFailure('The message box isn’t ready')
      return
    }
    if (sendingVoice) return
    // A device retry resets the sound meter. It does not erase earlier words.
    if (convDictatingRef.current && !dictation.current?.heard && !getVoiceStatusSnapshot().soundPending &&
        !convDictBufferRef.current.trim() && !inputRef.current?.value.trim()) {
      setConvDictFailure('Nothing heard yet')
      return
    }
    const submit = target.captureSubmit()
    const send = () => {
      const accepted = submit()
      sendTapLog('submit', { accepted })
      const field = inputRef.current
      if (roomy && field?.dataset.composerDraftKey === composerDraftKey) {
        setConvDictFailure(accepted ? null : field.value.trim() ? 'Waiting for the previous send' : 'Nothing heard yet')
      }
    }
    // If the checkmark just asked for the last words, join that same request.
    const stopping = convDictStoppingRef.current
    if (stopping?.key === composerDraftKey) {
      stopping.send ??= send
      setFinishingVoice({ key: composerDraftKey, sending: true })
    } else if (convDictatingRef.current) finishConversationalDictation(send)
    else finishVoice(send, true)
  }
  // Roomy's + menu does what Compact's rail does, through the same actions.
  const composerMenuAction = (action: string, value: string | null = null) => {
    setConvAddMenuOpen(false)
    activateComposerRailAction(action, value)
  }

  const pressRoomyMic = () => {
    setConvAddMenuOpen(false)
    if (convDictating) {
      const stopping = convDictStoppingRef.current
      if (stopping?.key === composerDraftKey && stopping.keepRecording) {
        stopping.keepRecording = false
        setConvDictating(false)
        stopPendingVoiceInput(stopping.key)
        return
      }
      const { retryMic, paused, stopAfterRetry, micOpening } = getVoiceStatusSnapshot()
      const session = dictation.current
      if (retryMic || paused || stopAfterRetry) toggleRecording()
      else if (convDictRetry && session) {
        session.startedAt = Date.now()
        session.retried = false
        setConvDictRetry(false)
        setConvDictFailure(null)
        retryQuietMicrophone(session.applyEdit)
      } else if (session && !micOpening && Date.now() - session.startedAt >= 500) {
        finishConversationalDictation()
      }
    }
    else if (convLiveVoice) toggleComposerVoice()
    else startConversationalDictation()
  }

  return (
    <HTMLContainer
      style={{
        width: w,
        height: h,
        pointerEvents: 'all',
        overflow: 'visible',
      }}
    >
      <div
        ref={setShapeContainer}
        // A right-click on a chat link belongs to the browser, not to the
        // canvas menu. tldraw wraps the canvas in a Radix ContextMenu.Trigger
        // that preventDefaults every contextmenu in its subtree, so without
        // this a real `<a href>` loses Copy Link. Stopping here, inside the
        // panel, leaves tldraw's menu untouched everywhere else.
        // Its canvas also synthesizes a context menu from right-pointer-up,
        // so the link's pointer gesture must stay inside the panel too.
        // One rule for every control in the chat: a pointerdown that reaches the
        // canvas makes it take pointer capture, the pointerup then lands on
        // .tl-canvas, and the control's onPointerUp never runs. That was a
        // per-control opt-out until 2026-11-10, when "reanimate?" lacked it and
        // a click on it sent nothing. Likewise, a single-finger touchstart/touchend
        // that bubbles to .tl-canvas hits tldraw's useCanvasEvents preventDefault(),
        // suppressing native touch click synthesis on every <button> (such as
        // .activity-header, .reasoning-expand, .schedule-loop-toggle, etc.).
        // Stopping bubble propagation only (never preventDefault) keeps native
        // touch scrolling and capture-phase multi-finger HUD gestures intact.
        onPointerDown={(event) => {
          if ((event.target as Element | null)?.closest?.(CHAT_CONTROL_SELECTOR)) stopEventPropagation(event)
          if (event.button === 2) allowNativeLinkContextMenu(event)
        }}
        onPointerUp={(event) => { if (event.button === 2) allowNativeLinkContextMenu(event) }}
        onTouchStart={(event) => {
          if (isSingleTouchOnControl(event.target, event.touches.length, event.changedTouches.length, 'start')) {
            stopEventPropagation(event)
          }
        }}
        onTouchEnd={(event) => {
          if (isSingleTouchOnControl(event.target, event.touches.length, event.changedTouches.length, 'end')) {
            stopEventPropagation(event)
          }
        }}
        onContextMenu={allowNativeLinkContextMenu}
        className={`fleet-shape fleet-chat-shape${miniChatClassName(shape)}${highlighterActive ? ' fleet-highlight-mode' : ''}${roomy ? ` fleet-chat-shape--roomy${displayed.twoPeople ? ' fleet-chat-shape--two-people' : ''}` : ''}`}
        data-chat-presentation={presentation}
        data-focus={roomyFocus ?? undefined}
        style={{
          ...fleetStyleVars,
          ...(roomy ? readabilityStyleVars(undefined, ROOMY_TEXT_STEP) : {}),
          width: '100%',
          height: '100%',
          display: 'flex',
          flexDirection: 'column',
          borderRadius: 0,
          fontSize: 'var(--fleet-font-body, var(--fleet-base-font, 11px))',
          overflow: 'visible',
          fontFamily: "'Helvetica Neue', 'Helvetica', 'Arial', sans-serif",
          fontWeight: 300,
          lineHeight: 1.4,
          position: 'relative',
        }}
      >
        {/* Zero-height anchor for the terminal pane, which opens downward from
            its anchor's bottom edge: in a maximized chat below the
            composer would be off screen, so the pane hangs from the top
            instead. The pull-down affordance that used to live here is gone
            (people kept triggering it by accident); the composer's terminal
            button is the only way to open the pane. */}
        {maximize?.maximized && <div ref={terminalTopRef} className="index-chat-top-edge" />}
        <FleetPanelButtonGroup editor={editor} shape={shape} maximize={maximize}>
          {homeMessage && (
            <button
              className="fleet-home-btn"
              onPointerUp={(e) => {
                stopEventPropagation(e)
                anchoredListRef.current?.scrollToKey(homeMessage)
              }}
              title="Back to the message this was peeled from"
            >⌂</button>
          )}
          {!isMiniChat && <button
            className="fleet-filter-btn"
            onPointerUp={(e) => {
              stopEventPropagation(e)
              setFilterOpen(prev => !prev)
            }}
            title="Edit traffic filter"
          >
            {filterOpen
              ? <svg width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M2 2h12v9H6l-4 3v-3z"/></svg>
              : <svg width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M1 2h14M3 7h10M6 12h4"/></svg>
            }
          </button>}
        </FleetPanelButtonGroup>

        <div
          className={filterOpen ? 'fleet-chat-body fleet-chat-body-filtering' : 'fleet-chat-body'}
          style={{ flex: 1, minHeight: 0, position: 'relative', display: 'flex', flexDirection: 'column' }}
        >
          {(roomyFocus || showUnreadRail) && (
            <FleetUnreadAgentRail
              unreadCounts={unreadRailCounts}
              displayedUnreadSenderIds={roomy ? activeConversationalParticipantIds : effectiveDisplayedUnreadSenderIds}
              chatAgent={moveTarget}
              startDrag={startUnreadRailDrag}
              onSelectAgent={roomyFocus ? selectConversationalAgent : moveChatToAgent}
              grabbing={unreadRailGrabbing}
              roomy={roomyFocus ? {
                agentId: primaryAgentId,
                agents,
                focus: roomyFocus,
                onFocusChange: value => {
                  if (standalone) setVisitFocus(value)
                  setRoomyFocus(panelKey ?? conversationKey, value)
                },
                hasOtherUnread: otherUnreadSenderIds.size > 0,
                isCreatingChat: convCreatingChat,
                newChatError: convNewChatError,
                onNewChat: handleConversationalNewChat,
              } : undefined}
            />
          )}
          {/* Filter editing covers the durable reader without replacing it. */}
          {filterOpen && (
            <div className="fleet-filter-mode-overlay" style={{ flexDirection: 'column' }}>
              <FleetChatFilterMode
                tasks={tasks}
                filter={filter}
                sendTargets={sendTargets}
                shapeId={shape.id}
                editor={editor}
                externalPillOver={pillOver}
                onClose={() => { setFilterOpen(false); setFilterOpenByPill(false) }}
              />
              <ChatToFile recipients={sendTargets} project={doc?.projectName} />
            </div>
          )}

          <>
              {moveReview && (
                <AgentMoveReview key={moveReview.id} agent={agentById.get(moveReview.id)}
                  project={moveReview.project} close={() => setMoveReview(null)} />
              )}
              <MessageList
                ref={anchoredListRef}
                items={displayed.allItems}
                replySpace={displayed.replySpace}
                maximized={maximize?.maximized}
                itemClassName={item => [item._divider && 'queue-divider', item.turn && 'conv-turn', item.afterGap && 'conv-gap', item.answer && 'conv-answer'].filter(Boolean).join(' ')}
                isRowAction={roomy ? (el, tail) => !!el.closest('.roomy-work > .activity-header') || isChatRowAction(el, tail) : isChatRowAction}
                prepareRow={fitKatexDisplayEquations}
                onLayoutChange={scheduleFloatingCollapseForScroller}
                onPaint={reportPaint}
                onScrollAnomaly={reportScrollAnomaly}
                resetKey={displayed.filterKey}
                persistKey={shape.id}
                homeKey={homeMessage || null}
                style={{ flex: 1, minHeight: 0 }}
                setScroller={setAnchoredChatScroller}
                initialHistoryWindow={CHAT_FIRST_PAGE}
                historyBoundary={emptyState ? emptyState.historyBoundary : historyBoundary}
                onTailWindowChange={held ? undefined : onTailWindowChange}
                onStartReached={(window, readerPull) => requestEarlierBufferedChatHistory(chatEventBufferKey, window, readerPull, emptyChatOnly)}
                onAtBottomChange={onAtBottomChange}
                reportLastRow={roomy}
                onTailModeChange={(followingTail, detail) => {
                  userScrolledUpRef.current = !followingTail
                  if (followingTail) viewportAnchorRef.current = null
                  setFleetEventsLiveTailPinned(shape.id, followingTail, chatEventBufferKey)
                  noteFollowTransition(String(shape.id), followingTail ? 'follow-on' : 'follow-off', {
                    reason: 'anchored-list',
                    bufferKey: chatEventBufferKey,
                    ...detail,
                  })
                }}
                renderItem={(item) => <>
                {item.waiting ? (
                  <div className="chat-activity-inline-wrap">
                    <button
                      type="button"
                      className="chat-activity-card roomy-work collapsed roomy-waiting"
                      style={{ cursor: 'pointer', textAlign: 'left', font: 'inherit', color: 'inherit', background: 'none', border: 0, padding: 0 }}
                      title="Open the terminal to answer"
                      onPointerDown={stopEventPropagation}
                      onClick={(e) => {
                        e.stopPropagation()
                        setTermHoverPick({ agentId: item.waiting!.agentId, filterKey, overChat: true })
                        setTermHoverPinned(true)
                        setTermHoverVisible(true)
                      }}
                    >
                      <span className="activity-header" style={{ height: 'auto', display: 'block' }}>
                        <span className="activity-latest-prose" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
                          {statusTargetIds?.size !== 1 && <>{ctx.agentLabel(item.waiting.agentId)} · </>}
                          {item.waiting.reason === 'waiting at its start screen' ? 'Waiting at its start screen' : 'Waiting for an answer'}
                          {' · '}{item.waiting.snippet || item.waiting.reason.replace(/^permission prompt: /i, '')}
                        </span>
                      </span>
                    </button>
                  </div>
                ) : item.thinking ? (
                  <div className="chat-activity-inline-wrap">
                    <div className="chat-activity-card roomy-work collapsed">
                      <div className="activity-header">
                        <span className="activity-latest-prose roomy-thinking">
                          {statusTargetIds?.size !== 1 && <>{ctx.agentLabel(item.thinking)} </>}
                          {compactingAgents.has(item.thinking) ? 'Summarizing the conversation' : 'Thinking'}
                        </span>
                      </div>
                    </div>
                  </div>
                ) : item?._empty ? (
                  (isConversational && !isImpossibleFilter && !emptyAfterFailedRead && emptyState?.status !== 'loading' && emptyState?.status !== 'limit') ? null : (
                  <div
                    style={{
                      padding: '20px 8px',
                      pointerEvents: 'none',
                      opacity: isImpossibleFilter ? 0.6 : 0.3,
                      textAlign: 'center',
                      fontSize: 'var(--fleet-font-secondary, calc(var(--fleet-base-font, 11px) * 0.88))',
                      color: isImpossibleFilter ? 'var(--red, #e55)' : undefined,
                    }}
                  >
                    {isImpossibleFilter
                      ? '⚠ Filter matches no known agents'
                      : emptyState?.status === 'loading' ? 'Loading messages…'
                      : emptyState?.status === 'limit' ? 'Scroll up for older messages'
                      : emptyAfterFailedRead ? 'Could not load messages'
                      : filter.length > 0 ? 'No messages' : 'No filter set'}
                  </div>
                  )
                ) : item?._status ? (
                  isConversational ? null : (
                  <ThinkingStatus
                    usage={deadTargetAgent ? null : usage}
                    thinkingAgents={thinkingAgents}
                    compactingAgents={compactingAgents}
                    contextPercent={contextPercent}
                    hibernatingAgents={hibernatingAgents}
                    statusTargetIds={statusTargetIds}
                    ctx={ctx}
                    itemCount={rawItems.length}
                    escalationState={escalationState}
                    suggestions={suggestionsPending}
                    voiceStatus={voiceStatus}
                  />
                  )
                ) : (
                  <ChatMessageRow
                    html={item.html || ''}
                    postProcess={postProcess}
                    itemKey={String(item.key)}
                    reader={item.reader}
                    expandedRowsRef={expandedRowsRef}
                    semanticRenderCtx={ctx}
                    currentProject={doc?.projectName}
                    hostShapeId={shape.id}
                    semanticOperationPageSize={semanticOperationPageSize}
                    activityAutoFoldSeconds={activityAutoFoldSeconds}
                    editor={editor}
                  />
                )}
                {item.choices && <div className="roomy-choices">
                  {[...groupChips(item.choices)].map(([key, chips]) =>
                    <SuggestionGroup key={key} chips={chips} agentName={ctx.agentLabel(suggestionTargetId(chips[0]))} />)}
                </div>}
                </>}
              />
            </>
          {(!roomy || showRoomyArrow) && !atBottom && !filterOpen && (
            <button
              type="button"
              className={roomy ? 'fleet-go-bottom conv-to-bottom' : 'fleet-go-bottom'}
              title="Go to bottom"
              aria-label="Go to bottom"
              onPointerDown={stopEventPropagation}
              onClick={scrollToBottom}
            >
              <svg width={roomy ? 16 : 12} height={roomy ? 16 : 12} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={roomy ? 1.4 : 2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M8 2.5v11M3.5 9 8 13.5 12.5 9" />
              </svg>
            </button>
          )}
        </div>

        {isConversational && (
          <ConversationalActivityBar
            statusLabel={convBusyStatus.label}
            isBusy={convBusyStatus.isBusy}
            details={conversationalDetails}
            detailsOpen={convDetailsOpen}
            onToggleDetails={() => setConvDetailsOpen(v => !v)}
            onStop={() => runInterruptTierRef.current(2, 'rail')}
          />
        )}

        {/* Input — outside scroll container, flex sibling with flexShrink:0 */}
        <div
          ref={inputAreaRef}
          className={`fleet-chat-input-area${shapeDropActive ? ' fleet-chat-input-drop-active' : ''}`}
          onPointerDown={(e) => {
            stopEventPropagation(e)
            const target = e.target as Element | null
            if (!target) return
            if (target.closest('button, a[href], select, [role="button"], input, .fleet-composer-gutter, .fleet-terminal-hover-pane, .fleet-skill-hover-pane, .fleet-agent-task-hover-popover')) return
            const ta = inputRef.current as HTMLTextAreaElement | null
            if (!ta) return
            setVoiceTarget(ta, composerVoiceTargetSnapshotRef.current?.() ?? undefined)
            // Only a press on the text row itself takes the field: the rest of
            // the input area (address row, padding) is not a text field, and on
            // a tablet focusing one opens the keyboard.
            if ((!roomy || target.closest('.conv-composer-capsule')) && pressIsOnTextRow(e.clientY, ta.getBoundingClientRect()) && target !== ta && !target.closest('.fleet-chat-send-hint') && document.activeElement !== ta) {
              ta.focus()
            }
          }}
          style={{
            borderTop: '1px solid rgba(128, 128, 128, 0.15)',
            padding: 4,
            flexShrink: 0,
            position: 'relative',
            visibility: filterOpen ? 'hidden' : 'visible',
          }}
        >
          {/* Terminal hover pane — floats below the input area when the terminal icon is hovered or pinned */}
          {(termHoverVisible || termHoverPinned) && activeTerminalHoverId && (
            <TerminalHoverPane
              agentId={activeTerminalHoverId}
              agentName={agentNames[activeTerminalHoverId] || activeTerminalHoverId.replace('fleet:', '')}
              pinned={termHoverPinned}
              overChat={termHoverPick?.filterKey === filterKey && termHoverPick.overChat}
              terminalInputAllowed={effectiveTerminalInputAllowed(selectedTerminalHoverAgent)}
              anchorRef={maximize?.maximized ? terminalTopRef : inputAreaRef}
              onDismiss={() => dismissTerminalNotification(activeTerminalHoverId)}
              onMouseEnter={() => {
                if (termHideTimerRef.current) {
                  clearTimeout(termHideTimerRef.current)
                  termHideTimerRef.current = null
                }
              }}
              onMouseLeave={() => setTermHoverVisible(false)}
            />
          )}
          {/* Unified agent hover card — shared across chat nicks and agent directory rows */}
          <FleetAgentHoverHost />
          {modePicker && createPortal(
            <div
              className="agent-mode-picker"
              role="menu"
              aria-label="Interaction mode"
              style={{ left: modePicker.left, top: modePicker.top }}
              onPointerDown={(e) => e.stopPropagation()}
            >
              {INTERACTION_MODE_OPTIONS.map((opt: any) => (
                <button
                  key={opt.mode}
                  type="button"
                  role="menuitemradio"
                  aria-checked={modePicker.mode === opt.mode}
                  className={'agent-mode-glyph' + (modePicker.mode === opt.mode ? ' is-active' : '')}
                  data-mode={opt.mode}
                  title={opt.label}
                  disabled={modePicker.pending}
                  onClick={() => chooseAgentMode(modePicker.agentId, opt.mode)}
                >{opt.glyph}</button>
              ))}
              {modePicker.error && <span className="agent-mode-picker-error" role="alert">{modePicker.error}</span>}
            </div>,
            document.body,
          )}
          {deadTargetAgent && (
            <div
              className={'fleet-dead-agent-notice' + (reanimateStatus?.state === 'error' ? ' fleet-dead-agent-notice-error' : '')}
            >
              <span>{deadTargetAgent.name} is dead</span>
              <span
                className={'fleet-dead-reanimate' + (reanimateStatus?.state === 'pending' ? ' is-pending' : '')}
                role="button"
                // text <span>: onPointerUp so a finger/stylus tap fires (no
                // synthesized click on touch); pointerup covers mouse too.
                onPointerUp={(e) => {
                  stopEventPropagation(e as any)
                  if (reanimateStatus?.state !== 'pending') triggerReanimate(deadTargetAgent)
                }}
              >{reanimateStatus?.state === 'pending' ? 'reanimating...' : 'reanimate?'}</span>
              {reanimateStatus?.message && <span className="fleet-dead-reanimate-status">{reanimateStatus.message}</span>}
            </div>
          )}
          {!deadTargetAgent && (isConversational || roomy) && usage?.notice}
          <input
            ref={imageFileInputRef}
            type="file"
            accept="image/*"
            multiple
            className="fleet-composer-image-input"
            tabIndex={-1}
            onChange={(e) => {
              void composerImagePick(e.currentTarget.files)
              e.currentTarget.value = ''
            }}
          />
          {roomy ? (
            <div className="conv-composer-capsule" onInput={() => {
              const session = dictation.current
              if (session?.key === composerDraftKey) session.save()
              else if (!session && !convDictating) setConvDictFailure(null)
            }}>
              {voiceStatus && !convDictating && !convDictFailure ? <VoiceStrip voiceStatus={voiceStatus} /> : convMicFailure && (
                <span className="conv-mic-failure" role="status">
                  {convDictRetry ? (
                    <button type="button" onMouseDown={e => e.preventDefault()} onClick={pressRoomyMic}>
                      {convMicFailure}
                    </button>
                  ) : convMicFailure}
                </span>
              )}
              <div className={`conv-composer-row${convComposerMultiline ? ' is-multiline' : ''}`}>
                <div ref={convAddMenuRef} className="conv-composer-left-slot">
                  <button
                    type="button"
                    className={`conv-slot-btn conv-add-btn${convAddMenuOpen ? ' is-open' : ''}`}
                    aria-label={convDictating ? 'Cancel dictation' : 'Add'}
                    aria-expanded={convDictating ? undefined : convAddMenuOpen}
                    title={convDictating ? 'Cancel dictation' : 'Add'}
                    onClick={() => {
                      if (convDictating) finishConversationalDictation(undefined, true)
                      else setConvAddMenuOpen(v => !v)
                    }}
                  >
                    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
                      <path d={convDictating ? 'M4 4l8 8M12 4l-8 8' : 'M8 3v10M3 8h10'} />
                    </svg>
                  </button>
                  {convAddMenuOpen && (
                    <div className="conv-popover conv-add-popover" role="menu" aria-label="Add to message">
                      <button
                        type="button"
                        role="menuitem"
                        className="conv-popover-item"
                        onClick={() => composerMenuAction('image')}
                      >
                        <span className="conv-popover-item-title">Add image</span>
                      </button>
                      {terminalComposerControls.map(control => (
                        <button
                          key={control.id}
                          type="button"
                          role="menuitem"
                          className="conv-popover-item"
                          disabled={!!control.unavailableReason}
                          title={control.unavailableReason || undefined}
                          onClick={() => composerMenuAction(`terminal-${control.id}`)}
                        >
                          <span className="conv-popover-item-title">{terminalComposerControls.length > 1 ? `${control.label} terminal` : 'Terminal'}</span>
                        </button>
                      ))}
                      {surface === 'index' && (
                        <button type="button" role="menuitem" className="conv-popover-item" onClick={() => { setConvAddMenuOpen(false); setFilterOpen(true) }}>
                          <span className="conv-popover-item-title">Edit filter</span>
                        </button>
                      )}
                      {(composerHasText || canUnclearComposer) && (
                        <button type="button" role="menuitem" className="conv-popover-item" onClick={() => composerMenuAction('clear')}>
                          <span className="conv-popover-item-title">{canUnclearComposer ? 'Restore cleared text' : 'Clear text'}</span>
                        </button>
                      )}
                      {composerAgentLabel && (
                        <div className="conv-segmented" role="group" aria-label="Traffic">
                          {([['dm', 'Direct messages'], ['agent', 'All']] as const).map(([mode, label]) => (
                            <button
                              key={mode}
                              type="button"
                              className={composerTrafficMode.startsWith(mode) ? 'is-active' : ''}
                              aria-pressed={composerTrafficMode.startsWith(mode)}
                              onClick={() => composerMenuAction('traffic', mode)}
                            >{label}</button>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>

                <div className="conv-composer-field-slot">
                  {dropGhost}
                  {showWave && (
                    <span ref={convWaveRef} className="conv-wave" aria-hidden="true" />
                  )}
                  <InputHighlightUnderlay inputRef={inputRef} />
                  <ChatComposer
                    sendTargets={sendTargets}
                    agentNames={agentNames}
                    onSend={composerSend}
                    onCommand={composerCommand}
                    onKeyActivity={composerKeyActivity}
                    onDrop={composerDrop}
                    onDragOver={composerDragOver}
                    onPaste={composerPaste}
                    inputRef={inputRef}
                    placeholder={`Message ${roomyRecipients.join(', ')}`.trim()}
                    isTouchDevice={_isTouchDevice}
                    draftKey={composerDraftKey}
                draftFollows={composerDraftFollows}
                    voiceTargetSnapshotRef={composerVoiceTargetSnapshotRef}
                    claimVoiceOnMount={claimVoiceOnMount}
                    style={{
                      width: '100%',
                      backgroundColor: 'transparent',
                      border: 0,
                      padding: '6px 2px',
                      fontSize: composerFontSize(_isPhone),
                      color: 'inherit',
                      outline: 'none',
                      resize: 'none',
                      lineHeight: 1.45,
                      fontFamily: 'inherit',
                      minHeight: '36px',
                      maxHeight: 168,
                    }}
                  />
                </div>

                <div className="conv-composer-right-slot">
                  <button
                    type="button"
                    className={`conv-slot-btn conv-mic-btn${convMicListening ? ' is-listening' : ''}`}
                    onClick={pressRoomyMic}
                    aria-pressed={convMicListening}
                    aria-label={convMicLabel}
                    title={convMicLabel}
                  >
                    <VoiceMicGlyph glyph={null} slashed={false} size={17} />
                  </button>
                  <RoomySendButton
                    inputRef={inputRef}
                    hasTargets={sendTargets.length > 0}
                    hasText={composerHasText}
                    dictating={convDictating || convLiveVoice || waitingForWords}
                    onEmpty={() => setConvDictFailure('Nothing heard yet')}
                    sendingVoice={sendingVoice}
                    onInterruptTier={tier => runInterruptTierRef.current(tier, 'rail')}
                    onSubmit={submitComposer}
                  />
                </div>
              </div>
            </div>
          ) : (
          <div className="fleet-composer-line" style={{ position: 'relative' }}>
            {dropGhost}
            {/* One row over the field: the rail, bare field to press, the send target. */}
            <div className="fleet-composer-overlay">
            <SendHint
              sendTargets={sendTargets}
              inputRef={inputRef}
              recording={composerRecording}
              sendingVoice={sendingVoice}
              onToggleMic={toggleComposerVoice}
              onSubmit={submitComposer}
              onInterruptTier={(tier) => runInterruptTierRef.current(tier, 'rail')}
              onActivateVoice={() => {
                const ta = inputRef.current as HTMLTextAreaElement | null
                if (ta) setVoiceTarget(ta, composerVoiceTargetSnapshotRef.current?.() ?? undefined)
              }}
              voiceGlyph={voiceIndicator.glyph ? { glyph: voiceIndicator.glyph, label: voiceIndicator.glyphLabel } : null}
              retryMic={voiceIndicator.glyph === 'alert' && voiceIndicator.stripAction === 'resume'}
            />
            {/* Left gutter control cluster — terminal peek and traffic toggle
                laid out as a tight flex row
                so they sit adjacent regardless of the traffic label's width
                (no dead gap). Order is set via CSS `order`, not DOM order. */}
            <PersistentCornerButtonSlider
              className="fleet-composer-gutter"
              onSelect={activateComposerRailAction}
            >
            <button
              className="fleet-composer-image-toggle"
              data-composer-rail-action="image"
              data-composer-rail-label="Image"
              onClick={(e) => {
                e.stopPropagation()
                if (e.detail === 0) activateComposerRailAction('image', null)
              }}
              title="Choose image"
              aria-label="Choose image"
            >
              <ComposerIconFrame>
                <circle cx="5.5" cy="6" r="1.3" fill="currentColor" stroke="none" />
                <path d="M2 12 L6 8 L9 11 L11 9 L14 12" />
              </ComposerIconFrame>
            </button>
            {/* Terminal peek icons — always present for the composer target.
                Unavailable targets stay visible and explain their route state. */}
            {terminalComposerControls.map((control) => {
              const agent = control.agent
              const unavailableReason = control.unavailableReason
              const isUnavailable = !!unavailableReason
              return (
              <button
                key={control.id}
                className={`fleet-terminal-icon${termHoverPinned && agent && termHoverAgentId === agent.id ? ' active' : ''}${isUnavailable ? ' unavailable' : ''}`}
                data-composer-rail-action={`terminal-${control.id}`}
                data-composer-rail-label={unavailableReason || 'Terminal'}
                aria-disabled={isUnavailable}
                onClick={(e) => {
                  stopEventPropagation(e as any)
                  if (e.detail === 0) activateComposerRailAction(`terminal-${control.id}`, null)
                }}
                onMouseEnter={() => {
                  if (termHideTimerRef.current) {
                    clearTimeout(termHideTimerRef.current)
                    termHideTimerRef.current = null
                  }
                  // The lifted label is the shared corner-button slider's job now;
                  // it reads data-composer-rail-label off this button. The bespoke
                  // rail preview state this used to set no longer exists.
                  if (!agent?.id || unavailableReason) return
                  pickTerminalHover(agent.id)
                  setTermHoverVisible(true)
                }}
                onMouseLeave={() => {
                  if (!termHoverPinned) {
                    termHideTimerRef.current = setTimeout(() => setTermHoverVisible(false), 80)
                  }
                }}
                title={unavailableReason || `${control.label} terminal`}
                aria-label={unavailableReason || `${control.label} terminal`}
              >
                <ComposerIconFrame>
                  <polyline points="4,5 7,8 4,11" />
                  <line x1="8.75" y1="11" x2="12" y2="11" />
                  {isUnavailable && <line x1="2" y1="13" x2="14" y2="3" strokeWidth="2.7" />}
                </ComposerIconFrame>
              </button>
              )
            })}
            <button
              className={`fleet-composer-traffic-toggle fleet-composer-traffic-toggle-${composerTrafficMode}`}
              data-composer-rail-action="traffic"
              data-composer-rail-label="Traffic"
              data-composer-rail-values="dm-chat,dm-quiet,dm,agent"
              data-composer-rail-labels="Chat only|DM|DM tools|All"
              data-composer-rail-current-value={composerTrafficMode}
              onClick={(e) => {
                stopEventPropagation(e)
                if (e.detail === 0) activateComposerRailAction('traffic', null)
              }}
              disabled={!composerAgentLabel}
              title={!composerAgentLabel
                ? 'Choose an agent filter first'
                : composerTrafficMode === 'dm-chat'
                  ? 'Chat only: messages, no activity or terminal'
                  : composerTrafficMode === 'dm-quiet'
                  ? 'DM, tools hidden'
                  : composerTrafficMode === 'dm'
                    ? 'DM, tools visible'
                    : composerTrafficMode === 'agent'
                      ? 'All traffic for this agent'
                      : 'Custom filter; tap to switch to DM without tools'}
              aria-label="Cycle chat traffic filter"
            >
              <ComposerTrafficGlyph mode={composerTrafficMode} />
            </button>
            {(composerHasText || canUnclearComposer) && (
              <button
                className={`fleet-composer-clear-toggle${canUnclearComposer ? ' unclear-mode' : ''}`}
                data-composer-rail-action="clear"
                data-composer-rail-label={canUnclearComposer ? 'Unclear' : 'Clear'}
                onClick={(e) => {
                  stopEventPropagation(e as any)
                  if (e.detail === 0) activateComposerRailAction('clear', null)
                }}
                title={canUnclearComposer ? 'Restore cleared text' : 'Clear composer'}
                aria-label={canUnclearComposer ? 'Restore cleared composer text' : 'Clear composer text'}
              >
                {canUnclearComposer ? (
                  // Drawn rather than the ↺ character: a text glyph sits on its
                  // baseline, so centering the line box left the mark visibly
                  // below every other icon on the rail. An svg centers on its
                  // own box like its neighbours do.
                  <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M4.1 6.2 A5 5 0 1 1 3.6 10.2" />
                    <path d="M1.5 3.1 L4.1 6.5 L7.6 5.1" />
                  </svg>
                ) : (
                  // Cut. The cut mark could look like the x it replaced. Nothing
                  // renders that x any more -- it was retired in 963cbf73d and is
                  // not in the deployed tree. What people saw was THIS mark: two
                  // long blades crossing symmetrically in the middle of the box,
                  // with the only thing distinguishing them from an x being two
                  // hairline rings 1.4px across at the smallest size on the rail,
                  // at rest opacity.
                  //
                  // So the difference carries its own weight now: filled handle
                  // rings that survive at rest the way the traffic glyph's dots
                  // do, a pivot where the blades cross -- an x has nothing at its
                  // centre -- and blades that reach past it rather than stopping
                  // symmetrically. Sized to 12 like its neighbour on the rail
                  // instead of 11, the smallest thing there.
                  <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <circle cx="3.5" cy="4.2" r="2.2" fill="currentColor" fillOpacity="0.25" />
                    <circle cx="3.5" cy="11.8" r="2.2" fill="currentColor" fillOpacity="0.25" />
                    <path d="M5.4 5.3 L14 11.4" />
                    <path d="M5.4 10.7 L14 4.6" />
                    <circle cx="9.1" cy="8" r="0.95" fill="currentColor" stroke="none" />
                  </svg>
                )}
              </button>
            )}
            </PersistentCornerButtonSlider>
            </div>
            <ComposerScaleBox scaleKey={String((fleetStyleVars as Record<string, string>)['--fleet-composer-scale'] || '1')}>
              {/* Highlight underlay — mirrors textarea text, highlights <<ref>> tokens */}
              <InputHighlightUnderlay inputRef={inputRef} />
              <ChatComposer
                sendTargets={sendTargets}
                agentNames={agentNames}
                onSend={composerSend}
                onCommand={composerCommand}
                onKeyActivity={composerKeyActivity}
                onDrop={composerDrop}
                onDragOver={composerDragOver}
                onPaste={composerPaste}
                inputRef={inputRef}
                isTouchDevice={_isTouchDevice}
                draftKey={composerDraftKey}
                draftFollows={composerDraftFollows}
                voiceTargetSnapshotRef={composerVoiceTargetSnapshotRef}
                claimVoiceOnMount={claimVoiceOnMount}
                style={{
                  width: '100%',
                  backgroundColor: 'transparent',
                  border: '1px solid rgba(128, 128, 128, 0.15)',
                  borderRadius: 4,
                  // No right gutter reserved for the send hint. The controls on
                  // the right take no space, like the ones on the left. The hint
                  // overlays at background level instead of pushing the text in.
                  padding: '4px 8px',
                  fontSize: composerFontSize(_isPhone),
                  color: 'inherit',
                  outline: 'none',
                  resize: 'none',
                  lineHeight: 1.4,
                  fontFamily: 'inherit',
                  position: 'relative',
                  zIndex: 1,
                  fieldSizing: 'content',
                  minHeight: 'calc(1.4em + 10px)',
                  maxHeight: 200,
                } as any}
              />
            </ComposerScaleBox>
          </div>
          )}
          {composerUploads.map(upload => (
            <div key={upload.id} className="fleet-composer-upload-status" role="status">
              {upload.error ? `Upload failed: ${upload.label} (${upload.error})` : `Uploading ${upload.label}…`}
              {upload.error && <button
                className="fleet-composer-upload-dismiss"
                aria-label={`Dismiss upload failure for ${upload.label}`}
                onPointerUp={(e) => {
                  stopEventPropagation(e)
                  setComposerUploads(current => current.filter(item => item.id !== upload.id))
                }}
                onClick={(e) => {
                  if (e.detail === 0) setComposerUploads(current => current.filter(item => item.id !== upload.id))
                }}
              >Dismiss</button>}
            </div>
          ))}
        </div>
      </div>
    </HTMLContainer>
  )
}

/**
 * Subscribe this chat's filter to the server for the shape/filter lifetime.
 *
 * The window is the panel's subscription history page, not a cap on live
 * delivery. There is no second history access path.
 */
const CHAT_FIRST_PAGE = 100
// With a clock the newest rows are the ones it holds back, so a panel asks for
// the most the server answers at once.
const HISTORY_CLOCK_PAGE = 500

function useChatFilterSubscription(shape: any) {
  const { filter } = shape.props as { filter: [string, string][][] }
  const filterKey = JSON.stringify(filter ?? [])
  // Memoised on the filter's VALUE, not its identity: shape.props hands back a
  // fresh array each render, so depending on `filter` directly would resubscribe
  // on every render. This keeps the effect's dependency honest instead of
  // silencing exhaustive-deps.
  const dnf = useMemo(
    () => (filter && filter.length > 0 ? filter : null),
    [filterKey],   // eslint-disable-line react-hooks/exhaustive-deps -- filterKey IS filter, serialised
  )
  useEffect(() => {
    if (!dnf) return
    const bufferKey = `chat:${shape.id}`
    return subscribeChat(
      dnf,
      hasHistoryClock ? HISTORY_CLOCK_PAGE : CHAT_FIRST_PAGE,
      // The panel's rows land in the panel's own buffer, which is what
      // useFleetEvents already reads. Always MERGE by id — never replace.
      //
      // A history page used to replace the buffer, on the reasoning that the
      // server had answered this filter from scratch. But a reconnect re-sends
      // the same subscription and gets the same history, so replacing emptied
      // and refilled the list under a reader who had not asked for anything —
      // and the scroller went to the top. Clearing on a genuine filter CHANGE is
      // handled where the filter is known, in fleet-data's eventBuffer.
      (events, meta) => {
        if (meta.reason === 'live') noteSharedChatMessages(events as any[], [getHumanId(), getHumanName()])
        receiveFilterEvents(bufferKey, events, meta)
      },
      { humanId: getHumanId(), humanName: getHumanName(), correlationKey: bufferKey },
    )
  }, [dnf, shape.id])
}

// A peeled reference can precede the first history page. Its named record and
// amendments render alongside the conversation, but are NOT a history page: putting
// it in the subscription buffer would move the paging boundary past all the
// unread history between it and that first page. Paging keeps its own boundary.
function useReferencedChatMessage(homeMessage: string) {
  const { addToast } = useToasts()
  const [records, setRecords] = useState<ReturnType<typeof convertChatEvent>[]>([])
  useEffect(() => {
    if (!homeMessage) return
    const controller = new AbortController()
    void fetch(`/api/events/by-id/${encodeURIComponent(homeMessage)}?versions=1`, { signal: controller.signal })
      .then(async response => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        const { event, amendments = [] } = await response.json()
        if (!event || String(event.id) !== homeMessage) throw new Error('message unavailable')
        if (!controller.signal.aborted) setRecords([event, ...amendments].map(convertChatEvent))
      })
      .catch(error => {
        if (!controller.signal.aborted) addToast({ title: `Could not open message #${homeMessage}: ${error instanceof Error ? error.message : String(error)}`, severity: 'error' })
      })
    return () => controller.abort()
  }, [addToast, homeMessage])
  return records.length && String(records[0]._dbId) === homeMessage ? records : null
}

/**
 * The unread rail's own subscription: everything addressed to me, whoever sent it.
 *
 * The rail exists to name the agents whose messages this chat is NOT showing, so
 * it cannot read the chat's buffer — that buffer holds exactly the conversation
 * already on screen. It used to read the browser-wide event store; that store no
 * longer takes global intake, so the rail asks the server the one question it
 * needs, on the same subscription mechanism every panel uses, and lands the
 * answer in its own buffer.
 *
 * Only the single-chat surface subscribes, which is the only surface that renders
 * the rail — so this is one extra subscription on a page with one chat, not a
 * second stream per panel.
 */
const UNREAD_RAIL_PAGE = 60

function unreadRailBufferKey(me: string) {
  // `chat:` prefix marks the buffer server-fed — it holds exactly the rows the
  // server said match, with no second client-side predicate over them. Shared
  // per identity so multi-chat layouts reuse one subscription across all panels.
  return `chat:unread-rail:${me || 'anon'}`
}

function unreadRailFilter(me: string): [string, string][][] | null {
  return me ? [[['to', me]], [['from', me]]] : null
}

const sharedUnreadRailSubs = new Map<string, { refs: number; dispose: () => void }>()

function useUnreadRailSubscription(enabled: boolean) {
  const identity = useFleetIdentity()
  const roomy = useSyncExternalStore(subscribePref, getChatLook) === 'roomy'
  const me = identity.name || identity.id || ''
  useEffect(() => {
    if (!enabled && !roomy) return
    const dnf = unreadRailFilter(me)
    if (!dnf) return
    const bufferKey = unreadRailBufferKey(me)
    let entry = sharedUnreadRailSubs.get(bufferKey)
    if (!entry) {
      const dispose = subscribeChat(
        dnf,
        UNREAD_RAIL_PAGE,
        (events, meta) => { receiveFilterEvents(bufferKey, events, meta) },
        { humanId: getHumanId(), humanName: getHumanName(), correlationKey: bufferKey },
      )
      entry = { refs: 0, dispose }
      sharedUnreadRailSubs.set(bufferKey, entry)
    }
    entry.refs += 1
    return () => {
      const current = sharedUnreadRailSubs.get(bufferKey)
      if (!current) return
      current.refs -= 1
      if (current.refs <= 0) {
        sharedUnreadRailSubs.delete(bufferKey)
        current.dispose()
      }
    }
  }, [me, enabled, roomy])
}

/**
 * The chat itself, given a shape to be. Exported because the canvas is not the
 * only surface that can host it: anything that provides an editor in
 * `EditorContext` — including the index editor, which has no canvas behind it —
 * can render this directly. See src/fleet/index-editor.ts.
 */
export function FleetChatMounted({
  shape,
  standalone,
  surface = 'canvas',
  maximize,
  senderDragCanvas,
  links,
  browseSidebarOpen,
  onToggleBrowseSidebar,
  onJumpToProjects,
  onExitTrial,
  onSelectConversationalAgent,
}: FleetChatMountedProps) {
  const editor = useEditor()
  const identity = useFleetIdentity()
  const unreadRailMode = useSyncExternalStore(
    subscribePref,
    () => normalizeUnreadRailVisibilityMode(getPref('fleet-unread-rail-mode')),
  )
  const showUnreadRail = useValue('show-unread-agent-rail', () => {
    const userId = getHumanId()
    const deviceId = getDeviceId()
    if (!userId || !deviceId) return false
    const ownedFleetShapes = editor.getCurrentPageShapes().filter((candidate: any) =>
      isFleetShapeForOwnerKey(candidate, userId, deviceId),
    )
    return shouldShowUnreadRail({ mode: unreadRailMode, ownedFleetShapes, chatShapeId: shape.id })
  }, [editor, shape.id, unreadRailMode, identity.id])

  useChatFilterSubscription(shape)
  useUnreadRailSubscription(showUnreadRail)
  // Chat panels must not mount/unmount while the user pans horizontally. The
  // visible symptom is a flash even when the chat is idle, and the remount also
  // rebuilds the message/rendering hooks. Keep the chat mounted; the inner
  // render cache and live-store views handle event-side cost.
  return (
    <FleetChatInner
      shape={shape}
      standalone={standalone}
      surface={surface}
      maximize={maximize}
      senderDragCanvas={senderDragCanvas}
      links={links}
      browseSidebarOpen={browseSidebarOpen}
      onToggleBrowseSidebar={onToggleBrowseSidebar}
      onJumpToProjects={onJumpToProjects}
      onExitTrial={onExitTrial}
      onSelectConversationalAgent={onSelectConversationalAgent}
      showUnreadRail={showUnreadRail}
    />
  )
}

// Changing just the Send address leaves the read filter and every other prop intact.
export const FleetChatComponent = memo(function FleetChatComponent({ shape }: { shape: any }) {
  return <FleetChatMounted shape={shape} surface="canvas" />
}, (prev, next) => prev.shape.props === next.shape.props
  && prev.shape.meta?.sendTargets === next.shape.meta?.sendTargets)


const INTERRUPT_TIER_LABEL = ['', '⏸ soft interrupt', '⏹ interrupt', '💀 kill'] as const

// How far the kill pull must go, in CSS px. It is very large, to prevent
// accidents. Past the chat's top edge alone was a short pull on a short chat;
// the kill now also needs this much pull in all and this much clearance above
// the edge, so neither a scroll-sized swipe nor an overshoot of the second
// detent reaches it.
export const KILL_PULL_MIN = 480
export const KILL_PAST_TOP_MIN = 80

export function computeInterruptDragTier({
  startY,
  clientY,
  step,
  chatTop,
}: {
  startY: number
  clientY: number
  step: number
  chatTop: number | null
}): number {
  const pulled = startY - clientY
  const safeStep = Number.isFinite(step) && step > 0 ? step : 16
  const lines = Math.max(0, Math.min(2, Math.floor(pulled / safeStep)))
  if (chatTop === null) return lines
  const killCeiling = Math.min(chatTop, Math.max(4, chatTop - KILL_PAST_TOP_MIN))
  const pastTop = clientY < killCeiling && pulled >= KILL_PULL_MIN
  return pastTop ? 3 : lines
}

type VoiceComposerGlyph = 'mic' | 'waves' | 'paused' | 'alert'

type VoiceComposerIndicator = {
  mode: 'hud' | 'composer'
  isTarget: boolean
  glyph: VoiceComposerGlyph | null
  glyphLabel: string | null
  stripText: string | null
  stripTitle: string | null
  stripAction: 'resume' | 'details' | 'stop' | null
}

// This composer's slice of the voice indicator: only the voice target shows
// anything, and only in composer mode. The store emits on real transitions,
// so keystrokes and mic frames never re-render through here. Voice status
// sits inside the capsule in Roomy and beside the status in Compact.
function useVoiceComposerIndicator(inputRef: React.RefObject<HTMLTextAreaElement | null>): VoiceComposerIndicator {
  // What this composer shows. A change it does not show — the glyph flipping
  // between "mic live" and "hearing you" on another composer — keeps the same
  // object, so React skips the render: every chat panel subscribes, and the
  // flip follows the room's noise several times a second.
  const view = useCallback((snapshot: ReturnType<typeof getVoiceIndicatorState>): VoiceComposerIndicator => {
    const ta = inputRef.current
    const isTarget = snapshot.mode === 'composer' && !!snapshot.target && !!ta && snapshot.target === ta
    const statusText = isTarget ? snapshot.statusText : null
    return {
      mode: snapshot.mode,
      isTarget,
      glyph: isTarget ? (snapshot.glyph as VoiceComposerGlyph | null) : null,
      glyphLabel: isTarget ? snapshot.glyphLabel : null,
      stripText: statusText,
      stripTitle: statusText ? snapshot.statusTitle : null,
      stripAction: statusText ? (snapshot.statusAction as VoiceComposerIndicator['stripAction']) : null,
    }
  }, [inputRef])
  const [indicator, setIndicator] = useState(() => view(getVoiceIndicatorState()))
  const update = useCallback((snapshot: ReturnType<typeof getVoiceIndicatorState>) => setIndicator(prev => {
    const next = view(snapshot)
    return (Object.keys(next) as (keyof VoiceComposerIndicator)[]).every(key => prev[key] === next[key]) ? prev : next
  }), [view])
  useEffect(() => onVoiceIndicatorChange(update), [update])
  // The ref attaches after first render; re-read once so a subscribed-early
  // composer notices it is the target. Composer mode only — hud mode renders
  // nothing extra, ever.
  useEffect(() => {
    if (getVoiceIndicatorState().mode === 'composer') update(getVoiceIndicatorState())
  }, [update])
  return indicator
}

// The button is always present. Only the active voice target shows live status.
function VoiceMicGlyph({ glyph, slashed, size = 11 }: { glyph: VoiceComposerGlyph | null; slashed: boolean; size?: number }) {
  const maskId = useId()
  const amber = glyph === 'paused' || glyph === 'alert'
  return (
    <span
      className={glyph ? 'fleet-voice-glyph' : undefined}
      data-voice-glyph={glyph}
      aria-hidden="true"
      style={amber ? { color: '#c8956a' } : undefined}
    >
      <svg width={size} height={size} viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        {slashed && <mask id={maskId}>
          <rect x="0" y="0" width="18" height="18" fill="white" />
          <line x1="3.2" y1="15.4" x2="15.4" y2="3.2" stroke="black" strokeWidth="3.2" strokeLinecap="round" />
        </mask>}
        <g mask={slashed ? `url(#${maskId})` : undefined}>
          <rect x="6.5" y="2" width="5" height="8" rx="2.5" fill="currentColor" stroke="none" />
          <path d="M3.5 8.5a5.5 5.5 0 0 0 11 0" />
          <line x1="9" y1="14" x2="9" y2="16" />
        </g>
        {slashed && <line x1="3.9" y1="14.7" x2="14.7" y2="3.9" />}
        {glyph === 'waves' && (<g>
          <path d="M14.6 7.4 Q16.2 9 14.6 10.6" />
          <path d="M16.2 6 Q18.2 9 16.2 12" />
        </g>)}
      </svg>
    </span>
  )
}

// What a tap on the send hint did, step by step, so a tap that sends nothing
// names the check that stopped it. Never carries draft text.
function sendTapLog(msg: string, data?: Record<string, unknown>) {
  log.metric('send-tap', msg, data)
}

function useSendGesture(
  inputRef: React.RefObject<HTMLTextAreaElement | null>,
  hasTargets: boolean,
  activate: () => void,
  onInterruptTier: (tier: number) => void,
  controls: { roomy: true } | { roomy: false; onToggleMic: () => void },
) {
  // Tier under the finger while dragging up; 0 = not dragging or below the
  // first detent.
  const [dragTier, setDragTier] = useState(0)
  const micRef = useRef<HTMLButtonElement>(null)
  const sendRef = useRef<HTMLButtonElement>(null)
  const [pointed, setPointed] = useState<'mic' | 'send' | null>(null)
  const dragRef = useRef<{
    pointerId: number; pointerType: string; startX: number; startY: number; step: number
    tier: number; moved: boolean; chatTop: number | null; armedAt: number
    axis?: 'slide' | 'pull'
  } | null>(null)

  // Drag up on the hint to interrupt, one detent per line: soft, then hard.
  // That makes the interrupt controls available on touch devices without a
  // keyboard. One detent is one composer line, measured off the textarea so it
  // tracks the font rather than a guessed constant.
  //
  // Kill is no longer the third line. It arms only when the drag carries the
  // pointer past the top edge of the chat shape itself, so it cannot happen by
  // a slightly long pull. The edge is read at pointer-down from the enclosing
  // chat panel (.fleet-chat-shape or.tl-shape). With no such ancestor the kill
  // tier is unreachable rather than guessed.
  const onPointerDown = useCallback((e: React.PointerEvent) => {
    stopEventPropagation(e)
    const held = dragRef.current
    // A new primary down of the same type supersedes a gesture whose end
    // never reached the button. A pen and a finger can both be primary, so
    // one gives way to the other only once neither button still holds it.
    const stillDown = held && [micRef, sendRef].some(ref => ref.current?.hasPointerCapture(held.pointerId))
    if (e.button !== 0 || !e.isPrimary || (held && held.pointerType !== e.pointerType && stillDown)) {
      sendTapLog('down ignored', {
        pointerId: e.pointerId, pointerType: e.pointerType, button: e.button, isPrimary: e.isPrimary,
        heldPointerId: held?.pointerId ?? null, heldForMs: held ? Math.round(performance.now() - held.armedAt) : null,
      })
      return
    }
    if (held) {
      dragRef.current = null
      setDragTier(0)
      sendTapLog('replaced unfinished gesture', {
        heldPointerId: held.pointerId, pointerId: e.pointerId, heldForMs: Math.round(performance.now() - held.armedAt),
      })
    }
    e.preventDefault() // Keep the textarea's focus and selection during a tap or pull.
    setPointed(e.currentTarget === micRef.current ? 'mic' : 'send')
    const ta = inputRef.current as HTMLTextAreaElement | null
    const lh = ta ? parseFloat(getComputedStyle(ta).lineHeight) : NaN
    const step = Number.isFinite(lh) && lh > 0 ? lh : 16
    const chatEl = (e.currentTarget as HTMLElement).closest('.fleet-chat-shape, .tl-shape') as HTMLElement | null
    const chatRect = chatEl ? chatEl.getBoundingClientRect() : null
    const chatTop = chatRect && chatRect.height > 0 ? chatRect.top : null
    dragRef.current = { pointerId: e.pointerId, pointerType: e.pointerType, startX: e.clientX, startY: e.clientY, step, tier: 0, moved: false, chatTop, armedAt: performance.now() }
    let captured = true
    try {
      ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
    } catch (error) {
      captured = false
      sendTapLog('capture failed', { pointerId: e.pointerId, error: (error as Error)?.name ?? String(error) })
    }
    sendTapLog('down armed', { pointerId: e.pointerId, pointerType: e.pointerType, captured, hasText: Boolean(ta?.value.trim()) })
  }, [inputRef])

  // Capture keeps events on the original button. A slide selects the button
  // under the pointer on release, and leaving both buttons cancels it.
  const buttonAt = useCallback((e: React.PointerEvent) => {
    const hit = document.elementFromPoint(e.clientX, e.clientY)?.closest('button')
    return hit === micRef.current ? 'mic' : hit === sendRef.current ? 'send' : null
  }, [])

  // Roomy's first label can be more than 16px up. A thumb drifting up
  // short of that line still counts as a press. Compact keeps its limit.
  const pastTap = useCallback((d: NonNullable<typeof dragRef.current>, e: React.PointerEvent, distance: number) => {
    const up = d.startY - e.clientY
    if (controls.roomy && up > 0 && up < d.step && Math.abs(e.clientX - d.startX) <= 16) return false
    return distance > 16
  }, [controls.roomy])

  const onPointerMove = useCallback((e: React.PointerEvent) => {
    const d = dragRef.current
    if (!d || d.pointerId !== e.pointerId) return
    stopEventPropagation(e)
    const dx = Math.abs(e.clientX - d.startX)
    const dy = Math.abs(e.clientY - d.startY)
    // A sideways slide cannot turn into an interrupt. Only Send can arm one.
    if (!d.axis && Math.max(dx, dy) >= 8) d.axis = dx > dy ? 'slide' : 'pull'
    if (d.axis === 'slide') {
      setPointed(buttonAt(e))
      return
    }
    const tier = hasTargets && e.currentTarget === sendRef.current ? computeInterruptDragTier({
      startY: d.startY,
      clientY: e.clientY,
      step: d.step,
      chatTop: d.chatTop,
    }) : 0
    if (tier > 0 || pastTap(d, e, Math.hypot(dx, dy))) d.moved = true
    if (tier !== d.tier) { d.tier = tier; setDragTier(tier) }
  }, [buttonAt, hasTargets, pastTap])

  const endDrag = (e: React.PointerEvent) => {
    const d = dragRef.current
    if (!d || d.pointerId !== e.pointerId) {
      sendTapLog('end unmatched', { type: e.type, pointerId: e.pointerId, heldPointerId: d?.pointerId ?? null })
      return
    }
    stopEventPropagation(e)
    dragRef.current = null
    setPointed(null)
    setDragTier(0)
    const distance = Math.round(Math.hypot(e.clientX - d.startX, e.clientY - d.startY))
    sendTapLog('end', { type: e.type, pointerId: e.pointerId, moved: d.moved, distance, tier: d.tier, heldForMs: Math.round(performance.now() - d.armedAt) })
    if (e.type !== 'pointerup') return
    if (d.tier >= 1) {
      onInterruptTier(d.tier)
      return
    }
    if (d.axis !== 'slide' && (d.moved || pastTap(d, e, distance))) return
    const action = d.axis === 'slide' ? buttonAt(e) : e.currentTarget === micRef.current ? 'mic' : 'send'
    if (action === 'mic' && !controls.roomy) controls.onToggleMic()
    if (action === 'send') activate()
  }

  const gestures = {
    onPointerDown,
    onPointerMove,
    onPointerUp: endDrag,
    onPointerCancel: endDrag,
    onLostPointerCapture: endDrag,
  }
  const onSendClick = (e: React.MouseEvent<HTMLButtonElement>) => {
    stopEventPropagation(e)
    sendTapLog('click', { detail: e.detail })
    if (e.detail === 0) activate() // Pointers already acted on release.
  }
  return { micRef, sendRef, pointed, dragTier, gestures, onSendClick }
}

export function RoomySendArrow() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3.75 8h8.5M8.5 4.25L12.25 8L8.5 11.75" />
    </svg>
  )
}

function RoomySendButton({ inputRef, hasTargets, hasText, dictating, sendingVoice, onEmpty, onSubmit, onInterruptTier }: {
  inputRef: React.RefObject<HTMLTextAreaElement | null>
  hasTargets: boolean
  hasText: boolean
  dictating: boolean
  onEmpty: () => void
  sendingVoice: boolean
  onSubmit: () => void
  onInterruptTier: (tier: number) => void
}) {
  // An empty field still lets the user pull to interrupt. Only a tap can
  // finish dictation, and the microphone is a separate control in Roomy.
  const activate = () => {
    if (!hasTargets) return
    if (hasText || dictating) onSubmit()
    else onEmpty()
  }
  const { sendRef, dragTier, gestures, onSendClick } = useSendGesture(inputRef, hasTargets, activate, onInterruptTier, { roomy: true })
  return (
    <button
      type="button"
      ref={sendRef}
      className={`conv-slot-btn conv-send-btn${dragTier ? ` send-hint-arming send-hint-arming-${dragTier}` : (hasText || sendingVoice) && hasTargets ? '' : ' is-empty'}`}
      disabled={!hasTargets}
      aria-busy={sendingVoice}
      aria-label={sendingVoice ? 'Sending…' : 'Send'}
      title={sendingVoice ? 'Sending…' : 'Send'}
      {...gestures}
      onClick={onSendClick}
    >
      {sendingVoice ? '…' : <RoomySendArrow />}
      {dragTier > 0 && <span className="send-hint-tier">{INTERRUPT_TIER_LABEL[dragTier]}</span>}
    </button>
  )
}

function SendHint({
  sendTargets,
  inputRef,
  recording,
  sendingVoice,
  onToggleMic,
  onSubmit,
  onInterruptTier,
  onActivateVoice,
  voiceGlyph,
  retryMic,
}: {
  sendTargets: string[]
  inputRef: React.RefObject<HTMLTextAreaElement | null>
  recording: boolean
  sendingVoice: boolean
  onToggleMic: () => void
  onSubmit: () => void
  onInterruptTier: (tier: number) => void
  onActivateVoice?: () => void
  voiceGlyph?: { glyph: VoiceComposerGlyph; label: string | null } | null
  retryMic?: boolean
}) {
  const [kind, setKind] = useState<'' | 'empty' | 'newline' | 'enter'>('')
  const [hasText, setHasText] = useState(false)
  const hasTargets = sendTargets.length > 0
  const activate = () => {
    const ta = inputRef.current
    onActivateVoice?.()
    const hasDraft = Boolean(ta?.value.trim())
    sendTapLog('activate', { hasTargets, hasDraft, hasField: Boolean(ta) })
    if (hasTargets && (hasDraft || recording)) onSubmit()
    else ta?.focus()
  }
  const { micRef, sendRef, pointed, dragTier, gestures, onSendClick } = useSendGesture(inputRef, hasTargets, activate, onInterruptTier, { roomy: false, onToggleMic })

  const update = useCallback(() => {
    const el = inputRef.current as HTMLTextAreaElement | null
    const val = el?.value ?? ''
    setHasText(Boolean(val.trim()))
    if (!val) {
      setKind(hasTargets ? 'empty' : '')
      return
    }
    const pos = el!.selectionStart ?? val.length
    const lineStart = val.lastIndexOf('\n', pos - 1) + 1
    const currentLine = val.slice(lineStart, pos)
    setKind(currentLine.endsWith(' ') ? 'newline' : 'enter')
  }, [hasTargets, inputRef])

  useEffect(() => {
    update()
  }, [hasTargets, update])

  useEffect(() => {
    const el = inputRef.current as HTMLTextAreaElement | null
    if (!el) return
    const handler = () => update()
    el.addEventListener('input', handler)
    el.addEventListener('keyup', handler)
    el.addEventListener('focus', handler)
    el.addEventListener('blur', handler)
    return () => {
      el.removeEventListener('input', handler)
      el.removeEventListener('keyup', handler)
      el.removeEventListener('focus', handler)
      el.removeEventListener('blur', handler)
    }
  }, [inputRef, update])

  const mic = composerMicAppearance(recording)
  const paused = voiceGlyph?.glyph === 'paused'

  return (
    <div className="fleet-composer-actions">
      <button
        type="button"
        ref={micRef}
        className="fleet-composer-mic-toggle"
        aria-label={retryMic ? 'Retry microphone' : paused ? 'Resume dictation' : mic.label}
        title={voiceGlyph?.label ?? mic.label}
        aria-pressed={mic.ariaPressed && !retryMic}
        data-pointed={pointed === 'mic'}
        {...gestures}
        onClick={e => {
          stopEventPropagation(e)
          if (e.detail === 0) onToggleMic()
        }}
      >
        <VoiceMicGlyph glyph={voiceGlyph?.glyph ?? null} slashed={mic.slashed || paused} />
      </button>
      <button
        type="button"
        ref={sendRef}
        className={`fleet-chat-send-hint${dragTier ? ` send-hint-arming send-hint-arming-${dragTier}` : ''}`}
        aria-busy={sendingVoice}
        aria-label={sendingVoice ? 'Sending…' : hasTargets && (hasText || recording) ? 'Send message' : 'Focus composer'}
        aria-hidden={kind === ''}
        data-pointed={pointed === 'send'}
        {...gestures}
        onClick={onSendClick}
      >
        {/* Both choices size the same grid cell, even while hidden. */}
        <span>{sendingVoice ? '…' : '↵'}</span>
        <span className="send-hint-choice" aria-hidden={kind !== 'newline'}>newline</span>
        <span className="send-hint-choice send-hint-target" aria-hidden={kind === 'newline'}>
          {hasTargets && <>→&nbsp;{sendTargets.join(' + ')}</>}
        </span>
        {dragTier > 0 && <span className="send-hint-tier">{INTERRUPT_TIER_LABEL[dragTier]}</span>}
      </button>
    </div>
  )
}

/**
 * Rename-only rewrite: same conversation, new labels. Rewrites filter terms
 * and explicit send-list entries that used an old friendly name. Returns the
 * inputs by reference when nothing changed, so callers can skip the write.
 */
function rewriteRenamedFilterAndTargets(
  filter: [string, string][][],
  sendTargets: string[] | null | undefined,
  prevNames: Record<string, string>,
  currNames: Record<string, string>,
): { filter: [string, string][][]; sendTargets: string[] | null | undefined; changed: boolean } {
  let newFilter = filter
  let newTargets = sendTargets
  let changed = false
  for (const [id, oldName] of Object.entries(prevNames)) {
    const newName = currNames[id]
    if (!newName || oldName === newName) continue
    if (newFilter.some(clause => clause.some(([, label]) => label === oldName))) {
      newFilter = newFilter.map(clause =>
        clause.map(([role, label]) => [role, label === oldName ? newName : label] as [string, string])
      )
      changed = true
    }
    if (Array.isArray(newTargets) && newTargets.includes(oldName)) {
      newTargets = newTargets.map(label => label === oldName ? newName : label)
      changed = true
    }
  }
  return { filter: newFilter, sendTargets: newTargets, changed }
}

function updateFleetChatShapeProps(editor: any, shapeId: any, props: Record<string, unknown>) {
  const shape = editor.getShape(shapeId)
  const wasLocked = !!shape?.isLocked
  // The shape's own type: a mini chat on the canvas is this chat too.
  const type = shape?.type ?? 'fleet-chat'
  if (wasLocked) editor.updateShape({ id: shapeId, type, isLocked: false })
  editor.updateShape({
    id: shapeId,
    type,
    props,
  })
  if (wasLocked) editor.updateShape({ id: shapeId, type, isLocked: true })
}

type UnreadRailStartDrag = (
  e: React.PointerEvent,
  pillType: 'agent' | 'label',
  value: string,
  displayName: string,
  color: string,
  onTap?: (e: PointerEvent) => void,
  onDragComplete?: () => void,
) => void

const UNREAD_RAIL_SIZES: Record<UnreadRailMode, { label: string; lines: string }> = {
  folded: { label: 'Folded', lines: 'M3 6h6' },
  compact: { label: 'Compact', lines: 'M3 3.5h6M3 6h6M3 8.5h6' },
  enlarged: { label: 'Enlarged', lines: 'M1.5 1.5h9v9h-9zM3.5 4h5M3.5 6h5M3.5 8h5' },
}

type UnreadRailRow = ReturnType<typeof getUnreadAgentRailRows>[number]
type RoomyRailProps = RoomyPickerProps & { agents: any[] }
const unreadRailRowId = (row: UnreadRailRow) => row.id || row.exactName
const NO_RAIL_ROWS: readonly UnreadRailRow[] = []

// Model labels in a chat belong to this reader's own spawn-availability
// context (their identity, this document's project, the usual machine): the
// Agents panel publishes that context's list, and its remembered list covers
// a chat with no panel open. Another context's list never labels these rows.
function useChatSpawnModels() {
  const identity = useFleetIdentity()
  const doc = useContext(ProjectContext)
  return useSharedSpawnModels({ user: identity.id, project: doc?.projectName, machine: null })
}

export function FleetUnreadAgentRailView({
  rows,
  roomy,
  startDrag,
  onSelectAgent,
  loadPeople,
  findPeople,
  chatAgent = null,
  grabbing = false,
}: {
  rows: UnreadRailRow[]
  roomy?: RoomyRailProps
  startDrag: UnreadRailStartDrag
  onSelectAgent: (name: string, id: string) => void
  /** Everybody from the last month, newest first. Asked for only when the list is enlarged. */
  loadPeople: () => Promise<any[]>
  /** Anybody whose name contains this text. */
  findPeople: (text: string) => Promise<any[]>
  /** The agent this chat is with, when it's with just one. */
  chatAgent?: any
  grabbing?: boolean
}) {
  const [railState, setRailState] = useState<UnreadRailState>(INITIAL_UNREAD_RAIL_STATE)
  const inbox = useContext(FrontInboxContext)
  const [terminal, setTerminal] = useState<UnreadRailRow | null>(null)
  const [hovering, setHovering] = useState(false)
  // Model labels come from the shared catalog (last time's until the live one
  // lands), so rows are derived from the agents rather than stored with the
  // labels of whatever list happened to be loaded when they were fetched.
  const spawnModels = useChatSpawnModels()
  const [people, setPeople] = useState<{ agents: any[] | null; failed?: boolean }>({ agents: null })
  const peopleRows = useMemo(() => getFleetAgentDirectoryRows(people.agents ?? [], { spawnModels }), [people.agents, spawnModels])
  const [findText, setFindText] = useState('')
  const [found, setFound] = useState<{ text: string; agents: any[]; failed?: boolean }>({ text: '', agents: [] })
  const foundRows = useMemo(
    () => found.agents.map((agent) => toFleetAgentDirectoryRow(agent, { spawnModels })),
    [found.agents, spawnModels],
  )
  const railRef = useRef<HTMLDivElement>(null)
  const findRef = useRef<HTMLInputElement>(null)
  const { mode } = railState
  const enlarged = mode === 'enlarged'
  const setPickerOpen = useCallback((open: boolean) => {
    setRailState(prev => sizeUnreadRail(prev, open ? 'enlarged' : 'folded'))
  }, [])
  const move = useAgentProjectMove(chatAgent, mode !== 'folded', undefined, !!roomy)
  const choosing = enlarged && move.choosing
  const typed = enlarged ? findText.trim().toLowerCase() : ''
  const finding = choosing ? '' : typed

  // The projects take the names' place, in the full list. Afterwards the list is
  // the size it was.
  const compactBefore = useRef(false)
  const chooseProject = () => {
    compactBefore.current = mode === 'compact'
    setRailState((prev) => sizeUnreadRail(prev, 'enlarged'))
    move.setChoosing(true)
  }
  const wasChoosing = useRef(false)
  useEffect(() => {
    const over = wasChoosing.current && !choosing
    wasChoosing.current = choosing
    setFindText('')
    if (choosing && !_isTouchDevice) findRef.current?.focus()
    if (!over) return
    move.setChoosing(false)
    if (compactBefore.current) setRailState(finishUnreadRailDrag)
  }, [choosing])

  // Who was here last time shows at once, and the answer updates it.
  useEffect(() => {
    if (!enlarged) { setFindText(''); return }
    let open = true
    loadPeople().then(
      agents => { if (open) setPeople({ agents }) },
      () => { if (open) setPeople(last => ({ ...last, failed: true })) },
    )
    return () => { open = false }
  }, [enlarged, loadPeople])

  useEffect(() => {
    if (!finding) return
    let live = true
    const timer = setTimeout(() => {
      findPeople(finding).then(
        agents => { if (live) setFound({ text: finding, agents }) },
        () => { if (live) setFound({ text: finding, agents: [], failed: true }) },
      )
    }, 150)
    return () => { live = false; clearTimeout(timer) }
  }, [finding, findPeople])

  const focusFind = !roomy || choosing
  // Escape closes the list. Without this the chat takes it as an interrupt.
  useEffect(() => {
    if (!enlarged || inbox?.taskOpen) return
    if (focusFind && !_isTouchDevice) findRef.current?.focus()
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      if (terminal) {
        e.preventDefault()
        e.stopImmediatePropagation()
        setTerminal(null)
        return
      }
      const focus = document.activeElement
      const host = railRef.current || findRef.current
      if (focus && focus !== document.body && !host?.closest('.fleet-chat-shape')?.contains(focus)) return
      e.preventDefault()
      e.stopImmediatePropagation()
      if (choosing) move.setChoosing(false)
      else setRailState(finishUnreadRailDrag)
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [enlarged, choosing, move.setChoosing, focusFind, terminal, inbox?.taskOpen])

  // Unread first, then everybody else. While a pointer is on the list, or it's
  // enlarged, names keep their places: one that's read stays, and new ones go
  // at the end.
  const chatAgents = roomy?.agents
  const everybody = useMemo(() => {
    if (!enlarged) return rows
    const ids = new Set(rows.map(unreadRailRowId))
    // Keep Roomy's first screen of names available on the opening tap.
    // The complete month of correspondents follows, without a cutoff.
    const local = chatAgents && rows.length < 20
      ? getFleetAgentDirectoryRows(chatAgents.filter(a =>
        a?.id && !a.human && fleetAgentListed(a) && a.id !== 'fleet:tlda' && !ids.has(a.id),
      ).slice(0, 20 - rows.length), { spawnModels })
      : NO_RAIL_ROWS
    for (const row of local) ids.add(unreadRailRowId(row))
    return [...rows, ...local, ...peopleRows.filter(row => !ids.has(unreadRailRowId(row)))]
  }, [enlarged, rows, chatAgents, peopleRows, spawnModels])
  const held = enlarged || (mode === 'compact' && (hovering || grabbing))
  const railRows = useHeldRows(everybody, held, '', unreadRailRowId)
  // Only the front Inbox mixes tasks and people. In a paper useHeldRows
  // already appends late correspondents without moving the first names.
  const opening = useRef<{ rows: readonly UnreadRailRow[]; partners: Set<string> } | null>(null)
  const front = !!inbox
  const pending = enlarged && inbox && !inbox.ready
  if (!enlarged || !inbox || pending) opening.current = null
  else opening.current ??= { rows: railRows, partners: inbox.partners }
  const firstRows = opening.current?.rows ?? railRows
  const heldRows = useMemo(() => {
    if (!enlarged || !front || !peopleRows.length) return firstRows
    const ids = new Set(firstRows.map(unreadRailRowId))
    return [...firstRows, ...peopleRows.filter(row => !ids.has(unreadRailRowId(row)))]
  }, [firstRows, enlarged, front, peopleRows])
  // Names in the list match as you type; the rest follow from the server.
  const matches = useMemo(() => {
    if (!finding) return heldRows
    const near = heldRows.filter(row => row.exactName.toLowerCase().includes(finding) || row.displayName.toLowerCase().includes(finding))
    const ids = new Set(near.map(unreadRailRowId))
    return [...near, ...(found.text === finding ? foundRows.filter(row => !ids.has(unreadRailRowId(row))) : [])]
  }, [finding, found.text, foundRows, heldRows])
  const ordered = useHeldRows(matches, held, finding, unreadRailRowId)
  // The held order starts with unread senders from the folded rail. In
  // Roomy, show the current conversation first, even while people load.
  const shownRows = useMemo(() => {
    const id = roomy?.agentId
    if (!id || !enlarged) return ordered
    const current = ordered.find(row => row.id === id)
    const agent = chatAgent?.id === id ? chatAgent : chatAgents?.find(agent => agent.id === id)
    if (!current && !agent) return ordered
    return [current ?? toFleetAgentDirectoryRow(agent, { spawnModels }), ...ordered.filter(row => row.id !== id)]
  }, [ordered, enlarged, finding, roomy?.agentId, chatAgent, chatAgents, spawnModels])
  const unreadIds = useMemo(() => new Set(rows.map(unreadRailRowId)), [rows])
  const failed = finding ? found.text === finding && found.failed : enlarged && people.failed

  // With nobody unread there's no compact list: only a faint dot, which opens the full one.
  const nobody = !enlarged && heldRows.length === 0
  useEffect(() => {
    if (!nobody) return
    setHovering(false)
    setRailState((prev) => resetUnreadRailIfEmpty(prev, 0))
  }, [nobody])

  const showAt = (next: UnreadRailMode) => (e: React.MouseEvent) => {
    stopEventPropagation(e)
    setRailState((prev) => sizeUnreadRail(prev, next))
  }
  const select = (name: string, id: string) => {
    onSelectAgent(front ? inboxDmLabel(id, name) : name, id)
    // Found who they wanted: the full list goes. The compact one stays for the next unread.
    setRailState((prev) => prev.mode === 'enlarged' ? sizeUnreadRail(prev, 'folded') : prev)
  }
  const pick = (row: UnreadRailRow) => select(row.exactName, unreadRailRowId(row))
  const directoryRows = pending ? shownRows.filter(row => row.id === roomy?.agentId) : opening.current?.partners
    ? shownRows.filter(row => row.id === roomy?.agentId || !opening.current?.partners?.has(row.id))
    : shownRows
  const find = enlarged && (
    <input
      ref={findRef}
      type="search"
      className="fleet-unread-rail-find"
      placeholder="Find"
      aria-label={roomy && choosing ? 'Find a project' : 'Find by name'}
      autoComplete="off"
      autoCapitalize="none"
      autoCorrect="off"
      spellCheck={false}
      value={findText}
      onPointerDown={stopEventPropagation}
      onChange={(e) => setFindText(e.target.value)}
      onKeyDown={(e) => {
        if (e.key !== 'Enter' || !typed) return
        if (choosing) {
          // Roomy requires a tap on the destination to move a chat.
          if (roomy) return
          const project = moveProjectRows(move.options, typed).find(p => p.canStart)
          if (project) void move.pick(project)
        } else if (ordered[0]) pick(ordered[0])
      }}
    />
  )
  if (roomy) {
    const emptyText = pending ? '' : failed ? 'Couldn’t load' : finding
      ? found.text === finding ? 'No matches' : ''
      : people.agents === null ? '' : 'No conversations yet.'
    return <>
      <ConversationalHeader
        {...roomy}
        pickerOpen={enlarged}
        setPickerOpen={setPickerOpen}
        rows={directoryRows}
        unreadIds={unreadIds}
        move={move}
        projectQuery={typed}
        onChooseProject={chooseProject}
        find={find}
        emptyText={emptyText}
        onSelectAgent={select}
        onDragName={(event, row, complete) => startDrag(event, 'agent', row.exactName, row.displayName, row.color, undefined, complete)}
        onTerminal={setTerminal}
        terminalOpen={!!terminal}
      />
      {terminal && enlarged && <TerminalHoverPane
        agentId={terminal.id} agentName={terminal.exactName} pinned overChat
        terminalInputAllowed={effectiveTerminalInputAllowed(terminal.agent)}
        anchorRef={findRef} onDismiss={() => setTerminal(null)}
        onMouseEnter={() => {}} onMouseLeave={() => {}} />}
    </>
  }
  return (
    <div
      ref={railRef}
      className="fleet-unread-agent-rail"
      data-rail-mode={mode}
      aria-label="Unread conversations"
      // A finger rests on nothing: only a mouse or pen can be over the list.
      onPointerEnter={(e) => setHovering(e.pointerType !== 'touch')}
      onPointerLeave={() => setHovering(false)}
    >
      {/* The same at every size, so nothing in it moves from under a pointer. */}
      <div className="fleet-unread-rail-header" onPointerDown={stopEventPropagation}>
        <button
          type="button"
          className="fleet-unread-rail-chip"
          data-rail-action="next"
          data-nobody={rows.length === 0 || undefined}
          aria-expanded={mode !== 'folded'}
          aria-label={`${rows.length} unread ${rows.length === 1 ? 'sender' : 'senders'}`}
          onClick={showAt(nobody ? 'enlarged' : nextUnreadRailMode(mode))}
        >
          <span className="fleet-unread-rail-dot" aria-hidden="true" />
          <span className="fleet-unread-rail-count">{rows.length || '\u00a0'}</span>
        </button>
        {!nobody && <span className="fleet-unread-rail-sizes" role="group" aria-label="List size">
          {UNREAD_RAIL_MODES.map((size) => (
            <button
              key={size}
              type="button"
              className="fleet-unread-rail-btn"
              data-rail-action={size}
              aria-label={UNREAD_RAIL_SIZES[size].label}
              aria-pressed={mode === size}
              disabled={size === 'compact' && mode !== size && rows.length === 0}
              onClick={showAt(size)}
            >
              <svg viewBox="0 0 12 12" aria-hidden="true"><path d={UNREAD_RAIL_SIZES[size].lines} /></svg>
            </button>
          ))}
        </span>}
        {choosing && <AgentMoveHeading move={move} />}
        {find}
      </div>
      {mode !== 'folded' && (
        <div className="fleet-unread-rail-rows" onPointerDown={stopEventPropagation} onTouchStart={stopEventPropagation} onTouchEnd={stopEventPropagation}>
          {enlarged && !choosing && inbox?.list({ query: finding, pick: select })}
          {choosing ? <AgentMoveProjects move={move} finding={typed} /> : directoryRows.map((row) => (
            <div key={unreadRailRowId(row)} className="fleet-unread-rail-row">
              {enlarged && <span className="fleet-unread-rail-dot" data-unread={unreadIds.has(unreadRailRowId(row)) || undefined} />}
              <FleetAgentDirectoryNameColumn
                row={row}
                spawnModels={spawnModels}
                onAgentPointerDown={(event, agentRow) => startDrag(
                  event,
                  'agent',
                  agentRow.exactName,
                  agentRow.displayName,
                  agentRow.color,
                  () => pick(agentRow),
                  () => setRailState(finishUnreadRailDrag),
                )}
              />
            </div>
          ))}
          {failed && <div className="fleet-unread-rail-failed" role="alert">Couldn’t load</div>}
        </div>
      )}
      {mode !== 'folded' && <AgentMoveLine move={move} onChoose={chooseProject} onStopChoosing={() => move.setChoosing(false)} />}
    </div>
  )
}

function FleetUnreadAgentRail({
  unreadCounts,
  roomy,
  displayedUnreadSenderIds,
  startDrag,
  onSelectAgent,
  chatAgent,
  grabbing = false,
}: {
  unreadCounts: Record<string, number>
  roomy?: RoomyRailProps
  displayedUnreadSenderIds: ReadonlySet<string>
  startDrag: UnreadRailStartDrag
  onSelectAgent: (name: string, id: string) => void
  chatAgent: any
  grabbing?: boolean
}) {
  // Only agents with unread messages become rows, so only they are watched.
  const unreadAgents = useFleetAgentsSelection(
    agents => agents.filter((agent: any) => (unreadCounts[agent.id] || 0) > 0 && !displayedUnreadSenderIds.has(agent.id)),
    [unreadCounts, displayedUnreadSenderIds],
  )
  const spawnModels = useChatSpawnModels()
  const unreadRows = useMemo(
    () => getUnreadAgentRailRows(unreadAgents, unreadCounts, displayedUnreadSenderIds, { spawnModels }),
    [unreadAgents, unreadCounts, displayedUnreadSenderIds, spawnModels],
  )

  return (
    <FleetUnreadAgentRailView
      rows={unreadRows}
      roomy={roomy}
      startDrag={startDrag}
      onSelectAgent={onSelectAgent}
      loadPeople={fetchRecentCorrespondents}
      findPeople={findAgentsByName}
      chatAgent={chatAgent}
      grabbing={grabbing}
    />
  )
}

// How long typing pauses before the Filter tab searches the server.
const FILTER_SEARCH_PAUSE_MS = 250

/** Filter mode — uses native click listeners to bypass tldraw event interception */
export function FleetChatFilterMode({
  tasks,
  filter,
  sendTargets,
  shapeId,
  editor,
  externalPillOver,
  surface = 'body',
  onClose,
}: {
  tasks: ReturnType<typeof useFleetTasks>
  filter: [string, string][][]
  sendTargets: string[]
  shapeId: any
  editor: any
  externalPillOver?: { role: string; value: string; displayName: string; pillType?: string; clientPoint?: { x: number; y: number } } | null
  surface?: 'body' | 'overlay'
  onClose?: () => void
}) {
  // Native pointerup delegation on document capture — bypasses tldraw and works on touch.
  const filterModeRef = useRef<HTMLDivElement>(null)
  const filterRef = useRef(filter)
  filterRef.current = filter
  const updateChatProps = useCallback((props: Record<string, unknown>) => {
    updateFleetChatShapeProps(editor, shapeId, props)
  }, [editor, shapeId])
  const choiceAgents = useFleetAgents()
  const [choiceQuery, setChoiceQuery] = useState('')
  const [choiceScope, setChoiceScope] = useState<'all' | 'awake'>('all')
  // Names and the Agents sort can arrive independently, even after the awake
  // lookup finishes. Follow both until the person starts choosing a row.
  const savedView = useSyncExternalStore(subscribePref, () => getPref('fleet-agents-view'))
  const [heldView, setHeldView] = useState<AgentPanelView | null>(null)
  const view = useMemo(() => heldView ?? normalizeAgentsView(savedView), [heldView, savedView])
  const holdOrder = () => setHeldView(view)
  // Use the panel's existing metadata without fetching projects or accounts on open.
  const { subscribe, getDirectoryMetadata } = useFleetAgentHoverActions()
  const { projects } = useSyncExternalStore(subscribe, getDirectoryMetadata, getDirectoryMetadata)
  const spawnModels = useChatSpawnModels()
  const choices = useMemo(() => ({ agents: choiceAgents.filter(agent => fleetAgentListed(agent)) }), [choiceAgents])
  useEffect(() => {
    loadAwakeFleetAgents().catch((error: Error) => console.warn('[fleet] awake agents unavailable:', error.message))
  }, [])
  // Once held, only a local header click reorders the roster. New rows go last.
  const { shownAgents: heldAgents, getTasksForAgent } = useAgentDirectoryOrder(
    choices, view, tasks, projects, spawnModels, heldView !== null, 'append',
  )
  const filterRows = useMemo(() => getFleetAgentDirectoryRows(heldAgents, { spawnModels }), [heldAgents, spawnModels])
  const awakeChoiceCount = useMemo(() => filterRows.filter(row => !row.dimmed).length, [filterRows])
  const visibleFilterRows = useMemo(() => chatFilterAgentRows(filterRows, choiceQuery, choiceScope), [filterRows, choiceQuery, choiceScope])
  const matchingAgents = useMemo(() => visibleFilterRows.map(row => row.agent), [visibleFilterRows])
  const families = useAgentDirectoryFamilies(matchingAgents, view, choiceQuery.trim())
  // The rows above search the agents this page holds. Sleeping ones may not be
  // held yet, so ask the server too; its matches then join those rows.
  const findMoreRef = useRef<(() => void) | null>(null)
  const findText = choiceQuery.trim()
  useEffect(() => {
    if (!findText) return
    const controller = new AbortController()
    let cursor: string | null = null
    let busy = false
    let done = false
    const find = async () => {
      if (busy || done) return
      busy = true
      try {
        cursor = await findFleetAgents(findText, cursor, controller.signal)
        done = !cursor
      } catch (error) {
        // Typing on cancels a search. After a real failure the held agents are
        // still searched, and scrolling the list tries again.
        if (!controller.signal.aborted) console.warn('[fleet-chat] agent search failed:', error)
      } finally {
        busy = false
      }
    }
    const wait = window.setTimeout(find, FILTER_SEARCH_PAUSE_MS)
    findMoreRef.current = find
    return () => { window.clearTimeout(wait); controller.abort(); findMoreRef.current = null }
  }, [findText])
  const { startDrag } = usePillDrag()

  useEffect(() => {
    function handlePointerUp(e: PointerEvent) {
      const target = e.target as HTMLElement
      const filterMode = filterModeRef.current
      if (!filterMode || !filterMode.contains(target)) return

      // Remove term ×
      const termX = target.closest('.fleet-filter-term-x') as HTMLElement
      if (termX) {
        const ci = parseInt(termX.dataset.clause || '0', 10)
        const ti = parseInt(termX.dataset.term || '0', 10)
        const f = filterRef.current
        const newFilter = f.map((cl, i) => {
          if (i !== ci) return cl
          return cl.filter((_, j) => j !== ti)
        }).filter(cl => cl.length > 0)
        updateChatProps({ filter: newFilter })
        return
      }

      // Clear all
      if (target.closest('.fleet-filter-clear')) {
        updateChatProps({ filter: [] })
        return
      }
    }
    document.addEventListener('pointerup', handlePointerUp, { capture: true })
    return () => document.removeEventListener('pointerup', handlePointerUp, { capture: true })
  }, [shapeId, editor, updateChatProps])

  const pillOver = externalPillOver ?? null

  // AND-group hover detection via pill shape position vs DOM bounding rects.
  // Pointer events don't work during drag because FleetAgentsShape holds pointer capture.
  // Instead, poll the pill's screen position each frame and check against clause box rects.
  const toPaneRef = useRef<HTMLDivElement>(null)
  const fromPaneRef = useRef<HTMLDivElement>(null)
  // The one SEE preview, centered over the To/From quadrant. Its clause boxes
  // are the AND targets; the half the pill is over picks the added role.
  const seeStripRef = useRef<HTMLDivElement>(null)
  const sendZoneRef = useRef<HTMLDivElement>(null)
  const groupZoneRef = useRef<HTMLDivElement>(null)
  // The DM zone publishes the legacy 'replace' role: renamed zone, unchanged commit.
  const dmZoneRef = useRef<HTMLDivElement>(null)

  // AND-group hover detection with hysteresis to prevent oscillation.
  // Once hovering a group, stick to it until the pill clearly leaves (EXIT_PAD away).
  // Enter a group with ENTER_PAD tolerance.
  const lastGroupRef = useRef<{ pane: string; idx: number; rect: DOMRect } | null>(null)

  const hoveredGroup = useValue('filter-hovered-group', () => {
    // Same-editor drags must use the filter-mode DOM panes: the visible active pane
    // and committed filter have to come from the same hit test. The external
    // role is only authoritative when this editor cannot see the pill shape.
    if (!pillOver) { lastGroupRef.current = null; return null }
    const screenPt = pillOver.clientPoint
    if (!screenPt) { lastGroupRef.current = null; return null }

    const EXIT_PAD = 30

    // Which half of the To/From quadrant holds the point: the SEE preview is
    // centered across both, so the half, not the box, decides the role.
    const inRect = (el: HTMLElement | null) => {
      if (!el) return false
      const r = el.getBoundingClientRect()
      return screenPt.x >= r.x && screenPt.x <= r.x + r.width &&
        screenPt.y >= r.y && screenPt.y <= r.y + r.height
    }
    const quadrantHalf = inRect(toPaneRef.current) ? 'to' as const
      : inRect(fromPaneRef.current) ? 'from' as const
        : null
    // The SEE clause box under the point, as an index into the current filter.
    // The trailing new-OR box is not an existing clause, so it never matches.
    const seeClauseAt = (pad: number) => {
      const boxes = seeStripRef.current?.querySelectorAll('.fleet-filter-and-group') ?? []
      for (let i = 0; i < boxes.length && i < filter.length; i++) {
        const r = boxes[i].getBoundingClientRect()
        if (screenPt.x >= r.x - pad && screenPt.x <= r.x + r.width + pad &&
            screenPt.y >= r.y - pad && screenPt.y <= r.y + r.height + pad) {
          return { idx: i, rect: DOMRect.fromRect(r) }
        }
      }
      return null
    }

    // Box-direct check first: a point strictly inside a clause box always
    // wins, even when sticky on a neighbor. Adjacent boxes sit closer than
    // EXIT_PAD, so without this the sticky halo makes adjacent clauses
    // untargetable; boundary points fall through to the sticky check below.
    if (quadrantHalf) {
      const hit = seeClauseAt(0)
      if (hit) {
        lastGroupRef.current = { pane: quadrantHalf, idx: hit.idx, rect: hit.rect }
        return { pane: quadrantHalf, idx: hit.idx }
      }
    }

    // If we have a sticky group, check if pill is still near it
    const last = lastGroupRef.current
    if (last) {
      const r = last.rect
      if (screenPt.x >= r.x - EXIT_PAD && screenPt.x <= r.x + r.width + EXIT_PAD &&
          screenPt.y >= r.y - EXIT_PAD && screenPt.y <= r.y + r.height + EXIT_PAD) {
        // A clause box straddles the To/From midline: crossing it keeps the
        // clause but follows the half the pill is now over.
        const pane = last.idx >= 0 && quadrantHalf ? quadrantHalf : last.pane as FleetFilterDropRole
        return { pane, idx: last.idx }
      }
      lastGroupRef.current = null
    }

    // R6 zone hit test over live DOM rects.
    const rectOf = (ref: { current: { getBoundingClientRect: () => DOMRect } | null }) => {
      const el = ref.current
      if (!el) return null
      const r = el.getBoundingClientRect()
      return { x: r.x, y: r.y, w: r.width, h: r.height }
    }
    const pane = hitTestFleetDropZone(
      {
        group: rectOf(groupZoneRef),
        replace: rectOf(dmZoneRef),
        send: rectOf(sendZoneRef),
        to: rectOf(toPaneRef),
        from: rectOf(fromPaneRef),
      },
      screenPt,
    )
    if (!pane) return null
    if (pane === 'replace') {
      const el = dmZoneRef.current
      if (el) lastGroupRef.current = { pane, idx: -1, rect: DOMRect.fromRect(el.getBoundingClientRect()) }
      return { pane, idx: -1 }
    }
    if (pane !== 'to' && pane !== 'from') return { pane, idx: -1 }
    // Inside the To/From quadrant: a drop on one of SEE's clause boxes
    // AND-appends to that clause (idx >= 0); anywhere else OR-appends (-1).
    const hit = seeClauseAt(FLEET_DROP_ENTER_PAD)
    if (hit) {
      lastGroupRef.current = { pane, idx: hit.idx, rect: hit.rect }
      return { pane, idx: hit.idx }
    }
    return { pane, idx: -1 }
  }, [pillOver, filter])

  // Compute preview DNF for each pane based on hovered AND group
  const toGroupIdx = hoveredGroup?.pane === 'to' ? hoveredGroup.idx : -1
  const fromGroupIdx = hoveredGroup?.pane === 'from' ? hoveredGroup.idx : -1

  const toPreview = useMemo(() => {
    if (!pillOver) return null
    const role = pillOver.pillType === 'team' ? FLEET_TEAM_TO_ROLE : 'to'
    return buildFilterPreview(filter, role, pillOver.value, toGroupIdx)
  }, [pillOver, filter, toGroupIdx])

  const fromPreview = useMemo(() => {
    if (!pillOver) return null
    const role = pillOver.pillType === 'team' ? FLEET_TEAM_FROM_ROLE : 'from'
    return buildFilterPreview(filter, role, pillOver.value, fromGroupIdx)
  }, [pillOver, filter, fromGroupIdx])

  const replacement = useMemo(() => {
    if (!pillOver) return null
    if (pillOver.pillType === 'agent') return agentTargetInChat(pillOver.value, editor.getShape(shapeId))
    return { filter: fleetFilterForPillDrop(pillOver.pillType, pillOver.value), trafficMode: undefined }
  }, [pillOver, editor, shapeId])
  const replacePreview = replacement?.filter ?? null

  // The SEND display and the SEND commit share one memo, so the previewed
  // list is always exactly what a drop would write.
  const sendTargetsPreview = useMemo(() => {
    if (!pillOver) return null
    return sendZoneNames(sendTargets, pillOver.value)
  }, [pillOver, sendTargets])

  const groupPreview = useMemo(() => {
    if (!pillOver) return null
    return groupPreviewForDrop(filter, pillOver.pillType, pillOver.value)
  }, [pillOver, filter])

  const activePaneRole: FleetFilterDropRole | null = hoveredGroup?.pane ?? null

  const dropPreviews = useMemo(() => ({
    toPreview, fromPreview, replacePreview, sendTargetsPreview, groupPreview, activePaneRole,
  }), [toPreview, fromPreview, replacePreview, sendTargetsPreview, groupPreview, activePaneRole])

  // SEE: the read expression a drop in the hovered zone would leave behind,
  // with exactly the added terms dashed. SEND drops leave it unchanged.
  const seeFilter = useMemo(
    () => seePreviewForRole(dropPreviews, activePaneRole, filter),
    [dropPreviews, activePaneRole, filter],
  )
  const seeAdded = useMemo(() => addedPreviewTerms(filter, seeFilter), [filter, seeFilter])
  const seeQuadrantRole = activePaneRole === 'to' || activePaneRole === 'from' ? activePaneRole : null
  const seeQuadrantGhostRole = !seeQuadrantRole || !pillOver ? null
    : pillOver.pillType === 'team'
      ? (seeQuadrantRole === 'to' ? FLEET_TEAM_TO_ROLE : FLEET_TEAM_FROM_ROLE)
      : seeQuadrantRole

  const sendNames = useMemo(
    () => sendTargetsPreview ?? sendTargets,
    [sendTargetsPreview, sendTargets],
  )
  const sendCandidateIsNew = !!pillOver?.value && !sendTargets.includes(pillOver.value)
  const groupNames = useMemo(
    () => (pillOver ? groupZoneNames(filter, pillOver.value) : []),
    [pillOver, filter],
  )

  // Publish preview state so the release paths can commit the right result.
  // useLayoutEffect (not useEffect) — runs before the browser paint so the
  // published previews and zone rects are current when pointerup fires.
  // Release resolves the role from the release point against the published
  // rects rather than trusting activePaneRole, so hover-settle timing (null
  // or stale on a fast release) can never commit the wrong zone.
  useLayoutEffect(() => {
    if (pillOver) {
      const activeCommit = resolveDropCommit(dropPreviews, activePaneRole)
      const activeValue = !activeCommit ? null
        : activeCommit.kind === 'sendTargets' ? activeCommit.targets : activeCommit.preview
      const intentKey = activePaneRole && activeValue
        ? `${shapeId}:${activePaneRole}:${pillOver.value}:${hashUiIntentState(activeValue)}`
        : null
      filterDropPreview.shapeId = shapeId
      filterDropPreview.toPreview = toPreview
      filterDropPreview.fromPreview = fromPreview
      filterDropPreview.replacePreview = replacePreview
      filterDropPreview.replaceTrafficMode = replacement?.trafficMode
      filterDropPreview.sendTargetsPreview = sendTargetsPreview
      filterDropPreview.groupPreview = groupPreview
      filterDropPreview.activePaneRole = activePaneRole
      // Live zone rects (client frame) for release-point resolution: a fast
      // release re-resolves the role from these instead of trusting hover.
      const zoneRectOf = (ref: { current: { getBoundingClientRect: () => DOMRect } | null }) => {
        const el = ref.current
        if (!el) return null
        const r = el.getBoundingClientRect()
        return { x: r.x, y: r.y, w: r.width, h: r.height }
      }
      filterDropPreview.zoneRects = {
        group: zoneRectOf(groupZoneRef),
        replace: zoneRectOf(dmZoneRef),
        send: zoneRectOf(sendZoneRef),
        to: zoneRectOf(toPaneRef),
        from: zoneRectOf(fromPaneRef),
      }
      if (intentKey && activeCommit && filterDropPreview.intentKey !== intentKey) {
        const tx = beginUiIntent('fleet-chat-filter-drop', {
          surface: 'fleet-chat-filter-overlay',
          input: { kind: 'pill' },
        })
        tx.validTarget({
          target: { shapeId, type: 'fleet-chat' },
          preview: activeCommit.kind === 'sendTargets'
            ? {
              role: activePaneRole,
              sendTargetsHash: hashUiIntentState(activeCommit.targets),
              targetCount: activeCommit.targets.length,
            }
            : {
              role: activePaneRole,
              filterHash: hashUiIntentState(activeCommit.preview),
              clauseCount: activeCommit.preview.length,
            },
        })
        filterDropPreview.intent = tx
        filterDropPreview.intentKey = intentKey
      }
    } else if (filterDropPreview.shapeId === shapeId) {
      // Only clear if WE are the current owner. If another chat has taken
      // ownership in the interim (multiple FleetChatFilterMode components mounted), leave its
      // state alone — otherwise this effect re-running on Chat A would wipe
      // the preview Chat B just published, and the next pointerup on B would
      // see a null shapeId and silently fall through to the position-based
      // fallback (the longstanding "this chat won't filter anymore" bug).
      filterDropPreview.shapeId = null
      filterDropPreview.toPreview = null
      filterDropPreview.fromPreview = null
      filterDropPreview.replacePreview = null
      filterDropPreview.replaceTrafficMode = undefined
      filterDropPreview.sendTargetsPreview = null
      filterDropPreview.groupPreview = null
      filterDropPreview.activePaneRole = null
      filterDropPreview.zoneRects = null
      filterDropPreview.intent = null
      filterDropPreview.intentKey = null
    }
    return () => {
      // Same ownership guard for unmount/re-run cleanup. The cleanup function
      // fires on every dep change, not just unmount, so an unconditional clear
      // would race with another chat's effect body publishing fresh state.
      if (filterDropPreview.shapeId === shapeId) {
        filterDropPreview.shapeId = null
        filterDropPreview.toPreview = null
        filterDropPreview.fromPreview = null
        filterDropPreview.replacePreview = null
        filterDropPreview.replaceTrafficMode = undefined
        filterDropPreview.sendTargetsPreview = null
        filterDropPreview.groupPreview = null
        filterDropPreview.activePaneRole = null
        filterDropPreview.zoneRects = null
        filterDropPreview.intent = null
        filterDropPreview.intentKey = null
      }
    }
  }, [pillOver, dropPreviews, toPreview, fromPreview, replacement, replacePreview, sendTargetsPreview, groupPreview, activePaneRole, shapeId])

  // Render a single chip (role:label) — matches dashboard's chipHtml
  function renderChip(role: string, label: string, opts?: { ghost?: boolean; dashed?: boolean; x?: { ci: number; ti: number } }) {
    const isTeam = role === FLEET_TEAM_FROM_ROLE || role === FLEET_TEAM_TO_ROLE
    const visibleRole = role === FLEET_TEAM_FROM_ROLE
      ? 'from'
      : role === FLEET_TEAM_TO_ROLE
        ? 'to'
        : role
    const teamParent = isTeam ? choiceAgents.find(agent => agent.id === label) : null
    const visibleLabel = teamParent ? agentDisplayLabel(teamParent) : label
    // The value is always the exact friendly_name (an opaque atom); PrettyName is
    // display-only. A plain non-agent label renders verbatim.
    const ghosted = opts?.ghost || opts?.dashed
    return (
      <span className={`fleet-filter-chip fleet-filter-chip-${role}${ghosted ? ' fleet-filter-chip-ghost' : ''}`}>
        <span className="fleet-filter-chip-role">{visibleRole}:</span>
        <span className="fleet-filter-chip-label">
          <PrettyName prettyName={visibleLabel} />
          {isTeam && <span> + team</span>}
        </span>
        {opts?.x && (
          <span className="fleet-filter-term-x" data-clause={opts.x.ci} data-term={opts.x.ti}>×</span>
        )}
      </span>
    )
  }

  // Render AND group box — vertical stack of chips, matching dashboard's .filter-and-group
  function renderAndGroup(
    clause: [string, string][],
    ci: number,
    opts?: { highlight?: boolean; ghostRole?: string; ghostValue?: string; showX?: boolean; dashedKeys?: Set<string> },
  ) {
    const cls = opts?.highlight
      ? 'fleet-filter-and-group fleet-filter-and-group-highlight'
      : 'fleet-filter-and-group fleet-filter-and-group-normal'
    return (
      <div className={cls} data-group-idx={ci}>
        {clause.map(([role, label], ti) => (
          <div key={ti}>
            {renderChip(role, label, {
              ...(opts?.showX ? { x: { ci, ti } } : {}),
              dashed: opts?.dashedKeys?.has(`${role}\0${label}`),
            })}
          </div>
        ))}
        {opts?.ghostRole && opts?.ghostValue && (
          <div>{renderChip(opts.ghostRole, opts.ghostValue, { ghost: true })}</div>
        )}
      </div>
    )
  }

  // Render a plain-name pill for the SEND/GROUP/DM zones (names, never terms).
  function renderNamePill(name: string, opts?: { dashed?: boolean }) {
    return (
      <span className={`fleet-filter-name-pill${opts?.dashed ? ' is-dashed' : ''}`}>
        <PrettyName prettyName={name} />
      </span>
    )
  }

  // Render full DNF as AND group boxes separated by "or"
  function renderDnfExpression(
    dnf: [string, string][][],
    opts?: {
      showX?: boolean
      highlightIdx?: number
      ghostRole?: string
      ghostValue?: string
      dashedKeys?: Set<string>
    },
  ) {
    const groups = dnf.map((clause, ci) => {
      const isHighlighted = opts?.highlightIdx === ci
      return (
        <div key={ci} className="fleet-filter-group-row">
          {ci > 0 && <span className="fleet-filter-or-sep">or</span>}
          {renderAndGroup(clause, ci, {
            highlight: isHighlighted,
            ghostRole: isHighlighted ? opts?.ghostRole : undefined,
            ghostValue: isHighlighted ? opts?.ghostValue : undefined,
            showX: opts?.showX,
            dashedKeys: opts?.dashedKeys,
          })}
        </div>
      )
    })

    // Show new OR group when ghosting and not highlighting any existing group
    const showNewGroup = opts?.ghostRole && opts?.ghostValue &&
      (opts?.highlightIdx === undefined || opts?.highlightIdx < 0) && dnf.length > 0

    return (
      <div className="fleet-filter-group-container">
        {groups}
        {showNewGroup && (
          <div className="fleet-filter-group-row">
            <span className="fleet-filter-or-sep">or</span>
            <div className="fleet-filter-and-group fleet-filter-and-group-highlight">
              {renderChip(opts!.ghostRole!, opts!.ghostValue!, { ghost: true })}
            </div>
          </div>
        )}
      </div>
    )
  }

  return (
    <div
      ref={filterModeRef}
      className={surface === 'overlay' ? 'fleet-filter-mode fleet-filter-mode-overlay' : 'fleet-filter-mode'}
      onPointerDown={stopEventPropagation}
    >
      {pillOver ? (
        /* R6 drop overlay: DM/GROUP left column; SEND + TO/FROM right column
           with one SEE preview centered over the TO/FROM quadrant. */
        <div className="fleet-filter-drop-panes">
          <div
            ref={groupZoneRef}
            className={`fleet-filter-group-zone${hoveredGroup?.pane === 'group' ? ' fleet-filter-pane-active' : ''}`}
          >
            <span className="fleet-filter-pane-label">Group</span>
            <div className="fleet-filter-zone-names">
              {groupNames.map((name, i) => (
                <span key={`${name}-${i}`} className="fleet-filter-name-row">
                  {i > 0 && <span className="fleet-filter-plus-sep">+</span>}
                  {renderNamePill(name)}
                </span>
              ))}
            </div>
          </div>
          <div
            ref={dmZoneRef}
            className={`fleet-filter-dm-zone${hoveredGroup?.pane === 'replace' ? ' fleet-filter-pane-active' : ''}`}
          >
            <span className="fleet-filter-pane-label">DM</span>
            <div className="fleet-filter-zone-names">
              {renderNamePill(pillOver.value)}
            </div>
          </div>
          <div
            ref={sendZoneRef}
            className={`fleet-filter-send-zone${hoveredGroup?.pane === 'send' ? ' fleet-filter-pane-active' : ''}`}
          >
            <span className="fleet-filter-pane-label">Send</span>
            <div className="fleet-filter-zone-names">
              {sendNames.map((name, i) => (
                <span key={`${name}-${i}`} className="fleet-filter-name-row">
                  {i > 0 && <span className="fleet-filter-or-sep">or</span>}
                  {renderNamePill(name, { dashed: sendCandidateIsNew && name === pillOver.value })}
                </span>
              ))}
            </div>
          </div>
          <div
            ref={toPaneRef}
            className={`fleet-filter-drop-pane fleet-filter-pane-to${hoveredGroup?.pane === 'to' ? ' fleet-filter-pane-active' : ''}`}
          >
            <span className="fleet-filter-pane-label">to</span>
          </div>
          <div
            ref={fromPaneRef}
            className={`fleet-filter-drop-pane fleet-filter-pane-from${hoveredGroup?.pane === 'from' ? ' fleet-filter-pane-active' : ''}`}
          >
            <span className="fleet-filter-pane-label">from</span>
          </div>
          <div className="fleet-filter-see-divider">
            <div ref={seeStripRef} className="fleet-filter-see-strip">
              <span className="fleet-filter-see-label">See</span>
              {seeQuadrantRole && filter.length > 0 && seeAdded.size > 0
                // Over To or From: the current clauses, with the held term
                // ghosted into the hovered clause or into a new OR clause.
                ? renderDnfExpression(filter, {
                  highlightIdx: seeQuadrantRole === 'to' ? toGroupIdx : fromGroupIdx,
                  ghostRole: seeQuadrantGhostRole ?? undefined,
                  ghostValue: pillOver.value,
                })
                : renderDnfExpression(seeFilter, { dashedKeys: seeAdded })}
            </div>
          </div>
        </div>
      ) : (
        /* Normal edit mode */
        <>
          <div className="fleet-filter-mode-header">
            <span style={{ fontSize: 'var(--fleet-font-secondary, calc(var(--fleet-base-font, 11px) * 0.88))', opacity: 0.5, textTransform: 'uppercase', letterSpacing: 0.5 }}>Filter</span>
          </div>
          {filter.length === 0 ? (
            <div className="fleet-filter-empty">
              No filter — tap an agent below or drag pills here
            </div>
          ) : (
            <>
              {renderDnfExpression(filter, { showX: true })}
              <div className="fleet-filter-footer">
                <span className="fleet-filter-clear">Clear all</span>
              </div>
            </>
          )}
          <div className="fleet-filter-choices fleet-agents-shape">
            <div className="fleet-filter-choices-toolbar" onPointerDown={stopEventPropagation}>
              <input
                type="search"
                className="fleet-filter-choices-search"
                value={choiceQuery}
                onChange={(e) => { setChoiceQuery(e.target.value); families.clearSearchFolds() }}
                onKeyDown={(e) => e.stopPropagation()}
                placeholder="Find agent or label…"
                aria-label="Filter agent choices"
                autoCapitalize="off"
                autoComplete="off"
                autoCorrect="off"
                spellCheck={false}
              />
              <span className="fleet-filter-choices-scope" role="group" aria-label="Show agents">
                <button
                  type="button"
                  className={'fleet-agents-scope-btn' + (choiceScope === 'awake' ? ' is-active' : '')}
                  aria-pressed={choiceScope === 'awake'}
                  onClick={() => setChoiceScope(s => s === 'awake' ? 'all' : 'awake')}
                >{awakeChoiceCount} awake</button>
                <button
                  type="button"
                  className={'fleet-agents-scope-btn' + (choiceScope === 'all' ? ' is-active' : '')}
                  aria-pressed={choiceScope === 'all'}
                  onClick={() => setChoiceScope('all')}
                >all</button>
              </span>
            </div>
            <FleetAgentDirectoryHeader compact view={view} sortBy={sort => setHeldView(clickColumn(view, sort))} />
            <div
              className="fleet-agents-body"
              onPointerEnter={holdOrder}
              onPointerDownCapture={holdOrder}
              onFocusCapture={holdOrder}
              onScroll={(e) => {
                holdOrder()
                const el = e.currentTarget
                if (el.scrollHeight - el.scrollTop - el.clientHeight < 80) {
                  if (findMoreRef.current) findMoreRef.current()
                  else void loadNextAgentsPage()
                }
              }}
            >
              <FleetAgentDirectoryList
                spawnModels={spawnModels}
                rows={visibleFilterRows}
                families={families}
                knownProjects={projects}
                getTasksForAgent={getTasksForAgent}
                onTeamPointerDown={(e, row, cycle) => startDrag(e, 'team', row.id, `${row.displayName} + team`, row.color, cycle)}
                onAgentPointerDown={(e, agentRow) => startDrag(e, 'agent', agentRow.exactName, agentRow.displayName, agentRow.color, () => {
                  updateChatProps(agentTargetInChat(agentRow.exactName, editor.getShape(shapeId)))
                  onClose?.()
                  chatInsertBus.dispatchEvent(new CustomEvent('focus-input', { detail: { chatId: shapeId } }))
                })}
                onLabelPointerDown={(e, label) => startDrag(e, 'label', label, label, fleetAgentLabelColor(label), () => {
                  updateChatProps({ filter: fleetFilterForPillDrop('label', label) })
                  onClose?.()
                  chatInsertBus.dispatchEvent(new CustomEvent('focus-input', { detail: { chatId: shapeId } }))
                })}
              />
            </div>
          </div>
        </>
      )}
    </div>
  )
}

/**
 * Scales the Working-mode composer field and its highlight underlay together via
 * CSS `transform: scale()` when the phone/coarse-pointer 16px Safari focus floor
 * is larger than the reader's chosen chat text size (#11870822, #12653816), and
 * syncs the outer host height to the visual scaled height so no dead gap opens.
 */
function ComposerScaleBox({ scaleKey, children }: { scaleKey: string; children: React.ReactNode }) {
  const hostRef = useRef<HTMLDivElement>(null)
  const innerRef = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    const host = hostRef.current
    const inner = innerRef.current
    if (!host || !inner) return
    let rafId = 0
    const sync = () => {
      const raw = getComputedStyle(inner).getPropertyValue('--composer-field-scale').trim()
      const scale = raw ? Number.parseFloat(raw) : 1
      const nextHeight = Number.isFinite(scale) && scale > 0 && scale < 0.999 && inner.offsetHeight > 0
        ? `${Math.ceil(inner.offsetHeight * scale)}px`
        : ''
      if (host.style.height !== nextHeight) host.style.height = nextHeight
    }
    const scheduleSync = () => {
      if (rafId) cancelAnimationFrame(rafId)
      rafId = requestAnimationFrame(() => {
        rafId = 0
        sync()
      })
    }
    sync()
    // Sync synchronously on input and textarea style.height changes (typing /
    // clearing on send) so host height updates in the same frame as the
    // textarea with zero 1-frame reversal; defer ResizeObserver via rAF so
    // passive viewport/width changes never trigger ResizeObserver loop errors.
    inner.addEventListener('input', sync)
    const mo = typeof MutationObserver !== 'undefined'
      ? new MutationObserver(sync)
      : null
    mo?.observe(inner, { subtree: true, attributes: true, attributeFilter: ['style'] })
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(scheduleSync) : null
    ro?.observe(inner)
    window.addEventListener('resize', scheduleSync)
    return () => {
      if (rafId) cancelAnimationFrame(rafId)
      inner.removeEventListener('input', sync)
      mo?.disconnect()
      ro?.disconnect()
      window.removeEventListener('resize', scheduleSync)
    }
  }, [scaleKey])

  return (
    <div ref={hostRef} className="fleet-composer-scale-host">
      <div ref={innerRef} className="fleet-composer-scale-inner">
        {children}
      </div>
    </div>
  )
}

/** Underlay div that mirrors textarea content, highlighting explicit «ref» tokens. */
function InputHighlightUnderlay({ inputRef }: { inputRef: React.RefObject<HTMLTextAreaElement | null> }) {
  const [html, setHtml] = useState('')

  useEffect(() => {
    const el = inputRef.current as HTMLTextAreaElement | null
    if (!el) return
    const referencePatternSource = `«.+?»|${CANONICAL_REFERENCE_SOURCE}`
    const sync = () => {
      const val = el.value
      if (!val || !new RegExp(referencePatternSource).test(val)) {
        setHtml('')
        return
      }
      // Escape HTML, then highlight reference tokens.
      const escaped = val
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
      const highlighted = escaped.replace(
        new RegExp(`(${referencePatternSource})`, 'g'),
        '<span class="ref-chip-underlay">$1</span>'
      )
      setHtml(highlighted)
    }
    el.addEventListener('input', sync)
    // Also sync on external value changes (chatInsertBus)
    const observer = new MutationObserver(sync)
    observer.observe(el, { attributes: true })
    sync()
    return () => {
      el.removeEventListener('input', sync)
      observer.disconnect()
    }
  }, [inputRef])

  if (!html) return null

  return (
    <div
      className="fleet-chat-input-underlay"
      aria-hidden
      dangerouslySetInnerHTML={{ __html: html }}
    />
  )
}
