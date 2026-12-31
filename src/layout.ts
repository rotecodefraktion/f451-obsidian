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

/** Folder per space id. */
export function spaceFolders(syncFolder: string, spaces: { id: string; name: string }[]): Map<string, string> {
  const taken = new Set<string>()
  return new Map(
    [...spaces].sort(byId).map((space) => [space.id, join(syncFolder, freeName(fileName(space.name), taken))]),
  )
}

/** Where the images of a page lie. Ids may contain `/` and `:` (`path:space/a/index.md`). */
export function mediaFolder(spaceFolder: string, pageId: string): string {
  const name = pageId.replace(/[^\p{L}\p{N}._-]/gu, '_').replace(/^\.+/, '_')
  return `${spaceFolder}/${MEDIA}/${name}`
}

/** Vault path per page id. The order of the list does not matter. */
export function layout(spaceFolder: string, pages: PageInfo[]): Map<string, string> {
  const paths = new Map<string, string>()
  const ids = new Set(pages.map((page) => page.id))
  const root = pages.find((page) => page.path === 'index.md')

  const childrenOf = new Map<string | null, PageInfo[]>()
  for (const page of [...pages].sort(byId)) {
    if (page === root) continue
    // Pages below the root page and pages without a known parent share the space's folder.
    const known = page.parentId !== null && page.parentId !== root?.id && ids.has(page.parentId)
    const parent = known ? page.parentId : null
    childrenOf.set(parent, [...(childrenOf.get(parent) ?? []), page])
  }

  const place = (parent: string | null, folder: string, taken: Set<string>): void => {
    for (const page of childrenOf.get(parent) ?? []) {
      const path = `${folder}/${freeName(fileName(page.title), taken)}`
      paths.set(page.id, `${path}.md`)
      place(page.id, path, new Set())
    }
  }
  if (root) paths.set(root.id, `${spaceFolder}.md`)
  place(null, spaceFolder, new Set([MEDIA]))
  return paths
}
