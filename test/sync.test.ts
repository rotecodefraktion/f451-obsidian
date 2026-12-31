import { beforeEach, describe, expect, it } from 'vitest'
import { F451Client } from '../src/api'
import type { Conflict, ConflictChoice, Deletion, DeletionChoice, FolderPair, NewPages, SyncOptions, SyncResult } from '../src/ports'
import { emptyState, type SyncState } from '../src/state'
import { syncVault } from '../src/sync'
import { answer, FakeF451 } from './fake-f451'
import { MemoryVault } from './memory-vault'

const ALPHA = 'Wiki/Docs/Alpha.md'
const BETA = 'Wiki/Docs/Alpha/Beta.md'

let f451: FakeF451
let vault: MemoryVault
let state: SyncState
/** What the dialogs were asked, and what they answer. */
let asked: { conflicts: Conflict[]; deletions: Deletion[]; newPages: NewPages[] }
let conflictChoice: ConflictChoice
let deletionChoice: DeletionChoice
let mayCreate: boolean
let pair: FolderPair

beforeEach(async () => {
  f451 = new FakeF451()
  f451.add('a', 'Alpha', 'root', 'See [[b]] and ![x](_media/x.png)\n')
  f451.add('b', 'Beta', 'a')
  f451.media.set('a/x.png', 'old image')
  vault = new MemoryVault()
  state = emptyState('https://wiki.test')
  conflictChoice = 'skip'
  deletionChoice = 'skip'
  mayCreate = true
  pair = { folder: 'Wiki/Docs', spaceId: 'docs', target: 'space', publish: false }
  await sync()
  f451.requests = []
})

function sync(change: Partial<SyncOptions> = {}): Promise<SyncResult> {
  asked = { conflicts: [], deletions: [], newPages: [] }
  const client = new F451Client({ baseUrl: 'https://wiki.test', token: 't', http: f451.http })
  return syncVault(client, vault, state, {
    pairs: [pair],
    direction: 'both',
    conflicts: 'ask',
    dialogs: {
      newPages: async (items) => {
        asked.newPages = items
        return mayCreate
      },
      conflicts: async (items) => {
        asked.conflicts = items
        return new Map(items.map((item) => [item.pageId, conflictChoice]))
      },
      deletions: async (items) => {
        asked.deletions = [...items]
        return new Map(items.map((item) => [item.pageId, deletionChoice]))
      },
    },
    onProgress: () => undefined,
    saveState: async () => undefined,
    ...change,
  })
}

const nothing: SyncResult = { pulled: 0, pushed: 0, published: 0, deleted: 0, waiting: 0, problems: [] }
const note = (path: string): string => vault.files.get(path)!
const editNote = (path: string, add = 'From the vault\n'): void => void vault.files.set(path, note(path) + add)
const editPage = (id: string, add = 'From f451\n'): void => void (f451.main.get(id)!.text += add)
const editDraft = (id: string, add = 'From f451\n'): void => void (f451.drafts.get(id)!.text += add)

describe('first sync', () => {
  it('writes all pages and images and then rests', async () => {
    expect([...vault.files.keys()].sort()).toEqual([
      ALPHA,
      BETA,
      'Wiki/Docs/_media/a/x.png',
    ])
    expect(note(ALPHA)).toContain('See [[Wiki/Docs/Alpha/Beta|b]] and ![x](_media/a/x.png)')
    expect(await sync()).toEqual(nothing)
    expect(f451.requests).toEqual(['GET /api/spaces?canWrite=true', 'GET /api/spaces/docs/pages'])
  })

  it('matches notes by their id if the state is lost', async () => {
    editNote(BETA)
    state = emptyState('https://wiki.test')
    expect(await sync()).toEqual({ ...nothing, waiting: 1 })
    expect(asked.conflicts.map((item) => [item.pageId, item.kind])).toEqual([['b', 'both']])
    expect(state.pages.a!.baseSha).toBe(state.pages.a!.localSha)
  })

  it('leaves spaces alone that were not chosen or cannot be loaded', async () => {
    expect(await sync({ pairs: [] })).toEqual(nothing)
    f451.intercept = (line) => (line.endsWith('/pages') ? answer(502, { error: 'Broken' }) : undefined)
    expect(await sync()).toEqual({ ...nothing, problems: [{ where: 'Docs', message: 'Broken' }] })
    f451.intercept = () => undefined
    f451.spaces = []
    expect((await sync()).problems).toHaveLength(1)
    expect(asked.deletions).toEqual([])
  })

  it('skips restricted pages', async () => {
    f451.add('secret', 'Secret', 'root').restricted = true
    f451.main.get('b')!.restricted = true
    expect(await sync()).toEqual(nothing)
    expect(vault.files.has(BETA)).toBe(true)
  })
})

