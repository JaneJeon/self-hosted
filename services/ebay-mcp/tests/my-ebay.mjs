import assert from 'node:assert/strict'
import axios from '/app/node_modules/axios/index.js'
import { registerActivityTools } from '/app/dist/service/my-ebay/activity.js'
import { registerMessageTools } from '/app/dist/service/my-ebay/messages.js'

const TOKEN_URL = 'https://api.ebay.com/identity/v1/oauth2/token'
const TRADING_URL = 'https://api.ebay.com/ws/api.dll'
const MESSAGE_URL = 'https://api.ebay.com/commerce/message/v1'
const LISTING_URL =
  'https://api.ebay.com/buy/browse/v1/item/get_item_by_legacy_id'
const SECRETS = [
  'synthetic-secret',
  'synthetic-refresh',
  'user-token',
  'public-token'
]

process.env.EBAY_CLIENT_ID = 'synthetic-client'
process.env.EBAY_CLIENT_SECRET = 'synthetic-secret'
delete process.env.EBAY_USER_REFRESH_TOKEN

const tools = new Map()
const server = {
  registerTool(name, config, handler) {
    tools.set(name, { config, handler })
  }
}
registerActivityTools(server)
registerMessageTools(server)
const run = async (name, input = {}) => {
  const result = await tools.get(name).handler(input)
  const text = result.content[0].text
  for (const secret of SECRETS) assert(!text.includes(secret), text)
  return result.isError ? { error: text } : JSON.parse(text)
}

// Stand-in for eBay. `replies` is the queue of responses to anything except a
// token request or a public listing, which comes from `listings`.
let calls = []
let listings = {}
let lookups = []
let grants = 0
let tokenError = null
let replies = []
const answer = call => {
  calls.push(call)
  const reply = replies.shift()
  if (reply instanceof Error) throw reply
  return { data: reply }
}
const httpError = (status, data = {}) =>
  new axios.AxiosError('refused', 'ERR', { headers: SECRETS }, null, {
    status,
    data
  })
axios.get = async (url, { headers, params }) => {
  if (url !== LISTING_URL) {
    return answer({ url, params, token: headers.Authorization })
  }
  // Public listings are read as the application, never as Jane.
  assert.equal(headers.Authorization, 'Bearer public-token')
  assert.equal(headers['X-EBAY-C-MARKETPLACE-ID'], 'EBAY_US')
  lookups.push(params.legacy_item_id)
  const data = listings[params.legacy_item_id]
  if (!data) throw httpError(404, { errors: [{ errorId: 11003 }] })
  return { data }
}
axios.post = async (url, body, { headers }) => {
  if (url === TOKEN_URL) {
    const form = new URLSearchParams(body)
    if (form.get('grant_type') === 'client_credentials') {
      return { data: { access_token: 'public-token', expires_in: 7200 } }
    }
    grants += 1
    if (tokenError) {
      throw new axios.AxiosError('denied', 'ERR', { headers }, null, tokenError)
    }
    assert.equal(form.get('grant_type'), 'refresh_token')
    assert.equal(form.get('refresh_token'), 'synthetic-refresh')
    assert.equal(
      headers.Authorization,
      `Basic ${btoa('synthetic-client:synthetic-secret')}`
    )
    return { data: { access_token: `user-token-${grants}`, expires_in: 7200 } }
  }
  if (url === TRADING_URL) {
    assert.equal(headers['X-EBAY-API-SITEID'], '0')
    return answer({
      call: headers['X-EBAY-API-CALL-NAME'],
      token: headers['X-EBAY-API-IAF-TOKEN'],
      body
    })
  }
  return answer({ url, body, token: headers.Authorization })
}
const xml = (call, body, ack = 'Success') =>
  `<?xml version="1.0" encoding="UTF-8"?><${call}Response xmlns="urn:ebay:apis:eBLBaseComponents"><Timestamp>2026-12-22T04:00:00.000Z</Timestamp><Ack>${ack}</Ack>${body}</${call}Response>`
const failure = (call, message, code) =>
  xml(
    call,
    `<Errors><ShortMessage>x</ShortMessage><LongMessage>${message}</LongMessage><ErrorCode>${code}</ErrorCode><SeverityCode>Error</SeverityCode></Errors>`,
    'Failure'
  )
const reset = () => {
  calls = []
  lookups = []
  replies = []
}

