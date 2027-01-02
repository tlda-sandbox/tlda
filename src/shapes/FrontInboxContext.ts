import { createContext, type PointerEvent, type ReactNode } from 'react'
import type { FleetAgentDirectoryRowModel } from './FleetAgentDirectoryModel'

export type PickerProject = { name: string; title: string }
export type InboxTab = 'Chats' | 'Tasks' | 'Friends'
type Picker = {
  query: string
  pick: (name: string, id: string) => void
}
export type RoomyInboxPicker = Picker & {
  current?: string | null
  tab: InboxTab
  unreadIds: ReadonlySet<string>
  dragTask: (event: PointerEvent, assign: (name: string) => void) => void
  renderThread: (row: FleetAgentDirectoryRowModel, preview: string) => ReactNode
}
export type InboxPicker = (Picker & { tab?: never }) | RoomyInboxPicker

// The front page has one chat. Its existing people button is also the way
// into the Inbox list, while the Inbox owns the task and its Back stack.
export const FrontInboxContext = createContext<{
  projects: PickerProject[]
  ready: boolean
  taskOpen: boolean
  partners: Set<string>
  newByPartner: ReadonlySet<string>
  dots: ReadonlySet<string>
  waitingHistory: readonly { id: number; from: string; timestamp: string }[]
  list: (picker: InboxPicker) => ReactNode
} | null>(null)