describe('without a draft', () => {
  it('pulls what changed in f451, with its images', async () => {
    editPage('a')
    f451.media.set('a/x.png', 'new image')
    expect(await sync()).toEqual({ ...nothing, pulled: 1 })
    expect(note(ALPHA)).toContain('From f451')
    expect(note('Wiki/Docs/_media/a/x.png')).toBe('new image')
  })

  it('pushes what changed in the vault as a draft with a review', async () => {
    editNote(ALPHA)
    expect(await sync()).toEqual({ ...nothing, pushed: 1 })
    expect(f451.drafts.get('a')!.text).toBe(`${f451.main.get('a')!.text}From the vault\n`)
    expect([...f451.reviews]).toEqual(['a'])
  })

  it('leaves a page alone that already has a draft (D4)', async () => {
    f451.drafts.set('a', { ...f451.main.get('a')!, text: 'Somebody else' })
    editNote(ALPHA)
    const result = await sync()
    expect(result.pushed).toBe(0)
    expect(result.problems[0]).toMatchObject({ where: 'Alpha' })
    expect(f451.drafts.get('a')!.text).toBe('Somebody else')
    expect(state.pages.a!.pushed).toBeUndefined()
  })

  it('does not push over a version it has not seen', async () => {
    editNote(ALPHA)
    f451.intercept = (line) => {
      if (line === 'POST /api/pages/a/draft') editPage('a')
      return undefined
    }
    expect((await sync()).problems[0]!.message).toContain('sync again')
    expect(f451.drafts.size).toBe(0)
  })

  it('uploads embedded images', async () => {
    vault.files.set('Attachments/new.png', 'image')
    editNote(ALPHA, '![[new.png|300]]\n')
    await sync()
    expect(f451.media.get('a/new.png')).toBe('image')
    expect(f451.drafts.get('a')!.text).toContain('![|300](_media/new.png)')
    expect(await sync()).toEqual(nothing)

    vault.files.set('Attachments/new.png', 'changed')
    expect((await sync()).pushed).toBe(1)
    expect(f451.media.get('a/new.png')).toBe('changed')
  })

  describe('changed on both sides', () => {
    beforeEach(() => {
      editNote(BETA)
      editPage('b')
    })

    it('asks and shows both texts', async () => {
      expect(await sync()).toEqual({ ...nothing, waiting: 1 })
      expect(asked.conflicts).toEqual([
        expect.objectContaining({ pageId: 'b', title: 'Beta', path: BETA, kind: 'both', vaultText: note(BETA) }),
      ])
      expect(asked.conflicts[0]!.f451Text).toContain('From f451')
    })

    it('keeps the version of the vault', async () => {
      conflictChoice = 'vault'
      expect(await sync()).toEqual({ ...nothing, pushed: 1 })
      expect(f451.drafts.get('b')!.text).toContain('From the vault')
      expect(await sync()).toEqual(nothing)
    })

    it('takes the version of f451', async () => {
      conflictChoice = 'f451'
      expect(await sync()).toEqual({ ...nothing, pulled: 1 })
      expect(note(BETA)).toBe(f451.main.get('b')!.text)
      expect(await sync()).toEqual(nothing)
    })

    it('follows the setting without asking', async () => {
      expect(await sync({ conflicts: 'f451' })).toEqual({ ...nothing, pulled: 1 })
      expect(asked.conflicts).toEqual([])
    })

    it('only updates the state if the texts are equal', async () => {
      f451.main.get('b')!.text = note(BETA)
      expect(await sync()).toEqual(nothing)
      expect(asked.conflicts).toEqual([])
      expect(await sync()).toEqual(nothing)
    })
  })
})