// Clients decide what to ask the user about from these hints.
assert.deepEqual(
  [...tools].map(
    ([
      name,
      {
        config: { annotations }
      }
    ]) => [name, annotations.readOnlyHint, annotations.destructiveHint]
  ),
  [
    ['get_my_ebay_activity', true, undefined],
    ['add_to_ebay_watchlist', false, false],
    ['remove_from_ebay_watchlist', false, true],
    ['list_ebay_conversations', true, undefined],
    ['read_ebay_conversation', true, undefined],
    ['send_ebay_message', false, true]
  ]
)

// Before Jane signs in, tools explain what is missing and never call eBay.
assert.match((await run('get_my_ebay_activity')).error, /connect-account\.mjs/)
assert.equal(grants + calls.length, 0)
process.env.EBAY_USER_REFRESH_TOKEN = 'synthetic-refresh'

// All five lists, with one entry where eBay's parser would return an object.
// eBay itself reports 0 bids and seller numbers, so both come from the public
// listing. Item 4 is no longer public.
listings = {
  110000000002: { seller: { username: 'watched-shop' }, bidCount: 3 },
  110000000003: { seller: { username: 'bid-shop' }, bidCount: 21 },
  110000000005: { seller: { username: 'offer-shop' } }
}
replies = [
  xml(
    'GetMyeBayBuying',
    `<WatchList><ItemArray>
      <Item><ItemID>110000000001</ItemID><Title>Lens &amp; cap &#39;boxed&#39;</Title><TimeLeft>P1DT2H</TimeLeft><Seller><UserID>watched-shop</UserID></Seller><ListingType>FixedPriceItem</ListingType>
        <SellingStatus><CurrentPrice currencyID="USD">10.00</CurrentPrice></SellingStatus></Item>
      <Item><ItemID>110000000002</ItemID><Title>Second</Title><Seller><UserID>watched-shop</UserID></Seller><ListingType>Chinese</ListingType><SellingStatus><BidCount>0</BidCount></SellingStatus></Item>
    </ItemArray><PaginationResult><TotalNumberOfPages>1</TotalNumberOfPages><TotalNumberOfEntries>2</TotalNumberOfEntries></PaginationResult></WatchList>
    <BidList><ItemArray>
      <Item><ItemID>110000000003</ItemID><Title>Winning one</Title><Seller><UserID>1000000001</UserID></Seller><ListingType>Chinese</ListingType>
        <BiddingDetails><MaxBid currencyID="USD">55.50</MaxBid><QuantityBid>2</QuantityBid><Winning>true</Winning></BiddingDetails>
        <ListingDetails><EndTime>2026-12-23T01:00:00.000Z</EndTime></ListingDetails>
        <SellingStatus><BidCount>0</BidCount><CurrentPrice currencyID="USD">41.00</CurrentPrice><HighBidder><UserID>me</UserID></HighBidder><ReserveMet>true</ReserveMet></SellingStatus></Item>
      <Item><ItemID>110000000004</ItemID><Title>Outbid</Title><Seller><UserID>1000000002</UserID></Seller><SellingStatus><BidCount>0</BidCount></SellingStatus><BiddingDetails><MaxBid currencyID="USD">20.00</MaxBid></BiddingDetails></Item>
    </ItemArray><PaginationResult><TotalNumberOfPages>1</TotalNumberOfPages><TotalNumberOfEntries>2</TotalNumberOfEntries></PaginationResult></BidList>
    <BestOfferList><ItemArray><Item><ItemID>110000000005</ItemID><Title>Offer</Title>
      <BestOfferDetails><BestOffer currencyID="USD">80.00</BestOffer><BestOfferStatus>Countered</BestOfferStatus></BestOfferDetails></Item></ItemArray>
      <PaginationResult><TotalNumberOfPages>1</TotalNumberOfPages><TotalNumberOfEntries>1</TotalNumberOfEntries></PaginationResult></BestOfferList>
    <WonList><OrderTransactionArray>
      <OrderTransaction><Transaction><Item><ItemID>110000000006</ItemID><Title>Won alone</Title><Seller><UserID>shop</UserID></Seller></Item>
        <QuantityPurchased>1</QuantityPurchased><TotalTransactionPrice currencyID="USD">30.00</TotalTransactionPrice><TotalPrice currencyID="USD">33.00</TotalPrice><PaidTime>2026-12-20T00:00:00.000Z</PaidTime></Transaction></OrderTransaction>
      <OrderTransaction><Transaction><Item><ItemID>110000000009</ItemID><Title>Refunded</Title><Seller><UserID>shop</UserID></Seller></Item>
        <TotalTransactionPrice currencyID="USD">90.00</TotalTransactionPrice><TotalPrice currencyID="USD">0.0</TotalPrice><BuyerPaidStatus>PaidWithPayPal</BuyerPaidStatus></Transaction></OrderTransaction>
      <OrderTransaction><Order><OrderID>order-1</OrderID><Total currencyID="USD">70.00</Total><ShippedTime>2026-12-21T00:00:00.000Z</ShippedTime><TransactionArray>
        <Transaction><Item><ItemID>110000000007</ItemID><Title>Combined A</Title></Item></Transaction>
        <Transaction><Item><ItemID>110000000008</ItemID><Title>Combined B</Title></Item></Transaction>
      </TransactionArray></Order></OrderTransaction>
    </OrderTransactionArray><PaginationResult><TotalNumberOfPages>1</TotalNumberOfPages><TotalNumberOfEntries>2</TotalNumberOfEntries></PaginationResult></WonList>`
  )
]
const all = await run('get_my_ebay_activity')
assert.equal(all.asOf, '2026-12-22T04:00:00.000Z')
assert.deepEqual(all.watching.items[0], {
  itemId: '110000000001',
  title: "Lens & cap 'boxed'",
  url: 'https://www.ebay.com/itm/110000000001',
  listingType: 'FixedPriceItem',
  currentPrice: { value: '10.00', currency: 'USD' },
  timeLeft: 'P1DT2H',
  seller: 'watched-shop'
})
assert.equal(all.watching.items[1].bidCount, 3)
assert.deepEqual(
  all.bidding.items.map(i => [i.itemId, i.myMaxBid.value, i.winning]),
  [
    ['110000000003', '55.50', true],
    ['110000000004', '20.00', false]
  ]
)
assert.deepEqual(
  all.bidding.items.map(i => [i.seller, i.bidCount]),
  [
    ['bid-shop', 21],
    [undefined, undefined]
  ]
)
assert.equal(all.offers.items[0].offerStatus, 'Countered')
assert.equal(all.offers.items[0].myOffer.value, '80.00')
assert.equal(all.offers.items[0].seller, 'offer-shop')
assert.deepEqual(
  all.won.items
    .slice(0, 2)
    .map(i => [i.price.value, i.totalAfterRefunds.value]),
  [
    ['30.00', '33.00'],
    ['90.00', '0.0']
  ]
)
assert.deepEqual(
  all.won.items.map(i => [i.itemId, i.orderId, i.shippedAt]),
  [
    ['110000000006', undefined, undefined],
    ['110000000009', undefined, undefined],
    ['110000000007', 'order-1', '2026-12-21T00:00:00.000Z'],
    ['110000000008', 'order-1', '2026-12-21T00:00:00.000Z']
  ]
)
assert.deepEqual(all.lost, { total: 0, pages: 0, items: [] })
// The combined order in this response names no seller, so it is looked up too.
assert.deepEqual(lookups, [
  '110000000002',
  '110000000003',
  '110000000004',
  '110000000005',
  '110000000007',
  '110000000008'
])
assert.equal(calls[0].call, 'GetMyeBayBuying')
assert.deepEqual(
  [...calls[0].body.matchAll(/<(\w+List)><Include>true/g)].map(m => m[1]),
  ['WatchList', 'BidList', 'BestOfferList', 'WonList', 'LostList']
)

