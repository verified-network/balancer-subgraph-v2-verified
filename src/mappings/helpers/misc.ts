import { BigDecimal, Address, BigInt, Bytes } from '@graphprotocol/graph-ts';
import {
  Pool,
  User,
  PoolToken,
  PoolShare,
  PoolSnapshot,
  Token,
  BalancerSnapshot,
  Balancer,
  PrimaryIssues,
  SecondaryPreTrades,
  SecondaryTrades,
  SecondaryOrders,
  MarginOrders,
} from '../../types/schema';
import { ERC20 } from '../../types/templates/Vault/ERC20';
import { PrimaryIssuePool } from '../../types/templates/PrimaryIssuePool/PrimaryIssuePool';
import { ONE_BD, SWAP_IN, SWAP_OUT, VAULT_ID, ZERO, ZERO_BD } from './constants';
import { getPoolAddress } from './pools';
import { valueInUSD } from '../pricing';

const DAY = 24 * 60 * 60;

export function bytesToAddress(address: Bytes): Address {
  return Address.fromString(address.toHexString());
}

export function stringToBytes(str: string): Bytes {
  return Bytes.fromByteArray(Bytes.fromHexString(str));
}

export function getTokenDecimals(tokenAddress: Address): i32 {
  let result = ERC20.bind(tokenAddress).try_decimals();
  return result.reverted ? 0 : result.value;
}

export function tokenToDecimal(amount: BigInt, decimals: i32): BigDecimal {
  let scale = BigInt.fromI32(10)
    .pow(decimals as u8)
    .toBigDecimal();
  return amount.toBigDecimal().div(scale);
}

export function scaleDown(num: BigInt, decimals: i32): BigDecimal {
  return num.divDecimal(BigInt.fromI32(10).pow(u8(decimals)).toBigDecimal());
}

export function scaleUp(num: BigDecimal, decimals: i32): BigInt {
  return BigInt.fromString(
    num
      .truncate(decimals)
      .times(BigInt.fromI32(10).pow(u8(decimals)).toBigDecimal())
      .toString()
  );
}

export function getPoolShareId(poolControllerAddress: Address, lpAddress: Address): string {
  return poolControllerAddress.toHex().concat('-').concat(lpAddress.toHex());
}

export function getPoolShare(poolId: string, lpAddress: Address): PoolShare {
  let poolShare = PoolShare.load(getPoolShareId(getPoolAddress(poolId), lpAddress));
  if (poolShare == null) {
    return createPoolShareEntity(poolId, lpAddress);
  }
  return poolShare;
}

export function createPoolShareEntity(poolId: string, lpAddress: Address): PoolShare {
  createUserEntity(lpAddress);

  let poolShare = new PoolShare(getPoolShareId(getPoolAddress(poolId), lpAddress));
  poolShare.userAddress = lpAddress.toHex();
  poolShare.poolId = poolId;
  poolShare.balance = ZERO_BD;
  poolShare.save();
  return poolShare;
}

// pool entity when created
export function newPoolEntity(poolId: string): Pool {
  let pool = new Pool(poolId);
  pool.vaultID = VAULT_ID;
  pool.strategyType = i32(parseInt(poolId.slice(42, 46)));
  pool.tokensList = [];
  pool.totalSwapVolume = ZERO_BD;
  pool.totalSwapFee = ZERO_BD;
  pool.totalProtocolFee = ZERO_BD;
  pool.totalLiquidity = ZERO_BD;
  pool.totalShares = ZERO_BD;
  pool.swapsCount = BigInt.fromI32(0);
  pool.holdersCount = BigInt.fromI32(0);
  return pool;
}

export function getPoolTokenId(poolId: string, tokenAddress: Address): string {
  return poolId.concat('-').concat(tokenAddress.toHexString());
}

export function loadPoolToken(poolId: string, tokenAddress: Address): PoolToken | null {
  return PoolToken.load(getPoolTokenId(poolId, tokenAddress));
}