describe('with a draft of the plugin', () => {
  beforeEach(async () => {
    editNote(BETA, 'First\n')
    await sync()
    f451.requests = []
  })

  it('waits while the review is open, even if main changes', async () => {
    expect(await sync()).toEqual(nothing)
    editPage('b')
    expect(await sync()).toEqual(nothing)
    expect(f451.writes()).toEqual([])
  })

  it('updates the draft', async () => {
    editNote(BETA, 'Second\n')
    expect(await sync()).toEqual({ ...nothing, pushed: 1 })
    expect(f451.drafts.get('b')!.text).toContain('First\nSecond\n')
  })

  it('waits if only the draft was changed in f451', async () => {
    editDraft('b')
    expect(await sync()).toEqual(nothing)
    expect(f451.writes()).toEqual([])
  })

  it('asks if draft and note were changed', async () => {
    editDraft('b')
    editNote(BETA, 'Second\n')
    expect(await sync()).toEqual({ ...nothing, waiting: 1 })
    expect(asked.conflicts[0]).toMatchObject({ kind: 'draft' })

    conflictChoice = 'f451'
    expect((await sync()).pulled).toBe(1)
    expect(note(BETA)).toBe(f451.drafts.get('b')!.text)
    expect(await sync()).toEqual(nothing)

    editDraft('b', 'Again\n')
    editNote(BETA, 'Third\n')
    conflictChoice = 'vault'
    expect((await sync()).pushed).toBe(1)
    expect(f451.drafts.get('b')!.text).toBe(note(BETA))
  })

  it('notices the release', async () => {
    f451.release('b')
    expect(await sync()).toEqual(nothing)
    expect(state.pages.b!.pushed).toBeUndefined()
    expect(state.pages.b!.baseSha).toBe(state.pages.b!.localSha)
    expect(await sync()).toEqual(nothing)
  })

  it('pulls what was changed in the review before the release', async () => {
    editDraft('b')
    f451.release('b')
    expect(await sync()).toEqual({ ...nothing, pulled: 1 })
    expect(note(BETA)).toContain('First\nFrom f451\n')
  })

  it('asks if the note was changed after the release', async () => {
    f451.release('b')
    editNote(BETA, 'Second\n')
    await sync()
    expect(asked.conflicts[0]).toMatchObject({ kind: 'both' })
  })

  it('does not take a release for a discarded review if the list is older', async () => {
    const pages = await f451.http({ method: 'GET', url: 'https://wiki.test/api/spaces/docs/pages', headers: {} })
    f451.release('b')
    f451.intercept = (line) => (line.endsWith('/docs/pages') ? pages : undefined)
    await sync()
    expect(asked.conflicts).toEqual([])
    expect(state.pages.b!.pushed).toBeUndefined()
  })

  it('asks after a discarded review and never reopens it by itself (D11)', async () => {
    f451.discard('b')
    expect(await sync({ conflicts: 'vault' })).toEqual({ ...nothing, waiting: 1 })
    expect(asked.conflicts[0]).toMatchObject({ kind: 'discarded' })
    expect(f451.drafts.size).toBe(0)

    conflictChoice = 'vault'
    expect((await sync()).pushed).toBe(1)
    expect([...f451.reviews]).toEqual(['b'])

    f451.discard('b')
    conflictChoice = 'f451'
    expect((await sync()).pulled).toBe(1)
    expect(note(BETA)).toBe(f451.main.get('b')!.text)
  })
})

