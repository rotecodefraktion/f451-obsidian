import { basename, dirname, join } from '../src/layout'
import type { VaultPort } from '../src/ports'
import { bytesOf } from './fake-f451'

export class MemoryVault implements VaultPort {
  files = new Map<string, string>()
  trashed: string[] = []

  async listNotes(folder: string): Promise<string[]> {
    const prefix = folder === '' ? '' : `${folder}/`
    return [...this.files.keys()].filter((path) => path.startsWith(prefix) && path.endsWith('.md'))
  }

  async exists(path: string): Promise<boolean> {
    return this.files.has(path) || [...this.files.keys()].some((file) => file.startsWith(`${path}/`))
  }

  async read(path: string): Promise<string> {
    const text = this.files.get(path)
    if (text === undefined) throw new Error(`No file ${path}`)
    return text
  }

  async readBytes(path: string): Promise<ArrayBuffer> {
    return bytesOf(await this.read(path))
  }

  async create(path: string, text: string): Promise<void> {
    if (this.files.has(path)) throw new Error(`${path} exists`)
    this.files.set(path, text)
  }

  async replace(path: string, expected: string, text: string): Promise<boolean> {
    if (this.files.get(path) !== expected) return false
    this.files.set(path, text)
    return true
  }

  async writeBytes(path: string, bytes: ArrayBuffer): Promise<void> {
    this.files.set(path, new TextDecoder().decode(bytes))
  }

  async move(from: string, to: string): Promise<void> {
    const text = await this.read(from)
    await this.create(to, text)
    this.files.delete(from)
  }

  async trash(path: string): Promise<void> {
    this.files.delete(path)
    this.trashed.push(path)
  }

  /** Relative path, full path, then the file name alone. */
  resolveLink(linkPath: string, from: string): string | null {
    const parts: string[] = []
    for (const part of join(dirname(from), linkPath).split('/')) {
      if (part === '..') parts.pop()
      else if (part !== '.') parts.push(part)
    }
    for (const path of [parts.join('/'), linkPath]) {
      for (const file of [path, `${path}.md`]) if (this.files.has(file)) return file
    }
    const names = [linkPath, `${linkPath}.md`]
    return [...this.files.keys()].find((file) => names.includes(basename(file))) ?? null
  }
}
