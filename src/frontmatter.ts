import { isMap, isNode, isScalar, parseDocument, stringify } from 'yaml'

const BLOCK = /^---[ \t]*\r?\n([\s\S]*?\r?\n)??---[ \t]*(?:\r?\n|$)/

export interface Frontmatter {
  id?: string
  title?: string
  /** `false` if the block is not a YAML map; `id` is then only a guess. */
  valid: boolean
}

export function readFrontmatter(text: string): Frontmatter {
  const block = BLOCK.exec(text)
  if (!block) return { valid: true }
  const yaml = block[1] ?? ''
  const doc = parseDocument(yaml)
  const map = doc.contents
  if (doc.errors.length > 0 || (map !== null && (!isMap(map) || map.flow))) {
    // Still find the `id`, or the note would be taken for a new one.
    return { id: /^id:[ \t]*(["']?)(.+?)\1[ \t]*\r?$/m.exec(yaml)?.[2], valid: false }
  }
  const read = (key: string): string | undefined => {
    const node: unknown = doc.get(key, true)
    if (!isScalar(node)) return undefined
    if (typeof node.value === 'string') return node.value
    return typeof node.value === 'number' ? (node.source ?? String(node.value)) : undefined
  }
  return { id: read('id'), title: read('title'), valid: true }
}

/** The frontmatter block with its fences, and the rest. */
export function splitFrontmatter(text: string): [string, string] {
  const length = BLOCK.exec(text)?.[0].length ?? 0
  return [text.slice(0, length), text.slice(length)]
}

/** Sets `id` and `title`; the rest of the text stays as written. */
export function withIdAndTitle(text: string, id: string, title: string): string {
  const block = BLOCK.exec(text)
  if (!block) return `---\nid: ${scalar(id)}\ntitle: ${scalar(title)}\n---\n\n${text}`

  const start = block[0].indexOf('\n') + 1
  const eol = block[0].includes('\r\n') ? '\r\n' : '\n'
  let yaml = block[1] ?? ''
  const map = parseDocument(yaml).contents
  const pairs = isMap(map) ? map.items : []
  let added = ''
  const edits: { from: number; to: number; text: string }[] = []

  for (const [key, value] of [['id', id], ['title', title]] as const) {
    const pair = pairs.find((item) => isScalar(item.key) && item.key.value === key)
    if (!pair) {
      added += `${key}: ${scalar(value)}${eol}`
      continue
    }
    if (isScalar(pair.value) && pair.value.value === value) continue
    const range = isNode(pair.value) ? pair.value.range : null
    if (!range) continue
    const [from, to] = range
    const space = yaml[from - 1] === ':' ? ' ' : ''
    // A block scalar includes its last line break.
    const end = yaml.slice(from, to).endsWith('\n') ? eol : ''
    edits.push({ from, to, text: space + scalar(value) + end })
  }

  for (const edit of edits.sort((a, b) => b.from - a.from)) {
    yaml = yaml.slice(0, edit.from) + edit.text + yaml.slice(edit.to)
  }
  return text.slice(0, start) + added + yaml + text.slice(start + (block[1] ?? '').length)
}

/** A string as a YAML value on one line, quoted if necessary. */
function scalar(value: string): string {
  return stringify({ v: value }, { lineWidth: 0 }).slice('v: '.length).trimEnd()
}
