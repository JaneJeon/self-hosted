/**
 * Connects an eBay account to the eBay MCP. Run it once after the first
 * deployment, and again when the tools say the sign-in expired:
 *
 *   direnv exec services/ebay-mcp node services/ebay-mcp/connect-account.mjs
 *
 * You sign in and agree on eBay's own page. The resulting refresh token goes
 * straight into Railway and is never printed or written to disk.
 */
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createInterface } from 'node:readline/promises'

const ACCOUNT_SCOPE = 'https://api.ebay.com/oauth/api_scope'
const MESSAGE_SCOPE = 'https://api.ebay.com/oauth/api_scope/commerce.message'

function stop(message) {
  console.error(message)
  process.exit(1)
}

function railway(args, input) {
  // The CLI's normal output can include values, so only its errors are shown.
  const { status } = spawnSync(
    'railway',
    ['variable', ...args, '--service', 'eBay MCP'],
    { input, stdio: ['pipe', 'ignore', 'inherit'] }
  )
  return status === 0
}

async function trade(call, body, accessToken) {
  const response = await fetch('https://api.ebay.com/ws/api.dll', {
    method: 'POST',
    headers: {
      'Content-Type': 'text/xml',
      'X-EBAY-API-CALL-NAME': call,
      'X-EBAY-API-COMPATIBILITY-LEVEL': '1489',
      'X-EBAY-API-SITEID': '0',
      'X-EBAY-API-IAF-TOKEN': accessToken
    },
    body: `<?xml version="1.0" encoding="utf-8"?><${call}Request xmlns="urn:ebay:apis:eBLBaseComponents">${body}</${call}Request>`
  })
  const xml = await response.text()
  if (!/<Ack>(Success|Warning)<\/Ack>/.test(xml)) {
    const reason = /<LongMessage>(.*?)<\/LongMessage>/.exec(xml)?.[1]
    throw new Error(reason ?? `HTTP ${response.status}`)
  }
  return xml
}

async function accountName(accessToken) {
  const xml = await trade('GetUser', '', accessToken)
  return /<UserID>(.*?)<\/UserID>/.exec(xml)?.[1] ?? 'eBay gave no name'
}

async function watchlistSize(accessToken) {
  const xml = await trade(
    'GetMyeBayBuying',
    '<DetailLevel>ReturnAll</DetailLevel><WatchList><Include>true</Include></WatchList>',
    accessToken
  )
  return /<WatchList>.*?<TotalNumberOfEntries>(\d+)/s.exec(xml)?.[1] ?? '0'
}

async function conversationCount(accessToken) {
  const response = await fetch(
    'https://api.ebay.com/commerce/message/v1/conversation?conversation_type=FROM_MEMBERS&limit=1',
    { headers: { Authorization: `Bearer ${accessToken}` } }
  )
  const body = await response.json().catch(() => ({}))
  if (!response.ok) {
    throw new Error(body.errors?.[0]?.message ?? `HTTP ${response.status}`)
  }
  return body.total ?? 0
}

async function check(label, read) {
  try {
    console.log(`  ${label}: ${await read()}`)
    return true
  } catch (error) {
    console.log(`  ${label}: not available (${error.message})`)
    return false
  }
}

const { EBAY_CLIENT_ID, EBAY_CLIENT_SECRET } = process.env
if (!EBAY_CLIENT_ID || !EBAY_CLIENT_SECRET) {
  stop(
    'The eBay keys are missing. Run this through "direnv exec services/ebay-mcp".'
  )
}
if (!railway(['list', '--json'])) {
  stop(
    'The Railway CLI cannot reach the eBay MCP service. Sign in to it first.'
  )
}

const withMessages = !process.argv.includes('--no-messages')
const terminal = createInterface({
  input: process.stdin,
  output: process.stdout
})

console.log(`
1. Open https://developer.ebay.com/my/keys and click "User Tokens" next to the
   production App ID. Under "Get a Token from eBay via Your Application", copy
   the RuName. If there is none, the page has a link to add one.
`)
const ruName = (await terminal.question('RuName: ')).trim()

const state = randomBytes(16).toString('hex')
const consent = new URL('https://auth.ebay.com/oauth2/authorize')
consent.search = new URLSearchParams({
  client_id: EBAY_CLIENT_ID,
  redirect_uri: ruName,
  response_type: 'code',
  scope: withMessages ? `${ACCOUNT_SCOPE} ${MESSAGE_SCOPE}` : ACCOUNT_SCOPE,
  state,
  // Without this, eBay reuses whichever account the browser is signed in to.
  prompt: 'login'
})
console.log(`
2. Open this link, sign in with the account you buy with, and agree. It can be
   a different account from the developer one.

${consent}

   If eBay says the scope is invalid, this application may not use messages.
   Start again with --no-messages to connect everything else.

3. eBay then shows a page saying you can close the window. Copy that page's
   full address within five minutes.
`)
const address = (await terminal.question('Address: ')).trim()

const answer = URL.canParse(address) ? new URL(address).searchParams : undefined
if (!answer?.get('code')) {
  stop('That address has no authorization code. Nothing was saved.')
}
if (answer.get('state') !== state) {
  stop('That address belongs to a different sign-in. Nothing was saved.')
}

const response = await fetch('https://api.ebay.com/identity/v1/oauth2/token', {
  method: 'POST',
  headers: {
    Authorization: `Basic ${Buffer.from(
      `${EBAY_CLIENT_ID}:${EBAY_CLIENT_SECRET}`
    ).toString('base64')}`
  },
  body: new URLSearchParams({
    grant_type: 'authorization_code',
    code: answer.get('code'),
    redirect_uri: ruName
  })
})
const token = await response.json().catch(() => ({}))
if (!token.refresh_token) {
  stop(
    `eBay refused the sign-in (${
      token.error ?? `HTTP ${response.status}`
    }). Nothing was saved.`
  )
}

console.log('\nSigned in. Reading the account:')
await check('Account', () => accountName(token.access_token))
const checks = [
  await check('Watched items', () => watchlistSize(token.access_token))
]
if (withMessages) {
  checks.push(
    await check('Conversations', () => conversationCount(token.access_token))
  )
}
if (!checks.includes(true)) {
  stop('eBay accepted the sign-in but allowed no reads. Nothing was saved.')
}
const save = await terminal.question('\nConnect this account? (y/n) ')
terminal.close()
if (!/^y(es)?$/i.test(save.trim())) stop('Nothing was saved.')
if (
  !railway(['set', 'EBAY_USER_REFRESH_TOKEN', '--stdin'], token.refresh_token)
) {
  stop('Railway did not save the sign-in.')
}
const expires = new Date(Date.now() + token.refresh_token_expires_in * 1000)
console.log(
  `\nSaved. Railway is restarting the eBay MCP. This sign-in lasts until ${expires.toDateString()}.`
)
