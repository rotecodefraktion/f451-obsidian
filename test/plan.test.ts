import { describe, expect, it } from 'vitest'
import { plan, type Action, type PlanInput } from '../src/plan'

const synced = { baseSha: 'main', localSha: 'note' }
const pushed = { ...synced, pushed: { localSha: 'sent', draftSha: 'draft' } }
const created = { baseSha: null, localSha: '', pushed: { localSha: 'sent', draftSha: 'draft' } }

type Row = [string, PlanInput['entry'], string, string | null, string | null, Action]

describe('plan', () => {
  // name, entry, note, main, draft, action
  const rows: Row[] = [
    ['nothing changed', synced, 'note', 'main', null, 'nothing'],
    ['f451 changed', synced, 'note', 'main2', null, 'pull'],
    ['vault changed', synced, 'note2', 'main', null, 'push'],
    ['both changed', synced, 'note2', 'main2', null, 'conflict-both'],
    ['draft open', pushed, 'sent', 'main', 'draft', 'wait'],
    ['draft open, main changed', pushed, 'sent', 'main2', 'draft', 'wait'],
    ['draft open, vault changed', pushed, 'sent2', 'main', 'draft', 'update-draft'],
    ['draft open, vault and main changed', pushed, 'sent2', 'main2', 'draft', 'update-draft'],
    ['draft changed in f451', pushed, 'sent', 'main', 'draft2', 'wait'],
    ['draft changed in f451 and vault changed', pushed, 'sent2', 'main', 'draft2', 'conflict-draft'],
    ['review released', pushed, 'sent', 'main2', null, 'pull'],
    ['review discarded', pushed, 'sent', 'main', null, 'conflict-discarded'],
    ['review discarded and vault changed', pushed, 'sent2', 'main', null, 'conflict-discarded'],
    ['no draft, main and vault changed', pushed, 'sent2', 'main2', null, 'conflict-both'],
    ['page deleted in f451', synced, 'note', null, null, 'gone'],
    ['page deleted in f451, draft still there', pushed, 'sent', null, 'draft', 'gone'],
    ['new page waiting', created, 'sent', null, 'draft', 'wait'],
    ['new page, vault changed', created, 'sent2', null, 'draft', 'update-draft'],
    ['new page released', created, 'sent', 'main', null, 'pull'],
    ['new page discarded', created, 'sent', null, null, 'gone'],
  ]
  it.each(rows)('%s', (_name, entry, noteSha, mainSha, draftSha, action) => {
    expect(plan({ entry, noteSha, mainSha, draftSha })).toBe(action)
  })
})
