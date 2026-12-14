import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

import { useAuth } from '../context/AuthContext';
import { authService } from '../lib/authService';
import { ADDRESS, recoveryAlertsService as service } from '../lib/recoveryAlerts';
import { AccountAddress, errorText, monitoringCopy } from './RecoveryAlertsCard';
import PasswordInput from './PasswordInput';

const EVENTS = {
  policy: 'Guardian policy changed',
  queued: 'Protected request queued',
  approved: 'Protected request approved',
  cancelled: 'Protected request canceled',
  frozen: 'Emergency freeze observed',
  recovery: 'Recovery requested',
  recovered: 'Account recovered',
  retired: 'Guardian removed',
  reorg: 'Chain history changed. Recheck this account in Pali.',
};

const ERRORS = {
  unsupported_account: 'Use a deployed Pali Guardian account on zkSYS (5757).',
  already_subscribed: 'You already watch this address.',
  subscription_limit: 'Remove an existing watch before adding another.',
};

function focusAction(node) {
  node?.focus({ preventScroll: true });
  node?.scrollIntoView?.({ block: 'nearest', behavior: 'instant' });
}

function revealWatch(node) {
  if (node && window.location.hash === '#guardian-watch')
    node.scrollIntoView?.({ block: 'start', behavior: 'instant' });
}

const utc = milliseconds => new Date(milliseconds).toUTCString().replace('GMT', 'UTC');

function LastEvent({ event }) {
  if (!event) return <p className="recovery-note">No events recorded yet. Check spending and recovery in Pali.</p>;
  const { kind, readyAt, freezeUntil, expiresAt, requireSpendingKey } = event;
  const recovery = ['recovery', 'recovered', 'retired'].includes(kind);
  const hash = kind === 'frozen' ? 'Cleared request hash' : recovery ? 'Proposal hash' : 'Request hash';
  const title = kind === 'retired' && event.request ? 'Recovery declined and guardian removed' :
    kind === 'recovered' && event.approved ? 'Recovery approved and completed' : EVENTS[kind];
  return (
    <div className="recovery-operation">
      <strong aria-live="polite">{kind === 'approved' && event.succeeded === false
        ? 'Request approved, execution failed' : title || 'Guardian activity'}</strong>
      <span>Seen {utc(event.observedAt * 1000)}</span>
      {kind === 'frozen' && <>
        <span>{event.txHash ? 'This freeze did not start recovery.' : 'Spending was frozen at enrollment.'}</span>
        {freezeUntil > 0 && <span>Scheduled end {utc(freezeUntil * 1000)}</span>}
        <span>An emergency freeze lasts up to seven days and does not renew automatically.</span>
      </>}
      {kind === 'approved' && <span>Check the final outcome in Pali.</span>}
      {kind === 'recovery' && <>
        <span>A recovery request alone does not freeze spending or cancel a payment.</span>
        {readyAt > 0 && <span>Recovery window opens {utc(readyAt * 1000)}</span>}
        {expiresAt > 0 && <span>Window closes {utc(expiresAt * 1000)}</span>}
        {requireSpendingKey != null && <span>{requireSpendingKey
          ? 'One spending key must approve during the window to complete recovery.'
          : 'The guardian can complete recovery during the window without a spending key.'}</span>}
      </>}
      {(recovery || kind === 'frozen') && <span>Open Pali → Guardian to check the current recovery request and available actions.</span>}
      {kind === 'queued' && readyAt > 0 && <span>Earliest release {utc(readyAt * 1000)}</span>}
      {kind === 'queued' && <span>Compare the hash in Pali. Never approve an unknown request.</span>}
      {event.request && (
        <>
          <span>{hash}</span>
          <AccountAddress address={event.request} label={hash.toLowerCase()} />
        </>
      )}
      {event.txHash && (
        <details className="recovery-link-details">
          <summary>Transaction hash</summary>
          <AccountAddress address={event.txHash} label="transaction hash" />
        </details>
      )}
    </div>
  );
}

export default function GuardianWatchCard() {
  const { user, handleAuthLost, refresh } = useAuth();
  if (user?.id == null || !user.emailVerified) return null;
  return (
    <Watch key={user.id + ':' + user.email} user={user} handleAuthLost={handleAuthLost} refreshAuth={refresh} />
  );
}

