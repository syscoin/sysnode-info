// Sentry is native UTXO, not the EVM namespace used by the portal.
const GENESIS = Object.freeze({
  mainnet: '0000022642db0346b6e01c2a397471f4f12e65d4f4251ec96c1f85367a61a7ab',
  testnet: '0000066e1a6b9cfeac8295dce0cc8d9170690a74bc4878cf8a0b412554f5c222',
  regtest: '28a2c2d251f46fac05ade79085cbcb2ae4ec67ea24f1f1c7b40a348c00521194',
});
const METHODS = Object.freeze([
  'sys_requestAccounts', 'sys_getAccount', 'sys_getPublicKey', 'sys_getChangeAddress',
  'sys_getSentryCapabilities', 'sys_signSentryOperation', 'sys_sign', 'sys_linkSentryNode',
]);
const EVENTS = ['accountsChanged', 'chainChanged'];
const PAIRING_MS = 5 * 60_000;
const REQUEST_MS = 5 * 60_000;

const isProjectId = (value) => typeof value === 'string' && /^[\da-f]{32}$/i.test(value);

export function sentryWalletConnectChain(scope) {
  const network = scope?.network;
  if (!Object.hasOwn(GENESIS, network) || scope?.chain?.genesisHash !== GENESIS[network])
    throw new Error('Verify the Syscoin UTXO network before connecting Pali mobile.');
  return `bip122:${GENESIS[network].slice(0, 32)}`;
}

async function defaultClient(projectId) {
  const { SignClient } = await import('@walletconnect/sign-client');
  return SignClient.init({
    projectId,
    telemetryEnabled: false,
    metadata: {
      name: 'Sysnode',
      description: 'Syscoin Sentry Node management',
      url: window.location.origin,
      icons: [new URL('/favicon.ico', window.location.origin).href],
    },
  });
}

const sessionError = () => new Error('The Pali mobile connection changed. Connect again and prepare a new review.');
const quietDisconnect = (client, topic) => Promise.resolve()
  .then(() => client.disconnect({ topic, reason: { code: 6000, message: 'Sentry setup disconnected' } }))
  .catch(() => undefined);

function approvedAccount(session, chain, now) {
  const ns = session?.namespaces?.bip122 ?? session?.namespaces?.[chain];
  const accounts = ns?.accounts;
  if (!/^[a-f0-9]{64}$/.test(session?.topic || '') ||
      !Number.isSafeInteger(session.expiry) || session.expiry * 1000 <= now() ||
      !Array.isArray(ns?.methods) || !METHODS.every(method => ns.methods.includes(method)) ||
      !Array.isArray(accounts) || accounts.length !== 1 ||
      typeof accounts[0] !== 'string' || !accounts[0].startsWith(chain + ':') ||
      !/^[a-z0-9]{15,100}$/i.test(accounts[0].slice(chain.length + 1)) ||
      (ns.chains && (!Array.isArray(ns.chains) || ns.chains.length !== 1 || ns.chains[0] !== chain)))
    throw new Error('Approve one account on the requested Syscoin network with all Sentry permissions.');
  return accounts[0].slice(chain.length + 1);
}

