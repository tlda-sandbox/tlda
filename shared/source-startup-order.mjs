const RECENT_EDIT_MS = 60 * 60 * 1000

// Both the daemon's registration sweep and the server's reconnect head
// notices can start a watcher. Give both the same foreground ordering.
export function sourceStartupOrder(viewedProjects, now = Date.now()) {
  const recentEdit = ({ lastEditedByAt }) => Number.isFinite(lastEditedByAt)
    && lastEditedByAt <= now && lastEditedByAt >= now - RECENT_EDIT_MS ? lastEditedByAt : 0
  return (a, b) => Number(viewedProjects.has(b.name)) - Number(viewedProjects.has(a.name))
    || recentEdit(b) - recentEdit(a)
}
