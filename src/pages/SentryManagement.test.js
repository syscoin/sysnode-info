import React from 'react';
import { boundCollateralP2MRRoot, sentryCollateralRootFromCommitment, sentryP2MRAddress } from '@sidhujag/sysweb3-sentry';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import SentryManagement from './SentryManagement';
import { createSentryService } from '../lib/sentryService';
import { MemoryRouter } from 'react-router-dom';

jest.mock('../context/AuthContext', () => ({ useAuth: () => ({ user: { id: 'test', email: 'test@example.invalid' }, isAuthenticated: true }) }));
jest.mock('../context/VaultContext', () => ({ useVault: () => ({ isEmpty: true, isUnlocked: false }) }));

const HASH = 'a'.repeat(64);
const coldDescriptor = (chain, key, hrp = 'tsys', owner) => ({
  address: sentryP2MRAddress(owner
    ? boundCollateralP2MRRoot(chain.genesisHash, key.toLowerCase(), owner)
    : sentryCollateralRootFromCommitment(chain.genesisHash, key.toLowerCase()), hrp),
  key_commitment: key,
  ...(owner && { bootstrap_owner_root: owner, bootstrap_owner_address: sentryP2MRAddress(owner, hrp) }),
});
const FEE_SIGNING = 'same-origin-authorized-psbt-v1';
const PQ_CHAIN = { genesisHash: '0000066e1a6b9cfeac8295dce0cc8d9170690a74bc4878cf8a0b412554f5c222', era: 'pq-v4' };
const SHRINCS = { schemes: ['shrincs-sha256'], allowShrincsOwner: true, shrincsPaymentActive: true };
const node = { network: 'testnet', proTxHash: HASH, label: 'My test node' };
const current = { chain: { genesisHash: 'c'.repeat(64), era: 'legacy-v3' }, node: { proTxHash: HASH, operatorPublicKey: 'b'.repeat(96), service: '1.2.3.4:18369', nevmAddress: '' } };
afterEach(() => { delete window.pali; });
function makeService() {
  const request = { version: 1, operation: 'updateService', chain: current.chain, transactionHex: 'abcd' };
  return {
    capabilities: jest.fn().mockResolvedValue({ version: 1, network: 'testnet', chain: current.chain, operations: ['updateService'] }),
    nodes: jest.fn().mockResolvedValue([node]), operations: jest.fn().mockResolvedValue([]),
    context: jest.fn().mockResolvedValue(current), watch: jest.fn().mockResolvedValue([node]),
    walletCapabilities: jest.fn().mockResolvedValue({ operations: ['updateService'], feeSigning: FEE_SIGNING }),
    connectWallet: jest.fn().mockResolvedValue(['tsys-initial']),
    fundingIdentity: jest.fn().mockResolvedValue({ xpub: 'vpub', changeAddress: 'tsys' }),
    prepare: jest.fn().mockResolvedValue({ id: 'op1', prepared: { request, review: { changes: { nevmAddress: { previous: '', next: `0x${'12'.repeat(20)}` } }, feeSatoshis: '1000' } } }),
    signOperation: jest.fn().mockResolvedValue({ transactionHex: 'authorized' }),
    authorize: jest.fn().mockResolvedValue({ psbt: { psbt: 'unsigned' } }),
    signFees: jest.fn().mockResolvedValue('signed'),
    submit: jest.fn().mockResolvedValue({ id: 'op1', status: 'submitted', txid: 'f'.repeat(64) }),
    reconcile: jest.fn().mockResolvedValue({ id: 'op1', status: 'confirmed', txid: 'f'.repeat(64) }),
    retry: jest.fn().mockResolvedValue({ id: 'old', status: 'submitted', txid: 'f'.repeat(64) }),
    linkNode: jest.fn().mockResolvedValue({ version: 1, linked: true, genesisHash: current.chain.genesisHash, proTxHash: HASH }),
  };
}
async function editNEVM(service) {
  render(<MemoryRouter><SentryManagement service={service} /></MemoryRouter>);
  fireEvent.click(await screen.findByRole('button', { name: /My test node/ }));
  await screen.findByLabelText('NEVM address');
  fireEvent.change(screen.getByLabelText('NEVM address'), { target: { value: 'set' } });
  fireEvent.change(screen.getByLabelText('New NEVM address'), { target: { value: `0x${'12'.repeat(20)}` } });
}
test('zero operator reward blocks a new payout before wallet access', async () => {
  const service = makeService();
  service.context.mockResolvedValue({ ...current, operatorReward: 0 });
  await editNEVM(service);
  expect(screen.getByRole('option', { name: /Update payout address/ })).toBeDisabled();
  fireEvent.change(screen.getByLabelText('Operator payout'), { target: { value: 'set' } });
  fireEvent.change(screen.getByLabelText('New payout address'), { target: { value: 'payee' } });
  fireEvent.click(screen.getByRole('button', { name: 'Prepare update' }));
  expect(await screen.findByRole('alert')).toHaveTextContent(/nonzero operator reward/);
  expect(service.connectWallet).not.toHaveBeenCalled();
  expect(service.fundingIdentity).not.toHaveBeenCalled();
  expect(service.prepare).not.toHaveBeenCalled();
});

test.each([[0, 'keep', undefined], [0, 'remove', ''], [0.29, 'set', 'payee']])(
  'operator reward %s permits %s', async (operatorReward, mode, address) => {
    const service = makeService();
    service.context.mockResolvedValue({ ...current, operatorReward });
    await editNEVM(service);
    const select = screen.getByLabelText('Operator payout');
    expect(select.querySelector(`option[value="${mode}"]`)).toBeEnabled();
    fireEvent.change(select, { target: { value: mode } });
    if (address) fireEvent.change(screen.getByLabelText('New payout address'), { target: { value: address } });
    fireEvent.click(screen.getByRole('button', { name: 'Prepare update' }));
    await screen.findByRole('button', { name: 'Review and sign in Pali' });
    expect(service.prepare.mock.calls[0][0].changes.operatorPayoutAddress).toBe(address);
  }
);

test('explains an authoritative payout rejection when the reward is unknown', async () => {
  const service = makeService();
  service.prepare.mockRejectedValue({ code: 'operator_reward_required' });
  await editNEVM(service);
  expect(screen.getByRole('option', { name: /Update payout address/ })).toBeEnabled();
  fireEvent.change(screen.getByLabelText('Operator payout'), { target: { value: 'set' } });
  fireEvent.change(screen.getByLabelText('New payout address'), { target: { value: 'payee' } });
  fireEvent.click(screen.getByRole('button', { name: 'Prepare update' }));
  expect(await screen.findByRole('alert')).toHaveTextContent(/nonzero operator reward/);
  expect(service.signOperation).not.toHaveBeenCalled();
});

