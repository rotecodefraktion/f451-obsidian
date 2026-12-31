import { F451Error, UPLOAD_TYPES, type F451Client, type PageInfo, type PageText } from './api'
import { firstHeading, localFiles, mediaNames, relink, toF451, toVault, type ConvertContext } from './convert'
import { readFrontmatter, withIdAndTitle } from './frontmatter'
import { gitBlobSha } from './git-sha'
import { basename, dirname, layout, MEDIA, mediaFolder, spaceFolders } from './layout'
import { plan } from './plan'
import type {
  Conflict,
  ConflictChoice,
  Deletion,
  DeletionChoice,
  SyncOptions,
  SyncProblem,
  SyncResult,
  VaultPort,
} from './ports'
import type { PageState, SyncState } from './state'

const PARALLEL = 4
const NO_WRITE = 'You may not write in this space.'

interface Space {
  id: string
  canWrite: boolean
  folder: string
  /** Pages with an open deletion review; `null` if unknown. */
  deletions: Set<string> | null
}

interface Page extends PageInfo {
  spaceId: string
}

interface Note {
  path: string
  text: string
  /** `id` in the frontmatter. */
  id?: string
}

interface OpenConflict {
  pageId: string
  kind: Conflict['kind']
  note: Note
  /** The version on `main`, or the draft if `kind` is `draft`. */
  f451: PageText
}

/**
 * Syncs the chosen spaces. Changes `state` step by step, so that it is correct even if the
 * sync aborts; the caller saves it in any case. Rejects only if the token is refused, the
 * server cannot be reached or the list of spaces cannot be loaded.
 */
export function syncVault(
  client: F451Client,
  vault: VaultPort,
  state: SyncState,
  options: SyncOptions,
): Promise<SyncResult> {
  return new Sync(client, vault, state, options).run()
}

class Sync {
  private readonly result: SyncResult = { pulled: 0, pushed: 0, deleted: 0, waiting: 0, problems: [] }
  private readonly syncFolder: string
  private readonly mayPull: boolean
  private readonly mayPush: boolean

  /** Only spaces whose pages could be loaded; everything else is left alone. */
  private readonly spaces = new Map<string, Space>()
  private readonly pages = new Map<string, Page>()
  /** Vault path per page as f451's titles have it. */
  private readonly layout = new Map<string, string>()

  /** Notes that belong to a page, by page id. */
  private notes = new Map<string, Note>()
  private newNotes: Note[] = []
  private scanProblems: SyncProblem[] = []
  /** Where notes were at the last sync, if they have moved since; page id per path. */
  private readonly movedFrom = new Map<string, string>()
  /** For links: page id per path, `null` for a note without a page. */
  private readonly idByPath = new Map<string, string | null>()

  private readonly toPush: string[] = []
  private readonly conflicts: OpenConflict[] = []
  private readonly deletions: Deletion[] = []

  constructor(
    private readonly client: F451Client,
    private readonly vault: VaultPort,
    private readonly state: SyncState,
    private readonly options: SyncOptions,
  ) {
    this.syncFolder = options.syncFolder.replace(/^\/+|\/+$/g, '')
    this.mayPull = options.direction !== 'push'
    this.mayPush = options.direction !== 'pull'
  }

  async run(): Promise<SyncResult> {
    this.options.onProgress('Loading the list of pages')
    await this.loadSpaces()

    this.options.onProgress('Reading the notes')
    await this.scan()
    // Obsidian may update links in other notes when a note moves, so read them again.
    if (this.mayPull && (await this.moveNotes())) await this.scan()
    this.result.problems.push(...this.scanProblems)
    this.mapPaths()
    if (this.movedFrom.size > 0) await this.repairLinks()

    // Before anything is pushed, so that notes can link to the new pages.
    if (this.mayPush) await this.createPages()

    const ids = new Set(this.pages.keys())
    for (const [id, entry] of Object.entries(this.state.pages)) if (this.spaces.has(entry.spaceId)) ids.add(id)
    let done = 0
    await inGroups([...ids], async (id) => {
      await this.guard(this.nameOf(id), () => this.syncPage(id))
      this.options.onProgress(`Comparing pages (${++done}/${ids.size})`)
    })

    for (const [index, id] of this.toPush.entries()) {
      this.options.onProgress(`Sending drafts (${index + 1}/${this.toPush.length})`)
      await this.guard(this.nameOf(id), () => this.push(id, this.notes.get(id)!))
    }

    await this.resolveConflicts()
    await this.resolveDeletions()
    return this.result
  }

