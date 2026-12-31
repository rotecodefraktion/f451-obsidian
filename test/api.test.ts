import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { F451Client, F451Error } from '../src/api'
import type { HttpRequest, HttpResponse } from '../src/ports'
import { answer, bytesOf } from './fake-f451'

function clientWith(...answers: HttpResponse[]): { client: F451Client; requests: HttpRequest[] } {
  const requests: HttpRequest[] = []
  const client = new F451Client({
    baseUrl: 'https://wiki.test/',
    token: 'secret',
    http: async (request) => {
      requests.push(request)
      return answers.length > 1 ? answers.shift()! : answers[0]!
    },
  })
  return { client, requests }
}

const errorOf = (promise: Promise<unknown>): Promise<F451Error> =>
  promise.then(
    () => {
      throw new Error('should fail')
    },
    (error: F451Error) => error,
  )

describe('F451Client', () => {
  it('sends the token and encodes ids', async () => {
    const { client, requests } = clientWith(answer(200, '# Text'))
    const raw = await client.raw('path:docs/a/index.md')
    expect(raw.text).toBe('# Text')
    expect(requests[0]).toMatchObject({
      method: 'GET',
      url: 'https://wiki.test/api/pages/path%3Adocs%2Fa%2Findex.md/raw',
      headers: { Authorization: 'Bearer secret' },
    })
  })

  it('returns null for a missing draft', async () => {
    const { client } = clientWith(answer(404, { status: 'not_found', reason: 'None' }))
    expect(await client.getDraft('a')).toBeNull()
  })

  it('takes the SHA of a saved draft from the answer or computes it', async () => {
    expect(await clientWith(answer(200, { baseSha: 'one' })).client.saveDraft('a', 'x', 'y')).toBe('one')
    expect(await clientWith(answer(200, { sha: 'two' })).client.saveDraft('a', 'x', 'y')).toBe('two')
    expect(await clientWith(answer(200, {})).client.saveDraft('a', 'hello\n', 'y')).toBe(
      'ce013625030ba8dba906f756967f9e9ca394464a',
    )
  })

  it('uploads a file as multipart', async () => {
    const { client, requests } = clientWith(answer(200, { path: '_media/x-1.png' }))
    expect(await client.uploadMedia('a', 'x.png', bytesOf('PNG'))).toBe('x-1.png')
    const { headers, body } = requests[0]!
    const boundary = headers['Content-Type']!.replace('multipart/form-data; boundary=', '')
    expect(new TextDecoder().decode(body as ArrayBuffer)).toBe(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="x.png"\r\n` +
        `Content-Type: image/png\r\n\r\nPNG\r\n--${boundary}--\r\n`,
    )
  })

  describe('errors', () => {
    it('carry status and message of the server', async () => {
      const refused = await errorOf(clientWith(answer(409, { status: 'root_page', reason: 'No' })).client.deletePage('a'))
      expect(refused).toBeInstanceOf(F451Error)
      expect(refused).toMatchObject({ status: 409, message: 'No', fatal: false })

      const taken = await errorOf(clientWith(answer(409, { error: 'Taken' })).client.createPage('docs', 'a', 'T'))
      expect(taken.message).toBe('Taken')

      const proxy = await errorOf(clientWith(answer(502, '<html>')).client.spaces())
      expect(proxy).toMatchObject({ status: 502, message: 'f451 answered with 502.' })
    })

    it('are fatal without access or connection', async () => {
      expect((await errorOf(clientWith(answer(401)).client.spaces())).fatal).toBe(true)
      const offline = new F451Client({ baseUrl: 'https://wiki.test', token: '', http: () => Promise.reject(new Error('offline')) })
      expect(await errorOf(offline.spaces())).toMatchObject({ status: 0, fatal: true })
    })

    it('ask for a newer f451 if the page list is missing', async () => {
      const old = answer(404, { message: 'Route GET:/api/spaces/docs/pages not found', error: 'Not Found', statusCode: 404 })
      expect((await errorOf(clientWith(old).client.pages('docs'))).message).toContain('1.6')
      const unknown = answer(404, { status: 'not_found', reason: 'Unknown space' })
      expect((await errorOf(clientWith(unknown).client.pages('docs'))).message).toBe('Unknown space')
    })
  })

  describe('429', () => {
    beforeEach(() => void vi.useFakeTimers())
    afterEach(() => void vi.useRealTimers())

    it('waits as long as the server says', async () => {
      const { client, requests } = clientWith(answer(429, '', { 'retry-after': '7' }), answer(200, []))
      const spaces = client.spaces()
      await vi.advanceTimersByTimeAsync(6_900)
      expect(requests).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(200)
      expect(await spaces).toEqual([])
      expect(requests).toHaveLength(2)
    })

    it('waits at most 60 seconds and gives up after three times', async () => {
      const { client, requests } = clientWith(answer(429, { error: 'Slow down' }, { 'retry-after': '3600' }))
      const error = errorOf(client.spaces())
      await vi.advanceTimersByTimeAsync(180_000)
      expect(await error).toMatchObject({ status: 429, message: 'Slow down' })
      expect(requests).toHaveLength(4)
    })
  })
})
