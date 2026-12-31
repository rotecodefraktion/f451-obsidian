import type { PageState } from './state'

export interface PlanInput {
  /** What was synced last. */
  entry: Pick<PageState, 'baseSha' | 'localSha' | 'pushed'>
  /** The note as it is now, in f451's form. */
  noteSha: string
  /** The version on `main`; `null` if the page is not there. */
  mainSha: string | null
  /** The page's draft; `null` if there is none. Only matters if `entry.pushed` is set. */
  draftSha: string | null
}

export type Action =
  | 'nothing'
  | 'pull'
  | 'push'
  /** The review is open and there is nothing new in the vault. */
  | 'wait'
  | 'update-draft'
  | 'conflict-both'
  | 'conflict-draft'
  | 'conflict-discarded'
  /** Deleted in f451, or a new page whose draft was discarded. */
  | 'gone'

/** The table "Change detection" of the design, for a page whose note exists. */
export function plan({ entry, noteSha, mainSha, draftSha }: PlanInput): Action {
  const { baseSha, localSha, pushed } = entry
  if (mainSha === null && (baseSha !== null || !pushed || draftSha === null)) return 'gone'

  if (pushed && draftSha !== null) {
    if (noteSha === pushed.localSha) return 'wait'
    return draftSha === pushed.draftSha ? 'update-draft' : 'conflict-draft'
  }

  const f451Changed = mainSha !== baseSha
  if (pushed) {
    if (!f451Changed) return 'conflict-discarded'
    return noteSha === pushed.localSha ? 'pull' : 'conflict-both'
  }
  if (noteSha !== localSha) return f451Changed ? 'conflict-both' : 'push'
  return f451Changed ? 'pull' : 'nothing'
}
