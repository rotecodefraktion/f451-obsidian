import { requestUrl } from 'obsidian'
import type { Http } from '../ports'

/** `requestUrl` is not bound by CORS and works on desktop and mobile. */
export const http: Http = async ({ url, method, headers, body }) => {
  const response = await requestUrl({ url, method, headers, body, throw: false })
  return {
    status: response.status,
    headers: Object.fromEntries(
      Object.entries(response.headers).map(([name, value]) => [name.toLowerCase(), value]),
    ),
    text: response.text,
    bytes: response.arrayBuffer,
  }
}
