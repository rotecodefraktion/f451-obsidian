import { AbstractInputSuggest, type App, Modal, normalizePath, Notice, Setting } from 'obsidian'
import type { F451Client, PageInfo, SpaceInfo } from '../api'
import type { FolderPair } from '../ports'

/** A folder pair with the names to show in the settings. */
export interface NamedPair extends FolderPair {
  label: string
}

interface Choice {
  id: string
  label: string
}

/** Asks for a folder pair. `done` gets the pair and whether to sync at once. */
export class PairModal extends Modal {
  private readonly pair: NamedPair
  private spaces: SpaceInfo[] = []
  private pages: Choice[] = []
  private pageLabel = ''

  constructor(
    app: App,
    private client: F451Client,
    pair: Partial<NamedPair>,
    private done: (pair: NamedPair, syncNow: boolean) => Promise<void>,
  ) {
    super(app)
    this.pair = { folder: '', spaceId: '', target: 'new', publish: false, label: '', ...pair }
  }

  async onOpen(): Promise<void> {
    this.setTitle('Sync a folder with f451')
    this.contentEl.createEl('p', { text: 'Loading the spaces…' })
    await this.attempt(async () => {
      this.spaces = await this.client.spaces()
      if (this.spaces.length === 0) throw new Error('f451 lists no spaces for this token.')
      if (!this.spaces.some((space) => space.id === this.pair.spaceId)) this.pair.spaceId = this.spaces[0]!.id
      await this.loadPages()
      this.pageLabel = this.pages.find((page) => page.id === this.pair.pageId)?.label ?? ''
      this.show()
    })
  }

  onClose(): void {
    this.contentEl.empty()
  }

  private show(): void {
    const el = this.contentEl
    const { pair } = this
    el.empty()

    new Setting(el)
      .setName('Folder in the vault')
      .setDesc('All notes in it and in its subfolders are synced. They stay where they are.')
      .addText((text) => {
        text.setPlaceholder('Folder').setValue(pair.folder).onChange((value) => (pair.folder = value))
        const folders = this.app.vault.getAllFolders().map(({ path }) => ({ id: path, label: path }))
        new Suggest(this.app, text.inputEl, () => folders, (folder) => (pair.folder = folder.id))
      })

    new Setting(el).setName('Space in f451').addDropdown((dropdown) => {
      for (const { id, name, canWrite } of this.spaces) dropdown.addOption(id, canWrite ? name : `${name} (read only)`)
      dropdown.setValue(pair.spaceId).onChange((id) =>
        this.attempt(async () => {
          pair.spaceId = id
          this.pageLabel = ''
          await this.loadPages()
          this.show()
        }),
      )
    })

    new Setting(el)
      .setName('Place in the space')
      .setDesc(
        {
          new: 'The notes become subpages of a page with the name of the folder. It is created if there is none.',
          page: 'The notes become subpages of the page you choose. The page itself is not synced.',
          space: 'The whole space is synced with the folder.',
        }[pair.target],
      )
      .addDropdown((dropdown) =>
        dropdown
          .addOptions({
            new: 'Page named like the folder',
            page: 'Below an existing page',
            space: 'Whole space',
          })
          .setValue(pair.target)
          .onChange((value) => {
            pair.target = value as FolderPair['target']
            this.show()
          }),
      )
    if (pair.target === 'page') {
      new Setting(el).setName('Page').addText((text) => {
        text.setPlaceholder('Page').setValue(this.pageLabel).onChange((value) => (this.pageLabel = value))
        new Suggest(this.app, text.inputEl, () => this.pages, (page) => (this.pageLabel = page.label))
      })
    }

    new Setting(el)
      .setName('Changes from the vault')
      .setDesc(
        pair.publish
          ? 'Every change is published at once under your f451 account, deletions you confirm as well.'
          : 'Every changed page waits in f451 for a review of its own.',
      )
      .addDropdown((dropdown) =>
        dropdown
          .addOptions({ review: 'With review', publish: 'Publish directly' })
          .setValue(pair.publish ? 'publish' : 'review')
          .onChange((value) => {
            pair.publish = value === 'publish'
            this.show()
          }),
      )

    new Setting(el)
      .addButton((button) => button.setButtonText('Save').onClick(() => this.save(false)))
      .addButton((button) => button.setButtonText('Save and sync').setCta().onClick(() => this.save(true)))
  }

  private async loadPages(): Promise<void> {
    const pages = await this.client.pages(this.pair.spaceId)
    const byId = new Map(pages.map((page) => [page.id, page]))
    this.pages = pages
      .map((page) => ({ id: page.id, label: pathOf(page, byId) }))
      .sort((a, b) => a.label.localeCompare(b.label))
  }

  private save(syncNow: boolean): Promise<void> {
    return this.attempt(async () => {
      const { pair } = this
      const folder = normalizePath(pair.folder.trim())
      if (folder === '/' || folder === '') throw new Error('Choose a folder. The whole vault cannot be synced.')
      const space = this.spaces.find((item) => item.id === pair.spaceId)!.name
      const result: NamedPair = { ...pair, folder, label: space }
      delete result.pageId
      if (pair.target === 'new') result.label = `${space} / ${folder.slice(folder.lastIndexOf('/') + 1)}`
      if (pair.target === 'page') {
        const page = this.pages.find((item) => item.label === this.pageLabel)
        if (!page) throw new Error('Choose a page from the list.')
        result.pageId = page.id
        result.label = `${space} / ${page.label}`
      }
      await this.done(result, syncNow)
      this.close()
    })
  }

  private async attempt(action: () => Promise<void>): Promise<void> {
    try {
      await action()
    } catch (error) {
      new Notice(`f451: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}

/** The titles from the top of the space down to the page. */
function pathOf(page: PageInfo, byId: Map<string, PageInfo>): string {
  const titles: string[] = []
  const seen = new Set<string>()
  for (let at: PageInfo | undefined = page; at && !seen.has(at.id); at = byId.get(at.parentId ?? '')) {
    seen.add(at.id)
    if (at.path !== 'index.md' || at === page) titles.unshift(at.title)
  }
  return titles.join(' / ')
}

class Suggest extends AbstractInputSuggest<Choice> {
  constructor(
    app: App,
    private input: HTMLInputElement,
    private choices: () => Choice[],
    private onChoice: (choice: Choice) => void,
  ) {
    super(app, input)
  }

  protected getSuggestions(query: string): Choice[] {
    const words = query.toLowerCase().split(/\s+/)
    return this.choices().filter(({ label }) => label !== '/' && words.every((word) => label.toLowerCase().includes(word)))
  }

  renderSuggestion(choice: Choice, el: HTMLElement): void {
    el.setText(choice.label)
  }

  selectSuggestion(choice: Choice): void {
    this.input.value = choice.label
    this.onChoice(choice)
    this.close()
  }
}
