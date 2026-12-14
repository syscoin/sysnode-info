import React, { act } from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import GuardianWatchCard from './GuardianWatchCard';
import { useAuth } from '../context/AuthContext';
import { authService } from '../lib/authService';
import { recoveryAlertsService as service } from '../lib/recoveryAlerts';

jest.mock('../context/AuthContext', () => ({ useAuth: jest.fn() }));

const user = { id: 7, email: 'test@example.test', emailVerified: true };
const address = '0x' + '12'.repeat(20);
const request = '0x' + '34'.repeat(32);
const txHash = '0x' + '56'.repeat(32);
const watch = {
  id: 2, label: 'Daily', account: address, status: 'active',
  lastBlock: 991, lastCheckedAt: Date.now(),
  latest: { kind: 'queued', observedAt: 1795000000, readyAt: 1795000300, request, txHash },
};
const list = { chainId: 5757, enabled: true, watches: [watch] };
const button = (name) => screen.getByRole('button', { name });
const enter = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

beforeEach(() => {
  window.history.replaceState({}, '', '/account#guardian-watch');
  useAuth.mockReturnValue({ user, handleAuthLost: jest.fn() });
  jest.spyOn(service, 'guardian').mockResolvedValue(list);
  jest.spyOn(service, 'watchGuardian').mockResolvedValue({ ok: true });
  jest.spyOn(service, 'disableGuardian').mockResolvedValue({ ok: true });
  jest.spyOn(authService, 'deriveStepUpAuthHash').mockResolvedValue('test-hash');
});
afterEach(() => jest.restoreAllMocks());

test('requires a verified session and hides disabled, empty monitors', async () => {
  useAuth.mockReturnValue({ user: null });
  const { rerender, container } = render(<GuardianWatchCard />);
  useAuth.mockReturnValue({ user: { ...user, emailVerified: false } });
  rerender(<GuardianWatchCard />);
  expect(service.guardian).not.toHaveBeenCalled();
  useAuth.mockReturnValue({ user });
  service.guardian.mockResolvedValue({ ...list, enabled: false, watches: [] });
  await act(async () => rerender(<GuardianWatchCard />));
  expect(service.guardian).toHaveBeenCalledTimes(1);
  expect(container).toBeEmptyDOMElement();
});

test('opt-in sends only the public account and label, then shows catch-up', async () => {
  service.guardian.mockResolvedValue({ ...list, watches: [] });
  service.watchGuardian.mockImplementation(async () => {
    service.guardian.mockResolvedValue({ ...list, watches: [{ ...watch, latest: null, status: 'catching_up' }] });
    return { ok: true };
  });
  window.history.replaceState({}, '', '/account');
  render(<GuardianWatchCard />);
  fireEvent.click(await screen.findByLabelText('Expand Guardian watch'));
  expect(screen.queryByText('Checking chain history')).toBeNull();
  expect(screen.getByText(/Pali works without Sysnode/)).toBeVisible();
  expect(screen.getByLabelText(/Deployed zkSYS/)).toHaveAccessibleDescription(/public address.*verified Sysnode email/);
  expect(screen.getByText(/links it to your verified Sysnode email/)).toBeVisible();
  expect(screen.getByText(/never asks for keys, signatures or fees/)).toBeVisible();
  expect(screen.getByText(/never sends payments or freezes/)).toBeVisible();
  enter(/Deployed zkSYS/, '0x' + '0'.repeat(40));
  fireEvent.click(button('Watch address'));
  expect(service.watchGuardian).not.toHaveBeenCalled();
  expect(screen.getByRole('alert')).toHaveTextContent(/public zkSYS address/);
  enter(/Deployed zkSYS/, ' ' + address + ' ');
  enter(/Label/, ' Daily ');
  fireEvent.click(button('Watch address'));
  expect(await screen.findByText('Checking chain history')).toBeVisible();
  expect(screen.getByText(/Watch saved/)).toBeVisible();
  expect(service.watchGuardian.mock.calls).toEqual([[user, address, 'Daily']]);
  expect(authService.deriveStepUpAuthHash).not.toHaveBeenCalled();
  expect(screen.getByLabelText(/Deployed zkSYS/)).toHaveValue('');
});

