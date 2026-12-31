/**
 * Translates links and images between f451's form (`[[page-id]]`, `_media/x.png`) and the
 * vault's form (`[[vault path|label]]`, relative paths). Only the links themselves are
 * replaced; everything else stays byte for byte. What cannot be resolved stays as it is.
 */

import { fromMarkdown } from 'mdast-util-from-markdown'
import { frontmatterFromMarkdown } from 'mdast-util-frontmatter'
import { gfmFromMarkdown } from 'mdast-util-gfm'
import { frontmatter } from 'micromark-extension-frontmatter'
import { gfm } from 'micromark-extension-gfm'
import { basename, dirname } from './layout'

export interface ConvertContext {
  /** Vault path of the note. */
  notePath: string
  /** Folder in the vault with the page's images. */
  mediaFolder: string
  /** Vault path of a page's note, `null` if there is no such page. */
  pathOf(pageId: string): string | null
  /** The page a vault path belongs to. */
  pageAt(path: string): string | null
  titleOf(pageId: string): string | null
  /** The file a link in this note leads to, as Obsidian resolves it. */
  resolve(linkPath: string): string | null
  /** Name in `_media/` of a vault file that was uploaded for this page. */
  uploadName(path: string): string | null
}

interface Node {
  type: string
  url?: string
  depth?: number
  value?: string
  children?: Node[]
  position?: { start: { offset?: number }; end: { offset?: number } }
}

interface Range {
  start: number
  end: number
}

interface Wikilink extends Range {
  /** In a table cell `|` must be written as `\|`. */
  inTable: boolean
}

interface Found {
  wikilinks: Wikilink[]
  /** Destinations of links, images and definitions; `url` is without Markdown escapes. */
  urls: (Range & { url: string })[]
}

const VERBATIM = new Set(['yaml', 'code', 'inlineCode', 'html'])
const EXTERNAL = /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i

export function toVault(markdown: string, ctx: ConvertContext): string {
  return convert(
    markdown,
    (link, inTable) => wikilinkToVault(link, inTable, ctx),
    (raw, url) => urlToVault(raw, url, ctx),
  )
}

export function toF451(markdown: string, ctx: ConvertContext): string {
  return convert(
    markdown,
    (link, inTable) => wikilinkToF451(link, inTable, ctx),
    (raw, url) => urlToF451(raw, url, ctx),
  )
}

/**
 * Repairs links after notes have moved: `movedTo` gives the new path for an old one. Also
 * the relative paths of the page's own images, in case the note itself has moved.
 */
export function relink(markdown: string, ctx: ConvertContext, movedTo: (path: string) => string | null): string {
  return convert(
    markdown,
    (link) => {
      const { embed, path } = parseWikilink(link)
      const target = path === '' ? null : (movedTo(`${path}.md`) ?? movedTo(path))
      const start = embed ? 3 : 2
      return target === null ? link : link.slice(0, start) + target.replace(/\.md$/, '') + link.slice(start + path.length)
    },
    (raw) => {
      const own = ownMedia(raw, ctx)
      return own === null ? raw : urlToVault(own, own, ctx)
    },
  )
}

/** Vault files the note embeds or links that are neither notes nor the page's own images. */
export function localFiles(markdown: string, ctx: ConvertContext): string[] {
  const { wikilinks, urls } = find(markdown)
  const files = new Set<string>()
  const add = (file: string | null): void => {
    if (file !== null && !/\.md$/i.test(file) && !file.startsWith(`${ctx.mediaFolder}/`)) files.add(file)
  }
  for (const { start, end } of wikilinks) {
    const { path } = parseWikilink(markdown.slice(start, end))
    if (path !== '' && ctx.pathOf(path) === null && pageOf(path, ctx) === null) add(ctx.resolve(path))
  }
  for (const { url } of urls) {
    if (!EXTERNAL.test(url) && ownMedia(url, ctx) === null) add(ctx.resolve(linkedPath(url)))
  }
  return [...files]
}

/** Names of the `_media/` files a page in f451's form refers to. */
export function mediaNames(markdown: string): string[] {
  const names = find(markdown).urls.map(({ url }) => mediaName(url))
  return [...new Set(names.filter((name): name is string => name !== null))]
}

/** Text of the first `# heading`. */
export function firstHeading(markdown: string): string | null {
  const heading = parse(markdown).children?.find((node) => node.type === 'heading' && node.depth === 1)
  const text = (node: Node): string => node.value ?? (node.children ?? []).map(text).join('')
  return (heading && text(heading).trim()) || null
}

// --- Finding links -------------------------------------------------------------------

function parse(markdown: string): Node {
  return fromMarkdown(markdown, {
    extensions: [gfm(), frontmatter(['yaml'])],
    mdastExtensions: [gfmFromMarkdown(), frontmatterFromMarkdown(['yaml'])],
  }) as Node
}

