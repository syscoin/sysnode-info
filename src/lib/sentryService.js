import { sentryP2MRRootFromAddress } from '@sidhujag/sysweb3-sentry';
import { apiClient } from './apiClient';
import { paliRequest } from './paliProvider';
import { sentryNetworkScope } from './sentryNetworks';

const BASE = '/api/sentry/v1';
const HASH = /^[0-9a-f]{64}$/;
export const SHRINCS_OWNER_SCHEME = 'shrincs-sha256';
const SHRINCS_OWNER = 0xc6;
const SLH_OWNER = 0xc2;

// The backend only sets shrincsPaymentActive after verifying Core/Blockbook
// genesis, tip, next-block preparation and the exact SHRINCS payment suite.
const activeShrincsNetwork = caps => caps?.shrincsPaymentActive === true ? sentryNetworkScope(caps) : null;
export function supportsShrincsOwner(caps) {
  return !!activeShrincsNetwork(caps) && caps.allowShrincsOwner === true && Array.isArray(caps.schemes) && caps.schemes.includes(SHRINCS_OWNER_SCHEME);
}

export function ownerSuiteChanges({ operation, selection, incumbent, address, allowRegistration, capabilities, walletCaps }) {
  const register = operation === 'register';
  const managesOwner = register || ['updateRegistrar', 'registerOperator', 'rotateOperator'].includes(operation);
  if (!managesOwner) return {};
  if (selection && !['shrincs-sha256', 'slh-shake-128s'].includes(selection))
    throw new Error('Unknown owner signature scheme.');
  const activeSuite = register ? undefined : incumbent;
  const explicitShrincs = address?.startsWith(SHRINCS_OWNER_SCHEME + ':');
  if (explicitShrincs && address === SHRINCS_OWNER_SCHEME + ':') throw new Error('Enter the SHRINCS owner address.');
  const suite = selection === 'shrincs-sha256' || explicitShrincs ? SHRINCS_OWNER :
    selection === 'slh-shake-128s' ? SLH_OWNER : undefined;
  if (explicitShrincs && selection === 'slh-shake-128s') throw new Error('The owner address prefix and selected signature scheme disagree.');
  if (activeSuite === SHRINCS_OWNER || suite === SHRINCS_OWNER) {
    if (!supportsShrincsOwner(capabilities) || (register && !allowRegistration))
      throw new Error('SHRINCS ownership is unavailable for this network or registration mode.');
    if (!Array.isArray(walletCaps?.schemes) || !walletCaps.schemes.includes(SHRINCS_OWNER_SCHEME))
      throw new Error('Update Pali to authorize this SHRINCS owner.');
  }
  if (suite === undefined) return {};
  if (!register && !address && suite !== activeSuite)
    throw new Error('Enter the successor owner address to change signature schemes.');
  return { [register ? 'ownerLeafVersion' : 'nextOwnerLeafVersion']: suite };
}

export const SENTRY_FEE_SIGNING_CAPABILITY = 'same-origin-authorized-psbt-v1';
export const SENTRY_FEE_SIGNING_UPDATE = 'Update Pali before preparing or signing a Sentry transaction. This version cannot securely approve its network fee.';
export function assertSentryFeeSigning(capabilities) {
  if (capabilities?.feeSigning !== SENTRY_FEE_SIGNING_CAPABILITY) {
    throw Object.assign(new Error(SENTRY_FEE_SIGNING_UPDATE), { code: 'pali_fee_signing_unsupported' });
  }
}
export const SENTRY_OPERATIONS = [
  { id: 'register', label: 'Register a node', role: 'Owner and collateral' },
  { id: 'updateService', label: 'Service, payout and NEVM address', role: 'Operator' },
  { id: 'updateRegistrar', label: 'Rotate operator or voting keys', role: 'Owner' },
  { id: 'revoke', label: 'Revoke operator', role: 'Operator' },
  { id: 'registerOperator', label: 'Enroll or recover PQ operator', role: 'Owner and new operator' },
  { id: 'rotateOperator', label: 'Rotate PQ operator', role: 'Current operator' },
];

