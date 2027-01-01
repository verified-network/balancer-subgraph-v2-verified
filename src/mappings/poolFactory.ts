// The Verified pool factories of both venues: the Balancer V2 factories and the Uniswap v4 venue's factories emit the
// same PoolCreated event, and their pools answer the same getters. Each pool is indexed from its factory's PoolCreated
// event, with the vault the pool reports, so pools are picked up as soon as they are created.
import { BigInt, Address, Bytes, log } from '@graphprotocol/graph-ts';

import { PoolCreated } from '../types/templates/PoolFactory/PrimaryIssuePoolFactory';
import { Pool, PoolContract } from '../types/schema';
import { PrimaryIssuePool } from '../types/templates/PrimaryIssuePool/PrimaryIssuePool';
import { SecondaryIssuePool } from '../types/templates/SecondaryIssuePool/SecondaryIssuePool';
import { MarginTradingPool } from '../types/templates/MarginTradingPool/MarginTradingPool';
import { PrimaryIssuePoolFactory } from '../types/templates/PoolFactory/PrimaryIssuePoolFactory';
import {
  PrimaryIssuePool as PrimaryPoolTemplate,
  SecondaryIssuePool as SecondaryPoolTemplate,
  MarginTradingPool as MarginTradingPoolTemplate,
} from '../types/templates';

import { ZERO, ZERO_ADDRESS } from './helpers/constants';
import { getPoolTokenManager, getPoolTokens, PoolType, venueOf } from './helpers/pools';
import {
  newPoolEntity,
  createPoolTokenEntity,
  scaleDown,
  getBalancerSnapshot,
  getToken,
  findOrInitializeVault,
} from './helpers/misc';

// the vault the pool is registered in, or the factory's vault if the pool does not say
function vaultOf(event: PoolCreated, poolVault: Address | null): Address {
  if (poolVault !== null) return poolVault;
  let factoryVault = PrimaryIssuePoolFactory.bind(event.address).try_getVault();
  return factoryVault.reverted ? ZERO_ADDRESS : factoryVault.value;
}

// the pool entity, and the pool tokens its vault registers; null if the pool can not be read
function createVerifiedPool(
  event: PoolCreated,
  poolType: string,
  poolId: Bytes,
  swapFee: BigInt,
  vault: Address,
  owner: Address,
  security: Address,
  currency: Address
): Pool | null {
  let tokens = getPoolTokens(vault, poolId);
  if (tokens == null) return null;

  let poolAddress: Address = event.params.pool;
  let pool = Pool.load(poolId.toHexString());
  if (pool == null) {
    pool = newPoolEntity(poolId.toHexString());
    pool.swapFee = scaleDown(swapFee, 18);
    pool.createTime = event.block.timestamp.toI32();
    pool.address = poolAddress;
    pool.oracleEnabled = false;
    pool.tx = event.transaction.hash;
    pool.swapEnabled = true;
    pool.swapEnabledInternal = true;
    pool.isPaused = false;

    let poolToken = getToken(poolAddress);
    pool.name = poolToken.name;
    pool.symbol = poolToken.symbol;

    let aggregate = findOrInitializeVault();
    aggregate.poolCount += 1;
    aggregate.save();

    let vaultSnapshot = getBalancerSnapshot(aggregate.id, event.block.timestamp.toI32());
    vaultSnapshot.poolCount += 1;
    vaultSnapshot.save();
  }

  pool.poolType = poolType;
  pool.factory = event.address;
  pool.vault = vault;
  pool.venue = venueOf(vault);
  pool.owner = owner;
  pool.balancerManager = owner;
  pool.principalToken = security;
  pool.baseToken = currency;
  pool.tokensList = tokens;
  pool.save();

  let poolContract = PoolContract.load(poolAddress.toHexString());
  if (poolContract == null) {
    poolContract = new PoolContract(poolAddress.toHexString());
    poolContract.pool = poolId.toHexString();
    poolContract.save();
  }

  for (let i: i32 = 0; i < tokens.length; i++) {
    let assetManager = getPoolTokenManager(vault, poolId, tokens[i]);
    createPoolTokenEntity(pool, changetype<Address>(tokens[i]), i, assetManager);
  }

  return pool;
}

