/**
 * What the signed-in user is bidding on, their Best Offers, watchlist, wins and
 * losses, plus adding and removing watched listings.
 */
import { type McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import axios from 'axios'
import { XMLParser } from 'fast-xml-parser'
import { z } from 'zod'
import { getAccessToken } from '../../helper/token-manager.js'
import {
  EbayError,
  parseItemId,
  reply,
  TIMEOUT_MS,
  withUserToken
} from './session.js'

const TRADING_URL = 'https://api.ebay.com/ws/api.dll'
const TRADING_VERSION = '1489'
const LISTING_URL =
  'https://api.ebay.com/buy/browse/v1/item/get_item_by_legacy_id'
const LOOKUP_TIMEOUT_MS = 10_000
const LOOKUPS_AT_ONCE = 20

type Xml = Record<string, unknown>

// Item IDs and prices stay strings, so long IDs and "10.00" survive unchanged.
const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@',
  parseTagValue: false,
  parseAttributeValue: false,
  // Titles arrive with numeric entities such as &#39;.
  htmlEntities: true,
  isArray: name =>
    ['Item', 'OrderTransaction', 'Transaction', 'Errors'].includes(name)
})

function errorsOf(response: Xml): string[] {
  return ((response.Errors as Xml[] | undefined) ?? [])
    .filter(error => error.SeverityCode !== 'Warning')
    .map(
      error => `${error.LongMessage ?? error.ShortMessage} (${error.ErrorCode})`
    )
}

async function send(token: string, call: string, body: string): Promise<Xml> {
  let data: string
  try {
    ;({ data } = await axios.post(
      TRADING_URL,
      `<?xml version="1.0" encoding="utf-8"?><${call}Request xmlns="urn:ebay:apis:eBLBaseComponents">${body}</${call}Request>`,
      {
        headers: {
          'Content-Type': 'text/xml',
          'X-EBAY-API-CALL-NAME': call,
          'X-EBAY-API-COMPATIBILITY-LEVEL': TRADING_VERSION,
          'X-EBAY-API-SITEID': '0',
          'X-EBAY-API-IAF-TOKEN': token
        },
        responseType: 'text',
        timeout: TIMEOUT_MS
      }
    ))
  } catch (error) {
    const status = axios.isAxiosError(error)
      ? error.response?.status
      : undefined
    throw new EbayError(
      `${call} failed (${
        status ? `HTTP ${status}` : 'no response from eBay'
      }).`,
      status === 401
    )
  }
  const response = parser.parse(data)[`${call}Response`] as Xml | undefined
  if (!response) throw new EbayError(`${call} returned an unexpected response.`)
  if (response.Ack === 'Failure') {
    const message = errorsOf(response).join('; ')
    throw new EbayError(
      `${call} was rejected by eBay: ${message}`,
      /\b(IAF|auth) token\b/i.test(message)
    )
  }
  return response
}

function trade(call: string, body: string): Promise<Xml> {
  return withUserToken(token => send(token, call, body))
}

function at(node: unknown, path: string): any {
  return path
    .split('.')
    .reduce<any>((value, key) => (value == null ? value : value[key]), node)
}

function money(node: unknown, path: string) {
  const amount = at(node, path)
  if (amount == null) return undefined
  return typeof amount === 'object'
    ? { value: amount['#text'], currency: amount['@currencyID'] }
    : { value: amount }
}

function flag(node: unknown, path: string) {
  const value = at(node, path)
  return value == null ? undefined : value === 'true'
}

function count(node: unknown, path: string) {
  const value = at(node, path)
  return value == null ? undefined : Number(value)
}

function identity(item: Xml) {
  return {
    itemId: item.ItemID,
    title: item.Title,
    url: item.ItemID && `https://www.ebay.com/itm/${item.ItemID}`
  }
}

function listing(item: Xml) {
  return {
    ...identity(item),
    listingType: item.ListingType,
    currentPrice: money(item, 'SellingStatus.CurrentPrice'),
    buyItNowPrice: money(item, 'BuyItNowPrice'),
    endsAt: at(item, 'ListingDetails.EndTime'),
    timeLeft: item.TimeLeft
  }
}

function watched(item: Xml) {
  return { ...listing(item), seller: at(item, 'Seller.UserID') }
}

