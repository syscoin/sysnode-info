import { getProposalDurationMonths, parseUtcDateValue } from './formatters';
import { SUPERBLOCK_FUDGE_SEC } from './governanceWindow';
import { getNetworkParams } from './networkParams';
import { sysToSatsString } from './proposalForm';

// Core weights the ready roster and applies a minimum quorum. An enabled
// node count cannot tell us whether this proposal met the funding threshold.
export function fundingStatus(proposal, fresh = true, threshold = null) {
  if (!fresh || typeof proposal?.fCachedFunding !== 'boolean') return null;
  // Votes can propagate before Core refreshes its cache, even at a stable
  // tip. Neither side of that disagreement is a current funding decision.
  if (threshold !== null) {
    const votes = proposal.AbsoluteYesCount;
    if (!Number.isSafeInteger(votes) || proposal.fCachedFunding !== (votes >= threshold)) return null;
  }
  return proposal.fCachedFunding;
}

export function requiredVotes(context) {
  if (!context) return null;
  const { fundingThreshold, minQuorum } = context;
  if (!Number.isSafeInteger(fundingThreshold) || fundingThreshold < 0 ||
      !Number.isSafeInteger(minQuorum) || minQuorum < 1) return null;
  return Math.max(fundingThreshold, minQuorum);
}

const CORE_CHAIN = { mainnet: 'main', testnet: 'test', regtest: 'regtest' };
export const FUNDING_MAX_AGE_MS = 120_000;

export function currentFundingContext(context, nowMs) {
  if (!context || !Number.isFinite(nowMs) ||
      CORE_CHAIN[getNetworkParams().id] !== context.chain ||
      typeof context.bestBlockHash !== 'string' || !/^[a-f0-9]{64}$/i.test(context.bestBlockHash) ||
      !Number.isSafeInteger(context.observedAt)) return null;
  const age = nowMs - context.observedAt * 1000;
  if (age < -30_000 || age > FUNDING_MAX_AGE_MS) return null;
  return context;
}

export function formatProposalDuration(start, end) {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end <= start) return 'Unavailable';
  if (getNetworkParams().id === 'mainnet') {
    const months = getProposalDurationMonths(start, end);
    return months + (months === 1 ? ' month' : ' months');
  }
  // The feed carries a padded time window. Only the submission record
  // knows how many payments the author requested.
  let remaining = end - start;
  const parts = [];
  for (const [unit, seconds] of [['d', 86400], ['h', 3600], ['m', 60], ['s', 1]]) {
    const count = Math.floor(remaining / seconds);
    if (count) parts.push(String(count) + unit);
    remaining %= seconds;
  }
  return parts.join(' ');
}

// Preserve the existing tier names/API. They now describe approaching
// payout selection, not a deadline after which proposal votes are invalid.
export const CLOSING_URGENT_SECONDS = 2 * 24 * 60 * 60;
export const CLOSING_SOON_SECONDS = 7 * 24 * 60 * 60;

function toSeconds(value) {
  const n = Number(value);
  if (Number.isFinite(n)) return n;
  const date = typeof value === 'string' ? parseUtcDateValue(value) : null;
  return date ? Math.floor(date.getTime() / 1000) : 0;
}

// Format a positive number of seconds as a human phrase like
// "3h", "2d", "1m". Kept purposely terse because chip real estate
// is scarce; the full tooltip copy does the polite phrasing.
function formatCountdown(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return '0m';
  if (seconds < 60) return `${Math.max(1, Math.round(seconds))}s`;
  if (seconds < 60 * 60) return `${Math.round(seconds / 60)}m`;
  if (seconds < 24 * 60 * 60) return `${Math.round(seconds / 3600)}h`;
  return `${Math.round(seconds / 86400)}d`;
}

// Preserve the public closingChip/votingDeadline names for existing callers.
// The timestamp estimates when next-superblock payout-trigger selection can
// begin, not a hard deadline for submitting proposal votes. Returns null when:
//   * the selection estimate isn't known yet (superblock stats still
//     loading);
//   * selection may already have started — no countdown is appropriate;
//   * the window is wider than CLOSING_SOON_SECONDS — the row
//     doesn't need an urgency label.
//
// Core may retain and accept proposal votes across multiple superblocks.
// Starting trigger selection does not itself close the proposal's vote window.
export function closingChip({ votingDeadline, nowMs } = {}) {
  const deadlineSec = toSeconds(votingDeadline);
  if (deadlineSec <= 0) return null;
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const remainingSec = deadlineSec - Math.floor(now / 1000);
  if (remainingSec <= 0) return null;
  if (remainingSec > CLOSING_SOON_SECONDS) return null;
  const urgent = remainingSec <= CLOSING_URGENT_SECONDS;
  return {
    kind: urgent ? 'closing-urgent' : 'closing-soon',
    label: `Selection in ${formatCountdown(remainingSec)}`,
    detail: urgent
      ? 'Estimated payout-trigger selection may begin soon. This is not a deadline for submitting proposal votes.'
      : 'Estimated payout-trigger selection may begin within a week. This is not a deadline for submitting proposal votes.',
    remainingSeconds: remainingSec,
  };
}

