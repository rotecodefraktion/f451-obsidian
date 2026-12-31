import { beforeEach, describe, expect, it } from 'vitest'
import { F451Client } from '../src/api'
import type { Conflict, ConflictChoice, Deletion, DeletionChoice, SyncOptions, SyncResult } from '../src/ports'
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
let asked: { conflicts: Conflict[]; deletions: Deletion[] }
let conflictChoice: ConflictChoice
let deletionChoice: DeletionChoice

beforeEach(async () => {
  f451 = new FakeF451()
  f451.add('a', 'Alpha', 'root', 'See [[b]] and ![x](_media/x.png)\n')
  f451.add('b', 'Beta', 'a')
  f451.media.set('a/x.png', 'old image')
  vault = new MemoryVault()
  state = emptyState('https://wiki.test')
  conflictChoice = 'skip'
  deletionChoice = 'skip'
  await sync()
  f451.requests = []
})

function sync(change: Partial<SyncOptions> = {}): Promise<SyncResult> {
  asked = { conflicts: [], deletions: [] }
  const client = new F451Client({ baseUrl: 'https://wiki.test', token: 't', http: f451.http })
  return syncVault(client, vault, state, {
    syncFolder: 'Wiki',
    spaceIds: ['docs'],
    direction: 'both',
    conflicts: 'ask',
    dialogs: {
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
    ...change,
  })
}

const nothing: SyncResult = { pulled: 0, pushed: 0, deleted: 0, waiting: 0, problems: [] }
const note = (path: string): string => vault.files.get(path)!
const editNote = (path: string, add = 'From the vault\n'): void => void vault.files.set(path, note(path) + add)
const editPage = (id: string, add = 'From f451\n'): void => void (f451.main.get(id)!.text += add)
const editDraft = (id: string, add = 'From f451\n'): void => void (f451.drafts.get(id)!.text += add)

describe('first sync', () => {
  it('writes all pages and images and then rests', async () => {
    expect([...vault.files.keys()].sort()).toEqual([
      'Wiki/Docs.md',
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
    expect(await sync({ spaceIds: [] })).toEqual(nothing)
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
    vault.files.delete('Wiki/Docs.md')
    expect(await sync({ direction: 'pull', dialogs: null })).toEqual({ ...nothing, waiting: 2 })
    expect(vault.files.has('Wiki/Docs.md')).toBe(false)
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

    await vault.move('Wiki/Docs/Alpha/Gamma.md', 'Wiki/Mine/Own.md')
    await vault.move(ALPHA, 'Wiki/Mine/Alpha.md')
    expect(await sync()).toEqual(nothing)
    expect(note('Wiki/Mine/Alpha.md')).toContain('See [[Wiki/Mine/Own|b]] and ![x](../Docs/_media/a/x.png)')
    expect(await sync()).toEqual(nothing)
    expect(f451.writes()).toEqual([])
  })

  it('leaves links alone if another note took the old path', async () => {
    await vault.move(BETA, 'Wiki/Mine/Own.md')
    vault.files.set(BETA, 'A new note')
    await sync({ direction: 'pull' })
    expect(note(ALPHA)).toContain('[[Wiki/Docs/Alpha/Beta|b]]')
  })

  it('leaves a note where the user has moved it', async () => {
    await vault.move(BETA, 'Wiki/Mine/Renamed.md')
    expect(await sync()).toEqual(nothing)
    f451.main.get('b')!.title = 'Gamma'
    expect(await sync()).toEqual(nothing)
    expect(vault.files.has('Wiki/Mine/Renamed.md')).toBe(true)
    editPage('b')
    await sync()
    expect(note('Wiki/Mine/Renamed.md')).toContain('From f451')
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
      '---\nid: new-1\ntitle: My title\ntags: [x]  # mine\n---\n# My title\n\n![](_media/pic.png) [[new-2|Child]]\n',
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

  it('reports a note whose folder has no page', async () => {
    vault.files.set('Wiki/Docs/Nowhere/New.md', 'Text')
    vault.files.set('Wiki/Outside.md', 'Text')
    const result = await sync()
    expect(result.problems.map((problem) => problem.where)).toEqual(['Wiki/Docs/Nowhere/New.md'])
    expect(f451.writes()).toEqual([])
  })

  it('creates pages at the top level of a space without a root page', async () => {
    f451.main.clear()
    vault = new MemoryVault()
    state = emptyState('https://wiki.test')
    vault.files.set('Wiki/Docs/First.md', 'Text\n')
    vault.files.set('Wiki/Docs/First/Child.md', 'Text\n')
    vault.files.set('Wiki/Docs/Nowhere/New.md', 'Text\n')
    const result = await sync()
    expect(result.pushed).toBe(2)
    expect(result.problems.map((problem) => problem.where)).toEqual(['Wiki/Docs/Nowhere/New.md'])
    expect(f451.drafts.get('new-1')).toMatchObject({ parentId: null, path: 'first/index.md' })
    expect(f451.drafts.get('new-2')).toMatchObject({ parentId: 'new-1' })

    f451.release('new-1')
    await sync()
    vault.files.delete('Wiki/Docs/Nowhere/New.md')
    expect(await sync()).toEqual(nothing)
    expect(vault.files.has('Wiki/Docs/First.md')).toBe(true)
  })

  it('does not put a note at the top level while the root page is kept out of the sync', async () => {
    vault.files.delete('Wiki/Docs.md')
    deletionChoice = 'keep'
    await sync()
    f451.requests = []
    vault.files.set('Wiki/Docs/New.md', 'Text\n')
    expect((await sync()).problems.map((problem) => problem.where)).toEqual(['Wiki/Docs/New.md'])
    expect(f451.writes()).toEqual([])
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
