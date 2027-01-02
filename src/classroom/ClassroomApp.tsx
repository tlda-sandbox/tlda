/* eslint-disable react-hooks/set-state-in-effect -- These effects reconcile the external Classroom session, requested document and media loader. Their state resets are bounded by those inputs, rather than derived from a render. Keep them with the corresponding subscriptions until those external loaders expose a subscribable state. */
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useValue, Tldraw, AssetRecordType, createShapeId, type Editor, type TLShape, type TLShapePartial } from 'tldraw'
import { useSync } from '@tldraw/sync'
import { unzipSync, strFromU8 } from 'fflate'
import { STORE_HTTP, STORE_WS, LICENSE_KEY, ACTIVE_CONFIG } from '../activeConfig'
import { INLINE_ASSETS } from '../inlineAssets'
import { appendToken } from '../authToken'
import { classroomApi, classroomDraftHref, fetchRoomCapabilities, shapeArrived, type Assignment, type ClassroomIdentity, type CourseStatus, type RoomCapability, type Submission } from './api'
import { classroomCourseId, forgetClassroomToken, readClassroomToken, rememberClassroomToken, rememberedClassroomReader } from './classroomToken'
import { activateClassroomCredential, ClassroomAccountChip } from './ClassroomAccountMenu'
import { CLASSROOM_SESSION_READY } from './privateTransport'
import { ClassroomReaderConnection } from './ClassroomReaderConnection'
import { VisibilityViewportProvider } from '../shapes/useIsInViewport'
import { CLASSROOM_BINDING_UTILS, CLASSROOM_SHAPE_UTILS, CLASSROOM_TOOLS } from './classroomShapeUtils'
import { AnnotationLayerCanvas } from './AnnotationLayerCanvas'
import { homeworkNotebookPage, pageRoomId, studentOverlayRoomId } from './studentOverlayRoom'
import { createRestingHand } from './restingHand'
import { DrawToolsButton } from './DrawToolsButton'
import { StickyBar } from '../sticky/StickyBar'
import { ClassroomStickyInbox } from './ClassroomStickyInbox'
import { canvasIsLicensed } from './homeworkNotebook'
import { HomeworkDrawing, HomeworkQuickActions, PhoneQuickActions, PhoneToolbar, useAnswerInk, reviewing, shownInPictures } from './homeworkDrawing'
import { setMarkingLayerEditor } from './markingSelection'
import { ClassroomMarking } from './ClassroomMarking'
import { fetchManifest, FILES_BASE } from '../pageSource'
import { saveSticky } from '../sticky/stickySession'
import { htmlIframeElements } from '../htmlIframeRegistry'
import { useClassroomAnchors } from './useClassroomAnchors'
import { ClassroomConnectEditor } from './ClassroomConnectEditor'
import { ClassroomHomeworks } from './ClassroomHomeworks'
import { ClassroomRoster, SignInLink } from './ClassroomRoster'
import { ClassroomRegistration } from './ClassroomRegistration'
import { ClassroomLecture } from './ClassroomLecture'
import { blobToDataUrl, getImageDimensions } from '../loaders/imageLoader'
import { PAGE_GAP } from '../layoutConstants'
import { ClassroomNavigation, classroomReaderKey } from './ClassroomNavigation'
import { isPhoneViewport } from '../phoneViewport'
import { chapterCameraFor, mayFitChapter, type ChapterCamera } from './chapterCameraFit'
import { solutionEntry } from './solutionEntry'
import { ClassroomDeckNavigator } from './ClassroomDeck'
import { handedInBeside, receivedPage } from './handedInBeside'
import { FormatToolbar } from '../toolbar/FormatToolbar'
import { DarkModeSync, PenHelperButtons } from '../toolbar/ToolbarComponents'
import { classroomToolIds } from './classroomTools'
import { BookLayersControl } from './BookLayersControl'
import { ClassroomCourseButton } from './ClassroomCourseButton'
import { presentationPath } from '../presentationRoute'
import { PublishedBookContext, usePublicationPageInfo } from './usePublicationPageInfo'
import { matchAssignmentForClassroomPage } from './assignmentMatch'
import { useFleetTheme } from '../hooks/useFleetTheme'
import { HighlighterButton } from '../DocumentPanel'
import { PenToolWheel } from '../overlays/PenToolWheel'
import { ToolNameHud } from '../overlays/ToolNameHud'
import { ensureEditorPenWheel } from '../tools/penToolWheel'

const PublishedBookPanel = lazy(() => import('./PublishedBookPanel'))

export interface ClassroomPage { documentKey: string; file: string; width?: number; height?: number; fixedSize?: boolean; title?: string; sourceUrl?: string; anchor?: string;
  /** The reader's own notebook for this assignment, which the class server keeps. */
  notebook?: string;
  /** The page's published declaration, as page-info records it: a posted solution says `variant: 'solutions'` and names its source. */
  variant?: string; source?: { file?: string } }
const params = () => new URLSearchParams(window.location.search)
/** This page's address in the registration workspace, which links back here once registered. */
const registrationHref = () => {
  const url = new URL(window.location.href)
  url.searchParams.set('workspace', 'classroom-register')
  return url.href
}
const documentUrl = (page: ClassroomPage) => page.notebook
  ? `/classroom/assignments/${encodeURIComponent(page.notebook)}/draft/page${params().has('phone') ? '?phone=1' : ''}`
  : page.sourceUrl || `${STORE_HTTP}/docs/${encodeURIComponent(page.documentKey)}/${page.file.split('/').map(encodeURIComponent).join('/')}`
/** The width a page has on opening: the side panel stands beside it, except on a phone, where it opens over it. */
const roomBesidePanel = (editor: Editor) => editor.getViewportScreenBounds().w - (isPhoneViewport() ? 0 : 220)
const annotationVisibility = (shape: TLShape) => shownInPictures.get().has(shape.id) || ['html-page', 'svg-page', 'doc-version', 'doc-clip', 'inline-doc'].includes(shape.type as string) || (shape.type as string).startsWith('fleet-') ? 'hidden' as const : 'inherit' as const
// Testing's presentation chrome (SvgDocument): no page, main or share menus, no
// cursor chat, and the compact layout that folds the style panel into the toolbar.
// The toolbar is testing's, limited to presenting and annotating tools.
const CLASSROOM_TOOL_IDS = classroomToolIds()
const readerComponents = { PageMenu: null, MainMenu: null, SharePanel: null, CursorChatBubble: null,
  Toolbar: () => <FormatToolbar toolIds={CLASSROOM_TOOL_IDS} />, HelperButtons: () => <PenHelperButtons /> }
