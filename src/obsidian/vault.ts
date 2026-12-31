import { type App, normalizePath, TFile } from 'obsidian'
import type { VaultPort } from '../ports'

export class ObsidianVault implements VaultPort {
  constructor(private app: App) {}

  async listNotes(folder: string): Promise<string[]> {
    const prefix = `${normalizePath(folder)}/`
    return this.app.vault
      .getMarkdownFiles()
      .map((file) => file.path)
      .filter((path) => path.startsWith(prefix))
  }

  exists(path: string): Promise<boolean> {
    return this.app.vault.adapter.exists(normalizePath(path))
  }

  async read(path: string): Promise<string> {
    return this.app.vault.read(this.file(path))
  }

  async readBytes(path: string): Promise<ArrayBuffer> {
    return this.app.vault.readBinary(this.file(path))
  }

  async create(path: string, text: string): Promise<void> {
    await this.createParents(path)
    await this.app.vault.create(normalizePath(path), text)
  }

  async replace(path: string, expected: string, text: string): Promise<boolean> {
    const file = this.find(path)
    if (!file) return false
    let replaced = false
    await this.app.vault.process(file, (current) => {
      replaced = current === expected
      return replaced ? text : current
    })
    return replaced
  }

  async writeBytes(path: string, bytes: ArrayBuffer): Promise<void> {
    const file = this.find(path)
    if (file) {
      await this.app.vault.modifyBinary(file, bytes)
      return
    }
    await this.createParents(path)
    await this.app.vault.createBinary(normalizePath(path), bytes)
  }

  async move(from: string, to: string): Promise<void> {
    const file = this.file(from)
    await this.createParents(to)
    // `renameFile` also updates links in other notes. If the user has not allowed that in
    // general, it asks for every single file, and the sync would wait for the answers.
    const { vault } = this.app as App & { vault: { getConfig?(key: string): unknown } }
    if (vault.getConfig?.('alwaysUpdateLinks') === true) {
      await this.app.fileManager.renameFile(file, normalizePath(to))
    } else {
      await vault.rename(file, normalizePath(to))
    }
  }

  async trash(path: string): Promise<void> {
    await this.app.fileManager.trashFile(this.file(path))
  }

  resolveLink(linkPath: string, from: string): string | null {
    let path = linkPath
    try {
      path = decodeURIComponent(linkPath)
    } catch {
      // A lone `%` is part of the name.
    }
    if (/(^|\/)\.\.?(\/|$)/.test(path)) {
      const target = joinRelative(from, path)
      if (target === null) return null
      return (this.find(target) ?? this.find(`${target}.md`))?.path ?? null
    }
    return this.app.metadataCache.getFirstLinkpathDest(path, from)?.path ?? null
  }

  private find(path: string): TFile | null {
    const file = this.app.vault.getAbstractFileByPath(normalizePath(path))
    return file instanceof TFile ? file : null
  }

  private file(path: string): TFile {
    const file = this.find(path)
    if (!file) throw new Error(`File not found: ${path}`)
    return file
  }

  private async createParents(path: string): Promise<void> {
    const parts = normalizePath(path).split('/').slice(0, -1)
    for (let i = 1; i <= parts.length; i++) {
      const folder = parts.slice(0, i).join('/')
      if (await this.exists(folder)) continue
      try {
        await this.app.vault.createFolder(folder)
      } catch (error) {
        // Notes are written a few at a time; another one may have created it meanwhile.
        if (!(await this.exists(folder))) throw error
      }
    }
  }
}

/** `path` relative to the folder of the note `from`; `null` if it leaves the vault. */
function joinRelative(from: string, path: string): string | null {
  const parts = from.split('/').slice(0, -1)
  for (const part of path.split('/')) {
    if (part === '..') {
      if (parts.pop() === undefined) return null
    } else if (part !== '.' && part !== '') {
      parts.push(part)
    }
  }
  return parts.join('/')
}
