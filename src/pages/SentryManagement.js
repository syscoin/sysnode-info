import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import PageMeta from '../components/PageMeta';
import NodeImport from '../components/NodeImport';
import { QRCodeSVG } from 'qrcode.react';
import { getPali, paliRequest } from '../lib/paliProvider';
import { createSentryMobileWallet } from '../lib/sentryMobileWallet';
import { assertSentryFeeSigning, SHRINCS_OWNER_SCHEME, normalizeProTxHash, ownerSuiteChanges, supportsShrincsOwner, serviceChanges, createSentryService, SENTRY_FEE_SIGNING_UPDATE, SENTRY_OPERATIONS } from '../lib/sentryService';
import { MAX_SENTRY_DESCRIPTOR_LENGTH, parseSentryCollateralDescriptor } from '../lib/sentryCollateralDescriptor';
import './SentryManagement.css';

const ERROR_COPY = {
  core_sentry_capabilities_required: 'The configured Core node needs the Sentry capabilities update before secure signing can be enabled.',
  sentry_not_configured: 'Node management is not configured on this server yet.',
  nevm_address_in_use: 'Another registered node already uses this NEVM address.',
  node_banned: 'Restore the node’s service endpoint first. Its NEVM address cannot change while the node is banned.',
  node_not_confirmed: 'Wait for the node registration to confirm before updating it.',
  network_mismatch: 'The wallet, backend and node must use the same Syscoin network.',
  operation_changed: 'The prepared transaction no longer matches. Prepare and review a fresh update.',
  node_state_changed: 'The node registration changed after this update was prepared. Prepare and review it again.',
  method_not_supported: 'Update Pali to a version that supports this node operation.',
  pali_fee_signing_unsupported: SENTRY_FEE_SIGNING_UPDATE,
  pali_unavailable: 'Install or unlock Pali to continue.',
  operation_expired: 'This review expired. Prepare a fresh update before signing.',
  retry_not_ready: 'Wait 30 seconds between publication attempts, then retry the identical transaction.',
  transaction_rejected: 'Core no longer accepts this transaction. Its existing transaction ID is retained; no replacement was created.',
  operator_enrollment_required: 'Enroll the node’s PQ operator key before service updates or revocation.',
  too_many_sentry_requests: 'Too many requests. Please wait before trying again.',
  email_not_verified: 'Verify your Sysnode account email before managing nodes.',
  collateral_not_in_selected_wallet: 'The selected collateral or funding output could not be verified in this connected wallet.',
  no_unreserved_fee_funds: 'No confirmed fee funds are available outside protected node collateral. Fund the connected fee account first.',
  collateral_already_registered: 'This collateral already belongs to a registered node. Manage that node instead.',
  collateral_not_confirmed_or_spent: 'Collateral must be confirmed and unspent before registration.',
  owner_enrollment_required: 'Enroll a P2MR owner for this node before updating its service, operator, or payout.',
  INVALID_KEY: 'One of the public keys is invalid for this operation.',
  KEY_MISMATCH: 'The selected authority does not match the on-chain registration.',
  KEY_REUSE: 'This update reuses a protected key or address. Use separate keys for collateral, ownership, voting, and the operator, and a separate payout address.',
  MISSING_COLLATERAL: 'The registered collateral transaction is unavailable. Restore access to its transaction history before requesting approval.',
  COLLATERAL_MISMATCH: 'The collateral does not match the registered node or the requested update. Verify the collateral before signing.',
  operator_reward_required: 'Setting an operator payout requires a nonzero operator reward. Keep or remove the current payout.',
  p2mr_payout_inactive: 'P2MR payout addresses become available when PQ preparation starts.',
  p2mr_funding_inactive: 'P2MR fee inputs and change outputs become available when PQ preparation starts.',
  UNSUPPORTED_OPERATION: 'The connected protocol does not support this operation. No legacy fallback was used.',
  context_changed: 'The wallet account or network changed. Review the update again.',
  intent_changed: 'The operation details changed. Prepare and review the updated operation before signing.',
  invalid_capabilities: 'The server did not provide a valid supported protocol. Node signing remains disabled.',
};
function reviewExpired(item) {
  return item?.status === 'expired' || (item?.status === 'prepared' && item.reviewUntil < Date.now());
}
function message(error) {
  if (typeof error?.message === 'string' && error.message.startsWith('SENTRY_FEE_AUTHORIZATION_REQUIRED:')) {
    return 'Review and sign this saved operation in Pali again, then approve its network fee. No transaction has been submitted.';
  }
  const code = error?.code || error?.message;
  const known = typeof code === 'string' && (ERROR_COPY[code] || ERROR_COPY[code.toLowerCase()]);
  if (typeof known === 'string') return known;
  if (error?.code === 'network_error' || error?.status === 0) return 'Could not connect to the service. Check your connection and try again.';
  if (error?.status >= 500) return 'The service is temporarily unavailable. Try again.';
  // Backend error identifiers are useful for diagnostics, not as user copy.
  if (error?.code) return 'The request could not be completed. Try again.';
  return error?.message || 'The operation could not be completed. No automatic retry was sent.';
}
const INITIAL = { nevmMode: 'keep', nevmAddress: '', serviceMode: 'keep', service: '', payoutMode: 'keep', payout: '' };
const BOOTSTRAP_LABELS = { capabilities: 'network capabilities', nodes: 'watched nodes', operations: 'operation history' };
function validateCapabilities(value) {
  if (value?.version !== 1 || typeof value.network !== 'string' || !value.network.trim() ||
      !/^[0-9a-f]{64}$/i.test(value.chain?.genesisHash || '') ||
      !['legacy-v3', 'pq-v4'].includes(value.chain?.era) ||
      !Array.isArray(value.operations) || value.operations.some((operation) => typeof operation !== 'string')) {
    throw new Error('invalid_capabilities');
  }
  return value;
}
// /capabilities describes the configured backend, not an arbitrary watched
// node. A context response is not a source of protocol or funding capabilities.
function capabilitiesFor(capabilities, network, chain) {
  return capabilities && chain && capabilities.network === network &&
    capabilities.chain.genesisHash === chain.genesisHash && capabilities.chain.era === chain.era
    ? capabilities : null;
}
function operatorEnrollmentRequired(scope, node) {
  return scope?.chain.era === 'pq-v4' && (!node?.pqRecord || node.operatorRevoked);
}
// A saved review can outlive the operator that was active when it was prepared.
function reviewScope(scope, node, operation) {
  return operatorEnrollmentRequired(scope, node) && ['updateService', 'revoke', 'rotateOperator'].includes(operation)
    ? null : scope;
}
const REVIEW_LABELS = { ownerLeafVersion: 'Owner signature suite', nextOwnerLeafVersion: 'Successor signature suite', nevmAddress: 'NEVM address', service: 'Service endpoint', operatorPayoutScript: 'Operator payout script', collateral: 'Collateral output', collateralSatoshis: 'Collateral amount (satoshis)', ownerKeyId: 'Owner key identity', votingKeyId: 'Voting key identity', payoutAddress: 'Payout address', operatorRewardBasisPoints: 'Operator reward (basis points)', operatorPublicKey: 'Operator public key', pqVotingCommitment: 'Voting P2MR root', pqOwnerCommitment: 'Owner P2MR root', ownerAddress: 'Successor owner address', votingAddress: 'Voting address', ownerSuccessorMode: 'Owner key update', pqOwnerDerivationNonce: 'Owner derivation nonce', collateralAddress: 'Collateral address', collateralSigningMessage: 'Collateral authorization message', previousPayoutAddress: 'Current payout address', previousVotingKeyId: 'Current voting key identity', previousOperatorPublicKey: 'Current operator public key', previousPQVotingCommitment: 'Current voting P2MR root', previousPQOwnerCommitment: 'Current owner P2MR root', reason: 'Revocation reason' };