const homeworkComponents = { ...readerComponents, QuickActions: HomeworkQuickActions }
const phoneHomeworkComponents = { ...readerComponents, ActionsMenu: null, Toolbar: () => <PhoneToolbar toolIds={CLASSROOM_TOOL_IDS} />, QuickActions: PhoneQuickActions }
const toolsAwayComponents = { ...readerComponents, Toolbar: null }

/**
 * The slide size a page list declares for a deck, or null for any other page. A
 * deck built with other pages is listed as `slides`; one built alone is listed
 * with only its slides.
 */
function declaredDeckSize(entry: { variant?: string; slides?: unknown[]; width?: number; height?: number } | null | undefined) {
  if (!entry?.width || !entry.height || !(entry.variant === 'slides' || entry.slides?.length)) return null
  return { width: entry.width, height: entry.height, fixedSize: true }
}

/**
 * A page of a project on the server. Opened without knowing it is a deck, a deck
 * loads as an ordinary page and then again as slides, so the project's page list
 * is read first. Without a list, the page's first load still says what it is.
 */
async function projectPage(page: ClassroomPage): Promise<ClassroomPage> {
  if (!/\.html?$/i.test(page.file)) return page
  const pageInfo = await fetch(`${STORE_HTTP}/docs/${encodeURIComponent(page.documentKey)}/page-info.json`)
    .then(response => response.ok ? response.json() : []).catch(() => [])
  const declared = Array.isArray(pageInfo) ? pageInfo.find(entry => entry?.file === page.file) : null
  return {
    ...page,
    ...(declared?.title && !page.title ? { title: declared.title } : {}),
    ...(declared?.variant && !page.variant ? { variant: declared.variant } : {}),
    ...declaredDeckSize(declared),
  }
}

/**
 * The app URL for a homework's solution page in a student's row, or null when
 * solutions are not open yet or no solution page exists on the server.
 */
export function studentSolutionsHref(currentHref: string, assignment: Assignment, courseId: string): string | null {
  if (!assignment.solutionsReady || !assignment.solutionsDocKey || !assignment.bookPageFile) return null
  const url = new URL(currentHref)
  for (const key of ['workspace', 'assignment', 'student', 'document', 'file', 'token', 'classroomToken', 'name']) {
    url.searchParams.delete(key)
  }
  url.searchParams.set('course', courseId)
  url.searchParams.set('privateProject', assignment.solutionsDocKey)
  url.searchParams.set('location', assignment.bookPageFile)
  url.hash = ''
  return `${url.pathname}${url.search}`
}

export async function resolvePublishedPage(location: string, anchor = ''): Promise<ClassroomPage> {
  if (!location || location.startsWith('/') || location.split('/').includes('..')) {
    throw new Error('The requested page is outside this published reader.')
  }
  const documents = await fetchManifest()
  const names = Object.keys(documents)
  if (names.length !== 1) throw new Error('This published reader does not name one document.')
  const base = new URL(FILES_BASE, window.location.href)
  const target = new URL(location, base)
  if (target.origin !== base.origin || !target.pathname.startsWith(base.pathname) || target.search || target.hash) {
    throw new Error('The requested page is outside this published reader.')
  }
  // The publication's page-info declares a deck's slide size; use it.
  const pageInfo = await fetch(`${FILES_BASE}page-info.json`).then(response => response.ok ? response.json() : []).catch(() => [])
  const declared = Array.isArray(pageInfo) ? pageInfo.find(entry => entry?.file === location) : null
  const deckSize = declaredDeckSize(declared)
  if (deckSize) return { documentKey: names[0], file: location, sourceUrl: target.href, ...deckSize, anchor }
  // A posted solution keeps its declaration, which pairs it with the reader's own hand-in.
  if (declared?.variant === 'solutions')
    return { documentKey: names[0], file: location, sourceUrl: target.href, width: 1041, anchor, variant: declared.variant, source: declared.source }
  // A copied heading link owns its destination. On reload the hash follows the
  // reader; the chapter's persisted camera remembers the precise place.
  const returning = window.history.state?.tldaReaderRoom === classroomReaderKey(names[0], location)
  return { documentKey: names[0], file: location, sourceUrl: target.href, width: 1041, anchor: returning ? undefined : anchor }
}

export async function openClassroomPage(): Promise<ClassroomPage | null> {
  const documentKey = params().get('document')
  const file = params().get('file')
  const anchor = window.location.hash.slice(1)
  if (documentKey && file && !params().get('location') && !file.startsWith('/') && !file.split('/').includes('..')) return projectPage({ documentKey, file, anchor })
  // The class server opens this reader at a notebook's own address.
  const notebook = /^\/classroom\/assignments\/([^/]+)\/draft\/?$/.exec(window.location.pathname)
  if (notebook) {
    const id = decodeURIComponent(notebook[1])
    // A phone gets the page at its own width, so that it can be read and typed in as it opens.
    const page = { ...homeworkNotebookPage(id), notebook: id, width: window.innerWidth <= 600 ? window.innerWidth : 1041 }
    // Coming back is to where the reader was, sideways too, as for a chapter.
    const returning = window.history.state?.tldaReaderRoom === classroomReaderKey(page.documentKey, page.file)
    return returning ? page : { ...page, anchor }
  }
  const location = params().get('location')
  const privateProject = params().get('privateProject')
  if (!location || location.startsWith('/') || location.split('/').includes('..')) return null
  if (privateProject) return projectPage({ documentKey: privateProject, file: location, anchor })
  if (ACTIVE_CONFIG.pages !== 'files') return null
  return resolvePublishedPage(location, anchor)
}

