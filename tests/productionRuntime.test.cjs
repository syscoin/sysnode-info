'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');
const test = require('node:test');
const vm = require('node:vm');

for (const projectId of [null, 'bad.example', 'ab'.repeat(16)]) test(`production runtime only enables validated WalletConnect configuration (${projectId === null ? 'off' : projectId.length})`, async () => {
  const root = path.resolve(__dirname, '..');
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'sysnode-static-runtime-'));
  fs.mkdirSync(path.join(fixture, 'build'));
  fs.writeFileSync(path.join(fixture, 'build/index.html'), '<!doctype html><title>Static runtime fixture</title>');
  fs.writeFileSync(path.join(fixture, 'build/asset.txt'), 'fixture asset');
  const actualRequire = createRequire(path.join(root, 'server.js'));
  const actualExpress = actualRequire('express');
  let app;
  let server;
  const express = Object.assign(() => {
    app = actualExpress();
    const listen = app.listen;
    // Only the listening address is test-specific; execute the unchanged
    // production middleware/routes against real Express and HTTP requests.
    app.listen = (port, callback) => {
      server = listen.call(app, port, '127.0.0.1', callback);
      return server;
    };
    return app;
  }, actualExpress);
  try {
    vm.runInNewContext(fs.readFileSync(path.join(root, 'server.js'), 'utf8'), {
      require: (name) => name === 'express' ? express : actualRequire(name),
      __dirname: fixture,
      process: { env: { PORT: '0', ...(projectId && { SYSNODE_WALLET_CONNECT_PROJECT_ID: projectId }) } },
      console: { log() {} },
    }, { filename: 'server.js' });
    await once(server, 'listening');
    assert.equal(app.get('trust proxy'), false);
    const origin = `http://127.0.0.1:${server.address().port}`;
    const response = await fetch(`${origin}/nodes`, {
      headers: { 'X-Forwarded-For': '203.0.113.7', 'X-Forwarded-Host': 'attacker.example' },
    });
    assert.equal(response.status, 200);
    assert.match(await response.text(), /Static runtime fixture/);
    const csp = response.headers.get('content-security-policy');
    assert.match(csp, /script-src 'self' 'wasm-unsafe-eval'(;|$)/);
    const enabled = projectId?.length === 32;
    if (enabled) {
      assert.match(csp, /connect-src 'self' wss:\/\/relay\.walletconnect\.org https:\/\/relay\.walletconnect\.org/);
      assert.match(csp, /frame-src https:\/\/verify\.walletconnect\.org https:\/\/verify\.walletconnect\.com/);
      assert.doesNotMatch(csp, /connect-src[^;]*\*/);
    } else assert.match(csp, /connect-src 'self'(;|$)/);
    const config = await fetch(`${origin}/sentry-wallet-config.json`);
    assert.equal(config.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await config.json(), { walletConnectProjectId: enabled ? projectId : null });
    assert.equal(response.headers.get('x-frame-options'), 'DENY');
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(response.headers.get('x-powered-by'), null);
    assert.equal(response.headers.get('set-cookie'), null);
    const asset = await fetch(`${origin}/asset.txt`);
    assert.equal(asset.status, 200);
    assert.equal(await asset.text(), 'fixture asset');
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});

test('proxy-addr does not treat an IPv4-mapped short subnet as every IPv4 address', () => {
  const trust = require('proxy-addr').compile('::ffff:10.0.0.0/8');
  assert.equal(trust('203.0.113.7'), false);
});

test('form-data escapes control characters in multipart field names', () => {
  const FormData = require('form-data');
  const form = new FormData();
  form.append('email"\r\nX-QA-Injected: yes\r\nfield="', 'test@example.invalid');
  const body = form.getBuffer().toString('utf8');
  assert.equal(body.includes('\r\nX-QA-Injected:'), false);
  assert.match(body, /%0D%0A/);
});

test('axios ignores an inherited parseReviver when decoding JSON responses', async () => {
  const axios = require('axios');
  const client = axios.create({
    adapter: async (config) => ({ data: '{"verified":true}', status: 200, statusText: 'OK', headers: {}, config }),
  });
  const previous = Object.getOwnPropertyDescriptor(Object.prototype, 'parseReviver');
  try {
    Object.defineProperty(Object.prototype, 'parseReviver', {
      configurable: true,
      value: (key, value) => key === 'verified' ? false : value,
    });
    const response = await client.get('/auth/me');
    assert.deepEqual(response.data, { verified: true });
  } finally {
    if (previous) Object.defineProperty(Object.prototype, 'parseReviver', previous);
    else delete Object.prototype.parseReviver;
  }
});

