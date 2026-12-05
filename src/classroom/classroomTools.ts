import { getFormatConfig } from '../formatConfig'

/**
 * The tools Classroom offers: testing's toolbar for the format, limited to
 * presenting, reading and annotating.
 *
 * Skip, asking for the Classroom tool picker back: "the things that are
 * implemented in testing that are, like, presentation or document annotation
 * things", and "the things we don't want in classroom are, like, document
 * editing things." So the order and the list come from testing, and this is
 * only the filter. Left out: the fleet tools (cluster, fleet-*, terminal),
 * `asset` and `playback-frame` (undecided), `text-select` (Browse already
 * selects a Classroom page's text; that tool acts on SVG text, which a
 * Classroom page does not have) and `math-note` (Classroom's note shape
 * displays a note and cannot be typed into).
 */
const CLASSROOM_ALLOWED_TOOLS = new Set([
  'select', 'draw', 'highlight', 'eraser', 'laser', 'arrow', 'text', 'rectangle', 'ellipse', 'line', 'hand',
])

export function classroomToolIds(format = 'html'): string[] {
  return [...new Set(getFormatConfig(format).tools)].filter(id => CLASSROOM_ALLOWED_TOOLS.has(id))
}
