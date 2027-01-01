import { Address, Bytes, BigInt, BigDecimal } from '@graphprotocol/graph-ts';
import { Pool, TokenPrice, PoolHistoricalLiquidity, LatestPrice } from '../types/schema';
import {
  ZERO_BD,
  PRICING_ASSETS,
  USD_STABLE_ASSETS,
  ONE_BD,
  ZERO_ADDRESS,
  MIN_POOL_LIQUIDITY,
  MAX_POS_PRICE_CHANGE,
  MAX_NEG_PRICE_CHANGE,
  MAX_TIME_DIFF_FOR_PRICING,
} from './helpers/constants';
import {
  createPoolSnapshot,
  findOrInitializeVault,
  getBalancerSnapshot,
  getToken,
  loadPoolToken,
} from './helpers/misc';

export function isPricingAsset(asset: Address): boolean {
  for (let i: i32 = 0; i < PRICING_ASSETS.length; i++) {
    if (PRICING_ASSETS[i] == asset) return true;
  }
  return false;
}

export function getPreferentialPricingAsset(assets: Address[]): Address {
  // Assumes PRICING_ASSETS are sorted by order of preference
  for (let i: i32 = 0; i < PRICING_ASSETS.length; i++) {
    if (assets.includes(PRICING_ASSETS[i])) return PRICING_ASSETS[i];
  }
  return ZERO_ADDRESS;
}

export function addHistoricalPoolLiquidityRecord(poolId: string, block: BigInt, pricingAsset: Address): boolean {
  let pool = Pool.load(poolId);
  if (pool == null) return false;

  let tokensList: Bytes[] = pool.tokensList;
  if (tokensList.length < 2) return false;

  let poolValue: BigDecimal = ZERO_BD;

  for (let j: i32 = 0; j < tokensList.length; j++) {
    let tokenAddress: Address = Address.fromString(tokensList[j].toHexString());

    let poolToken = loadPoolToken(poolId, tokenAddress);
    if (poolToken == null) continue;

    if (tokenAddress == pricingAsset) {
      poolValue = poolValue.plus(poolToken.balance);
      continue;
    }

    // note that we can only meaningfully report liquidity once assets are traded with the pricing asset
    let latestPrice = LatestPrice.load(getLatestPriceId(tokenAddress, pricingAsset));
    if (latestPrice && latestPrice.price.gt(ZERO_BD)) {
      poolValue = poolValue.plus(latestPrice.price.times(poolToken.balance));
    }
  }

  const newPoolLiquidity: BigDecimal = valueInUSD(poolValue, pricingAsset) || ZERO_BD;

  // If the pool isn't empty but we have a zero USD value then it's likely that we have a bad pricing asset
  if (poolValue.gt(ZERO_BD) != newPoolLiquidity.gt(ZERO_BD)) {
    return false;
  }

  let phl = new PoolHistoricalLiquidity(getPoolHistoricalLiquidityId(poolId, pricingAsset, block));
  phl.poolId = poolId;
  phl.pricingAsset = pricingAsset;
  phl.block = block;
  phl.poolTotalShares = pool.totalShares;
  phl.poolLiquidity = poolValue;
  phl.poolShareValue = pool.totalShares.gt(ZERO_BD) ? poolValue.div(pool.totalShares) : ZERO_BD;
  phl.save();

  return true;
}

export function updatePoolLiquidity(poolId: string, timestamp: BigInt): boolean {
  let pool = Pool.load(poolId);
  if (pool == null) return false;

  let tokensList: Bytes[] = pool.tokensList;
  let newPoolLiquidity: BigDecimal = ZERO_BD;
  for (let j: i32 = 0; j < tokensList.length; j++) {
    let tokenAddress: Address = Address.fromString(tokensList[j].toHexString());

    let poolToken = loadPoolToken(poolId, tokenAddress);
    if (poolToken == null) continue;

    newPoolLiquidity = newPoolLiquidity.plus(valueInUSD(poolToken.balance, tokenAddress));
  }

  let liquidityChange = newPoolLiquidity.minus(pool.totalLiquidity);
  pool.totalLiquidity = newPoolLiquidity;
  pool.save();

  if (newPoolLiquidity.gt(MIN_POOL_LIQUIDITY)) {
    updatePoolTokenPrice(pool);
  }

  createPoolSnapshot(pool, timestamp.toI32());

  let vault = findOrInitializeVault();
  vault.totalLiquidity = vault.totalLiquidity.plus(liquidityChange);
  vault.save();

  let vaultSnapshot = getBalancerSnapshot(vault.id, timestamp.toI32());
  vaultSnapshot.totalLiquidity = vault.totalLiquidity;
  vaultSnapshot.save();

  return true;
}

