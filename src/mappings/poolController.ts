// The events of the Verified pools: the primary issue, secondary issue and margin trading pools of both venues emit
// the same events.
import { Address, BigInt, Bytes, log } from '@graphprotocol/graph-ts';
import { OpenIssue, Subscription } from '../types/templates/PrimaryIssuePool/PrimaryIssuePool';
import {
  SecondaryIssuePool,
  Offer,
  TradeReport,
  OrderBook,
  Transfer,
  SwapFeePercentageChanged,
  PausedStateChanged,
} from '../types/templates/SecondaryIssuePool/SecondaryIssuePool';
import {
  MarginOffer,
  MarginTradeReport,
  MarginOrderBook,
} from '../types/templates/MarginTradingPool/MarginTradingPool';
import {
  Pool,
  PoolContract,
  Orderbook,
  PrimaryIssues,
  SecondaryPreTrades,
  SecondaryTrades,
  SecondaryOrders,
  MarginOrders,
} from '../types/schema';
import { tokenToDecimal, scaleDown, getPoolTokenId, getPoolShare, createUserEntity } from './helpers/misc';
import { ZERO_ADDRESS, ZERO_BD } from './helpers/constants';

// the pool an event of a pool contract is for, as the factory handler recorded it
function poolOf(poolAddress: Address): Pool | null {
  let poolContract = PoolContract.load(poolAddress.toHexString());
  if (poolContract == null) {
    log.warning('Pool not indexed: {}', [poolAddress.toHexString()]);
    return null;
  }
  return Pool.load(poolContract.pool);
}

/************************************
 ************ POOL STATE ************
 ************************************/

export function handleSwapFeePercentageChange(event: SwapFeePercentageChanged): void {
  let pool = poolOf(event.address);
  if (pool == null) return;
  pool.swapFee = scaleDown(event.params.swapFeePercentage, 18);
  pool.save();
}

export function handlePausedStateChanged(event: PausedStateChanged): void {
  let pool = poolOf(event.address);
  if (pool == null) return;
  pool.isPaused = event.params.paused;
  pool.swapEnabled = !event.params.paused && pool.swapEnabledInternal;
  pool.save();
}

/************************************
 *********** POOL SHARES ************
 ************************************/

export function handleTransfer(event: Transfer): void {
  let pool = poolOf(event.address);
  if (pool == null) return;
  let poolId = pool.id;

  let isMint = event.params.from == ZERO_ADDRESS;
  let isBurn = event.params.to == ZERO_ADDRESS;
  let amount = tokenToDecimal(event.params.value, 18);

  let poolShareFrom = getPoolShare(poolId, event.params.from);
  let poolShareFromBalance = poolShareFrom.balance;
  let poolShareTo = getPoolShare(poolId, event.params.to);
  let poolShareToBalance = poolShareTo.balance;

  if (isMint) {
    poolShareTo.balance = poolShareTo.balance.plus(amount);
    poolShareTo.save();
    pool.totalShares = pool.totalShares.plus(amount);
  } else if (isBurn) {
    poolShareFrom.balance = poolShareFrom.balance.minus(amount);
    poolShareFrom.save();
    pool.totalShares = pool.totalShares.minus(amount);
  } else {
    poolShareTo.balance = poolShareTo.balance.plus(amount);
    poolShareTo.save();
    poolShareFrom.balance = poolShareFrom.balance.minus(amount);
    poolShareFrom.save();
  }

  if (poolShareTo.balance.notEqual(ZERO_BD) && poolShareToBalance.equals(ZERO_BD)) {
    pool.holdersCount = pool.holdersCount.plus(BigInt.fromI32(1));
  }
  if (poolShareFrom.balance.equals(ZERO_BD) && poolShareFromBalance.notEqual(ZERO_BD)) {
    pool.holdersCount = pool.holdersCount.minus(BigInt.fromI32(1));
  }

  pool.save();
}

/************************************
 ************ NEW ISSUE *************
 ************************************/