export function handleNewPrimaryPool(event: PoolCreated): void {
  let poolAddress: Address = event.params.pool;
  let poolContract = PrimaryIssuePool.bind(poolAddress);

  let poolIdCall = poolContract.try_getPoolId();
  if (poolIdCall.reverted) {
    log.warning('Not a primary issue pool: {}', [poolAddress.toHexString()]);
    return;
  }
  let swapFeeCall = poolContract.try_getSwapFeePercentage();
  let vaultCall = poolContract.try_getVault();
  let ownerCall = poolContract.try_getOwner();
  let securityCall = poolContract.try_getSecurity();
  let currencyCall = poolContract.try_getCurrency();

  let pool = createVerifiedPool(
    event,
    PoolType.PrimaryIssue,
    poolIdCall.value,
    swapFeeCall.reverted ? ZERO : swapFeeCall.value,
    vaultOf(event, vaultCall.reverted ? null : vaultCall.value),
    ownerCall.reverted ? ZERO_ADDRESS : ownerCall.value,
    securityCall.reverted ? ZERO_ADDRESS : securityCall.value,
    currencyCall.reverted ? ZERO_ADDRESS : currencyCall.value
  );
  if (pool == null) return;

  PrimaryPoolTemplate.create(poolAddress);
}

export function handleNewSecondaryPool(event: PoolCreated): void {
  let poolAddress: Address = event.params.pool;
  let poolContract = SecondaryIssuePool.bind(poolAddress);

  let poolIdCall = poolContract.try_getPoolId();
  if (poolIdCall.reverted) {
    log.warning('Not a secondary issue pool: {}', [poolAddress.toHexString()]);
    return;
  }
  let swapFeeCall = poolContract.try_getSwapFeePercentage();
  let vaultCall = poolContract.try_getVault();
  let ownerCall = poolContract.try_getOwner();
  let securityCall = poolContract.try_getSecurity();
  let currencyCall = poolContract.try_getCurrency();
  let orderBookCall = poolContract.try__orderbook();

  let pool = createVerifiedPool(
    event,
    PoolType.SecondaryIssue,
    poolIdCall.value,
    swapFeeCall.reverted ? ZERO : swapFeeCall.value,
    vaultOf(event, vaultCall.reverted ? null : vaultCall.value),
    ownerCall.reverted ? ZERO_ADDRESS : ownerCall.value,
    securityCall.reverted ? ZERO_ADDRESS : securityCall.value,
    currencyCall.reverted ? ZERO_ADDRESS : currencyCall.value
  );
  if (pool == null) return;
  if (!orderBookCall.reverted) {
    pool.orderBook = orderBookCall.value;
    pool.save();
  }

  SecondaryPoolTemplate.create(poolAddress);
}

export function handleNewMarginPool(event: PoolCreated): void {
  let poolAddress: Address = event.params.pool;
  let poolContract = MarginTradingPool.bind(poolAddress);

  let poolIdCall = poolContract.try_getPoolId();
  if (poolIdCall.reverted) {
    log.warning('Not a margin trading pool: {}', [poolAddress.toHexString()]);
    return;
  }
  // the margin trading pool on the Uniswap venue reports its fee with getFee only
  let swapFee = ZERO;
  let swapFeeCall = poolContract.try_getSwapFeePercentage();
  if (!swapFeeCall.reverted) {
    swapFee = swapFeeCall.value;
  } else {
    let feeCall = poolContract.try_getFee();
    if (!feeCall.reverted) swapFee = feeCall.value;
  }
  let vaultCall = poolContract.try_getVault();
  let ownerCall = poolContract.try_getOwner();
  let securityCall = poolContract.try_getSecurity();
  let currencyCall = poolContract.try_getCurrency();
  let marginCall = poolContract.try_getMargin();
  let collateralCall = poolContract.try_getCollateral();
  let orderBookCall = poolContract.try__orderbook();

  let pool = createVerifiedPool(
    event,
    PoolType.MarginIssue,
    poolIdCall.value,
    swapFee,
    vaultOf(event, vaultCall.reverted ? null : vaultCall.value),
    ownerCall.reverted ? ZERO_ADDRESS : ownerCall.value,
    securityCall.reverted ? ZERO_ADDRESS : securityCall.value,
    currencyCall.reverted ? ZERO_ADDRESS : currencyCall.value
  );
  if (pool == null) return;
  if (!marginCall.reverted) pool.margin = marginCall.value;
  if (!collateralCall.reverted) pool.collateral = collateralCall.value;
  if (!orderBookCall.reverted) pool.orderBook = orderBookCall.value;
  pool.save();

  MarginTradingPoolTemplate.create(poolAddress);
}