export function createPoolTokenEntity(
  pool: Pool,
  tokenAddress: Address,
  tokenIndex: i32,
  assetManagerAddress: Address
): void {
  let token = ERC20.bind(tokenAddress);
  let symbolCall = token.try_symbol();
  let nameCall = token.try_name();
  let decimalCall = token.try_decimals();

  // ensures token entity is created
  let _token = getToken(tokenAddress);

  let poolToken = new PoolToken(getPoolTokenId(pool.id, tokenAddress));
  poolToken.poolId = pool.id;
  poolToken.address = tokenAddress.toHexString();
  poolToken.assetManager = assetManagerAddress;
  // a primary issue pool on the Uniswap venue has no token of its own, and answers none of these
  poolToken.name = nameCall.reverted ? '' : nameCall.value;
  poolToken.symbol = symbolCall.reverted ? '' : symbolCall.value;
  poolToken.decimals = decimalCall.reverted ? 18 : decimalCall.value;
  poolToken.balance = ZERO_BD;
  poolToken.paidProtocolFees = ZERO_BD;
  poolToken.cashBalance = ZERO_BD;
  poolToken.managedBalance = ZERO_BD;
  poolToken.priceRate = ONE_BD;
  poolToken.oldPriceRate = ONE_BD;
  poolToken.token = _token.id;
  poolToken.index = tokenIndex;
  poolToken.save();
}

export function loadPrimarySubscriptions(poolId: string, tokenAddress: Address): PrimaryIssues | null {
  return PrimaryIssues.load(getPoolTokenId(poolId, tokenAddress));
}

export function loadSecondaryTrades(poolId: string, tokenAddress: Address): SecondaryTrades | null {
  return SecondaryTrades.load(getPoolTokenId(poolId, tokenAddress));
}

export function loadSecondaryPreTrades(orderBook: string, tokenAddress: Address): SecondaryPreTrades | null {
  return SecondaryPreTrades.load(getPoolTokenId(orderBook, tokenAddress));
}

export function loadSecondaryOrders(poolId: string, tokenAddress: Address): SecondaryOrders | null {
  return SecondaryOrders.load(getPoolTokenId(poolId, tokenAddress));
}

export function loadMarginOrders(poolId: string, tokenAddress: Address): MarginOrders | null {
  return MarginOrders.load(getPoolTokenId(poolId, tokenAddress));
}

export function getTokenPriceId(
  poolId: string,
  tokenAddress: Address,
  stableTokenAddress: Address,
  block: BigInt
): string {
  return poolId
    .concat('-')
    .concat(tokenAddress.toHexString())
    .concat('-')
    .concat(stableTokenAddress.toHexString())
    .concat('-')
    .concat(block.toString());
}

export function createPoolSnapshot(pool: Pool, timestamp: i32): void {
  let dayTimestamp = timestamp - (timestamp % DAY); // Todays Timestamp

  let poolId = pool.id;
  let snapshotId = poolId + '-' + dayTimestamp.toString();
  let snapshot = PoolSnapshot.load(snapshotId);
  if (!snapshot) {
    snapshot = new PoolSnapshot(snapshotId);
  }

  let tokens = pool.tokensList;
  let amounts = new Array<BigDecimal>(tokens.length);
  for (let i = 0; i < tokens.length; i++) {
    let poolToken = loadPoolToken(poolId, Address.fromString(tokens[i].toHexString()));
    amounts[i] = poolToken == null ? ZERO_BD : poolToken.balance;
  }

  snapshot.pool = poolId;
  snapshot.amounts = amounts;
  snapshot.totalShares = pool.totalShares;
  snapshot.swapVolume = pool.totalSwapVolume;
  snapshot.swapFees = pool.totalSwapFee;
  snapshot.liquidity = pool.totalLiquidity;
  snapshot.protocolFee = pool.totalProtocolFee;
  snapshot.swapsCount = pool.swapsCount;
  snapshot.holdersCount = pool.holdersCount;
  snapshot.timestamp = dayTimestamp;
  snapshot.save();
}