/** One explicitly chosen session. Never restore a different stored pairing or fall back to another wallet. */
export function createSentryMobileWallet({ projectId, init = defaultClient, now = Date.now } = {}) {
  const listeners = new Map();
  let configuredProject = isProjectId(projectId) ? projectId : undefined;
  let clientPromise, active, pending, generation = 0;
  const emit = (event, value) => {
    for (const listener of [...listeners.get(event) || []]) listener(value);
  };
  const invalidate = (disconnect = true, error = sessionError()) => {
    generation++;
    const previous = active;
    active = undefined;
    if (pending) {
      const stop = pending.cancel;
      pending = undefined;
      stop(error);
    }
    if (previous) {
      previous.remove();
      for (const stop of previous.requests) stop(error);
      previous.requests.clear();
      if (disconnect) void quietDisconnect(previous.client, previous.topic);
      emit('accountsChanged', []);
    }
    emit('state', { connected: false });
  };
  const attach = (client, session, chain, account) => {
    const handlers = {
      // A renegotiation is a new authorization, even if an account was retained.
      session_update: ({ topic }) => { if (active?.topic === topic) invalidate(); },
      session_delete: ({ topic }) => { if (active?.topic === topic) invalidate(false); },
      session_expire: ({ topic }) => { if (active?.topic === topic) invalidate(false); },
      session_event: ({ topic, params }) => {
        if (active?.topic !== topic) return;
        if (params?.event?.name === 'accountsChanged') {
          const value = params.event.data;
          if (!(params.chainId === chain && Array.isArray(value) && value.length === 1 &&
                [account, `${chain}:${account}`].includes(value[0]))) invalidate();
        } else if (params?.event?.name === 'chainChanged') {
          // Do not move a UTXO grant across networks.
          if (params.chainId !== chain || params.event.data !== chain) invalidate();
        }
      },
    };
    for (const [event, listener] of Object.entries(handlers)) client.on(event, listener);
    active = { client, topic: session.topic, expiry: session.expiry, chain, account, requests: new Set(),
      remove: () => Object.entries(handlers).forEach(([event, listener]) => client.off(event, listener)) };
    emit('state', { connected: true });
  };
  return {
    get available() { return !!configuredProject; },
    configure(value) {
      const next = isProjectId(value) ? value : undefined;
      if (next !== configuredProject) {
        invalidate();
        configuredProject = next;
        clientPromise = undefined;
      }
      return !!configuredProject;
    },
    on(event, listener) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(listener);
    },
    removeListener(event, listener) { listeners.get(event)?.delete(listener); },
    disconnect: () => invalidate(),
    async connect(scope) {
      const project = configuredProject;
      if (!project) throw new Error('Pali mobile is not configured for this dashboard.');
      const chain = sentryWalletConnectChain(scope);
      if (active?.chain === chain && active.expiry * 1000 > now()) return;
      if (pending?.chain === chain) return pending.promise;
      if (active || pending) invalidate();
      const token = ++generation;
      let timer, cancel;
      const aborted = new Promise((_, reject) => { cancel = reject; });
      const isCurrent = () => token === generation;
      const pair = async () => {
        clientPromise ||= Promise.resolve().then(() => init(project)).catch(() => {
          clientPromise = undefined;
          throw new Error('Could not start WalletConnect. Try connecting Pali mobile again.');
        });
        const client = await clientPromise;
        if (!isCurrent()) throw sessionError();
        const { uri, approval } = await client.connect({
          requiredNamespaces: { bip122: { chains: [chain], methods: [...METHODS], events: [...EVENTS] } },
        });
        if (isCurrent() && typeof uri === 'string' && uri.length <= 4096 &&
            /^wc:[a-f0-9]{64}@2\?[\x21-\x7e]+$/i.test(uri))
          emit('state', { connected: false, pairing: uri });
        const session = await approval();
        try {
          if (!isCurrent()) throw sessionError();
          const account = approvedAccount(session, chain, now);
          attach(client, session, chain, account);
        } catch (error) {
          if (typeof session?.topic === 'string') void quietDisconnect(client, session.topic);
          throw error;
        }
      };
      timer = setTimeout(() => {
        if (isCurrent()) {
          generation++;
          emit('state', { connected: false });
          cancel(new Error('Pairing expired. Connect Pali mobile again.'));
        }
      }, PAIRING_MS);
      const promise = Promise.race([pair(), aborted]).catch(error => {
        if (isCurrent()) {
          generation++;
          emit('state', { connected: false });
        }
        throw error;
      }).finally(() => {
        clearTimeout(timer);
        if (pending?.promise === promise) pending = undefined;
      });
      pending = { chain, promise, cancel };
      return promise;
    },
    assertScope(scope) {
      if (!active || active.chain !== sentryWalletConnectChain(scope) || active.expiry * 1000 <= now())
        throw sessionError();
    },
    async request({ method, params }) {
      const view = active;
      if (!view || !METHODS.includes(method) || view.expiry * 1000 <= now()) throw sessionError();
      let stop;
      const retired = new Promise((_, reject) => { stop = reject; });
      view.requests.add(stop);
      const timer = setTimeout(() => {
        if (active === view) invalidate(true, new Error('Pali mobile did not respond. Connect again and prepare a new review.'));
      }, Math.min(REQUEST_MS, view.expiry * 1000 - now()));
      try {
        const result = await Promise.race([view.client.request({ topic: view.topic, chainId: view.chain,
          request: { method, ...(params === undefined ? {} : { params }) } }), retired]);
        if (active !== view || view.expiry * 1000 <= now()) throw sessionError();
        const reported = method === 'sys_requestAccounts'
          ? Array.isArray(result) && result.length === 1 && result[0] === view.account
          : method === 'sys_getAccount' ? result?.address === view.account : true;
        if (!reported) {
          invalidate();
          throw sessionError();
        }
        return result;
      } finally {
        clearTimeout(timer);
        view.requests.delete(stop);
      }
    },
  };
}
