import type { PageInfo } from './api'

/** Folder for the images, directly below the space's folder. */
export const MEDIA = '_media'
const MAX_NAME = 200

export function join(folder: string, name: string): string {
  return folder === '' ? name : `${folder}/${name}`
}

export function dirname(path: string): string {
  return path.slice(0, Math.max(path.lastIndexOf('/'), 0))
}

export function basename(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1)
}

/** A title as file name, without extension. */
export function fileName(title: string): string {
  const name = title
    .normalize('NFC')
    // Forbidden by Obsidian or Windows; a backtick would start inline code in a link.
    .replace(/[/\\:*?"<>|#^[\]`\u0000-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/^[. ]+/, '')
  // Windows drops dots and spaces at the end.
  const short = [...name].slice(0, MAX_NAME).join('').replace(/[. ]+$/, '')
  return short === '' ? 'Untitled' : short
}

/** The first free name among siblings; upper and lower case count as equal. */
function freeName(name: string, taken: Set<string>): string {
  let free = name
  for (let n = 2; taken.has(free.toLowerCase()); n++) free = `${name} (${n})`
  taken.add(free.toLowerCase())
  return free
}

const byId = (a: { id: string }, b: { id: string }): number => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)

/** Is `path` below `folder`? */
export function isInside(path: string, folder: string): boolean {
  return path.startsWith(`${folder}/`)
}

/** The folder with the subpages of the note at `path`. */
export function folderOf(path: string): string {
  return path.replace(/\.md$/i, '')
}

/** Where the images of a page lie. Ids may contain `/` and `:` (`path:space/a/index.md`). */
export function mediaFolder(folder: string, pageId: string): string {
  const name = pageId.replace(/[^\p{L}\p{N}._-]/gu, '_').replace(/^\.+/, '_')
  return `${folder}/${MEDIA}/${name}`
}

/**
 * Vault path per page id. Pages whose parent is not in the list lie directly in `folder`.
 * `folders` has the pages that stand for a folder of the vault: the folder keeps its name and
 * place, whatever the title of its page. The order of the list does not matter.
 */
export function layout(folder: string, pages: PageInfo[], folders = new Map<string, string>()): Map<string, string> {
  const paths = new Map<string, string>()
  const ids = new Set(pages.map((page) => page.id))
  const childrenOf = new Map<string | null, PageInfo[]>()
  for (const page of [...pages].sort(byId)) {
    const parent = page.parentId !== null && ids.has(page.parentId) ? page.parentId : null
    childrenOf.set(parent, [...(childrenOf.get(parent) ?? []), page])
  }
  const fixedIn = (parent: string): string[] =>
    [...folders.values()].filter((path) => dirname(path) === parent).map((path) => basename(folderOf(path)).toLowerCase())

  const place = (parent: string | null, into: string, reserved: string[]): void => {
    const taken = new Set([...reserved, ...fixedIn(into)])
    for (const page of childrenOf.get(parent) ?? []) {
      const path = folders.get(page.id) ?? `${into}/${freeName(fileName(page.title), taken)}.md`
      paths.set(page.id, path)
      place(page.id, folderOf(path), [])
    }
  }
  place(null, folder, [MEDIA])
  return paths
}
