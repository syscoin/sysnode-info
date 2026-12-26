import { sentryP2MRAddress } from '@sidhujag/sysweb3-sentry';
import { createSentryService, ownerSuiteChanges, serviceChanges, normalizeProTxHash, supportsShrincsOwner } from './sentryService';
test('uses the server review lifetime on all reads, even with a different device clock', async () => {
  const timer = jest.spyOn(Date, 'now').mockReturnValue(12345);
  try {
    const row = { id: 'one', status: 'prepared', reviewRemainingMs: 323, createdAt: 9999999 };
    const expired = { id: 'two', status: 'expired' };
    const client = {
      get: jest.fn().mockResolvedValueOnce({ data: [row, expired] }).mockResolvedValueOnce({ data: row }),
      post: jest.fn().mockResolvedValueOnce({ data: row }),
    };
    const service = createSentryService(client);
    expect(await service.operations()).toEqual([{ ...row, reviewUntil: 12668 }, expired]);
    expect(await service.reconcile('one')).toMatchObject({ reviewUntil: 12668 });
    expect(await service.prepare({})).toMatchObject({ reviewUntil: 12668 });
  } finally {
    timer.mockRestore();
  }
});
test('NEVM omission preserves registration, blank set is not implicit removal', () => {
  expect(serviceChanges({ nevmMode: 'keep', serviceMode: 'set', service: '1.2.3.4:8369' })).toEqual({ service: '1.2.3.4:8369' });
  expect(serviceChanges({ nevmMode: 'remove' })).toEqual({ nevmAddress: '' });
  expect(() => serviceChanges({ nevmMode: 'set', nevmAddress: '' })).toThrow(/NEVM/);
  expect(() => serviceChanges({ nevmMode: 'set', nevmAddress: `0x${'0'.repeat(40)}` })).toThrow(/Remove/);
});
test('normalizes only valid ProTx identities', () => {
  expect(normalizeProTxHash(` ${'AB'.repeat(32)} `)).toBe('ab'.repeat(32));
  expect(() => normalizeProTxHash('https://rpc.example')).toThrow();
});
test('wallet requests never import keys or send secret material to Sysnode', async () => {
  const wallet = jest.fn(async (method) => ({ sys_getPublicKey: 'vpub123', sys_getChangeAddress: 'tsys123', sys_requestAccounts: ['tsys123'] }[method]));
  const service = createSentryService({}, wallet);
  expect(await service.fundingIdentity()).toEqual({ xpub: 'vpub123', changeAddress: 'tsys123' });
  expect(wallet.mock.calls.map(([method]) => method)).toEqual(['sys_requestAccounts', 'sys_getPublicKey', 'sys_getChangeAddress']);
});
test('fee approval signs but never broadcasts in the wallet', async () => {
  const wallet = jest.fn().mockResolvedValueOnce({ feeSigning: 'same-origin-authorized-psbt-v1' }).mockResolvedValueOnce({ psbt: 'signed' });
  expect(await createSentryService({}, wallet).signFees({ psbt: 'unsigned' })).toBe('signed');
  expect(wallet).toHaveBeenCalledWith('sys_sign', [{ psbt: 'unsigned' }]);
  expect(wallet.mock.calls.map(([method]) => method)).toEqual(['sys_getSentryCapabilities', 'sys_sign']);
});
test.each([undefined, false, 'separate-after-operator-authorization'])('fee signing refuses an older wallet before requesting its signature: %p', async (feeSigning) => {
  const wallet = jest.fn().mockResolvedValue({ feeSigning });
  await expect(createSentryService({}, wallet).signFees({ psbt: 'unsigned' })).rejects.toThrow('Update Pali before preparing or signing a Sentry transaction');
  expect(wallet.mock.calls).toEqual([['sys_getSentryCapabilities']]);
});
test('linking a node uses the selected wallet network and never supplies secrets or a URL', async () => {
  const wallet = jest.fn().mockResolvedValue({ linked: true });
  await createSentryService({}, wallet).linkNode('aa'.repeat(32), 'bb'.repeat(32));
  expect(wallet.mock.calls).toEqual([['sys_requestAccounts'], ['sys_linkSentryNode', [{ version: 1, proTxHash: 'aa'.repeat(32), genesisHash: 'bb'.repeat(32) }]]]);
});
test('typed voting uses the fixed context endpoint and only explicit wallet methods', async () => {
  const wallet = jest.fn().mockResolvedValue({});
  const client = { get: jest.fn().mockResolvedValue({ data: { nodes: [] } }) };
  const service = createSentryService(client, wallet);
  const request = { version: 1, proposalHash: 'aa'.repeat(32), nodes: [] };
  await service.votingContext('testnet', request.proposalHash, ['bb'.repeat(32)]);
  await service.connectWallet(); await service.signVote(request);
  expect(client.get).toHaveBeenCalledWith('/api/sentry/v1/voting-context', { params: { network: 'testnet', proposalHash: request.proposalHash, proTxHashes: 'bb'.repeat(32) } });
  expect(wallet.mock.calls).toEqual([['sys_requestAccounts'], ['sys_signSentryVote', [request]]]);
});

