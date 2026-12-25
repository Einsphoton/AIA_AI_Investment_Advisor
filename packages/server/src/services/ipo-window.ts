import type { IpoOffer, Market } from '@aia/shared';
import { isTradeDate } from '../db/util.js';

const dates = new Map<Market, Intl.DateTimeFormat>();
export function marketDay(market: Market, now = new Date()): string {
  let formatter = dates.get(market);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('sv-SE', { timeZone: { CN: 'Asia/Shanghai', HK: 'Asia/Hong_Kong', US: 'America/New_York' }[market] });
    dates.set(market, formatter);
  }
  return formatter.format(now);
}

/** Offers carry calendar dates, not broker cutoff times. Never trust the cached status across midnight. */
export function ipoWindow(row: Pick<IpoOffer, 'market' | 'subscribeStart' | 'subscribeEnd' | 'listingDate'>, now?: Date) {
  const today = marketDay(row.market, now);
  const { subscribeStart: start, subscribeEnd: end, listingDate: listing } = row;
  if (!isTradeDate(end) || (start && (!isTradeDate(start) || start > end)) || (listing && !isTradeDate(listing))) return 'unknown';
  if (today > end || (listing && today >= listing)) return 'closed';
  return start && start > today ? 'upcoming' : 'open';
}
