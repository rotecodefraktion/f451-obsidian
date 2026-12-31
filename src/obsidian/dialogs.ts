import { type App, Modal, Setting } from 'obsidian'
import type {
  Conflict,
  ConflictChoice,
  Deletion,
  DeletionChoice,
  Dialogs,
  SyncProblem,
} from '../ports'

export function obsidianDialogs(app: App): Dialogs {
  return {
    conflicts: (items) =>
      items.length === 0
        ? Promise.resolve(new Map())
        : new Promise((resolve) => new ConflictModal(app, items, resolve).open()),
    deletions: (items) =>
      items.length === 0
        ? Promise.resolve(new Map())
        : new Promise((resolve) => new DeletionModal(app, items, resolve).open()),
  }
}

const CONFLICT_REASON: Record<Conflict['kind'], string> = {
  both: 'This page was changed in the vault and in f451.',
  draft: 'The draft of your change was edited in f451.',
  discarded: 'The review of your change was discarded in f451.',
}

/** One conflict after another. Closing leaves the remaining ones undecided. */
class ConflictModal extends Modal {
  private choices = new Map<string, ConflictChoice>()
  private index = 0
  private forAll = false

  constructor(
    app: App,
    private items: Conflict[],
    private done: (choices: Map<string, ConflictChoice>) => void,
  ) {
    super(app)
  }

  onOpen(): void {
    this.modalEl.addClass('f451-conflict-modal')
    this.show()
  }

  onClose(): void {
    this.contentEl.empty()
    this.done(this.choices)
  }

  private show(): void {
    const item = this.items[this.index]
    if (!item) return this.close()

    this.setTitle(`Conflict ${this.index + 1} of ${this.items.length}: ${item.title}`)
    const el = this.contentEl
    el.empty()
    el.createEl('p', { text: CONFLICT_REASON[item.kind] })
    el.createEl('p', { text: item.path, cls: 'f451-path' })

    const [vaultLines, f451Lines] = compareLines(item.vaultText, item.f451Text)
    const columns = el.createDiv({ cls: 'f451-columns' })
    addColumn(columns, 'Vault', vaultLines)
    addColumn(columns, item.kind === 'draft' ? 'f451 draft' : 'f451', f451Lines)

    if (this.items.length - this.index > 1) {
      new Setting(el)
        .setName('Do the same for all remaining pages')
        .addToggle((toggle) =>
          toggle.setValue(this.forAll).onChange((value) => (this.forAll = value)),
        )
    }
    new Setting(el)
      .addButton((b) => b.setButtonText('Keep vault version').onClick(() => this.choose('vault')))
      .addButton((b) => b.setButtonText('Take f451 version').onClick(() => this.choose('f451')))
      .addButton((b) => b.setButtonText('Decide later').onClick(() => this.choose('skip')))
  }

  private choose(choice: ConflictChoice): void {
    const end = this.forAll ? this.items.length : this.index + 1
    for (const item of this.items.slice(this.index, end)) this.choices.set(item.pageId, choice)
    this.index = end
    this.show()
  }
}

/** Nothing is decided unless "Apply" is pressed. */
class DeletionModal extends Modal {
  private choices = new Map<string, DeletionChoice>()
  private applied = false

  constructor(
    app: App,
    private items: Deletion[],
    private done: (choices: Map<string, DeletionChoice>) => void,
  ) {
    super(app)
  }

  onOpen(): void {
    this.setTitle('Deleted pages')
    const el = this.contentEl
    el.createEl('p', {
      text:
        'These pages are gone on one side. Deleting in f451 opens a review; ' +
        'the page stays until that is approved.',
    })

    for (const item of this.items) {
      const options: Partial<Record<DeletionChoice, string>> =
        item.missingIn === 'vault'
          ? {
              skip: 'Decide later',
              delete: 'Delete in f451',
              restore: 'Restore the note',
              keep: 'Keep in f451, stop syncing',
            }
          : {
              skip: 'Decide later',
              delete: 'Delete the note',
              keep: 'Keep the note, stop syncing',
            }
      const where = item.missingIn === 'vault' ? 'Deleted in the vault' : 'Deleted in f451'
      new Setting(el)
        .setName(item.title)
        .setDesc(`${where}: ${item.path}`)
        .addDropdown((dropdown) =>
          dropdown
            .addOptions(options as Record<string, string>)
            .setValue('skip')
            .onChange((value) => this.choices.set(item.pageId, value as DeletionChoice)),
        )
    }

    new Setting(el).addButton((button) =>
      button
        .setButtonText('Apply')
        .setCta()
        .onClick(() => {
          this.applied = true
          this.close()
        }),
    )
  }

  onClose(): void {
    this.contentEl.empty()
    this.done(this.applied ? this.choices : new Map())
  }
}

export class ProblemsModal extends Modal {
  constructor(
    app: App,
    private problems: SyncProblem[],
  ) {
    super(app)
  }

  onOpen(): void {
    this.setTitle('f451 sync problems')
    const list = this.contentEl.createEl('ul', { cls: 'f451-problems' })
    for (const { where, message } of this.problems) {
      const item = list.createEl('li')
      item.createEl('strong', { text: where })
      item.createDiv({ text: message })
    }
  }

  onClose(): void {
    this.contentEl.empty()
  }
}

interface Line {
  text: string
  changed: boolean
}

/** Marks the lines that are not part of the longest common subsequence of both texts. */
function compareLines(left: string, right: string): [Line[], Line[]] {
  const toLines = (text: string): Line[] =>
    text.split('\n').map((line) => ({ text: line, changed: true }))
  const a = toLines(left)
  const b = toLines(right)

  let start = 0
  while (start < a.length && start < b.length && a[start]!.text === b[start]!.text) {
    a[start]!.changed = b[start]!.changed = false
    start++
  }
  let endA = a.length
  let endB = b.length
  while (endA > start && endB > start && a[endA - 1]!.text === b[endB - 1]!.text) {
    a[--endA]!.changed = b[--endB]!.changed = false
  }

  const rows = endA - start
  const cols = endB - start
  // Very large differences stay marked as a whole rather than freezing the app.
  if (rows * cols > 4_000_000) return [a, b]

  const width = cols + 1
  const length = new Uint32Array((rows + 1) * width)
  for (let i = rows - 1; i >= 0; i--) {
    for (let j = cols - 1; j >= 0; j--) {
      length[i * width + j] =
        a[start + i]!.text === b[start + j]!.text
          ? length[(i + 1) * width + j + 1]! + 1
          : Math.max(length[(i + 1) * width + j]!, length[i * width + j + 1]!)
    }
  }
  for (let i = 0, j = 0; i < rows && j < cols; ) {
    if (a[start + i]!.text === b[start + j]!.text) {
      a[start + i++]!.changed = false
      b[start + j++]!.changed = false
    } else if (length[(i + 1) * width + j]! >= length[i * width + j + 1]!) {
      i++
    } else {
      j++
    }
  }
  return [a, b]
}

function addColumn(parent: HTMLElement, heading: string, lines: Line[]): void {
  const column = parent.createDiv({ cls: 'f451-column' })
  column.createEl('h4', { text: heading })
  const text = column.createDiv({ cls: 'f451-text' })
  for (const line of lines) {
    text.createDiv({ text: line.text || ' ', cls: line.changed ? 'f451-changed' : '' })
  }
}