export function handleOpenIssue(event: OpenIssue): void {
  let pool = poolOf(event.address);
  if (pool == null) return;

  pool.security = event.params.security;
  pool.currency = event.params.currency;
  pool.cutoffTime = tokenToDecimal(event.params.cutoffTime, 18);
  pool.offeringDocs = event.params.offeringDocs;
  pool.minimumOrderSize = tokenToDecimal(event.params.minimumOrderSize, 18);
  pool.minimumPrice = tokenToDecimal(event.params.minimumPrice, 18);
  pool.securityOffered = tokenToDecimal(event.params.securityOffered, 18);
  pool.issueManager = event.params.issueManager;
  pool.save();
}

export function handleSubscription(event: Subscription): void {
  let pool = poolOf(event.address);
  if (pool == null) return;

  let id = getPoolTokenId(event.transaction.hash.toHexString(), event.params.assetIn);
  let subscription = PrimaryIssues.load(id);
  if (subscription == null) {
    subscription = new PrimaryIssues(id);
    subscription.pool = pool.id;
  }
  createUserEntity(event.params.investor);
  subscription.subscription = tokenToDecimal(event.params.subscription, 18);
  subscription.price = tokenToDecimal(event.params.price, 18);
  subscription.executionDate = event.block.timestamp;
  subscription.investor = event.params.investor.toHexString();
  subscription.assetIn = event.params.assetIn.toHexString();
  subscription.assetOut = event.params.assetOut.toHexString();
  subscription.save();
}

/************************************
 ************ SECONDARY *************
 ************************************/

export function handleSecondaryOffer(event: Offer): void {
  let pool = poolOf(event.address);
  if (pool == null) return;

  pool.security = event.params.security;
  pool.currency = event.params.currency;
  pool.orderBook = event.params.orderBook;
  pool.minOrderSize = event.params.minOrderSize;
  pool.issueManager = event.params.issueManager;
  pool.save();

  saveOrderbook(event.params.orderBook, pool.id);
}

// the order book of a secondary pool, which its trades (pre-trades) are linked to, has the id of its address
function saveOrderbook(orderBook: Address, poolId: string): string {
  let id = orderBook.toHexString();
  let orderbook = Orderbook.load(id);
  if (orderbook == null) {
    orderbook = new Orderbook(id);
  }
  orderbook.pool = poolId;
  orderbook.save();
  return id;
}

// a trade in a secondary pool, recorded once from the first claim of it that reports it: both parties claim it, and
// either can look it up in the order book by its execution date until they have claimed it
function saveSecondaryPreTrade(
  pool: Pool,
  poolAddress: Address,
  party: Address,
  counterparty: Address,
  executionDate: BigInt
): void {
  let orderBook = Address.zero();
  let poolOrderBook = pool.orderBook;
  if (poolOrderBook !== null) {
    orderBook = Address.fromBytes(changetype<Bytes>(poolOrderBook));
  } else {
    let orderBookCall = SecondaryIssuePool.bind(poolAddress).try__orderbook();
    if (orderBookCall.reverted) return;
    orderBook = orderBookCall.value;
  }
  let orderbookId = saveOrderbook(orderBook, pool.id);
  let id = orderbookId.concat('-').concat(executionDate.toString());
  let pretrades = SecondaryPreTrades.load(id);
  if (pretrades == null) {
    pretrades = new SecondaryPreTrades(id);
  }
  createUserEntity(party);
  createUserEntity(counterparty);
  pretrades.pool = pool.id;
  pretrades.orderbook = orderbookId;
  pretrades.executionDate = executionDate;
  pretrades.party = party.toHexString();
  pretrades.counterparty = counterparty.toHexString();
  pretrades.save();
}

