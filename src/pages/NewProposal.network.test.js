import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { act, fireEvent, render, screen } from '@testing-library/react';

jest.mock('../context/AuthContext', () => ({
  useAuth: () => ({ isAuthenticated: true, isBooting: false }),
}));
jest.mock('../lib/api', () => ({
  fetchNetworkStats: async () => ({
    stats: {
      superblock_stats: {
        superblock_next_epoch_sec: Math.floor(Date.now() / 1000) + 660,
      },
    },
  }),
}));

async function openPayment(network) {
  // Each build captures its cadence on import. Keep React and the router
  // shared with the renderer when reloading the wizard for another build.
  const previous = process.env.REACT_APP_NETWORK;
  const react = require('react');
  const router = require('react-router-dom');
  let Wizard;
  try {
    process.env.REACT_APP_NETWORK = network;
    jest.isolateModules(() => {
      jest.doMock('react', () => react);
      jest.doMock('react-router-dom', () => router);
      Wizard = require('./NewProposal').default;
    });
  } finally {
    if (previous === undefined) delete process.env.REACT_APP_NETWORK;
    else process.env.REACT_APP_NETWORK = previous;
  }
  await act(async () => {
    render(
      <MemoryRouter initialEntries={['/governance/new']}>
        <Wizard />
      </MemoryRouter>
    );
  });
  const fill = (key, value) =>
    fireEvent.change(screen.getByTestId('wizard-field-' + key), { target: { value } });
  fill('name', 'my-grant');
  fill('url', 'https://forum.syscoin.org/t/my-grant');
  fireEvent.click(screen.getByTestId('wizard-next'));
  fill('address', 'tsys1qexampleexampleexampleexampleexampleaaaa');
  fill('amount', '1000');
  fill('count', '2');
}

test('testnet presents the actual clamped margin and two distinct projected payouts', async () => {
  await openPayment('testnet');
  expect(screen.getByTestId('window-preview')).toHaveTextContent('29m');
  expect(screen.getByTestId('tight-voting-window-warning-paid')).toHaveTextContent('1 payment');
  expect(screen.queryByText(/per month|mainnet address/i)).not.toBeInTheDocument();
  fireEvent.click(screen.getByTestId('wizard-next'));
  expect(screen.getByTestId('review-count')).toHaveTextContent('2 payments');
  expect(screen.getByTestId('window-preview')).toHaveTextContent('29m');
  const schedule = screen.getByTestId('review-schedule');
  expect(schedule).toHaveTextContent('29m');
  const dates = Array.from(schedule.querySelectorAll('.proposal-wizard__schedule-date'),
    (element) => element.textContent);
  expect(dates).toHaveLength(2);
  expect(dates[0]).toMatch(/\d{2}:\d{2} UTC/);
  expect(dates[0]).not.toEqual(dates[1]);
  expect(screen.getByTestId('wizard-prepare')).toBeEnabled();
});

test('regtest explains an unavailable window on both steps and cannot prepare', async () => {
  await openPayment('regtest');
  const checkReason = () => {
    expect(screen.getByTestId('window-unavailable')).toHaveTextContent(/25m.*too short/);
    expect(screen.queryByTestId('tight-voting-window-warning')).not.toBeInTheDocument();
    expect(screen.queryByText(/Enter a valid duration/)).not.toBeInTheDocument();
  };
  checkReason();
  fireEvent.click(screen.getByTestId('wizard-next'));
  checkReason();
  expect(screen.queryByTestId('review-schedule')).not.toBeInTheDocument();
  expect(screen.getByTestId('wizard-prepare')).toBeDisabled();
});
