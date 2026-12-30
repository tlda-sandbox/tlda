import { useMemo } from 'react'
import { formatReadableAgentTitle } from '../fleet/conversationalMode'

export interface BrowseConversationRow {
  id: string
  name: string
}

export interface BrowseProjectHit {
  kind: 'project' | 'book'
  key: string
  title: string
}

/**
 * Quiet ChatGPT-iPad-style Browse sidebar (`#12620165`).
 *
 * - Default open on ~11-inch iPad (`>= 768px` window width) and larger; collapses
 *   automatically in narrow Split View / phone (`< 768px`) or on manual toggle.
 * - Shows ONLY: collapse button, one-tap `+ New Chat`, search (recent agents +
 *   direct project jump), readable titles of existing agents David has talked to
 *   (ordered by his recent conversations, frozen/stable while browsing), and
 *   quiet `Projects ↓` below-the-fold link.
 * - Strictly NO status dots, NO unread counters, NO background activity, and NO
 *   new conversation model.
 */
export function ConversationalBrowseSidebar({
  open,
  overlayMode,
  conversations,
  activeAgentId,
  activeAgentName,
  searchQuery,
  projectHits,
  isCreatingChat,
  newChatError,
  onSearchChange,
  onSelectAgent,
  onOpenProjectHit,
  onNewChat,
  onJumpToProjects,
  onCollapse,
}: {
  open: boolean
  overlayMode: boolean
  conversations: readonly BrowseConversationRow[]
  activeAgentId: string | null
  activeAgentName: string | null
  searchQuery: string
  projectHits: readonly BrowseProjectHit[]
  isCreatingChat: boolean
  newChatError: string | null
  onSearchChange: (next: string) => void
  onSelectAgent: (row: BrowseConversationRow) => void
  onOpenProjectHit: (hit: BrowseProjectHit) => void
  onNewChat: () => void
  onJumpToProjects: () => void
  onCollapse: () => void
}) {
  const normalizedQuery = searchQuery.trim().toLowerCase()

  const filteredConversations = useMemo(() => {
    if (!normalizedQuery) return conversations
    return conversations.filter(row => {
      const title = formatReadableAgentTitle(row.name, row.id).toLowerCase()
      return title.includes(normalizedQuery) || row.id.toLowerCase().includes(normalizedQuery)
    })
  }, [conversations, normalizedQuery])

  if (!open) return null

  const sidebarContent = (
    <aside
      className={`conv-browse-sidebar${overlayMode ? ' is-overlay' : ''}`}
      aria-label="Conversations"
      data-conv-sidebar={overlayMode ? 'overlay' : 'docked'}
    >
      <div className="conv-sidebar-head">
        <span className="conv-sidebar-brand">TLDA</span>
        <button
          type="button"
          className="conv-sidebar-collapse-btn"
          aria-label="Hide sidebar"
          title="Hide sidebar"
          onClick={onCollapse}
        >
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <rect x="2" y="2.5" width="12" height="11" rx="2" />
            <line x1="6" y1="2.5" x2="6" y2="13.5" />
          </svg>
        </button>
      </div>

      <div className="conv-sidebar-actions">
        <button
          type="button"
          className="conv-sidebar-new-btn"
          disabled={isCreatingChat}
          onClick={onNewChat}
        >
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden="true">
            <path d="M8 3v10M3 8h10" />
          </svg>
          <span>{isCreatingChat ? 'Starting…' : 'New Chat'}</span>
        </button>

        <div className="conv-sidebar-search-bar">
          <svg className="conv-index-search-icon" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
            <circle cx="7" cy="7" r="4.5" />
            <path d="M10.5 10.5L14 14" />
          </svg>
          <input
            type="search"
            className="conv-sidebar-search-input"
            placeholder="Search chats or projects…"
            aria-label="Search chats or projects"
            value={searchQuery}
            onChange={e => onSearchChange(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Escape') {
                onSearchChange('')
                ;(e.currentTarget as HTMLInputElement).blur()
              } else if (e.key === 'Enter' && normalizedQuery) {
                if (projectHits.length > 0 && filteredConversations.length === 0) {
                  e.preventDefault()
                  onOpenProjectHit(projectHits[0])
                } else if (filteredConversations.length > 0) {
                  e.preventDefault()
                  onSelectAgent(filteredConversations[0])
                  if (overlayMode) onCollapse()
                }
              }
            }}
          />
          {searchQuery && (
            <button
              type="button"
              className="conv-index-search-clear"
              aria-label="Clear sidebar search"
              onClick={() => onSearchChange('')}
            >
              ✕
            </button>
          )}
        </div>

        {newChatError && (
          <div className="conv-inline-banner conv-inline-banner-error" role="alert">
            {newChatError}
          </div>
        )}
      </div>

      <div className="conv-sidebar-scroll">
        {normalizedQuery && projectHits.length > 0 && (
          <div className="conv-sidebar-section">
            <div className="conv-sidebar-section-label">Projects</div>
            <div className="conv-sidebar-list" role="listbox" aria-label="Matching projects">
              {projectHits.slice(0, 6).map(hit => (
                <button
                  key={`${hit.kind}:${hit.key}`}
                  type="button"
                  role="option"
                  className="conv-sidebar-item conv-sidebar-project-item"
                  onClick={() => onOpenProjectHit(hit)}
                >
                  <span className="conv-sidebar-item-title">{hit.title}</span>
                </button>
              ))}
            </div>
          </div>
        )}

        <div className="conv-sidebar-section">
          <div className="conv-sidebar-section-label">Recent</div>
          <nav className="conv-sidebar-list" aria-label="Recent conversations">
            {filteredConversations.length === 0 ? (
              <div className="conv-sidebar-empty">
                {normalizedQuery ? 'No matching conversations' : 'No recent conversations yet'}
              </div>
            ) : filteredConversations.map(row => {
              const title = formatReadableAgentTitle(row.name, row.id)
              const isActive = Boolean(
                (activeAgentId && row.id === activeAgentId)
                || (activeAgentName && (row.name === activeAgentName || title === activeAgentName)),
              )
              return (
                <button
                  key={row.id}
                  type="button"
                  aria-current={isActive ? 'page' : undefined}
                  className={`conv-sidebar-item${isActive ? ' is-active' : ''}`}
                  data-sidebar-agent-id={row.id}
                  onClick={() => {
                    onSelectAgent(row)
                    if (overlayMode) onCollapse()
                  }}
                >
                  <span className="conv-sidebar-item-title">{title}</span>
                </button>
              )
            })}
          </nav>
        </div>
      </div>

      <div className="conv-sidebar-foot">
        <button
          type="button"
          className="conv-sidebar-projects-btn"
          onClick={() => {
            if (overlayMode) onCollapse()
            onJumpToProjects()
          }}
        >
          <span>Projects</span>
          <span aria-hidden="true">↓</span>
        </button>
      </div>
    </aside>
  )

  if (!overlayMode) return sidebarContent

  return (
    <div className="conv-sidebar-backdrop" onClick={onCollapse}>
      <div className="conv-sidebar-drawer-shell" onClick={e => e.stopPropagation()}>
        {sidebarContent}
      </div>
    </div>
  )
}
