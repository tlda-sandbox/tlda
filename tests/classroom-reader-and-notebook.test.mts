import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { matchAssignmentForClassroomPage } from '../src/classroom/assignmentMatch'

test('matchAssignmentForClassroomPage matches published homework pages regardless of static/book prefix or documentKey', () => {
  const assignments = [
    {
      id: 'week0-homework',
      courseId: 'qtm285',
      title: 'Homework: Basic Descriptive Statistics',
      dueAt: null,
      solutionsDocKey: 'qtm285-course',
      bookPageFile: 'homework/homework-descriptive.html',
    },
    {
      id: 'week1-homework',
      courseId: 'qtm285',
      title: 'Homework: Calibration',
      dueAt: null,
      solutionsDocKey: 'qtm285-course',
      bookPageFile: 'homework/homework-calibration.html',
    },
  ]

  const publishedHw = {
    documentKey: 'qtm285-book',
    file: 'static/book/homework/homework-descriptive.html',
    sourceUrl: 'https://reader.example.test/test-site/static/book/homework/homework-descriptive.html',
  }
  assert.equal(matchAssignmentForClassroomPage(assignments, publishedHw)?.id, 'week0-homework')

  const publishedChapter = {
    documentKey: 'qtm285-book',
    file: 'static/book/chapters/chapter-sampling-with-replacement.html',
    sourceUrl: 'https://reader.example.test/test-site/static/book/chapters/chapter-sampling-with-replacement.html',
  }
  assert.equal(matchAssignmentForClassroomPage(assignments, publishedChapter), undefined)

  // Private/store pages still require matching solutionsDocKey.
  assert.equal(
    matchAssignmentForClassroomPage(assignments, { documentKey: 'other-doc', file: 'homework/homework-descriptive.html' }),
    undefined,
  )
  assert.equal(
    matchAssignmentForClassroomPage(assignments, { documentKey: 'qtm285-course', file: 'homework/homework-descriptive.html' })?.id,
    'week0-homework',
  )
})

test('ClassroomLecture merges AV sticky into the single record/playback menu without a separate VoiceNoteButton', () => {
  const lectureSource = readFileSync(new URL('../src/classroom/ClassroomLecture.tsx', import.meta.url), 'utf8')
  assert.doesNotMatch(lectureSource, /VoiceNoteButton/, 'no separate VoiceNoteButton in ClassroomLecture')
  assert.match(lectureSource, /Record lecture/, 'Record lecture stays in the record/playback menu')
  assert.match(lectureSource, /AV sticky/, 'AV sticky lives beside Record lecture inside the record/playback menu')

  const css = readFileSync(new URL('../src/classroom/ClassroomApp.css', import.meta.url), 'utf8')
  assert.doesNotMatch(css, /\.voice-note-btn/, 'no reserved VoiceNoteButton slot in ClassroomApp.css')
  assert.match(css, /\.classroom-playback-pill-container[\s\S]*bottom:\s*calc\(var\(--classroom-corner-bottom\)\s*\+\s*var\(--classroom-corner-step\)\)/)
})

test('fly.pic.toml configures TLDA_CLASSROOM_PUBLICATION_MANIFEST for the static publication copy', () => {
  const flyToml = readFileSync(new URL('../fly.pic.toml', import.meta.url), 'utf8')
  assert.match(flyToml, /TLDA_CLASSROOM_PUBLICATION_MANIFEST\s*=\s*"\/app\/server\/persist\/static-site\/manifest\.json"/)
})