function saveTrade(
  pool: Pool,
  txHash: string,
  security: Address,
  orderType: Bytes,
  amount: BigInt,
  price: BigInt,
  currency: Address,
  executionDate: BigInt,
  party: Address,
  counterparty: Address,
  orderRef: Bytes
): void {
  let id = getPoolTokenId(txHash, security);
  let trade = SecondaryTrades.load(id);
  if (trade == null) {
    trade = new SecondaryTrades(id);
    trade.pool = pool.id;
  }
  createUserEntity(party);
  createUserEntity(counterparty);
  trade.orderType = orderType;
  trade.amount = tokenToDecimal(amount, 18);
  trade.price = tokenToDecimal(price, 18);
  trade.currency = currency.toHexString();
  trade.executionDate = executionDate;
  trade.party = party.toHexString();
  trade.counterparty = counterparty.toHexString();
  trade.orderReference = orderRef;
  trade.save();
}

export function handleOrderBook(event: OrderBook): void {
  let pool = poolOf(event.address);
  if (pool == null) return;

  let id = getPoolTokenId(event.transaction.hash.toHexString(), event.params.tokenIn);
  let order = SecondaryOrders.load(id);
  if (order == null) {
    order = new SecondaryOrders(id);
    order.pool = pool.id;
  }
  order.creator = event.params.creator;
  order.amountOffered = tokenToDecimal(event.params.amountOffered, 18);
  order.priceOffered = tokenToDecimal(event.params.priceOffered, 18);
  order.tokenIn = event.params.tokenIn.toHexString();
  order.tokenOut = event.params.tokenOut.toHexString();
  order.orderReference = event.params.orderRef;
  order.timestamp = event.params.timestamp;
  order.save();
}

export function handleTradeReport(event: TradeReport): void {
  let pool = poolOf(event.address);
  if (pool == null) return;

  saveTrade(
    pool,
    event.transaction.hash.toHexString(),
    event.params.security,
    event.params.orderType,
    event.params.amount,
    event.params.price,
    event.params.currency,
    event.params.executionDate,
    event.params.party,
    event.params.counterparty,
    event.params.orderRef
  );
  saveSecondaryPreTrade(pool, event.address, event.params.party, event.params.counterparty, event.params.executionDate);
}

/************************************
 *********** MARGIN POOL ************
 ************************************/

export function handleMarginOffer(event: MarginOffer): void {
  let pool = poolOf(event.address);
  if (pool == null) return;

  pool.security = event.params.security;
  pool.currency = event.params.currency;
  pool.securityType = event.params.securityType;
  pool.margin = event.params.margin;
  pool.collateral = event.params.collateral;
  pool.cficode = event.params.CfiCode;
  pool.orderBook = event.params.orderBook;
  pool.minOrderSize = event.params.minOrderSize;
  pool.issueManager = event.params.issueManager;
  pool.save();
}

export function handleMarginOrderBook(event: MarginOrderBook): void {
  let pool = poolOf(event.address);
  if (pool == null) return;

  let id = getPoolTokenId(event.transaction.hash.toHexString(), event.params.tokenIn);
  let order = MarginOrders.load(id);
  if (order == null) {
    order = new MarginOrders(id);
    order.pool = pool.id;
  }
  order.creator = event.params.creator;
  order.amountOffered = tokenToDecimal(event.params.amountOffered, 18);
  order.priceOffered = tokenToDecimal(event.params.priceOffered, 18);
  order.stoplossPrice = tokenToDecimal(event.params.stoplossPrice, 18);
  order.tokenIn = event.params.tokenIn.toHexString();
  order.tokenOut = event.params.tokenOut.toHexString();
  order.orderReference = event.params.orderRef;
  order.timestamp = event.params.timestamp;
  order.save();
}

export function handleMarginTradeReport(event: MarginTradeReport): void {
  let pool = poolOf(event.address);
  if (pool == null) return;

  saveTrade(
    pool,
    event.transaction.hash.toHexString(),
    event.params.security,
    event.params.orderType,
    event.params.amount,
    event.params.price,
    event.params.currency,
    event.params.executionDate,
    event.params.party,
    event.params.counterparty,
    event.params.orderRef
  );
}
