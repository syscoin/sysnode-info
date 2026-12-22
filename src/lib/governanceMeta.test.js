import {
  CLOSING_SOON_SECONDS,
  CLOSING_URGENT_SECONDS,
  candidateLimit,
  currentFundingContext,
  fundingStatus,
  requiredVotes,
  closingChip,
  computeOverBudgetMap,
  marginChip,
} from './governanceMeta';

describe('closingChip', () => {
  const DEADLINE_SEC = 1_700_000_000;
  const DEADLINE_MS = DEADLINE_SEC * 1000;

  test('returns null when the deadline is missing or malformed', () => {
    expect(closingChip({ votingDeadline: undefined, nowMs: DEADLINE_MS })).toBeNull();
    expect(closingChip({ votingDeadline: 0, nowMs: DEADLINE_MS })).toBeNull();
    expect(closingChip({ votingDeadline: 'soon', nowMs: DEADLINE_MS })).toBeNull();
    expect(closingChip({ votingDeadline: 'November 99th 2023, 10:13:20 pm', nowMs: DEADLINE_MS })).toBeNull();
  });

  test('returns null when the deadline has already passed', () => {
    expect(
      closingChip({
        votingDeadline: DEADLINE_SEC,
        nowMs: DEADLINE_MS + 1000,
      })
    ).toBeNull();
  });

  test('returns null when the window is wider than the "closing soon" tier', () => {
    const ahead = DEADLINE_MS - (CLOSING_SOON_SECONDS + 60) * 1000;
    expect(
      closingChip({ votingDeadline: DEADLINE_SEC, nowMs: ahead })
    ).toBeNull();
  });

  test('accepts the actual dashboard UTC string without treating proposal epochs as milliseconds', () => {
    const chip = closingChip({
      votingDeadline: 'November 14th 2023, 10:13:20 pm',
      nowMs: DEADLINE_MS - 3 * 86400 * 1000,
    });
    expect(chip.label).toBe('Selection in 3d');
    expect(chip.remainingSeconds).toBe(3 * 86400);
  });

  test.each(['2023-11-14T22:13:20Z', '2023-11-14T23:13:20+01:00'])(
    'preserves an explicit timezone: %s',
    (votingDeadline) => {
      const chip = closingChip({ votingDeadline, nowMs: DEADLINE_MS - 3 * 86400 * 1000 });
      expect(chip.label).toBe('Selection in 3d');
      expect(chip.remainingSeconds).toBe(3 * 86400);
    }
  );

  test('labels the "soon" tier when the window is under a week but not urgent', () => {
    const threeDays = 3 * 24 * 60 * 60;
    const now = DEADLINE_MS - threeDays * 1000;
    const chip = closingChip({ votingDeadline: DEADLINE_SEC, nowMs: now });
    expect(chip).not.toBeNull();
    expect(chip.kind).toBe('closing-soon');
    expect(chip.label).toBe('Selection in 3d');
    expect(chip.detail).toMatch(/not a deadline for submitting proposal votes/i);
    expect(chip.remainingSeconds).toBe(threeDays);
  });

  test('escalates to the "urgent" tier inside the 48h window', () => {
    const oneHour = 60 * 60;
    const now = DEADLINE_MS - oneHour * 1000;
    const chip = closingChip({ votingDeadline: DEADLINE_SEC, nowMs: now });
    expect(chip).not.toBeNull();
    expect(chip.kind).toBe('closing-urgent');
    expect(chip.label).toBe('Selection in 1h');
    expect(chip.detail).toMatch(/not a deadline for submitting proposal votes/i);
  });

  test('tier boundary: exactly CLOSING_URGENT_SECONDS away still reads as urgent', () => {
    const now = DEADLINE_MS - CLOSING_URGENT_SECONDS * 1000;
    const chip = closingChip({ votingDeadline: DEADLINE_SEC, nowMs: now });
    expect(chip.kind).toBe('closing-urgent');
  });

  test('tier boundary: one second past the urgent window reads as "soon"', () => {
    const now = DEADLINE_MS - (CLOSING_URGENT_SECONDS + 1) * 1000;
    const chip = closingChip({ votingDeadline: DEADLINE_SEC, nowMs: now });
    expect(chip.kind).toBe('closing-soon');
  });
});

