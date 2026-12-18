import { buildPaliVoteRequest, publicWatchedVotingNodes, requireWalletVotingCapability, validatePaliVoteResponse, validateVotingCapabilities, voteRelayResults } from './paliVoting';
import { votingFixture, hash, capabilities } from '../testUtils/paliVoting';

test.each([0, 1, 2, 3, 4, 5])('verifies exact Core compact vote vector %s including both public key encodings', async (index) => {
  const { request, response, context } = votingFixture(index);
  expect(buildPaliVoteRequest(capabilities, context, request.proposalHash, request.outcome, [hash])).toEqual(request);
  expect(await validatePaliVoteResponse(response, request, context)).toEqual({ proposalHash: request.proposalHash, voteOutcome: request.outcome, voteSignal: 'funding', time: request.timestamp, entries: [{ collateralHash: request.nodes[0].collateralOutpoint.txid, collateralIndex: request.nodes[0].collateralOutpoint.vout, voteSig: response.votes[0].voteSig }] });
});

test.each(['chain', 'outcome', 'timestamp', 'proposalHash', 'missing', 'extra', 'outpoint', 'signatureHash', 'voteHash', 'signature', 'votingKey'])('rejects changed %s before relay', async (field) => {
  const { request, response, context } = votingFixture();
  if (field === 'chain') response.chain = { ...response.chain, genesisHash: 'd'.repeat(64) };
  if (field === 'outcome') response.outcome = 'no';
  if (field === 'timestamp') response.timestamp += 1;
  if (field === 'proposalHash') response.proposalHash = 'd'.repeat(64);
  if (field === 'missing') response.votes = [];
  if (field === 'extra') response.votes.push(response.votes[0]);
  if (field === 'outpoint') response.votes[0].collateralOutpoint = { ...response.votes[0].collateralOutpoint, vout: 42 };
  if (field === 'signatureHash') response.votes[0].signatureHash = 'd'.repeat(64);
  if (field === 'voteHash') response.votes[0].voteHash = 'd'.repeat(64);
  if (field === 'signature') response.votes[0].voteSig += '=';
  if (field === 'votingKey') context.nodes[0].votingKeyId = 'd'.repeat(40);
  await expect(validatePaliVoteResponse(response, request, context)).rejects.toThrow('invalid_wallet_vote');
});

test('trusted-context and public-only projections reject wrong network, missing and duplicate nodes', () => {
  const { request, context } = votingFixture();
  expect(publicWatchedVotingNodes([{ network: 'testnet', proTxHash: hash, label: 'Node', wif: 'never project' }, { network: 'mainnet', proTxHash: 'b'.repeat(64) }], 'testnet')).toEqual([{ proTxHash: hash, label: 'Node' }]);
  expect(() => buildPaliVoteRequest(capabilities, { ...context, chain: { ...context.chain, genesisHash: 'd'.repeat(64) } }, request.proposalHash, 'yes', [hash])).toThrow('network_mismatch');
  expect(() => buildPaliVoteRequest(capabilities, { ...context, chain: { ...context.chain, era: 'unknown' } }, request.proposalHash, 'yes', [hash])).toThrow('invalid_voting_context');
  expect(() => buildPaliVoteRequest(capabilities, context, request.proposalHash, 'yes', [hash, hash])).toThrow();
  expect(() => buildPaliVoteRequest(capabilities, { ...context, nodes: [] }, request.proposalHash, 'yes', [hash])).toThrow();
  expect(validateVotingCapabilities({ ...capabilities, chain: { ...capabilities.chain, era: 'pq-v4' } }).chain.era).toBe('pq-v4');
  expect(() => requireWalletVotingCapability({})).toThrow('pali_voting_unavailable');
});

test('missing relay result is unknown, never a success', () => {
  const entry = { collateralHash: hash, collateralIndex: 0, voteSig: 'signature' };
  expect(voteRelayResults({ results: [] }, [entry])).toEqual([{ ...entry, ok: false, error: 'status_unknown' }]);
});
test('uncertain and never-submitted rows preserve distinct retry information', () => {
  const entry = { collateralHash: hash, collateralIndex: 0, voteSig: 'signature' };
  expect(voteRelayResults({ results: [{ ...entry, ok: false, error: 'submission_unknown', uncertain: true }] }, [entry])[0]).toMatchObject({ uncertain: true, error: 'submission_unknown' });
  expect(voteRelayResults({ results: [{ ...entry, ok: false, error: 'not_submitted', notSubmitted: true }] }, [entry])[0]).toMatchObject({ notSubmitted: true, error: 'not_submitted' });
});