describe('deletions (D6)', () => {
  it('asks before it deletes in f451 and then waits for the review', async () => {
    vault.files.delete(BETA)
    expect(await sync()).toEqual({ ...nothing, waiting: 1 })
    expect(asked.deletions).toEqual([{ pageId: 'b', title: 'Beta', path: BETA, missingIn: 'vault' }])
    expect(f451.writes()).toEqual([])

    deletionChoice = 'delete'
    expect(await sync()).toEqual({ ...nothing, deleted: 1 })
    expect([...f451.deletions]).toEqual(['b'])
    expect(await sync()).toEqual(nothing)

    f451.deletions.clear()
    f451.main.delete('b')
    expect(await sync()).toEqual(nothing)
    // The link to the deleted page in "Alpha" is no change.
    expect(await sync()).toEqual(nothing)
  })

  it('loads the page again if its deletion review was discarded', async () => {
    vault.files.delete(BETA)
    deletionChoice = 'delete'
    await sync()
    f451.deletions.clear()
    expect(await sync()).toEqual({ ...nothing, pulled: 1 })
    expect(vault.files.has(BETA)).toBe(true)
  })

  it('does not delete subpages whose notes still exist', async () => {
    vault.files.delete(ALPHA)
    deletionChoice = 'delete'
    expect((await sync()).problems[0]!.message).toContain('Beta')
    expect(f451.deletions.size).toBe(0)
  })

  it('deletes a page together with its subpages in one review', async () => {
    vault.files.delete(ALPHA)
    vault.files.delete(BETA)
    deletionChoice = 'delete'
    expect((await sync()).deleted).toBe(2)
    expect(f451.writes()).toEqual(['DELETE /api/pages/a'])
    expect(await sync()).toEqual(nothing)
  })

  it('restores or gives up a missing note', async () => {
    vault.files.delete(BETA)
    deletionChoice = 'restore'
    expect((await sync()).pulled).toBe(1)
    expect(note(BETA)).toBe(f451.main.get('b')!.text)

    vault.files.delete(BETA)
    deletionChoice = 'keep'
    await sync()
    expect(state.pages.b!.ignored).toBe(true)
    expect(await sync()).toEqual(nothing)
    expect(vault.files.has(BETA)).toBe(false)
  })

  it('asks before it moves a note to the trash', async () => {
    f451.main.delete('b')
    expect(await sync()).toEqual({ ...nothing, waiting: 1 })
    expect(asked.deletions[0]).toMatchObject({ pageId: 'b', missingIn: 'f451' })
    deletionChoice = 'delete'
    expect(await sync()).toEqual({ ...nothing, deleted: 1 })
    expect(vault.trashed).toEqual([BETA])
    expect(await sync()).toEqual(nothing)
  })
})

describe('direction and automatic sync (D7)', () => {
  beforeEach(() => {
    editNote(ALPHA)
    editPage('b')
  })

  it('pull never writes to f451', async () => {
    vault.files.set('Wiki/Docs/New.md', 'New')
    expect(await sync({ direction: 'pull' })).toEqual({ ...nothing, pulled: 1 })
    expect(f451.writes()).toEqual([])
  })

  it('push never writes page texts to the vault', async () => {
    const before = new Map(vault.files)
    expect(await sync({ direction: 'push' })).toEqual({ ...nothing, pushed: 1 })
    expect(vault.files).toEqual(before)
  })

  it('counts open decisions without dialogs', async () => {
    editNote(BETA)
    vault.files.delete(ALPHA)
    expect(await sync({ direction: 'pull', dialogs: null })).toEqual({ ...nothing, waiting: 2 })
    expect(vault.files.has(ALPHA)).toBe(false)
  })
})