test('renders request and timing with separate units and never claims stale status is active', async () => {
  render(<GuardianWatchCard />);
  await screen.findByText('Monitoring active');
  expect(screen.getByText(/Block 991/)).toHaveTextContent(new Date(watch.lastCheckedAt).toUTCString().replace('GMT', 'UTC'));
  expect(screen.getByText('Earliest release Wed, 18 Nov 2026 11:11:40 UTC')).toBeVisible();
  expect(screen.getByText('Protected request queued')).toBeVisible();
  expect(screen.getByText(request)).toBeVisible();
  expect(screen.getByText(/Never approve an unknown request/)).toBeVisible();
  expect(screen.getByLabelText(/Deployed zkSYS/)).not.toBeVisible();
  fireEvent.click(screen.getByText('Watch another address'));
  expect(screen.getByLabelText(/Deployed zkSYS/)).toBeVisible();
  expect(screen.getByText(txHash)).toBeInTheDocument();
  service.guardian.mockRejectedValueOnce({ code: 'network_error' });
  fireEvent.click(button('Refresh watch status'));
  await screen.findByText('Monitoring delayed');
  expect(screen.queryByText('Monitoring active')).toBeNull();
  expect(button('Watch address')).toBeDisabled();
  service.guardian.mockResolvedValue({ ...list, watches: [{ ...watch, lastCheckedAt: Date.now() - 61000, latest: { kind: 'reorg', observedAt: 1795000500 } }] });
  fireEvent.click(button('Refresh watch status'));
  await screen.findByText(/Chain history changed/);
  expect(screen.getByText('Monitoring delayed')).toBeVisible();
  expect(screen.getByText(/Check current activity in Pali/)).toBeVisible();
  expect(screen.queryByText(request)).toBeNull();
});

test('disabled monitor with an existing watch still permits password and TOTP confirmation', async () => {
  service.guardian.mockResolvedValueOnce({ ...list, enabled: false }).mockRejectedValue({ code: 'network_error' });
  service.disableGuardian.mockRejectedValueOnce({ code: 'totp_required' });
  render(<GuardianWatchCard />);
  fireEvent.click(await screen.findByText('Disable watch…'));
  expect(screen.queryByText('Watch address')).toBeNull();
  expect(screen.queryByText('Monitoring active')).toBeNull();
  enter('Current Sysnode password', 'test-only');
  fireEvent.click(button('Disable watch'));
  await screen.findByLabelText('Authenticator code');
  expect(authService.deriveStepUpAuthHash).toHaveBeenCalledWith('test-only', user.email);
  enter('Authenticator code', '123456');
  fireEvent.click(button('Disable watch'));
  await waitFor(() => expect(service.guardian).toHaveBeenCalledTimes(2));
  expect(screen.queryByText('Guardian watch')).toBeNull();
  expect(service.disableGuardian.mock.calls).toEqual([
    [user, 2, { oldAuthHash: 'test-hash' }],
    [user, 2, { oldAuthHash: 'test-hash', code: '123456' }],
  ]);
  expect(screen.queryByText(address)).toBeNull();
});

test.each([
  ['network error', { code: 'network_error' }, []],
  ['invalid response', null, []],
  ['already removed', { status: 404, code: 'not_found' }, []],
  ['replacement watch', { status: 502 }, [{ ...watch, id: 3, label: 'New watch' }]],
])('reconciles an uncertain disable once (%s)', async (_, error, watches) => {
  service.guardian.mockResolvedValueOnce(list).mockResolvedValue({ ...list, watches });
  if (error) service.disableGuardian.mockRejectedValueOnce(error);
  else service.disableGuardian.mockResolvedValueOnce(null);
  render(<GuardianWatchCard />);
  fireEvent.click(await screen.findByText('Disable watch…'));
  enter('Current Sysnode password', 'test-only');
  fireEvent.click(button('Disable watch'));
  const removed = 'This address is no longer on your watch list.';
  expect(await screen.findByText(watches.length ? 'New watch' : removed)).toBeVisible();
  if (watches.length) expect(screen.queryByText(removed)).toBeNull();
  else expect(screen.queryByText(address)).toBeNull();
  expect(screen.queryByLabelText('Current Sysnode password')).toBeNull();
  expect(service.disableGuardian).toHaveBeenCalledTimes(1);
  expect(service.guardian).toHaveBeenCalledTimes(2);
});