const genesis = '28a2c2d251f46fac05ade79085cbcb2ae4ec67ea24f1f1c7b40a348c00521194';
const capabilities = { network: 'regtest', chain: { genesisHash: genesis }, shrincsPaymentActive: true, allowShrincsOwner: true, schemes: ['shrincs-sha256'] };
const walletCaps = { schemes: ['shrincs-sha256'] };
const address = sentryP2MRAddress('12'.repeat(32), 'bcrt');
test.each([null, 'p2mrw1:unsupported'])('HD fee identity fails before change reservation', async key => {
  const wallet = jest.fn().mockResolvedValueOnce([address]).mockResolvedValueOnce(key);
  await expect(createSentryService({}, wallet).fundingIdentity()).rejects.toThrow(/Choose a supported fee account/);
  expect(wallet.mock.calls).toEqual([['sys_requestAccounts'], ['sys_getPublicKey']]);
});
test.each([false, true])('a single receive address requires an explicitly imported account: %s', async imported => {
  const wallet = jest.fn().mockResolvedValueOnce([address]).mockResolvedValueOnce(address)
    .mockResolvedValueOnce({ address, xpub: address, isImported: imported }).mockResolvedValueOnce(address);
  const identity = createSentryService({}, wallet).fundingIdentity();
  if (imported) await expect(identity).resolves.toEqual({ xpub: address, changeAddress: address });
  else {
    await expect(identity).rejects.toThrow(/Choose a supported fee account/);
    expect(wallet).not.toHaveBeenCalledWith('sys_getChangeAddress');
  }
});
const nativeOptions = { capabilities, walletCaps: { ...walletCaps, nativeFunding: 'p2mr-address-v1' }, fundingOutpoint: { txid: '34'.repeat(32), vout: 1 } };
test('address-only native funding uses the selected receive child and distinct reserved change', async () => {
  const changeAddress = sentryP2MRAddress('34'.repeat(32), 'bcrt');
  const wallet = jest.fn().mockResolvedValueOnce([address]).mockResolvedValueOnce(null)
    .mockResolvedValueOnce({ address }).mockResolvedValueOnce(changeAddress);
  await expect(createSentryService({}, wallet).fundingIdentity(nativeOptions)).resolves.toEqual({
    fundingProfile: 'p2mr-hd-v1', xpub: address, changeAddress,
  });
  expect(wallet.mock.calls).toEqual([['sys_requestAccounts'], ['sys_getPublicKey'], ['sys_getAccount'], ['sys_getChangeAddress']]);
});
test.each([{ fundingOutpoint: undefined }, { capabilities: { ...capabilities, network: 'mainnet' } }, { walletCaps }])(
  'native funding rejects missing selection, activation or wallet support', async override => {
    const wallet = jest.fn().mockResolvedValueOnce([address]).mockResolvedValueOnce(null);
    await expect(createSentryService({}, wallet).fundingIdentity({ ...nativeOptions, ...override })).rejects.toThrow();
    expect(wallet).not.toHaveBeenCalledWith('sys_getChangeAddress');
});
test.each([[false, true], [true, false], [true, true]])(
  'native HD fee guidance follows the registration form (%s) and Pali support (%s)',
  async (canSelectFunding, selectedFundingRegistration) => {
    const wallet = jest.fn().mockResolvedValueOnce([address]).mockResolvedValueOnce(null);
    const request = createSentryService({}, wallet).fundingIdentity({
      capabilities, canSelectFunding, walletCaps: { ...nativeOptions.walletCaps, selectedFundingRegistration },
    });
    await expect(request).rejects.toThrow(canSelectFunding && selectedFundingRegistration
      ? /Advanced registration and node actions → Use a specific P2MR payment output/ : /Choose a supported fee account/);
    expect(wallet).not.toHaveBeenCalledWith('sys_getChangeAddress');
  }
);
test('native funding rejects a reused receive child for change', async () => {
  const wallet = jest.fn().mockResolvedValueOnce([address]).mockResolvedValueOnce(null)
    .mockResolvedValueOnce({ address }).mockResolvedValueOnce(address);
  await expect(createSentryService({}, wallet).fundingIdentity(nativeOptions)).rejects.toThrow(/distinct/);
});
test('owner suite fields use the typed registration and successor selectors', () => {
  const opts = { address: 'tsys1z...', walletCaps,
    capabilities: { ...capabilities, network: 'testnet', chain: { genesisHash: '0000066e1a6b9cfeac8295dce0cc8d9170690a74bc4878cf8a0b412554f5c222' } } };
  expect(supportsShrincsOwner(capabilities)).toBe(false);
  expect(ownerSuiteChanges({ ...opts, operation: 'register', allowRegistration: true })).toEqual({ ownerLeafVersion: 198 });
  expect(ownerSuiteChanges({ ...opts, operation: 'updateRegistrar' })).toEqual({ nextOwnerLeafVersion: 198 });
  expect(() => ownerSuiteChanges({ ...opts, operation: 'rotateOperator', incumbent: 194 })).toThrow(/unavailable/);
  expect(ownerSuiteChanges({ ...opts, operation: 'updateRegistrar', incumbent: 198, address: undefined })).toEqual({});
  expect(() => ownerSuiteChanges({ ...opts, operation: 'register', address: 'shrincs-sha256:tsys1z...', allowRegistration: false })).toThrow(/mode/);
  expect(() => ownerSuiteChanges({ ...opts, operation: 'registerOperator', capabilities: {} })).toThrow(/unavailable/);
  expect(() => ownerSuiteChanges({ ...opts, operation: 'registerOperator', walletCaps: {} })).toThrow(/Update Pali/);
  expect(ownerSuiteChanges({ operation: 'register', address: 'legacy' })).toEqual({});
});


