import { createContext, type ReactNode } from 'react'
import type { FleetAgentDirectoryRowModel } from './FleetAgentDirectoryModel'

export type PickerProject = { name: string; title: string }
export type InboxPicker = {
  current?: string | null
  query: string
  pick: (name: string, id: string) => void
  renderThread?: (row: FleetAgentDirectoryRowModel, preview: string, open: () => void) => ReactNode
}

// The front page has one chat. Its existing people button is also the way
// into the Inbox list, while the Inbox owns the task and its Back stack.
export const FrontInboxContext = createContext<{
  projects: PickerProject[]
  ready: boolean
  taskOpen: boolean
  partners: Set<string>
  newByPartner: ReadonlySet<string>
  list: (picker: InboxPicker) => ReactNode
} | null>(null)