export function valueInUSD(value: BigDecimal, asset: Address): BigDecimal {
  if (isUSDStable(asset)) return value;

  let token = getToken(asset);
  if (token.latestUSDPrice) {
    return value.times(token.latestUSDPrice as BigDecimal);
  }
  return ZERO_BD;
}

// the price of the pool's own token, where it has shares
function updatePoolTokenPrice(pool: Pool): void {
  if (pool.totalShares.equals(ZERO_BD)) return;

  let poolToken = getToken(Address.fromString(pool.address.toHexString()));
  poolToken.latestUSDPrice = pool.totalLiquidity.div(pool.totalShares);
  poolToken.save();
}

export function swapValueInUSD(
  tokenInAddress: Address,
  tokenAmountIn: BigDecimal,
  tokenOutAddress: Address,
  tokenAmountOut: BigDecimal
): BigDecimal {
  // if one of the tokens is a stable, it takes precedence
  if (isUSDStable(tokenOutAddress)) return valueInUSD(tokenAmountOut, tokenOutAddress);
  if (isUSDStable(tokenInAddress)) return valueInUSD(tokenAmountIn, tokenInAddress);

  // if only one of the tokens is a pricing asset, it takes precedence
  if (isPricingAsset(tokenInAddress) && !isPricingAsset(tokenOutAddress)) {
    let value = valueInUSD(tokenAmountIn, tokenInAddress);
    if (value.gt(ZERO_BD)) return value;
  }
  if (isPricingAsset(tokenOutAddress) && !isPricingAsset(tokenInAddress)) {
    let value = valueInUSD(tokenAmountOut, tokenOutAddress);
    if (value.gt(ZERO_BD)) return value;
  }

  // if none or both tokens are pricing assets, take the average of the known prices
  let tokenInSwapValueUSD = valueInUSD(tokenAmountIn, tokenInAddress);
  let tokenOutSwapValueUSD = valueInUSD(tokenAmountOut, tokenOutAddress);
  let divisor =
    tokenInSwapValueUSD.gt(ZERO_BD) && tokenOutSwapValueUSD.gt(ZERO_BD) ? BigDecimal.fromString('2') : ONE_BD;
  return tokenInSwapValueUSD.plus(tokenOutSwapValueUSD).div(divisor);
}

export function getLatestPriceId(tokenAddress: Address, pricingAsset: Address): string {
  return tokenAddress.toHexString().concat('-').concat(pricingAsset.toHexString());
}

export function updateLatestPrice(tokenPrice: TokenPrice, blockTimestamp: BigInt): void {
  let tokenAddress = Address.fromString(tokenPrice.asset.toHexString());
  let pricingAsset = Address.fromString(tokenPrice.pricingAsset.toHexString());

  let latestPriceId = getLatestPriceId(tokenAddress, pricingAsset);
  let latestPrice = LatestPrice.load(latestPriceId);
  if (latestPrice == null) {
    latestPrice = new LatestPrice(latestPriceId);
    latestPrice.asset = tokenPrice.asset;
    latestPrice.pricingAsset = tokenPrice.pricingAsset;
  }
  latestPrice.block = tokenPrice.block;
  latestPrice.poolId = tokenPrice.poolId;
  latestPrice.price = tokenPrice.price;
  latestPrice.save();

  let token = getToken(tokenAddress);
  const currentUSDPrice = valueInUSD(tokenPrice.price, pricingAsset);
  if (currentUSDPrice == ZERO_BD) return;

  let oldUSDPrice = token.latestUSDPrice;
  if (!oldUSDPrice || oldUSDPrice.equals(ZERO_BD)) {
    token.latestUSDPriceTimestamp = blockTimestamp;
    token.latestUSDPrice = currentUSDPrice;
    token.latestPrice = latestPrice.id;
    token.save();
    return;
  }

  let change = currentUSDPrice.minus(oldUSDPrice).div(oldUSDPrice);
  if (
    !token.latestUSDPriceTimestamp ||
    (change.lt(MAX_POS_PRICE_CHANGE) && change.gt(MAX_NEG_PRICE_CHANGE)) ||
    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
    blockTimestamp.minus(token.latestUSDPriceTimestamp!).gt(MAX_TIME_DIFF_FOR_PRICING)
  ) {
    token.latestUSDPriceTimestamp = blockTimestamp;
    token.latestUSDPrice = currentUSDPrice;
    token.latestPrice = latestPrice.id;
    token.save();
  }
}

function getPoolHistoricalLiquidityId(poolId: string, tokenAddress: Address, block: BigInt): string {
  return poolId.concat('-').concat(tokenAddress.toHexString()).concat('-').concat(block.toString());
}

export function isUSDStable(asset: Address): boolean {
  for (let i: i32 = 0; i < USD_STABLE_ASSETS.length; i++) {
    if (USD_STABLE_ASSETS[i] == asset) return true;
  }
  return false;
}