  // --- Preparation -------------------------------------------------------------------

  private async loadSpaces(): Promise<void> {
    const listed = await this.client.spaces()
    const folders = spaceFolders(this.syncFolder, listed)

    for (const id of this.options.spaceIds) {
      const space = listed.find((item) => item.id === id)
      if (!space) {
        this.problem(id, 'The space is not in f451 or you have no access.')
        continue
      }
      await this.guard(space.name, async () => {
        // Before the pages: a deletion released in between must not look discarded.
        const deletions = await this.loadDeletions(id)
        const pages = await this.client.pages(id)
        const folder = folders.get(id)!
        this.spaces.set(id, { id, canWrite: space.canWrite, folder, deletions })
        for (const page of pages) {
          this.pages.set(page.id, { ...page, spaceId: id })
          const entry = this.state.pages[page.id]
          if (!entry) continue
          // A page that was gone from f451 is back.
          if (isForgotten(entry)) delete this.state.pages[page.id]
          else entry.spaceId = id
        }
        for (const [pageId, path] of layout(folder, pages)) this.layout.set(pageId, path)
      })
    }
  }

  private async loadDeletions(spaceId: string): Promise<Set<string> | null> {
    const requested = Object.values(this.state.pages).some(
      (entry) => entry.spaceId === spaceId && entry.deletionRequested,
    )
    if (!requested) return null
    try {
      const reviews = await this.client.reviews(spaceId)
      return new Set(reviews.filter((review) => review.isDeletion).map((review) => review.id))
    } catch (error) {
      if (isFatal(error)) throw error
      return null
    }
  }

  /** Reads all notes and assigns them to pages. */
  private async scan(): Promise<void> {
    this.notes = new Map()
    this.newNotes = []
    this.scanProblems = []

    const media = [...this.spaces.values()].map((space) => `${space.folder}/${MEDIA}/`)
    const paths = (await this.vault.listNotes(this.syncFolder))
      .filter((path) => !media.some((folder) => path.startsWith(folder)))
      .sort()
    const all: Note[] = []
    await inGroups(paths, async (path) => {
      try {
        const text = await this.vault.read(path)
        all.push({ path, text, id: readFrontmatter(text).id })
      } catch (error) {
        this.scanProblems.push({ where: path, message: messageOf(error) })
      }
    })
    all.sort((a, b) => (a.path < b.path ? -1 : 1))

    const byId = new Map<string, Note[]>()
    for (const note of all) if (note.id !== undefined) byId.set(note.id, [...(byId.get(note.id) ?? []), note])

    // Some pages have no `id` in f451, and a new page's note gets it last: go by the path.
    const remembered = new Map<string, string>()
    for (const [id, entry] of Object.entries(this.state.pages)) if (!entry.ignored) remembered.set(entry.path, id)
    for (const note of all) {
      if (note.id !== undefined) continue
      const id = remembered.get(note.path)
      if (id !== undefined && !byId.has(id)) byId.set(id, [note])
      else this.newNotes.push(note)
    }

    for (const [id, notes] of byId) {
      const at = (path: string | undefined): Note | undefined => notes.find((note) => note.path === path)
      const note = at(this.state.pages[id]?.path) ?? at(this.layout.get(id)) ?? notes[0]!
      this.notes.set(id, note)
      for (const other of notes) {
        if (other !== note) {
          this.scanProblems.push({ where: other.path, message: `This note has the same id as "${note.path}".` })
        }
      }
      this.remember(id, note)
    }
  }

