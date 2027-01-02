export interface AnswerDrawing { path?: string; svg?: string; error?: string; shapes: string[] }
export function answerDrawings(records: readonly unknown[]): Map<string, AnswerDrawing>
