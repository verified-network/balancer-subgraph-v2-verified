/**
 * Writes a manifest for each network the Verified pools are deployed on: subgraph.yaml for mainnet and
 * subgraph.<network>.yaml for the others, from manifest.template.yaml.
 *
 * What is indexed on a network is the vault and the pool factories of each venue deployed on it. They come from
 *  - the records of verified-deployments: deployments/*.subgraph.json, which each deploy run writes, with the chain, the
 *    venue (balancer or uniswap), its vault and its factories and the blocks they were deployed at. A venue recorded
 *    for a chain replaces that venue's entry in networks.yaml;
 *  - networks.yaml, for factories the deployment tool does not know about.
 * The pools themselves are indexed from the factories' PoolCreated events, so the subgraph picks up every pool that
 * is created once its factories are in the manifest.
 *
 * usage: yarn generate-manifests [--deployments <dir>]   (default: $VERIFIED_DEPLOYMENTS, or
 *        ../verified-deployments/deployments next to this repository)
 */
import yaml = require('js-yaml');
import Handlebars = require('handlebars');
import fs = require('fs-extra');
import path = require('path');

type Venue = 'balancer' | 'uniswap';
type Kind = 'primary' | 'secondary' | 'margin';

interface Factory {
  address: string;
  startBlock?: number | null;
}

type VenueConfig = { vault: string } & Partial<Record<Kind, Factory>>;

interface NetworkConfig {
  graft?: { base: string; block: number };
  balancer?: VenueConfig;
  uniswap?: VenueConfig;
}

interface DeploymentRecord {
  chainId: number;
  venue: Venue;
  vault: string | null;
  factories: Record<Kind, Factory | null>;
  firstBlock: number | null;
}

// The Graph's names of the chains
const NETWORK_OF_CHAIN: Record<number, string> = {
  1: 'mainnet',
  10: 'optimism',
  100: 'gnosis',
  137: 'matic',
  8453: 'base',
  42161: 'arbitrum-one',
  43114: 'avalanche',
  84532: 'base-sepolia',
  421614: 'arbitrum-sepolia',
  11155111: 'sepolia',
};

const VENUES: Venue[] = ['balancer', 'uniswap'];
const KINDS: Kind[] = ['primary', 'secondary', 'margin'];
const VAULT_NAME: Record<Venue, string> = { balancer: 'BalancerVault', uniswap: 'VerifiedVault' };
const PREFIX: Record<Venue, string> = { balancer: 'Balancer', uniswap: 'Uniswap' };
const FACTORY: Record<Kind, { abi: string; handler: string }> = {
  primary: { abi: 'PrimaryIssuePoolFactory', handler: 'handleNewPrimaryPool' },
  secondary: { abi: 'SecondaryIssuePoolFactory', handler: 'handleNewSecondaryPool' },
  margin: { abi: 'MarginTradingPoolFactory', handler: 'handleNewMarginPool' },
};
// what the factory handlers call: the factory, the vault, and the new pool
const FACTORY_ABIS = [
  'Vault',
  'ERC20',
  'PrimaryIssuePoolFactory',
  'PrimaryIssuePool',
  'SecondaryIssuePool',
  'MarginTradingPool',
];

const root = path.resolve(__dirname, '..');

function deploymentsDir(): string {
  const i = process.argv.indexOf('--deployments');
  if (i > 0 && process.argv[i + 1]) return path.resolve(process.argv[i + 1]);
  if (process.env.VERIFIED_DEPLOYMENTS) return path.resolve(process.env.VERIFIED_DEPLOYMENTS);
  return path.resolve(root, '../verified-deployments/deployments');
}

// the venues verified-deployments records, by network: the latest record of a chain and venue wins
function readDeployments(dir: string): Record<string, Partial<Record<Venue, DeploymentRecord>>> {
  const byNetwork: Record<string, Partial<Record<Venue, DeploymentRecord & { file: string; mtime: number }>>> = {};
  if (!fs.existsSync(dir)) {
    console.log(`no verified-deployments records at ${dir}: networks.yaml only`);
    return byNetwork;
  }
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.subgraph.json'))) {
    const full = path.join(dir, file);
    const record: DeploymentRecord = JSON.parse(fs.readFileSync(full, 'utf8'));
    const network = NETWORK_OF_CHAIN[record.chainId];
    if (!network) {
      console.log(`  skip ${file}: chain ${record.chainId} has no graph network name in NETWORK_OF_CHAIN`);
      continue;
    }
    if (!VENUES.includes(record.venue) || !record.vault) {
      console.log(`  skip ${file}: no vault recorded for venue ${record.venue}`);
      continue;
    }
    const mtime = fs.statSync(full).mtimeMs;
    const venues = (byNetwork[network] = byNetwork[network] || {});
    const previous = venues[record.venue];
    if (previous) {
      console.log(`  ${network} ${record.venue}: ${file} and ${previous.file} record it, using the newer`);
      if (previous.mtime > mtime) continue;
    }
    venues[record.venue] = { ...record, file, mtime };
  }
  return byNetwork;
}