  /** Updates or creates the state of a page whose note was found. */
  private remember(id: string, note: Note): void {
    const entry = this.state.pages[id]
    if (entry) {
      if (entry.path !== note.path) this.movedFrom.set(entry.path, id)
      entry.path = note.path
      return
    }
    const page = this.pages.get(id)
    if (page) {
      if (page.restricted) return
      // Empty SHAs count as changed on both sides; equal texts then just update the state.
      this.state.pages[id] = {
        spaceId: page.spaceId,
        title: page.title,
        path: note.path,
        placedAt: this.layout.get(id) ?? note.path,
        baseSha: '',
        localSha: '',
      }
    } else if (this.spaceOf(note.path)) {
      this.scanProblems.push({ where: note.path, message: `f451 has no page with the id "${id}" in this space.` })
    }
  }

  /** Follows renamed and moved pages, unless the user has moved the note. */
  private async moveNotes(): Promise<boolean> {
    let open: { id: string; entry: PageState; target: string }[] = []
    for (const id of this.notes.keys()) {
      const entry = this.state.pages[id]
      const target = this.layout.get(id)
      if (!entry || entry.ignored || target === undefined || this.pages.get(id)?.restricted) continue
      if (entry.baseSha === null) {
        // Released now: the user has chosen the place, so the note stays there.
        entry.placedAt = target
      } else if (entry.path === entry.placedAt && entry.path !== target) {
        open.push({ id, entry, target })
      }
    }

    let moved = false
    // A target may only become free by another move, so repeat as long as something moves.
    for (let progress = true; progress && open.length > 0; ) {
      progress = false
      const blocked: typeof open = []
      for (const item of open) {
        const { id, entry, target } = item
        const onlyCase = entry.path.toLowerCase() === target.toLowerCase()
        if (!onlyCase && (await this.vault.exists(target))) {
          blocked.push(item)
          continue
        }
        await this.guard(entry.path, async () => {
          await this.vault.move(entry.path, target)
          this.movedFrom.set(entry.path, id)
          entry.path = target
          entry.placedAt = target
          moved = progress = true
        })
      }
      open = blocked
    }
    for (const { entry, target } of open) {
      this.problem(entry.path, `The note cannot follow its page to "${target}": there is another file.`)
    }
    return moved
  }

  private mapPaths(): void {
    const add = (path: string, id: string | null): void => {
      if (!this.idByPath.has(path)) this.idByPath.set(path, id)
    }
    for (const note of this.newNotes) add(note.path, null)
    for (const [id, note] of this.notes) add(note.path, id)
    for (const [id, path] of this.layout) {
      if (!this.state.pages[id] && !this.pages.get(id)?.restricted) add(path, id)
    }
    // Links in notes may still lead to where a page was before.
    for (const [id, entry] of Object.entries(this.state.pages)) {
      add(entry.path, id)
      add(entry.placedAt, id)
    }
    for (const [path, id] of this.movedFrom) add(path, id)
  }

  /**
   * Obsidian updates links to a moved note only if the user has allowed it. The next sync
   * would no longer know the old path and send the broken link to f451.
   */
  private async repairLinks(): Promise<void> {
    const movedTo = (path: string): string | null => {
      const id = this.movedFrom.get(path)
      // Another note may be at the old path now.
      return id !== undefined && this.idByPath.get(path) === id ? (this.notes.get(id)?.path ?? null) : null
    }
    for (const [id, note] of this.notes) {
      const entry = this.state.pages[id]
      if (!entry || !this.spaces.has(entry.spaceId)) continue
      await this.guard(note.path, async () => {
        const text = relink(note.text, this.context(id, note.path), movedTo)
        if (text !== note.text && (await this.replaceNote(note, text))) note.text = text
      })
    }
  }

