/** The source editor in the annotation viewer, for an outline opened with no editor on screen. */
import { useContext, useMemo } from 'react'
import { ProjectContext, type ProjectContextValue } from '../PanelContext'
import { FleetSourceEditorComponent } from '../shapes/FleetSourceEditorShape'
import { jumpAfterPlacement, VIEWER_SOURCE_EDITOR } from '../sourceEditorJump'
import type { AnnotationViewerSourceFrame } from '../wm/annotation-viewer-surface'

export default function SourceFrame({ frame, width, height }: { frame: AnnotationViewerSourceFrame; width: number; height: number }) {
  const open = useContext(ProjectContext)
  const project = useMemo<ProjectContextValue>(
    () => open?.projectName === frame.project ? open : { projectName: frame.project, pages: [] }, [open, frame.project])
  // The editor takes this up when it mounts.
  useMemo(() => jumpAfterPlacement(VIEWER_SOURCE_EDITOR, frame.target), [frame])
  const shape = useMemo(() => ({
    id: VIEWER_SOURCE_EDITOR, type: 'fleet-source-editor', x: 0, y: 0, meta: { inViewer: true },
    props: { w: width, h: height, file: frame.target.file, line: frame.target.line, title: frame.target.file },
  }), [frame, width, height])
  return <ProjectContext.Provider value={project}><FleetSourceEditorComponent shape={shape} /></ProjectContext.Provider>
}
