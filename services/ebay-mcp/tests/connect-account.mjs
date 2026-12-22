import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'connect-'))
const saved = join(dir, 'saved')

// Stand-ins for the Railway CLI and eBay.
writeFileSync(
  join(dir, 'railway'),
  `#!/bin/sh\n[ "$2" = set ] || exit 0\necho "$@" > ${saved}\ncat >> ${saved}\n`,
  { mode: 0o755 }
)
writeFileSync(
  join(dir, 'ebay.mjs'),
  `globalThis.fetch = async (url, { body } = {}) => {
    if (url.endsWith('/oauth2/token')) {
      if (body.get('code') !== 'v^1.1#code' || body.get('redirect_uri') !== 'Ru-Name')
        return Response.json({ error: 'invalid_grant' }, { status: 400 })
      return Response.json({ access_token: 'access-secret', refresh_token: 'refresh-secret', refresh_token_expires_in: 47304000 })
    }
    if (body?.includes('<GetUserRequest'))
      return new Response('<Ack>Success</Ack><User><UserID>buyer</UserID></User>')
    if (url.endsWith('/ws/api.dll'))
      return process.env.BUYING === 'refused'
        ? new Response('<Ack>Failure</Ack><Errors><LongMessage>Not allowed.</LongMessage></Errors>')
        : new Response('<Ack>Success</Ack><WatchList><PaginationResult><TotalNumberOfEntries>14</TotalNumberOfEntries></PaginationResult></WatchList>')
    return process.env.MESSAGES === 'refused'
      ? Response.json({ errors: [{ message: 'Access denied' }] }, { status: 403 })
      : Response.json({ total: 3 })
  }`
)

function connect({ args = [], env = {}, address, save = 'y' }) {
  rmSync(saved, { force: true })
  const child = spawn(
    'node',
    [
      '--import',
      join(dir, 'ebay.mjs'),
      '/tmp/ebay-mcp/connect-account.mjs',
      ...args
    ],
    {
      env: {
        PATH: `${dir}:${process.env.PATH}`,
        EBAY_CLIENT_ID: 'client-id',
        EBAY_CLIENT_SECRET: 'client-secret',
        ...env
      }
    }
  )
  let output = ''
  let step = 0
  const read = chunk => {
    output += chunk
    if (step === 0 && output.includes('RuName: ')) {
      step = 1
      child.stdin.write('Ru-Name\n')
    }
    if (step === 1 && output.includes('Address: ')) {
      step = 2
      const link = new URL(/https:\/\/auth\.ebay\.com\S+/.exec(output)[0])
      child.stdin.write(`${address(link.searchParams)}\n`)
    }
    if (step === 2 && output.includes('Connect this account? ')) {
      step = 3
      // The name is on screen before the question.
      assert.match(output, /Account: buyer\n/)
      child.stdin.write(`${save}\n`)
    }
  }
  child.stdout.on('data', read)
  child.stderr.on('data', read)
  return new Promise(resolve =>
    child.on('close', status => {
      for (const secret of ['access-secret', 'refresh-secret', 'client-secret'])
        assert(!output.includes(secret), output)
      let stored
      try {
        stored = readFileSync(saved, 'utf8')
      } catch {}
      resolve({ status, output, stored })
    })
  )
}
const agreed = link =>
  `https://signin.ebay.com/ws/eBayISAPI.dll?ThirdPartyAuthSucessFailure&isAuthSuccessful=true&state=${link.get(
    'state'
  )}&code=v%5E1.1%23code&expires_in=299`
const STORED =
  'variable set EBAY_USER_REFRESH_TOKEN --stdin --service eBay MCP\nrefresh-secret'

const ok = await connect({
  address: link => {
    // eBay must ask who is signing in, even in a browser with a session.
    assert.equal(link.get('prompt'), 'login')
    return agreed(link)
  }
})
assert.equal(ok.status, 0, ok.output)
assert.equal(ok.stored, STORED)
assert.match(ok.output, /Watched items: 14\n  Conversations: 3\n/)

// Without message access, everything else still connects.
const partial = await connect({
  env: { MESSAGES: 'refused' },
  address: agreed
})
assert.equal(partial.stored, STORED)
assert.match(partial.output, /Conversations: not available \(Access denied\)/)
const noMessages = await connect({
  args: ['--no-messages'],
  address: link => {
    assert.equal(link.get('scope'), 'https://api.ebay.com/oauth/api_scope')
    return agreed(link)
  }
})
assert.equal(noMessages.stored, STORED)

// Nothing is saved unless this sign-in worked and was for the right account.
for (const [failure, reason] of [
  [{ address: agreed, save: 'n' }, /Nothing was saved/],
  [
    { env: { MESSAGES: 'refused', BUYING: 'refused' }, address: agreed },
    /allowed no reads/
  ],
  [{ address: () => 'https://signin.ebay.com/' }, /no authorization code/],
  [
    { address: link => agreed(link).replace(link.get('state'), 'other') },
    /different sign-in/
  ],
  [
    { address: link => agreed(link).replace('v%5E1.1', 'expired') },
    /refused the sign-in \(invalid_grant\)/
  ]
]) {
  const result = await connect(failure)
  assert.equal(result.status, 1)
  assert.equal(result.stored, undefined)
  assert.match(result.output, reason)
}

console.log('Sign-in script assertions passed')
