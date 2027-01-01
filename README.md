# Verified pools subgraph

Indexes the Verified pools for the dapps:
- primary issue pools (`PrimaryIssue`);
- secondary issue pools (`SecondaryIssue`), with their orders, trades and pre-trades;
- margin trading pools (`MarginIssue`), with their orders and trades.

It covers both venues the pools are deployed on:
- **balancer**: the Balancer V2 Vault, and the pool factories of balancer-v2-verified;
- **uniswap**: the VerifiedVault of verified-uniswap-v4, and its pool factories. The VerifiedVault emits the Balancer
  Vault's `Swap` and `PoolBalanceChanged` events. Its pools emit the same events, and answer the same getters, as the
  Balancer pools.

A pool is indexed from its factory's `PoolCreated` event, with the vault the pool reports (`Pool.vault`, `Pool.venue`).
A network can have both venues; the aggregate `Balancer` entity (id `2`) sums the pools of all of them.

The Balancer pool types that Verified does not use have been removed: their schema, mappings, ABIs and manifest
entries. This includes weighted, stable, linear, Gyro, FX and managed pools, the offchain secondaries pool, the
curation EventEmitter, internal balances, asset management, and the trade pair and token snapshots. They are in the
history before this change. The fields the dapps query are kept: `amp` and `PoolToken.weight` stay in the schema and
are always null.

## Networks come from the deployments

`scripts/generate-manifests.ts` writes one manifest per network:
- `subgraph.yaml` for mainnet;
- `subgraph.<network>.yaml` for each other network.

It takes the vault and the pool factories of each venue from two places:
1. **The verified-deployments records.** Each deploy run of verified-deployments writes
   `deployments/<network>-<mode>.subgraph.json`, with:
   - the chain and the venue;
   - the venue's vault and pool factories;
   - the block each factory was deployed at.

   A venue recorded for a chain replaces that venue in `networks.yaml`.
2. **`networks.yaml`**, for factories the deployment tool does not know about, such as those deployed before it.

Where the records are read from, in order:
- `--deployments <dir>`;
- `$VERIFIED_DEPLOYMENTS`;
- `../verified-deployments/deployments`.

If a factory's deployment block is not recorded, the block comes from one of these, in order:
- `networks.yaml`, when it gives the same address;
- the earliest block the deployment recorded.

The vault is indexed from the earliest factory block, since none of its pools is older.

So after a deployment of either venue, regenerate the manifests and redeploy the subgraph. After that, every pool the
factories create is indexed as it is created.

```
yarn                          # install
yarn codegen                  # generate the manifests and the types (src/types)
yarn generate-assets base     # the pricing assets of the network (src/mappings/helpers/assets.ts)
graph build subgraph.base.yaml
yarn deploy-base              # all of the above, then deploy (see package.json for the other networks)
```

The graph network of a chain is looked up in `NETWORK_OF_CHAIN` in `scripts/generate-manifests.ts`. Add chains there.

## Local

```
yarn create:local && yarn deploy:local
```
