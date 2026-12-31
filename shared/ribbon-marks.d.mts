import type { RibbonMark } from '../src/historyStore'
type Meta = Record<string, unknown>
export function isMarksKey(key: string): boolean
export function marksOf(meta: Meta | undefined | null): RibbonMark[]
export function withMarks<M extends object>(meta: M | undefined, person: string, change: (marks: RibbonMark[]) => RibbonMark[]): M
export function keepOthersMarks<M extends object>(now: M | undefined, next: M, person: string): M