test('a lost disable and failed status check require a refresh before another change', async () => {
  service.guardian.mockResolvedValueOnce(list).mockRejectedValueOnce({ code: 'network_error' })
    .mockResolvedValue({ ...list, watches: [] });
  service.disableGuardian.mockRejectedValueOnce({ code: 'network_error' });
  render(<GuardianWatchCard />);
  fireEvent.click(await screen.findByText('Disable watch…'));
  enter('Current Sysnode password', 'test-only');
  fireEvent.click(button('Disable watch'));
  await screen.findByText(/Watch status unavailable/);
  expect(screen.queryByLabelText('Current Sysnode password')).toBeNull();
  expect(button('Disable watch for ' + address)).toBeDisabled();
  expect(service.guardian).toHaveBeenCalledTimes(2);
  fireEvent.click(button('Refresh watch status'));
  await waitFor(() => expect(button('Watch address')).toBeEnabled());
  expect(screen.queryByText(address)).toBeNull();
  expect(service.guardian).toHaveBeenCalledTimes(3);
  expect(service.disableGuardian).toHaveBeenCalledTimes(1);
});

test('a new session clears pending step-up credentials before dispatch', async () => {
  let finish;
  authService.deriveStepUpAuthHash.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
  const { rerender } = render(<GuardianWatchCard />);
  fireEvent.click(await screen.findByText('Disable watch…'));
  enter('Current Sysnode password', 'test-only');
  fireEvent.click(button('Disable watch'));
  useAuth.mockReturnValue({ user: { ...user, id: 8 } });
  service.guardian.mockResolvedValue({ ...list, watches: [] });
  rerender(<GuardianWatchCard />);
  await act(async () => finish('test-hash'));
  expect(service.disableGuardian).not.toHaveBeenCalled();
  expect(screen.queryByText(address)).toBeNull();
  expect(screen.getByLabelText(/Deployed zkSYS/)).toHaveValue('');
});

test.each(['network_error', 'already_subscribed', 'invalid_response'])(
  'reconciles %s once without repeating enrollment',
  async code => {
    service.guardian.mockResolvedValueOnce({ ...list, watches: [] });
    if (code === 'invalid_response') service.watchGuardian.mockResolvedValueOnce(null);
    else service.watchGuardian.mockRejectedValueOnce({ code });
    render(<GuardianWatchCard />);
    await screen.findByLabelText(/Deployed zkSYS/);
    enter(/Deployed zkSYS/, address);
    fireEvent.click(button('Watch address'));
    expect(await screen.findByText('This address is on your watch list.')).toBeVisible();
    expect(screen.getByText(address)).toBeVisible();
    expect(service.watchGuardian).toHaveBeenCalledTimes(1);
    expect(service.guardian).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('alert')).toBeNull();
  },
);

test('a lost first enrollment and unavailable read leave a manual refresh', async () => {
  service.guardian.mockResolvedValueOnce({ ...list, watches: [] })
    .mockRejectedValueOnce({ code: 'network_error' });
  service.watchGuardian.mockRejectedValueOnce({ code: 'network_error' });
  render(<GuardianWatchCard />);
  await screen.findByLabelText(/Deployed zkSYS/);
  enter(/Deployed zkSYS/, address);
  fireEvent.click(button('Watch address'));
  await screen.findByText(/Watch status unavailable/);
  expect(button('Watch address')).toBeDisabled();
  fireEvent.click(button('Refresh watch status'));
  expect(await screen.findByText(address)).toBeVisible();
  expect(service.watchGuardian).toHaveBeenCalledTimes(1);
});

test('an uncertain enrollment cannot claim a different watch and keeps the entered address', async () => {
  const other = '0x' + '45'.repeat(20);
  service.guardian.mockResolvedValueOnce({ ...list, watches: [] });
  service.watchGuardian.mockRejectedValueOnce({ status: 502 });
  render(<GuardianWatchCard />);
  await screen.findByLabelText(/Deployed zkSYS/);
  enter(/Deployed zkSYS/, other);
  fireEvent.click(button('Watch address'));
  expect(await screen.findByText(address)).toBeVisible();
  expect(screen.queryByRole('status')).toBeNull();
  expect(screen.getByLabelText(/Deployed zkSYS/)).toBeVisible();
  expect(screen.getByLabelText(/Deployed zkSYS/)).toHaveValue(other);
  expect(button('Refresh watch status')).toBeEnabled();
  expect(service.watchGuardian).toHaveBeenCalledTimes(1);
});

