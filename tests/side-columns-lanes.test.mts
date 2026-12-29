/**
 * Unit tests for stackable, detachable side-column lanes (`sideColumnsModel.ts`).
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  activateColumnById,
  attachColumnToLane,
  closeColumnById,
  createInitialSideColumnsState,
  detachColumnById,
  dragColumnInState,
  layoutHistoryTrackDots,
  LEAN_COLUMN_ID,
  openEditsColumnInState,
  openLeanColumnInState,
  openVersionColumn,
  PRIMARY_LANE_ID,
  resolveSideColumnLanes,
  SIDE_COLUMN_GAP,
  syncLeanPresence,
  TRACK_DOT_PEER_STEP_PX,
  TRACK_DOT_SELECTED_CLEARANCE_PX,
} from '../src/columns/sideColumnsModel'

const v1 = { hash: '1'.repeat(40), timestamp: 1000 }
const v2 = { hash: '2'.repeat(40), timestamp: 2000 }
const pageGeo = { firstX: 848, width: 800, isDeck: false, deckX: 0, deckYOffset: 0, columnXOffset: 0 }

test('resting Lean paper has zero lane chrome and leaves Lean in its default slot', () => {
  const state = createInitialSideColumnsState()
  const resolved = resolveSideColumnLanes(state, { hasLean: true, leanVisible: true }, pageGeo)
  assert.deepEqual(resolved.lanes, [])
  assert.deepEqual(resolved.columns, [])
  assert.equal(resolved.leanActiveOnCanvas, true)
  assert.equal(resolved.leanLaneX, null)
})

test('opening Edits or History on a Lean paper stacks in Lane 0 without pushing Lean right', () => {
  const lean = { hasLean: true, leanVisible: true }
  const opened = openEditsColumnInState(createInitialSideColumnsState(), lean)
  const resolved = resolveSideColumnLanes(opened.state, lean, pageGeo)
  assert.equal(resolved.lanes.length, 1)
  assert.equal(resolved.lanes[0].id, PRIMARY_LANE_ID)
  assert.deepEqual(resolved.lanes[0].columns.map(c => [c.mode, c.active, c.x]), [
    ['lean', false, 848],
    ['edits', true, 848],
  ])
  assert.equal(resolved.leanActiveOnCanvas, false, 'Lean hides locally behind active Edits tab')

  // Activating Lean brings it straight back into Lane 0 without losing Edits.
  const backToLean = activateColumnById(opened.state, LEAN_COLUMN_ID)
  const leanResolved = resolveSideColumnLanes(backToLean, lean, pageGeo)
  assert.equal(leanResolved.leanActiveOnCanvas, true)
  assert.equal(leanResolved.leanLaneX, null, 'single default Lane 0 keeps Lean localStorage offset intact')
  assert.deepEqual(leanResolved.lanes[0].columns.map(c => [c.mode, c.active]), [
    ['lean', true],
    ['edits', false],
  ])

  // Closing Edits returns untouched Lean to the quiet resting state (zero header chrome).
  const closed = closeColumnById(backToLean, opened.columnId)
  const resting = resolveSideColumnLanes(closed, lean, pageGeo)
  assert.deepEqual(resting.lanes, [])
  assert.equal(resting.leanActiveOnCanvas, true)
})

test('detaching a stacked tab tiles side by side, and re-stacking merges back cleanly', () => {
  const lean = { hasLean: true, leanVisible: true }
  const step1 = openVersionColumn(createInitialSideColumnsState(), v1, lean)
  const step2 = openEditsColumnInState(step1.state, lean)

  // Stacked in Lane 0: Lean, Version v1, Edits (active).
  const stacked = resolveSideColumnLanes(step2.state, lean, pageGeo)
  assert.equal(stacked.lanes.length, 1)
  assert.deepEqual(stacked.lanes[0].columns.map(c => [c.mode, c.active]), [
    ['lean', false],
    ['whole-version', false],
    ['edits', true],
  ])

  // Detach Edits into its own tiled Lane 1 beside Lane 0.
  const detachedState = detachColumnById(step2.state, step2.columnId)
  const detached = resolveSideColumnLanes(detachedState, lean, pageGeo)
  assert.equal(detached.lanes.length, 2)
  assert.equal(detached.lanes[0].x, 848)
  assert.equal(detached.lanes[1].x, 848 + 800 + SIDE_COLUMN_GAP)
  assert.equal(detached.lanes[1].columns[0].mode, 'edits')
  assert.equal(detached.lanes[1].columns[0].active, true)
  // Lane 0 promoted the adjacent tab (Version v1) so both lanes show active content.
  assert.equal(detached.lanes[0].activeColumnId, step1.columnId)

  // Re-stack Edits back into Lane 0.
  const restackedState = attachColumnToLane(detachedState, step2.columnId, detached.lanes[0].id)
  const restacked = resolveSideColumnLanes(restackedState, lean, pageGeo)
  assert.equal(restacked.lanes.length, 1)
  assert.equal(restacked.lanes[0].activeColumnId, step2.columnId)
})

test('detaching Lean pins laneX explicitly so Lean stays in its lane when another tiled lane exists', () => {
  const lean = { hasLean: true, leanVisible: true }
  const step1 = openEditsColumnInState(createInitialSideColumnsState(), lean)
  // Detach Edits to Lane 1 while Lean stays active in Lane 0.
  const detached = detachColumnById(step1.state, step1.columnId)
  const resolved = resolveSideColumnLanes(detached, lean, pageGeo)
  assert.equal(resolved.lanes.length, 2)
  assert.equal(resolved.leanActiveOnCanvas, true)
  assert.equal(resolved.leanLaneX, 848, 'Lean stays pinned to Lane 0 instead of jumping past Lane 1')
})

test('multiple Version columns keep independent vertical offsets and selectable History target', () => {
  const noLean = { hasLean: false, leanVisible: false }
  const first = openVersionColumn(createInitialSideColumnsState(), v1, noLean)
  const second = openVersionColumn(first.state, v2, noLean, { newColumn: true, detach: true })
  assert.equal(second.state.selectedVersionId, second.columnId)

  // Dragging vertically moves only the dragged column; dragging horizontally moves its lane.
  const dragged = dragColumnInState(second.state, second.columnId!, 1800, -120, 1696, 0)
  const resolved = resolveSideColumnLanes(dragged, noLean, pageGeo)
  assert.deepEqual(resolved.columns.map(c => [c.version?.hash, c.x, c.yOffset]), [
    [v1.hash, 848, 0],
    [v2.hash, 1800, -120],
  ])

  // Selecting the first Version column switches the scrubber target to v1.
  const selectedFirst = activateColumnById(dragged, first.columnId!)
  assert.equal(selectedFirst.selectedVersionId, first.columnId)

  // Scrubbing updates ONLY the selected Version column.
  const scrubbed = openVersionColumn(selectedFirst, v2, noLean)
  const afterScrub = resolveSideColumnLanes(scrubbed.state, noLean, pageGeo)
  assert.deepEqual(afterScrub.columns.map(c => [c.id, c.version?.hash]), [
    [first.columnId, v2.hash],
    [second.columnId, v2.hash],
  ])

  // Closing the selected column promotes the remaining Version column.
  const afterClose = closeColumnById(scrubbed.state, first.columnId!)
  assert.equal(afterClose.selectedVersionId, second.columnId)
  assert.equal(afterClose.lanes.length, 1)
})

test('hiding Lean removes only the Lean tab and preserves open Edits/Version columns', () => {
  const leanOn = { hasLean: true, leanVisible: true }
  const leanOff = { hasLean: true, leanVisible: false }
  const opened = openVersionColumn(createInitialSideColumnsState(), v1, leanOn)
  const hidden = syncLeanPresence(opened.state, leanOff)
  assert.deepEqual(hidden.slots.map(s => s.mode), ['whole-version'])
  const reShown = openLeanColumnInState(hidden)
  assert.deepEqual(reShown.slots.map(s => s.mode), ['lean', 'whole-version'])
  assert.equal(reShown.lanes[0].activeColumnId, LEAN_COLUMN_ID)
})

test('deck comparison keeps below-deck layout without horizontal bridge offset', () => {
  const noLean = { hasLean: false, leanVisible: false }
  const opened = openVersionColumn(createInitialSideColumnsState(), v1, noLean)
  const resolved = resolveSideColumnLanes(opened.state, noLean, {
    firstX: 57453, width: 57405, isDeck: true, deckX: 0, deckYOffset: 1120, columnXOffset: 340,
  })
  assert.equal(resolved.lanes[0].belowDeck, true)
  assert.equal(resolved.columns[0].x, 0)
  assert.equal(resolved.columns[0].yOffset, 1120)
})

test('colliding History track dots fan horizontally clear of the selected dot without overflowing track ends', () => {
  // Left track end (fraction = 0): selected stays at 0, peers fan rightward only.
  const atStart = layoutHistoryTrackDots([
    { id: '1', fraction: 0, isSelected: false },
    { id: '2', fraction: 0, isSelected: true },
    { id: '3', fraction: 0, isSelected: false },
  ])
  assert.deepEqual(
    atStart.map(d => [d.id, d.renderFraction, d.dx]),
    [
      ['1', 0, TRACK_DOT_SELECTED_CLEARANCE_PX],
      ['2', 0, 0],
      ['3', 0, TRACK_DOT_SELECTED_CLEARANCE_PX + TRACK_DOT_PEER_STEP_PX],
    ],
  )

  // Right track end (fraction = 1): selected stays at 0, peers fan leftward only.
  const atEnd = layoutHistoryTrackDots([
    { id: '1', fraction: 1, isSelected: true },
    { id: '2', fraction: 1, isSelected: false },
    { id: '3', fraction: 1, isSelected: false },
  ])
  assert.deepEqual(
    atEnd.map(d => [d.id, d.renderFraction, d.dx]),
    [
      ['1', 1, 0],
      ['2', 1, -TRACK_DOT_SELECTED_CLEARANCE_PX],
      ['3', 1, -(TRACK_DOT_SELECTED_CLEARANCE_PX + TRACK_DOT_PEER_STEP_PX)],
    ],
  )

  // Middle of track (fraction = 0.5): peers alternate +14, -14, +26 around selected dot.
  const atMid = layoutHistoryTrackDots([
    { id: '1', fraction: 0.5, isSelected: true },
    { id: '2', fraction: 0.5, isSelected: false },
    { id: '3', fraction: 0.5, isSelected: false },
    { id: '4', fraction: 0.5, isSelected: false },
  ])
  assert.deepEqual(
    atMid.map(d => [d.id, d.renderFraction, d.dx]),
    [
      ['1', 0.5, 0],
      ['2', 0.5, TRACK_DOT_SELECTED_CLEARANCE_PX],
      ['3', 0.5, -TRACK_DOT_SELECTED_CLEARANCE_PX],
      ['4', 0.5, TRACK_DOT_SELECTED_CLEARANCE_PX + TRACK_DOT_PEER_STEP_PX],
    ],
  )

  // Well-separated stops keep dx = 0; colliding unselected peers also stay unobstructed.
  const separated = layoutHistoryTrackDots([
    { id: '1', fraction: 0, isSelected: true },
    { id: '2', fraction: 1, isSelected: false },
    { id: '3', fraction: 1, isSelected: false },
  ])
  assert.deepEqual(
    separated.map(d => [d.id, d.renderFraction, d.dx]),
    [
      ['1', 0, 0],
      ['2', 1, 0],
      ['3', 1, -TRACK_DOT_PEER_STEP_PX],
    ],
  )
})
