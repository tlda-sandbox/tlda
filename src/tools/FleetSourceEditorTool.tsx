import { StateNode } from 'tldraw'
import { placeFleetShapeAtCursor, FLEET_TOOL_DIMS } from '../shapes/fleet-utils'
import { isMyFleetShape } from '../shapes/fleet-ownership'
import { jumpAfterPlacement, type SourceJump } from '../sourceEditorJump'

const { w: W, h: H } = FLEET_TOOL_DIMS['fleet-source-editor']

let pendingTarget: SourceJump | null = null

export function setPendingSourceEditorPlacement(target: SourceJump | null) {
  pendingTarget = target
}

export class FleetSourceEditorTool extends StateNode {
  static override id = 'fleet-source-editor'
  private stopWaiting: (() => void) | null = null

  // An editor opened another way, such as by a layout, answers the request.
  override onEnter = () => {
    this.stopWaiting = this.editor.store.listen(({ changes }) => {
      if (!Object.values(changes.added).some(record => record.typeName === 'shape'
        && String(record.type) === 'fleet-source-editor' && isMyFleetShape(record))) return
      pendingTarget = null
      this.editor.setCurrentTool('select')
    }, { source: 'user', scope: 'document' })
  }

  override onExit = () => {
    this.stopWaiting?.()
    this.stopWaiting = null
  }

  override onPointerDown = () => {
    const target = pendingTarget
    pendingTarget = null
    void placeFleetShapeAtCursor(this.editor, 'fleet-source-editor', W, H, {
      file: target?.file || '',
      line: Math.max(1, target?.line || 1),
      title: target?.file || 'Source',
    }).then(id => {
      if (id && target && (target.highlightId || target.column || target.outline)) jumpAfterPlacement(id, target)
    })
    this.editor.setCurrentTool('select')
  }
}
