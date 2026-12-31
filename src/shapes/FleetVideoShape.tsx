import {
  BaseBoxShapeUtil,
  HTMLContainer,
  T,
  useEditor,
  type TLPropsMigrations,
} from 'tldraw'
import { CallPictures } from '../livekit/CallPictures'
import { isMyFleetShape, nudgeFleetPanelResize, nudgeFleetPanelTranslate } from './fleet-utils'
import { FleetPanelButtonGroup } from './FleetPanelChrome'
import { FleetHudRenderGate } from './useIsInViewport'
import './fleet-video.css'

export class FleetVideoShapeUtil extends BaseBoxShapeUtil<any> {
  static override type = 'fleet-video' as const
  static override props = {
    w: T.number,
    h: T.number,
    tileKeys: T.string,
    userId: T.optional(T.string),
    deviceId: T.optional(T.string),
  }
  static override migrations: TLPropsMigrations = {
    sequence: [
      {
        id: 'com.tldraw.shape.fleet-video/1',
        up: (props: any) => {
          const { title: _title, ...rest } = props
          return rest
        },
        down: 'none' as const,
      },
    ],
  }

  getDefaultProps() {
    return { w: 260, h: 172, tileKeys: '[]', userId: undefined, deviceId: undefined }
  }

  override canEdit = () => false
  override onTranslate = (initial: any, current: any) => nudgeFleetPanelTranslate(this.editor, initial, current)
  override onResize = (shape: any, info: any) => nudgeFleetPanelResize(this.editor, shape, info)
  override canBind = () => false
  override hideRotateHandle = () => true

  component(shape: any) {
    return (
      <FleetHudRenderGate>
        <HTMLContainer style={{ pointerEvents: 'all' }}>
          <FleetVideoComponent shape={shape} />
        </HTMLContainer>
      </FleetHudRenderGate>
    )
  }

  getIndicatorPath(shape: any) {
    const path = new Path2D()
    path.rect(0, 0, shape.props.w, shape.props.h)
    return path
  }

  indicator(shape: any) {
    return <rect width={shape.props.w} height={shape.props.h} />
  }
}

function FleetVideoComponent({ shape }: { shape: any }) {
  const editor = useEditor()
  if (!isMyFleetShape(shape)) return null
  const { w, h } = shape.props
  return (
    <div className="fleet-shape fleet-video-shape" style={{ width: w, height: h }}>
      <FleetPanelButtonGroup editor={editor} shape={shape} />
      <CallPictures />
    </div>
  )
}
