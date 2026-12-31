import { describe, expect, it } from 'vitest'
import { firstHeading, localFiles, mediaNames, toF451, toVault, type ConvertContext } from '../src/convert'

const pages: Record<string, { path: string; title: string }> = {
  'p-1': { path: 'Wiki/Docs/Install.md', title: 'Install' },
  'p-2': { path: 'Wiki/Docs/Install/On Linux.md', title: 'On Linux: how' },
  'path:docs/old/index.md': { path: 'Wiki/Docs/Old.md', title: 'Old' },
}
const files: Record<string, string> = {
  'image.png': 'Attachments/image.png',
  'my image.png': 'Attachments/my image.png',
  '../pics/a b.png': 'Wiki/pics/a b.png',
  'report.pdf': 'Attachments/report.pdf',
  'On Linux': 'Wiki/Docs/Install/On Linux.md',
  'Private note': 'Private note.md',
}

function context(change: Partial<ConvertContext> = {}): ConvertContext {
  return {
    notePath: 'Wiki/Docs/Install.md',
    mediaFolder: 'Wiki/Docs/_media/p-1',
    pathOf: (id) => pages[id]?.path ?? null,
    pageAt: (path) => Object.keys(pages).find((id) => pages[id]!.path === path) ?? null,
    titleOf: (id) => pages[id]?.title ?? null,
    resolve: (link) => files[link] ?? null,
    uploadName: (path) =>
      path.startsWith('Attachments/') && path.endsWith('.png') ? path.slice('Attachments/'.length) : null,
    ...change,
  }
}

describe('toVault', () => {
  const cases: [string, string, string][] = [
    ['a bare link', '[[p-2]]', '[[Wiki/Docs/Install/On Linux|p-2]]'],
    ['a section', '[[p-2#first-step]]', '[[Wiki/Docs/Install/On Linux#first-step|p-2]]'],
    ['a label', '[[p-2|Linux]]', '[[Wiki/Docs/Install/On Linux|Linux]]'],
    ['an id with a path', '[[path:docs/old/index.md|x]]', '[[Wiki/Docs/Old|x]]'],
    ['an image', '![alt](_media/x.png)', '![alt](_media/p-1/x.png)'],
    ['an image with a size', '![alt|400](_media/x.png)', '![alt|400](_media/p-1/x.png)'],
    ['an encoded name', '![](_media/a%20b.png)', '![](_media/p-1/a%20b.png)'],
    ['a name in angle brackets', '![](<_media/a b.png>)', '![](<_media/p-1/a b.png>)'],
    ['a title', '[text](_media/x.pdf "Title")', '[text](_media/p-1/x.pdf "Title")'],
    ['a linked image', '[![a](_media/x.png)](_media/y.png)', '[![a](_media/p-1/x.png)](_media/p-1/y.png)'],
    ['a definition', '[a][b]\n\n[b]: _media/x.png', '[a][b]\n\n[b]: _media/p-1/x.png'],
  ]
  it.each(cases)('translates %s', (_name, f451, vault) => {
    expect(toVault(f451, context())).toBe(vault)
    expect(toF451(vault, context())).toBe(f451)
  })

  it('escapes the divider in table cells', () => {
    const table = '| a | b |\n| --- | --- |\n| [[p-1]] | [[p-2\\|Linux]] |\n'
    const vault = toVault(table, context())
    expect(vault).toContain('| [[Wiki/Docs/Install\\|p-1]] | [[Wiki/Docs/Install/On Linux\\|Linux]] |')
    expect(toF451(vault, context())).toBe(table)
  })

  it('writes image paths relative to the note', () => {
    const at = (notePath: string): string => toVault('![](_media/x.png)', context({ notePath }))
    expect(at('Wiki/Docs/A/B.md')).toBe('![](../_media/p-1/x.png)')
    expect(at('Wiki/Docs.md')).toBe('![](Docs/_media/p-1/x.png)')
    expect(at('Other.md')).toBe('![](Wiki/Docs/_media/p-1/x.png)')
  })

  it.each([
    '---\ntitle: "[[p-1]]"\n---\n',
    '```\n[[p-1]] ![](_media/x.png)\n```\n',
    'Text `[[p-1]]` text',
    '<div>\n[[p-1]]\n</div>\n',
    '<!-- [[p-1]] -->',
    '\\[[p-1]]',
    '[[unknown]] and [[#section]]',
    '[[p-1#Not a slug]]',
    '[[p-1|p-1]]',
    'Look![[p-1]]',
    '![](https://example.org/_media/x.png)',
    '![](_media/../../secret.png)',
    '![](_media/%2e%2e/secret.png)',
  ])('leaves %j alone', (text) => {
    expect(toVault(text, context())).toBe(text)
  })

  it('returns a whole page unchanged', () => {
    const page = [
      '---\r\nid: p-1\r\ntags: [a,  b]\r\n---\r\n\r\n# Ünicode 😀 [[p-2]]\r\n',
      '*  odd   list with [[p-2#a-b|*label*]] and `[[p-2]]`\n\n',
      '> [!NOTE]\n> ![a](_media/%C3%A4.png "t") and [[nowhere]]\n\n',
      '| x |\n|---|\n| [[p-2]] ![a\\|40](_media/x.png) |\n\n',
      'Mail a@b.de, www.example.org [[p-1]]\n\n\n<b>[[p-2]]</b>\n\n[r]: <_media/a b.png>\n',
    ].join('')
    const vault = toVault(page, context())
    expect(vault).not.toBe(page)
    expect(toF451(vault, context())).toBe(page)
  })
})

