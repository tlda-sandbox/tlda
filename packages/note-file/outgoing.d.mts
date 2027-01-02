export function outgoing(note: string, options?: { id?: string; own?: string[] }): { markdown: string; pictures: Map<string, string> }
export function withPictures(markdown: string, addresses: Map<string, string>): string
export function withoutPictures(markdown: string, names: Set<string>): string
export function noteId(address: string): Promise<string>
export function idIn(markdown: string): { id: string; version: string } | null
export function leftOver(markdown: string): string[]