function bid(item: Xml) {
  return {
    ...listing(item),
    myMaxBid: money(item, 'BiddingDetails.MaxBid'),
    // eBay sends Winning only for the current high bidder of a live auction.
    winning: flag(item, 'BiddingDetails.Winning') ?? false,
    highBidder: at(item, 'SellingStatus.HighBidder.UserID'),
    reserveMet: flag(item, 'SellingStatus.ReserveMet')
  }
}

function offer(item: Xml) {
  return {
    ...listing(item),
    myOffer: money(item, 'BestOfferDetails.BestOffer'),
    offerStatus: at(item, 'BestOfferDetails.BestOfferStatus')
  }
}

function lost(item: Xml) {
  return { ...listing(item), myMaxBid: money(item, 'BiddingDetails.MaxBid') }
}

function won(transaction: Xml, order?: Xml) {
  const item = (at(transaction, 'Item') as Xml[] | undefined)?.[0] ?? {}
  return {
    ...identity(item),
    seller: at(item, 'Seller.UserID') ?? order?.SellerUserID,
    orderId: order?.OrderID,
    quantity: count(transaction, 'QuantityPurchased'),
    price: money(transaction, 'TotalTransactionPrice'),
    totalAfterRefunds:
      money(transaction, 'TotalPrice') ?? money(order, 'Total'),
    paymentStatus: transaction.BuyerPaidStatus,
    wonAt: transaction.CreatedDate ?? at(item, 'ListingDetails.EndTime'),
    paidAt: transaction.PaidTime ?? order?.PaidTime,
    shippedAt: transaction.ShippedTime ?? order?.ShippedTime
  }
}

function items(list: unknown): Xml[] {
  return at(list, 'ItemArray.Item') ?? []
}

/** A win arrives either on its own or inside a combined order. */
function wins(list: unknown) {
  const entries: Xml[] =
    at(list, 'OrderTransactionArray.OrderTransaction') ?? []
  return entries.flatMap(entry => {
    const order = entry.Order as Xml | undefined
    const inOrder: Xml[] = at(order, 'TransactionArray.Transaction') ?? []
    const alone = (entry.Transaction as Xml[] | undefined) ?? []
    return [
      ...inOrder.map(transaction => won(transaction, order)),
      ...alone.map(transaction => won(transaction))
    ]
  })
}

type Entry = { itemId?: unknown; seller?: unknown; listingType?: unknown }

/** Reads the public listing. eBay drops many listings once they end. */
async function publicDetails(itemId: string) {
  try {
    const { data } = await axios.get(LISTING_URL, {
      headers: {
        Authorization: `Bearer ${await getAccessToken()}`,
        'X-EBAY-C-MARKETPLACE-ID': 'EBAY_US'
      },
      params: { legacy_item_id: itemId },
      timeout: LOOKUP_TIMEOUT_MS
    })
    return { seller: data.seller?.username, bidCount: data.bidCount }
  } catch {
    return undefined
  }
}

/**
 * GetMyeBayBuying reports 0 bids on auctions that have many, and outside the
 * watchlist and wins it names sellers by number. The public listing has both.
 */
async function addPublicDetails(entries: Entry[]) {
  const incomplete = entries.filter(
    entry => entry.itemId && (!entry.seller || entry.listingType === 'Chinese')
  )
  for (let i = 0; i < incomplete.length; i += LOOKUPS_AT_ONCE) {
    await Promise.all(
      incomplete.slice(i, i + LOOKUPS_AT_ONCE).map(async entry => {
        Object.assign(entry, await publicDetails(String(entry.itemId)))
      })
    )
  }
}

// In the order eBay's schema declares them. `period` marks the lists that
// accept DurationInDays.
const LISTS = {
  watching: {
    element: 'WatchList',
    period: false,
    read: (list: unknown) => items(list).map(watched)
  },
  bidding: {
    element: 'BidList',
    period: false,
    read: (list: unknown) => items(list).map(bid)
  },
  offers: {
    element: 'BestOfferList',
    period: true,
    read: (list: unknown) => items(list).map(offer)
  },
  won: { element: 'WonList', period: true, read: wins },
  lost: {
    element: 'LostList',
    period: true,
    read: (list: unknown) => items(list).map(lost)
  }
} as const

type ListName = keyof typeof LISTS
const LIST_NAMES = Object.keys(LISTS) as [ListName, ...ListName[]]