  private context(pageId: string, notePath: string): ConvertContext {
    const spaceId = this.pages.get(pageId)?.spaceId ?? this.state.pages[pageId]?.spaceId ?? ''
    return {
      notePath,
      mediaFolder: mediaFolder(this.spaces.get(spaceId)!.folder, pageId),
      pathOf: (id) => {
        const entry = this.state.pages[id]
        const planned = entry || this.pages.get(id)?.restricted ? undefined : this.layout.get(id)
        return this.notes.get(id)?.path ?? (entry && !entry.ignored ? entry.path : planned) ?? null
      },
      pageAt: (path) => this.idByPath.get(path) ?? null,
      titleOf: (id) => this.pages.get(id)?.title ?? this.state.pages[id]?.title ?? null,
      resolve: (linkPath) => this.vault.resolveLink(linkPath, notePath),
      uploadName: (path) => this.state.pages[pageId]?.uploads?.[path]?.name ?? null,
    }
  }

  // --- New notes ----------------------------------------------------------------------

  /** Creates the pages for new notes; their content follows with the other drafts. */
  private async createPages(): Promise<void> {
    const depth = (note: Note): number => note.path.split('/').length
    // Parents first.
    for (const note of [...this.newNotes].sort((a, b) => depth(a) - depth(b))) {
      const space = this.spaceOf(note.path)
      if (!space) continue
      await this.guard(note.path, async () => {
        if (!space.canWrite) throw new Error(NO_WRITE)
        const parentId = this.parentFor(note, space)
        if (parentId === null) throw new Error(`No page belongs to the folder "${dirname(note.path)}".`)
        const properties = readFrontmatter(note.text)
        if (!properties.valid) throw new Error('The properties of the note are not valid YAML.')
        const title = properties.title?.trim() || firstHeading(note.text) || basename(note.path).replace(/\.md$/i, '')

        const page = await this.client.createPage(space.id, parentId, title)
        this.state.pages[page.id] = {
          spaceId: space.id,
          title: readFrontmatter(page.content).title ?? title,
          path: note.path,
          placedAt: note.path,
          baseSha: null,
          localSha: '',
          pushed: { localSha: '', draftSha: page.baseSha },
        }
        this.notes.set(page.id, note)
        this.idByPath.set(note.path, page.id)
      })
    }
  }

  /** The page the note's folder belongs to; `null` if there is none, `undefined` for the top level
   *  of a space without a root page. */
  private parentFor(note: Note, space: Space): string | null | undefined {
    const folder = dirname(note.path)
    if (folder === space.folder && !this.hasRootPage(space)) return undefined
    const id = this.idByPath.get(`${folder}.md`)
    if (id === undefined || id === null) return null
    const entry = this.state.pages[id]
    if (entry?.ignored || entry?.deletionRequested) return null
    return (this.pages.get(id)?.spaceId ?? entry?.spaceId) === space.id ? id : null
  }

  private hasRootPage(space: Space): boolean {
    return [...this.pages.values()].some((page) => page.spaceId === space.id && page.path === 'index.md')
  }

  // --- One page -----------------------------------------------------------------------