function find(markdown: string): Found {
  const found: Found = { wikilinks: [], urls: [] }
  // Parsing is slow; most notes without links need none.
  if (!/\[\[|\]\(|\]:/.test(markdown)) return found

  const closed: Range[] = []
  const cells: Range[] = []
  const visit = (node: Node): void => {
    const start = node.position?.start.offset
    const end = node.position?.end.offset
    if (start === undefined || end === undefined) return
    if (VERBATIM.has(node.type)) closed.push({ start, end })
    if (node.type === 'tableCell') cells.push({ start, end })
    if (node.type === 'link' || node.type === 'image' || node.type === 'definition') {
      const range = destination(markdown, node, start, end)
      if (range) {
        closed.push(range)
        found.urls.push({ ...range, url: node.url ?? '' })
      }
    }
    node.children?.forEach(visit)
  }
  visit(parse(markdown))

  const pattern = /!?\[\[(?:(?!\[\[|\]\])[^\n])+\]\]/g
  for (let match = pattern.exec(markdown); match; match = pattern.exec(markdown)) {
    let start = match.index
    const end = start + match[0].length
    if (isEscaped(markdown, start)) {
      // `\![[x]]` is a link after a `!`, `\[[x]]` is no link.
      if (match[0][0] !== '!') continue
      start++
    }
    if (closed.some((range) => range.start < end && start < range.end)) {
      pattern.lastIndex = match.index + 2
      continue
    }
    const inTable = cells.some((cell) => cell.start <= start && end <= cell.end)
    found.wikilinks.push({ start, end, inTable })
  }
  return found
}

function isEscaped(text: string, at: number): boolean {
  let backslashes = 0
  while (text[at - 1 - backslashes] === '\\') backslashes++
  return backslashes % 2 === 1
}

/** Where the destination of a link stands in the source, without `<` and `>`. `null` for
 *  autolinks and for anything that is not certain. */
function destination(source: string, node: Node, from: number, to: number): Range | null {
  let start: number
  if (node.type === 'definition') {
    const label = /^\[(?:[^\]\\]|\\[\s\S])*\]:/.exec(source.slice(from, to))
    if (!label) return null
    start = from + label[0].length
  } else {
    const lastChild = node.children?.[node.children.length - 1]
    const bracket =
      node.type === 'image'
        ? source.lastIndexOf('](', to - 1)
        : source.indexOf('](', lastChild?.position?.end.offset ?? from)
    if (bracket < from || bracket >= to) return null
    start = bracket + 2
  }
  while (start < to && /\s/.test(source[start]!)) start++

  let end = start
  if (source[start] === '<') {
    start++
    end = source.indexOf('>', start)
  } else {
    for (let depth = 0; end < to; end++) {
      const char = source[end]!
      if (/\s/.test(char)) break
      if (char === '\\') end++
      else if (char === '(') depth++
      else if (char === ')' && --depth < 0) break
    }
  }
  if (end < start || end > to) return null
  const url = source.slice(start, end).replace(/\\([!-/:-@[-`{-~])/g, '$1')
  return url === node.url ? { start, end } : null
}

function convert(
  markdown: string,
  wikilink: (link: string, inTable: boolean) => string,
  destinationOf: (raw: string, url: string) => string,
): string {
  const { wikilinks, urls } = find(markdown)
  const edits = [
    ...wikilinks.map(({ start, end, inTable }) => ({
      start,
      end,
      text: wikilink(markdown.slice(start, end), inTable),
    })),
    ...urls.map(({ start, end, url }) => ({ start, end, text: destinationOf(markdown.slice(start, end), url) })),
  ].sort((a, b) => a.start - b.start)

  let result = ''
  let done = 0
  for (const edit of edits) {
    result += markdown.slice(done, edit.start) + edit.text
    done = edit.end
  }
  return result + markdown.slice(done)
}

// --- Wikilinks -----------------------------------------------------------------------

interface WikilinkParts {
  embed: boolean
  path: string
  section: string | null
  /** `|`, `\|` or empty. */
  divider: string
  label: string | undefined
}

function parseWikilink(link: string): WikilinkParts {
  const embed = link.startsWith('!')
  const [, target = '', divider = '', label] = /^(.*?)(?:(\\?\|)(.*))?$/.exec(link.slice(embed ? 3 : 2, -2)) ?? []
  const hash = target.indexOf('#')
  return {
    embed,
    path: hash < 0 ? target : target.slice(0, hash),
    section: hash < 0 ? null : target.slice(hash + 1),
    divider,
    label,
  }
}

function wikilinkToVault(link: string, inTable: boolean, ctx: ConvertContext): string {
  const { path: id, section, divider, label } = parseWikilink(link)
  const path = ctx.pathOf(id)
  // These characters would change how the text around the link is read.
  if (path === null || /[`<>\\]/.test(path)) return link
  const target = path.replace(/\.md$/, '') + (section === null ? '' : `#${section}`)
  const result = `[[${target}${divider || bar(inTable)}${label ?? id}]]`
  // Only translate what comes back unchanged, for example not `[[id#Not a slug]]`.
  return wikilinkToF451(result, inTable, ctx) === link ? result : link
}

function wikilinkToF451(link: string, inTable: boolean, ctx: ConvertContext): string {
  const { embed, path, section, divider, label } = parseWikilink(link)
  // A heading in the same note, or a page id that was never translated.
  if (path === '' || ctx.pathOf(path) !== null) return link

  const id = pageOf(path, ctx)
  if (id !== null) {
    const slug = section === null ? '' : slugOf(section)
    const text = label ?? (ctx.titleOf(id) ?? basename(path)).replace(/[[\]|]/g, ' ')
    return `[[${id}${slug === '' ? '' : `#${slug}`}${text === id ? '' : (divider || bar(inTable)) + text}]]`
  }

  const file = ctx.resolve(path)
  const name = file === null ? null : nameInMedia(file, ctx)
  if (name === null) return link
  const url = `_media/${encodePath(name)}`
  if (!embed) return `[${label ?? basename(path)}](${url})`
  const isSize = label !== undefined && /^\d+(?:x\d+)?$/.test(label)
  return `![${isSize ? divider : ''}${label ?? ''}](${url})`
}

function bar(inTable: boolean): string {
  return inTable ? '\\|' : '|'
}

/** The page a link in the vault leads to. */
function pageOf(linkPath: string, ctx: ConvertContext): string | null {
  const path = linkPath.trim().replace(/^\//, '')
  const id = ctx.pageAt(`${path}.md`) ?? ctx.pageAt(path)
  if (id !== null) return id
  const file = ctx.resolve(path)
  return file === null ? null : ctx.pageAt(file)
}

/** f451's anchor for a heading; the same rule as `slugify` there. */
function slugOf(section: string): string {
  const heading = section.slice(section.lastIndexOf('#') + 1)
  // f451 has no counterpart to Obsidian's block references.
  if (heading.startsWith('^')) return ''
  return heading
    .toLowerCase()
    .trim()
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .replace(/\s/g, '-')
}

// --- Images and other files ---------------------------------------------------------

function urlToVault(raw: string, url: string, ctx: ConvertContext): string {
  if (!raw.startsWith('_media/') || mediaName(url) === null) return raw
  const result = `${encodePath(relative(dirname(ctx.notePath), ctx.mediaFolder))}/${raw.slice('_media/'.length)}`
  return ownMedia(result, ctx) === raw ? result : raw
}

function urlToF451(raw: string, url: string, ctx: ConvertContext): string {
  if (EXTERNAL.test(raw)) return raw
  const own = ownMedia(raw, ctx)
  if (own !== null) return own
  const file = ctx.resolve(linkedPath(url))
  const name = file === null ? null : nameInMedia(file, ctx)
  return name === null ? raw : `_media/${encodePath(name)}`
}

/** `_media/…` for a link into the page's own media folder. Only looks at the end of the
 *  path, so that it also works after the note was moved. */
function ownMedia(raw: string, ctx: ConvertContext): string | null {
  const folder = `_media/${encodePath(basename(ctx.mediaFolder))}/`
  const at = raw.lastIndexOf(folder)
  if (at < 0 || (at > 0 && raw[at - 1] !== '/')) return null
  return `_media/${raw.slice(at + folder.length)}`
}

function nameInMedia(file: string, ctx: ConvertContext): string | null {
  const folder = `${ctx.mediaFolder}/`
  return file.startsWith(folder) ? file.slice(folder.length) : ctx.uploadName(file)
}

/** Decoded name below `_media/`; `null` for other links and names that would leave it. */
function mediaName(url: string): string | null {
  if (!url.startsWith('_media/')) return null
  const name = linkedPath(url.slice('_media/'.length))
  const safe = !/[\\:]/.test(name) && name.split('/').every((part) => part !== '' && part !== '.' && part !== '..')
  return safe ? name : null
}

/** The path a URL names, without `?query` and `#section`, decoded. */
function linkedPath(url: string): string {
  const path = url.replace(/[?#].*$/s, '')
  try {
    return decodeURIComponent(path)
  } catch {
    return path
  }
}

/** Encodes only what Markdown or a URL would misread, as Obsidian does. */
function encodePath(path: string): string {
  return path.replace(
    /[ %()<>#?\\`]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`,
  )
}

function relative(fromFolder: string, to: string): string {
  const from = fromFolder === '' ? [] : fromFolder.split('/')
  const target = to.split('/')
  let common = 0
  while (common < from.length && from[common] === target[common]) common++
  return [...from.slice(common).map(() => '..'), ...target.slice(common)].join('/')
}
