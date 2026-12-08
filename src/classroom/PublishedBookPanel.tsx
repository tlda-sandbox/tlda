import { useContext, useMemo } from 'react'
import type { TLShapeId } from 'tldraw'
import { DocumentPanel, PhoneOverlay } from '../DocumentPanel'
import { ProjectContext } from '../PanelContext'
import { TocTab } from '../panels/TocTab'
import { WorkshopEffectsContext } from '../workshopEffects'
import type { ClassroomPage } from './ClassroomApp'
import { classroomDraftHref, type Assignment } from './api'
import { PublishedBookContext } from './usePublicationPageInfo'
import { ClassroomSettings } from './ClassroomSettings'
import { bookPage } from '../../shared/classroom-publication-page.mjs'

/** The published book has one canvas page at a time. Its TOC numbers the whole book. */
export default function PublishedBookPanel({ page, shapeId, assignments, signedIn = false, onOpen }: {
  page: ClassroomPage; shapeId: TLShapeId; assignments?: Assignment[]; signedIn?: boolean; onOpen: (file: string, anchor?: string) => void
}) {
  const publication = useContext(PublishedBookContext)!
  const files = useMemo(() => publication.pages?.map(entry => entry.file) ?? [], [publication.pages])
  const homeworkByPage = useMemo(() => {
    const map = new Map<string, Assignment>()
    if (!signedIn || !assignments?.length) return map
    for (const assignment of assignments) {
      if (assignment.bookPageFile) map.set(bookPage(assignment.bookPageFile), assignment)
    }
    return map
  }, [assignments, signedIn])
  const project = useMemo(() => {
    const width = page.width || 800, height = page.height || 1100
    return { projectName: page.documentKey, format: 'html' as const,
      pages: [{ shapeId, file: page.file, width, height, bounds: { x: 16, y: 16, width, height } }] }
  }, [page, shapeId])
  return <ProjectContext.Provider value={project}><WorkshopEffectsContext.Provider value={false}>
    <DocumentPanel resetOnClose prefsTab={query => <ClassroomSettings query={query} />} documentTab={query => publication.loading ? <div role="status">Loading book contents…</div>
      : !publication.pages ? <div role="alert">{publication.error || 'The publication has no book manifest.'}
        <button type="button" onClick={publication.retry}>Retry</button></div>
      : <TocTab query={query} pageFilesOverride={files} onOpenPublishedPage={onOpen} rowAddition={key => {
        if (!key) return null
        const homework = homeworkByPage.get(bookPage(key))
        if (!homework) return null
        return <a
          className="toc-item-type toc-item-type--homework"
          href={classroomDraftHref(homework.id)}
          title="Open homework notebook"
          aria-label="Open homework notebook"
          onClick={event => event.stopPropagation()}
        >HW</a>
      }} />} />
    <PhoneOverlay />
  </WorkshopEffectsContext.Provider></ProjectContext.Provider>
}
