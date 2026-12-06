// First import, for the reason src/main.tsx gives: it reports uncaught faults
// to the configured back end before the rest of the module graph can throw.
import '../crashBeacon'
import { createRoot } from 'react-dom/client'
import { installClassroomTransport } from './privateTransport'
import { ClassroomApp } from './ClassroomApp'
import { classroomCourseId, selectClassroomAccount, watchClassroomAccountChange } from './classroomToken'
import { PaperReader } from './PaperReader'
import { ACTIVE_CONFIG } from '../activeConfig'
import 'tldraw/tldraw.css'
import '../tldrawChrome.css'
import './ClassroomApp.css'

// This entry initializes no writing/fleet/operator service. A published paper
// is read signed-out from its own files, so it installs no Classroom session.
if (ACTIVE_CONFIG.publication === 'paper') createRoot(document.getElementById('root')!).render(<PaperReader />)
else {
  const url = new URL(window.location.href)
  if (url.searchParams.get('classroomSession') === '1') {
    url.searchParams.delete('classroomSession')
    window.history.replaceState(null, '', url)
    try { selectClassroomAccount(classroomCourseId(), null, null) } catch {
      // The instructor is signed in through the HttpOnly cookie.
    }
  }
  watchClassroomAccountChange()
  installClassroomTransport()
  createRoot(document.getElementById('root')!).render(<ClassroomApp />)
}