  private async syncPage(id: string): Promise<void> {
    const page = this.pages.get(id)
    const note = this.notes.get(id)
    const entry = this.state.pages[id]
    if (entry?.ignored || page?.restricted) return
    if (!entry) {
      if (page && this.mayPull) await this.pull(page)
      return
    }

    if (entry.deletionRequested) {
      if (!page) return forget(entry)
      if (!this.mayPull || this.isDeletionOpen(page)) return
      // The deletion review was discarded.
      delete entry.deletionRequested
      if (!note) return this.pull(page)
    }

    if (!note) {
      const isOpenDraft = entry.baseSha === null && entry.pushed !== undefined
      if (page || isOpenDraft) this.askDeletion(id, 'vault')
      else forget(entry)
      return
    }

    if (page) entry.title = page.title
    const mainSha = page?.sha ?? null
    const noteSha = await this.noteSha(id, entry, note)
    const draft = entry.pushed ? await this.client.getDraft(id) : null
    const input = { entry, noteSha, mainSha, draftSha: draft?.baseSha ?? null }
    let action = plan(input)

    let main: PageText | undefined
    if (action === 'conflict-both' || action === 'conflict-discarded') {
      main = await this.client.raw(id)
      if (main.sha === noteSha) {
        entry.baseSha = main.sha
        entry.localSha = noteSha
        delete entry.pushed
        return
      }
      // The list may be older: the review was perhaps released just now.
      action = plan({ ...input, mainSha: main.sha })
    }

    switch (action) {
      case 'nothing':
      case 'wait':
        return
      case 'pull':
        if (this.mayPull && page) await this.pull(page, note, main)
        return
      case 'push':
      case 'update-draft':
        if (this.mayPush) this.toPush.push(id)
        return
      case 'gone':
        this.askDeletion(id, 'f451')
        return
      case 'conflict-draft': {
        const current = { text: draft!.content, sha: draft!.baseSha }
        if (current.sha !== noteSha) {
          this.conflicts.push({ pageId: id, kind: 'draft', note, f451: current })
        } else if (this.mayPush) {
          // Our own draft, saved by a sync that was interrupted: only the review is missing.
          entry.pushed!.draftSha = current.sha
          this.toPush.push(id)
        }
        return
      }
      case 'conflict-both':
        this.conflicts.push({ pageId: id, kind: 'both', note, f451: main! })
        return
      case 'conflict-discarded':
        this.conflicts.push({ pageId: id, kind: 'discarded', note, f451: main! })
    }
  }

  /** SHA of the note in f451's form. */
  private async noteSha(id: string, entry: PageState, note: Note): Promise<string> {
    // A file that has changed since its upload counts as not uploaded, and so the note as changed.
    for (const [path, upload] of Object.entries(entry.uploads ?? {})) {
      const isSame =
        (await this.vault.exists(path)) && (await gitBlobSha(await this.vault.readBytes(path))) === upload.sha
      if (!isSame) delete entry.uploads![path]
    }
    return gitBlobSha(toF451(note.text, this.context(id, note.path)))
  }

  /** Writes the version on `main` to the vault. */
  private async pull(page: Page, note?: Note, loaded?: PageText): Promise<void> {
    const old = this.state.pages[page.id]
    const target = this.layout.get(page.id)!
    const movedByUser = old !== undefined && old.path !== old.placedAt
    const path = note?.path ?? (movedByUser ? old.path : target)
    if (!note && (await this.vault.exists(path))) throw new Error(`There is already another file at "${path}".`)

    const main = loaded ?? (await this.client.raw(page.id))
    const context = this.context(page.id, path)
    const text = toVault(main.text, context)
    await this.loadMedia(page.id, main.text, context, old?.baseSha !== main.sha, 'main')

    if (!note) {
      await this.vault.create(path, text)
      this.result.pulled++
    } else if (text !== note.text) {
      if (!(await this.replaceNote(note, text))) return
      this.result.pulled++
    }
    const entry: PageState = {
      spaceId: page.spaceId,
      title: page.title,
      path,
      placedAt: path === target ? target : (old?.placedAt ?? target),
      baseSha: main.sha,
      localSha: '',
    }
    // First without the old uploads: the note now refers to the files in `_media/`.
    this.state.pages[page.id] = entry
    entry.localSha = await gitBlobSha(toF451(text, context))
  }

  private async replaceNote(note: Note, text: string): Promise<boolean> {
    const replaced = await this.vault.replace(note.path, note.text, text)
    if (!replaced) this.problem(note.path, 'The note was edited during the sync. The next sync will take care of it.')
    return replaced
  }