export function ClassroomApp() {
  // The reader's stored theme: the body class, `data-theme`, and the system
  // scheme when that is the choice. Settings change it; this applies it.
  useFleetTheme()
  const [identity, setIdentity] = useState<ClassroomIdentity | null>(null)
  const [status, setStatus] = useState<CourseStatus | null>(null)
  // The server has said who is reading, or could not.
  const [readerAsked, setReaderAsked] = useState(false)
  const [error, setError] = useState('')
  // Signed in, but to another class than the one this address names.
  const [otherClass, setOtherClass] = useState('')
  const [revision, refresh] = useState(0)
  const [assignmentId, setAssignmentId] = useState(params().get('assignment') || '')
  const [studentId, setStudentId] = useState(params().get('student') || '')
  const [submission, setSubmission] = useState<Submission | null>(null)
  const [page, setPage] = useState<ClassroomPage | null>(null)
  const notebookOverlayHostRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    notebookOverlayHostRef.current?.replaceChildren()
  }, [page?.documentKey, page?.file])
  const [routeReady, setRouteReady] = useState(false)
  const [credentialsReady, setCredentialsReady] = useState(() => !params().has('classroomToken'))
  const [busy, setBusy] = useState(false)
  const courseId = classroomCourseId()
  const assignment = status?.assignments.find(row => row.id === assignmentId)
  const reload = useCallback(() => refresh(value => value + 1), [])
  useEffect(() => {
    const url = new URL(window.location.href)
    const credential = url.searchParams.get('classroomToken')
    window.addEventListener(CLASSROOM_SESSION_READY, reload)
    if (credential) {
      url.searchParams.delete('classroomToken')
      history.replaceState(null, '', url)
      void activateClassroomCredential(courseId, credential)
        .catch(failure => setError(failure.message))
        .finally(() => setCredentialsReady(true))
    }
    return () => window.removeEventListener(CLASSROOM_SESSION_READY, reload)
  }, [courseId, reload])
  useEffect(() => {
    const transfer = params().get('transfer')
    if (!transfer) return
    let cancelled = false
    setBusy(true)
    void classroomApi.redeemDeviceTransfer(courseId, transfer).then(result => {
      if (cancelled) return
      rememberClassroomToken(courseId, result.enrollmentToken, { id: `student:${result.student.id}`, displayName: result.student.displayName })
      const url = new URL(window.location.href)
      url.searchParams.delete('transfer'); url.searchParams.delete('workspace')
      history.replaceState(null, '', url); reload()
    }).catch(failure => { if (!cancelled) setError(failure.message) })
      .finally(() => { if (!cancelled) setBusy(false) })
    return () => { cancelled = true }
  }, [courseId, reload])
  useEffect(() => {
    if (!credentialsReady) return
    let cancelled = false
    setError('')
    // The token this resolution offers, read before the request goes out. A
    // refusal clears only this token, and only if it is still the stored one:
    // a refusal that lands after a new token arrived (another tab, a redeemed
    // link) answers the old request, and must never wipe the new token.
    const requestToken = readClassroomToken(courseId)
    void classroomApi.me().then(async actor => {
      let next
      try {
        next = await classroomApi.status(actor.courseId)
      } catch (failure) {
        if (!cancelled) { setIdentity(null); setStatus(null); setError((failure as Error).message); setReaderAsked(true) }
        return
      }
      if (cancelled) return
      // Somebody who took an earlier term is still signed in there. An address
      // that names this class must not open that one as if it were this one.
      if (params().has('course') && actor.courseId !== courseId) {
        setIdentity(null); setStatus(null); setOtherClass(next.course.title); setReaderAsked(true)
        return
      }
      setOtherClass(''); setIdentity(actor); setStatus(next); setReaderAsked(true)
    }).catch(failure => {
      if (cancelled) return
      setIdentity(null); setStatus(null); setOtherClass('')
      if (failure.status !== 401 || !requestToken) {
        setReaderAsked(true)
        // No token was offered: cleanly signed out, and nothing to say.
        if (failure.status !== 401) setError(failure.message)
        return
      }
      // A stored token the server rejects is stale (a deleted account, a
      // changed course): clear it and re-resolve, so the browser lands on the
      // signed-out Sign in with passkey view instead of wedging on an error.
      const current = readClassroomToken(courseId)
      if (current === requestToken) forgetClassroomToken(courseId)
      if (current) reload()
    })
    return () => { cancelled = true }
  }, [credentialsReady, revision, courseId, reload])
  useEffect(() => {
    if (!identity || !assignmentId) { setSubmission(null); return }
    if (identity.role === 'instructor' && !studentId) return
    let cancelled = false
    void (identity.role === 'student' ? classroomApi.mySubmission(assignmentId) : classroomApi.submission(assignmentId, studentId))
      .then(value => {
        if (!cancelled) {
          setSubmission(value)
          setPage(current => current && (current.sourceUrl || current.notebook || current.documentKey === assignment?.solutionsDocKey) ? current : receivedPage(value))
        }
      })
      .catch(failure => {
        if (cancelled) return
        setSubmission(null)
        // Opening a published homework chapter, notebook, or due solution before handing anything in is normal.
        const viewingSolution = page?.variant === 'solutions' || Boolean(assignment?.solutionsDocKey && page?.documentKey === assignment.solutionsDocKey)
        if (!((page?.sourceUrl || page?.notebook || viewingSolution) && failure.status === 404)) setError(failure.message)
      })
    return () => { cancelled = true }
  }, [identity, assignmentId, studentId, revision, assignment?.solutionsDocKey, page?.sourceUrl, page?.notebook, page?.variant, page?.documentKey])
  useEffect(() => {
    let cancelled = false
    void openClassroomPage().then(page => { if (!cancelled) { setPage(page); setRouteReady(true) } })
      .catch(failure => { if (!cancelled) setError(failure.message) })
    const onPopState = () => {
      void openClassroomPage()
        .then(next => {
          if (cancelled) return
          setPage(next)
          if (!next) {
            setAssignmentId(params().get('assignment') || '')
            setStudentId(params().get('student') || '')
          }
        })
        .catch(failure => { if (!cancelled) setError((failure as Error).message) })
    }
    window.addEventListener('popstate', onPopState)
    return () => { cancelled = true; window.removeEventListener('popstate', onPopState) }
  }, [])
  const navigatePage = useCallback((next: ClassroomPage) => {
    setPage(current => {
      if (current?.documentKey !== next.documentKey || current?.file !== next.file) {
        const url = new URL(window.location.href)
        for (const [key, value] of Object.entries({
          document: next.sourceUrl ? '' : next.documentKey || '',
          file: next.sourceUrl ? '' : next.file || '',
          location: next.sourceUrl ? next.file : '',
          privateProject: '',
        })) {
          if (value) url.searchParams.set(key, value)
          else url.searchParams.delete(key)
        }
        url.hash = next.anchor || ''
        history.pushState(null, '', url)
      }
      return next
    })
  }, [])
  useEffect(() => {
    if (!routeReady || page?.notebook) return
    const url = new URL(window.location.href)
    for (const [key, value] of Object.entries({ assignment: assignmentId, student: identity?.role === 'instructor' ? studentId : '',
      document: page?.sourceUrl ? '' : page?.documentKey || '', file: page?.sourceUrl ? '' : page?.file || '', location: page?.sourceUrl ? page.file : '', privateProject: '' })) {
      if (value) url.searchParams.set(key, value)
      else url.searchParams.delete(key)
    }
    url.hash = page?.anchor || ''
    history.replaceState(history.state, '', url)
  }, [assignmentId, studentId, identity, page, routeReady])
  useEffect(() => {
    if (!status || !page) return
    if (page.notebook) { setAssignmentId(page.notebook); return }
    const matched = matchAssignmentForClassroomPage(status.assignments, page)
    if (page.sourceUrl) {
      const nextId = matched?.id || ''
      if (nextId !== assignmentId) {
        setAssignmentId(nextId)
        if (!nextId) setSubmission(null)
      }
    } else if (!assignmentId && matched) {
      setAssignmentId(matched.id)
    }
  }, [assignmentId, status, page])
  const courseBookHref = useMemo(() => {
    if (ACTIVE_CONFIG.pages !== 'files') return ACTIVE_CONFIG.publicationUrl || ''
    const url = new URL(presentationPath('app', '', 'static/index.html', 'files', FILES_BASE), window.location.href)
    url.searchParams.set('course', courseId)
    return url.href
  }, [courseId])
  const openCourseBook = useCallback(async () => {
    if (!await saveSticky()) return
    const pageInfo = await fetch(`${FILES_BASE}page-info.json`).then(response => response.ok ? response.json() : []).catch(() => [])
    const firstFile = Array.isArray(pageInfo) && typeof pageInfo[0]?.file === 'string' ? pageInfo[0].file : 'static/index.html'
    const next = await resolvePublishedPage(firstFile)
    navigatePage(next)
  }, [navigatePage])
  const onCourseBookClick = ACTIVE_CONFIG.pages === 'files'
    ? (event: React.MouseEvent<HTMLAnchorElement>) => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return
      event.preventDefault()
      void openCourseBook().catch(failure => setError((failure as Error).message))
    }
    : undefined
  const openSolutions = async (row: Assignment) => {
    if (!row.solutionsDocKey || !row.bookPageFile) return
    if (!await saveSticky()) return
    const next = await solutionEntry(row, { storeBase: STORE_HTTP,
      privateDocument: page?.documentKey === row.solutionsDocKey && !page.sourceUrl ? page.documentKey : undefined,
      publicationBase: ACTIVE_CONFIG.pages === 'files' ? new URL(FILES_BASE, window.location.href).href : undefined })
    navigatePage(next)
    setAssignmentId(row.id)
    setError('')
  }
  const upload = async (file: File) => {
    setBusy(true); setError('')
    try {
      if (!await saveSticky()) return
      // The homework its document names, or the one chosen here, or none: the
      // server takes it whatever this finds, and an instructor sorts out the rest.
      let destination = ''
      try {
        const sources = unzipSync(new Uint8Array(await file.arrayBuffer()), { filter: entry => !entry.name.startsWith('__MACOSX/') && /\.qmd$/i.test(entry.name) })
        const named = Object.values(sources).flatMap(bytes => strFromU8(bytes).slice(0, 8000).match(/^[\s\uFEFF]*tlda-classroom-assignment[ \t]*:[ \t]*["']?([^"'\r\n]+?)["']?[ \t]*$/m)?.[1] ?? [])
        if (new Set(named).size === 1) destination = named[0]
      } catch { /* not a ZIP that opens here */ }
      destination ||= assignmentId || 'unnamed'
      const next = identity?.role === 'instructor'
        ? await classroomApi.uploadForStudent(destination, studentId, file)
        : await classroomApi.uploadMine(destination, file)
      if (next.contentRef) { setAssignmentId(destination); setSubmission(next); setPage(receivedPage(next)) }
      reload()
    } catch (failure) { setError((failure as Error).message) }
    finally { setBusy(false) }
  }
  // A document page is a reading and presenting surface: its strip carries the
  // homework controls only when the page belongs to a homework. The course view
  // (no page) keeps every control.
  const homeworkInView = !page || !!assignment
  const licensed = useCanvasIsLicensed()
  if (params().get('workspace') === 'classroom-register') return <ClassroomRegistration />
  if (params().get('workspace') === 'classroom-connect') return <ClassroomConnectEditor />
  if (readerAsked && !identity && !page && !error && !otherClass && !params().get('transfer') && !params().get('classroomToken')
    && !params().get('location') && !params().get('document') && !params().get('privateProject') && params().get('course')) {
    return <ClassroomRegistration />
  }
  return <ClassroomReaderConnection><main className="classroom-app" data-notebook={page?.notebook ? '' : undefined}>
    <ClassroomCourseButton label={status?.course.title || 'Classroom'}>
      <strong>{status?.course.title || 'Classroom'}</strong>
      {page && <button type="button" onClick={() => void saveSticky().then(saved => { if (saved) { setPage(null); setAssignmentId(''); setSubmission(null); reload() } })}>Course</button>}
      {identity?.role === 'instructor' && status && homeworkInView && <label>Student <select aria-label="Student" value={studentId} onChange={event => {
        const id = event.target.value; void saveSticky().then(saved => { if (saved) setStudentId(id) })
      }}><option value="">Choose student</option>{status.rows.map(row => <option key={row.id} value={row.id}>{row.displayName}</option>)}</select></label>}
      {status && homeworkInView && <label>Homework <select aria-label="Homework" value={assignmentId} onChange={event => {
        const id = event.target.value; void saveSticky().then(saved => { if (saved) { setAssignmentId(id); setPage(null); setSubmission(null) } })
      }}>
        <option value="">Choose homework</option>{status.assignments.map(row => <option key={row.id} value={row.id}>{row.title}</option>)}
      </select></label>}
      {identity && homeworkInView && <label>Hand-in <input aria-label="Built hand-in ZIP" type="file" accept=".zip" disabled={busy || (identity.role === 'instructor' && !studentId)} onChange={event => { const file = event.target.files?.[0]; if (file) void upload(file); event.target.value = '' }} /></label>}
      {identity && assignment && !page?.notebook && <a href={classroomDraftHref(assignment.id)}>{identity.role === 'instructor' ? 'Preview homework notebook' : 'Open homework notebook'}</a>}
      {submission?.contentRef && <button type="button" onClick={() => setPage(receivedPage(submission))}>{identity?.role === 'instructor' ? 'Open handed-in work' : 'Open your handed-in work'}</button>}
      {submission?.handIns?.filter(handIn => handIn.archiveFile !== submission.archiveFile && handIn.pagePath).map(handIn =>
        <button key={handIn.archiveFile} type="button" onClick={() => setPage(receivedPage({ ...submission, pagePath: handIn.pagePath }))}>Earlier hand-in, {new Date(handIn.submittedAt).toLocaleString()}</button>)}
      {assignment?.solutionsReady !== false && assignment?.solutionsDocKey && assignment?.bookPageFile && <button type="button" onClick={() => void openSolutions(assignment).catch(failure => setError(failure.message))}>{identity?.role === 'instructor' ? 'Open solution page' : 'Open your returned homework'}</button>}
      {assignment && <span>{assignment.dueAt ? `Due ${new Date(assignment.dueAt).toLocaleString()}` : 'No recorded deadline'}</span>}
      {!page && courseBookHref && <a href={courseBookHref} onClick={onCourseBookClick}>Course book</a>}
      {page && ACTIVE_CONFIG.publicationUrl && !page.file.startsWith('received/') && !page.documentKey.startsWith('submission-')
        && <a href={new URL(page.file.replace(/^(?:app|_book)\//, ''), ACTIVE_CONFIG.publicationUrl).href}
          onClick={event => { event.currentTarget.hash = location.hash }}>Static</a>}
    </ClassroomCourseButton>
    <div className="classroom-top-right">
      {identity && page && !page.notebook && assignment && !page.file.startsWith('received/') && !page.documentKey.startsWith('submission-') && page.variant !== 'solutions'
        && <a className="classroom-account-chip classroom-notebook-chip" href={classroomDraftHref(assignment.id)}>
          {identity.role === 'instructor' ? 'Notebook preview' : 'Open notebook'}
        </a>}
      <ClassroomAccountChip identity={identity} registerHref={registrationHref()} onSignedIn={reload} />
    </div>
    {error && <div role="alert" className="classroom-message">{error}<button type="button" onClick={routeReady ? reload : () => window.location.reload()}>Retry connection</button></div>}
    {otherClass && <div role="status" className="classroom-message">You’re signed in to {otherClass}. This is a different class. <a href={registrationHref()}>Join this class</a></div>}
    {!page && status && <section className="classroom-gradebook">{courseBookHref && <p className="classroom-gradebook-nav"><a href={courseBookHref} onClick={onCourseBookClick}>Open course book</a></p>}{identity?.role === 'instructor' && <ClassroomHomeworks courseId={courseId} status={status} onChange={reload} />}<table><thead><tr><th>Student</th>{status.assignments.map(row => <th key={row.id}>{row.title}{identity?.role === 'instructor' && <>{' '}<a className="classroom-gradebook-notebook" href={classroomDraftHref(row.id)}>Notebook</a></>}</th>)}</tr></thead>
      <tbody>{status.rows.map(row => <tr key={row.id}><th>{row.displayName}{row.onClassList === false && <small> Not on the class list</small>}</th>{status.assignments.map(assignment => {
        const cell = row.assignments.find(cell => cell.assignmentId === assignment.id)
        const solutionsHref = identity?.role === 'student' ? studentSolutionsHref(window.location.href, assignment, courseId) : null
        return <td key={assignment.id}><button type="button" disabled={!cell?.contentRef} onClick={() => { setStudentId(row.id); setAssignmentId(assignment.id); reload() }}>{cell?.state === 'not-submitted' || !cell ? 'Not handed in' : cell.state}</button>{cell?.submittedAt && <small> {new Date(cell.submittedAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}{cell.late && <strong> Late</strong>}{cell.pressedAt && ` Pressed Submit ${new Date(cell.pressedAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}, by their computer’s clock.`}{cell.buildFailed && ' Didn’t build'}</small>}{identity?.role === 'student' && <>{' '}<a href={classroomDraftHref(assignment.id)}>Notebook</a>{solutionsHref && <>{' '}<a href={solutionsHref} onClick={event => {
          if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return
          event.preventDefault()
          void openSolutions(assignment).catch(failure => setError(failure.message))
        }}>Solutions</a></>}</>}</td>
      })}{identity?.role === 'instructor' && <td><SignInLink courseId={courseId} studentId={row.id} name={row.displayName} /></td>}</tr>)}</tbody></table>
      {identity?.role === 'student' && status.needsSorting?.map(row => <p key={row.archiveFile}>Handed in {new Date(row.submittedAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}. Your instructor will put it with the right homework. You don’t need to do anything.</p>)}
      {identity?.role === 'instructor' && <ClassroomRoster courseId={courseId} status={status} onChange={reload} />}</section>}
    {page && licensed === false && <PlainPage page={page} role={identity?.role} returned={submission?.contentRef === page.documentKey && submission.gradingStatus === 'returned'} />}
    {/* A notebook's reader is known only to the server's cookie, and the canvas is kept by reader: mounted before
        the answer, it is thrown away for another as the answer arrives, and the homework loads twice. */}
    {page && licensed && (readerAsked || !page.notebook) && <ClassroomDocument key={`${page.documentKey}/${page.file}`} page={page} beside={handedInBeside(page, identity?.role, assignment, submission)} identity={identity} assignment={assignment}
      submission={submission} status={status} onStudent={setStudentId} onPage={navigatePage}
      onOpenSolution={() => assignment ? openSolutions(assignment) : Promise.resolve()} />}
    <div id="classroom-notebook-overlay-host" ref={notebookOverlayHostRef} className="classroom-notebook-overlay-host" />
  </main></ClassroomReaderConnection>
}

/** Whether tldraw will keep its canvas at this address; null until it has said. */
function useCanvasIsLicensed(): boolean | null {
  const [licensed, setLicensed] = useState<boolean | null>(null)
  useEffect(() => {
    let cancelled = false
    void canvasIsLicensed().then(answer => { if (!cancelled) setLicensed(answer) })
    return () => { cancelled = true }
  }, [])
  return licensed
}

/** The page itself, where tldraw would take the canvas away: handed-in work can always be read. */
function PlainPage({ page, role, returned }: { page: ClassroomPage; role?: ClassroomIdentity['role']; returned: boolean }) {
  return <div className="classroom-plain-page">
    {role === 'instructor' ? <p role="status">Marking can’t be done here right now, because the drawing layer has no license for this address. This is the page as it was handed in.</p>
      : returned && <p role="status">Your instructor has given this back with marks. They can’t be shown right now. They’re safe, and will be here when that’s fixed.</p>}
    <iframe title="Page" src={appendToken(documentUrl(page))} />
  </div>
}

export function SyncedLayer({ roomId, documentEditor, target, onEditor, visible = true, roomUri, alone = false }: { roomId: string; alone?: boolean; roomUri?: string; documentEditor: Editor | null;
  target: boolean; onEditor?: (editor: Editor) => void; visible?: boolean }) {
  const uri = useMemo(() => () => roomUri ?? appendToken(`${STORE_WS}/sync/${roomId}`), [roomId, roomUri])
  const store = useSync({ uri, getUserPresence: roomUri || alone ? () => null : undefined, shapeUtils: CLASSROOM_SHAPE_UTILS, bindingUtils: CLASSROOM_BINDING_UTILS, assets: INLINE_ASSETS })
  const [editor, setEditor] = useState<Editor | null>(null)
  useClassroomAnchors(editor, documentEditor)
  useEffect(() => {
    if (editor && documentEditor) ensureEditorPenWheel(editor, documentEditor)
  }, [editor, documentEditor])
  return <AnnotationLayerCanvas store={store} shapeUtils={CLASSROOM_SHAPE_UTILS} tools={CLASSROOM_TOOLS} bookEditor={documentEditor}
    shapeVisibility={annotationVisibility} visible={visible} isWriteTarget={target} onEditorMount={editor => { setEditor(editor); onEditor?.(editor) }} />
}

export function ClassroomDocument({ page, beside = null, identity, assignment, submission, status, onStudent, onPage, onOpenSolution }: {
  page: ClassroomPage; beside?: ClassroomPage | null; identity: ClassroomIdentity | null; assignment?: Assignment; submission: Submission | null; status: CourseStatus | null;
  onStudent: (studentId: string) => void; onPage: (page: ClassroomPage) => void; onOpenSolution: () => Promise<void>;
}) {
  const [editor, setEditor] = useState<Editor | null>(null)
  const [mine, setMine] = useState<Editor | null>(null)
  const [common, setCommon] = useState<Editor | null>(null)
  const [commonEnabled, setCommonEnabled] = useState(false)
  const [mineVisible, setMineVisible] = useState(true)
  const [roomCaps, setRoomCaps] = useState<{ identity: ClassroomIdentity; capabilities: Record<string, RoomCapability>; error?: string } | null>(null)
  const [target, setTarget] = useState<'mine' | 'common'>('mine')
  const [mediaError, setMediaError] = useState('')
  const [mediaReady, setMediaReady] = useState(false)
  const [mediaProgress, setMediaProgress] = useState('Loading document…')
  const [mediaAttempt, retryMedia] = useState(0)
  const media = /\.(?:pdf|png|jpe?g|webp)$/i.test(page.file)
  const book = usePublicationPageInfo(!!page.sourceUrl, 'book')
  const owner = identity?.role === 'student' ? identity.studentId : identity?.instructorId
  // The page is drawn before the server says who is reading. Its canvas is kept by
  // reader, and changing the reader replaces the canvas and loads the page again,
  // so it starts with whoever this browser has signed in. Read on every render: a
  // sign-in the server refuses is forgotten, and what somebody signed out draws
  // must not be kept as that reader's.
  const canvasOwner = owner || rememberedClassroomReader(classroomCourseId()) || 'local'
  const roomId = `doc-${page.documentKey}`
  // A static site is one document, and each page opens alone at the canvas
  // origin, so its layers are the page's own: without the page part, ink drawn
  // on one deck shows on every other. A posted solution keeps the book's
  // layers, where marking pairs it with the reader's hand-in.
  const layerRoomId = page.notebook || (page.sourceUrl && page.variant !== 'solutions') ? pageRoomId(roomId, page.file) : roomId
  const mineRoom = owner ? studentOverlayRoomId(layerRoomId, owner) : null
  const currentCaps = roomCaps?.identity === identity ? roomCaps : null
  // The Class layer's verdict, from the one capabilities endpoint every layer
  // surface now reads. A page room and its book room carry the same verdict,
  // so the book room's already-loaded answer stands while a new page's is
  // fetched. 'deny' reads as no Class room at all, as the legacy per-document
  // endpoint's refusal did.
  const classCapability = currentCaps?.capabilities[layerRoomId] ?? currentCaps?.capabilities[roomId] ?? null
  const classAccess = classCapability === 'read' || classCapability === 'write' ? classCapability : null
  const capsError = currentCaps?.error
    || (classCapability === 'deny' ? 'No Class room is authorized for this document' : undefined)
  const mineAccess = mineRoom ? (currentCaps?.capabilities[mineRoom] ?? null) : null
  const mineTargetable = mineAccess ? mineAccess === 'write' : true
  const commonActive = !!identity && !!classAccess && commonEnabled
  const writeTarget = commonActive && classAccess === 'write' && target === 'common' ? 'common' : 'mine'
  const shapeId = useMemo(() => createShapeId(`classroom-${encodeURIComponent(page.file)}`), [page.file])
  const homeworkDrawing = useMemo(() => page.notebook ? { layer: mine, book: editor, page: shapeId } : null, [page.notebook, mine, editor, shapeId])
  useAnswerInk(page.notebook ? mine : null, editor, shapeId)
  const besideShapeId = useMemo(() => createShapeId(`classroom-beside-${encodeURIComponent(page.file)}`), [page.file])
  const besideUrl = beside && !media ? appendToken(documentUrl(beside)) : ''
  const besideWidth = beside?.width || 800
  const targetMine = useCallback(() => { setMineVisible(true); setTarget('mine') }, [])
  useEffect(() => {
    setRoomCaps(null); setCommonEnabled(false); setCommon(null); targetMine()
  }, [identity, page.documentKey, targetMine])
  // The rooms' verdicts, merged as pages of one document are walked: a new
  // page room's answer joins the ones already held instead of blanking the
  // control while it is fetched. A failure replaces the held answers with
  // the error, as the old per-document lookup's failure did.
  useEffect(() => {
    if (!identity) return
    let cancelled = false
    // A notebook is one student's: it has their layer and no Class layer.
    const rooms = [...(page.notebook ? [] : [roomId, layerRoomId]), ...(mineRoom ? [mineRoom] : [])]
    void fetchRoomCapabilities(rooms).then(found => {
      if (cancelled) return
      setRoomCaps(current => current?.identity === identity && !current.error
        ? { identity, capabilities: { ...current.capabilities, ...found } }
        : { identity, capabilities: found })
    }).catch(failure => {
      if (!cancelled) setRoomCaps({ identity, capabilities: {}, error: failure.message })
    })
    return () => { cancelled = true }
  }, [identity, roomId, layerRoomId, mineRoom, page.notebook])
  const freshChapterEditor = useRef<Editor | null>(null)
  // The camera this visit's fit set (chapterCameraFit.ts): the fit is made again while the reader has not moved it.
  const chapterFit = useRef<{ editor: Editor; camera: ChapterCamera } | null>(null)
  const chapter = !!(page.sourceUrl || page.notebook) && !page.fixedSize && !media && !beside
  // A phone fits the words of any page that sizes itself to the screen, as it does a chapter's.
  const fits = chapter || (isPhoneViewport() && !page.fixedSize && !media && !beside)
  const readerKey = classroomReaderKey(page.documentKey, page.file)
  // A student's own homework on a phone, being written or come back with marks.
  const phoneHomework = window.innerWidth <= 600 && (!!page.notebook || (identity?.role === 'student' && page.file.startsWith('received/')))
  const [toolsOut, setToolsOut] = useState(false)
  const inReview = useValue(reviewing) && !!page.notebook
  const toolsAway = inReview || (phoneHomework && !toolsOut)
  const restingHand = useMemo(() => page.notebook && editor ? createRestingHand() : null, [page.notebook, editor])
  useEffect(() => {
    // A page that had already loaded.
    const frame = htmlIframeElements.get(shapeId)
    const detach = restingHand && frame?.contentDocument?.readyState === 'complete' ? restingHand.attachFrame(frame) : null
    return () => { detach?.(); restingHand?.destroy() }
  }, [restingHand, shapeId])
  const navigation = useMemo(() => ({ anchor: page.anchor, attachFrame: restingHand?.attachFrame, addressShape: shapeId,
    chapterKey: chapter ? readerKey : undefined,
    initializeChapterCamera: fits ? (reader: Editor, left: number, width: number, top: number, placed = false) => {
      const fitted = chapterFit.current?.editor === reader ? chapterFit.current.camera : null
      if (!mayFitChapter({ fresh: freshChapterEditor.current === reader, fitted, seen: reader.getCamera(), placed })) return
      freshChapterEditor.current = null
      reader.setCamera(chapterCameraFor(reader.getViewportScreenBounds().w, left, width, top))
      chapterFit.current = { editor: reader, camera: reader.getCamera() }
    } : undefined,
    fixedSize: page.fixedSize && page.width && page.height ? { w: page.width, h: page.height } : undefined, open: (source: string, path: string, anchor: string | null, title: string | null) => {
    void (async () => {
      if (page.notebook) {
        // A notebook stays open while the reader looks something up in the course.
        const here = htmlIframeElements.get(shapeId)?.contentWindow?.location.href || source
        const link = new URL(path, here)
        link.hash = anchor || ''
        window.open(link.href, '_blank', 'noopener')
        return
      }
      const target = new URL(path, source)
      const base = page.sourceUrl ? new URL(FILES_BASE, window.location.href)
        : new URL(`${STORE_HTTP}/docs/${encodeURIComponent(page.documentKey)}/`)
      if (target.origin !== base.origin || !target.pathname.startsWith(base.pathname) || target.username || target.password)
        throw new Error('This link is outside the current Classroom document.')
      if (!await saveSticky()) return
      if (!/\.(?:html?|pdf|png|jpe?g|webp)$/i.test(target.pathname)) { target.search = ''; target.hash = anchor || ''; window.open(appendToken(target.href), '_blank', 'noopener'); return }
      const nextFile = decodeURIComponent(target.pathname.slice(base.pathname.length))
      if (page.sourceUrl) {
        const resolved = await resolvePublishedPage(nextFile, anchor || '')
        onPage(title ? { ...resolved, title } : resolved)
      } else {
        onPage(await projectPage({ documentKey: page.documentKey, file: nextFile, title: title || undefined, anchor: anchor || undefined }))
      }
    })().catch(failure => setMediaError(failure.message))
  } }), [page, onPage, shapeId, chapter, fits, readerKey, restingHand])
  const openTocPage = async (file: string, anchor?: string) => {
    if (!await saveSticky()) return
    if (file === page.file) {
      onPage({ ...page, anchor: anchor ?? '' })
      window.dispatchEvent(new CustomEvent('toc-toggle', { detail: { open: false } }))
      return
    }
    // Resolve in-app through page-info so deck dimensions, solution pairing,
    // and the current Classroom sign-in stay intact without a full reload.
    const next = await resolvePublishedPage(file, anchor || '')
    onPage(next)
    window.dispatchEvent(new CustomEvent('toc-toggle', { detail: { open: false } }))
  }
  useEffect(() => {
    if (!editor || !media) return
    const abort = new AbortController()
    setMediaReady(false); setMediaError('')
    void (async () => {
      const response = await fetch(documentUrl(page), { signal: abort.signal, redirect: 'error' })
      if (!response.ok) throw new Error(`The finished document returned HTTP ${response.status}.`)
      const width = page.width || 800
      let top = 16
      const add = (image: { src: string; width: number; height: number; index: number }) => {
        abort.signal.throwIfAborted()
        const assetId = AssetRecordType.createId(`${shapeId}-asset-${image.index}`)
        const id = createShapeId(`${shapeId}-page-${image.index}`)
        const asset = { id: assetId, typeName: 'asset' as const, type: 'image' as const, meta: {}, props: {
          name: `${page.file} · ${image.index + 1}`, src: image.src, w: image.width, h: image.height, mimeType: image.src.match(/^data:([^;,]+)/)?.[1] || 'image/png', isAnimated: false,
        } }
        editor.store.put([asset])
        const existing = editor.getShape(id)
        if (existing) editor.updateShape({ id, type: 'image', x: 16, y: top, props: { assetId, w: image.width, h: image.height } })
        else editor.createShape({ id, type: 'image', x: 16, y: top, isLocked: true, props: { assetId, w: image.width, h: image.height } })
        top += image.height + PAGE_GAP
        if (image.index === 0 && !existing)
          editor.setCamera({ x: 0, y: 0, z: Math.max(0.1, Math.min(1, roomBesidePanel(editor) / width)) })
      }
      if (/\.pdf$/i.test(page.file)) {
        const { pdfPages } = await import('./pdfPages')
        for await (const image of pdfPages(new Uint8Array(await response.arrayBuffer()), width, abort.signal)) { add(image); setMediaProgress(`Loaded page ${image.index + 1} of ${image.total}`) }
      } else {
        const src = await blobToDataUrl(await response.blob())
        const dimensions = await getImageDimensions(src)
        add({ src, index: 0, width, height: dimensions.height * width / dimensions.width })
      }
      setMediaReady(true)
    })().catch(failure => { if (!abort.signal.aborted) setMediaError(failure.message) })
    return () => abort.abort()
  }, [editor, media, page, shapeId, mediaAttempt])
  // The handed-in page sits to the LEFT of the solution, so the solution page
  // keeps the place its returned marks were drawn against.
  useEffect(() => {
    if (!editor) return
    const existing = editor.getShape(besideShapeId)
    if (!besideUrl) { if (existing) editor.run(() => editor.deleteShape(besideShapeId), { ignoreShapeLock: true }); return }
    const main = editor.getShape(shapeId) as unknown as { props: { w: number; h: number } } | undefined
    const x = 16 - besideWidth - PAGE_GAP
    if (existing) editor.run(() => editor.updateShape({ id: besideShapeId, type: 'html-page', x, y: 16, props: { url: besideUrl } } as unknown as TLShapePartial), { ignoreShapeLock: true })
    else {
      editor.createShape({ id: besideShapeId, type: 'html-page', x, y: 16, isLocked: true,
        props: { w: besideWidth, h: main?.props.h || 1100, url: besideUrl } } as unknown as TLShapePartial)
      const span = besideWidth + PAGE_GAP + (page.width || 800)
      editor.setCamera({ x: besideWidth + PAGE_GAP, y: 0, z: Math.max(0.1, Math.min(1, roomBesidePanel(editor) / span)) })
    }
  }, [editor, besideShapeId, besideUrl, besideWidth, shapeId, page.width])
  useEffect(() => {
    if (identity?.role !== 'instructor' || !mine) return
    setMarkingLayerEditor(mine)
    return () => setMarkingLayerEditor(null)
  }, [mine, identity])
  useEffect(() => {
    const targetEditor = writeTarget === 'mine' ? mine : common
    if (!editor || !targetEditor) return
    const save = editor.sideEffects.registerAfterCreateHandler('shape', (shape, source) => {
      if (source !== 'user' || shape.isLocked || (shape.type as string) === 'html-page') return
      editor.store.remove([shape.id]); targetEditor.store.put([shape])
    })
    return save
  }, [editor, mine, common, writeTarget])
  // The reader holds one document and is always showing it, so its page is drawn
  // in full at any zoom (VisibilityViewportProvider fullDetail), as the writing
  // app draws its current document. Without that the page view stands a
  // placeholder in for a page seen from far out, and a phone opens a page
  // further out than that: the page would never load, and the camera fit that
  // follows its load would never happen.
  return <ClassroomNavigation.Provider value={navigation}><section className={`classroom-reader${page.notebook && !toolsAway ? ' classroom-ink-in-hand' : ''}`} aria-label={page.title || 'Homework reader'}>
    <PublishedBookContext.Provider value={page.sourceUrl ? book : null}><HomeworkDrawing.Provider value={homeworkDrawing}><VisibilityViewportProvider fullDetail><Tldraw shapeUtils={CLASSROOM_SHAPE_UTILS} licenseKey={LICENSE_KEY} assets={INLINE_ASSETS} components={toolsAway ? toolsAwayComponents : page.notebook && phoneHomework ? phoneHomeworkComponents : page.notebook ? homeworkComponents : readerComponents} forceMobile
      persistenceKey={`${readerKey}:${canvasOwner}`}
      onMount={documentEditor => {
        ensureEditorPenWheel(documentEditor, documentEditor)
        setEditor(documentEditor)
        freshChapterEditor.current = null
        if (!media && !documentEditor.getShape(shapeId)) {
          if (fits) freshChapterEditor.current = documentEditor
          documentEditor.createShape({ id: shapeId, type: 'html-page', x: 16, y: 16, isLocked: true,
            props: { w: page.width || 800, h: page.height || 1100, url: appendToken(documentUrl(page)) } } as unknown as TLShapePartial)
          const zoom = Math.max(0.1, Math.min(1, roomBesidePanel(documentEditor) / (page.width || 800)))
          documentEditor.setCamera({ x: 0, y: 0, z: zoom })
        } else if (!media) documentEditor.updateShape({ id: shapeId, type: 'html-page', props: { url: appendToken(documentUrl(page)) } } as unknown as TLShapePartial)
        return () => setEditor(null)
      }}>
      <DarkModeSync />
      {!phoneHomework && !inReview && <HighlighterButton />}
      {phoneHomework && !inReview && <DrawToolsButton out={toolsOut} onChange={setToolsOut} />}
      {!inReview && <PenToolWheel />}
      <ToolNameHud />
      {page.sourceUrl && <Suspense><PublishedBookPanel page={page} shapeId={shapeId}
        assignments={status?.assignments} signedIn={!!identity}
        onOpen={(file, anchor) => void openTocPage(file, anchor).catch(error => setMediaError(error.message))} /></Suspense>}
    </Tldraw></VisibilityViewportProvider></HomeworkDrawing.Provider></PublishedBookContext.Provider>
    {editor && !media && <ClassroomDeckNavigator editor={editor} shapeId={shapeId} anchor={page.anchor} documentKey={`${page.documentKey}/${page.file}`} />}
    {mediaError && <div className="classroom-message" role="alert">{mediaError}{media && <button type="button" onClick={() => retryMedia(value => value + 1)}>Retry document</button>}</div>}
    {media && !mediaReady && !mediaError && <div className="classroom-media-progress" role="status">{mediaProgress}</div>}
    {identity && mineRoom && mineAccess !== 'deny' && <SyncedLayer roomId={mineRoom} alone={!!page.notebook} documentEditor={editor} target={writeTarget === 'mine' && !inReview} visible={!inReview && (mineVisible || writeTarget === 'mine')} onEditor={setMine} />}
    {commonActive && <SyncedLayer roomId={layerRoomId} documentEditor={editor} target={writeTarget === 'common'} onEditor={setCommon} />}
    {identity && classAccess && <div className="classroom-layer-controls"><BookLayersControl
      state={{ target: writeTarget, layers: [
        { id: 'common', label: 'Class', visible: commonActive, targetable: classAccess === 'write' },
        { id: 'mine', label: 'Mine', visible: mineVisible || writeTarget === 'mine', targetable: mineTargetable },
      ] }}
      onVisibilityChange={(id, visible) => id === 'mine' ? setMineVisible(visible) : setCommonEnabled(visible)}
      onTargetChange={id => { if (id === 'mine') targetMine(); else if (classAccess === 'write') { setCommonEnabled(true); setTarget('common') } }}
    />
    </div>}
    {capsError && <div className="classroom-message" role="alert">{capsError}</div>}
    {editor && !media && !page.notebook && identity?.role === 'instructor' && assignment && status && mine && <ClassroomMarking editor={editor} pageShapeId={shapeId} page={page} assignment={assignment}
      submission={submission} status={status} onStudent={onStudent} onOpenSolution={onOpenSolution} />}
    {editor && identity && (!media || mediaReady) && <ClassroomLecture doc={page.documentKey} documentEditor={editor} mine={writeTarget === 'common' && common ? common : mine} mineRoom={writeTarget === 'common' && common ? layerRoomId : mineRoom} instructor={identity.role === 'instructor'} />}
    {/* Marks come back on what was handed in, so a notebook's inbox would always be empty, and it lies over the +. */}
    {!page.notebook && identity && editor && mine && mineRoom && mineAccess !== 'deny' && (
      <ClassroomStickyInbox key={mineRoom} book={editor} mine={mine} roomId={roomId} reader={identity} targetMine={targetMine} />
    )}
    <StickyBar roomId={roomId} documentEditor={editor} targetEditor={writeTarget === 'mine' ? mine : common}
      targetRoomId={writeTarget === 'mine' ? mineRoom : layerRoomId} mineEditor={mine} mineRoomId={mineRoom} targetMine={targetMine} readerRole={identity?.role || null} arrived={shapeArrived} />
  </section></ClassroomNavigation.Provider>
}