function Watch({ user, handleAuthLost, refreshAuth }) {
  const [open, setOpen] = useState(() => window.location.hash === '#guardian-watch');
  const [data, setData] = useState(null);
  const [stale, setStale] = useState(false);
  const [removing, setRemoving] = useState(null);
  const [needCode, setNeedCode] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const generation = useRef(0);
  const busy = useRef(false);

  const sessionChanged = useCallback((err) => {
    if (!['session_changed', 'email_not_verified', 'unauthorized'].includes(err.code)) return false;
    select(null);
    setData(null);
    setStale(true);
    // Refresh replaces the account or clears it on failure. Never retry a write.
    if (err.code === 'unauthorized') handleAuthLost();
    else refreshAuth().catch(() => {});
    return true;
  }, [handleAuthLost, refreshAuth]);

  const { id, email } = user;
  const read = useCallback(async (request) => {
    try {
      const next = await service.guardian({ id, email });
      if (request !== generation.current) return;
      if (next?.chainId !== 5757 || typeof next.enabled !== 'boolean' ||
          !Array.isArray(next.watches)) throw new Error('invalid_response');
      setData(next);
      setStale(false);
      return next;
    } catch (err) {
      if (request !== generation.current || sessionChanged(err)) return;
      setStale(true);
    }
  }, [sessionChanged, id, email]);

  const load = useCallback(() => {
    if (!busy.current) return read(++generation.current);
  }, [read]);

  useEffect(() => {
    load();
    return () => { generation.current += 1; };
  }, [load]);

  useEffect(() => {
    if (!open) return;
    const refresh = () => { if (!document.hidden) load(); };
    const timer = data?.watches.length ? setInterval(refresh, 30000) : null;
    document.addEventListener('visibilitychange', refresh);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [open, data?.watches.length, load]);

  useLayoutEffect(() => {
    if (removing && (stale || !data?.watches.some(w => w.id === removing.id && w.account === removing.account)))
      select(null);
  }, [data, removing, stale]);

  function select(watch) {
    setRemoving(watch);
    setNotice('');
    setError('');
    setNeedCode(false);
  }

  async function submit(event) {
    event.preventDefault();
    if (busy.current || stale || (!removing && !data?.enabled)) return;
    const form = event.currentTarget;
    const values = new FormData(form);
    // A status request started before this edit must never undo its acknowledgment.
    const request = ++generation.current;
    busy.current = true;
    setSaving(true);
    setError('');
    setNotice('');
    let account;
    try {
      let result;
      if (removing) {
        const oldAuthHash = await authService.deriveStepUpAuthHash(
          values.get('password'), user.email
        );
        if (request !== generation.current) return;
        const code = values.get('code');
        account = removing.account;
        result = await service.disableGuardian(user, removing.id, {
          oldAuthHash, ...(code ? { code } : {}),
        });
      } else {
        account = values.get('account').trim();
        if (!ADDRESS.test(account) || /^0x0+$/.test(account))
          return setError('Enter a public zkSYS address beginning with 0x and 40 hex digits.');
        result = await service.watchGuardian(user, account, values.get('label').trim());
      }
      if (request !== generation.current) return;
      if (result?.ok !== true) throw new Error('invalid_response');
      if (removing) {
        setData((prev) => ({
          ...prev, watches: prev.watches.filter((w) => w.id !== removing.id),
        }));
        setRemoving(null);
        setNotice('Watch disabled. Your wallet settings are unchanged.');
      } else {
        form.reset();
        setNotice('Watch saved.');
      }
    } catch (err) {
      if (request !== generation.current || sessionChanged(err)) return;
      // A failed response may still have committed. Reconcile once without a second POST.
      if (account && (err.code === (removing ? 'not_found' : 'already_subscribed') || err.code === 'network_error' ||
          err.message === 'invalid_response' || err.status === 408 || err.status >= 500)) {
        const next = await read(request);
        if (!next) return;
        const watched = next.watches.some(w => w.account?.toLowerCase() === account.toLowerCase());
        if (removing && !watched) {
          setRemoving(null);
          setNotice('This address is no longer on your watch list.');
          return;
        }
        if (!removing && watched) {
          form.reset();
          setNotice('This address is on your watch list.');
          return;
        }
      }
      if (err.code === 'totp_required') setNeedCode(true);
      setError(ERRORS[err.code] || errorText(err));
      return;
    } finally {
      busy.current = false;
      if (request === generation.current) setSaving(false);
    }
    await load();
  }

  if (!data ? !stale : !data.enabled && !data.watches.length) return null;
  return (
    <section id="guardian-watch" ref={revealWatch} className="auth-card auth-card--info recovery-alerts"
      aria-labelledby="guardian-watch-title">
      <div className="auth-card__header">
        <div className="auth-card__header-text">
          <h2 id="guardian-watch-title" className="auth-card__title">
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M12 2 3 6v6q0 6 9 10 9-4 9-10V6Z M8 12l3 3 5-6" />
            </svg>
            Guardian watch
          </h2>
          <p className="auth-card__hint">Optional email alerts for zkSYS (5757). Pali works without Sysnode.</p>
        </div>
        <button type="button" className="auth-card__disclosure-toggle"
          aria-expanded={open} aria-controls={open ? 'guardian-watch-body' : undefined}
          aria-label={open ? 'Collapse Guardian watch' : 'Expand Guardian watch'}
          disabled={saving} onClick={() => {
            select(null);
            if (!open) load();
            setOpen(!open);
          }}>
          <span className="auth-card__chevron" aria-hidden="true">▸</span>
        </button>
      </div>
      {open && (
        <div id="guardian-watch-body" className="auth-card__body">
          {stale && <p className="auth-alert auth-alert--warning" role="alert">Watch status unavailable. Refresh before making changes. Check your account in Pali.</p>}
          {data && !stale && !data.enabled && <p className="recovery-note">Monitoring is paused. You can still disable a watch.</p>}
          {notice && <p className="auth-alert auth-alert--success" role="status">{notice}</p>}
          {(stale || error || data?.watches.length > 0) && <button type="button" className="auth-linklike recovery-refresh"
            disabled={saving} onClick={load}>Refresh watch status</button>}
          {data?.watches.map((watch) => {
            const delayed = stale || !data.enabled || (watch.status === 'active' &&
              (!Number.isFinite(watch.lastCheckedAt) || Date.now() - watch.lastCheckedAt > 60000));
            const status = monitoringCopy(delayed ? 'degraded' : watch.status);
            return (
              <article key={watch.id} className="recovery-subscription">
                <div className="recovery-subscription__heading">
                  <h3>{watch.label || 'zkSYS account'}</h3>
                  <span aria-live="polite" className={`status-chip ${status.tone}`}>{status.title}</span>
                </div>
                <AccountAddress address={watch.account} />
                <p className="recovery-note">
                  {watch.lastCheckedAt ? `Last checked ${utc(watch.lastCheckedAt)}` : 'Not yet checked'}
                  {watch.lastBlock != null && ` · Block ${watch.lastBlock}`}
                </p>
                {status.tone === 'is-warning' && !stale && (
                  <p className="recovery-note">Alerts may be delayed. Check current activity in Pali.</p>
                )}
                <LastEvent key={watch.latest?.txHash} event={watch.latest} />
                <button type="button" className="auth-linklike recovery-disable"
                  disabled={saving || stale} onClick={() => select(watch)} aria-label={`Disable watch for ${watch.account}`}>Disable watch…</button>
              </article>
            );
          })}
          {error && <div role="alert" className="auth-alert auth-alert--error recovery-feedback"
            ref={focusAction} tabIndex={-1}>{error}</div>}
          {removing ? (
            <form key={removing.id} className="recovery-remove" onSubmit={submit}>
              <h3 className="recovery-focus-target" tabIndex={-1} ref={focusAction}>Stop watching this address?</h3>
              <AccountAddress address={removing.account} />
              <p className="recovery-note">Disabling alerts does not cancel pending wallet activity.</p>
              <div className="auth-field">
                <label className="auth-label" htmlFor="guardian-password">Current Sysnode password</label>
                <PasswordInput id="guardian-password" name="password" className="auth-input"
                  autoComplete="current-password" required disabled={saving} />
              </div>
              {(user.totpEnabled || needCode) && (
                <div className="auth-field">
                  <label className="auth-label" htmlFor="guardian-code">Authenticator code</label>
                  <input className="auth-input" id="guardian-code" name="code"
                    inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}"
                    maxLength={6} required disabled={saving} />
                </div>
              )}
              <div className="recovery-actions">
                <button type="submit" className="button button--primary" disabled={saving}>Disable watch</button>
                <button type="button" className="button button--ghost" disabled={saving}
                  onClick={() => select(null)}>Keep watching</button>
              </div>
            </form>
          ) : data?.enabled && (
            <details className="recovery-link-details" open={!data.watches.length || !!error}>
              <summary hidden={!data.watches.length}>Watch another address</summary>
              <form className="recovery-enroll" onSubmit={submit}>
                <p id="guardian-privacy" className="auth-card__hint">
                  Watching a public address links it to your verified Sysnode email,{' '}
                  <strong className="recovery-email">{user.email}</strong>.
                </p>
                <p className="recovery-note">
                  Guardian watch never asks for keys, signatures or fees. It never sends payments or freezes your account.
                  Manage spending and recovery in Pali.
                </p>
                <div className="auth-field">
                  <label className="auth-label" htmlFor="guardian-address">Deployed zkSYS account address</label>
                  <input className="auth-input" id="guardian-address" name="account"
                    aria-describedby="guardian-privacy" spellCheck={false} autoCapitalize="none" autoCorrect="off"
                    autoComplete="off" placeholder="0x…" required disabled={saving} />
                </div>
                <div className="auth-field">
                  <label className="auth-label" htmlFor="guardian-label">Label (optional)</label>
                  <input className="auth-input" id="guardian-label" name="label"
                    maxLength={64} disabled={saving} />
                </div>
                <button type="submit" className="button button--primary"
                  disabled={saving || stale}>Watch address</button>
              </form>
            </details>
          )}
        </div>
      )}
    </section>
  );
}