  private async loadMedia(
    id: string,
    markdown: string,
    context: ConvertContext,
    all: boolean,
    from: 'main' | 'draft',
  ): Promise<void> {
    for (const name of mediaNames(markdown)) {
      const path = `${context.mediaFolder}/${name}`
      await this.guard(path, async () => {
        if (!all && (await this.vault.exists(path))) return
        await this.vault.writeBytes(path, await this.client.media(id, name, from))
      })
    }
  }

  /** Saves the note as a draft and opens its review. */
  private async push(id: string, note: Note): Promise<void> {
    const entry = this.state.pages[id]!
    if (!this.spaces.get(entry.spaceId)!.canWrite) throw new Error(NO_WRITE)

    if (!entry.pushed) {
      if (await this.client.getDraft(id)) {
        throw new Error('The page already has a draft in f451. Release or discard it first.')
      }
      const draft = await this.client.createDraft(id)
      if (draft.baseSha !== entry.baseSha) {
        // Only remove the draft if nobody has written to it.
        if ((await this.client.raw(id)).sha === draft.baseSha) await this.client.deleteDraft(id)
        throw new Error('The page was changed in f451 during the sync. Please sync again.')
      }
      // With an empty `localSha` the next sync goes on here if this one is interrupted.
      entry.pushed = { localSha: '', draftSha: draft.baseSha }
    }

    // A page without `id` in its text gets another id in f451. `path:` ids are made up by
    // f451 for pages that never had one; those stay as they are.
    let text = note.text
    if (!id.startsWith('path:') && readFrontmatter(text).id !== id) text = withIdAndTitle(text, id, entry.title)
    const context = this.context(id, note.path)
    await this.upload(id, entry, localFiles(text, context))
    const content = toF451(text, context)
    const sha = await gitBlobSha(content)
    if (sha !== entry.pushed.draftSha) {
      entry.pushed = { localSha: '', draftSha: await this.client.saveDraft(id, content, entry.pushed.draftSha) }
    }

    try {
      await this.client.openReview(id)
    } catch (error) {
      const noChanges =
        error instanceof F451Error && error.status === 422 && Object.values(error.body).includes('no_changes')
      if (!noChanges) throw error
      // The note is again as it is on `main`.
      await this.client.deleteDraft(id)
      delete entry.pushed
      entry.localSha = sha
      return
    }
    entry.pushed.localSha = sha
    this.result.pushed++
    // If the note was edited meanwhile, the next sync adds the `id` to it.
    if (text !== note.text) await this.vault.replace(note.path, note.text, text)
  }

  private async upload(id: string, entry: PageState, files: string[]): Promise<void> {
    for (const path of files) {
      if (entry.uploads?.[path]) continue
      const extension = path.slice(path.lastIndexOf('.') + 1).toLowerCase()
      if (!(extension in UPLOAD_TYPES)) {
        this.problem(path, 'f451 does not take files of this type. The link stays as it is.')
        continue
      }
      const bytes = await this.vault.readBytes(path)
      try {
        const name = await this.client.uploadMedia(id, basename(path), bytes)
        entry.uploads = { ...entry.uploads, [path]: { name, sha: await gitBlobSha(bytes) } }
      } catch (error) {
        // f451 refuses this file; anything else fails the page, so that it is tried again.
        if (!(error instanceof F451Error && [413, 415, 422].includes(error.status))) throw error
        this.problem(path, error.message)
      }
    }
  }

  // --- Decisions ----------------------------------------------------------------------

