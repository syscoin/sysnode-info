import { createSentryMobileWallet, sentryWalletConnectChain } from './sentryMobileWallet';

const scope = {
  network: 'mainnet',
  chain: { genesisHash: '0000022642db0346b6e01c2a397471f4f12e65d4f4251ec96c1f85367a61a7ab' },
};
const chain = 'bip122:0000022642db0346b6e01c2a397471f4';
const address = 'sys1qconnectedwallet';
const TOPIC = 'ab'.repeat(32);
const URI = `wc:${'fe'.repeat(32)}@2?symKey=${'78'.repeat(32)}&relay-protocol=irn`;
const now = () => 100000;
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
const defer = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
function fixture() {
  const listeners = new Map();
  const approval = defer();
  const client = {
    connect: jest.fn(async () => ({ uri: URI, approval: () => approval.promise })),
    on: jest.fn((event, listener) => listeners.set(event, listener)),
    off: jest.fn((event, listener) => { if (listeners.get(event) === listener) listeners.delete(event); }),
    disconnect: jest.fn(async () => undefined),
    request: jest.fn(async ({ request }) => request.method === 'sys_requestAccounts' ? [address] :
      request.method === 'sys_getAccount' ? { address, isImported: true } : { psbt: 'approved' }),
  };
  const wallet = createSentryMobileWallet({ projectId: '12'.repeat(16), now, init: async () => client });
  const states = [];
  wallet.on('state', value => states.push(value));
  const approved = () => ({
    topic: TOPIC, expiry: 1000,
    namespaces: { bip122: { ...client.connect.mock.calls[0][0].requiredNamespaces.bip122, accounts: [`${chain}:${address}`] } },
  });
  return { wallet, client, listeners, approval, states, approved };
}

test('uses the exact BIP122 session and forwards typed Sentry and fee approvals', async () => {
  const { wallet, client, approval, states, approved } = fixture();
  const ready = wallet.connect(scope);
  await flush();
  expect(client.connect).toHaveBeenCalledWith({ requiredNamespaces: {
    bip122: { chains: [chain], methods: expect.arrayContaining(['sys_signSentryOperation', 'sys_sign', 'sys_linkSentryNode']),
      events: ['accountsChanged', 'chainChanged'] },
  } });
  expect(states).toContainEqual({ connected: false, pairing: URI });
  approval.resolve(approved());
  await ready;
  expect(states.at(-1)).toEqual({ connected: true });
  wallet.assertScope(scope);
  await expect(wallet.request({ method: 'sys_requestAccounts' })).resolves.toEqual([address]);
  await wallet.request({ method: 'sys_signSentryOperation', params: [{ transactionHex: 'unsigned' }] });
  await wallet.request({ method: 'sys_sign', params: [{ psbt: 'authorized' }] });
  expect(client.request.mock.calls.slice(-2).map(([args]) => args)).toEqual([
    { topic: TOPIC, chainId: chain, request: { method: 'sys_signSentryOperation', params: [{transactionHex:'unsigned'}] } },
    { topic: TOPIC, chainId: chain, request: { method: 'sys_sign', params: [{psbt:'authorized'}] } },
  ]);
  await expect(wallet.request({ method: 'eth_sendTransaction' })).rejects.toThrow(/changed/);
  expect(client.request).toHaveBeenCalledTimes(3);
  wallet.disconnect();
});

test('rejects a different full genesis with the same CAIP abbreviation before pairing', () => {
  expect(sentryWalletConnectChain(scope)).toEqual(chain);
  expect(() => sentryWalletConnectChain({ ...scope,
    chain: { genesisHash: scope.chain.genesisHash.slice(0,32) + '12'.repeat(16) } })).toThrow(/verify the Syscoin/i);
});

test('rejects incomplete grants and late approvals after cancellation', async () => {
  const a = fixture();
  const ready = a.wallet.connect(scope);
  const rejection = expect(ready).rejects.toThrow(/all Sentry permissions/);
  await flush();
  const session = a.approved();
  a.approval.resolve({ ...session, namespaces: { bip122: { ...session.namespaces.bip122, methods: ['sys_requestAccounts'] } } });
  await rejection;
  await flush();
  expect(a.client.disconnect).toHaveBeenCalledWith(expect.objectContaining({ topic: TOPIC }));

  const b = fixture();
  const cancelled = b.wallet.connect(scope);
  const cancelRejection = expect(cancelled).rejects.toThrow(/changed/);
  await flush();
  b.wallet.disconnect();
  b.approval.resolve(b.approved());
  await cancelRejection;
  await flush();
  expect(b.client.disconnect).toHaveBeenCalledWith(expect.objectContaining({ topic: TOPIC }));
  expect(b.states.some(state => state.connected)).toBe(false);
});

test('an updated session invalidates an in-flight fee signature and the old account', async () => {
  const { wallet, client, listeners, approval, approved } = fixture();
  const ready = wallet.connect(scope);
  await flush();
  approval.resolve(approved());
  await ready;
  const changed = jest.fn();
  wallet.on('accountsChanged', changed);
  const reply = defer();
  client.request.mockImplementationOnce(() => reply.promise);
  const request = wallet.request({ method: 'sys_sign', params: [{psbt:'first'}] });
  const rejection = expect(request).rejects.toThrow(/changed/);
  listeners.get('session_event')({ topic: TOPIC, params: { chainId: chain, event: { name:'accountsChanged', data:[address] } } });
  expect(changed).not.toHaveBeenCalled();
  listeners.get('session_update')({ topic: TOPIC });
  // The relay does not have to settle its old request before the dashboard unblocks.
  await rejection;
  reply.resolve({ psbt: 'signed-old' });
  expect(changed).toHaveBeenCalledWith([]);
  expect(() => wallet.assertScope(scope)).toThrow(/changed/);
});

test('a wallet read cannot quietly replace the session account', async () => {
  const { wallet, client, approval, approved } = fixture();
  const ready = wallet.connect(scope);
  await flush();
  approval.resolve(approved());
  await ready;
  client.request.mockResolvedValueOnce({ address: 'sys1qotherwallet' });
  await expect(wallet.request({ method: 'sys_getAccount' })).rejects.toThrow(/changed/);
  expect(() => wallet.assertScope(scope)).toThrow(/changed/);
});

test('retires an unanswered mobile request without replaying it', async () => {
  jest.useFakeTimers();
  try {
    const { wallet, client, approval, approved } = fixture();
    const ready = wallet.connect(scope);
    await flush();
    approval.resolve(approved());
    await ready;
    client.request.mockImplementationOnce(() => new Promise(() => {}));
    const request = wallet.request({ method: 'sys_sign', params: [{ psbt: 'reviewed' }] });
    const rejected = expect(request).rejects.toThrow(/did not respond/);
    jest.advanceTimersByTime(5 * 60_000);
    await rejected;
    expect(client.request).toHaveBeenCalledTimes(1);
    expect(() => wallet.assertScope(scope)).toThrow(/changed/);
  } finally {
    jest.useRealTimers();
  }
});
