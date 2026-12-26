import {
  boundCollateralP2MRRoot,
  sentryCollateralRootFromCommitment,
  sentryP2MRRootFromAddress,
} from '@sidhujag/sysweb3-sentry';

export const MAX_SENTRY_DESCRIPTOR_LENGTH = 1024;
const HRP = new Map([['mainnet', 'sys'], ['testnet', 'tsys'], ['regtest', 'bcrt']]);
const hash = /^(?!0{64}$)[a-f\d]{64}$/i;
const common = ['address', 'key_commitment'];
const boundFields = ['bootstrap_owner_address', 'bootstrap_owner_root'];

/** Accept only the public output of Core's protx_generate_collateral_key. */
export function parseSentryCollateralDescriptor(value, capabilities, bound = false) {
  const invalid = () => new Error(bound
    ? 'Paste the public owner-bound descriptor from the cold wallet. Do not paste private keys or backups.'
    : 'Paste the public descriptor from the cold wallet. For this flow, generate it without a bootstrap owner. Do not paste private keys or backups.');
  const genesis = capabilities?.chain?.genesisHash;
  const hrp = HRP.get(capabilities?.network);
  if (!hrp || typeof genesis !== 'string' || !hash.test(genesis) ||
      typeof value !== 'string' || !value.trim() || value.length > MAX_SENTRY_DESCRIPTOR_LENGTH)
    throw invalid();

  let data;
  try {
    data = JSON.parse(value);
  } catch {
    throw invalid();
  }
  const fields = bound ? [...common, ...boundFields] : common;
  if (!data || typeof data !== 'object' || Array.isArray(data) ||
      Object.keys(data).length !== fields.length ||
      fields.some(key => !Object.hasOwn(data, key) || typeof data[key] !== 'string') ||
      !hash.test(data.key_commitment) || (bound && !hash.test(data.bootstrap_owner_root)))
    throw invalid();

  const address = data.address;
  const keyCommitment = data.key_commitment.toLowerCase();
  const bootstrapOwnerRoot = bound ? data.bootstrap_owner_root.toLowerCase() : undefined;
  try {
    const outputRoot = sentryP2MRRootFromAddress(address, hrp);
    if (bound && sentryP2MRRootFromAddress(data.bootstrap_owner_address, hrp) !== bootstrapOwnerRoot)
      throw invalid();
    // Core prints uint256 commitments in display order. Only the bound SDK helper
    // converts that order itself. Keep the original commitment for the API.
    const expected = bound
      ? boundCollateralP2MRRoot(genesis, keyCommitment, bootstrapOwnerRoot)
      : sentryCollateralRootFromCommitment(genesis, keyCommitment.match(/../g).reverse().join(''));
    if (outputRoot !== expected) throw invalid();
  } catch {
    throw new Error('The descriptor does not match this network or collateral address. Check the public output in the cold wallet.');
  }
  return { address: address.toLowerCase(), keyCommitment, ...(bound && { bootstrapOwnerRoot }) };
}
