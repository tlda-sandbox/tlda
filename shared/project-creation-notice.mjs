/** What an agent is told when the project it is making is already here. */
export function existingProjectNotice(existing, server = '') {
  if (!existing?.length) return null
  const which = existing.map(({ name, title, folders = [] }) => [
    `  ${title}: ${server}/?project=${name}`,
    ...folders.map(({ sourceDir, machine }) => `    folder: ${sourceDir}${machine ? ` (on ${machine})` : ''}`),
  ].join('\n')).join('\n')
  return `${existing.length === 1 ? 'This is already a project here' : 'These projects here already hold this'}:\n${which}\n`
    + 'Edit the real one. It is safe: every version is saved, so any change can be undone. You do not need a copy to try something.'
}

/** What an agent is told about the project it has just made. */
export function archivedCreationNotice(name) {
  return `"${name}" starts archived: it opens from its link, builds and can be edited, and it is not on the index until a person brings it out.\n`
    + `When you are done with it: tlda project strays --days 0 --remove ${name}`
}