for (const arrayHeaders of [true, false]) {
  test(`redirects strip credential headers across origins (${arrayHeaders ? 'array' : 'metacharacter'} headers)`, async () => {
    const http = require('node:http');
    const follow = require('follow-redirects').http;
    const target = http.createServer((req, res) => {
      req.resume();
      res.end(JSON.stringify(req.headers));
    });
    const source = http.createServer((req, res) => {
      req.resume();
      res.writeHead(302, { Location: `http://127.0.0.1:${target.address().port}/capture` });
      res.end();
    });
    try {
      target.listen(0, '127.0.0.1');
      await once(target, 'listening');
      source.listen(0, '127.0.0.1');
      await once(source, 'listening');
      const headerObject = {
        Authorization: 'synthetic-authorization',
        Cookie: 'synthetic-session',
        'Proxy-Authorization': 'synthetic-proxy',
        'X-Api^Key': 'synthetic-custom-one',
        'X-Token|Secret': 'synthetic-custom-two',
        'X-Public': 'harmless',
      };
      const headers = arrayHeaders ? Object.entries(headerObject).flat() : headerObject;
      const received = await new Promise((resolve, reject) => {
        const req = follow.request({
          hostname: '127.0.0.1', port: source.address().port, path: '/', headers,
          sensitiveHeaders: ['X-Api^Key', 'X-Token|Secret'],
        }, (res) => {
          const chunks = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('end', () => {
            try { resolve(JSON.parse(Buffer.concat(chunks).toString())); } catch (error) { reject(error); }
          });
          res.on('error', reject);
        });
        req.on('error', reject);
        req.end();
      });
      assert.equal(received.authorization, undefined);
      assert.equal(received.cookie, undefined);
      assert.equal(received['proxy-authorization'], undefined);
      assert.equal(received['x-api^key'], undefined);
      assert.equal(received['x-token|secret'], undefined);
      assert.equal(received['x-public'], 'harmless');
    } finally {
      await Promise.all([source, target].map((server) => new Promise((resolve) => server.close(resolve))));
    }
  });
}

// CRA replaces process.env during bundling. Browsers have no Node process global.
for (const [network, cycleBlocks, maturityBlocks] of [
  ['mainnet', 17520, 1728], ['testnet', 60, 20], ['regtest', 10, 5],
]) test('browser build uses the ' + network + ' governance window', async t => {
  const webpack = require('webpack');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sysnode-window-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const entry = path.join(dir, 'window.js');
  const lib = path.resolve(__dirname, '../src/lib');
  fs.writeFileSync(entry, [
    'import { getNetworkParams } from ' + JSON.stringify(path.join(lib, 'networkParams.js')) + ';',
    'import { SUPERBLOCK_CYCLE_SEC, SUPERBLOCK_MATURITY_WINDOW_SEC } from ' +
      JSON.stringify(path.join(lib, 'governanceWindow.js')) + ';',
    'globalThis.windowSeconds = [getNetworkParams().id, SUPERBLOCK_CYCLE_SEC, SUPERBLOCK_MATURITY_WINDOW_SEC];',
  ].join('\n'));
  const stats = await new Promise((resolve, reject) => webpack({
    mode: 'production',
    target: 'web',
    devtool: false,
    entry,
    output: { path: dir, filename: 'browser.js' },
    plugins: [new webpack.DefinePlugin({ 'process.env': {
      NODE_ENV: JSON.stringify('production'), REACT_APP_NETWORK: JSON.stringify(network),
    } })],
  }, (err, result) => err ? reject(err) : resolve(result)));
  assert.equal(stats.hasErrors(), false, stats.toString({ all: false, errors: true }));
  const browser = {};
  vm.runInNewContext(fs.readFileSync(path.join(dir, 'browser.js'), 'utf8'), browser);
  assert.deepEqual(Array.from(browser.windowSeconds), [network, cycleBlocks * 150, maturityBlocks * 150]);
});