async function readActivity(input: {
  lists?: ListName[]
  days?: number
  page?: number
  perPage?: number
}) {
  const wanted = new Set(input.lists ?? LIST_NAMES)
  const page = input.page ?? 1
  const body = LIST_NAMES.map(name => {
    const { element, period } = LISTS[name]
    if (!wanted.has(name)) {
      return `<${element}><Include>false</Include></${element}>`
    }
    return [
      `<${element}><Include>true</Include>`,
      period ? `<DurationInDays>${input.days ?? 30}</DurationInDays>` : '',
      `<Pagination><EntriesPerPage>${input.perPage ?? 25}</EntriesPerPage>`,
      `<PageNumber>${page}</PageNumber></Pagination></${element}>`
    ].join('')
  }).join('')
  const response = await trade(
    'GetMyeBayBuying',
    `<DetailLevel>ReturnAll</DetailLevel>${body}`
  )
  const result: Record<string, unknown> = { asOf: response.Timestamp }
  const entries: Entry[] = []
  for (const name of LIST_NAMES) {
    if (!wanted.has(name)) continue
    const list = response[LISTS[name].element]
    const pages = count(list, 'PaginationResult.TotalNumberOfPages') ?? 0
    // Past its last page, eBay sends the whole watchlist again.
    const pastEnd = page > Math.max(pages, 1)
    const found = pastEnd ? [] : LISTS[name].read(list)
    entries.push(...found)
    result[name] = {
      total: count(list, 'PaginationResult.TotalNumberOfEntries') ?? 0,
      pages,
      items: found
    }
  }
  await addPublicDetails(entries)
  return result
}

async function changeWatchlist(call: string, inputs: string[]) {
  const ids = [...new Set(inputs.map(parseItemId))]
  const response = await trade(
    call,
    ids.map(id => `<ItemID>${id}</ItemID>`).join('')
  )
  return {
    result: response.Ack,
    requested: ids,
    problems: errorsOf(response),
    watchlistCount: count(response, 'WatchListCount'),
    watchlistMaximum: count(response, 'WatchListMaximum')
  }
}

const itemIds = z
  .array(z.string())
  .min(1)
  .max(20)
  .describe('eBay item numbers or ebay.com/itm links')

export function registerActivityTools(server: McpServer): void {
  server.registerTool(
    'get_my_ebay_activity',
    {
      description: `Read the signed-in user's own eBay buying activity.

Lists: "bidding" (auctions they have bid on, their maximum bid, and whether they are winning), "offers" (Best Offers they made and each offer's status), "watching" (their watchlist), "won" (wins, with payment and shipping dates) and "lost". In "won", price covers the whole quantity, and totalAfterRefunds adds shipping and tax and takes off refunds, so 0 means a full refund. An entry has no seller or bidCount when its public listing could not be read, which is common once a listing has ended.

Prices and bids change by the minute: use asOf as the time of the reading, and read again before the user acts on it. This tool cannot place bids or offers. To bid, give the user the listing url.`,
      inputSchema: {
        lists: z
          .array(z.enum(LIST_NAMES))
          .min(1)
          .optional()
          .describe('Which lists to read. Default: all five'),
        days: z
          .number()
          .int()
          .min(1)
          .max(60)
          .optional()
          .describe(
            'How far back to look for offers, won and lost. Default 30'
          ),
        page: z.number().int().min(1).optional().describe('Default 1'),
        perPage: z
          .number()
          .int()
          .min(1)
          .max(200)
          .optional()
          .describe('Entries per list per page. Default 25')
      } as any,
      annotations: { readOnlyHint: true, openWorldHint: true }
    },
    async (input: any) => reply(() => readActivity(input))
  )

  server.registerTool(
    'add_to_ebay_watchlist',
    {
      description:
        "Add active listings to the signed-in user's eBay watchlist. Any listing eBay refuses is reported under problems.",
      inputSchema: { itemIds } as any,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true
      }
    },
    async (input: any) =>
      reply(() => changeWatchlist('AddToWatchList', input.itemIds))
  )

  server.registerTool(
    'remove_from_ebay_watchlist',
    {
      description:
        "Remove listings from the signed-in user's eBay watchlist. Only remove listings the user named.",
      inputSchema: { itemIds } as any,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true
      }
    },
    async (input: any) =>
      reply(() => changeWatchlist('RemoveFromWatchList', input.itemIds))
  )
}
