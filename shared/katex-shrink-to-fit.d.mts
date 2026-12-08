export declare const DEFAULT_SCREEN_MIN_SCALE: number
export declare const DEFAULT_PRINT_MIN_SCALE: number
export declare const KATEX_SHRINK_TO_FIT_SCRIPT: string
export declare function fitKatexDisplayEquations(
  root: ParentNode | null | undefined,
  options?: { minScale?: number; force?: boolean },
): number
