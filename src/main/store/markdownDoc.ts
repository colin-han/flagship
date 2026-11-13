import matter from 'gray-matter'
import yaml from 'js-yaml'

// 默认 YAML schema 会把未加引号的 ISO 时间戳解析成 Date；用 JSON_SCHEMA 保持为字符串。
const options = {
  engines: {
    yaml: {
      parse: (input: string): object =>
        (yaml.load(input, { schema: yaml.JSON_SCHEMA }) as object | undefined) ?? {},
      stringify: (data: object): string => yaml.dump(data, { schema: yaml.JSON_SCHEMA })
    }
  }
}

export function parseDoc<T>(text: string): { meta: T; body: string } {
  const parsed = matter(text, options)
  return { meta: parsed.data as T, body: parsed.content }
}

export function serializeDoc<T extends object>(meta: T, body: string): string {
  return matter.stringify(body, meta, options)
}
