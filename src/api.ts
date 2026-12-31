import { gitBlobSha } from './git-sha'
import type { Http, HttpRequest, HttpResponse } from './ports'

export interface SpaceInfo {
  id: string
  name: string
  canWrite: boolean
}

export interface PageInfo {
  id: string
  title: string
  /** Path of the file in the space's repository. */
  path: string
  parentId: string | null
  /** Blob SHA of the Markdown on `main`, `null` if restricted. */
  sha: string | null
  archived: boolean
  restricted: boolean
}

/** A Markdown text with its blob SHA. */
export interface PageText {
  text: string
  sha: string
}

export interface Draft {
  /** Blob SHA of the draft's content. */
  baseSha: string
  content: string
}

export interface NewPage extends Draft {
  id: string
  path: string
}

export interface ReviewInfo {
  id: string
  isDeletion: boolean
}

/** File types f451 takes as media. */
export const UPLOAD_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
}

const MAX_RETRIES = 3
const MAX_WAIT_SECONDS = 60
const DEFAULT_WAIT_SECONDS = 5

export class F451Error extends Error {
  /** `status` is 0 if the server cannot be reached. */
  constructor(
    readonly status: number,
    message: string,
    readonly body: Record<string, unknown> = {},
  ) {
    super(message)
    this.name = 'F451Error'
  }

  /** Every further request would fail, too. */
  get fatal(): boolean {
    return this.status === 0 || this.status === 401
  }
}

export interface ClientOptions {
  baseUrl: string
  token: string
  http: Http
}

type Method = HttpRequest['method']
interface Body {
  type: string
  data: string | ArrayBuffer
}

const enc = encodeURIComponent
const json = (value: unknown): Body => ({ type: 'application/json', data: JSON.stringify(value) })

export class F451Client {
  private readonly baseUrl: string
  private readonly token: string
  private readonly http: Http