// Asking for one list excludes the rest, and the token is reused.
reset()
replies = [xml('GetMyeBayBuying', '')]
assert.deepEqual(
  Object.keys(await run('get_my_ebay_activity', { lists: ['lost'], days: 7 })),
  ['asOf', 'lost']
)
assert.match(
  calls[0].body,
  /<LostList><Include>true<\/Include><DurationInDays>7</
)
assert.match(calls[0].body, /<BidList><Include>false</)
assert.equal(grants, 1)

// eBay answers a page past the end with the whole watchlist.
replies = [
  xml(
    'GetMyeBayBuying',
    '<WatchList><ItemArray><Item><ItemID>110000000001</ItemID></Item></ItemArray><PaginationResult><TotalNumberOfPages>1</TotalNumberOfPages><TotalNumberOfEntries>1</TotalNumberOfEntries></PaginationResult></WatchList>'
  )
]
assert.deepEqual(
  (await run('get_my_ebay_activity', { lists: ['watching'], page: 2 }))
    .watching,
  { total: 1, pages: 1, items: [] }
)

// Watchlist changes accept links and IDs, once each, and report refusals.
reset()
replies = [
  xml(
    'AddToWatchList',
    '<Errors><LongMessage>Item has ended.</LongMessage><ErrorCode>1</ErrorCode><SeverityCode>Error</SeverityCode></Errors><WatchListCount>12</WatchListCount><WatchListMaximum>400</WatchListMaximum>',
    'PartialFailure'
  )
]
assert.deepEqual(
  await run('add_to_ebay_watchlist', {
    itemIds: [
      '110000000001',
      'v1|110000000001|0',
      'https://www.ebay.com/itm/some-title/110000000002?hash=x'
    ]
  }),
  {
    result: 'PartialFailure',
    requested: ['110000000001', '110000000002'],
    problems: ['Item has ended. (1)'],
    watchlistCount: 12,
    watchlistMaximum: 400
  }
)
assert.match(
  calls[0].body,
  /<ItemID>110000000001<\/ItemID><ItemID>110000000002<\/ItemID><\/AddToWatchListRequest>$/
)