  private async resolveConflicts(): Promise<void> {
    const { conflicts: preset, dialogs } = this.options
    // A discarded review is never reopened without asking.
    const isPreset = (conflict: OpenConflict): boolean =>
      preset === 'f451' || (preset === 'vault' && conflict.kind !== 'discarded')
    const questions = this.conflicts.filter((conflict) => !isPreset(conflict))
    const answers =
      dialogs && questions.length > 0
        ? await dialogs.conflicts(questions.map((conflict) => this.describe(conflict)))
        : new Map<string, ConflictChoice>()

    for (const conflict of this.conflicts) {
      const choice = isPreset(conflict) ? preset : answers.get(conflict.pageId)
      if (choice === 'vault' && this.mayPush) {
        await this.guard(this.nameOf(conflict.pageId), () => this.keepVault(conflict))
      } else if (choice === 'f451' && this.mayPull) {
        await this.guard(this.nameOf(conflict.pageId), () => this.takeF451(conflict))
      } else {
        this.result.waiting++
      }
    }
  }

  private describe({ pageId, kind, note, f451 }: OpenConflict): Conflict {
    return {
      pageId,
      title: this.nameOf(pageId),
      path: note.path,
      kind,
      vaultText: note.text,
      f451Text: toVault(f451.text, this.context(pageId, note.path)),
    }
  }

  private async keepVault({ pageId, kind, note, f451 }: OpenConflict): Promise<void> {
    const entry = this.state.pages[pageId]!
    if (kind === 'draft') {
      entry.pushed = { localSha: '', draftSha: f451.sha }
    } else {
      // The note replaces this version of `main` and stays "changed" until it is pushed.
      entry.baseSha = f451.sha
      entry.localSha = ''
      delete entry.pushed
      // The uploaded files are gone with the discarded draft.
      if (kind === 'discarded') delete entry.uploads
    }
    await this.push(pageId, note)
  }

  private async takeF451({ pageId, kind, note, f451 }: OpenConflict): Promise<void> {
    if (kind !== 'draft') return this.pull(this.pages.get(pageId)!, note, f451)

    const entry = this.state.pages[pageId]!
    const context = this.context(pageId, note.path)
    const text = toVault(f451.text, context)
    await this.loadMedia(pageId, f451.text, context, true, 'draft')
    if (!(await this.replaceNote(note, text))) return
    delete entry.uploads
    entry.pushed = { localSha: await gitBlobSha(toF451(text, context)), draftSha: f451.sha }
    this.result.pulled++
  }

  private askDeletion(id: string, missingIn: Deletion['missingIn']): void {
    this.deletions.push({ pageId: id, title: this.nameOf(id), path: this.state.pages[id]!.path, missingIn })
  }

  private async resolveDeletions(): Promise<void> {
    if (this.deletions.length === 0) return
    const { dialogs } = this.options
    const answers = dialogs ? await dialogs.deletions(this.deletions) : new Map<string, DeletionChoice>()

    // Drafts first, because an open draft blocks the deletion of its parent page; then
    // parents before their subpages, because f451 deletes the subpages along with them.
    const depth = (item: Deletion): number => this.pages.get(item.pageId)?.path.split('/').length ?? 0
    for (const item of [...this.deletions].sort((a, b) => depth(a) - depth(b))) {
      await this.guard(item.title, async () => {
        const done = await this.resolveDeletion(item, answers.get(item.pageId) ?? 'skip', answers)
        if (!done) this.result.waiting++
      })
    }
  }

  /** `false` if the deletion still needs a decision. */
  private async resolveDeletion(
    { pageId, path, missingIn }: Deletion,
    choice: DeletionChoice,
    answers: Map<string, DeletionChoice>,
  ): Promise<boolean> {
    const entry = this.state.pages[pageId]!
    if (choice === 'keep') {
      entry.ignored = true
      return true
    }
    if (choice === 'delete' && missingIn === 'f451' && this.mayPull) {
      await this.vault.trash(path)
      forget(entry)
      this.result.deleted++
      return true
    }
    if (choice === 'delete' && missingIn === 'vault' && this.mayPush) {
      await this.deleteInF451(pageId, entry, answers)
      this.result.deleted++
      return true
    }
    if (choice === 'restore' && missingIn === 'vault' && this.mayPull) {
      await this.restore(pageId, entry)
      return true
    }
    return false
  }