function sameAddress(a?: string | null, b?: string | null): boolean {
  return Boolean(a && b && a.toLowerCase() === b.toLowerCase());
}

// the venue as the record gives it, with the start blocks it does not know taken from networks.yaml
function fromRecord(network: string, record: DeploymentRecord, configured?: VenueConfig): VenueConfig {
  const venue: VenueConfig = { vault: record.vault as string };
  for (const kind of KINDS) {
    const factory = record.factories[kind];
    if (!factory || !factory.address) continue;
    let startBlock = factory.startBlock;
    const known = configured && configured[kind];
    if (startBlock == null && known && sameAddress(known.address, factory.address)) startBlock = known.startBlock;
    if (startBlock == null && record.firstBlock != null) {
      console.log(
        `  ${network} ${record.venue} ${kind}: no deployment block recorded, from block ${record.firstBlock}`
      );
      startBlock = record.firstBlock;
    }
    if (startBlock == null) {
      throw new Error(
        `${network} ${record.venue} ${kind} factory ${factory.address}: set its startBlock in networks.yaml`
      );
    }
    venue[kind] = { address: factory.address, startBlock };
  }
  return venue;
}

function manifestConfig(network: string, config: NetworkConfig) {
  const vaults: { name: string; address: string; startBlock: number }[] = [];
  const factories: {
    name: string;
    address: string;
    startBlock: number;
    abi: string;
    handler: string;
    abis: string[];
  }[] = [];
  for (const venue of VENUES) {
    const v = config[venue];
    if (!v) continue;
    const blocks: number[] = [];
    for (const kind of KINDS) {
      const f = v[kind];
      if (!f || !f.address) continue;
      if (f.startBlock == null) throw new Error(`${network} ${venue} ${kind}: no startBlock`);
      blocks.push(f.startBlock);
      factories.push({
        name: `${PREFIX[venue]}${FACTORY[kind].abi}`,
        address: f.address,
        startBlock: f.startBlock,
        abi: FACTORY[kind].abi,
        handler: FACTORY[kind].handler,
        abis: FACTORY_ABIS.includes(FACTORY[kind].abi) ? FACTORY_ABIS : [FACTORY[kind].abi, ...FACTORY_ABIS],
      });
    }
    // no pool of the vault is older than its factories
    if (blocks.length) vaults.push({ name: VAULT_NAME[venue], address: v.vault, startBlock: Math.min(...blocks) });
  }
  return { network, graft: config.graft, vaults, factories };
}

const generateManifests = async (): Promise<void> => {
  const networks = (yaml.load(await fs.readFile(path.join(root, 'networks.yaml'), 'utf-8')) || {}) as Record<
    string,
    NetworkConfig
  >;
  const deployments = readDeployments(deploymentsDir());
  for (const [network, venues] of Object.entries(deployments)) {
    const config = (networks[network] = networks[network] || {});
    for (const venue of VENUES) {
      const record = venues[venue];
      if (record) config[venue] = fromRecord(network, record, config[venue]);
    }
  }

  const template = Handlebars.compile(fs.readFileSync(path.join(root, 'manifest.template.yaml')).toString());
  for (const [network, config] of Object.entries(networks)) {
    const manifest = manifestConfig(network, config);
    if (!manifest.factories.length) {
      console.log(`  skip ${network}: no pool factories`);
      continue;
    }
    const file = `subgraph${network === 'mainnet' ? '' : `.${network}`}.yaml`;
    fs.writeFileSync(path.join(root, file), template(manifest));
    if (config.graft) {
      // the same subgraph synced from the start
      fs.writeFileSync(path.join(root, `subgraph.${network}.full.yaml`), template({ ...manifest, graft: undefined }));
    }
    const venues = VENUES.filter((v) => config[v]).join(' and ');
    console.log(`${file}: ${venues}, ${manifest.factories.length} factories`);
  }
};

generateManifests().catch((e) => {
  console.error(e.message || e);
  process.exit(1);
});