// Anything that is not one plain listing is refused before eBay is called.
reset()
for (const bad of [
  'v1|110000000001|555',
  'https://ebay.com.evil.example/itm/1',
  '1</ItemID><RemoveAllItems>true</RemoveAllItems>'
]) {
  assert.match(
    (await run('remove_from_ebay_watchlist', { itemIds: [bad] })).error,
    /is not an eBay item number/
  )
}
assert.equal(calls.length, 0)

// A rejected token is replaced once. Any other failure is not retried.
replies = [
  failure('RemoveFromWatchList', 'Invalid IAF token.', 21916984),
  xml('RemoveFromWatchList', '<WatchListCount>11</WatchListCount>')
]
assert.equal(
  (await run('remove_from_ebay_watchlist', { itemIds: ['110000000001'] }))
    .watchlistCount,
  11
)
assert.deepEqual(
  calls.map(c => c.token),
  ['user-token-1', 'user-token-2']
)
reset()
replies = [failure('GetMyeBayBuying', 'Internal error.', 10007)]
assert.match(
  (await run('get_my_ebay_activity')).error,
  /rejected by eBay: Internal error\. \(10007\)/
)
replies = [new axios.AxiosError('timeout', 'ECONNABORTED')]
assert.match((await run('get_my_ebay_activity')).error, /no response from eBay/)
assert.equal(calls.length, 2)

// Conversations are filtered and paged the way eBay expects, with previews.
reset()
const long = 'x'.repeat(400)
replies = [
  {
    total: 51,
    conversations: [
      {
        conversationId: 'c/1',
        conversationTitle: ' About a lens',
        conversationStatus: 'ACTIVE',
        referenceType: 'LISTING',
        referenceId: '110000000001',
        createdDate: '2026-12-01T00:00:00.000Z',
        unreadCount: 2,
        latestMessage: {
          messageId: 'm1',
          senderUsername: 'shop',
          recipientUsername: 'me',
          messageBody: long,
          readStatus: false
        }
      }
    ]
  },
  {
    conversationTitle: 'About a lens',
    total: 1,
    messages: [
      { messageId: 'm1', senderUsername: 'shop', messageBody: '1 < 2, <b> ok' }
    ]
  },
  {
    messages: [
      {
        messageBody: `<!DOCTYPE html><html><head><style>.a{color:red}</style></head><body><table>
          <tr><td><a href="https://rover.example/track"><img src="logo.png" alt="eBay"></a></td></tr>
          <tr><td><div>Hi \u034f \u200c\u00a0\u034f \u200c\u00a0</div><h1>Your offer was accepted</h1><p>Pay by&nbsp;Dec 24 &amp; enjoy.</p>
          <a href="https://rover.example/pay">Pay now</a></td></tr></table></body></html>`
      },
      { messageBody: 'Plain\nnotice' }
    ]
  }
]
const inbox = await run('list_ebay_conversations', {
  item: 'https://www.ebay.com/itm/110000000001',
  page: 3
})
assert.equal(calls[0].url, `${MESSAGE_URL}/conversation`)
assert.deepEqual(JSON.parse(JSON.stringify(calls[0].params)), {
  conversation_type: 'FROM_MEMBERS',
  reference_type: 'LISTING',
  reference_id: '110000000001',
  limit: 25,
  offset: 50
})
assert.equal(inbox.conversations[0].title, 'About a lens')
assert.equal(inbox.conversations[0].unread, 2)
assert.equal(inbox.conversations[0].itemId, '110000000001')
assert.equal(inbox.conversations[0].latestAt, '2026-12-01T00:00:00.000Z')
assert.equal(inbox.conversations[0].latest.from, 'shop')
assert.equal(inbox.conversations[0].latest.text.length, 301)
const thread = await run('read_ebay_conversation', { conversationId: 'c/1' })
assert.equal(calls[1].url, `${MESSAGE_URL}/conversation/c%2F1`)
assert.equal(calls[1].params.conversation_type, 'FROM_MEMBERS')
assert.equal(thread.messages[0].text, '1 < 2, <b> ok')