  private async deleteInF451(id: string, entry: PageState, answers: Map<string, DeletionChoice>): Promise<void> {
    // Part of the deletion review of a page above?
    if (this.ancestors(id).some((ancestor) => this.state.pages[ancestor]?.deletionRequested)) {
      entry.deletionRequested = true
      return
    }
    const kept = [...this.pages.keys()].find(
      (other) =>
        this.ancestors(other).includes(id) &&
        !this.state.pages[other]?.deletionRequested &&
        !(answers.get(other) === 'delete' && !this.notes.has(other)),
    )
    if (kept !== undefined) {
      throw new Error(`f451 would delete the subpage "${this.nameOf(kept)}", too. Delete or move it first.`)
    }
    try {
      const { review } = await this.client.deletePage(id)
      if (review) entry.deletionRequested = true
      else forget(entry)
    } catch (error) {
      if (!(error instanceof F451Error && error.status === 404)) throw error
      forget(entry)
    }
  }

  private async restore(id: string, entry: PageState): Promise<void> {
    const page = this.pages.get(id)
    if (page) return this.pull(page)

    // A new page that exists only as a draft.
    const draft = await this.client.getDraft(id)
    if (!draft) return forget(entry)
    const context = this.context(id, entry.path)
    const text = toVault(draft.content, context)
    await this.loadMedia(id, draft.content, context, false, 'draft')
    await this.vault.create(entry.path, text)
    delete entry.uploads
    entry.pushed = { localSha: await gitBlobSha(toF451(text, context)), draftSha: draft.baseSha }
    this.result.pulled++
  }

  // --- Helpers ------------------------------------------------------------------------

  /** Is there still a deletion review for the page or a page above it? */
  private isDeletionOpen(page: Page): boolean {
    const deletions = this.spaces.get(page.spaceId)?.deletions
    return !deletions || [page.id, ...this.ancestors(page.id)].some((id) => deletions.has(id))
  }

  private ancestors(id: string): string[] {
    const found: string[] = []
    let parent = this.pages.get(id)?.parentId
    while (parent && !found.includes(parent)) {
      found.push(parent)
      parent = this.pages.get(parent)?.parentId
    }
    return found
  }

  private spaceOf(path: string): Space | undefined {
    return [...this.spaces.values()].find((space) => path.startsWith(`${space.folder}/`))
  }

  private nameOf(id: string): string {
    return this.pages.get(id)?.title ?? this.state.pages[id]?.title ?? id
  }

  private problem(where: string, message: string): void {
    this.result.problems.push({ where, message })
  }

  /** Turns an error into a problem, unless every further request would fail, too. */
  private async guard(where: string, work: () => Promise<void>): Promise<void> {
    try {
      await work()
    } catch (error) {
      if (isFatal(error)) throw error
      this.problem(where, messageOf(error))
    }
  }
}

/** The page is gone on both sides. The entry stays, so that links to it in other notes
 *  still translate to its id and those notes do not count as changed. */
function forget(entry: PageState): void {
  entry.ignored = true
  entry.baseSha = null
  entry.localSha = ''
  delete entry.pushed
  delete entry.uploads
  delete entry.deletionRequested
}

function isForgotten(entry: PageState): boolean {
  return entry.ignored === true && entry.baseSha === null && entry.localSha === ''
}

function isFatal(error: unknown): boolean {
  return error instanceof F451Error && error.fatal
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Works through the items a few at a time. After an error the running group still ends,
 *  so that nothing changes the state after the sync has returned. */
async function inGroups<T>(items: T[], work: (item: T) => Promise<void>): Promise<void> {
  for (let i = 0; i < items.length; i += PARALLEL) {
    const results = await Promise.allSettled(items.slice(i, i + PARALLEL).map(work))
    const failed = results.find((result): result is PromiseRejectedResult => result.status === 'rejected')
    if (failed) throw failed.reason
  }
}
