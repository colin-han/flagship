import matter from 'gray-matter'

export function parseDoc<T>(text: string): { meta: T; body: string } {
  const parsed = matter(text)
  return { meta: parsed.data as T, body: parsed.content }
}

export function serializeDoc<T extends object>(meta: T, body: string): string {
  return matter.stringify(body, meta)
}
