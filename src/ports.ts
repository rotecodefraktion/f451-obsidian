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

export interface Dialogs {
  /** Missing answers count as `skip`. */
  conflicts(items: Conflict[]): Promise<Map<string, ConflictChoice>>
  deletions(items: Deletion[]): Promise<Map<string, DeletionChoice>>
}

export interface SyncOptions {
  syncFolder: string
  spaceIds: string[]
  direction: 'both' | 'pull' | 'push'
  conflicts: 'ask' | 'vault' | 'f451'
  /** `null` in an automatic sync: what needs a decision is only counted. */
  dialogs: Dialogs | null
  onProgress: (text: string) => void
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
  deleted: number
  /** Conflicts and deletions that still need a decision. */
  waiting: number
  problems: SyncProblem[]
}
