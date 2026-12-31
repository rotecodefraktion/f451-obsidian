import { readFrontmatter } from '../src/frontmatter'
import { gitBlobSha } from '../src/git-sha'
import type { Http, HttpRequest, HttpResponse } from '../src/ports'

export interface FakePage {
  id: string
  title: string
  parentId: string | null
  path: string
  text: string
  restricted?: boolean
}

const encoder = new TextEncoder()

export function bytesOf(text: string): ArrayBuffer {
  const bytes = encoder.encode(text)
  const buffer = new ArrayBuffer(bytes.length)
  new Uint8Array(buffer).set(bytes)
  return buffer
}

export function answer(status: number, body: unknown = '', headers: Record<string, string> = {}): HttpResponse {
  const text = typeof body === 'string' ? body : JSON.stringify(body)
  return { status, headers, text, bytes: bytesOf(text) }
}

/** The routes the plugin uses, for one space "docs". */
export class FakeF451 {
  spaces = [{ id: 'docs', name: 'Docs', canWrite: true }]
  main = new Map<string, FakePage>()
  drafts = new Map<string, FakePage>()
  reviews = new Set<string>()
  deletions = new Set<string>()
  /** Content by `<page id>/<name>`. */
  media = new Map<string, string>()
  /** `<method> <path>` of every request. */
  requests: string[] = []
  /** Called before a request is answered; may answer it itself. */
  intercept: (line: string) => HttpResponse | undefined = () => undefined
  /** Lines f451 adds to the frontmatter of a released page. */
  addedProperties = ''
  private nextId = 1

  constructor() {
    this.add('root', 'Docs', null).path = 'index.md'
  }

  add(id: string, title: string, parentId: string | null, body = `Text of ${title}\n`): FakePage {
    const page: FakePage = {
      id,
      title,
      parentId,
      path: this.pathFor(title, parentId),
      text: `---\nid: ${id}\ntitle: ${title}\n---\n\n${body}`,
    }
    this.main.set(id, page)
    return page
  }

  /** Merges the review of a draft. */
  release(id: string): void {
    const draft = this.drafts.get(id)!
    const text = draft.text.replace('---\n', `---\n${this.addedProperties}`)
    this.main.set(id, { ...draft, text, title: readFrontmatter(draft.text).title ?? draft.title })
    this.discard(id)
  }

  discard(id: string): void {
    this.drafts.delete(id)
    this.reviews.delete(id)
  }

  writes(): string[] {
    return this.requests.filter((line) => !line.startsWith('GET '))
  }

  http: Http = async (request) => {
    const line = `${request.method} ${request.url.replace('https://wiki.test', '')}`
    this.requests.push(line)
    return this.intercept(line) ?? (await this.respond(request))
  }

  private pathFor(title: string, parentId: string | null): string {
    const parent = parentId === null ? 'index.md' : (this.main.get(parentId) ?? this.drafts.get(parentId))!.path
    return `${parent.slice(0, -'index.md'.length)}${title.toLowerCase().replace(/ /g, '-')}/index.md`
  }

  private async respond(request: HttpRequest): Promise<HttpResponse> {
    const [, area, kind, id = '', ...rest] = new URL(request.url).pathname.split('/').map(decodeURIComponent)
    const route = `${request.method} ${kind}${rest.length > 0 ? `/${rest.join('/')}` : ''}`
    const body = typeof request.body === 'string' ? (JSON.parse(request.body) as Record<string, string>) : {}

    if (area === 'media') {
      const content = this.media.get(`${kind}/${[id, ...rest].join('/')}`)
      return content === undefined ? notFound() : answer(200, content)
    }
    switch (route) {
      case 'GET spaces':
        return answer(200, this.spaces)
      case 'GET spaces/pages':
        return answer(200, { pages: await Promise.all([...this.main.values()].map(listItem)) })
      case 'GET spaces/reviews':
        return answer(200, {
          reviews: [
            ...[...this.reviews].map((page) => ({ id: page, isDeletion: false })),
            ...[...this.deletions].map((page) => ({ id: page, isDeletion: true })),
          ],
        })
      case 'POST pages':
        return this.createPage(body.title!, body.parentId ?? null)
      case 'DELETE pages':
        if (this.main.has(id)) {
          this.deletions.add(id)
          return answer(200, { ok: true, review: { number: 1 } })
        }
        this.discard(id)
        return answer(200, { ok: true })
      case 'GET pages/raw': {
        const page = this.main.get(id)
        return page ? answer(200, page.text) : notFound()
      }
    }

    if (route === 'POST pages/release' && this.deletions.delete(id)) {
      const { path } = this.main.get(id)!
      const folder = path.slice(0, -'index.md'.length)
      for (const page of [...this.main.values()]) if (page.path.startsWith(folder)) this.main.delete(page.id)
      return answer(200, { mergeSha: 'm' })
    }

    // Everything else is about the draft of a page.
    if (route === 'POST pages/draft' && !this.drafts.has(id)) this.drafts.set(id, { ...this.main.get(id)! })
    const draft = this.drafts.get(id)
    if (!draft) return notFound()
    const sha = await gitBlobSha(draft.text)
    switch (route) {
      case 'GET pages/draft':
      case 'POST pages/draft':
        return answer(200, { branch: `draft/${id}`, baseSha: sha, content: draft.text })
      case 'PUT pages/draft':
        if (body.baseSha !== sha) {
          return answer(409, { error: 'The draft has changed', currentSha: sha, currentContent: draft.text })
        }
        draft.text = body.content!
        return answer(200, { baseSha: await gitBlobSha(draft.text) })
      case 'DELETE pages/draft':
        this.discard(id)
        return answer(204)
      case 'POST pages/draft/media': {
        const upload = new TextDecoder().decode(request.body as ArrayBuffer)
        const [, name, content] = /filename="([^"]*)"[\s\S]*?\r\n\r\n([\s\S]*)\r\n--/.exec(upload)!
        this.media.set(`${id}/${name}`, content!)
        return answer(200, { path: `_media/${name}` })
      }
      case 'POST pages/review':
        if (draft.text === this.main.get(id)?.text) {
          return answer(422, { error: 'Draft has no changes', reason: 'no_changes' })
        }
        this.reviews.add(id)
        return answer(200, { number: 1 })
      case 'POST pages/release':
        if (!this.reviews.has(id)) return answer(409, { error: 'No open review' })
        this.release(id)
        return answer(200, { mergeSha: 'm' })
    }
    return answer(404, { message: `Route ${route} not found`, error: 'Not Found', statusCode: 404 })
  }

  private async createPage(title: string, parentId: string | null): Promise<HttpResponse> {
    const path = this.pathFor(title, parentId)
    const taken = [...this.main.values(), ...this.drafts.values()].find((page) => page.path === path)
    if (taken) return answer(409, { error: 'There is already a page', pageId: taken.id })
    const id = `new-${this.nextId++}`
    const text = `---\nid: ${id}\ntitle: ${title}\n---\n\n# ${title}\n`
    this.drafts.set(id, { id, title, parentId, path, text })
    return answer(201, { id, path, baseSha: await gitBlobSha(text), content: text })
  }
}

async function listItem(page: FakePage): Promise<unknown> {
  const { id, title, path, parentId, restricted = false } = page
  return { id, title, path, parentId, archived: false, restricted, sha: restricted ? null : await gitBlobSha(page.text) }
}

function notFound(): HttpResponse {
  return answer(404, { status: 'not_found', reason: 'Not known' })
}
