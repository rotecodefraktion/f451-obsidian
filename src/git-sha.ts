/** The SHA-1 Git gives a file with this content. */
export async function gitBlobSha(content: string | ArrayBuffer): Promise<string> {
  const encoder = new TextEncoder()
  const body = typeof content === 'string' ? encoder.encode(content) : new Uint8Array(content)
  const head = encoder.encode(`blob ${body.length}\0`)
  const blob = new Uint8Array(head.length + body.length)
  blob.set(head)
  blob.set(body, head.length)
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-1', blob))
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('')
}