test('initial wallet connection is not treated as a change to an already-approved account', async () => {
  const handlers = {};
  window.pali = { request: jest.fn(), on: (event, callback) => { handlers[event] = callback; }, removeListener: jest.fn() };
  const service = makeService();
  service.connectWallet.mockImplementation(async () => { handlers.accountsChanged?.(['tsys-initial']); return ['tsys-initial']; });
  // The real capability method also connects when not yet permitted.
  service.walletCapabilities.mockImplementation(async () => { if (!service.connectWallet.mock.calls.length) handlers.accountsChanged?.(['tsys-initial']); return { operations: ['updateService'], feeSigning: FEE_SIGNING }; });
  await editNEVM(service);
  fireEvent.click(screen.getByRole('button', { name: 'Prepare update' }));
  expect(await screen.findByRole('button', { name: 'Review and sign in Pali' })).toBeVisible();
  expect(service.prepare).toHaveBeenCalledTimes(1);
  expect(service.connectWallet.mock.invocationCallOrder[0]).toBeLessThan(service.walletCapabilities.mock.invocationCallOrder[0]);
  expect(screen.queryByText(/wallet account or network changed/i)).not.toBeInTheDocument();
  delete window.pali;
});
test('a delayed initial account notification preserves the verified connection', async () => {
  const handlers = {};
  window.pali = { request: jest.fn(), on: (event, callback) => { handlers[event] = callback; }, removeListener: jest.fn() };
  const service = makeService();
  service.fundingIdentity.mockImplementation(async () => { handlers.accountsChanged(['tsys-initial']); return { xpub: 'vpub', changeAddress: 'tsys' }; });
  await editNEVM(service);
  fireEvent.click(screen.getByRole('button', { name: 'Prepare update' }));
  expect(await screen.findByRole('button', { name: 'Review and sign in Pali' })).toBeVisible();
  expect(service.prepare).toHaveBeenCalledTimes(1);
});
test.each(['accountsChanged', 'chainChanged'])('a real %s after connection stops funding before preparation', async (event) => {
  const handlers = {};
  window.pali = { request: jest.fn(), on: (name, callback) => { handlers[name] = callback; }, removeListener: jest.fn() };
  const service = makeService();
  service.fundingIdentity.mockImplementation(async () => { handlers[event](event === 'accountsChanged' ? ['another-account'] : '0x39'); return { xpub: 'vpub', changeAddress: 'tsys' }; });
  await editNEVM(service);fireEvent.click(screen.getByRole('button', { name: 'Prepare update' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('wallet account or network changed');
  expect(service.prepare).not.toHaveBeenCalled();expect(service.signOperation).not.toHaveBeenCalled();
});
test.each(['accountsChanged', 'chainChanged'])('a real %s during fee approval never submits its returned signature', async (event) => {
  const handlers = {};
  window.pali = { request: jest.fn(), on: (name, callback) => { handlers[name] = callback; }, removeListener: jest.fn() };
  const service = makeService();let complete;
  service.signFees.mockImplementation(() => new Promise(resolve => { complete = resolve; }));
  await editNEVM(service);fireEvent.click(screen.getByRole('button', { name: 'Prepare update' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Review and sign in Pali' }));
  await waitFor(() => expect(complete).toEqual(expect.any(Function)));
  await act(async () => { handlers[event](event === 'accountsChanged' ? ['another-account'] : '0x39');complete('signed'); });
  expect(await screen.findByRole('alert')).toHaveTextContent('wallet account or network changed');
  expect(service.submit).not.toHaveBeenCalled();
});
test('cancelled initial connection never asks for fee capability or funding', async () => {
  const service = makeService();service.connectWallet.mockRejectedValue(new Error('User rejected'));
  await editNEVM(service);fireEvent.click(screen.getByRole('button', { name: 'Prepare update' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('User rejected');
  expect(service.walletCapabilities).not.toHaveBeenCalled();expect(service.fundingIdentity).not.toHaveBeenCalled();expect(service.prepare).not.toHaveBeenCalled();
});
test('disconnect clears the old review and a new account can explicitly reconnect without reloading', async () => {
  const handlers = {};
  window.pali = { request: jest.fn(), on: (name, callback) => { handlers[name] = callback; }, removeListener: (name, callback) => { if (handlers[name] === callback) delete handlers[name]; } };
  const service = makeService();
  await editNEVM(service);fireEvent.click(screen.getByRole('button', { name: 'Prepare update' }));
  await screen.findByRole('button', { name: 'Review and sign in Pali' });
  act(() => handlers.accountsChanged([]));
  expect(screen.queryByRole('button', { name: 'Review and sign in Pali' })).not.toBeInTheDocument();
  service.connectWallet.mockImplementationOnce(async () => { handlers.accountsChanged?.(['new-account']); return ['new-account']; });
  fireEvent.click(screen.getByRole('button', { name: 'Prepare update' }));
  await screen.findByRole('button', { name: 'Review and sign in Pali' });
  expect(service.prepare).toHaveBeenCalledTimes(2);
  act(() => handlers.accountsChanged(['third-account']));
  expect(screen.queryByRole('button', { name: 'Review and sign in Pali' })).not.toBeInTheDocument();
  expect(service.signOperation).not.toHaveBeenCalled();
});
test('a rejected reconnect retires the earlier prepared review without signing it', async () => {
  const service = makeService();await editNEVM(service);
  fireEvent.click(screen.getByRole('button', { name: 'Prepare update' }));await screen.findByRole('button', { name: 'Review and sign in Pali' });
  service.connectWallet.mockRejectedValueOnce(new Error('User rejected'));
  fireEvent.click(screen.getByRole('button', { name: 'Prepare update' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('User rejected');
  expect(screen.queryByRole('button', { name: 'Review and sign in Pali' })).not.toBeInTheDocument();
  expect(service.prepare).toHaveBeenCalledTimes(1);expect(service.signOperation).not.toHaveBeenCalled();
});
test.each([undefined, false, 'separate-after-operator-authorization'])('an unsupported fee capability blocks preparation before funding or approvals: %p', async (feeSigning) => {
  const service = makeService();
  service.walletCapabilities.mockResolvedValue({ operations: ['updateService'], feeSigning });
  await editNEVM(service);
  fireEvent.click(screen.getByRole('button', { name: 'Prepare update' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Update Pali before preparing or signing a Sentry transaction');
  expect(service.fundingIdentity).not.toHaveBeenCalled();
  expect(service.prepare).not.toHaveBeenCalled();
  expect(service.signOperation).not.toHaveBeenCalled();
  expect(service.signFees).not.toHaveBeenCalled();
});
test('an older wallet cannot prepare authority management', async () => {
  const service = makeService();
  await editRevocation(service);
  service.walletCapabilities.mockResolvedValue({ operations: ['revoke'] });
  fireEvent.click(screen.getByRole('button', { name: 'Prepare operation' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Update Pali before preparing or signing a Sentry transaction');
  expect(service.fundingIdentity).not.toHaveBeenCalled();
  expect(service.prepare).not.toHaveBeenCalled();
  expect(service.signOperation).not.toHaveBeenCalled();
});
test.each([
  ['cancel review', 'd'.repeat(64)],
  ['decline connection', 'd'.repeat(64)],
  ['same node', HASH],
])('resuming a saved review keeps edits scoped to their node on %s', async (action, other) => {
  const service = makeService();
  const saved = { id: 'old', status: 'prepared', network: 'testnet', proTxHash: other, prepared: (await service.prepare()).prepared };
  service.prepare.mockClear();
  service.operations.mockResolvedValue([saved]);
  service.reconcile.mockResolvedValue(saved);
  service.context.mockResolvedValueOnce(current).mockResolvedValue({ ...current, node: { ...current.node, proTxHash: other } });
  await editNEVM(service);
  fireEvent.change(screen.getByLabelText('Operator payout'), { target: { value: 'remove' } });
  if (action === 'decline connection') service.connectWallet.mockRejectedValueOnce(new Error('User rejected'));
  fireEvent.click(screen.getByRole('button', { name: 'Resume review' }));
  if (action !== 'decline connection') fireEvent.click(await screen.findByRole('button', { name: 'Cancel review' }));
  else expect(await screen.findByRole('alert')).toHaveTextContent('User rejected');
  expect(service.context).toHaveBeenLastCalledWith('testnet', other);
  if (other === HASH) {
    expect(screen.getByLabelText('Operator payout')).toHaveValue('remove');
    expect(screen.getByLabelText('NEVM address')).toHaveValue('set');
    return;
  }
  expect(screen.getByLabelText('Operator payout')).toHaveValue('keep');
  expect(screen.getByLabelText('NEVM address')).toHaveValue('keep');
  fireEvent.click(screen.getByRole('button', { name: 'Prepare update' }));
  await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Choose at least one field'));
  expect(service.prepare).not.toHaveBeenCalled();
  expect(service.connectWallet).toHaveBeenCalledTimes(1);
});
test('an older wallet cannot resume a saved fee-bearing review', async () => {
  const service = makeService();
  service.walletCapabilities.mockResolvedValue({ operations: ['updateService'] });
  const saved = { id: 'old', status: 'prepared', network: 'testnet', proTxHash: HASH, prepared: (await service.prepare()).prepared };
  service.operations.mockResolvedValue([saved]);
  service.reconcile.mockResolvedValue(saved);
  render(<MemoryRouter><SentryManagement service={service} /></MemoryRouter>);
  fireEvent.click(await screen.findByRole('button', { name: 'Resume review' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Update Pali before preparing or signing a Sentry transaction');
  expect(service.reconcile).toHaveBeenCalledWith('old');
  expect(service.signOperation).not.toHaveBeenCalled();
});
test('two local approvals precede exactly one backend publication', async () => {
  const service = makeService(); await editNEVM(service);
  fireEvent.click(screen.getByRole('button', { name: 'Prepare update' }));
  const sign = await screen.findByRole('button', { name: 'Review and sign in Pali' });
  expect(service.prepare).toHaveBeenCalledWith(expect.objectContaining({ changes: { nevmAddress: `0x${'12'.repeat(20)}` } }));
  fireEvent.click(sign); fireEvent.click(sign);
  await waitFor(() => expect(service.submit).toHaveBeenCalledTimes(1));
  expect(service.signOperation).toHaveBeenCalledTimes(1);
  expect(service.authorize).toHaveBeenCalledWith('op1', { transactionHex: 'authorized' });
  expect(service.signFees).toHaveBeenCalledWith({ psbt: 'unsigned' }, expect.any(Function));
});
test('rejected operator approval never signs fees or broadcasts', async () => {
  const service = makeService(); service.signOperation.mockRejectedValue(new Error('User rejected'));
  await editNEVM(service); fireEvent.click(screen.getByRole('button', { name: 'Prepare update' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Review and sign in Pali' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('User rejected');
  expect(service.signFees).not.toHaveBeenCalled(); expect(service.submit).not.toHaveBeenCalled();
});
test.each(['revoked', 'missing', 'active'])('service recovery uses the current PQ operator state (%s)', async (state) => {
  const service = makeService();
  const chain = { ...current.chain, era: 'pq-v4' };
  service.capabilities.mockResolvedValue({ version: 1, network: 'testnet', chain,
    operations: ['updateService', 'registerOperator', 'rotateOperator', 'revoke'] });
  service.context.mockResolvedValue({ ...current, chain, node: { ...current.node,
    poseBanHeight: 10, pqOwnerRecord: { keyVersion: 1 },
    pqRecord: state === 'missing' ? undefined : { keyVersion: 1 }, operatorRevoked: state === 'revoked',
  } });
  render(<MemoryRouter><SentryManagement service={service} /></MemoryRouter>);
  fireEvent.click(await screen.findByRole('button', { name: /My test node/ }));
  await screen.findByRole('button', { name: 'Link node to Pali' });
  expect(!!screen.queryByText(/Operator public key .revoked./i)).toBe(state === 'revoked');
  const active = state === 'active';
  expect(!!screen.queryByText(/Set its public IP and port/)).toBe(active);
  expect(!!screen.queryByText(/Choose “Enroll or recover a PQ operator”/)).toBe(!active);
  expect(!!screen.queryByRole('button', { name: 'Prepare update' })).toBe(active);
  fireEvent.click(screen.getByText('Set up or manage a Sentry'));
  fireEvent.click(screen.getByText('Advanced registration and node actions'));
  expect(screen.getByRole('option', { name: 'Enroll or recover a PQ operator' })).toBeEnabled();
  expect(screen.getByRole('option', { name: 'Revoke operator' }).disabled).toBe(!active);
  expect(screen.getByRole('option', { name: 'Rotate an active PQ operator' }).disabled).toBe(!active);
  expect(service.connectWallet).not.toHaveBeenCalled();
});
test('operator-reset nodes explain service recovery before NEVM changes', async () => {
  const service = makeService();
  service.context.mockResolvedValue({ ...current, node: { ...current.node, service: '[::]:0', poseBanHeight: 10 } });
  render(<MemoryRouter><SentryManagement service={service} /></MemoryRouter>);
  fireEvent.click(await screen.findByRole('button', { name: /My test node/ }));
  expect(await screen.findByText('Not configured')).toBeVisible();
  expect(screen.getByText(/This node requires service recovery/)).toBeVisible();
});
test('linking uses exact node and genesis and does not sign or broadcast', async () => {
  const service = makeService(); await editNEVM(service);
  fireEvent.click(screen.getByRole('button', { name: 'Link node to Pali' }));
  await screen.findByText('Node linked in Pali. This did not sign or broadcast a transaction.');
  expect(service.linkNode).toHaveBeenCalledWith(HASH, current.chain.genesisHash);
  expect(service.prepare).not.toHaveBeenCalled(); expect(service.signOperation).not.toHaveBeenCalled(); expect(service.submit).not.toHaveBeenCalled();
});
test.each(['accountsChanged', 'chainChanged'])('wallet %s during operator approval invalidates preparation', async (event) => {
  const handlers = {};
  window.pali = { request: jest.fn(), on: (event, callback) => { handlers[event] = callback; }, removeListener: jest.fn() };
  const service = makeService(); let resolve;
  service.signOperation.mockImplementation(() => new Promise((done) => { resolve = done; }));
  await editNEVM(service); fireEvent.click(screen.getByRole('button', { name: 'Prepare update' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Review and sign in Pali' }));
  await waitFor(() => expect(resolve).toEqual(expect.any(Function)));
  await act(async () => { handlers[event](event === 'accountsChanged' ? [] : '0x39'); resolve({ transactionHex: 'authorized' }); });
  expect(service.authorize).not.toHaveBeenCalled(); expect(service.submit).not.toHaveBeenCalled();
  delete window.pali;
});
test.each(['first authority', 'next authority', 'fee approval'])('fee capability is rechecked before %s without submitting', async (stage) => {
  const service = makeService();
  // Exercise the real capability-to-sign boundary, including the last await.
  const feeWallet = jest.fn(method => {
    if (method === 'sys_getSentryCapabilities') return service.walletCapabilities();
    throw new Error('unexpected wallet prompt');
  });
  service.signFees = createSentryService({}, feeWallet).signFees;
  await editNEVM(service);
  fireEvent.click(screen.getByRole('button', { name: 'Prepare update' }));
  const sign = await screen.findByRole('button', { name: 'Review and sign in Pali' });
  if (stage === 'first authority') service.walletCapabilities.mockResolvedValue({ operations: ['updateService'] });
  else if (stage === 'next authority') service.signOperation.mockImplementationOnce(async () => {
    service.walletCapabilities.mockResolvedValue({ operations: ['updateService'] });
    return { complete: false, transactionHex: 'partly-authorized' };
  });
  else service.authorize.mockImplementationOnce(async () => {
    service.walletCapabilities.mockResolvedValue({ operations: ['updateService'] });
    return { psbt: { psbt: 'unsigned' } };
  });
  fireEvent.click(sign);
  expect(await screen.findByRole('alert')).toHaveTextContent('Update Pali before preparing or signing a Sentry transaction');
  expect(service.signOperation).toHaveBeenCalledTimes(stage === 'first authority' ? 0 : 1);
  expect(feeWallet.mock.calls.map(args => args[0])).toEqual(stage === 'fee approval' ? ['sys_getSentryCapabilities'] : []);
  expect(service.submit).not.toHaveBeenCalled();
  expect(screen.getByRole('button', { name: 'Review and sign in Pali' })).toBeEnabled();
});
test('a saved review expiring during reconciliation stops before connecting Pali', async () => {
  const service = makeService();
  const saved = { id: 'op1', network: node.network, proTxHash: HASH, status: 'prepared' };
  service.operations.mockResolvedValue([saved]);
  service.reconcile.mockResolvedValue({ ...saved, status: 'expired', prepared: (await service.prepare()).prepared });
  render(<MemoryRouter><SentryManagement service={service} /></MemoryRouter>);
  fireEvent.click(await screen.findByRole('button', { name: 'Resume review' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('This review expired');
  expect(screen.queryByRole('button', { name: 'Resume review' })).not.toBeInTheDocument();
  expect(service.context).not.toHaveBeenCalled();
  expect(service.connectWallet).not.toHaveBeenCalled();
});

test('an open history retires only expired reviews and preserves identical transaction retry', async () => {
  jest.useFakeTimers();
  try {
    const service = makeService();
    const row = { network: node.network, status: 'prepared' };
    service.operations.mockResolvedValue([
      { ...row, id: 'first', reviewUntil: Date.now() + 5000 },
      { ...row, id: 'second', reviewUntil: Date.now() + 9000 },
      { ...row, id: 'sent', status: 'submitted' },
    ]);
    render(<MemoryRouter><SentryManagement service={service} /></MemoryRouter>);
    expect(await screen.findAllByRole('button', { name: 'Resume review' })).toHaveLength(2);
    act(() => jest.advanceTimersByTime(5001));
    expect(screen.queryAllByRole('button', { name: 'Resume review' })).toHaveLength(1);
    act(() => jest.advanceTimersByTime(4000));
    expect(screen.queryAllByRole('button', { name: 'Resume review' })).toHaveLength(0);
    expect(screen.getAllByText('expired')).toHaveLength(2);
    expect(screen.getByRole('button', { name: 'Retry identical transaction' })).toBeEnabled();
    expect(service.operations).toHaveBeenCalledTimes(1);
    expect(service.connectWallet).not.toHaveBeenCalled();
  } finally {
    jest.useRealTimers();
  }
});

test.each(['before approval', 'between roles', 'before fees'])('a review expiring %s stops further wallet prompts', async (phase) => {
  const service = makeService();
  const clock = jest.spyOn(Date, 'now').mockReturnValue(1000);
  try {
    service.prepare.mockResolvedValue({ ...await service.prepare(), status: 'prepared', reviewUntil: 2000 });
    await editNEVM(service);
    fireEvent.click(screen.getByRole('button', { name: 'Prepare update' }));
    const sign = await screen.findByRole('button', { name: 'Review and sign in Pali' });
    if (phase === 'before approval') clock.mockReturnValue(2001);
    if (phase === 'between roles') service.signOperation.mockImplementationOnce(async () => {
      clock.mockReturnValue(2001);
      return { transactionHex: 'partial', complete: false };
    });
    if (phase === 'before fees') service.authorize.mockImplementationOnce(async () => {
      clock.mockReturnValue(2001);
      return { psbt: 'approved' };
    });
    fireEvent.click(sign);
    expect(await screen.findByRole('alert')).toHaveTextContent('This review expired');
    expect(service.signOperation).toHaveBeenCalledTimes(phase === 'before approval' ? 0 : 1);
    expect(service.signFees).not.toHaveBeenCalled();
    expect(service.submit).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Review and sign in Pali' })).not.toBeInTheDocument();
  } finally {
    clock.mockRestore();
  }
});

test.each(['expired', 'changed', 'active'])('one final capability check before the fee prompt (%s)', async state => {
  const service = makeService();
  const clock = jest.spyOn(Date, 'now').mockReturnValue(1000);
  try {
    const wallet = jest.fn(async method => {
      if (method === 'sys_sign') return { psbt: 'signed' };
      if (state === 'expired') clock.mockReturnValue(2001);
      return { feeSigning: FEE_SIGNING, operations: state === 'changed' ? [] : ['updateService'] };
    });
    const real = createSentryService({}, wallet);
    service.signFees = real.signFees;
    service.prepare.mockResolvedValue({ ...await service.prepare(), status: 'prepared', reviewUntil: 2000 });
    service.authorize.mockImplementationOnce(async () => {
      service.walletCapabilities = real.walletCapabilities;
      return { psbt: { psbt: 'unsigned' } };
    });
    await editNEVM(service);
    fireEvent.click(screen.getByRole('button', { name: 'Prepare update' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Review and sign in Pali' }));
    if (state === 'active') await waitFor(() => expect(service.submit).toHaveBeenCalledTimes(1));
    else {
      expect(await screen.findByRole('alert')).toHaveTextContent(state === 'expired' ? 'This review expired' : 'Update Pali');
      expect(service.submit).not.toHaveBeenCalled();
    }
    expect(wallet.mock.calls.map(args => args[0])).toEqual(state === 'active'
      ? ['sys_getSentryCapabilities', 'sys_sign'] : ['sys_getSentryCapabilities']);
  } finally {
    clock.mockRestore();
  }
});

test.each(['authorize', 'submit'])('server expiry at %s retires the review without reporting an unknown broadcast', async stage => {
  const service = makeService();
  service[stage].mockRejectedValueOnce(Object.assign(new Error('operation_expired'), { status: 409, code: 'operation_expired' }));
  await editNEVM(service);
  fireEvent.click(screen.getByRole('button', { name: 'Prepare update' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Review and sign in Pali' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('This review expired');
  expect(screen.queryByRole('button', { name: 'Review and sign in Pali' })).not.toBeInTheDocument();
  expect(screen.queryByText(/submission unknown/i)).not.toBeInTheDocument();
  expect(service.submit).toHaveBeenCalledTimes(stage === 'submit' ? 1 : 0);
  expect(service.retry).not.toHaveBeenCalled();
});

test('Check status closes the matching open review when the server reports expiry', async () => {
  const service = makeService();
  const saved = { ...await service.prepare(), status: 'prepared', network: 'testnet', proTxHash: HASH };
  service.operations.mockResolvedValue([saved]);
  service.reconcile.mockResolvedValueOnce(saved).mockResolvedValueOnce({ ...saved, status: 'expired' });
  render(<MemoryRouter><SentryManagement service={service} /></MemoryRouter>);
  fireEvent.click(await screen.findByRole('button', { name: 'Resume review' }));
  await screen.findByRole('button', { name: 'Review and sign in Pali' });
  fireEvent.click(screen.getByRole('button', { name: 'Check status' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('This review expired');
  expect(screen.queryByRole('button', { name: 'Review and sign in Pali' })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Resume review' })).not.toBeInTheDocument();
  expect(service.signOperation).not.toHaveBeenCalled();
});

test('an expired fee grant retries the saved operation through fresh authority approval without rebuilding', async () => {
  const service = makeService();
  service.signFees.mockRejectedValueOnce(Object.assign(new Error('SENTRY_FEE_AUTHORIZATION_REQUIRED: expired or missing'), { code: 'pali_request_failed' }));
  await editNEVM(service);
  fireEvent.click(screen.getByRole('button', { name: 'Prepare update' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Review and sign in Pali' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Review and sign this saved operation in Pali again');
  expect(service.submit).not.toHaveBeenCalled();
  expect(service.prepare).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: 'Review and sign in Pali' }));
  await waitFor(() => expect(service.submit).toHaveBeenCalledTimes(1));
  expect(service.prepare).toHaveBeenCalledTimes(1);
  expect(service.signOperation).toHaveBeenCalledTimes(2);
  expect(service.signOperation.mock.calls[1][0]).toEqual(service.signOperation.mock.calls[0][0]);
  expect(service.authorize.mock.calls.map(([id]) => id)).toEqual(['op1', 'op1']);
});
test('unknown submission is reconciled from history without a second publication', async () => {
  const service = makeService();
  service.operations.mockResolvedValue([{ id: 'old', status: 'submission_unknown', network: 'testnet', txid: 'f'.repeat(64) }]);
  render(<MemoryRouter><SentryManagement service={service} /></MemoryRouter>);
  fireEvent.click(await screen.findByRole('button', { name: 'Check status' }));
  await waitFor(() => expect(service.reconcile).toHaveBeenCalledWith('old'));
  expect(service.submit).not.toHaveBeenCalled(); expect(service.signOperation).not.toHaveBeenCalled();
});
test('manual retry uses the original journal without a new wallet signature', async () => {
  const service = makeService();
  service.operations.mockResolvedValue([{ id: 'old', status: 'submission_unknown', network: 'testnet', txid: 'f'.repeat(64) }]);
  render(<MemoryRouter><SentryManagement service={service} /></MemoryRouter>);
  fireEvent.click(await screen.findByRole('button', { name: 'Retry identical transaction' }));
  await screen.findByText('The original transaction was found or republished. No new transaction or wallet signature was created.');
  expect(service.retry).toHaveBeenCalledWith('old');
  expect(service.submit).not.toHaveBeenCalled();
  expect(service.signOperation).not.toHaveBeenCalled();
  expect(service.signFees).not.toHaveBeenCalled();
});
test('external collateral registration obtains the collateral approval before fee signing', async () => {
  const service = makeService();
  service.capabilities.mockResolvedValue({ version: 1, network: 'testnet', chain: current.chain, operations: ['register', 'updateService'] });
  service.walletCapabilities.mockResolvedValue({ operations: ['register'], feeSigning: FEE_SIGNING });
  service.prepare.mockResolvedValue({ id: 'registration', network: 'testnet', prepared: { request: { version: 1, operation: 'register', chain: current.chain, transactionHex: 'unsigned' }, review: { fields: { service: '1.2.3.4:18369' }, feeSatoshis: '10', authorizations: [{ id: 'collateral', role: 'collateral', scheme: 'secp256k1' }] } } });
  service.signOperation.mockResolvedValueOnce({ complete: true, transactionHex: 'fully-authorized' });
  render(<MemoryRouter><SentryManagement service={service} /></MemoryRouter>);
  await screen.findByRole('button', { name: /My test node/ });
  fireEvent.click(screen.getByText('Set up or manage a Sentry'));
  for (const [labelText, value] of [['Collateral transaction ID', HASH], ['Collateral output index', '0'], ['Public service IP and port', '1.2.3.4:18369'], ['Owner address (separate from collateral)', 'owner-address'], ['Voting address (separate from collateral)', 'voting-address'], ['Payout address', 'payout-address'], ['Operator BLS public key', 'f'.repeat(96)]]) {
    fireEvent.change(screen.getByLabelText(labelText), { target: { value } });
  }
  fireEvent.click(screen.getByRole('button', { name: 'Prepare operation' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Review and sign in Pali' }));
  await waitFor(() => expect(service.submit).toHaveBeenCalledTimes(1));
  expect(service.prepare).toHaveBeenCalledWith(expect.objectContaining({ operation: 'register', collateralOutpoint: { txid: HASH, vout: 0 } }));
  expect(service.signOperation).toHaveBeenCalledTimes(1);
  expect(service.signFees).toHaveBeenCalledTimes(1);
});

async function editRevocation(service) {
  service.capabilities.mockResolvedValue({ version: 1, network: 'testnet', chain: current.chain, operations: ['revoke'] });
  service.walletCapabilities.mockResolvedValue({ operations: ['revoke'], feeSigning: FEE_SIGNING });
  render(<MemoryRouter><SentryManagement service={service} /></MemoryRouter>);
  fireEvent.click(await screen.findByRole('button', { name: /My test node/ }));
  await screen.findByRole('heading', { name: 'My test node' });
  fireEvent.click(screen.getByText('Set up or manage a Sentry'));
  fireEvent.click(await screen.findByText('Advanced registration and node actions'));
  fireEvent.change(screen.getByLabelText('Operation'), { target: { value: 'revoke' } });
  fireEvent.change(screen.getByLabelText('Revocation reason'), { target: { value: '1' } });
}

test('changing a revocation reason invalidates its prepared review', async () => {
  const service = makeService();
  await editRevocation(service);
  fireEvent.click(screen.getByRole('button', { name: 'Prepare operation' }));
  await screen.findByRole('button', { name: 'Review and sign in Pali' });
  expect(service.prepare).toHaveBeenLastCalledWith(expect.objectContaining({ operation: 'revoke', changes: { reason: 1 } }));
  fireEvent.change(screen.getByLabelText('Revocation reason'), { target: { value: '2' } });
  expect(screen.queryByRole('button', { name: 'Review and sign in Pali' })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Prepare operation' }));
  await screen.findByRole('button', { name: 'Review and sign in Pali' });
  expect(service.prepare).toHaveBeenLastCalledWith(expect.objectContaining({ operation: 'revoke', changes: { reason: 2 } }));
  expect(service.signOperation).not.toHaveBeenCalled();
});

test('a stale preparation response cannot restore review after a revocation edit', async () => {
  const service = makeService();
  let resolve;
  const response = await service.prepare();
  service.prepare.mockImplementation(() => new Promise((done) => { resolve = done; }));
  await editRevocation(service);
  fireEvent.click(screen.getByRole('button', { name: 'Prepare operation' }));
  await waitFor(() => expect(resolve).toBeDefined());
  // Assert the generation guard as well as the disabled-control UX: a
  // dispatched stale edit must never make an old response approvable.
  fireEvent.change(screen.getByLabelText('Revocation reason'), { target: { value: '2' } });
  await act(async () => resolve(response));
  expect(screen.queryByRole('button', { name: 'Review and sign in Pali' })).not.toBeInTheDocument();
  expect(await screen.findByRole('alert')).toHaveTextContent('operation details changed');
  expect(service.signOperation).not.toHaveBeenCalled();
});

test('a history failure preserves capabilities and watched nodes and can be retried', async () => {
  const service = makeService();
  service.operations.mockRejectedValueOnce(new Error('History temporarily unavailable'));
  render(<MemoryRouter><SentryManagement service={service} /></MemoryRouter>);
  expect(await screen.findByRole('button', { name: /My test node/ })).toBeEnabled();
  expect(screen.getByText('testnet · Legacy BLS')).toBeVisible();
  expect(screen.getByRole('button', { name: 'Import nodes' })).toBeEnabled();
  expect(await screen.findByRole('alert')).toHaveTextContent('History temporarily unavailable');
  service.operations.mockResolvedValue([{ id: 'restored', status: 'submission_unknown', network: 'testnet' }]);
  fireEvent.click(screen.getByRole('button', { name: 'Retry loading' }));
  expect(await screen.findByRole('button', { name: 'Check status' })).toBeEnabled();
  await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
});

test('a watch-list failure does not hide a recoverable operation history', async () => {
  const service = makeService();
  service.nodes.mockRejectedValue(new Error('Watch list temporarily unavailable'));
  service.operations.mockResolvedValue([{ id: 'saved', status: 'submission_unknown', network: 'testnet' }]);
  render(<MemoryRouter><SentryManagement service={service} /></MemoryRouter>);
  expect(await screen.findByRole('button', { name: 'Retry identical transaction' })).toBeEnabled();
  expect(screen.getByText('testnet · Legacy BLS')).toBeVisible();
  expect(await screen.findByRole('alert')).toHaveTextContent('Watch list temporarily unavailable');
});

test('non-registration management waits for verified capability on the selected watch network', async () => {
  const service = makeService();
  const chain = { ...current.chain, genesisHash: 'd'.repeat(64) };
  service.nodes.mockResolvedValue([{ ...node, network: 'mainnet' }]);
  service.context.mockResolvedValue({ ...current, chain });
  service.prepare.mockResolvedValue({ id: 'op2', network: 'mainnet', prepared: {
    request: { operation: 'revoke', chain, transactionHex: 'abcd' },
    review: { fields: {}, changes: {}, feeSatoshis: '100' },
  } });
  await editRevocation(service);
  expect(service.context).toHaveBeenCalledWith('mainnet', HASH);
  expect(screen.getByRole('button', { name: 'Prepare operation' })).toBeDisabled();
  expect(service.prepare).not.toHaveBeenCalled();

  service.capabilities.mockResolvedValue({ version: 1, network: 'mainnet', chain, operations: ['revoke'] });
  fireEvent.click(screen.getByRole('button', { name: 'Refresh network capabilities' }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Prepare operation' })).toBeEnabled());
  fireEvent.change(screen.getByLabelText('Revocation reason'), { target: { value: '1' } });
  fireEvent.click(screen.getByRole('button', { name: 'Prepare operation' }));
  expect(await screen.findByRole('button', { name: 'Review and sign in Pali' })).toBeEnabled();
  expect(service.prepare).toHaveBeenCalledWith(expect.objectContaining({ operation: 'revoke', network: 'mainnet', proTxHash: HASH }));
});

test('slow capabilities never expose a legacy form and do not delay other resources', async () => {
  const service = makeService();
  let resolveCapabilities;
  service.capabilities.mockImplementation(() => new Promise((resolve) => { resolveCapabilities = resolve; }));
  render(<MemoryRouter><SentryManagement service={service} /></MemoryRouter>);
  fireEvent.click(screen.getByText('Set up or manage a Sentry'));
  expect(screen.queryByLabelText('Operator BLS public key')).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Import nodes' })).toBeDisabled();
  expect(await screen.findByRole('button', { name: /My test node/ })).toBeEnabled();
  await act(async () => resolveCapabilities({ version: 1, network: 'testnet', chain: { ...current.chain, era: 'pq-v4' }, operations: ['register'] }));
  expect(screen.queryByLabelText('Operator BLS public key')).not.toBeInTheDocument();
  expect(screen.getByLabelText('Owner P2MR address')).toHaveValue('');
  expect(screen.getByRole('button', { name: 'Prepare operation' })).toBeEnabled();
  expect(service.fundingIdentity).not.toHaveBeenCalled();
});

test.each([
  { version: 1, network: 'testnet', operations: ['register'] },
  { version: 1, network: 'testnet', chain: { ...current.chain, era: 'unknown-v5' }, operations: ['register'] },
])('malformed or unknown capabilities fail closed and recover on retry: %p', async (caps) => {
  const service = makeService();
  service.capabilities.mockResolvedValueOnce(caps);
  render(<MemoryRouter><SentryManagement service={service} /></MemoryRouter>);
  fireEvent.click(screen.getByText('Set up or manage a Sentry'));
  expect(await screen.findByRole('alert')).toHaveTextContent('valid supported protocol');
  expect(screen.queryByLabelText('Operator BLS public key')).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Prepare operation' })).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Import nodes' })).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: 'Retry loading' }));
  expect(await screen.findByLabelText('Operator BLS public key')).toHaveValue('');
  expect(service.fundingIdentity).not.toHaveBeenCalled();
});

test('retry clears protocol-specific draft fields and ignores an obsolete capabilities response', async () => {
  const service = makeService();
  let resolveOldCapabilities;
  service.capabilities.mockImplementationOnce(() => new Promise((resolve) => { resolveOldCapabilities = resolve; }));
  service.capabilities.mockResolvedValue({ version: 1, network: 'testnet', chain: { ...current.chain, era: 'pq-v4' }, operations: ['register'] });
  service.operations.mockRejectedValueOnce(new Error('Retry this history read'));
  render(<MemoryRouter><SentryManagement service={service} /></MemoryRouter>);
  fireEvent.click(screen.getByText('Set up or manage a Sentry'));
  expect(await screen.findByRole('alert')).toHaveTextContent('Retry this history read');
  fireEvent.click(screen.getByRole('button', { name: 'Retry loading' }));
  expect(await screen.findByLabelText('Owner P2MR address')).toHaveValue('');
  await act(async () => resolveOldCapabilities({ version: 1, network: 'testnet', chain: current.chain, operations: ['register'] }));
  expect(screen.queryByLabelText('Operator BLS public key')).not.toBeInTheDocument();
  expect(screen.getByText('testnet · Post-quantum')).toBeVisible();
});

test('switching watched networks never carries over capabilities and ignores an obsolete refresh', async () => {
  const service = makeService();
  const other = { network: 'mainnet', proTxHash: 'd'.repeat(64), label: 'Other network node' };
  const otherChain = { genesisHash: 'e'.repeat(64), era: 'legacy-v3' };
  const capabilitiesA = { version: 1, network: node.network, chain: current.chain,
    operations: ['updateService', 'updateRegistrar'], collateralRollover: true, preparationActive: true };
  const capabilitiesB = { version: 1, network: other.network, chain: otherChain, operations: ['updateService'] };
  let oldCapabilities;
  service.capabilities.mockResolvedValueOnce(capabilitiesA)
    .mockImplementationOnce(() => new Promise(resolve => { oldCapabilities = resolve; }))
    .mockResolvedValueOnce(capabilitiesB);
  service.nodes.mockResolvedValue([node, other]);
  service.context.mockImplementation(async (network, proTxHash) => network === other.network
    ? { chain: otherChain, node: { ...current.node, proTxHash, rolloverCollateralInputScript: 'p2wpkh' } }
    : current);
  service.prepare.mockResolvedValue({ id: 'op-b', network: other.network, prepared: {
    request: { operation: 'updateService', chain: otherChain, transactionHex: 'abcd' },
    review: { fields: {}, changes: {}, feeSatoshis: '100' },
  } });

  render(<MemoryRouter><SentryManagement service={service} /></MemoryRouter>);
  fireEvent.click(await screen.findByRole('button', { name: /My test node/ }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Prepare update' })).toBeEnabled());
  fireEvent.click(screen.getByRole('button', { name: /Other network node/ }));
  const refresh = await screen.findByRole('button', { name: 'Refresh network capabilities' });
  expect(service.context).toHaveBeenLastCalledWith('mainnet', other.proTxHash);
  expect(screen.getByRole('button', { name: 'Prepare update' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Link node to Pali' })).toBeDisabled();
  fireEvent.click(screen.getByText('Set up or manage a Sentry'));
  fireEvent.click(screen.getByText('Advanced registration and node actions'));
  fireEvent.change(screen.getByLabelText('Operation'), { target: { value: 'updateRegistrar' } });
  expect(screen.getByRole('button', { name: 'Prepare operation' })).toBeDisabled();
  expect(screen.queryByLabelText(/retain node seniority/)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Prepare update' }));
  expect(service.connectWallet).not.toHaveBeenCalled();
  expect(service.fundingIdentity).not.toHaveBeenCalled();

  fireEvent.click(refresh);
  await waitFor(() => expect(service.capabilities).toHaveBeenCalledTimes(2));
  expect(screen.getByRole('button', { name: 'Prepare update' })).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: 'Refresh network capabilities' }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Prepare update' })).toBeEnabled());
  await act(async () => oldCapabilities(capabilitiesA));
  expect(screen.getByText('mainnet · Legacy BLS')).toBeVisible();
  expect(screen.getByRole('button', { name: 'Prepare update' })).toBeEnabled();
  expect(screen.getByRole('button', { name: 'Prepare operation' })).toBeDisabled();
  expect(screen.queryByLabelText(/retain node seniority/)).toBeNull();

  fireEvent.change(screen.getByLabelText('NEVM address'), { target: { value: 'set' } });
  fireEvent.change(screen.getByLabelText('New NEVM address'), { target: { value: `0x${'12'.repeat(20)}` } });
  fireEvent.click(screen.getByRole('button', { name: 'Prepare update' }));
  await waitFor(() => expect(service.prepare).toHaveBeenCalledWith(expect.objectContaining({
    network: 'mainnet', proTxHash: other.proTxHash,
  })));
  expect(service.fundingIdentity).toHaveBeenCalledWith(expect.objectContaining({ capabilities: capabilitiesB }));
});

test.each([
  ['updateService', 'revoked', false],
  ['updateService', 'missing', false],
  ['revoke', 'revoked', false],
  ['revoke', 'missing', false],
  ['rotateOperator', 'revoked', false],
  ['rotateOperator', 'missing', false],
  ['updateService', 'active', true],
  ['updateService', 'legacy', true],
  ['registerOperator', 'revoked', true],
  ['updateRegistrar', 'missing', true],
  ['register', 'missing', true],
])('resuming %s checks the current operator (%s) before wallet access', async (operation, state, allowed) => {
  const service = makeService();
  const chain = { ...current.chain, era: state === 'legacy' ? 'legacy-v3' : 'pq-v4' };
  const saved = { id: 'saved', status: 'prepared', network: node.network, proTxHash: HASH, reviewUntil: Date.now() + 60000,
    prepared: { request: { operation, chain, transactionHex: 'abcd' }, review: { feeSatoshis: '1000' } } };
  service.operations.mockResolvedValue([saved]);
  service.reconcile.mockResolvedValue(saved);
  service.capabilities.mockResolvedValue({ version: 1, network: node.network, chain, operations: [operation] });
  service.walletCapabilities.mockResolvedValue({ operations: [operation], feeSigning: FEE_SIGNING });
  service.context.mockResolvedValue({ chain, node: { ...current.node, poseBanHeight: 10,
    pqOwnerRecord: operation === 'updateRegistrar' ? undefined : { keyVersion: 1 },
    pqRecord: ['active', 'revoked'].includes(state) ? { keyVersion: 1 } : undefined, operatorRevoked: state === 'revoked',
  } });
  render(<MemoryRouter><SentryManagement service={service} /></MemoryRouter>);
  fireEvent.click(await screen.findByRole('button', { name: 'Resume review' }));
  const sign = await screen.findByRole('button', { name: 'Review and sign in Pali' });
  expect(screen.getByText('1000')).toBeVisible();
  expect(service.reconcile).toHaveBeenCalledTimes(1);
  expect(service.context).toHaveBeenCalledTimes(operation === 'register' ? 0 : 1);
  expect(service.connectWallet).toHaveBeenCalledTimes(allowed ? 1 : 0);
  expect(service.walletCapabilities).toHaveBeenCalledTimes(allowed ? 1 : 0);
  expect(sign.disabled).toBe(!allowed);
  fireEvent.click(sign);
  if (allowed) await waitFor(() => expect(service.submit).toHaveBeenCalledTimes(1));
  else expect(screen.getByText(/Choose “Enroll or recover a PQ operator”/)).toBeVisible();
  expect(service.signOperation).toHaveBeenCalledTimes(allowed ? 1 : 0);
  expect(service.signFees).toHaveBeenCalledTimes(allowed ? 1 : 0);
});

test('saved operations on a different capability chain stay read-only without wallet access', async () => {
  const service = makeService();
  const chain = { genesisHash: 'd'.repeat(64), era: 'legacy-v3' };
  const saved = { id: 'old', status: 'prepared', network: 'mainnet', proTxHash: HASH, prepared: {
    request: { operation: 'updateService', chain, transactionHex: 'abcd' },
    review: { fields: {}, changes: {}, feeSatoshis: '100' },
  } };
  service.operations.mockResolvedValue([saved]);
  service.reconcile.mockResolvedValue(saved);
  service.context.mockResolvedValue({ ...current, chain });
  render(<MemoryRouter><SentryManagement service={service} /></MemoryRouter>);
  fireEvent.click(await screen.findByRole('button', { name: 'Resume review' }));
  expect(await screen.findByRole('button', { name: 'Review and sign in Pali' })).toBeDisabled();
  expect(service.connectWallet).not.toHaveBeenCalled();
  expect(service.walletCapabilities).not.toHaveBeenCalled();
  expect(service.signOperation).not.toHaveBeenCalled();
});

test('a capabilities retry never carries a legacy operator field into a PQ registration', async () => {
  const service = makeService();
  service.walletCapabilities.mockResolvedValue({ operations: ['register'], feeSigning: FEE_SIGNING });
  service.capabilities.mockResolvedValue({ version: 1, network: 'testnet', chain: current.chain, operations: ['register'] });
  service.operations.mockRejectedValueOnce(new Error('Retry this history read'));
  render(<MemoryRouter><SentryManagement service={service} /></MemoryRouter>);
  fireEvent.click(screen.getByText('Set up or manage a Sentry'));
  fireEvent.change(await screen.findByLabelText('Operator BLS public key'), { target: { value: 'b'.repeat(96) } });
  service.capabilities.mockResolvedValue({ version: 1, network: 'testnet', chain: { ...current.chain, era: 'pq-v4' }, operations: ['register'] });
  fireEvent.click(await screen.findByRole('button', { name: 'Retry loading' }));
  expect(await screen.findByLabelText('Owner P2MR address')).toHaveValue('');
  for (const [labelText, value] of [['Collateral transaction ID', HASH], ['Collateral output index', '0'], ['Public service IP and port', '1.2.3.4:18369'], ['Owner P2MR address', 'owner-address'], ['Voting P2MR address', 'voting-address'], ['Payout address', 'payout-address']]) {
    fireEvent.change(screen.getByLabelText(labelText), { target: { value } });
  }
  fireEvent.click(screen.getByRole('button', { name: 'Prepare operation' }));
  await screen.findByRole('button', { name: 'Review and sign in Pali' });
  expect(service.prepare).toHaveBeenCalledWith(expect.objectContaining({ operation: 'register', changes: expect.objectContaining({ ownerAddress: 'owner-address', votingAddress: 'voting-address' }) }));
  expect(service.prepare.mock.calls[0][0].changes).not.toHaveProperty('operatorPublicKey');
});

test('late bootstrap history cannot overwrite a newer submitted operation', async () => {
  const service = makeService();
  let resolveHistory;
  service.operations.mockImplementationOnce(() => new Promise((resolve) => { resolveHistory = resolve; }));
  service.operations.mockResolvedValue([{ id: 'op1', status: 'submitted', network: 'testnet' }]);
  await editNEVM(service);
  fireEvent.click(screen.getByRole('button', { name: 'Prepare update' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Review and sign in Pali' }));
  await screen.findByText('submitted');
  await act(async () => resolveHistory([{ id: 'op1', status: 'prepared', network: 'testnet' }, { id: 'older', status: 'confirmed', network: 'testnet' }]));
  expect(screen.queryByRole('button', { name: 'Resume review' })).not.toBeInTheDocument();
  expect(screen.getByText('submitted')).toBeVisible();
  expect(screen.getByText('confirmed')).toBeVisible();
  expect(service.submit).toHaveBeenCalledTimes(1);
});

test('late bootstrap watches cannot erase a newly added node', async () => {
  const service = makeService();
  let resolveNodes;
  service.nodes.mockImplementationOnce(() => new Promise((resolve) => { resolveNodes = resolve; }));
  service.nodes.mockResolvedValue([]);
  render(<MemoryRouter><SentryManagement service={service} /></MemoryRouter>);
  await waitFor(() => expect(screen.getByRole('button', { name: 'Import nodes' })).toBeEnabled());
  fireEvent.click(screen.getByRole('button', { name: 'Import nodes' }));
  fireEvent.change(screen.getByLabelText('Public ProTx IDs, one per line'), { target: { value: HASH } });
  fireEvent.click(screen.getByRole('button', { name: 'Check node IDs' }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Watch selected nodes (1)' })).toBeEnabled());
  fireEvent.click(screen.getByRole('button', { name: 'Watch selected nodes (1)' }));
  await screen.findByRole('button', { name: /My test node/ });
  await act(async () => resolveNodes([]));
  expect(screen.getByRole('button', { name: /My test node/ })).toBeVisible();
});

test('a saved review remains read-only when capabilities cannot be verified', async () => {
  const service = makeService();
  const saved = { id: 'saved', status: 'prepared', network: 'testnet', proTxHash: HASH, prepared: (await service.prepare()).prepared };
  service.capabilities.mockRejectedValue(new Error('Capabilities temporarily unavailable'));
  service.operations.mockResolvedValue([saved]);
  service.reconcile.mockResolvedValue(saved);
  render(<MemoryRouter><SentryManagement service={service} /></MemoryRouter>);
  fireEvent.click(await screen.findByRole('button', { name: 'Resume review' }));
  const sign = await screen.findByRole('button', { name: 'Review and sign in Pali' });
  expect(sign).toBeDisabled();
  fireEvent.click(sign);
  expect(service.signOperation).not.toHaveBeenCalled();
  expect(service.signFees).not.toHaveBeenCalled();
});

test.each([
  [{ code: 'history_temporarily_unavailable', status: 503 }, 'The service is temporarily unavailable. Try again.'],
  [{ code: 'network_error', status: 0 }, 'Could not connect to the service. Check your connection and try again.'],
  [{ code: 'unexpected_backend_code', status: 400 }, 'The request could not be completed. Try again.'],
])('bootstrap error copy is readable instead of exposing an API identifier: %p', async (error, copy) => {
  const service = makeService();
  service.operations.mockRejectedValue(error);
  render(<MemoryRouter><SentryManagement service={service} /></MemoryRouter>);
  const alert = await screen.findByRole('alert');
  expect(alert).toHaveTextContent(copy);
  expect(alert).not.toHaveTextContent(error.code);
});

test.each(['submit', 'history'])('an uncertain %s response directs recovery through the saved operation, never a fresh send', async (failure) => {
  const service = makeService();
  const error = Object.assign(new Error('network_error'), { code: 'network_error', status: 0 });
  if (failure === 'submit') service.submit.mockRejectedValue(error);
  else service.operations.mockResolvedValueOnce([]).mockRejectedValueOnce(error);
  await editNEVM(service);
  fireEvent.click(screen.getByRole('button', { name: 'Prepare update' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Review and sign in Pali' }));
  const alert = await screen.findByRole('alert');
  expect(alert).toHaveTextContent('Use Check status in Operation history below');
  expect(alert).not.toHaveTextContent('Try again');
  expect(screen.queryByRole('button', { name: 'Review and sign in Pali' })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Check status' }));
  await waitFor(() => expect(service.reconcile).toHaveBeenCalledWith('op1'));
  expect(service.submit).toHaveBeenCalledTimes(1);
  expect(service.signOperation).toHaveBeenCalledTimes(1);
  expect(service.signFees).toHaveBeenCalledTimes(1);
});

test('funded PQ registration uses the supplied collateral address and rechecks wallet support before signing', async () => {
  const service = makeService();
  const chain = PQ_CHAIN;
  service.capabilities.mockResolvedValue({ ...SHRINCS, version:1,network:'testnet',chain,operations:['register'],fundedRegistration:true});
  const wallet = { ...SHRINCS, operations:['register'],feeSigning:FEE_SIGNING,fundedRegistration:true};
  service.walletCapabilities.mockResolvedValue(wallet);
  const descriptor = coldDescriptor(chain, 'A3'.repeat(32));
  service.prepare.mockResolvedValue({id:'reg',network:'testnet',prepared:{request:{operation:'register',version:1,chain,transactionHex:'tx'},review:{fields:{collateralAddress:descriptor.address},feeSatoshis:'10',authorizations:[]}}});
  render(<MemoryRouter><SentryManagement service={service}/></MemoryRouter>);
  fireEvent.click(screen.getByText('Set up or manage a Sentry'));
  expect(await screen.findByRole('heading', { name: 'Fund & Register' })).toBeInTheDocument();
  expect(screen.queryByLabelText('Collateral transaction ID')).not.toBeInTheDocument();
  for (const [label,value] of [['Public cold-wallet descriptor',JSON.stringify(descriptor)],['Public service IP and port','1.2.3.4:18369'],['Owner P2MR address','owner'],['Voting P2MR address','voter'],['Payout address','payee']]) fireEvent.change(screen.getByLabelText(label),{target:{value}});
  fireEvent.click(screen.getByRole('button',{name:'Prepare operation'}));
  const sign=await screen.findByRole('button',{name:'Review and sign in Pali'});
  expect(service.prepare.mock.calls[0][0].changes.collateralAddress).toBe(descriptor.address);
  expect(service.prepare.mock.calls[0][0].changes.collateralKeyCommitment).toBe('a3'.repeat(32));
  expect(service.prepare.mock.calls[0][0]).not.toHaveProperty('fundingOutpoint');
  expect(service.prepare.mock.calls[0][0]).not.toHaveProperty('collateralOutpoint');
  service.walletCapabilities.mockResolvedValue({...wallet,fundedRegistration:false});
  fireEvent.click(sign);
  expect(await screen.findByRole('alert')).toHaveTextContent('cannot fund');
  expect(service.signOperation).not.toHaveBeenCalled();
});

test.each([['bound', false], ['selected', false], ['bound', true], ['selected', true]])('PQ registration submits the %s collateral workflow with SHRINCS=%s', async (mode, shrincs) => {
  const service = makeService();
  const schemes = shrincs ? ['shrincs-sha256'] : [];
  const capabilities = { allowShrincsOwner: shrincs, shrincsPaymentActive: shrincs, schemes, fundedRegistration: mode === 'selected', boundCollateralRegistration: true, selectedFundingRegistration: mode === 'selected' };
  const chain = { ...current.chain, era: 'pq-v4', genesisHash:'0000066e1a6b9cfeac8295dce0cc8d9170690a74bc4878cf8a0b412554f5c222' };
  service.capabilities.mockResolvedValue({ version: 1, network: 'testnet', chain, operations: ['register'], ...capabilities });
  service.walletCapabilities.mockResolvedValue({ operations: ['register'], feeSigning: FEE_SIGNING, ...capabilities });
  render(<MemoryRouter><SentryManagement service={service}/></MemoryRouter>);
  fireEvent.click(screen.getByText('Set up or manage a Sentry'));
  fireEvent.click(await screen.findByText('Advanced registration and node actions'));
  fireEvent.change(await screen.findByLabelText('Collateral source'), { target: { value: mode } });
  expect(screen.queryByLabelText('Owner signature scheme')).not.toBeInTheDocument();
  const txid = '12'.repeat(32), cold = '34'.repeat(32), owner = '56'.repeat(32);
  const descriptor = coldDescriptor(chain, cold, 'tsys', mode === 'bound' ? owner : undefined);
  service.prepare.mockResolvedValue({prepared:{request:{operation:'register'},review:{fields:{collateralAddress:descriptor.address,
    ...(mode === 'bound' ? {collateral:`${txid}:1`} : {selectedFundingOutpoint:`${txid}:1`})}}}});
  const fields = [
    ['Collateral transaction ID', txid], ['Collateral output index', '1'], ['Public cold-wallet descriptor', JSON.stringify(descriptor)],
    ['Public service IP and port', '1.2.3.4:18369'], ['Voting P2MR address', 'voter'], ['Payout address', 'payee'],
  ];
  if (mode === 'bound') {
    expect(screen.queryByLabelText('Owner P2MR address')).not.toBeInTheDocument();
  } else {
    fields.push(['Owner P2MR address', 'owner']);
  }
  for (const [name, value] of fields) fireEvent.change(screen.getByLabelText(name), { target: { value } });
  fireEvent.click(screen.getByRole('button', {name: 'Prepare operation'}));
  if (!shrincs) {
    await screen.findByText(/SHRINCS ownership is unavailable/);
    expect(service.prepare).not.toHaveBeenCalled();
    return;
  }
  await waitFor(() => expect(service.prepare).toHaveBeenCalledTimes(1));
  const request = service.prepare.mock.calls[0][0];
  expect(service.fundingIdentity).toHaveBeenCalledWith(expect.objectContaining({ fundingOutpoint: mode === 'selected' ? {txid, vout: 1} : undefined }));
  expect(request.changes.ownerLeafVersion).toBe(198);
  if (mode === 'bound') {
    expect(request.collateralOutpoint).toEqual({txid, vout: 1});
    expect(request.changes.boundCollateral).toEqual({coldKeyCommitment: cold, bootstrapOwnerRoot: owner});
    expect(request.changes).not.toHaveProperty('ownerAddress');
    expect(request).not.toHaveProperty('fundingOutpoint');
  } else {
    expect(request.fundingOutpoint).toEqual({txid, vout: 1});
    expect(request.changes.collateralKeyCommitment).toBe(cold);
    expect(request).not.toHaveProperty('collateralOutpoint');
  }
});

test('P2WPKH collateral rollover preserves the selected node and sends the replacement address and commitment', async () => {
  const service = makeService();
  service.capabilities.mockResolvedValue({version:1,network:'testnet',chain:current.chain,operations:['updateRegistrar'],preparationActive:true,collateralRollover:true});
  service.context.mockResolvedValue({...current,node:{...current.node,rolloverCollateralInputScript:'p2wpkh'}});
  service.walletCapabilities.mockResolvedValue({operations:['updateRegistrar'],feeSigning:FEE_SIGNING,collateralRollover:true,rolloverCollateralInputScripts:['p2wpkh']});
  render(<MemoryRouter><SentryManagement service={service}/></MemoryRouter>);
  fireEvent.click(await screen.findByRole('button',{name:/My test node/}));
  await screen.findByRole('button',{name:'Link node to Pali'});
  fireEvent.click(screen.getByText('Set up or manage a Sentry'));
  fireEvent.click(await screen.findByText('Advanced registration and node actions'));
  fireEvent.change(screen.getByLabelText('Operation'),{target:{value:'updateRegistrar'}});
  fireEvent.click(await screen.findByLabelText(/retain node seniority/));
  const descriptor = coldDescriptor(current.chain, '12'.repeat(32));
  service.prepare.mockResolvedValue({prepared:{request:{operation:'updateRegistrar'},review:{fields:{collateralAddress:descriptor.address}}}});
  fireEvent.change(screen.getByLabelText('Public cold-wallet descriptor'),{target:{value:JSON.stringify(descriptor)}});
  fireEvent.click(screen.getByRole('button',{name:'Prepare operation'}));
  await waitFor(()=>expect(service.prepare).toHaveBeenCalledWith(expect.objectContaining({operation:'updateRegistrar',proTxHash:HASH,changes:{collateralAddress:descriptor.address,collateralKeyCommitment:'12'.repeat(32)}})));
});

test('an unmigrated node can enroll its first P2MR owner while service, operator and payout changes stay unavailable', async () => {
  const service = makeService();
  const chain = PQ_CHAIN;
  service.capabilities.mockResolvedValue({ ...SHRINCS,  version: 1, network: 'testnet', chain, operations: ['updateRegistrar', 'updateService', 'registerOperator', 'rotateOperator', 'revoke'] });
  service.context.mockResolvedValue({ ...current, chain, node: { ...current.node, pqVotingCommitment: '00'.repeat(32) } });
  service.walletCapabilities.mockResolvedValue({ ...SHRINCS, operations: ['updateRegistrar'], feeSigning: FEE_SIGNING });
  render(<MemoryRouter><SentryManagement service={service}/></MemoryRouter>);
  fireEvent.click(await screen.findByRole('button', { name: /My test node/ }));
  await screen.findByRole('button', { name: 'Link node to Pali' });
  expect(screen.queryByRole('button', { name: 'Prepare update' })).toBeNull();
  fireEvent.click(screen.getByText('Set up or manage a Sentry'));
  expect(screen.getByRole('option', { name: 'Enroll or recover a PQ operator' })).toBeDisabled();
  fireEvent.click(await screen.findByText('Advanced registration and node actions'));
  fireEvent.change(screen.getByLabelText('Operation'), { target: { value: 'updateRegistrar' } });
  expect(screen.queryByLabelText(/New payout address/)).toBeNull();
  expect(screen.queryByLabelText(/First voting P2MR address/)).toBeNull();
  fireEvent.change(screen.getByLabelText('First owner P2MR address'), { target: { value: 'new-owner-p2mr' } });
  fireEvent.click(screen.getByRole('button', { name: 'Prepare operation' }));
  await waitFor(() => expect(service.prepare).toHaveBeenCalledWith(expect.objectContaining({ operation: 'updateRegistrar', changes: { ownerAddress: 'new-owner-p2mr', nextOwnerLeafVersion: 198 } })));
});

test('an enrolled owner binds an operator installation before the new operator approves and fees are signed', async () => {
  const service = makeService();
  const chain = PQ_CHAIN;
  service.capabilities.mockResolvedValue({ ...SHRINCS, version:1,network:'testnet',chain,operations:['registerOperator']});
  service.context.mockResolvedValue({...current,chain,node:{...current.node,pqOwnerRecord:{leafVersion:0xc6,commitment:'ca'.repeat(32),keyVersion:1,activatedHeight:5}}});
  service.walletCapabilities.mockResolvedValue({ ...SHRINCS, operations:['registerOperator'],feeSigning:FEE_SIGNING});
  service.prepare.mockResolvedValue({id:'op',prepared:{request:{operation:'registerOperator',version:1,chain,transactionHex:'blinded'},review:{fields:{ownerSuccessorMode:'automatic'},feeSatoshis:'10',authorizations:[{role:'owner',id:'owner'},{role:'operator',id:'newOperator'}]}}});
  service.signOperation.mockResolvedValueOnce({complete:false,transactionHex:'owner-authorized'}).mockResolvedValueOnce({complete:true,transactionHex:'owner-and-operator'});
  render(<MemoryRouter><SentryManagement service={service}/></MemoryRouter>);
  fireEvent.click(await screen.findByRole('button',{name:/My test node/}));
  await screen.findByRole('button',{name:'Link node to Pali'});
  fireEvent.click(screen.getByText('Set up or manage a Sentry'));
  fireEvent.click(await screen.findByText('Advanced registration and node actions'));
  fireEvent.change(screen.getByLabelText('Operation'),{target:{value:'registerOperator'}});
  fireEvent.change(screen.getByLabelText('New PQ operator public key'),{target:{value:'21'.repeat(32)}});
  fireEvent.change(screen.getByLabelText('New global key version'),{target:{value:'1'}});
  fireEvent.change(screen.getByLabelText(/child-key commitment from the node/),{target:{value:'01000200eb0010000100000064000000' + 'ac'.repeat(64)}});
  fireEvent.click(screen.getByRole('button',{name:'Prepare operation'}));
  await screen.findByText(/Enter the 48-byte operator public key/);
  expect(service.prepare).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText('New PQ operator public key'),{target:{value:'21'.repeat(48)}});
  fireEvent.click(screen.getByRole('button',{name:'Prepare operation'}));
  fireEvent.click(await screen.findByRole('button',{name:'Review and sign in Pali'}));
  await waitFor(()=>expect(service.submit).toHaveBeenCalledTimes(1));
  expect(service.signOperation.mock.calls.map(([r])=>r.transactionHex)).toEqual(['blinded','owner-authorized']);
  expect(service.authorize).toHaveBeenCalledWith('op', {complete:true,transactionHex:'owner-and-operator'});
});

test('blocks private descriptor fields before asking Pali or Sysnode to prepare', async () => {
  const service = makeService();
  const chain = {...current.chain, era:'pq-v4'};
  service.capabilities.mockResolvedValue({version:1,network:'testnet',chain,operations:['register'],fundedRegistration:true});
  render(<MemoryRouter><SentryManagement service={service}/></MemoryRouter>);
  const descriptor = { ...coldDescriptor(chain, '34'.repeat(32)), private_key: 'not-public' };
  fireEvent.change(await screen.findByLabelText('Public cold-wallet descriptor'), {target:{value:JSON.stringify(descriptor)}});
  fireEvent.click(screen.getByRole('button',{name:'Prepare operation'}));
  expect(await screen.findByRole('alert')).toHaveTextContent('Do not paste private keys');
  expect(service.connectWallet).not.toHaveBeenCalled();
  expect(service.prepare).not.toHaveBeenCalled();
});

test('does not offer signing when the prepared collateral differs from the pasted descriptor', async () => {
  const service = makeService();
  const chain = PQ_CHAIN;
  service.capabilities.mockResolvedValue({ ...SHRINCS, version:1,network:'testnet',chain,operations:['register'],fundedRegistration:true});
  service.walletCapabilities.mockResolvedValue({ ...SHRINCS, operations:['register'],feeSigning:FEE_SIGNING,fundedRegistration:true});
  service.prepare.mockResolvedValue({prepared:{request:{operation:'register'},review:{fields:{collateralAddress:coldDescriptor(chain,'56'.repeat(32)).address}}}});
  render(<MemoryRouter><SentryManagement service={service}/></MemoryRouter>);
  fireEvent.change(await screen.findByLabelText('Public cold-wallet descriptor'), {target:{value:JSON.stringify(coldDescriptor(chain,'34'.repeat(32)))}});
  fireEvent.click(screen.getByRole('button',{name:'Prepare operation'}));
  expect(await screen.findByRole('alert')).toHaveTextContent('does not match the collateral you entered');
  expect(screen.queryByRole('button',{name:'Review and sign in Pali'})).not.toBeInTheDocument();
  expect(service.signOperation).not.toHaveBeenCalled();
});

test('a mobile wallet change clears a prepared review instead of falling back to the extension', async () => {
  const service = makeService();
  const chain = PQ_CHAIN;
  service.capabilities.mockResolvedValue({ ...SHRINCS, version:1,network:'testnet',chain,operations:['register'],fundedRegistration:true});
  service.walletCapabilities.mockResolvedValue({ ...SHRINCS, operations:['register'],feeSigning:FEE_SIGNING,fundedRegistration:true});
  const descriptor = coldDescriptor(chain, '34'.repeat(32));
  service.prepare.mockResolvedValue({ network: 'testnet', prepared: {
    request: { operation:'register', chain }, review: { fields: { collateralAddress: descriptor.address } },
  } });
  const events = new Map();
  const mobile = {
    available: true, on: jest.fn((name, listener) => events.set(name, listener)),
    removeListener: jest.fn((name, listener) => { if (events.get(name) === listener) events.delete(name); }),
    disconnect: jest.fn(), assertScope: jest.fn(), connect: jest.fn(async () => { events.get('state')({ connected: true }); }),
  };
  render(<MemoryRouter><SentryManagement service={service} mobileWallet={mobile}/></MemoryRouter>);
  fireEvent.click(screen.getByRole('button',{name:'Pali mobile',exact:true}));
  fireEvent.change(await screen.findByLabelText('Public cold-wallet descriptor'), {target:{value:JSON.stringify(descriptor)}});
  fireEvent.click(screen.getByRole('button',{name:'Prepare operation'}));
  await screen.findByRole('button',{name:'Review and sign in Pali'});
  expect(mobile.connect).toHaveBeenCalledWith(expect.objectContaining({network:'testnet',chain}));
  act(() => events.get('accountsChanged')([]));
  expect(screen.queryByRole('button',{name:'Review and sign in Pali'})).not.toBeInTheDocument();
  expect(service.signOperation).not.toHaveBeenCalled();
});