export function candidateLimit(budget) {
  const sats = amountInSats(budget);
  if (sats === null) return null;
  const ceiling = (sats * 110n) / 100n;
  const cap = 5_000_000n * 100_000_000n;
  return ceiling < cap ? ceiling : cap;
}

function amountInSats(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    // Tiny decimal RPC amounts can render in exponential notation in JS.
    const decimal = value.toFixed(8);
    if (Number(decimal) !== value) return null;
    value = decimal;
  }
  if (typeof value !== 'string' || value.length > 20 || value.trim() !== value) return null;
  const units = sysToSatsString(value);
  return units === null || units === '0' ? null : BigInt(units);
}

// null means that the feed cannot support a projection. An empty map means
// there were no over-budget candidates. Neither outcome promises a payout.
export function computeOverBudgetMap({ proposals, context } = {}) {
  const threshold = requiredVotes(context);
  const limit = candidateLimit(context?.budget);
  if (!Array.isArray(proposals) || threshold === null || limit === null) return null;
  const { height, nextSuperblock, observedAt } = context;
  if (!Number.isSafeInteger(height) || height < 0 ||
      !Number.isSafeInteger(nextSuperblock) || nextSuperblock <= height ||
      !Number.isSafeInteger(observedAt)) return null;
  // Core projects 150 seconds per remaining block even when observed spacing differs.
  const payout = observedAt + (nextSuperblock - height) * 150;
  if (!Number.isSafeInteger(payout)) return null;

  const candidates = [];
  const seen = new Set();
  for (const p of proposals) {
    if (p?.ObectType !== 1) continue;
    const { start_epoch: start, end_epoch: end, AbsoluteYesCount: yes } = p;
    if (!Number.isSafeInteger(yes)) return null;
    if (yes < threshold && p.fCachedFunding !== true) continue;
    if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(end) || end <= start) return null;
    if (payout < start - SUPERBLOCK_FUDGE_SEC || payout > end + SUPERBLOCK_FUDGE_SEC) continue;
    // Only Core-validated proposals establish a usable destination.
    if (fundingStatus(p, true, threshold) !== true || p.fBlockchainValidity !== true ||
        p.fCachedValid !== true || p.fCachedDelete !== false ||
        typeof p.payment_address !== 'string' || !p.payment_address.trim() ||
        typeof p.Key !== 'string' || !/^[a-f0-9]{64}$/i.test(p.Key)) return null;
    const key = p.Key.toLowerCase();
    const amount = amountInSats(p.payment_amount);
    if (amount === null || seen.has(key)) return null;
    seen.add(key);
    candidates.push({ key, yes, amount });
  }

  // The gobject_list map key is GetHash(). Its Hash field is GetDataHash().
  candidates.sort((a, b) => b.yes - a.yes || (a.key > b.key ? -1 : 1));
  const out = new Map();
  let remaining = limit;
  for (const { key, amount } of candidates) {
    if (amount > remaining) {
      out.set(key, {
        kind: 'over-budget',
        label: 'Over budget',
        detail: 'This request exceeds the remaining projected budget. Smaller requests can still fit.',
      });
    } else {
      remaining -= amount;
    }
  }
  return out;
}

export function marginChip({ proposal, context } = {}) {
  const threshold = requiredVotes(context);
  const passing = fundingStatus(proposal, true, threshold);
  if (passing === null || threshold === null) return null;
  const votes = proposal.AbsoluteYesCount;
  const distance = Math.abs(votes - threshold);
  // Keep the historical proximity band of roughly 1.5% of the voting
  // roster, measured against the effective threshold in whole votes.
  if (distance > Math.max(1, Math.floor(threshold * 0.15))) return null;
  return {
    kind: passing ? 'margin-thin' : 'margin-near',
    label: passing ? 'Slim margin' : 'Close to passing',
    detail: votes + ' net yes votes. Core requires at least ' + threshold + ' for funding consideration.',
  };
}