describe('moved notes (D9)', () => {
  it('follows a page renamed in f451, with its subpages', async () => {
    f451.main.get('a')!.title = 'Omega'
    expect(await sync()).toEqual(nothing)
    expect(vault.files.has(ALPHA)).toBe(false)
    expect(vault.files.has('Wiki/Docs/Omega.md')).toBe(true)
    expect(vault.files.has('Wiki/Docs/Omega/Beta.md')).toBe(true)
    expect(state.pages.a).toMatchObject({ path: 'Wiki/Docs/Omega.md', placedAt: 'Wiki/Docs/Omega.md' })
  })

  it('repairs links to a note that has moved, without sending anything', async () => {
    f451.main.get('b')!.title = 'Gamma'
    expect(await sync()).toEqual(nothing)
    expect(note(ALPHA)).toContain('See [[Wiki/Docs/Alpha/Gamma|b]] and')

    await vault.move('Wiki/Docs/Alpha/Gamma.md', 'Wiki/Docs/Mine/Own.md')
    await vault.move(ALPHA, 'Wiki/Docs/Mine/Alpha.md')
    expect(await sync()).toEqual(nothing)
    expect(note('Wiki/Docs/Mine/Alpha.md')).toContain('See [[Wiki/Docs/Mine/Own|b]] and ![x](../_media/a/x.png)')
    expect(await sync()).toEqual(nothing)
    expect(f451.writes()).toEqual([])
  })

  it('leaves links alone if another note took the old path', async () => {
    await vault.move(BETA, 'Wiki/Docs/Mine/Own.md')
    vault.files.set(BETA, 'A new note')
    await sync({ direction: 'pull' })
    expect(note(ALPHA)).toContain('[[Wiki/Docs/Alpha/Beta|b]]')
  })

  it('leaves a note where the user has moved it', async () => {
    await vault.move(BETA, 'Wiki/Docs/Mine/Renamed.md')
    expect(await sync()).toEqual(nothing)
    f451.main.get('b')!.title = 'Gamma'
    expect(await sync()).toEqual(nothing)
    expect(vault.files.has('Wiki/Docs/Mine/Renamed.md')).toBe(true)
    editPage('b')
    await sync()
    expect(note('Wiki/Docs/Mine/Renamed.md')).toContain('From f451')
  })
})

describe('new notes (D10)', () => {
  it('creates nested pages, uploads images and adds id and title', async () => {
    vault.files.set('Wiki/Docs/Alpha/New.md', '---\ntags: [x]  # mine\n---\n# My title\n\n![[pic.png]] [[Child]]\n')
    vault.files.set('Wiki/Docs/Alpha/New/Child.md', 'Child text\n')
    vault.files.set('Attachments/pic.png', 'image')
    expect(await sync()).toEqual({ ...nothing, pushed: 2 })

    const parent = f451.drafts.get('new-1')!
    const child = f451.drafts.get('new-2')!
    expect(parent.parentId).toBe('a')
    expect(child.parentId).toBe('new-1')
    expect(parent.text).toBe(
      '---\nid: new-1\ntitle: New\ntags: [x]  # mine\n---\n# My title\n\n![](_media/pic.png) [[new-2|Child]]\n',
    )
    expect(child.text).toBe('---\nid: new-2\ntitle: Child\n---\n\nChild text\n')
    expect([...f451.reviews].sort()).toEqual(['new-1', 'new-2'])
    expect(note('Wiki/Docs/Alpha/New/Child.md')).toBe(child.text)
    expect(note('Wiki/Docs/Alpha/New.md')).toContain('![[pic.png]] [[Child]]')
    expect(await sync()).toEqual(nothing)

    f451.release('new-1')
    f451.release('new-2')
    await sync()
    expect(state.pages['new-1']!.pushed).toBeUndefined()
    expect(vault.files.has('Wiki/Docs/Alpha/New.md')).toBe(true)
    expect(await sync()).toEqual(nothing)
  })

  it('creates pages at the top level of a space without a root page', async () => {
    f451.main.clear()
    vault = new MemoryVault()
    state = emptyState('https://wiki.test')
    vault.files.set('Wiki/Docs/First.md', 'Text\n')
    vault.files.set('Wiki/Docs/First/Child.md', 'Text\n')
    expect(await sync()).toEqual({ ...nothing, pushed: 2 })
    expect(f451.drafts.get('new-1')).toMatchObject({ parentId: null, path: 'first/index.md' })
    expect(f451.drafts.get('new-2')).toMatchObject({ parentId: 'new-1' })

    f451.release('new-1')
    await sync()
    expect(await sync()).toEqual(nothing)
    expect(vault.files.has('Wiki/Docs/First.md')).toBe(true)
  })

  it('goes on with a page whose creation was interrupted', async () => {
    vault.files.set('Wiki/Docs/New.md', 'Text\n')
    f451.intercept = (line) => (line.startsWith('PUT ') ? answer(401) : undefined)
    await expect(sync()).rejects.toMatchObject({ status: 401 })
    f451.intercept = () => undefined
    expect(await sync()).toEqual({ ...nothing, pushed: 1 })
    expect(f451.drafts.size).toBe(1)
    expect(note('Wiki/Docs/New.md')).toContain('id: new-1')
  })

  it('asks about a new page whose draft was discarded', async () => {
    vault.files.set('Wiki/Docs/New.md', 'Text\n')
    await sync()
    f451.discard('new-1')
    expect(await sync()).toEqual({ ...nothing, waiting: 1 })
    expect(asked.deletions[0]).toMatchObject({ pageId: 'new-1', missingIn: 'f451' })
  })
})

