import { boundCollateralP2MRRoot, sentryCollateralRootFromCommitment, sentryP2MRAddress } from '@sidhujag/sysweb3-sentry';
import { parseSentryCollateralDescriptor } from './sentryCollateralDescriptor';

const genesisHash = '0000066e1a6b9cfeac8295dce0cc8d9170690a74bc4878cf8a0b412554f5c222';
const caps = { network: 'testnet', chain: { genesisHash } };
const key = '000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f';
const rawKey = '1f1e1d1c1b1a191817161514131211100f0e0d0c0b0a09080706050403020100';
const owner = '31'.repeat(32);
const plain = {
  address: sentryP2MRAddress(sentryCollateralRootFromCommitment(genesisHash, rawKey), 'tsys'),
  key_commitment: key,
};
const bound = {
  address: sentryP2MRAddress(boundCollateralP2MRRoot(genesisHash, key, owner), 'tsys'),
  key_commitment: key,
  bootstrap_owner_root: owner,
  bootstrap_owner_address: sentryP2MRAddress(owner, 'tsys'),
};
const parse = (value, network = caps, ownerBound = false) =>
  parseSentryCollateralDescriptor(JSON.stringify(value), network, ownerBound);

test('accepts the public Core descriptor for funded registration and rollover', () => {
  expect(parse(plain)).toEqual({ address: plain.address, keyCommitment: key });
  expect(() => parse({ ...plain, key_commitment: rawKey })).toThrow(/does not match/);
});

test('requires both public owner fields and checks that the address binds them', () => {
  expect(parse(bound, caps, true)).toEqual({ address: bound.address, keyCommitment: key, bootstrapOwnerRoot: owner });
  expect(() => parse({ ...bound, bootstrap_owner_address: plain.address }, caps, true)).toThrow(/does not match/);
  expect(() => parse({ ...bound, address: plain.address }, caps, true)).toThrow(/does not match/);
  expect(() => parse(plain, caps, true)).toThrow(/owner-bound/);
  expect(() => parse(bound)).toThrow(/without a bootstrap owner/);
});

test('rejects mismatched network, genesis, commitment and nonpublic fields', () => {
  expect(() => parse(plain, { ...caps, network: 'mainnet' })).toThrow(/does not match/);
  expect(() => parse(plain, { ...caps, chain: { genesisHash: '42'.repeat(32) } })).toThrow(/does not match/);
  expect(() => parse({ ...plain, key_commitment: '51'.repeat(32) })).toThrow(/does not match/);
  expect(() => parse({ ...plain, private_key: 'do-not-send' })).toThrow(/Do not paste private keys/);
  expect(() => parseSentryCollateralDescriptor(' '.repeat(2048), caps)).toThrow(/public descriptor/);
});