export function createUserEntity(address: Address): void {
  let addressHex = address.toHex();
  if (User.load(addressHex) == null) {
    let user = new User(addressHex);
    user.save();
  }
}

export function createToken(tokenAddress: Address): Token {
  let erc20token = ERC20.bind(tokenAddress);
  let token = new Token(tokenAddress.toHexString());

  let maybeName = erc20token.try_name();
  let maybeSymbol = erc20token.try_symbol();
  let maybeDecimals = erc20token.try_decimals();

  // a Verified pool's own token is the pool
  let isPoolCall = PrimaryIssuePool.bind(tokenAddress).try_getPoolId();
  if (!isPoolCall.reverted) {
    token.pool = isPoolCall.value.toHexString();
  }

  token.name = maybeName.reverted ? '' : maybeName.value;
  token.symbol = maybeSymbol.reverted ? '' : maybeSymbol.value;
  token.decimals = maybeDecimals.reverted ? 0 : maybeDecimals.value;
  token.totalBalanceUSD = ZERO_BD;
  token.totalBalanceNotional = ZERO_BD;
  token.totalSwapCount = ZERO;
  token.totalVolumeUSD = ZERO_BD;
  token.totalVolumeNotional = ZERO_BD;
  token.address = tokenAddress.toHexString();
  token.save();
  return token;
}

// this will create the token entity and populate it with erc20 values
export function getToken(tokenAddress: Address): Token {
  let token = Token.load(tokenAddress.toHexString());
  if (token == null) {
    token = createToken(tokenAddress);
  }
  return token;
}

export function uptickSwapsForToken(tokenAddress: Address): void {
  let token = getToken(tokenAddress);
  token.totalSwapCount = token.totalSwapCount.plus(BigInt.fromI32(1));
  token.save();
}

export function updateTokenBalances(
  tokenAddress: Address,
  usdBalance: BigDecimal,
  notionalBalance: BigDecimal,
  swapDirection: i32
): void {
  let token = getToken(tokenAddress);

  if (swapDirection == SWAP_IN) {
    token.totalBalanceNotional = token.totalBalanceNotional.plus(notionalBalance);
  } else if (swapDirection == SWAP_OUT) {
    token.totalBalanceNotional = token.totalBalanceNotional.minus(notionalBalance);
  }
  token.totalBalanceUSD = valueInUSD(token.totalBalanceNotional, tokenAddress);
  token.totalVolumeNotional = token.totalVolumeNotional.plus(notionalBalance);
  token.totalVolumeUSD = token.totalVolumeUSD.plus(usdBalance);
  token.save();
}

export function findOrInitializeVault(): Balancer {
  let vault = Balancer.load(VAULT_ID);
  if (vault != null) return vault;

  vault = new Balancer(VAULT_ID);
  vault.poolCount = 0;
  vault.totalLiquidity = ZERO_BD;
  vault.totalSwapVolume = ZERO_BD;
  vault.totalSwapFee = ZERO_BD;
  vault.totalSwapCount = ZERO;
  vault.totalProtocolFee = ZERO_BD;
  vault.save();
  return vault;
}

export function getBalancerSnapshot(vaultId: string, timestamp: i32): BalancerSnapshot {
  let dayID = timestamp / 86400;
  let id = vaultId + '-' + dayID.toString();
  let snapshot = BalancerSnapshot.load(id);

  if (snapshot == null) {
    let vault = findOrInitializeVault();
    snapshot = new BalancerSnapshot(id);
    snapshot.poolCount = vault.poolCount;
    snapshot.totalLiquidity = vault.totalLiquidity;
    snapshot.totalSwapFee = vault.totalSwapFee;
    snapshot.totalSwapVolume = vault.totalSwapVolume;
    snapshot.totalSwapCount = vault.totalSwapCount;
    snapshot.totalProtocolFee = vault.totalProtocolFee;
    snapshot.vault = vaultId;
    snapshot.timestamp = dayID * 86400;
    snapshot.save();
  }

  return snapshot;
}
