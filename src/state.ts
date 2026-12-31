/** What the plugin remembers between two syncs. Loss of the file is harmless: pages are
 *  matched by the `id` in their frontmatter, and differing texts become conflicts. */

export interface PageState {
  spaceId: string
  title: string
  /** Where the note is. */
  path: string
  /** Where the plugin put it last; differs from `path` once the user has moved it. Empty for a
   *  new page just published. */
  placedAt: string
  /** Blob SHA of the version on `main` last synced; `null` for a new page not yet released. */
  baseSha: string | null
  /** Blob SHA of the note in f451's form at that time. */
  localSha: string
  /** The draft the plugin has made and whose review is open. */
  pushed?: {
    localSha: string
    draftSha: string
    /** The page was to be published directly, but f451 has refused. */
    publish?: boolean
  }
  /** The page stands for a folder and has no note; `path` is where its note would be. */
  isFolder?: boolean
  deletionRequested?: boolean
  /** The user keeps one side only; the page is no longer synced. */
  ignored?: boolean
  /** Files uploaded for this page: vault path → name in `_media/` and SHA of the content. */
  uploads?: Record<string, { name: string; sha: string }>
}

export interface SyncState {
  version: 1
  /** f451 address the state belongs to; another address starts with an empty state. */
  server: string
  pages: Record<string, PageState>
}

export function emptyState(server: string): SyncState {
  return { version: 1, server, pages: {} }
}

/** Reads a stored state; anything unusable or from another server yields an empty one. */
export function parseState(text: string | null, server: string): SyncState {
  if (text === null) return emptyState(server)
  try {
    const data = JSON.parse(text) as Partial<SyncState> | null
    if (data?.version === 1 && data.server === server && typeof data.pages === 'object' && data.pages) {
      return data as SyncState
    }
  } catch {
    // Damaged file: start again.
  }
  return emptyState(server)
}