export default function SentryManagement({ service: suppliedService, mobileWallet } = {}) {
  const [mobile] = useState(() => mobileWallet || createSentryMobileWallet());
  const [transport, setTransport] = useState(() => !suppliedService && !getPali() && mobile.available ? 'mobile' : 'extension');
  const transportRef = useRef(transport);
  const [mobileState, setMobileState] = useState({ connected: false });
  const [mobileAvailable, setMobileAvailable] = useState(mobile.available);
  useEffect(() => {
    if (mobileWallet || suppliedService) return undefined;
    const controller = new AbortController();
    fetch('/sentry-wallet-config.json', { credentials: 'omit', cache: 'no-store', redirect: 'error', signal: controller.signal })
      .then(response => response.ok ? response.json() : null)
      .then(config => {
        if (!controller.signal.aborted) setMobileAvailable(mobile.configure(config?.walletConnectProjectId));
      })
      .catch(() => { /* The injected extension remains available. */ });
    return () => controller.abort();
  }, [mobile, mobileWallet, suppliedService]);
  const selectedProvider = useCallback(() => transportRef.current === 'mobile' ? mobile : getPali(), [mobile]);
  const service = useMemo(() => suppliedService || createSentryService(undefined, (method, params) =>
    paliRequest(method, params, selectedProvider())), [selectedProvider, suppliedService]);
  const [capabilities, setCapabilities] = useState(null);
  const [nodes, setNodes] = useState([]);
  const [operations, setOperations] = useState([]);
  const [selected, setSelected] = useState(null);
  const [context, setContext] = useState(null);
  const [draft, setDraft] = useState(INITIAL);
  const [prepared, setPrepared] = useState(null);
  const [managementOperation, setManagementOperation] = useState('register');
  const [showSetup] = useState(() => new URLSearchParams(window.location.search).get('setup') === 'register');
  const [managementFields, setManagementFields] = useState({});
  const [feeRate, setFeeRate] = useState('10');
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [loadErrors, setLoadErrors] = useState({});
  const [loadingResources, setLoadingResources] = useState([]);
  const generation = useRef(0);
  const bootstrapGeneration = useRef(0);
  const historyRevision = useRef(0);
  const watchesRevision = useRef(0);
  const invalidationReason = useRef('intent_changed');
  const mounted = useRef(true);
  const locked = useRef(false);
  const providerCleanup = useRef(() => {});
  const invalidateIntent = useCallback((reason = 'intent_changed') => { invalidationReason.current = reason; generation.current += 1; setPrepared(null); }, []);
  const field = (key) => (event) => { invalidateIntent(); setDraft((value) => ({ ...value, [key]: event.target.value })); };
  const managementChange = (name, value) => {
    invalidateIntent();
    setManagementFields(old => ({ ...old, ...(['collateralMode', 'rollover'].includes(name) ? { collateralDescriptor: '' } : {}),
      ...(name === 'collateralMode' ? { ownerScheme: '' } : {}), [name]: value }));
  };
  const updateOperations = (value) => { historyRevision.current += 1; setOperations(value); };
  // One wake-up for the next expiry, even when the history is full.
  useEffect(() => {
    const deadlines = [prepared, ...operations]
      .filter(item => item?.status === 'prepared' && Number.isFinite(item.reviewUntil))
      .map(item => item.reviewUntil);
    if (!deadlines.length) return;
    const timer = setTimeout(() => {
      setOperations(rows => rows.map(row => reviewExpired(row) ? { ...row, status: 'expired' } : row));
      if (reviewExpired(prepared)) {
        setPrepared(value => value === prepared ? null : value);
        setError(ERROR_COPY.operation_expired);
      }
    }, Math.min(...deadlines) - Date.now() + 1);
    return () => clearTimeout(timer);
  }, [operations, prepared]);

  function expireReview(id) {
    setPrepared(value => value?.id === id ? null : value);
    updateOperations(rows => rows.map(item => item.id === id ? { ...item, status: 'expired' } : item));
  }
  function checkReview(row, assertCurrent) {
    return () => {
      assertCurrent();
      if (reviewExpired(row)) {
        expireReview(row.id);
        throw new Error('operation_expired');
      }
    };
  }
  const updateNodes = (value) => { watchesRevision.current += 1; setNodes(value); };
  const importBusy = useCallback((value) => { locked.current = value; setBusy(value ? 'Importing nodes' : ''); }, []);
  const bindProvider = useCallback((accounts) => {
    providerCleanup.current();
    const provider = selectedProvider();
    const changed = () => { invalidateIntent('context_changed'); setError(ERROR_COPY.context_changed); };
    const selected = JSON.stringify(accounts);
    const accountsChanged = (next) => {
      // A delayed notification for this exact permission response is not a
      // switch. Empty, malformed or genuinely different accounts invalidate.
      if (Array.isArray(next) && JSON.stringify(next) === selected) return;
      changed();
    };
    provider?.on?.('accountsChanged', accountsChanged); provider?.on?.('chainChanged', changed);
    providerCleanup.current = () => { provider?.removeListener?.('accountsChanged', accountsChanged); provider?.removeListener?.('chainChanged', changed); };
  }, [invalidateIntent, selectedProvider]);
  const loadBootstrap = useCallback(() => {
    const token = ++bootstrapGeneration.current;
    const historyAtStart = historyRevision.current;
    const watchesAtStart = watchesRevision.current;
    invalidateIntent();
    setCapabilities(null);
    setManagementFields({});
    setLoadErrors({});
    setLoadingResources(Object.keys(BOOTSTRAP_LABELS));
    // These reads are independent. A slow or failed history request must not
    // hide the verified capabilities or the successfully loaded watch list.
    for (const resource of Object.keys(BOOTSTRAP_LABELS)) {
      Promise.resolve().then(() => service[resource]()).then((value) => {
        if (!mounted.current || bootstrapGeneration.current !== token) return;
        if (resource === 'capabilities') validateCapabilities(value);
        else if (!Array.isArray(value)) throw new Error(`Invalid ${BOOTSTRAP_LABELS[resource]} response`);
        if (resource === 'capabilities') setCapabilities(value);
        else if (resource === 'nodes') {
          // A watch added or removed during this read is newer than its result.
          if (watchesRevision.current === watchesAtStart) setNodes(value);
        } else if (historyRevision.current === historyAtStart) setOperations(value);
        else setOperations((current) => {
          // Keep locally submitted/reconciled status, but retain older history
          // rows that were not present when the in-flight read started.
          const known = new Set(current.map((operation) => operation.id));
          return [...current, ...value.filter((operation) => !known.has(operation.id))];
        });
      }).catch((err) => {
        if (mounted.current && bootstrapGeneration.current === token) {
          setLoadErrors((previous) => ({ ...previous, [resource]: message(err) }));
        }
      }).finally(() => {
        if (mounted.current && bootstrapGeneration.current === token) {
          setLoadingResources((previous) => previous.filter((name) => name !== resource));
        }
      });
    }
  }, [service, invalidateIntent]);

  useEffect(() => {
    mounted.current = true;
    mobile.on('state', setMobileState);
    loadBootstrap();
    return () => {
      mounted.current = false; generation.current += 1; bootstrapGeneration.current += 1;
      providerCleanup.current();
      mobile.removeListener('state', setMobileState);
      mobile.disconnect();
    };
  }, [loadBootstrap, mobile]);
  async function perform(phase, fn) {
    if (locked.current) return;
    locked.current = true; setBusy(phase); setError(''); setNotice('');
    const token = generation.current;
    const assertCurrent = () => { if (!mounted.current || generation.current !== token) throw new Error(invalidationReason.current); };
    try { await fn(assertCurrent); }
    catch (err) { if (mounted.current) setError(message(err)); }
    finally { locked.current = false; if (mounted.current) setBusy(''); }
  }
  function isSelected(node) {
    return selected?.network === node.network && selected?.proTxHash === node.proTxHash;
  }
  async function select(node) {
    if (locked.current) return;
    invalidateIntent();
    setSelected(null); setContext(null);
    await perform('Loading node', async (assertCurrent) => {
      const value = await service.context(node.network, node.proTxHash); assertCurrent();
      if (value?.node?.proTxHash !== node.proTxHash) throw new Error('node_state_changed');
      setSelected(node); setContext(value); setDraft(INITIAL); setManagementFields({}); setPrepared(null);
    });
  }
  async function stopWatching(node) {
    await perform('Removing watch record', async (assertCurrent) => {
      await service.unwatch(node); assertCurrent();
      updateNodes((items) => items.filter((item) => item.network !== node.network || item.proTxHash !== node.proTxHash));
      if (isSelected(node)) { setSelected(null); setContext(null); setPrepared(null); }
    });
  }
  async function linkNode() {
    await perform('Waiting for Pali to verify this node', async (assertCurrent) => {
      await connectForReview(assertCurrent, selectedCaps);
      const result = await service.linkNode(selected.proTxHash, context.chain.genesisHash); assertCurrent();
      if (result?.linked !== true || result.proTxHash !== selected.proTxHash || result.genesisHash !== context.chain.genesisHash) throw new Error('Pali did not confirm the selected node and network.');
      setNotice('Node linked in Pali. This did not sign or broadcast a transaction.');
    });
  }
  function chooseTransport(mode) {
    if (locked.current || mode === transportRef.current) return;
    providerCleanup.current();
    providerCleanup.current = () => {};
    invalidateIntent('context_changed');
    if (mode === 'extension') mobile.disconnect();
    transportRef.current = mode;
    setTransport(mode);
    setError('');
  }
  async function connectForReview(assertCurrent, scope) {
    if (!scope) throw new Error('invalid_capabilities');
    // A new explicit connection starts a fresh review. Retire the old account
    // binding first, so a legitimate reconnect cannot cancel itself forever.
    setPrepared(null);
    providerCleanup.current();
    providerCleanup.current = () => {};
    if (transportRef.current === 'mobile') {
      await mobile.connect(scope); assertCurrent();
      mobile.assertScope(scope);
    }
    const accounts = await service.connectWallet(); assertCurrent();
    if (!Array.isArray(accounts) || accounts.length !== 1 || typeof accounts[0] !== 'string' || !accounts[0]) throw new Error('Pali did not confirm the selected account.');
    // The initial permission grant legitimately emits accountsChanged. Bind
    // only once it completes, before any account-dependent data or signing.
    bindProvider(accounts);
  }
  async function requireWalletFeeSupport(assertCurrent, operation, collateralMode) {
    const walletCaps = await service.walletCapabilities(); assertCurrent();
    assertSentryFeeSigning(walletCaps);
    checkWalletOperation(walletCaps, operation, collateralMode);
    return walletCaps;
  }
  function checkWalletOperation(walletCaps, operation, collateralMode) {
    if (operation && !walletCaps.operations?.includes(operation)) throw new Error('method_not_supported');
    if (collateralMode === 'funded' && walletCaps.fundedRegistration !== true)
      throw new Error('This Pali version cannot fund a P2MR collateral registration.');
    if (collateralMode === 'selected' && walletCaps.selectedFundingRegistration !== true)
      throw new Error('Update Pali to register using a selected P2MR payment output.');
    if (collateralMode === 'bound' && walletCaps.boundCollateralRegistration !== true)
      throw new Error('Update Pali to register collateral bound to a bootstrap owner.');
    if (collateralMode === 'rollover' && (walletCaps.collateralRollover !== true || !walletCaps.rolloverCollateralInputScripts?.includes('p2wpkh')))
      throw new Error('This Pali version cannot migrate the registered collateral.');
  }
  async function prepare(event) {
    event.preventDefault();
    await perform('Preparing update', async (assertCurrent) => {
      if (!selectedCaps?.operations.includes('updateService') || !selected) throw new Error('invalid_capabilities');
      if (needsOwnerEnrollment) throw new Error('owner_enrollment_required');
      if (needsOperatorEnrollment) throw new Error('operator_enrollment_required');
      if (noOperatorReward && draft.payoutMode === 'set') throw new Error('operator_reward_required');
      const changes = serviceChanges(draft);
      await connectForReview(assertCurrent, selectedCaps);
      const walletCaps = await requireWalletFeeSupport(assertCurrent, 'updateService');
      const rate = Number(feeRate);
      if (!Number.isInteger(rate) || rate < 1 || rate > 1000) throw new Error('Fee rate must be 1 to 1000 satoshis per vbyte.');
      const funding = await service.fundingIdentity({ capabilities: selectedCaps, walletCaps }); assertCurrent();
      const result = await service.prepare({ network: selected.network, proTxHash: selected.proTxHash, changes, feeRate: rate, ...funding }); assertCurrent();
      setPrepared(result);
    });
  }
  async function signAndSubmit() {
    await perform('Waiting for operator approval in Pali', async (checkIntent) => {
      const assertCurrent = checkReview(prepared, checkIntent);
      assertCurrent();
      if (!preparedCaps?.operations.includes(prepared?.prepared.request.operation)) throw new Error('invalid_capabilities');
      let request = prepared.prepared.request;
      if (transportRef.current === 'mobile') mobile.assertScope(preparedCaps);
      const review = prepared.prepared.review;
      const collateralMode = request.bootstrapOwnerRoot ? 'bound' : request.fundingOutpoint ? 'selected'
        : request.operation === 'register' && review.authorizations?.length === 0 ? 'funded'
        : request.operation === 'updateRegistrar' && review.fields?.collateralAddress ? 'rollover' : undefined;
      let authorization;
      for (let slot = 0; slot < 3; slot += 1) {
        const walletCaps = await requireWalletFeeSupport(assertCurrent, request.operation, collateralMode);
        if (review.authorizations?.some(item => item.scheme === SHRINCS_OWNER_SCHEME) ||
            [review.fields?.ownerLeafVersion, review.fields?.nextOwnerLeafVersion].some(value => Number(value) === 0xc6)) {
          if (!supportsShrincsOwner(preparedCaps) || !walletCaps.schemes?.includes(SHRINCS_OWNER_SCHEME))
            throw new Error('This network and Pali must both support SHRINCS owners before signing.');
        }
        assertCurrent();
        authorization = await service.signOperation(request); assertCurrent();
        if (authorization.complete !== false) break;
        request = { ...request, transactionHex: authorization.transactionHex };
        setBusy('Waiting for the next required authority in Pali');
      }
      if (authorization.complete === false) throw new Error('Required node authorizations are incomplete. No fee transaction was signed.');
      const expired = err => err?.status === 409 && err.code === 'operation_expired';
      const funded = await service.authorize(prepared.id, authorization).catch(err => {
        if (mounted.current && expired(err)) expireReview(prepared.id);
        throw err;
      });
      assertCurrent();
      setBusy('Waiting for fee approval in Pali');
      const signed = await service.signFees(funded.psbt, caps => {
        assertCurrent();
        checkWalletOperation(caps, request.operation, collateralMode);
      });
      assertCurrent();
      setBusy('Submitting signed transaction');
      // No frontend retry on a timeout. The operation id remains in the
      // durable server history for readback after reload or disconnect.
      const id = prepared.id;
      setPrepared(null);
      if (request.operation === 'register') setManagementFields({});
      else if (collateralMode === 'rollover')
        setManagementFields(old => ({ ...old, rollover: false, collateralDescriptor: '' }));
      updateOperations((items) => [{ id, network: preparedCaps.network, status: 'submission_unknown' }, ...items.filter((item) => item.id !== id)]);
      let accepted = false;
      try {
        const result = await service.submit(id, signed);
        accepted = true;
        if (mounted.current) {
          const history = await service.operations();
          if (mounted.current) { updateOperations(history); setError(result.status === 'submission_unknown' ? 'Submission status is unknown. Use Check status below; do not create a duplicate update.' : ''); }
        }
      } catch (err) {
        // Only an explicit expiry returned by submit is known to precede publication.
        if (!accepted && mounted.current && expired(err)) {
          expireReview(id);
          throw err;
        }
        // The server may have published before its response was lost. Keep the
        // saved operation visible and never turn this into a generic retry.
        if (mounted.current) setError('Could not verify the submission result. Use Check status in Operation history below. Do not create a duplicate operation or sign again.');
      }
    });
  }
  async function prepareManagement(event) {
    event.preventDefault();
    await perform('Preparing node operation', async (assertCurrent) => {
      if (!managementCaps?.operations.includes(managementOperation) || (managementOperation !== 'register' && !selected)) throw new Error('invalid_capabilities');
      if (needsOwnerEnrollment && managementOperation !== 'register' &&
          (!firstOwnerEnrollment || !managementFields.ownerAddress?.trim())) throw new Error('owner_enrollment_required');
      if (inactiveOperatorAction) throw new Error('operator_enrollment_required');
      if ((collateralMode === 'funded' && !canFundCollateral) ||
          (collateralMode === 'selected' && !selectedFunding) ||
          (collateralMode === 'bound' && !boundRegistration) || (managementFields.rollover === true && !canRollCollateral))
        throw new Error('The verified network or collateral no longer supports this operation.');
      const descriptor = fundedRegistration || boundRegistration || rollover
        ? parseSentryCollateralDescriptor(managementFields.collateralDescriptor, managementCaps, boundRegistration)
        : null;
      await connectForReview(assertCurrent, managementCaps);
      const walletCaps = await requireWalletFeeSupport(assertCurrent, managementOperation, rollover ? 'rollover' : collateralMode);
      const changes = {};
      for (const key of ['service', 'ownerAddress', 'votingAddress', 'operatorPublicKey', 'payoutAddress']) {
        if (boundRegistration && key === 'ownerAddress') continue;
        if (managementFields[key]?.trim()) changes[key] = managementFields[key].trim();
      }
      const suiteFields = ownerSuiteChanges({ operation: managementOperation, selection: managementFields.ownerScheme,
        incumbent: context?.node?.pqOwnerRecord ? (context.node.pqOwnerRecord.leafVersion ?? 0xc2) : undefined, address: changes.ownerAddress,
        allowRegistration: fundedRegistration || boundRegistration, capabilities: managementCaps, walletCaps });
      Object.assign(changes, suiteFields);
      if (changes.ownerAddress?.startsWith('shrincs-sha256:')) changes.ownerAddress = changes.ownerAddress.slice('shrincs-sha256:'.length);
      if (changes.operatorPublicKey) {
        const bytes = ['registerOperator', 'rotateOperator'].includes(managementOperation) ? 32 : 48;
        if (!new RegExp(`^[0-9a-fA-F]{${bytes * 2}}$`).test(changes.operatorPublicKey)) throw new Error(`Enter the ${bytes}-byte operator public key.`);
      }
      if (fundedRegistration || rollover) {
        changes.collateralAddress = descriptor.address;
        changes.collateralKeyCommitment = descriptor.keyCommitment;
      }
      if (boundRegistration) {
        changes.boundCollateral = {
          coldKeyCommitment: descriptor.keyCommitment,
          bootstrapOwnerRoot: descriptor.bootstrapOwnerRoot,
        };
      }
      if (managementOperation === 'register') changes.operatorRewardBasisPoints = Number(managementFields.operatorRewardBasisPoints || 0);
      if (managementOperation === 'revoke') changes.reason = Number(managementFields.reason || 0);
      if (managementOperation === 'registerOperator' || managementOperation === 'rotateOperator') {
        changes.operatorPublicKey = (managementFields.operatorPublicKey || '').trim();
        changes.childKeyCommitment = (managementFields.childKeyCommitment || '').trim();
        changes.keyVersion = Number(managementFields.keyVersion);
        if (!/^[0-9a-fA-F]{160}$/.test(changes.childKeyCommitment)) throw new Error('The public child-key commitment must contain exactly 80 bytes of hexadecimal data.');
      }
      const rate = Number(feeRate);
      if (!Number.isInteger(rate) || rate < 1 || rate > 1000) throw new Error('Fee rate must be 1 to 1000 satoshis per vbyte.');
      const fundingOutpoint = selectedFunding ? { txid: normalizeProTxHash(managementFields.collateralTxid), vout: Number(managementFields.collateralVout) } : undefined;
      if (fundingOutpoint && (!Number.isSafeInteger(fundingOutpoint.vout) || fundingOutpoint.vout < 0 || fundingOutpoint.vout > 0xffffffff))
        throw new Error('Enter a valid funding output index.');
      const funding = await service.fundingIdentity({ capabilities: managementCaps, walletCaps, fundingOutpoint, canSelectFunding }); assertCurrent();
      const collateralOutpoint = managementOperation === 'register' && !fundedRegistration
        ? { txid: normalizeProTxHash(managementFields.collateralTxid), vout: Number(managementFields.collateralVout) }
        : undefined;
      const result = await service.prepare({ operation: managementOperation, network: managementOperation === 'register' ? capabilities.network : selected.network, feeRate: rate,
        ...(managementOperation !== 'register' ? { proTxHash: selected.proTxHash } : {}),
        ...(collateralOutpoint ? { collateralOutpoint } : {}),
        ...(fundingOutpoint ? { fundingOutpoint } : {}),
        changes, ...funding }); assertCurrent();
      if (descriptor) {
        const preview = result?.prepared?.review?.fields;
        if (result?.prepared?.request?.operation !== managementOperation || preview?.collateralAddress !== descriptor.address ||
            (boundRegistration && preview.collateral !== `${collateralOutpoint.txid}:${collateralOutpoint.vout}`) ||
            (selectedFunding && preview.selectedFundingOutpoint !== `${fundingOutpoint.txid}:${fundingOutpoint.vout}`))
          throw new Error('The prepared transaction does not match the collateral you entered. Nothing was signed.');
      }
      setPrepared(result);
    });
  }
  async function refreshOperation(id) {
    await perform('Checking on-chain status', async (assertCurrent) => {
      const result = await service.reconcile(id); assertCurrent();
      if (prepared?.id === id) {
        if (reviewExpired(result)) {
          expireReview(id);
          throw new Error('operation_expired');
        }
        if (result.status !== 'prepared') setPrepared(null);
      }
      updateOperations((items) => items.map((item) => item.id === id ? { ...item, ...result } : item));
    });
  }
  async function retryOperation(id) {
    await perform('Checking and retrying the identical signed transaction', async (assertCurrent) => {
      const result = await service.retry(id); assertCurrent();
      updateOperations((items) => items.map((item) => item.id === id ? { ...item, ...result } : item));
      setNotice(result.status === 'submission_unknown'
        ? 'Publication is still uncertain. The original signed transaction and transaction ID are unchanged.'
        : 'The original transaction was found or republished. No new transaction or wallet signature was created.');
    });
  }
  async function resumeOperation(id) {
    await perform('Restoring saved review', async (checkIntent) => {
      const result = await service.reconcile(id);
      const assertCurrent = checkReview(result, checkIntent);
      assertCurrent();
      if (result.status !== 'prepared') throw new Error('This operation has already been submitted. Use Check status.');
      const request = result.prepared.request;
      let scope = capabilitiesFor(capabilities, result.network, request.chain);
      if (request.operation !== 'register') {
        const value = await service.context(result.network, result.proTxHash); assertCurrent();
        if (value?.node?.proTxHash !== result.proTxHash) throw new Error('node_state_changed');
        if (!isSelected(result)) { setDraft(INITIAL); setManagementFields({}); }
        setContext(value); setSelected({ network: result.network, proTxHash: result.proTxHash });
        scope = reviewScope(capabilitiesFor(scope, result.network, value.chain), value.node, request.operation);
      }
      // Keep the saved details visible even when the current node cannot sign.
      if (scope?.operations.includes(request.operation)) {
        assertCurrent();
        await connectForReview(assertCurrent, scope);
        await requireWalletFeeSupport(assertCurrent, request.operation);
      }
      setPrepared(result);
    });
  }
  async function linkRegisteredNode(operation) {
    await perform('Linking confirmed registration in Pali', async (assertCurrent) => {
      const registered = await service.context(operation.network, operation.txid); assertCurrent();
      if (registered?.node?.proTxHash !== operation.txid) throw new Error('node_state_changed');
      await connectForReview(assertCurrent, capabilitiesFor(capabilities, operation.network, registered.chain));
      const result = await service.linkNode(operation.txid, registered.chain.genesisHash); assertCurrent();
      if (result?.linked !== true || result.genesisHash !== registered.chain.genesisHash || result.proTxHash !== operation.txid) throw new Error('Pali did not confirm the registered node.');
      setNotice('Registered node linked in Pali. Its public identity and owned collateral are now tracked there.');
    });
  }
  const noOperatorReward = context?.operatorReward === 0;
  const request = prepared?.prepared;
  const selectedCaps = selected && context?.node?.proTxHash === selected.proTxHash
    ? capabilitiesFor(capabilities, selected.network, context.chain) : null;
  const managementCaps = managementOperation === 'register' ? capabilities : selectedCaps;
  const connectionCaps = selected ? selectedCaps : capabilities;
  const requestCaps = request?.request.operation === 'register' ? capabilities : selectedCaps;
  const preparedCaps = reviewScope(capabilitiesFor(requestCaps, prepared?.network || requestCaps?.network, request?.request.chain),
    context?.node, request?.request.operation);
  const pq = managementCaps?.chain.era === 'pq-v4';
  const needsOwnerEnrollment = selectedCaps?.chain.era === 'pq-v4' && !context.node.pqOwnerRecord;
  const needsOperatorEnrollment = operatorEnrollmentRequired(selectedCaps, context?.node);
  const inactiveOperatorAction = needsOperatorEnrollment && ['rotateOperator', 'revoke'].includes(managementOperation);
  const firstOwnerEnrollment = needsOwnerEnrollment && managementOperation === 'updateRegistrar';
  const canFundCollateral = managementOperation === 'register' && pq && capabilities?.fundedRegistration === true;
  const canRegisterBound = managementOperation === 'register' && pq && capabilities?.boundCollateralRegistration === true;
  const collateralMode = managementOperation !== 'register' ? undefined :
    managementFields.collateralMode || (canFundCollateral ? 'funded' : 'existing');
  const canSelectFunding = canFundCollateral && capabilities.selectedFundingRegistration === true;
  const selectedFunding = canSelectFunding && collateralMode === 'selected';
  const boundRegistration = canRegisterBound && collateralMode === 'bound';
  const fundedRegistration = canFundCollateral && (collateralMode === 'funded' || selectedFunding);
  const canRollCollateral = managementOperation === 'updateRegistrar' && managementCaps?.collateralRollover === true &&
    context?.node?.rolloverCollateralInputScript === 'p2wpkh';
  const rollover = canRollCollateral && managementFields.rollover === true;
  let descriptorAddress = '';
  if (managementFields.collateralDescriptor && (fundedRegistration || boundRegistration || rollover)) {
    try {
      descriptorAddress = parseSentryCollateralDescriptor(managementFields.collateralDescriptor, managementCaps, boundRegistration).address;
    } catch {
      // The actionable error is shown on Prepare; pasted data is never echoed.
    }
  }
  const collateralField = () => <div className="sentry-descriptor">
    <label>Public cold-wallet descriptor
      <textarea value={managementFields.collateralDescriptor || ''} aria-describedby="sentry-descriptor-help"
        onChange={event => managementChange('collateralDescriptor', event.target.value)}
        autoComplete="off" spellCheck={false} rows={3} maxLength={MAX_SENTRY_DESCRIPTOR_LENGTH} required disabled={!!busy} />
    </label>
    <div id="sentry-descriptor-help" className="auth-card__hint">
      <p>Run this in the cold Core wallet and paste its public JSON output. Keep the private key and backup offline.</p>
      <code>{boundRegistration ? 'protx_generate_collateral_key "bootstrap-owner-address"' : 'protx_generate_collateral_key'}</code>
    </div>
    {descriptorAddress && <p><strong>Verified collateral address</strong><code>{descriptorAddress}</code></p>}
  </div>;
  const managementField = (name, labelText, options = {}) => <label key={name}>{labelText}<input value={managementFields[name] || ''} onChange={(event) => managementChange(name, event.target.value)} disabled={!!busy} {...options} /></label>;
  return <>
    <PageMeta title="Sentry Node management" description="Manage your on-chain Sentry Node registration with local signing in Pali." />
    <section className="page-hero auth-hero"><div className="site-wrap">
      <span className="eyebrow">Sentry Nodes</span><h1>Your node. Your keys.</h1>
      <p className="page-hero__copy">Import operator keys in Pali, not this website. Voting keys in your Sysnode vault do not authorize node administration.</p>
    </div></section>
    <section className="page-section page-section--tight page-section--last"><div className="site-wrap sentry-management">
      {error && <div className="auth-alert auth-alert--error" role="alert">{error}</div>}
      {Object.keys(loadErrors).length > 0 && <div className="auth-alert auth-alert--error" role="alert">
        {Object.entries(loadErrors).map(([resource, detail]) => <p key={resource}>Could not load {BOOTSTRAP_LABELS[resource]}. {detail}</p>)}
        <button type="button" className="button button--ghost" disabled={!!busy} onClick={loadBootstrap}>Retry loading</button>
      </div>}
      {notice && <p role="status" className="auth-alert">{notice}</p>}
      <p role="status" aria-live="polite">{busy}</p>
      {mobileAvailable && <section className="auth-card sentry-wallet">
        <h2>Choose a Pali wallet</h2>
        <div className="sentry-actions">
          <button type="button" className="button button--ghost" aria-pressed={transport === 'extension'}
            disabled={!!busy} onClick={() => chooseTransport('extension')}>Pali extension</button>
          <button type="button" className="button button--ghost" aria-pressed={transport === 'mobile'}
            disabled={!!busy} onClick={() => chooseTransport('mobile')}>Pali mobile</button>
        </div>
        {transport === 'mobile' && <div>
          <p>Use WalletConnect to review registration and fee approvals in Pali mobile. Keep the dashboard on a separate device and Pali open during the approvals; locking Pali between steps can require a new review.</p>
          {mobileState.connected ? <div className="sentry-actions">
            <a className="button button--ghost" href="pali://">Open Pali app</a>
            <button type="button" className="button button--ghost" onClick={() => mobile.disconnect()}>Disconnect mobile wallet</button>
          </div> : <button type="button" className="button button--ghost"
            disabled={!!busy || !connectionCaps}
            onClick={() => perform('Waiting for Pali mobile', (assertCurrent) => connectForReview(assertCurrent, connectionCaps))}>Connect Pali mobile</button>}
          {mobileState.pairing && <div className="sentry-pairing">
            <p>Scan in Pali on your phone. Never share this pairing code.</p>
            <QRCodeSVG value={mobileState.pairing} title="Pali mobile pairing QR" size={192} marginSize={4} />
            <div className="sentry-actions">
              <a className="button button--primary" href={`pali://wc?uri=${encodeURIComponent(mobileState.pairing)}`}>Open pairing in Pali</a>
              <button type="button" className="button button--ghost" onClick={() => mobile.disconnect()}>Cancel pairing</button>
            </div>
          </div>}
        </div>}
      </section>}
      <details className="auth-card" open={showSetup || undefined}><summary><h2>Set up or manage a Sentry</h2></summary>
        <p>Node ownership, collateral and operator authority are separate roles. Every required role must approve in Pali before the fee transaction is signed.</p>
        {!capabilities ? <p>Protocol-specific fields are unavailable until the configured network has been verified.</p> : <form onSubmit={prepareManagement}>
          {managementOperation === 'register' && collateralMode === 'funded' && <section className="sentry-descriptor">
            <h3>Fund &amp; Register</h3>
            <p>Use your connected Pali payment account to fund and register the node in one transaction. No separate deposit is needed. Each node has its own cold address.</p>
            <p>Use the owner and voting addresses from Pali. After the registration confirms, link the node in Pali and enroll its operator to bring it online.</p>
          </section>}
          <details className="sentry-advanced">
            <summary>Advanced registration and node actions</summary>
            <label>Operation<select value={managementOperation} onChange={(event) => { invalidateIntent(); setManagementOperation(event.target.value); setManagementFields({}); }} disabled={!!busy}>
              <option value="register">Register a node</option><option value="updateRegistrar">{needsOwnerEnrollment ? 'Enroll the first P2MR owner' : 'Update owner-authorized registration'}</option><option value="registerOperator" disabled={needsOwnerEnrollment}>Enroll or recover a PQ operator</option><option value="rotateOperator" disabled={needsOwnerEnrollment || needsOperatorEnrollment}>Rotate an active PQ operator</option><option value="revoke" disabled={needsOwnerEnrollment || needsOperatorEnrollment}>Revoke operator</option>
            </select></label>
            {managementOperation === 'register' && (canFundCollateral || canRegisterBound) && <div>
              <label>Collateral source<select value={collateralMode} onChange={event => managementChange('collateralMode', event.target.value)} disabled={!!busy}>
                {canFundCollateral && <option value="funded">Fund &amp; Register</option>}
                {canRegisterBound && <option value="bound">Register pre-funded owner-bound collateral</option>}
                {canSelectFunding && <option value="selected">Use a specific P2MR payment output</option>}
                <option value="existing">Use existing legacy ECDSA collateral</option>
              </select></label>
            </div>}
            {supportsShrincsOwner(managementCaps) && ((managementOperation === 'register' && (fundedRegistration || boundRegistration)) ||
              managementOperation === 'updateRegistrar' || (['registerOperator', 'rotateOperator'].includes(managementOperation) && context?.node?.pqOwnerRecord)) &&
              <label>Owner signature scheme<select value={managementFields.ownerScheme || ''} onChange={event => managementChange('ownerScheme', event.target.value)} disabled={!!busy}>
                <option value="">{managementOperation !== 'register' && context?.node?.pqOwnerRecord ? 'Keep the current scheme' : 'Default (SLH-DSA)'}</option>
                <option value="shrincs-sha256">SHRINCS SHA-256</option><option value="slh-shake-128s">SLH-DSA SHAKE-128s</option>
              </select></label>}
            {managementOperation === 'register' && managementField('operatorRewardBasisPoints', 'Operator reward (basis points, 100 = 1%)', { type: 'number', min: 0, max: 10000, step: 1 })}
          </details>
          {managementOperation !== 'register' && <p>{selected ? `Selected node: ${selected.label || selected.proTxHash}` : 'Select a node from your watch list first.'}</p>}
          {managementOperation === 'register' && <>
            {collateralMode === 'existing' && <h3>Use existing legacy collateral</h3>}
            {(fundedRegistration || boundRegistration) && collateralField()}
            {(!fundedRegistration || selectedFunding) && <>
              {managementField('collateralTxid', 'Collateral transaction ID', { required: true, maxLength: 64 })}
              {managementField('collateralVout', 'Collateral output index', { required: true, type: 'number', min: 0, max: 4294967295, step: 1 })}
            </>}
            {boundRegistration && <p>The collateral keeps its outpoint and age. Pali uses the bootstrap owner to register a fresh live owner.</p>}
            {selectedFunding && <p>Select the P2MR payment account in Pali. Registration spends this output into new collateral. Collateral age starts at registration.</p>}
            {managementField('service', 'Public service IP and port', { required: true })}
            {!boundRegistration && managementField('ownerAddress', pq ? 'Owner P2MR address' : 'Owner address (separate from collateral)', { required: true })}
            {managementField('votingAddress', pq ? 'Voting P2MR address' : 'Voting address (separate from collateral)', { required: true })}
          </>}
          {canRollCollateral && <label><input type="checkbox" checked={rollover} onChange={event => managementChange('rollover',event.target.checked)} disabled={!!busy}/>Move the existing collateral to P2MR and retain node seniority</label>}
          {rollover && collateralField()}
          {(managementOperation === 'register' || managementOperation === 'updateRegistrar') && <>
            {!firstOwnerEnrollment && managementField('payoutAddress', managementOperation === 'register' ? 'Payout address' : 'New payout address (leave blank to keep)', { required: managementOperation === 'register' })}
            {!pq && !firstOwnerEnrollment && managementField('operatorPublicKey', managementOperation === 'register' ? 'Operator BLS public key' : 'New operator BLS public key (leave blank to keep)', { required: managementOperation === 'register', maxLength: 96 })}
            {managementOperation === 'updateRegistrar' && (!firstOwnerEnrollment || context.node.pqVotingCommitment === undefined) &&
              managementField('votingAddress', firstOwnerEnrollment ? 'First voting P2MR address (optional)' : 'New voting address (leave blank to keep)')}
            {(pq || firstOwnerEnrollment || managementCaps?.preparationActive) && managementOperation === 'updateRegistrar' &&
              managementField('ownerAddress', firstOwnerEnrollment ? 'First owner P2MR address' : 'Successor owner P2MR address (leave blank for automatic rotation)', { required: firstOwnerEnrollment })}
          </>}
          {(managementOperation === 'registerOperator' || managementOperation === 'rotateOperator') && <>
            {managementField('ownerAddress', 'Successor owner P2MR address (leave blank for automatic rotation)')}
            {managementField('operatorPublicKey', 'New PQ operator public key', { required: true, maxLength: 64 })}
            {managementField('keyVersion', 'New global key version', { required: true, type: 'number', min: 1, max: 4294967295, step: 1 })}
            {managementField('childKeyCommitment', 'Public child-key commitment from the node operator tool', { required: true, maxLength: 160 })}
            <p>The public commitment must belong to the prepared operator key tree. Pali signs locally with the matching imported key. Never paste a private key or seed here.</p>
          </>}
          {managementOperation === 'revoke' && <label>Revocation reason<select value={managementFields.reason || '0'} onChange={(event) => managementChange('reason', event.target.value)} disabled={!!busy}><option value="0">Unspecified</option><option value="1">Termination of service</option><option value="2">Compromised keys</option><option value="3">Change of keys</option></select></label>}
          {managementOperation === 'revoke' && <p className="auth-alert auth-alert--error">Revocation disables the node operator. It does not spend or transfer the collateral.</p>}
          <button className="button button--primary" disabled={!!busy || inactiveOperatorAction || !managementCaps?.operations.includes(managementOperation) || (managementOperation !== 'register' && (!selected || (needsOwnerEnrollment && !firstOwnerEnrollment)))}>Prepare operation</button>
        </form>}
      </details>
      <div className="auth-card">
        <h2>Network and protocol</h2>
        <p>{capabilities ? `${capabilities.network} · ${capabilities.chain.era === 'pq-v4' ? 'Post-quantum' : 'Legacy BLS'}` : loadErrors.capabilities ? 'Network and protocol unavailable' : 'Checking configured network…'}</p>
        {loadingResources.length > 0 && <p role="status">Loading {loadingResources.map((resource) => BOOTSTRAP_LABELS[resource]).join(', ')}…</p>}
        <details><summary>Network details, fees and hosting</summary>
        <label>Fee rate (satoshis per vbyte)<input type="number" min="1" max="1000" step="1" value={feeRate} disabled={!!busy || !capabilities} onChange={(event) => { invalidateIntent(); setFeeRate(event.target.value); }} /></label>
        <p className="auth-card__hint">The exact total is shown before signing. Pali independently enforces your maximum fee; this page cannot raise it.</p>
        <ul>{SENTRY_OPERATIONS.map((operation) => <li key={operation.id}>{operation.label} — {operation.role}: {capabilities?.operations?.includes(operation.id) ? 'Available' : 'Not supported by the connected protocol adapter'}</li>)}</ul>
        <p>Self-hosted nodes use the same on-chain identity as hosted nodes. Changing a hosting provider does not change ownership. NodeHub provisioning is optional and is not enabled here.</p>
        </details>
      </div>
      <div className="auth-card"><h2>Your nodes</h2>
        <NodeImport capabilities={capabilities} watched={nodes} service={service} onImported={updateNodes} onBusyChange={importBusy} disabled={!!busy} />
        <ul className="sentry-node-list">{nodes.map((node) => <li key={`${node.network}:${node.proTxHash}`}><button className="button button--ghost" disabled={!!busy} onClick={() => select(node)}>{node.label || `${node.proTxHash.slice(0, 12)}…`} <small>{node.network}</small></button><button className="button button--ghost" disabled={!!busy} onClick={() => stopWatching(node)} aria-label="Remove watch record">Stop watching</button></li>)}</ul>
        <p className="auth-card__hint">Stopping a watch only removes the saved shortcut. It does not revoke or delete the on-chain node.</p>
        <p className="auth-card__hint">Preparing an operation shares the fee account’s public XPUB or selected receive address, plus the change address, with this service. Private keys stay in Pali.</p>
      </div>
      {context && <div className="auth-card"><h2>{selected.label || 'Node registration'}</h2>
        <dl><dt>ProTx hash</dt><dd>{context.node.proTxHash}</dd><dt>Operator public key{context.node.operatorRevoked && ' (revoked)'}</dt><dd>{context.node.operatorPublicKey || 'Not enrolled'}</dd><dt>Current service</dt><dd>{['0.0.0.0:0', '[::]:0'].includes(context.node.service) ? 'Not configured' : context.node.service}</dd><dt>Current NEVM address</dt><dd>{context.node.nevmAddress || 'Not registered'}</dd></dl>
        {!needsOwnerEnrollment && !needsOperatorEnrollment && context.node.poseBanHeight >= 0 && <p className="auth-alert">This node requires service recovery. Set its public IP and port, keeping the NEVM address unchanged. After confirmation, you can update NEVM separately.</p>}
        {!selectedCaps && <div>
          <p role="status">This node is read-only until capabilities for its network and protocol are verified.</p>
          <button type="button" className="button button--ghost" disabled={!!busy} onClick={loadBootstrap}>Refresh network capabilities</button>
        </div>}
        <button type="button" className="button button--ghost" disabled={!!busy || !selectedCaps} onClick={linkNode}>Link node to Pali</button>
        <p>Pali independently verifies the node and asks before saving its public metadata. If this wallet owns the collateral, Pali protects that exact output. Import signing keys directly in Pali, never here.</p>
        {needsOwnerEnrollment ? <p>{ERROR_COPY.owner_enrollment_required} Choose “Enroll the first P2MR owner” under Advanced registration and node actions.</p>
          : needsOperatorEnrollment ? <p>Choose “Enroll or recover a PQ operator” under Advanced registration and node actions. After confirmation, refresh the node before updating its service.</p>
          : <form onSubmit={prepare}>
          <label>NEVM address<select value={draft.nevmMode} onChange={field('nevmMode')} disabled={!!busy}><option value="keep">Keep current registration</option><option value="set">Add or update address</option><option value="remove">Remove registration</option></select></label>
          {draft.nevmMode === 'set' && <label>New NEVM address<input value={draft.nevmAddress} onChange={field('nevmAddress')} placeholder="0x…" maxLength={42} spellCheck="false" required /></label>}
          {draft.nevmMode === 'remove' && <p className="auth-alert auth-alert--error">This explicitly unregisters the NEVM address. It is not the same as leaving the field unchanged.</p>}
          <label>Service endpoint<select value={draft.serviceMode} onChange={field('serviceMode')} disabled={!!busy}><option value="keep">Keep current endpoint</option><option value="set">Update public IP and port</option></select></label>
          {draft.serviceMode === 'set' && <label>Public IP and port<input value={draft.service} onChange={field('service')} required /></label>}
          <label>Operator payout<select value={draft.payoutMode} onChange={field('payoutMode')} disabled={!!busy}><option value="keep">Keep current payout</option><option value="set" disabled={noOperatorReward}>Update payout address{noOperatorReward && ' (requires a nonzero reward)'}</option><option value="remove">Remove operator payout</option></select></label>
          {draft.payoutMode === 'set' && <label>New payout address<input value={draft.payout} onChange={field('payout')} required /></label>}
          <button className="button button--primary" disabled={!!busy || !selectedCaps?.operations.includes('updateService')}>Prepare update</button>
        </form>}
      </div>}
      {request && <div className="auth-card" aria-label="Review node update"><h2>Review before signing</h2>
        <dl>{Object.entries(request.review.changes || {}).map(([name, change]) => <React.Fragment key={name}><dt>{REVIEW_LABELS[name] || name}</dt><dd>{change.previous || 'Unregistered'} → {change.next || 'Unregistered'}</dd></React.Fragment>)}{Object.entries(request.review.fields || {}).filter(([, value]) => value !== '').map(([name, value]) => <React.Fragment key={name}><dt>{REVIEW_LABELS[name] || name}</dt><dd>{['ownerLeafVersion', 'nextOwnerLeafVersion'].includes(name) && Number(value) === 0xc6 ? 'SHRINCS SHA-256' :
          ['ownerLeafVersion', 'nextOwnerLeafVersion'].includes(name) && Number(value) === 0xc2 ? 'SLH-DSA SHAKE-128s' : value}</dd></React.Fragment>)}<dt>Network fee (satoshis)</dt><dd>{request.review.feeSatoshis}</dd></dl>
        {!!request.review.authorizations?.length && <><h3>Required approvals</h3><ul>{request.review.authorizations.map((authorization) => <li key={authorization.id}>{authorization.role} · {authorization.scheme}</li>)}</ul></>}
        <p>Pali independently checks the node authorities and transaction. Approve each required authority, then the network fee. No private key is shared with Sysnode.</p>
        <div className="sentry-actions"><button className="button button--primary" onClick={signAndSubmit} disabled={!!busy || !preparedCaps?.operations.includes(request.request.operation)}>Review and sign in Pali</button><button className="button button--ghost" onClick={() => invalidateIntent()} disabled={!!busy}>Cancel review</button></div>
      </div>}
      <div className="auth-card"><h2>Operation history</h2><p>Submission records survive reloads. Check status after a connection loss. You can retry the same signed transaction without signing again. Sysnode never retries it automatically.</p>
        {operations.length === 0 ? <p>No operations yet.</p> : <ul>{operations.map((operation) => <li key={operation.id}><strong>{operation.status.replace(/_/g, ' ')}</strong> · {operation.network}<code>{operation.txid || operation.id}</code><div className="sentry-actions">{operation.status === 'prepared' && <button className="button button--ghost" disabled={!!busy} onClick={() => resumeOperation(operation.id)}>Resume review</button>}{operation.status === 'confirmed' && operation.operation === 'register' && <button className="button button--ghost" disabled={!!busy} onClick={() => linkRegisteredNode(operation)}>Link registered node to Pali</button>}{['submission_unknown', 'submitting', 'submitted'].includes(operation.status) && <button className="button button--ghost" disabled={!!busy} onClick={() => retryOperation(operation.id)}>Retry identical transaction</button>}<button className="button button--ghost" disabled={!!busy} onClick={() => refreshOperation(operation.id)}>Check status</button></div></li>)}</ul>}
      </div>
    </div></section>
  </>;
}
