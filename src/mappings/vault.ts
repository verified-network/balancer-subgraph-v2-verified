// The events of the vaults the Verified pools are registered in: the Balancer V2 Vault and the VerifiedVault of the
// Uniswap v4 venue emit the same Swap and PoolBalanceChanged events. Events of pools that are not Verified pools are
// ignored, since only the Verified pool factories create Pool entities.
import { BigInt, BigDecimal, Address, log } from '@graphprotocol/graph-ts';
import { Swap as SwapEvent, PoolBalanceChanged } from '../types/templates/Vault/Vault';
import { Pool, Swap, JoinExit, TokenPrice } from '../types/schema';
import {
  tokenToDecimal,
  getTokenPriceId,
  scaleDown,
  createUserEntity,
  loadPoolToken,
  getToken,
  uptickSwapsForToken,
  updateTokenBalances,
  getBalancerSnapshot,
  findOrInitializeVault,
} from './helpers/misc';
import {
  isPricingAsset,
  addHistoricalPoolLiquidityRecord,
  valueInUSD,
  swapValueInUSD,
  getPreferentialPricingAsset,
  updateLatestPrice,
  updatePoolLiquidity,
} from './pricing';
import { isRegisteredIn } from './helpers/pools';
import {
  MIN_POOL_LIQUIDITY,
  MIN_SWAP_VALUE_USD,
  SWAP_IN,
  SWAP_OUT,
  ZERO,
  ZERO_ADDRESS,
  ZERO_BD,
} from './helpers/constants';

/************************************
 ****** DEPOSITS & WITHDRAWALS ******
 ************************************/

export function handleBalanceChange(event: PoolBalanceChanged): void {
  let amounts: BigInt[] = event.params.deltas;
  if (amounts.length === 0) return;

  let total: BigInt = amounts.reduce<BigInt>((sum, amount) => sum.plus(amount), new BigInt(0));
  handleJoinExit(event, total.gt(ZERO));
}

