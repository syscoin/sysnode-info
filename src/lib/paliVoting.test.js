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
  const { slh_dsa_shake_128s } = await import('@noble/post-quantum/slh-dsa.js');
  const { sentryP2MRRoot, signSentryGovernanceVote } = await import('@sidhujag/sysweb3-sentry');
  const pair = slh_dsa_shake_128s.keygen(new Uint8Array(48).fill(0x53));
  const key = {role:'voting', scheme:'slh-dsa-shake-128s', publicKey:Buffer.from(pair.publicKey).toString('hex'),secretKey:Buffer.from(pair.secretKey).toString('hex')};
  const chain = {genesisHash:'11'.repeat(32),era:'pq-v4'};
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
  expect(signed.signatureHash).toBe('59614e2c043885d0a32fbe9ea4bb8c620ac4c04f9af3df9889efc43c72ee62f9');
  const envelope = Buffer.from(signed.voteSig, 'base64');
  expect(envelope.length).toBe(7963);
  expect(Array.from(envelope.subarray(0, 2))).toEqual([1, 1]);
  expect(envelope[74]).toBe(0xc2);
  const response={...request,votes:[signed]};
  expect((await validatePaliVoteResponse(response,request,context)).entries[0].voteSig).toBe(signed.voteSig);
  const reusedOwner = sentryP2MRRoot(chain.genesisHash, 'owner', key.publicKey);
  const rotated = { ...context, nodes: [{ ...registered, ownerCommitment: reusedOwner }] };
  await expect(validatePaliVoteResponse(response, request, rotated)).rejects.toThrow('invalid_wallet_vote');
  const wrongVersion = Buffer.from(envelope);
  wrongVersion[74] = 0xc0;
  await expect(validatePaliVoteResponse({...response, votes:[{...signed, voteSig:wrongVersion.toString('base64')}]}, request,context)).rejects.toThrow('invalid_wallet_vote');
  await expect(validatePaliVoteResponse(response,request,{...context,signingBlock:{...context.signingBlock,hash:'ba'.repeat(32)}})).rejects.toThrow('invalid_wallet_vote');
  await expect(validatePaliVoteResponse(response,request,{...context,nodes:[{...registered,votingKeyId:'ab'.repeat(32)}]})).rejects.toThrow('invalid_wallet_vote');
}, 120000);