function response(data) { return data.data; }
// Anchor the remaining review window locally. The phone and server clocks
// need not agree, and the server still has the final say on submission.
function reviewTime(row) {
  return row.status === 'prepared' && Number.isSafeInteger(row.reviewRemainingMs)
    ? { ...row, reviewUntil: Date.now() + row.reviewRemainingMs } : row;
}
export function createSentryService(client = apiClient, walletRequest = paliRequest) {
  return {
    capabilities: () => client.get(`${BASE}/capabilities`).then(response),
    nodes: () => client.get(`${BASE}/nodes`).then(response),
    operations: () => client.get(`${BASE}/operations`).then(response).then(rows => rows.map(reviewTime)),
    context: (network, proTxHash) => client.get(`${BASE}/context`, { params: { network, proTxHash } }).then(response),
    votingContext: (network, proposalHash, proTxHashes) => client.get(`${BASE}/voting-context`, { params: { network, proposalHash, proTxHashes: proTxHashes.join(',') } }).then(response),
    watch: (node) => client.post(`${BASE}/nodes`, node).then(response),
    unwatch: (node) => client.delete(`${BASE}/nodes/${node.network}/${node.proTxHash}`).then(response),
    prepare: (body) => client.post(`${BASE}/operations`, body).then(response).then(reviewTime),
    authorize: (id, authorization) => client.post(`${BASE}/operations/${id}/authorize`, { authorization }).then(response),
    submit: (id, signedPsbt) => client.post(`${BASE}/operations/${id}/submit`, { signedPsbt }).then(response),
    retry: (id) => client.post(`${BASE}/operations/${id}/retry`, {}).then(response),
    reconcile: (id) => client.get(`${BASE}/operations/${id}`).then(response).then(reviewTime),
    async fundingIdentity({ capabilities, walletCaps, fundingOutpoint, canSelectFunding } = {}) {
      const accounts = await walletRequest('sys_requestAccounts');
      const xpub = await walletRequest('sys_getPublicKey');
      const unsupported = 'Pali did not grant a funding key for this account. Choose a supported fee account.';
      const nativeNetwork = activeShrincsNetwork(capabilities);
      if (xpub === null && walletCaps?.nativeFunding === 'p2mr-address-v1' &&
          Array.isArray(walletCaps.schemes) && walletCaps.schemes.includes(SHRINCS_OWNER_SCHEME) && nativeNetwork) {
        if (!fundingOutpoint && (!canSelectFunding || walletCaps.selectedFundingRegistration !== true))
          throw new Error(unsupported);
        if (!fundingOutpoint || !HASH.test(fundingOutpoint.txid) || !Number.isSafeInteger(fundingOutpoint.vout) ||
            fundingOutpoint.vout < 0 || fundingOutpoint.vout > 0xffffffff)
          throw new Error('Select one confirmed funding output for this native HD fee account under Advanced collateral options → Use a specific P2MR payment output.');
        const account = await walletRequest('sys_getAccount');
        const receive = account?.address;
        if (!Array.isArray(accounts) || accounts.length !== 1 || accounts[0] !== receive) throw new Error(unsupported);
        sentryP2MRRootFromAddress(receive, nativeNetwork.hrp);
        const changeAddress = await walletRequest('sys_getChangeAddress');
        sentryP2MRRootFromAddress(changeAddress, nativeNetwork.hrp);
        if (changeAddress === receive) throw new Error('Pali must reserve a distinct native change address.');
        return { xpub: receive, changeAddress, fundingProfile: 'p2mr-hd-v1' };
      }
      if (typeof xpub !== 'string' || !xpub || xpub.startsWith('p2mrw1:')) throw new Error(unsupported);
      const fixedAddress = /^(sys|tsys|bcrt)1z/i.test(xpub);
      if (fixedAddress) {
        const account = await walletRequest('sys_getAccount');
        const imported = account?.isImported === true || /^[0-9a-f]{64}$/.test(account?.paymentCommitment || '');
        if (!imported || account.address !== xpub || account.xpub !== xpub || !accounts?.includes(xpub))
          throw new Error(unsupported);
      }
      const changeAddress = await walletRequest('sys_getChangeAddress');
      if (typeof changeAddress !== 'string' || !changeAddress || (fixedAddress && changeAddress !== xpub))
        throw new Error('Invalid wallet change address');
      return { xpub, changeAddress };
    },
    walletCapabilities: () => walletRequest('sys_getSentryCapabilities'),
    connectWallet: () => walletRequest('sys_requestAccounts'),
    signVote: (request) => walletRequest('sys_signSentryVote', [request]),
    signOperation: (request) => walletRequest('sys_signSentryOperation', [request]),
    async linkNode(proTxHash, genesisHash) {
      await walletRequest('sys_requestAccounts');
      return walletRequest('sys_linkSentryNode', [{ version: 1, proTxHash: normalizeProTxHash(proTxHash), genesisHash }]);
    },
    async signFees(psbt, beforeSign) {
      const caps = await walletRequest('sys_getSentryCapabilities');
      assertSentryFeeSigning(caps);
      // Use the same reply for the operation checks and recheck the review
      // window synchronously after the last await before opening the wallet.
      beforeSign?.(caps);
      const result = await walletRequest('sys_sign', [psbt]);
      const signed = typeof result === 'string' ? result : result?.psbt;
      if (typeof signed !== 'string' || !signed.length) throw new Error('Pali returned no signed PSBT');
      return signed;
    },
  };
}
export const sentryService = createSentryService();
export function normalizeProTxHash(value) {
  const result = String(value || '').trim().toLowerCase();
  if (!HASH.test(result)) throw new Error('Enter the 64-character on-chain ProTx hash.');
  return result;
}
export function serviceChanges({ nevmMode, nevmAddress, serviceMode, service, payoutMode, payout }) {
  const changes = {};
  if (nevmMode === 'set') {
    const address = nevmAddress.trim();
    if (!/^0x[0-9a-fA-F]{40}$/.test(address)) throw new Error('NEVM address must be 0x followed by 40 hexadecimal characters.');
    if (/^0x0{40}$/i.test(address)) throw new Error('Use Remove registration instead of the zero address.');
    changes.nevmAddress = address.toLowerCase();
  } else if (nevmMode === 'remove') changes.nevmAddress = '';
  if (serviceMode === 'set') {
    if (!service.trim()) throw new Error('Enter the public IP and port.');
    changes.service = service.trim();
  }
  if (payoutMode === 'set') {
    if (!payout.trim()) throw new Error('Enter the operator payout address.');
    changes.operatorPayoutAddress = payout.trim();
  } else if (payoutMode === 'remove') changes.operatorPayoutAddress = '';
  if (!Object.keys(changes).length) throw new Error('Choose at least one field to update. Unchanged fields are preserved.');
  return changes;
}