function handleJoinExit(event: PoolBalanceChanged, isJoin: boolean): void {
  let poolId: string = event.params.poolId.toHexString();
  let amounts: BigInt[] = event.params.deltas;
  let protocolFeeAmounts: BigInt[] = event.params.protocolFeeAmounts;
  let blockTimestamp = event.block.timestamp.toI32();
  let transactionHash = event.transaction.hash;

  let pool = Pool.load(poolId);
  if (pool == null) {
    log.debug('Not a Verified pool: {} {}', [poolId, transactionHash.toHexString()]);
    return;
  }
  // the pool is indexed for the vault it is registered in
  if (!isRegisteredIn(pool, event.address)) return;

  let tokenAddresses = pool.tokensList;
  if (amounts.length != tokenAddresses.length) {
    log.warning('PoolBalanceChanged for {} has {} amounts, the pool has {} tokens', [
      poolId,
      amounts.length.toString(),
      tokenAddresses.length.toString(),
    ]);
    return;
  }

  let joinExit = new JoinExit(transactionHash.toHexString().concat(event.logIndex.toString()));
  joinExit.sender = event.params.liquidityProvider;
  let joinExitAmounts = new Array<BigDecimal>(amounts.length);
  let valueUSD = ZERO_BD;
  let protocolFeeUSD = ZERO_BD;

  for (let i: i32 = 0; i < tokenAddresses.length; i++) {
    let tokenAddress: Address = Address.fromString(tokenAddresses[i].toHexString());
    let poolToken = loadPoolToken(poolId, tokenAddress);
    if (poolToken == null) {
      throw new Error('poolToken not found');
    }

    let amount = scaleDown(isJoin ? amounts[i] : amounts[i].neg(), poolToken.decimals);
    joinExitAmounts[i] = amount;
    valueUSD = valueUSD.plus(valueInUSD(amount, tokenAddress));

    // what the pool's balance changes by: the delta, less the protocol fee
    let delta = tokenToDecimal(amounts[i].minus(protocolFeeAmounts[i]), poolToken.decimals);
    let protocolFeeAmount = tokenToDecimal(protocolFeeAmounts[i], poolToken.decimals);
    let paidProtocolFees = poolToken.paidProtocolFees ? poolToken.paidProtocolFees : ZERO_BD;
    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
    poolToken.paidProtocolFees = paidProtocolFees!.plus(protocolFeeAmount);
    poolToken.balance = poolToken.balance.plus(delta);
    poolToken.save();

    protocolFeeUSD = protocolFeeUSD.plus(valueInUSD(protocolFeeAmount, tokenAddress));

    let token = getToken(tokenAddress);
    token.totalBalanceNotional = token.totalBalanceNotional.plus(delta);
    token.totalBalanceUSD = valueInUSD(token.totalBalanceNotional, tokenAddress);
    token.save();
  }

  joinExit.type = isJoin ? 'Join' : 'Exit';
  joinExit.amounts = joinExitAmounts;
  joinExit.pool = poolId;
  createUserEntity(event.params.liquidityProvider);
  joinExit.user = event.params.liquidityProvider.toHexString();
  joinExit.timestamp = blockTimestamp;
  joinExit.tx = transactionHash;
  joinExit.valueUSD = valueUSD;
  joinExit.block = event.block.number;
  joinExit.save();

  let totalProtocolFee = pool.totalProtocolFee ? pool.totalProtocolFee : ZERO_BD;
  // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
  pool.totalProtocolFee = totalProtocolFee!.plus(protocolFeeUSD);
  pool.save();

  let vault = findOrInitializeVault();
  let vaultProtocolFee = vault.totalProtocolFee ? vault.totalProtocolFee : ZERO_BD;
  // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
  vault.totalProtocolFee = vaultProtocolFee!.plus(protocolFeeUSD);
  vault.save();
  getBalancerSnapshot(vault.id, blockTimestamp);

  for (let i: i32 = 0; i < tokenAddresses.length; i++) {
    let tokenAddress: Address = Address.fromString(tokenAddresses[i].toHexString());
    // some pricing assets may not have a route back to USD yet, so we keep trying until we find one
    if (isPricingAsset(tokenAddress) && addHistoricalPoolLiquidityRecord(poolId, event.block.number, tokenAddress)) {
      break;
    }
  }

  updatePoolLiquidity(poolId, event.block.timestamp);
}

/************************************
 ************** SWAPS ***************
 ************************************/

function recordPrice(
  poolId: string,
  asset: Address,
  pricingAsset: Address,
  amount: BigDecimal,
  price: BigDecimal,
  event: SwapEvent
): void {
  let tokenPrice = new TokenPrice(getTokenPriceId(poolId, asset, pricingAsset, event.block.number));
  tokenPrice.poolId = poolId;
  tokenPrice.block = event.block.number;
  tokenPrice.timestamp = event.block.timestamp.toI32();
  tokenPrice.asset = asset;
  tokenPrice.amount = amount;
  tokenPrice.pricingAsset = pricingAsset;
  tokenPrice.price = price;
  tokenPrice.save();

  updateLatestPrice(tokenPrice, event.block.timestamp);
}