test('a PQ vote from Pali is accepted only for its registered delegate and checked branch', async () => {
  const { importSentryAuthorityKey, sentryP2MRRoot, signSentryGovernanceVote } = await import('@sidhujag/sysweb3-sentry');
  const key = await importSentryAuthorityKey('voting', 'shrincs-sha256', '53'.repeat(48));
  const chain = {genesisHash:'0000066e1a6b9cfeac8295dce0cc8d9170690a74bc4878cf8a0b412554f5c222',era:'pq-v4'};
  const governanceVote = { signal: 'funding', schemes: [key.scheme], maxNodes: 20 };
  requireWalletVotingCapability({ governanceVote }, chain.era);
  expect(() => requireWalletVotingCapability({ governanceVote: { ...governanceVote, schemes: ['secp256k1'] } }, chain.era)).toThrow('pali_voting_unavailable');
  const caps = {...capabilities,chain};
  const registered = {proTxHash:'33'.repeat(32),collateralOutpoint:{txid:'44'.repeat(32),vout:1},
    votingKeyId:sentryP2MRRoot(chain.genesisHash,'voting',key.publicKey),votingKeyVersion:4,votingKeyActivatedHeight:1700,ownerEnrolledHeight:1650,ownerCommitment:'cd'.repeat(32),valid:true};
  const context = {chain,proposalHash:'22'.repeat(32),now:1700000000,signingBlock:{hash:'12345678'.repeat(8),height:1805},nodes:[registered]};
  const request = buildPaliVoteRequest(caps,context,context.proposalHash,'yes',[registered.proTxHash]);
  const missingOwner = { ...context, nodes: [{ ...registered, ownerCommitment: undefined }] };
  expect(() => buildPaliVoteRequest(caps, missingOwner, context.proposalHash, 'yes', [registered.proTxHash])).toThrow();
  const tooLate = { ...context, nodes: [{ ...registered, ownerEnrolledHeight: context.signingBlock.height + 1 }] };
  expect(() => buildPaliVoteRequest(caps,tooLate,context.proposalHash,'yes',[registered.proTxHash])).toThrow();
  const signed = await signSentryGovernanceVote(request,context,registered.proTxHash,key);
  expect(signed.signatureHash).toBe('426af69a7872b277323deae91a18ee2035ce3faa1d92bce0bc07eb4e0e749c36');
  const envelope = Buffer.from(signed.voteSig, 'base64');
  expect(envelope.length).toBe(5900);
  expect(Array.from(envelope.subarray(0, 2))).toEqual([2, 1]);
  expect(envelope[74]).toBe(0xc4);
  expect(envelope.subarray(75, 123).toString('hex')).toBe(key.publicKey);
  expect(envelope[123]).toBe(0xff);
  const response={...request,votes:[signed]};
  expect((await validatePaliVoteResponse(response,request,context)).entries[0].voteSig).toBe(signed.voteSig);
  const reusedOwner = sentryP2MRRoot(chain.genesisHash, 'owner', key.publicKey);
  const rotated = { ...context, nodes: [{ ...registered, ownerCommitment: reusedOwner }] };
  await expect(validatePaliVoteResponse(response, request, rotated)).rejects.toThrow('invalid_wallet_vote');
  const wrongVersion = Buffer.from(envelope);
  wrongVersion[74] = 0xc2;
  await expect(validatePaliVoteResponse({...response, votes:[{...signed, voteSig:wrongVersion.toString('base64')}]}, request,context)).rejects.toThrow('invalid_wallet_vote');
  await expect(validatePaliVoteResponse(response,request,{...context,signingBlock:{...context.signingBlock,hash:'ba'.repeat(32)}})).rejects.toThrow('invalid_wallet_vote');
  await expect(validatePaliVoteResponse(response,request,{...context,nodes:[{...registered,votingKeyId:'ab'.repeat(32)}]})).rejects.toThrow('invalid_wallet_vote');
}, 120000);
