import { Address, Bytes, log } from '@graphprotocol/graph-ts';
import { Pool } from '../../types/schema';
import { Vault } from '../../types/templates/Vault/Vault';
import { BALANCER_VAULT_ADDRESS, ZERO_ADDRESS } from './constants';

// eslint-disable-next-line @typescript-eslint/no-namespace
export namespace PoolType {
  export const PrimaryIssue = 'PrimaryIssue';
  export const SecondaryIssue = 'SecondaryIssue';
  export const MarginIssue = 'MarginIssue';
}

// eslint-disable-next-line @typescript-eslint/no-namespace
export namespace Venue {
  export const Balancer = 'balancer';
  export const Uniswap = 'uniswap';
}

export function venueOf(vault: Address): string {
  return vault == BALANCER_VAULT_ADDRESS ? Venue.Balancer : Venue.Uniswap;
}

export function getPoolAddress(poolId: string): Address {
  return changetype<Address>(Address.fromHexString(poolId.slice(0, 42)));
}

// the pool's tokens as its vault registers them: the security, the currency and the pool's own token
export function getPoolTokens(vault: Address, poolId: Bytes): Bytes[] | null {
  let tokensCall = Vault.bind(vault).try_getPoolTokens(poolId);
  if (tokensCall.reverted) {
    log.warning('Failed to get pool tokens: {} {}', [vault.toHexString(), poolId.toHexString()]);
    return null;
  }
  return changetype<Bytes[]>(tokensCall.value.value0);
}

// the VerifiedVault has no asset managers and does not answer getPoolTokenInfo: its tokens are managed by no one
export function getPoolTokenManager(vault: Address, poolId: Bytes, tokenAddress: Bytes): Address {
  let managersCall = Vault.bind(vault).try_getPoolTokenInfo(poolId, changetype<Address>(tokenAddress));
  if (managersCall.reverted) return ZERO_ADDRESS;
  return managersCall.value.value3;
}

// a pool is indexed for the events of the vault it is registered in (pools created before the vault was recorded are
// indexed for any)
export function isRegisteredIn(pool: Pool, vault: Address): boolean {
  let poolVault = pool.vault;
  if (poolVault === null) return true;
  return changetype<Bytes>(poolVault).equals(vault);
}
