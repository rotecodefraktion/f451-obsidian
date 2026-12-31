/**
 * The seams between the sync core and Obsidian. The core (`api.ts`, `convert.ts`,
 * `layout.ts`, `plan.ts`, `state.ts`, `sync.ts`) imports nothing from `obsidian`,
 * so it is tested without it; `src/obsidian/` implements these interfaces.
 */

export interface HttpRequest {
  url: string
  method: 'GET' | 'POST' | 'PUT' | 'DELETE'
  headers: Record<string, string>
  body?: string | ArrayBuffer
}

export interface HttpResponse {
  status: number
  /** Header names in lower case. */
  headers: Record<string, string>
  text: string
  bytes: ArrayBuffer
}

/** Never rejects because of a status; rejects if the server cannot be reached. */
export type Http = (request: HttpRequest) => Promise<HttpResponse>

/** All paths are vault paths with `/`, without a leading slash. */
export interface VaultPort {
  /** Every Markdown file below `folder`. */
  listNotes(folder: string): Promise<string[]>
  exists(path: string): Promise<boolean>
  read(path: string): Promise<string>
  readBytes(path: string): Promise<ArrayBuffer>
  /** Creates the file and missing folders. Rejects if it exists. */
  create(path: string, text: string): Promise<void>
  /** Writes `text` only if the file still holds `expected`; else resolves to `false`. */
  replace(path: string, expected: string, text: string): Promise<boolean>
  /** Creates or overwrites. */
  writeBytes(path: string, bytes: ArrayBuffer): Promise<void>
  /** Moves the file, creates missing folders and lets Obsidian update links to it. */
  move(from: string, to: string): Promise<void>
  /** Moves the file to the trash the user has chosen in Obsidian. */
  trash(path: string): Promise<void>
  /** The file a link in the note `from` leads to, as Obsidian resolves it. Takes the
   *  link path without `#section` and `|label`; `null` if there is none. */
  resolveLink(linkPath: string, from: string): string | null
}

export interface Conflict {
  pageId: string
  title: string
  path: string
  /** `both`: changed on both sides. `draft`: the plugin's draft was changed in f451.
   *  `discarded`: the review was discarded in f451. */
  kind: 'both' | 'draft' | 'discarded'
  /** Both in the vault's form. */
  vaultText: string
  f451Text: string
}

export type ConflictChoice = 'vault' | 'f451' | 'skip'

export interface Deletion {
  pageId: string
  title: string
  path: string
  /** Where the page is gone. */
  missingIn: 'vault' | 'f451'
}

/** `delete`: delete on the other side, too. `restore`: load it from f451 again (only if
 *  missing in the vault). `keep`: keep what is left and stop syncing the page. */
export type DeletionChoice = 'delete' | 'restore' | 'keep' | 'skip'

/** What a sync is about to create in f451 for one folder pair. */
export interface NewPages {
  folder: string
  /** Where the pages go, for reading. */
  target: string
  /** Vault paths of the notes. */
  notes: string[]
  /** Folders that get a page of their own. */
  folders: string[]
  publish: boolean
}

export interface Dialogs {
  /** `false`: create nothing for now. */
  newPages(items: NewPages[]): Promise<boolean>
  /** Missing answers count as `skip`. */
  conflicts(items: Conflict[]): Promise<Map<string, ConflictChoice>>
  deletions(items: Deletion[]): Promise<Map<string, DeletionChoice>>
}

/** A folder of the vault and the place in f451 whose subpages are its notes. */
export interface FolderPair {
  folder: string
  spaceId: string
  /** `new`: a page named like the folder at the top of the space, created if it is missing.
   *  `space`: the top of the space. `page`: the page `pageId`. */
  target: 'new' | 'space' | 'page'
  pageId?: string
  /** Publish changes at once instead of leaving a review open. */
  publish: boolean
}

export interface SyncOptions {
  pairs: FolderPair[]
  direction: 'both' | 'pull' | 'push'
  conflicts: 'ask' | 'vault' | 'f451'
  /** `null` in an automatic sync: what needs a decision is only counted. */
  dialogs: Dialogs | null
  onProgress: (text: string) => void
  /** Stores the state, so that little is lost if Obsidian is closed during a long sync. */
  saveState: () => Promise<void>
}

export interface SyncProblem {
  /** Note path or page title. */
  where: string
  message: string
}

export interface SyncResult {
  pulled: number
  /** Drafts created or updated. */
  pushed: number
  /** Those of them that were published directly. */
  published: number
  deleted: number
  /** Conflicts and deletions that still need a decision. */
  waiting: number
  problems: SyncProblem[]
}