describe('toF451', () => {
  const cases: [string, string, string][] = [
    ['an embedded image', '![[image.png]]', '![](_media/image.png)'],
    ['an embedded image with a size', '![[image.png|400]]', '![|400](_media/image.png)'],
    ['an embedded image with alt text', '![[my image.png|Alt]]', '![Alt](_media/my%20image.png)'],
    ['an embedded note', '![[On Linux]]', '[[p-2|On Linux: how]]'],
    ['a link without a label', '[[On Linux]]', '[[p-2|On Linux: how]]'],
    ['a heading', '[[On Linux#Erste Schritte & Übung!|x]]', '[[p-2#erste-schritte--übung|x]]'],
    ['a nested heading', '[[On Linux#One#Two|x]]', '[[p-2#two|x]]'],
    ['a block reference', '[[On Linux#^abc|x]]', '[[p-2|x]]'],
    ['an image of a moved note', '![](../../Docs/_media/p-1/x.png)', '![](_media/x.png)'],
    ['a heading in the same note', '[[#Heading]]', '[[#Heading]]'],
    ['a note that is not in f451', '[[Private note]]', '[[Private note]]'],
    ['a page id', '[[p-2]]', '[[p-2]]'],
  ]
  it.each(cases)('translates %s', (_name, vault, f451) => {
    expect(toF451(vault, context())).toBe(f451)
  })

  it('escapes a new divider in table cells', () => {
    const table = '| a |\n| --- |\n| [[On Linux]] ![[image.png\\|400]] |\n'
    expect(toF451(table, context())).toContain('| [[p-2\\|On Linux: how]] ![\\|400](_media/image.png) |')
  })
})

describe('localFiles', () => {
  it('lists files that are neither notes nor images of the page', () => {
    const text =
      '![[image.png|400]] ![x](../pics/a%20b.png) [[report.pdf]] [[On Linux]] [[Private note]] ' +
      '![](_media/p-1/x.png) `![[my image.png]]` ![](https://example.org/a.png)'
    expect(localFiles(text, context()).sort()).toEqual([
      'Attachments/image.png',
      'Attachments/report.pdf',
      'Wiki/pics/a b.png',
    ])
  })
})

describe('mediaNames', () => {
  it('lists decoded names once and no unsafe ones', () => {
    const text = '![](_media/a%20b.png) [x](_media/a%20b.png) ![](_media/%2e%2e/x.png) ![](other.png)'
    expect(mediaNames(text)).toEqual(['a b.png'])
  })
})

describe('firstHeading', () => {
  it('ignores frontmatter, code and lower levels', () => {
    expect(firstHeading('---\n# no\n---\n\n```\n# no\n```\n\n## no\n\n# The *title*\n')).toBe('The title')
    expect(firstHeading('Text')).toBeNull()
  })
})
