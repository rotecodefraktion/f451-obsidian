import { describe, expect, it } from 'vitest'
import { readFrontmatter, withIdAndTitle } from '../src/frontmatter'
import { gitBlobSha } from '../src/git-sha'

describe('readFrontmatter', () => {
  it('reads id and title', () => {
    expect(readFrontmatter('---\nid: p-1\ntitle: "A: b"\n---\ntext')).toEqual({ id: 'p-1', title: 'A: b', valid: true })
    expect(readFrontmatter('---\nid: 0012\n---\n').id).toBe('0012')
    expect(readFrontmatter('---\n---\nid: x\n---\n').id).toBeUndefined()
    expect(readFrontmatter('text')).toEqual({ valid: true })
  })

  it('still finds the id in broken YAML', () => {
    expect(readFrontmatter('---\nid: "p-1"\ntitle: "open\n---\n')).toEqual({ id: 'p-1', valid: false })
  })
})

describe('withIdAndTitle', () => {
  it('adds a block', () => {
    expect(withIdAndTitle('Text\n', 'p-1', 'A: b')).toBe('---\nid: p-1\ntitle: "A: b"\n---\n\nText\n')
  })

  it('keeps the rest as written', () => {
    const text = "---\n# comment\ntags: [a,   'b']\ntitle: 'Old'  # why\nx:   1\n---\nText\n"
    expect(withIdAndTitle(text, 'p-1', 'New')).toBe(
      "---\nid: p-1\n# comment\ntags: [a,   'b']\ntitle: New  # why\nx:   1\n---\nText\n",
    )
  })

  it('fills an empty value and an empty block', () => {
    expect(withIdAndTitle('---\ntitle:\nx: 1\n---\n', 'p-1', 'T')).toBe('---\nid: p-1\ntitle: T\nx: 1\n---\n')
    expect(withIdAndTitle('---\n---\nText', 'p-1', 'T')).toBe('---\nid: p-1\ntitle: T\n---\nText')
  })
})

describe('gitBlobSha', () => {
  it('equals git hash-object', async () => {
    expect(await gitBlobSha('')).toBe('e69de29bb2d1d6434b8b29ae775ad8c2e48c5391')
    expect(await gitBlobSha('hello\n')).toBe('ce013625030ba8dba906f756967f9e9ca394464a')
  })
})
