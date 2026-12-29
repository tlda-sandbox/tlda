/**
 * Pure grouping and filter-aware visibility helpers for foldable book parts on
 * the front-page project index.
 *
 * Quarto book manifests (`_quarto.yml`) mark `part:` entries with
 * `level: 'part'` and chapter entries with `level: 'chapter'`. Books with no
 * named parts (no `part` rows, or only the book's own root `index.qmd` /
 * `owner` row) stay completely flat. Books with named parts keep intro items
 * before the first named part and trailing top-level back-matter
 * (`references.qmd`) directly visible when the book unfolds, while grouping
 * each named part's chapters under a foldable part row (folded by default,
 * auto-expanded when search or tag filtering matches any child).
 */
import type { BookCollectionMember } from './pageSource'

export type BookPartMember = Pick<
  BookCollectionMember,
  'item' | 'name' | 'title' | 'level' | 'state' | 'completed'
>

export type BookIndexSection<T extends BookPartMember> =
  | { kind: 'item'; member: T }
  | { kind: 'part'; key: string; part: T; children: T[] }

export interface BookIndexGrouping<T extends BookPartMember> {
  hasParts: boolean
  partCount: number
  sections: BookIndexSection<T>[]
}

export interface VisibleBookMember<T extends BookPartMember> {
  role: 'item' | 'part-header' | 'part-child'
  member: T
  partKey?: string
  /** Number of items owned by this part (or matched items while filtering). */
  childCount?: number
  expanded?: boolean
  foldable?: boolean
}

export function bookPartKey(owner: string, part: Pick<BookPartMember, 'item' | 'name'>): string {
  return `${owner}:${part.item || part.name}`
}

/**
 * A named foldable part row: declared at `level: 'part'` and not the book's own
 * root index page (`index.qmd` / `member.name === owner`).
 */
export function isNamedBookPart(
  owner: string,
  member: Pick<BookPartMember, 'item' | 'name' | 'level'>,
): boolean {
  return member.level === 'part' && member.name !== owner && member.item !== 'index.qmd'
}

/**
 * Back-matter that sits after the last `part:` block in Quarto's `_quarto.yml`
 * (`server/lib/book-release.mjs` treats `references.qmd` as top-level
 * structural back-matter rather than a chapter of the final part).
 */
export function isTrailingBackMatter(member: Pick<BookPartMember, 'item' | 'level'>): boolean {
  return member.level !== 'part' && member.item === 'references.qmd'
}

export function toggleBookPart(expandedParts: ReadonlySet<string>, partKey: string): Set<string> {
  const next = new Set(expandedParts)
  if (next.has(partKey)) next.delete(partKey)
  else next.add(partKey)
  return next
}

/**
 * Group ordered book members into top-level items and foldable part sections.
 * Books without any named part return `hasParts: false` and stay flat.
 */
export function groupBookIndexMembers<T extends BookPartMember>(
  owner: string,
  members: readonly T[],
): BookIndexGrouping<T> {
  const hasNamedPart = members.some(member => isNamedBookPart(owner, member))
  if (!hasNamedPart) {
    return {
      hasParts: false,
      partCount: 0,
      sections: members.map(member => ({ kind: 'item', member })),
    }
  }

  const sections: BookIndexSection<T>[] = []
  let currentPart: { kind: 'part'; key: string; part: T; children: T[] } | null = null
  let partCount = 0

  for (const member of members) {
    if (isNamedBookPart(owner, member)) {
      partCount++
      currentPart = {
        kind: 'part',
        key: bookPartKey(owner, member),
        part: member,
        children: [],
      }
      sections.push(currentPart)
    } else if (!currentPart) {
      sections.push({ kind: 'item', member })
    } else if (isTrailingBackMatter(member)) {
      currentPart = null
      sections.push({ kind: 'item', member })
    } else {
      currentPart.children.push(member)
    }
  }

  return { hasParts: true, partCount, sections }
}

/**
 * Resolve the flat list of rows to display inside an expanded book container,
 * respecting per-part fold state when browsing and auto-expanding matching
 * parts (while omitting zero-match parts) when search or tag filtering is on.
 */
export function visibleBookMembers<T extends BookPartMember>(
  owner: string,
  members: readonly T[],
  options: {
    expandedParts: ReadonlySet<string>
    filtering: boolean
    matches: (member: T) => boolean
  },
): VisibleBookMember<T>[] {
  const { expandedParts, filtering, matches } = options
  const grouping = groupBookIndexMembers(owner, members)

  if (!grouping.hasParts) {
    const flat: VisibleBookMember<T>[] = []
    for (const member of members) {
      if (!filtering || matches(member)) flat.push({ role: 'item', member })
    }
    return flat
  }

  const out: VisibleBookMember<T>[] = []
  for (const section of grouping.sections) {
    if (section.kind === 'item') {
      if (!filtering || matches(section.member)) {
        out.push({ role: 'item', member: section.member })
      }
      continue
    }

    if (!filtering) {
      const foldable = section.children.length > 0
      const expanded = foldable && expandedParts.has(section.key)
      out.push({
        role: 'part-header',
        member: section.part,
        partKey: section.key,
        childCount: section.children.length,
        expanded,
        foldable,
      })
      if (expanded) {
        for (const child of section.children) {
          out.push({ role: 'part-child', member: child, partKey: section.key })
        }
      }
      continue
    }

    const matchedChildren = section.children.filter(matches)
    const partMatched = matches(section.part)
    if (!partMatched && matchedChildren.length === 0) continue

    if (matchedChildren.length > 0) {
      out.push({
        role: 'part-header',
        member: section.part,
        partKey: section.key,
        childCount: matchedChildren.length,
        expanded: true,
        foldable: true,
      })
      for (const child of matchedChildren) {
        out.push({ role: 'part-child', member: child, partKey: section.key })
      }
    } else {
      out.push({
        role: 'part-header',
        member: section.part,
        partKey: section.key,
        childCount: section.children.length,
        expanded: false,
        foldable: false,
      })
    }
  }
  return out
}