export function handleSwapEvent(event: SwapEvent): void {
  let poolId = event.params.poolId.toHexString();
  let pool = Pool.load(poolId);
  if (pool == null) {
    log.debug('Not a Verified pool: {}', [poolId]);
    return;
  }
  if (!isRegisteredIn(pool, event.address)) return;

  createUserEntity(event.transaction.from);

  let tokenInAddress: Address = event.params.tokenIn;
  let tokenOutAddress: Address = event.params.tokenOut;
  let blockTimestamp = event.block.timestamp.toI32();

  let poolTokenIn = loadPoolToken(poolId, tokenInAddress);
  let poolTokenOut = loadPoolToken(poolId, tokenOutAddress);
  if (poolTokenIn == null || poolTokenOut == null) {
    log.warning('PoolToken not found in handleSwapEvent: (tokenIn: {}), (tokenOut: {})', [
      tokenInAddress.toHexString(),
      tokenOutAddress.toHexString(),
    ]);
    return;
  }

  let tokenAmountIn: BigDecimal = scaleDown(event.params.amountIn, poolTokenIn.decimals);
  let tokenAmountOut: BigDecimal = scaleDown(event.params.amountOut, poolTokenOut.decimals);

  // swaps of the pool's own token (orders placed and claimed) record prices, but are not volume
  const valueUSD = swapValueInUSD(tokenInAddress, tokenAmountIn, tokenOutAddress, tokenAmountOut);
  const isJoinExitSwap = pool.address == tokenInAddress || pool.address == tokenOutAddress;
  let swapValueUSD = isJoinExitSwap ? ZERO_BD : valueUSD;
  let swapFeesUSD = swapValueUSD.times(pool.swapFee);

  poolTokenIn.balance = poolTokenIn.balance.plus(tokenAmountIn);
  poolTokenIn.save();
  poolTokenOut.balance = poolTokenOut.balance.minus(tokenAmountOut);
  poolTokenOut.save();

  let swap = new Swap(event.transaction.hash.toHexString().concat(event.logIndex.toString()));
  swap.tokenIn = tokenInAddress;
  swap.tokenInSym = poolTokenIn.symbol;
  swap.tokenAmountIn = tokenAmountIn;
  swap.tokenOut = tokenOutAddress;
  swap.tokenOutSym = poolTokenOut.symbol;
  swap.tokenAmountOut = tokenAmountOut;
  swap.valueUSD = valueUSD;
  swap.caller = event.transaction.from;
  swap.userAddress = event.transaction.from.toHex();
  swap.poolId = poolId;
  swap.timestamp = blockTimestamp;
  swap.tx = event.transaction.hash;
  swap.block = event.block.number;
  swap.save();

  pool.swapsCount = pool.swapsCount.plus(BigInt.fromI32(1));
  pool.totalSwapVolume = pool.totalSwapVolume.plus(swapValueUSD);
  pool.totalSwapFee = pool.totalSwapFee.plus(swapFeesUSD);
  pool.save();

  let vault = findOrInitializeVault();
  vault.totalSwapVolume = vault.totalSwapVolume.plus(swapValueUSD);
  vault.totalSwapFee = vault.totalSwapFee.plus(swapFeesUSD);
  vault.totalSwapCount = vault.totalSwapCount.plus(BigInt.fromI32(1));
  vault.save();

  let vaultSnapshot = getBalancerSnapshot(vault.id, blockTimestamp);
  vaultSnapshot.totalSwapVolume = vault.totalSwapVolume;
  vaultSnapshot.totalSwapFee = vault.totalSwapFee;
  vaultSnapshot.totalSwapCount = vault.totalSwapCount;
  vaultSnapshot.save();

  uptickSwapsForToken(tokenInAddress);
  uptickSwapsForToken(tokenOutAddress);
  updateTokenBalances(tokenInAddress, swapValueUSD, tokenAmountIn, SWAP_IN);
  updateTokenBalances(tokenOutAddress, swapValueUSD, tokenAmountOut, SWAP_OUT);

  if (tokenAmountOut == ZERO_BD || tokenAmountIn == ZERO_BD) {
    return;
  }

  // the price is the ratio of the amounts swapped
  let priced = !isJoinExitSwap && pool.totalLiquidity.gt(MIN_POOL_LIQUIDITY) && valueUSD.gt(MIN_SWAP_VALUE_USD);
  if (priced && isPricingAsset(tokenInAddress)) {
    recordPrice(poolId, tokenOutAddress, tokenInAddress, tokenAmountIn, tokenAmountIn.div(tokenAmountOut), event);
  }
  if (priced && isPricingAsset(tokenOutAddress)) {
    recordPrice(poolId, tokenInAddress, tokenOutAddress, tokenAmountOut, tokenAmountOut.div(tokenAmountIn), event);
  }

  const preferentialToken = getPreferentialPricingAsset([tokenInAddress, tokenOutAddress]);
  if (preferentialToken != ZERO_ADDRESS) {
    addHistoricalPoolLiquidityRecord(poolId, event.block.number, preferentialToken);
  }

  updatePoolLiquidity(poolId, event.block.timestamp);
}
