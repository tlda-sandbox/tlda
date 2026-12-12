// The camera a chapter opens with: its text column across the width of the
// reader, from the top of the page.
//
// The column is measured from the loaded page, and a page's text can move
// after that: under the page view a page takes its measured width once it has
// loaded, and the text column of a wider page starts further right and is
// wider. A camera fitted once, to the first measure, then cuts the text off at
// the edge of a small screen. So the fit is made again when the column is
// measured again, for as long as the reader has not moved the camera.

export interface ChapterCamera { x: number; y: number; z: number }

/** The camera that shows a column `width` wide at `left`, from `top`, in a reader `viewportWidth` px wide. */
export function chapterCameraFor(viewportWidth: number, left: number, width: number, top: number): ChapterCamera {
  const z = Math.min(1, Math.max(0.1, (viewportWidth - 16) / width))
  return { x: (viewportWidth / z - width) / 2 - left, y: 16 / z - top, z }
}

export function sameCamera(a: ChapterCamera, b: ChapterCamera): boolean {
  return Math.abs(a.x - b.x) < 1 && Math.abs(a.y - b.y) < 1 && Math.abs(a.z - b.z) < 0.001
}

/**
 * Whether the chapter may be fitted now.
 *
 * `fresh`: the page was just created, so there is no reading position to keep.
 * `fitted`: the camera this visit's last fit set, if there was one.
 * `seen`: the camera now.
 * `placed`: the reader's page says the camera is where it put it for the
 * heading the page was opened at, which is not the reader moving.
 *
 * A reader who comes back to a page they have read keeps their own camera: no
 * fit was made on that visit, so none is made later either.
 */
export function mayFitChapter({ fresh, fitted, seen, placed }: { fresh: boolean; fitted: ChapterCamera | null; seen: ChapterCamera; placed: boolean }): boolean {
  if (fresh) return true
  return !!fitted && (placed || sameCamera(fitted, seen))
}