  constructor(options: ClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '')
    this.token = options.token
    this.http = options.http
  }

  me(): Promise<Record<string, unknown>> {
    return this.json('GET', '/api/me')
  }

  spaces(): Promise<SpaceInfo[]> {
    return this.json('GET', '/api/spaces?canWrite=true')
  }

  async pages(spaceId: string): Promise<PageInfo[]> {
    try {
      return (await this.json<{ pages: PageInfo[] }>('GET', `/api/spaces/${enc(spaceId)}/pages`)).pages
    } catch (error) {
      if (error instanceof F451Error && error.status === 404 && error.message.startsWith('Route')) {
        throw new F451Error(404, 'This plugin needs f451 1.6 or newer.', error.body)
      }
      throw error
    }
  }

  /** The Markdown on `main`. */
  async raw(pageId: string): Promise<PageText> {
    const response = await this.request('GET', `/api/pages/${enc(pageId)}/raw`)
    return { text: response.text, sha: await gitBlobSha(response.bytes) }
  }

  /** `name` is the path below `_media/`, not encoded. */
  async media(pageId: string, name: string, from: 'main' | 'draft' = 'main'): Promise<ArrayBuffer> {
    const path = `/media/${enc(pageId)}/${name.split('/').map(enc).join('/')}`
    return (await this.request('GET', from === 'draft' ? `${path}?ref=draft` : path)).bytes
  }

  /** `null` if the page has no draft. */
  async getDraft(pageId: string): Promise<Draft | null> {
    try {
      return await this.json<Draft>('GET', `/api/pages/${enc(pageId)}/draft`)
    } catch (error) {
      if (error instanceof F451Error && error.status === 404) return null
      throw error
    }
  }

  /** Creates a draft from `main` or returns the existing one. */
  createDraft(pageId: string): Promise<Draft> {
    return this.json('POST', `/api/pages/${enc(pageId)}/draft`)
  }

  /** Returns the blob SHA of the saved draft. */
  async saveDraft(pageId: string, content: string, baseSha: string): Promise<string> {
    const saved = await this.json<{ baseSha?: string; sha?: string }>(
      'PUT',
      `/api/pages/${enc(pageId)}/draft`,
      json({ content, baseSha }),
    )
    return saved.baseSha ?? saved.sha ?? (await gitBlobSha(content))
  }

  async deleteDraft(pageId: string): Promise<void> {
    await this.request('DELETE', `/api/pages/${enc(pageId)}/draft`)
  }

  createPage(space: string, parentId: string | undefined, title: string): Promise<NewPage> {
    return this.json('POST', '/api/pages', json({ space, parentId, title }))
  }

  /** Returns the name the file got below `_media/`. */
  async uploadMedia(pageId: string, name: string, bytes: ArrayBuffer): Promise<string> {
    const { path } = await this.json<{ path: string }>(
      'POST',
      `/api/pages/${enc(pageId)}/draft/media`,
      multipart(name, bytes),
    )
    return path.replace(/^_media\//, '')
  }

  async openReview(pageId: string): Promise<void> {
    await this.request('POST', `/api/pages/${enc(pageId)}/review`, json({}))
  }

  /** Approves and merges the open review. f451 refuses if the user may not do that. */
  async release(pageId: string): Promise<void> {
    await this.request('POST', `/api/pages/${enc(pageId)}/release`, json({ note: 'Synced from Obsidian' }))
  }

  /** `review` is missing if the page was only a draft and is gone at once. */
  deletePage(pageId: string): Promise<{ ok: boolean; review?: unknown }> {
    return this.json('DELETE', `/api/pages/${enc(pageId)}`)
  }

  async reviews(spaceId: string): Promise<ReviewInfo[]> {
    return (await this.json<{ reviews: ReviewInfo[] }>('GET', `/api/spaces/${enc(spaceId)}/reviews`)).reviews
  }

  private async json<T>(method: Method, path: string, body?: Body): Promise<T> {
    const response = await this.request(method, path, body)
    try {
      return JSON.parse(response.text) as T
    } catch {
      throw new F451Error(response.status, 'The answer is not from f451. Is the address right?')
    }
  }

  private async request(method: Method, path: string, body?: Body): Promise<HttpResponse> {
    const request: HttpRequest = {
      url: this.baseUrl + path,
      method,
      headers: { Authorization: `Bearer ${this.token}` },
    }
    if (body) {
      request.headers['Content-Type'] = body.type
      request.body = body.data
    }
    for (let retries = 0; ; retries++) {
      let response: HttpResponse
      try {
        response = await this.http(request)
      } catch (error) {
        throw new F451Error(0, `f451 cannot be reached: ${error instanceof Error ? error.message : String(error)}`)
      }
      if (response.status >= 200 && response.status < 300) return response
      if (response.status !== 429 || retries === MAX_RETRIES) throw errorFrom(response)
      await sleep(waitSeconds(response) * 1000)
    }
  }
}

function waitSeconds(response: HttpResponse): number {
  const seconds = Number.parseInt(response.headers['retry-after'] ?? '', 10)
  return Number.isNaN(seconds) ? DEFAULT_WAIT_SECONDS : Math.min(Math.max(seconds, 0), MAX_WAIT_SECONDS)
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function errorFrom(response: HttpResponse): F451Error {
  let body: Record<string, unknown> = {}
  try {
    const parsed: unknown = JSON.parse(response.text)
    if (typeof parsed === 'object' && parsed !== null) body = parsed as Record<string, unknown>
  } catch {
    // Not JSON, for example the error page of a proxy.
  }
  // `message` first: Fastify's own errors carry only "Not Found" in `error`.
  const message = [body.message, body.error, body.reason].find((text) => typeof text === 'string' && text !== '')
  return new F451Error(response.status, (message as string | undefined) ?? `f451 answered with ${response.status}.`, body)
}

function multipart(name: string, bytes: ArrayBuffer): Body {
  const boundary = `----f451${Date.now()}${Math.random().toString(36).slice(2)}`
  const extension = name.slice(name.lastIndexOf('.') + 1).toLowerCase()
  const encoder = new TextEncoder()
  const head = encoder.encode(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="${name.replace(/["\\\r\n]/g, '_')}"\r\n` +
      `Content-Type: ${UPLOAD_TYPES[extension] ?? 'application/octet-stream'}\r\n\r\n`,
  )
  const tail = encoder.encode(`\r\n--${boundary}--\r\n`)
  const data = new Uint8Array(head.length + bytes.byteLength + tail.length)
  data.set(head)
  data.set(new Uint8Array(bytes), head.length)
  data.set(tail, head.length + bytes.byteLength)
  return { type: `multipart/form-data; boundary=${boundary}`, data: data.buffer }
}
