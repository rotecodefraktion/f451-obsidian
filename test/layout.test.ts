import { describe, expect, it } from 'vitest'
import type { PageInfo } from '../src/api'
import { fileName, layout, mediaFolder } from '../src/layout'

function page(id: string, title: string, parentId: string | null, path = `${id}/index.md`): PageInfo {
  return { id, title, parentId, path, sha: 'x', archived: false, restricted: false }
}

describe('fileName', () => {
  it.each([
    ['AC/DC: "Live"?', 'ACDC Live'],
    ['..hidden', 'hidden'],
    ['../../etc', 'etc'],
    ['..', 'Untitled'],
    ['a [b] #1 ^2 | c', 'a b 1 2 c'],
    ['Ends with. ', 'Ends with'],
    ['', 'Untitled'],
  ])('turns %j into %j', (title, name) => {
    expect(fileName(title)).toBe(name)
  })

  it('limits the length', () => {
    expect(fileName('x'.repeat(300))).toHaveLength(200)
  })
})

describe('layout', () => {
  it('puts subpages into a folder named like their parent', () => {
    const paths = layout('Wiki/Docs', [page('a', 'Alpha', 'root'), page('b', 'Beta', 'a'), page('c', 'C', 'b')])
    expect(Object.fromEntries(paths)).toEqual({
      a: 'Wiki/Docs/Alpha.md',
      b: 'Wiki/Docs/Alpha/Beta.md',
      c: 'Wiki/Docs/Alpha/Beta/C.md',
    })
  })

  it('numbers siblings whose names collide, whatever the order of the list', () => {
    const pages = [page('a', 'Same', 'root'), page('b', 'same', 'root'), page('c', 'Sa/me', null)]
    const paths = layout('Docs', pages)
    expect([paths.get('a'), paths.get('b'), paths.get('c')]).toEqual([
      'Docs/Same.md',
      'Docs/same (2).md',
      'Docs/Same (3).md',
    ])
    expect(layout('Docs', [...pages].reverse())).toEqual(paths)
  })

  it('hangs a page without a known parent below the space', () => {
    expect(layout('Docs', [page('a', 'Alpha', 'gone')]).get('a')).toBe('Docs/Alpha.md')
  })

  it('leaves a folder where it is, whatever the title of its page', () => {
    const pages = [page('a', 'Renamed', 'root'), page('b', 'Beta', 'a'), page('c', 'Mine', 'root')]
    expect(Object.fromEntries(layout('Docs', pages, new Map([['a', 'Docs/Mine.md']])))).toEqual({
      a: 'Docs/Mine.md',
      b: 'Docs/Mine/Beta.md',
      c: 'Docs/Mine (2).md',
    })
  })

  it('keeps the media folder free', () => {
    expect(layout('Docs', [page('a', '_media', 'root')]).get('a')).toBe('Docs/_media (2).md')
  })

  it('never leaves the folder of the space', () => {
    const paths = layout('Docs', [page('a', '../..', 'root'), page('b', '/etc/passwd', 'a')])
    expect(paths.get('a')).toBe('Docs/Untitled.md')
    expect(paths.get('b')).toBe('Docs/Untitled/etcpasswd.md')
    expect(mediaFolder('Docs', '../../x')).toBe('Docs/_media/__.._x')
  })
})