test('a session change clears the form and reloads the authenticated account before any retry', async () => {
  const refresh = jest.fn().mockResolvedValue(null);
  const auth = { user, handleAuthLost: jest.fn(), refresh };
  useAuth.mockReturnValue(auth);
  service.watchGuardian.mockRejectedValueOnce({ code: 'session_changed' });
  const { rerender } = render(<GuardianWatchCard />);
  await screen.findByText(address);
  fireEvent.click(screen.getByText('Watch another address'));
  enter(/Deployed zkSYS/, address);
  fireEvent.click(button('Watch address'));
  await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
  expect(screen.queryByText(address)).toBeNull();
  expect(screen.queryByLabelText(/Deployed zkSYS/)).toBeNull();
  // A response with the same principal must not start an automatic conflict loop.
  useAuth.mockReturnValue({ ...auth, user: { ...user } });
  rerender(<GuardianWatchCard />);
  expect(service.watchGuardian).toHaveBeenCalledTimes(1);
  expect(service.guardian).toHaveBeenCalledTimes(1);
});

test.each(['different user', 'removed watch', 'replaced watch'])(
  'visibility refresh clears step-up credentials for a %s',
  async change => {
    const refresh = jest.fn().mockResolvedValue(null);
    useAuth.mockReturnValue({ user, handleAuthLost: jest.fn(), refresh });
    render(<GuardianWatchCard />);
    fireEvent.click(await screen.findByText('Disable watch…'));
    enter('Current Sysnode password', 'test-only');
    if (change === 'different user') service.guardian.mockRejectedValueOnce({ code: 'session_changed' });
    else service.guardian.mockResolvedValueOnce({ ...list, watches: change === 'removed watch'
      ? [] : [{ ...watch, account: '0x' + '45'.repeat(20) }] });
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    expect(screen.queryByLabelText('Current Sysnode password')).toBeNull();
    expect(screen.queryByText(address)).toBeNull();
    expect(refresh).toHaveBeenCalledTimes(change === 'different user' ? 1 : 0);
    expect(service.disableGuardian).not.toHaveBeenCalled();
  },
);

test('a wrong network cannot enable enrollment and session expiry is handled', async () => {
  const handleAuthLost = jest.fn();
  useAuth.mockReturnValue({ user, handleAuthLost });
  service.guardian.mockResolvedValueOnce({ ...list, chainId: 57057 });
  render(<GuardianWatchCard />);
  await screen.findByText(/Watch status unavailable/);
  expect(screen.queryByText('Watch address')).toBeNull();
  expect(screen.queryByText(address)).toBeNull();
  service.guardian.mockRejectedValueOnce({ code: 'unauthorized' });
  fireEvent.click(button('Refresh watch status'));
  await waitFor(() => expect(handleAuthLost).toHaveBeenCalled());
});

test('an older refresh cannot undo a disable or carry the password into another form', async () => {
  let oldRead;
  render(<GuardianWatchCard />);
  await screen.findByText('Monitoring active');
  service.guardian.mockImplementationOnce(() => new Promise((resolve) => { oldRead = resolve; }))
    .mockResolvedValue({ ...list, watches: [] });
  fireEvent.click(button('Refresh watch status'));
  fireEvent.click(button('Disable watch for ' + address));
  expect(screen.getByText('Stop watching this address?')).toHaveFocus();
  enter('Current Sysnode password', 'test-only');
  fireEvent.click(button('Disable watch'));
  await screen.findByText(/Watch disabled/);
  await act(async () => oldRead(list));
  expect(screen.queryByText('Monitoring active')).toBeNull();
  expect(screen.getByLabelText(/Deployed zkSYS/)).toHaveValue('');
  expect(screen.getByLabelText(/Label/)).toHaveValue('');
  expect(service.disableGuardian).toHaveBeenCalledTimes(1);
});