// eBay's own notices arrive as HTML emails and are returned as plain text.
const notice = await run('read_ebay_conversation', {
  conversationId: 'c2',
  sender: 'ebay'
})
assert.equal(calls[2].params.conversation_type, 'FROM_EBAY')
assert.deepEqual(
  notice.messages.map(m => m.text),
  [
    'Hi\n\nYour offer was accepted\n\nPay by Dec 24 & enjoy.\n\nPay now',
    'Plain\nnotice'
  ]
)

// A message goes to one recipient, about one listing.
reset()
for (const target of [{}, { conversationId: 'c1', username: 'shop' }]) {
  assert.match(
    (await run('send_ebay_message', { text: 'Hi', ...target })).error,
    /either conversationId/
  )
}
assert.equal(calls.length, 0)
replies = [{ messageId: 'm2', recipientUserName: 'shop', messageBody: 'Hi' }]
assert.deepEqual(
  await run('send_ebay_message', {
    text: 'Hi',
    username: 'shop',
    item: '110000000001'
  }),
  { sent: true, messageId: 'm2', to: 'shop', text: 'Hi' }
)
assert.equal(calls[0].url, `${MESSAGE_URL}/send_message`)
assert.deepEqual(JSON.parse(JSON.stringify(calls[0].body)), {
  messageText: 'Hi',
  otherPartyUsername: 'shop',
  reference: { referenceType: 'LISTING', referenceId: '110000000001' }
})

// A message is sent again only when eBay rejected the token. When the outcome
// is unknown it is never repeated, and the reply says so.
reset()
replies = [httpError(401), { messageId: 'm3' }]
assert.equal(
  (await run('send_ebay_message', { text: 'Hi', conversationId: 'c1' }))
    .messageId,
  'm3'
)
assert.equal(calls.length, 2)
assert.notEqual(calls[0].token, calls[1].token)
for (const unknown of [
  httpError(500),
  new axios.AxiosError('timeout', 'ECONNABORTED')
]) {
  reset()
  replies = [unknown]
  assert.match(
    (await run('send_ebay_message', { text: 'Hi', conversationId: 'c1' }))
      .error,
    /may have been sent/
  )
  assert.equal(calls.length, 1)
}
reset()
replies = [
  httpError(400, {
    errors: [{ errorId: 355006, message: 'Invalid otherPartyUsername.' }]
  }),
  httpError(403)
]
assert.equal(
  (await run('send_ebay_message', { text: 'Hi', username: 'nobody' })).error,
  'Sending the message failed: Invalid otherPartyUsername. (355006).'
)
assert.match(
  (await run('list_ebay_conversations')).error,
  /message permission.*connect-account\.mjs/
)

// An expired sign-in says so, without echoing credentials.
reset()
tokenError = { status: 400, data: { error: 'invalid_grant' } }
replies = [failure('GetMyeBayBuying', 'Auth token is invalid.', 931)]
assert.match(
  (await run('get_my_ebay_activity')).error,
  /expired or was revoked.*connect-account\.mjs/
)

console.log('eBay account tool assertions passed')
