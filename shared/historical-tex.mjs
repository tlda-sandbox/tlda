/**
 * How old versions of a paper are typeset. Raise it when that changes what
 * their pages look like: saved compiles made under an earlier number are redone
 * when next opened, and the number in a page's address keeps a browser from
 * showing the copy it has.
 */
export const HISTORICAL_TEX_RECIPE = 3

/** The address of one typeset page of an old version. */
export const historicalPagePath = (project, hash, filename) =>
  `/docs/${project}/history/shadow-${hash.slice(0, 7)}/${filename}?typeset=${HISTORICAL_TEX_RECIPE}`
