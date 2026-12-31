// First import, for the reason src/main.tsx gives: it reports uncaught faults
// to the configured back end before the rest of the module graph can throw.
import '../crashBeacon'
import { createRoot } from 'react-dom/client'
import { installClassroomTransport } from './privateTransport'
import { ClassroomApp } from './ClassroomApp'
import { CLASSROOM_SHAPE_UTILS } from './classroomShapeUtils'
import { classroomCourseId, selectClassroomAccount, watchClassroomAccountChange } from './classroomToken'
import { PaperReader } from './PaperReader'
import { ACTIVE_CONFIG } from '../activeConfig'
import { canvasIsLicensed, isHomeworkNotebook } from './homeworkNotebook'
import { keepPrefsInBrowser } from '../preferences'
import { CLASSROOM_PREF_KEYS, CLASSROOM_PREFS_STORAGE_KEY } from './classroomPrefs'
import 'tldraw/tldraw.css'
import '../tldrawChrome.css'
import '../themes.css'
import './ClassroomApp.css'

// Both published readers keep their reading preferences on this device.
keepPrefsInBrowser(CLASSROOM_PREF_KEYS, CLASSROOM_PREFS_STORAGE_KEY)

// This entry initializes no writing/fleet/operator service. A published paper
// is read signed-out from its own files, so it installs no Classroom session.
if (ACTIVE_CONFIG.publication === 'paper') createRoot(document.getElementById('root')!).render(<PaperReader />)
else {
  const url = new URL(window.location.href)
  // A notebook's page is read with the class server's cookie, so the canvas around it is too.
  if (url.searchParams.get('classroomSession') === '1' || isHomeworkNotebook(url)) {
    url.searchParams.delete('classroomSession')
    window.history.replaceState(window.history.state, '', url)
    try { selectClassroomAccount(classroomCourseId(), null, null) } catch {
      // The instructor is signed in through the HttpOnly cookie.
    }
  }
  watchClassroomAccountChange()
  installClassroomTransport()
  // A returning reader's synced overlay can open a player before the
  // persisted document editor mounts. Both use these same shape utilities.
  ;(window as Window & { __tldraw_shape_utils__?: typeof CLASSROOM_SHAPE_UTILS }).__tldraw_shape_utils__ = CLASSROOM_SHAPE_UTILS
  const open = () => createRoot(document.getElementById('root')!).render(<ClassroomApp />)
  // Homework never depends on tldraw's license: where the key does not cover
  // this address, tldraw would take the canvas away after a few seconds, so the
  // homework opens as a plain page instead.
  if (!isHomeworkNotebook(url)) open()
  else void canvasIsLicensed().then(licensed => {
    if (licensed) open()
    else window.location.replace(`${url.pathname.replace(/\/$/, '')}/page${url.search}`)
  })
}
