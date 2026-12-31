import { normalizePath, Notice, Plugin, type TFile, TFolder } from 'obsidian'
import { F451Client, F451Error } from './api'
import { obsidianDialogs, ProblemsModal } from './obsidian/dialogs'
import { http } from './obsidian/http'
import { type NamedPair, PairModal } from './obsidian/pair-modal'
import { ObsidianVault } from './obsidian/vault'
import type { SyncOptions, SyncResult } from './ports'
import {
  checkAddress,
  DEFAULT_SETTINGS,
  type F451Settings,
  F451SettingTab,
  MIN_MINUTES,
} from './settings'
import { emptyState, parseState, type SyncState } from './state'
import { syncVault } from './sync'

/** Name of the token in Obsidian's secret storage, which every vault has for itself. */
const TOKEN_SECRET = 'f451-sync-token'

export default class F451Plugin extends Plugin {
  settings: F451Settings = DEFAULT_SETTINGS
  /** The state of the last sync, for "Open this page in f451". */
  private state: SyncState = emptyState('')
  private statusBar!: HTMLElement
  private timer: number | null = null
  private syncing = false

  async onload(): Promise<void> {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData())
    try {
      this.state = await this.readState(checkAddress(this.settings.address))
    } catch {
      // Not set up yet.
    }

    this.addSettingTab(new F451SettingTab(this.app, this))
    this.statusBar = this.addStatusBarItem()
    this.setStatus('ready')
    this.addRibbonIcon('refresh-cw', 'Sync with f451', () => void this.sync('both'))

    this.addCommand({
      id: 'sync',
      name: 'Sync with f451',
      callback: () => void this.sync('both'),
    })
    this.addCommand({
      id: 'pull',
      name: 'Get changes from f451',
      callback: () => void this.sync('pull'),
    })
    this.addCommand({
      id: 'push',
      name: 'Send changes to f451',
      callback: () => void this.sync('push'),
    })
    this.addCommand({
      id: 'open-page',
      name: 'Open this page in f451',
      checkCallback: (checking) => {
        const url = this.pageUrl(this.app.workspace.getActiveFile())
        if (!url) return false
        if (!checking) window.open(url)
        return true
      },
    })

    this.registerEvent(
      this.app.workspace.on('file-menu', (menu, file) => {
        if (!(file instanceof TFolder) || file.isRoot()) return
        const pair = this.settings.pairs.find((item) => item.folder === file.path)
        menu.addItem((item) =>
          item
            .setTitle(pair ? 'Edit sync with f451…' : 'Sync with f451…')
            .setIcon('refresh-cw')
            .onClick(() => {
              try {
                this.editPair(pair ?? { folder: file.path })
              } catch (error) {
                new Notice(`f451: ${error instanceof Error ? error.message : String(error)}`)
              }
            }),
        )
      }),
    )

    this.scheduleAutoSync()
  }

  onunload(): void {
    this.stopAutoSync()
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings)
    this.scheduleAutoSync()
  }

  /** Opens the dialog for a new or an existing pair. Throws if address or token are unusable. */
  editPair(pair: Partial<NamedPair>, onSaved: () => void = () => undefined): void {
    new PairModal(this.app, this.createClient(), pair, async (edited, syncNow) => {
      const { pairs } = this.settings
      const index = pairs.findIndex((other) => other === pair)
      if (pairs.some((other, i) => i !== index && other.folder === edited.folder)) {
        throw new Error('This folder is already synced.')
      }
      this.settings.pairs = index < 0 ? [...pairs, edited] : pairs.map((other, i) => (i === index ? edited : other))
      await this.saveSettings()
      onSaved()
      if (syncNow) void this.sync('both')
    }).open()
  }

  get token(): string {
    return this.app.secretStorage.getSecret(TOKEN_SECRET) ?? ''
  }

  set token(value: string) {
    this.app.secretStorage.setSecret(TOKEN_SECRET, value)
  }

  /** Throws with a readable message if address or token are unusable. */
  createClient(): F451Client {
    const baseUrl = checkAddress(this.settings.address)
    const { token } = this
    if (!token) throw new Error('Enter a token in the settings.')
    return new F451Client({ baseUrl, token, http })
  }

  private scheduleAutoSync(): void {
    this.stopAutoSync()
    if (!this.settings.autoSync) return
    const minutes = Math.max(MIN_MINUTES, this.settings.autoMinutes)
    this.timer = window.setInterval(
      () => void this.sync(this.settings.autoSend ? 'both' : 'pull', true),
      minutes * 60_000,
    )
    this.registerInterval(this.timer)
  }

  private stopAutoSync(): void {
    if (this.timer !== null) window.clearInterval(this.timer)
    this.timer = null
  }

  private async sync(direction: SyncOptions['direction'], automatic = false): Promise<void> {
    if (this.syncing) {
      if (!automatic) new Notice('f451: a sync is already running')
      return
    }
    this.syncing = true
    try {
      const client = this.createClient()
      const { pairs, conflicts } = this.settings
      if (pairs.length === 0) throw new Error('Choose a folder to sync in the settings or right-click it.')

      this.setStatus('syncing…')
      const state = await this.readState(checkAddress(this.settings.address))
      this.state = state
      const saveState = () => this.app.vault.adapter.write(this.statePath(), JSON.stringify(state))
      let result: SyncResult
      try {
        result = await syncVault(client, new ObsidianVault(this.app), state, {
          pairs: [...pairs],
          direction,
          conflicts,
          dialogs: automatic ? null : obsidianDialogs(this.app),
          onProgress: (text) => this.setStatus(text),
          saveState,
        })
      } finally {
        await saveState()
      }

      const summary = summarize(result)
      this.setStatus(summary)
      if (!automatic) {
        new Notice(`f451: ${summary}`)
        if (result.problems.length > 0) new ProblemsModal(this.app, result.problems).open()
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.setStatus(`sync failed: ${message}`)
      if (error instanceof F451Error && error.status === 401) {
        this.stopAutoSync()
        new Notice('f451: the token was not accepted. Check it in the settings.')
      } else if (!automatic) {
        new Notice(`f451: sync failed: ${message}`)
      }
    } finally {
      this.syncing = false
    }
  }

  private setStatus(text: string): void {
    this.statusBar.setText(`f451: ${text}`)
  }

  private statePath(): string {
    return normalizePath(`${this.manifest.dir}/state.json`)
  }

  private async readState(server: string): Promise<SyncState> {
    const { adapter } = this.app.vault
    const path = this.statePath()
    return parseState((await adapter.exists(path)) ? await adapter.read(path) : null, server)
  }

  /** `null` unless the note is a page that exists in the configured f451. */
  private pageUrl(file: TFile | null): string | null {
    if (!file) return null
    const id: unknown = this.app.metadataCache.getFileCache(file)?.frontmatter?.id
    if (typeof id !== 'string') return null
    const page = this.state.pages[id]
    if (!page || page.baseSha === null) return null
    try {
      const address = checkAddress(this.settings.address)
      if (address !== this.state.server) return null
      return `${address}/wiki/${encodeURIComponent(page.spaceId)}/${encodeURIComponent(id)}`
    } catch {
      return null
    }
  }
}

function summarize({ pulled, pushed, published, deleted, waiting, problems }: SyncResult): string {
  const parts = [`${pulled} received`, `${pushed} sent`]
  if (published > 0) parts.push(`${published} published`)
  if (deleted > 0) parts.push(`${deleted} deleted`)
  if (waiting > 0) parts.push(`${waiting} waiting for a decision`)
  if (problems.length > 0) parts.push(`${problems.length} problem(s)`)
  return parts.join(', ')
}