test.each([
  ['mainnet', '0000022642db0346b6e01c2a397471f4f12e65d4f4251ec96c1f85367a61a7ab', 'sys'],
  ['testnet', '0000066e1a6b9cfeac8295dce0cc8d9170690a74bc4878cf8a0b412554f5c222', 'tsys'],
])('uses verified %s genesis and native HRP for SHRINCS funding', async (network, genesisHash, hrp) => {
  const caps = { ...capabilities, network, chain: { genesisHash } };
  const receive = sentryP2MRAddress('12'.repeat(32), hrp);
  const changeAddress = sentryP2MRAddress('34'.repeat(32), hrp);
  const wallet = jest.fn().mockResolvedValueOnce([receive]).mockResolvedValueOnce(null)
    .mockResolvedValueOnce({ address: receive }).mockResolvedValueOnce(changeAddress);
  expect(supportsShrincsOwner(caps)).toBe(true);
  expect(supportsShrincsOwner({ ...caps, shrincsPaymentActive: false })).toBe(false);
  expect(supportsShrincsOwner({ ...caps, chain: { genesisHash: genesis } })).toBe(false);
  await expect(createSentryService({}, wallet).fundingIdentity({ ...nativeOptions, capabilities: caps })).resolves.toEqual({
    fundingProfile: 'p2mr-hd-v1', xpub: receive, changeAddress,
  });
  const wrongWallet = jest.fn().mockResolvedValueOnce([address]).mockResolvedValueOnce(null)
    .mockResolvedValueOnce({ address });
  await expect(createSentryService({}, wrongWallet).fundingIdentity({ ...nativeOptions, capabilities: caps })).rejects.toThrow();
  expect(wrongWallet).not.toHaveBeenCalledWith('sys_getChangeAddress');
  const wrongChange = jest.fn().mockResolvedValueOnce([receive]).mockResolvedValueOnce(null)
    .mockResolvedValueOnce({ address: receive }).mockResolvedValueOnce(address);
  await expect(createSentryService({}, wrongChange).fundingIdentity({ ...nativeOptions, capabilities: caps })).rejects.toThrow();
});
