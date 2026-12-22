/**
 * The signed-in eBay account: its user token, and the errors and replies that
 * every account tool shares. The token never leaves this process, and the
 * upstream tools keep using the public application token.
 */
import axios from 'axios'

const TOKEN_URL = 'https://api.ebay.com/identity/v1/oauth2/token'
const REFRESH_MARGIN_MS = 5 * 60 * 1000

export const TIMEOUT_MS = 30_000
export const RECONNECT =
  'Run services/ebay-mcp/connect-account.mjs from the self-hosted repository to sign in to eBay.'

/** A message that is safe to show: it never contains a token or credential. */
export class EbayError extends Error {
  constructor(
    message: string,
    readonly authFailed = false
  ) {
    super(message)
  }
}

let cachedToken: { value: string; expiresAt: number } | undefined
let pendingToken: Promise<string> | undefined

async function fetchUserToken(): Promise<string> {
  const refreshToken = process.env.EBAY_USER_REFRESH_TOKEN
  if (!refreshToken) {
    throw new EbayError(`No eBay account is connected yet. ${RECONNECT}`)
  }
  const credentials = Buffer.from(
    `${process.env.EBAY_CLIENT_ID}:${process.env.EBAY_CLIENT_SECRET}`
  ).toString('base64')
  try {
    const { data } = await axios.post(
      TOKEN_URL,
      new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: refreshToken
      }).toString(),
      {
        headers: {
          Authorization: `Basic ${credentials}`,
          'Content-Type': 'application/x-www-form-urlencoded'
        },
        timeout: TIMEOUT_MS
      }
    )
    cachedToken = {
      value: data.access_token,
      expiresAt: Date.now() + data.expires_in * 1000
    }
    return data.access_token
  } catch (error) {
    // Axios errors carry the request, including credentials. Report only
    // eBay's own error code.
    const code = axios.isAxiosError(error)
      ? error.response?.data?.error ?? error.response?.status ?? error.code
      : 'unknown'
    throw new EbayError(
      code === 'invalid_grant'
        ? `eBay no longer accepts the saved sign-in (it expired or was revoked). ${RECONNECT}`
        : `eBay sign-in failed (${code}).`
    )
  }
}

async function getUserToken(): Promise<string> {
  if (cachedToken && cachedToken.expiresAt - Date.now() > REFRESH_MARGIN_MS) {
    return cachedToken.value
  }
  pendingToken ??= fetchUserToken().finally(() => {
    pendingToken = undefined
  })
  return pendingToken
}

/**
 * Runs one eBay call with the user token. A rejected token means eBay did not
 * act on the call, so that is the only failure that is tried again.
 */
export async function withUserToken<T>(
  call: (token: string) => Promise<T>
): Promise<T> {
  try {
    return await call(await getUserToken())
  } catch (error) {
    if (!(error instanceof EbayError) || !error.authFailed) throw error
    cachedToken = undefined
    return call(await getUserToken())
  }
}

/** Turns a result or a failure into an MCP tool response. */
export async function reply(work: () => Promise<unknown>) {
  try {
    const result = await work()
    return {
      content: [
        { type: 'text' as const, text: JSON.stringify(result, null, 2) }
      ]
    }
  } catch (error) {
    return {
      content: [
        {
          type: 'text' as const,
          text:
            error instanceof EbayError
              ? error.message
              : 'The eBay account tool failed unexpectedly.'
        }
      ],
      isError: true
    }
  }
}

export function parseItemId(input: string): string {
  const id =
    /^(?:v1\|(\d+)\|0|(\d+)|https:\/\/(?:www\.)?ebay\.com\/itm\/(?:[^/?#]+\/)?(\d+)(?:[/?#].*)?)$/.exec(
      input.trim()
    )
  if (!id) {
    throw new EbayError(
      `"${input}" is not an eBay item number, an ebay.com/itm link, or a v1|…|0 item ID.`
    )
  }
  return id[1] ?? id[2] ?? id[3]
}
