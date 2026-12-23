export const PROJECT_RESTORE_REQUIRED = 'PROJECT_RESTORE_REQUIRED'
export const projectRestoreRequiredMessage = 'This project is archived offline. Restore it before trying again.'

export function isOffloadedProject(project) {
  if (project?.archived !== true) return false
  const marker = project.offloaded
  return marker === true || (marker != null && typeof marker === 'object' && !Array.isArray(marker))
}

export function assertProjectRestored(project) {
  if (isOffloadedProject(project)) {
    throw Object.assign(new Error(projectRestoreRequiredMessage), { status: 409, code: PROJECT_RESTORE_REQUIRED })
  }
}

export function sendProjectRestoreRequired(res) {
  return res.status(409).json({ error: projectRestoreRequiredMessage, code: PROJECT_RESTORE_REQUIRED })
}