test.each([['approved', 'approved'], ['cancelled', 'canceled']])(
  'a protected policy request can be %s without a payment',
  async (kind, result) => {
    const latest = { ...watch.latest, kind, succeeded: true, readyAt: null };
    service.guardian.mockResolvedValue({ ...list, watches: [{ ...watch, latest }] });
    render(<GuardianWatchCard />);
    expect(await screen.findByText('Protected request ' + result)).toBeVisible();
    expect(screen.getByText(request)).toBeVisible();
  },
);

test('an approval survives a failed execution without implying funds moved', async () => {
  service.guardian.mockResolvedValue({ ...list, watches: [{ ...watch, latest: {
    ...watch.latest, kind: 'approved', succeeded: false, readyAt: null,
  } }] });
  render(<GuardianWatchCard />);
  await screen.findByText('Request approved, execution failed');
  expect(screen.queryByText('Protected request approved')).not.toBeInTheDocument();
});

test('proposal and freeze notices show only their observed UTC deadlines', async () => {
  const show = latest => service.guardian.mockResolvedValue({ ...list, watches: [{ ...watch, latest }] });
  show({ ...watch.latest, kind: 'recovery' });
  render(<GuardianWatchCard />);
  await screen.findByText('Recovery requested');
  expect(screen.getByText(/does not freeze spending/)).toBeVisible();
  expect(screen.getByText('Seen Wed, 18 Nov 2026 11:06:40 UTC')).toBeVisible();
  expect(screen.getByText(/Open Pali → Guardian/)).toBeVisible();
  expect(screen.getByText('Recovery window opens Wed, 18 Nov 2026 11:11:40 UTC')).toBeVisible();
  expect(screen.queryByText(/Window closes|must approve|Earliest/)).toBeNull();
  expect(button('Copy proposal hash ' + request)).toBeVisible();
  show({ ...watch.latest, kind: 'frozen', readyAt: null, freezeUntil: 1795604800 });
  fireEvent.click(button('Refresh watch status'));
  await screen.findByText('This freeze did not start recovery.');
  expect(screen.getByText('Scheduled end Wed, 25 Nov 2026 11:06:40 UTC')).toBeVisible();
  expect(button('Copy cleared request hash ' + request)).toBeVisible();
  expect(screen.queryByText(/Earliest/)).toBeNull();
  show({ kind: 'frozen', observedAt: watch.latest.observedAt });
  fireEvent.click(button('Refresh watch status'));
  await screen.findByText(/at enrollment/);
  expect(screen.queryByText(/Earliest|did not start/)).toBeNull();
  expect(screen.queryByText(request)).toBeNull();
});

test.each([
  [request, 'Recovery declined and guardian removed'],
  [null, 'Guardian removed'],
])('guardian removal with proposal %s', async (proposal, title) => {
  const latest = { ...watch.latest, kind: 'retired', request: proposal };
  service.guardian.mockResolvedValue({ ...list, watches: [{ ...watch, latest }] });
  render(<GuardianWatchCard />);
  await screen.findByText(title);
  expect(!!screen.queryByText('Proposal hash')).toBe(!!proposal);
  expect(screen.queryByText(/Earliest/)).toBeNull();
});

test.each([true, false])('recovery enrollment states spending key requirement %s', async required => {
  const latest = { ...watch.latest, kind: 'recovery', txHash: null, expiresAt: 1795000600,
    requireSpendingKey: required };
  service.guardian.mockResolvedValue({ ...list, watches: [{ ...watch, latest }] });
  render(<GuardianWatchCard />);
  await screen.findByText('Window closes Wed, 18 Nov 2026 11:16:40 UTC');
  expect(screen.getByText(required ? /must approve/ : /without a spending key/)).toBeVisible();
  expect(screen.queryByText(/Emergency freeze|consent/i)).toBeNull();
  service.guardian.mockResolvedValue({ ...list, watches: [{ ...watch, latest: {
    ...watch.latest, kind: 'recovered', approved: required,
  } }] });
  fireEvent.click(button('Refresh watch status'));
  await screen.findByText(required ? 'Recovery approved and completed' : 'Account recovered');
  expect(screen.queryByText(/Recovery window|Window closes/)).toBeNull();
});