describe('troubles', () => {
  it('does not overwrite a note that is edited during the sync', async () => {
    editPage('b')
    f451.intercept = (line) => {
      if (line === 'GET /api/pages/b/raw') editNote(BETA, 'Just typed\n')
      return undefined
    }
    const result = await sync()
    expect(result.pulled).toBe(0)
    expect(result.problems[0]).toMatchObject({ where: BETA })
    expect(note(BETA)).toContain('Just typed')
    f451.intercept = () => undefined
    await sync()
    expect(asked.conflicts[0]).toMatchObject({ pageId: 'b', kind: 'both' })
  })

  it('goes on after a page that fails', async () => {
    editPage('a')
    editPage('b')
    f451.intercept = (line) => (line === 'GET /api/pages/a/raw' ? answer(502, { error: 'Broken' }) : undefined)
    expect(await sync()).toEqual({ ...nothing, pulled: 1, problems: [{ where: 'Alpha', message: 'Broken' }] })
  })

  it('aborts without access', async () => {
    f451.intercept = () => answer(401)
    await expect(sync()).rejects.toMatchObject({ status: 401 })
  })

  it('reports a second note with the same id', async () => {
    vault.files.set('Wiki/Docs/A copy.md', note(ALPHA))
    const result = await sync()
    expect(result.problems.map((problem) => problem.where)).toEqual(['Wiki/Docs/A copy.md'])
    expect(state.pages.a!.path).toBe(ALPHA)
  })
})