describe('Core funding decisions', () => {
  const context = {
    height: 2395, nextSuperblock: 2400, observedAt: 1700000000,
    fundingThreshold: 210, minQuorum: 10, budget: 2_000_000,
    bestBlockHash: 'a'.repeat(64), chain: 'main',
  };
  const payout = context.observedAt + 750;
  function request(key, votes, amount, overrides = {}) {
    return {
      Key: key.repeat(64), ObectType: 1, AbsoluteYesCount: votes, payment_amount: amount,
      start_epoch: payout - 1, end_epoch: payout + 1, payment_address: 'recipient',
      fCachedValid: true, fBlockchainValidity: true, fCachedDelete: false,
      fCachedFunding: votes >= 210, ...overrides,
    };
  }
  const project = (proposals, overrides = {}) =>
    computeOverBudgetMap({ proposals, context: { ...context, ...overrides } });

  test.each([[209, false, 'margin-near'], [210, true, 'margin-thin'], [211, true, 'margin-thin']])(
    'Core reports %i net yes votes against a threshold of 210', (yes, funded, chip) => {
      const proposal = request('a', yes, '100', { fCachedFunding: funded });
      expect(fundingStatus(proposal)).toBe(funded);
      expect(marginChip({ proposal, context })?.kind).toBe(chip);
    }
  );

  test('the weighted roster and minimum quorum can differ from ten percent of enabled nodes', () => {
    const small = { ...context, fundingThreshold: 7 };
    expect(requiredVotes(small)).toBe(10);
    expect(marginChip({ proposal: request('c', 9, 90), context: small }).kind).toBe('margin-near');
    expect(fundingStatus({ AbsoluteYesCount: 999 })).toBeNull();
    expect(fundingStatus({ fCachedFunding: 'true' })).toBeNull();
    expect(fundingStatus({ fCachedFunding: true }, false)).toBeNull();
    expect(marginChip({ proposal: request('a', 300, 90), context })).toBeNull();
    expect(marginChip({ proposal: request('a', 210, 90, { fCachedFunding: false }), context })).toBeNull();
    expect(marginChip({ proposal: request('a', 210, 90), context: null })).toBeNull();
  });

  test('oversize requests never consume the budget of later proposals', () => {
    const rows = [request('c', 210, '300000'), request('b', 250, '800000'), request('a', 300, '1600000')];
    const result = project(rows);
    expect([...result.keys()]).toEqual(['b'.repeat(64)]);
    expect(result.get('b'.repeat(64))).toMatchObject({ kind: 'over-budget', label: 'Over budget' });
    expect(rows[0].Key).toBe('c'.repeat(64));
  });

  test('eligible ties use descending proposal hash, independent of payload hash and feed order', () => {
    const a = request('a', 210, '1200000', { Hash: 'f'.repeat(64) });
    const b = request('B', 210, '1200000', { Hash: '0'.repeat(64) });
    for (const rows of [[a, b], [b, a]]) expect([...project(rows).keys()]).toEqual([a.Key]);
  });

  test('110% ceiling rounds down in satoshis, subject to the maximum', () => {
    expect(candidateLimit('0.00000019')).toBe(20n);
    expect(candidateLimit(5_000_000)).toBe(500_000_000_000_000n);
    const exact = request('a', 210, '2200000.00000000');
    expect(project([exact]).size).toBe(0);
    expect(project([{ ...exact, payment_amount: '2200000.00000001' }]).size).toBe(1);
    expect(project([request('b', 220, '2199999.99999999'), request('a', 210, 1e-8)]).size).toBe(0);
    expect(project([request('b', 220, '2199999.99999999'), request('a', 210, '0.00000002')]).size).toBe(1);
  });

  test('window includes exactly two hours of grace on both sides, ignoring ineligible rows', () => {
    const target = request('a', 210, '2200000');
    const future = request('b', 230, '100', { start_epoch: payout + 7200, end_epoch: payout + 9000 });
    const expired = request('c', 240, '100', { start_epoch: payout - 9000, end_epoch: payout - 7200 });
    expect(project([target, future]).has(target.Key)).toBe(true);
    expect(project([target, expired]).has(target.Key)).toBe(true);
    expect(project([target, { ...future, start_epoch: payout + 7201 },
      { ...expired, end_epoch: payout - 7201 }, request('d', 209, '2000000'), { ObectType: 2 }]).size).toBe(0);
  });

  test('unverifiable candidates and budgets disable the projection instead of inventing headroom', () => {
    const p = request('a', 220, '2000');
    expect(computeOverBudgetMap()).toBeNull();
    expect(project([p, p])).toBeNull();
    expect(project([{ ...p, AbsoluteYesCount: 209, fCachedFunding: true }])).toBeNull();
    for (const invalid of [null, NaN, -1, 0, '1.000000001', '1e-8', '3 SYS', ' 50']) {
      expect(project([p], { budget: invalid })).toBeNull();
      expect(project([{ ...p, payment_amount: invalid }])).toBeNull();
    }
    for (const changes of [{ Key: 'abc' }, { fCachedValid: false }, { payment_address: null },
      { fCachedFunding: false }, { AbsoluteYesCount: '2000' }]) {
      expect(project([{ ...p, ...changes }])).toBeNull();
    }
    expect(project([p], { nextSuperblock: context.height })).toBeNull();
    expect(project([p], { minQuorum: null })).toBeNull();
  });

  test('only a recent same-chain snapshot can support a projection', () => {
    const now = context.observedAt * 1000;
    expect(currentFundingContext(context, now + 120000)).toEqual(context);
    expect(currentFundingContext(context, now + 120001)).toBeNull();
    expect(currentFundingContext(context, now - 30001)).toBeNull();
    expect(currentFundingContext({ ...context, chain: 'test' }, now)).toBeNull();
    expect(currentFundingContext({ ...context, bestBlockHash: 'invalid' }, now)).toBeNull();
  });
});


describe('tier constants are sane relative to each other', () => {
  // Guard against someone accidentally reordering the closing
  // tiers — urgent must be a tighter window than "soon".
  test('urgent window is a strict subset of the closing-soon window', () => {
    expect(CLOSING_URGENT_SECONDS).toBeLessThan(CLOSING_SOON_SECONDS);
  });
});