describe('folder pairs', () => {
  const CLIPS = 'Notes/Clippings'

  beforeEach(() => {
    f451 = new FakeF451()
    vault = new MemoryVault()
    state = emptyState('https://wiki.test')
    pair = { folder: CLIPS, spaceId: 'docs', target: 'new', publish: true }
    vault.files.set(`${CLIPS}/One.md`, '---\ntitle: "One: the first"\n---\nSee [[Two]] ![[pic.png]]\n')
    vault.files.set(`${CLIPS}/AI Course/Two.md`, '# Heading\n')
    vault.files.set('Notes/pic.png', 'image')
    vault.files.set('Notes/Private.md', 'Not for f451\n')
  })

  const titles = (): string[] => [...f451.main.values()].map((page) => page.path).sort()
  const TREE = [
    'clippings/ai-course/index.md',
    'clippings/ai-course/two/index.md',
    'clippings/index.md',
    'clippings/one:-the-first/index.md',
    'index.md',
  ]

  it('publishes a whole folder and then rests', async () => {
    expect(await sync()).toEqual({ ...nothing, pushed: 4, published: 4 })
    expect(asked.newPages).toEqual([
      {
        folder: CLIPS,
        target: 'Docs / Clippings',
        notes: [`${CLIPS}/One.md`, `${CLIPS}/AI Course/Two.md`],
        folders: [CLIPS, `${CLIPS}/AI Course`],
        publish: true,
      },
    ])
    expect(titles()).toEqual(TREE)
    expect(f451.drafts.size + f451.reviews.size).toBe(0)
    f451.requests = []
    expect(await sync()).toEqual(nothing)
    expect(f451.writes()).toEqual([])
    // Files, names and links of the user stay as they are.
    expect([...vault.files.keys()].sort()).toEqual([
      `${CLIPS}/AI Course/Two.md`,
      `${CLIPS}/One.md`,
      'Notes/Private.md',
      'Notes/pic.png',
    ])
    expect(note(`${CLIPS}/One.md`)).toContain('See [[Two]] ![[pic.png]]')
  })

  it('leaves the reviews open without direct publishing and rests after their release', async () => {
    pair.publish = false
    expect(await sync()).toEqual({ ...nothing, pushed: 4 })
    expect(f451.reviews.size).toBe(4)
    expect(await sync()).toEqual(nothing)
    // Subpages first: their folder is not on `main` yet.
    for (const id of [...f451.reviews].reverse()) {
      f451.release(id)
      expect(await sync()).toEqual(nothing)
    }
    expect(titles()).toEqual(TREE)
    expect(await sync()).toEqual(nothing)
    expect(vault.files.size).toBe(4)
    expect(note(`${CLIPS}/One.md`)).toContain('See [[Two]] ![[pic.png]]')
  })

  it('creates nothing without consent', async () => {
    mayCreate = false
    expect(await sync()).toEqual({ ...nothing, waiting: 2 })
    expect(await sync({ dialogs: null })).toEqual({ ...nothing, waiting: 2 })
    expect(f451.writes()).toEqual([])
  })

  it('syncs later changes in both directions without asking', async () => {
    await sync()
    editNote(`${CLIPS}/AI Course/Two.md`)
    vault.files.set(`${CLIPS}/Three.md`, 'Three\n')
    const course = [...f451.main.values()].find((page) => page.title === 'AI Course')!
    f451.add('four', 'Four', course.id)
    expect(await sync()).toEqual({ ...nothing, pulled: 1, pushed: 2, published: 2 })
    expect(asked.newPages).toEqual([])
    expect(vault.files.has(`${CLIPS}/AI Course/Four.md`)).toBe(true)
    expect(await sync()).toEqual(nothing)

    // A page of a folder becomes a note once somebody writes to it.
    editPage(course.id)
    expect(await sync()).toEqual({ ...nothing, pulled: 1 })
    expect(note(`${CLIPS}/AI Course.md`)).toContain('From f451')
    expect(await sync()).toEqual(nothing)
  })

  it('takes over properties f451 has added and nothing else', async () => {
    f451.addedProperties = 'version: 0.1.0\n'
    expect(await sync()).toEqual({ ...nothing, pushed: 4, published: 4 })
    expect(note(`${CLIPS}/One.md`)).toMatch(/^---\nversion: 0.1.0\nid: .*\n(.*\n)*See \[\[Two\]\] !\[\[pic.png\]\]\n$/)
    expect(await sync()).toEqual(nothing)
  })

  it('leaves the review open if f451 refuses to publish, and tries again', async () => {
    f451.intercept = (line) => (line.endsWith('/release') ? answer(403, { error: 'Not allowed' }) : undefined)
    const result = await sync()
    expect(result).toMatchObject({ pushed: 4, published: 0 })
    expect(result.problems).toHaveLength(4)
    expect(result.problems[0]!.message).toContain('Not allowed')
    expect(f451.reviews.size).toBe(4)
    f451.intercept = () => undefined
    expect(await sync()).toEqual({ ...nothing, published: 4 })
    expect(titles()).toEqual(TREE)
    expect(await sync()).toEqual(nothing)
  })

  it('finds its pages again if the state is lost', async () => {
    await sync()
    state = emptyState('https://wiki.test')
    // The page of the subfolder comes as a note: nobody knows any more that it had none.
    // The uploaded image is forgotten, too, so the texts of "One" differ.
    expect(await sync()).toEqual({ ...nothing, pulled: 1, waiting: 1 })
    expect(asked.conflicts[0]).toMatchObject({ path: `${CLIPS}/One.md` })
    expect(f451.main.size).toBe(5)
    expect(f451.writes().filter((line) => line === 'POST /api/pages')).toHaveLength(4)
  })

  it('deletes at once after the question', async () => {
    await sync()
    vault.files.delete(`${CLIPS}/AI Course/Two.md`)
    deletionChoice = 'delete'
    expect(await sync()).toMatchObject({ deleted: 2, problems: [] })
    expect(titles()).toEqual(['clippings/index.md', 'clippings/one:-the-first/index.md', 'index.md'])
    expect(await sync()).toEqual(nothing)
    // The same folder may come again.
    vault.files.set(`${CLIPS}/AI Course/New.md`, 'New\n')
    expect(await sync()).toEqual({ ...nothing, pushed: 2, published: 2 })
    expect(await sync()).toEqual(nothing)
  })

  it('follows a folder the user has renamed', async () => {
    await sync()
    await vault.move(`${CLIPS}/AI Course/Two.md`, `${CLIPS}/Course/Two.md`)
    expect(await sync()).toEqual(nothing)
    vault.files.set(`${CLIPS}/Course/Three.md`, 'Three\n')
    expect(await sync()).toEqual({ ...nothing, pushed: 1, published: 1 })
    expect(titles()).toContain('clippings/ai-course/three/index.md')
  })

  it('uses an existing page and leaves its siblings alone', async () => {
    f451.add('t', 'Target', 'root')
    f451.add('u', 'Under', 't')
    f451.add('o', 'Other', 'root')
    pair = { ...pair, target: 'page', pageId: 't' }
    expect(await sync()).toMatchObject({ pulled: 1, pushed: 3, problems: [] })
    expect(vault.files.has(`${CLIPS}/Under.md`)).toBe(true)
    expect(titles()).toContain('target/ai-course/two/index.md')
    expect([...vault.files.keys()].some((path) => /Other|Target/.test(path))).toBe(false)
    expect(await sync()).toEqual(nothing)

    f451.main.delete('t')
    expect((await sync()).problems[0]).toMatchObject({ where: CLIPS })
    expect(asked.deletions).toEqual([])
  })

  it('syncs two folders of one space and refuses overlaps', async () => {
    vault.files.set('Notes/Recipes/Soup.md', 'Soup\n')
    const recipes: FolderPair = { ...pair, folder: 'Notes/Recipes' }
    expect(await sync({ pairs: [pair, recipes] })).toEqual({ ...nothing, pushed: 6, published: 6 })
    expect(await sync({ pairs: [pair, recipes] })).toEqual(nothing)

    const whole: FolderPair = { ...pair, folder: 'Notes/All', target: 'space' }
    const inner: FolderPair = { ...pair, folder: `${CLIPS}/AI Course` }
    const result = await sync({ pairs: [pair, whole, inner] })
    expect(result.problems.map((problem) => problem.where)).toEqual(['Notes/All', `${CLIPS}/AI Course`])
    expect(result).toMatchObject({ pulled: 0, pushed: 0 })
  })
})
