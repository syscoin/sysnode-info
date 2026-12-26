const { test, expect } = require('@playwright/test');
// Synthetic provider + HTTP fixtures exercise the production UI and wire
// contracts. Crypto/serialization are tested separately against the real SDK.
const HASH = 'a'.repeat(64);
const ADDRESS = `0x${'12'.repeat(20)}`;
const TESTNET_GENESIS = '0000066e1a6b9cfeac8295dce0cc8d9170690a74bc4878cf8a0b412554f5c222';
async function fixtures(page, { nativeAccount = false, nativeActive = false, nativeTestnet = null, unknown = false, recovery = false, timeout = false, funded = false, expiredFeeGrant = false, initialConnection = false, mismatchedPrepared = false, feeSigning = 'same-origin-authorized-psbt-v1' } = {}) {
  let submitted = 0;
  let operations = [];
  const preparations = [];
  const nativeGenesis = '28a2c2d251f46fac05ade79085cbcb2ae4ec67ea24f1f1c7b40a348c00521194';
  const network = nativeAccount && !nativeTestnet ? 'regtest' : 'testnet';
  const chain = { genesisHash: network === 'regtest' ? nativeGenesis : TESTNET_GENESIS, era: funded ? 'pq-v4' : 'legacy-v3' };
  await page.addInitScript(({ nativeAccount, nativeTestnet, feeSigning, expiredFeeGrant, initialConnection, funded }) => {
    window.__walletCalls = [];
    let feeAttempts = 0;
    const handlers = {};
    let connected = false;
    window.pali = {
      on(name, callback) { handlers[name] = callback; }, removeListener(name, callback) { if (handlers[name] === callback) delete handlers[name]; },
      async request({ method, params }) {
        window.__walletCalls.push(method);
        if (method === 'sys_requestAccounts') {
          if (initialConnection && !connected) {
            connected = true;
            handlers.accountsChanged?.(['tsys-test-fixture']);
            setTimeout(() => handlers.accountsChanged?.(['tsys-test-fixture']), 50);
          }
          return [nativeTestnet?.receive || (nativeAccount ? 'bcrt1z-native-receive' : 'tsys-test-fixture')];
        }
        if (method === 'sys_getPublicKey') return nativeAccount ? null : 'vpub-test-fixture';
        if (method === 'sys_getAccount') return { address: nativeTestnet?.receive };
        if (method === 'sys_getChangeAddress') return nativeTestnet?.change || 'tsys-change-fixture';
        if (method === 'sys_getSentryCapabilities') return { operations: ['updateService', 'revoke', ...(funded ? ['register'] : [])], feeSigning, fundedRegistration: funded, ...(funded && { schemes: ['shrincs-sha256'] }), ...(nativeTestnet && { nativeFunding: 'p2mr-address-v1', selectedFundingRegistration: true }) };
        if (method === 'sys_signSentryOperation') return { transactionHex: 'operator-authorized' };
        if (method === 'sys_sign') {
          if (expiredFeeGrant && feeAttempts++ === 0) throw new Error('SENTRY_FEE_AUTHORIZATION_REQUIRED: expired or missing');
          return { psbt: 'fee-signed' };
        }
        if (method === 'sys_linkSentryNode') return { version: 1, linked: true, proTxHash: params[0].proTxHash, genesisHash: params[0].genesisHash };
        throw new Error(`Unexpected method ${method}`);
      },
    };
  }, { nativeAccount, nativeTestnet, feeSigning, expiredFeeGrant, initialConnection, funded });
  await page.route('**/auth/me', (route) => route.fulfill({ json: { user: { id: 1, email: 'fixture@example.test', emailVerified: true, saltV: 'a'.repeat(32) } } }));
  await page.route('**/vault', (route) => route.fulfill({ status: 404, json: { error: 'not_found' } }));
  await page.route('**/api/sentry/v1/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    const method = route.request().method();
    if (path.endsWith('/capabilities')) return route.fulfill({ json: { version: 1, network, chain, shrincsPaymentActive: nativeActive || funded, allowShrincsOwner: funded, schemes: funded ? ['shrincs-sha256'] : [], operations: ['updateService', 'revoke', ...(funded ? ['register'] : [])], fundedRegistration: funded, selectedFundingRegistration: !!nativeTestnet } });
    if (path.endsWith('/nodes')) return route.fulfill({ json: [{ network, proTxHash: HASH, label: 'My Sentry node' }] });
    if (path.endsWith('/context')) return route.fulfill({ json: { chain, node: { proTxHash: HASH, operatorPublicKey: 'b'.repeat(96), service: recovery ? '[::]:0' : '1.2.3.4:18369', nevmAddress: '', poseBanHeight: recovery ? 10 : -1 } } });
    if (path.endsWith('/operations') && method === 'GET') return route.fulfill({ json: operations });
    if (path.endsWith('/operations') && method === 'POST') {
      const body = route.request().postDataJSON();
      preparations.push(body);
      const requestChain = mismatchedPrepared ? { ...chain, genesisHash: nativeGenesis } : chain;
      if (body.operation === 'register') return route.fulfill({ json: { id: 'reg1', prepared: {
        request: { version: 1, chain: requestChain, operation: 'register', transactionHex: 'unsigned' },
        review: { fields: { collateralAddress: body.changes.collateralAddress, ...(body.fundingOutpoint && { selectedFundingOutpoint: `${body.fundingOutpoint.txid}:${body.fundingOutpoint.vout}` }) }, feeSatoshis: '1000', authorizations: [] },
      } } });
      if (body.operation === 'revoke') return route.fulfill({ json: { id: 'revoke1', prepared: { request: { version: 1, chain: requestChain, operation: 'revoke', transactionHex: 'unsigned' }, review: { fields: { reason: body.changes.reason }, feeSatoshis: '1000' } } } });
      expect(route.request().postDataJSON().changes).toEqual(recovery ? { service: '1.2.3.4:18369' } : { nevmAddress: ADDRESS });
      return route.fulfill({ json: { id: 'op1', prepared: { request: { version: 1, chain: requestChain, operation: 'updateService', transactionHex: 'unsigned' }, review: { changes: recovery ? { service: { previous: '[::]:0', next: '1.2.3.4:18369' } } : { nevmAddress: { previous: '', next: ADDRESS } }, feeSatoshis: '1000' } } } });
    }
    if (path.endsWith('/op1/authorize')) return route.fulfill({ json: { psbt: { psbt: 'authorized' } } });
    if (path.endsWith('/op1/submit')) {
      submitted += 1;
      operations = [{ id: 'op1', network, status: unknown ? 'submission_unknown' : 'submitted', txid: 'f'.repeat(64) }];
      if (timeout) return route.abort('timedout');
      return route.fulfill({ json: operations[0] });
    }
    if (path.endsWith('/op1/retry')) {
      expect(route.request().postDataJSON()).toEqual({});
      submitted += 1;
      operations = [{ ...operations[0], status: 'submitted' }];
      return route.fulfill({ json: operations[0] });
    }
    if (path.endsWith('/op1')) return route.fulfill({ json: { ...operations[0], status: 'confirmed' } });
    throw new Error(`Unexpected API request ${path}`);
  });
  return { submissions: () => submitted, preparations: () => preparations };
}
test('first connection and its delayed duplicate event preserve the new review at 320px', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 360 });
  const fixture = await fixtures(page, { initialConnection: true });
  await page.goto('/nodes');await page.getByRole('button', { name: /My Sentry node/ }).click();
  await page.getByRole('combobox', { name: 'NEVM address', exact: true }).selectOption('set');await page.getByLabel('New NEVM address').fill(ADDRESS);
  await page.getByRole('button', { name: 'Prepare update' }).click();
  await page.getByRole('button', { name: 'Review and sign in Pali' }).click();
  await expect(page.getByText('submitted', { exact: true })).toBeVisible();
  expect(fixture.preparations()).toHaveLength(1);expect(fixture.submissions()).toBe(1);
  const calls = await page.evaluate(() => window.__walletCalls);
  expect(calls.indexOf('sys_requestAccounts')).toBeLessThan(calls.indexOf('sys_getSentryCapabilities'));
  expect(calls.filter(value => value === 'sys_signSentryOperation')).toHaveLength(1);
  expect(calls.filter(value => value === 'sys_sign')).toHaveLength(1);
});
for (const feeSigning of [null, 'separate-after-operator-authorization']) test(`older Pali is stopped before preparation and remains link-capable at 320x360: ${feeSigning}`, async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 320, height: 360 });
  const fixture = await fixtures(page, { feeSigning });
  await page.goto('/nodes');
  await page.getByRole('button', { name: /My Sentry node/ }).click();
  await page.getByRole('button', { name: 'Link node to Pali' }).click();
  await expect(page.getByText('Node linked in Pali. This did not sign or broadcast a transaction.')).toBeVisible();
  await page.getByRole('combobox', { name: 'NEVM address', exact: true }).selectOption('set');
  await page.getByLabel('New NEVM address').fill(ADDRESS);
  await page.getByRole('button', { name: 'Prepare update' }).click();
  const alert = page.getByRole('alert');
  await expect(alert).toContainText('Update Pali before preparing or signing a Sentry transaction');
  await alert.scrollIntoViewIfNeeded();
  expect(await alert.evaluate(element => {
    const rect = element.getBoundingClientRect();
    const centerX = (rect.left + rect.right) / 2;
    const centerY = (rect.top + rect.bottom) / 2;
    // Test all four edges, not the transparent corners of the rounded card.
    return rect.width > 0 && rect.height > 0 && rect.left >= 0 && rect.top >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight &&
      [[centerX, rect.top + 2], [centerX, rect.bottom - 2], [rect.left + 2, centerY], [rect.right - 2, centerY]].every(([x, y]) => element.contains(document.elementFromPoint(x, y)));
  })).toBe(true);
  expect(fixture.preparations()).toHaveLength(0);
  expect(fixture.submissions()).toBe(0);
  expect(await page.evaluate(() => window.__walletCalls.some(name => ['sys_signSentryOperation', 'sys_sign'].includes(name)))).toBe(false);
  await page.screenshot({ path: testInfo.outputPath(`update-pali-${String(feeSigning)}-320x360.png`) });
});
for (const width of [320, 400, 960]) test(`NEVM update and unknown-result recovery at ${width}px`, async ({ page }, testInfo) => {
  await page.setViewportSize({ width, height: 568 });
  const fixture = await fixtures(page, { unknown: true });
  await page.goto('/nodes');
  await page.getByRole('button', { name: /My Sentry node/ }).click();
  await page.getByRole('button', { name: 'Link node to Pali' }).click();
  await expect(page.getByText('Node linked in Pali. This did not sign or broadcast a transaction.')).toBeVisible();
  expect(fixture.submissions()).toBe(0);
  await page.getByRole('combobox', { name: 'NEVM address', exact: true }).selectOption('set');
  await page.getByLabel('New NEVM address').fill(ADDRESS);
  await page.getByRole('button', { name: 'Prepare update' }).click();
  const review = page.getByRole('button', { name: 'Review and sign in Pali' });
  await expect(review).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath(`review-${width}.png`), fullPage: true });
  await review.click();
  await expect(page.getByRole('alert')).toContainText('Submission status is unknown');
  await page.getByRole('button', { name: 'Check status' }).click();
  await expect(page.getByText('confirmed', { exact: true })).toBeVisible();
  expect(fixture.submissions()).toBe(1);
  expect(await page.evaluate(() => window.__walletCalls.filter((name) => name === 'sys_signSentryOperation').length)).toBe(1);
  await page.screenshot({ path: testInfo.outputPath(`confirmed-${width}.png`), fullPage: true });
});
test('expired fee approval repeats authority approval for the same saved operation at 320px', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 320, height: 360 });
  const fixture = await fixtures(page, { expiredFeeGrant: true });
  await page.goto('/nodes');
  await page.getByRole('button', { name: /My Sentry node/ }).click();
  await page.getByRole('combobox', { name: 'NEVM address', exact: true }).selectOption('set');
  await page.getByLabel('New NEVM address').fill(ADDRESS);
  await page.getByRole('button', { name: 'Prepare update' }).click();
  await page.getByRole('button', { name: 'Review and sign in Pali' }).click();
  const alert = page.getByRole('alert');
  await expect(alert).toContainText('Review and sign this saved operation in Pali again');
  await alert.scrollIntoViewIfNeeded();
  await page.screenshot({ path: testInfo.outputPath('expired-fee-grant-320x360.png') });
  expect(fixture.preparations()).toHaveLength(1);
  expect(fixture.submissions()).toBe(0);
  await page.getByRole('button', { name: 'Review and sign in Pali' }).click();
  await expect(page.getByText('submitted', { exact: true })).toBeVisible();
  expect(fixture.preparations()).toHaveLength(1);
  expect(fixture.submissions()).toBe(1);
  expect(await page.evaluate(() => window.__walletCalls.filter(name => name === 'sys_signSentryOperation').length)).toBe(2);
});

test('service recovery is explicit and keeps NEVM unchanged at 320px', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 320, height: 568 });
  const fixture = await fixtures(page, { recovery: true });
  await page.goto('/nodes');
  await page.getByRole('button', { name: /My Sentry node/ }).click();
  await expect(page.getByText('Not configured', { exact: true })).toBeVisible();
  await expect(page.getByText(/This node requires service recovery/)).toBeVisible();
  await page.getByRole('combobox', { name: 'Service endpoint', exact: true }).selectOption('set');
  await page.getByLabel('Public IP and port', { exact: true }).fill('1.2.3.4:18369');
  await page.getByRole('button', { name: 'Prepare update' }).click();
  await expect(page.getByRole('button', { name: 'Review and sign in Pali' })).toBeEnabled();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('service-recovery-320.png'), fullPage: true });
  await page.getByRole('button', { name: 'Review and sign in Pali' }).click();
  await expect(page.getByText('submitted', { exact: true })).toBeVisible();
  expect(fixture.submissions()).toBe(1);
});

test('manual identical-byte retry does not request another wallet signature', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  const fixture = await fixtures(page, { unknown: true });
  await page.goto('/nodes');
  await page.getByRole('button', { name: /My Sentry node/ }).click();
  await page.getByRole('combobox', { name: 'NEVM address', exact: true }).selectOption('set');
  await page.getByLabel('New NEVM address').fill(ADDRESS);
  await page.getByRole('button', { name: 'Prepare update' }).click();
  await page.getByRole('button', { name: 'Review and sign in Pali' }).click();
  await expect(page.getByRole('alert')).toContainText('Submission status is unknown');
  await page.getByRole('button', { name: 'Retry identical transaction' }).click();
  await expect(page.getByText('submitted', { exact: true })).toBeVisible();
  expect(fixture.submissions()).toBe(2);
  expect(await page.evaluate(() => window.__walletCalls.filter((name) => name === 'sys_signSentryOperation').length)).toBe(1);
  expect(await page.evaluate(() => window.__walletCalls.filter((name) => name === 'sys_sign').length)).toBe(1);
});

test('a lost submission response points to saved history without requesting another signature', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  const fixture = await fixtures(page, { timeout: true });
  await page.goto('/nodes');
  await page.getByRole('button', { name: /My Sentry node/ }).click();
  await page.getByRole('combobox', { name: 'NEVM address', exact: true }).selectOption('set');
  await page.getByLabel('New NEVM address').fill(ADDRESS);
  await page.getByRole('button', { name: 'Prepare update' }).click();
  await page.getByRole('button', { name: 'Review and sign in Pali' }).click();
  await expect(page.getByRole('alert')).toContainText('Use Check status in Operation history below');
  await expect(page.getByRole('alert')).not.toContainText('Try again');
  await page.getByRole('button', { name: 'Check status' }).click();
  await expect(page.getByText('confirmed', { exact: true })).toBeVisible();
  expect(fixture.submissions()).toBe(1);
  expect(await page.evaluate(() => window.__walletCalls.filter((name) => name === 'sys_signSentryOperation').length)).toBe(1);
  expect(await page.evaluate(() => window.__walletCalls.filter((name) => name === 'sys_sign').length)).toBe(1);
});

test('changing a revocation reason removes the previous approval at 320px', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  const fixture = await fixtures(page);
  await page.goto('/nodes');
  await page.getByRole('button', { name: /My Sentry node/ }).click();
  await page.getByText('Set up or manage a Sentry', { exact: true }).click();
  await expect(page.getByLabel('Operation', { exact: true })).toBeHidden();
  await page.getByText('Advanced registration and node actions', { exact: true }).click();
  await page.getByRole('combobox', { name: 'Operation', exact: true }).selectOption('revoke');
  await page.getByRole('combobox', { name: 'Revocation reason' }).selectOption('1');
  await page.getByRole('button', { name: 'Prepare operation' }).click();
  await expect(page.getByRole('button', { name: 'Review and sign in Pali' })).toBeEnabled();
  await page.getByRole('combobox', { name: 'Revocation reason' }).selectOption('2');
  await expect(page.getByRole('button', { name: 'Review and sign in Pali' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Prepare operation' }).click();
  await expect(page.getByRole('button', { name: 'Review and sign in Pali' })).toBeEnabled();
  expect(fixture.preparations().map((request) => request.changes.reason)).toEqual([1, 2]);
  expect(fixture.submissions()).toBe(0);
  expect(await page.evaluate(() => window.__walletCalls.includes('sys_signSentryOperation'))).toBe(false);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('partial loading and retry retain usable resources without exposing a guessed protocol at 320px', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await fixtures(page);
  let resolveCapabilities;
  const capabilitiesReady = new Promise((resolve) => { resolveCapabilities = resolve; });
  await page.route('**/api/sentry/v1/capabilities', async (route) => {
    await capabilitiesReady;
    await route.fulfill({ json: { version: 1, network: 'testnet', chain: { genesisHash: TESTNET_GENESIS, era: 'pq-v4' }, operations: ['register'] } });
  });
  let historyFailed = true;
  await page.route('**/api/sentry/v1/operations', (route) => historyFailed
    ? route.fulfill({ status: 503, json: { error: 'history_temporarily_unavailable' } })
    : route.fulfill({ json: [] }));
  await page.goto('/nodes');
  await page.addStyleTag({ content: 'html, body { scroll-behavior: auto !important; }' });
  await expect(page.getByRole('button', { name: /My Sentry node/ })).toBeVisible();
  await page.getByText('Set up or manage a Sentry', { exact: true }).click();
  await expect(page.getByLabel('Operator BLS public key')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Import nodes' })).toBeDisabled();
  await expect(page.getByRole('alert')).toContainText('Could not load operation history');
  await expect(page.getByRole('alert')).toContainText('The service is temporarily unavailable. Try again.');
  await page.screenshot({ path: testInfo.outputPath('partial-loading-error-320.png'), fullPage: true });
  await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
  await page.screenshot({ path: testInfo.outputPath('partial-loading-top-viewport-320.png') });
  await page.getByRole('button', { name: 'Retry loading' }).evaluate((element) => element.scrollIntoView({ block: 'center', behavior: 'instant' }));
  await page.screenshot({ path: testInfo.outputPath('partial-loading-error-viewport-320.png') });
  resolveCapabilities();
  await expect(page.getByLabel('Owner P2MR address')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Import nodes' })).toBeEnabled();
  historyFailed = false;
  await page.getByRole('button', { name: 'Retry loading' }).click();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(page.getByText('testnet · Post-quantum')).toBeVisible();
  await expect(page.getByLabel('Operator BLS public key')).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath('retry-ready-pq-320.png'), fullPage: true });
  await page.getByRole('button', { name: 'Prepare operation' }).evaluate((element) => element.scrollIntoView({ block: 'center', behavior: 'instant' }));
  await page.screenshot({ path: testInfo.outputPath('retry-ready-pq-action-viewport-320.png') });
  expect(await page.evaluate(() => window.__walletCalls.includes('sys_signSentryOperation'))).toBe(false);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

for (const active of [true, false]) test('redacted native Pali fee account with private activation ' + active, async ({ page }) => {
  const fixture = await fixtures(page, { nativeAccount: true, nativeActive: active });
  await page.goto('/nodes');
  await page.getByRole('button', { name: /My Sentry node/ }).click();
  await page.getByRole('combobox', { name: 'NEVM address', exact: true }).selectOption('set');
  await page.getByLabel('New NEVM address').fill(ADDRESS);
  await page.getByRole('button', { name: 'Prepare update' }).click();
  await expect(page.getByRole('alert')).toContainText('Choose a supported fee account');
  expect(fixture.preparations()).toEqual([]);
  const calls = await page.evaluate(() => window.__walletCalls);
  expect(calls).not.toContain('sys_getChangeAddress');
});

test('Pali setup link opens Fund & Register with one public cold descriptor at 320px', async ({ page }) => {
  const { sentryP2MRAddress, sentryCollateralRootFromCommitment } = await import('@sidhujag/sysweb3-sentry');
  const key = '21'.repeat(32);
  const address = sentryP2MRAddress(sentryCollateralRootFromCommitment(TESTNET_GENESIS, key), 'tsys');
  const fixture = await fixtures(page, { funded: true });
  await page.setViewportSize({ width: 320, height: 800 });
  await page.goto('/nodes?setup=register');
  await expect(page.getByRole('heading', { name: 'Fund & Register' })).toBeVisible();
  await expect(page.getByLabel('Collateral source')).toBeHidden();
  await expect(page.getByLabel('Operation', { exact: true })).toBeHidden();
  await expect(page.getByLabel('Operator reward', { exact: false })).toBeHidden();
  await expect(page.getByLabel('Fee rate', { exact: false })).toBeHidden();
  await page.getByText('Advanced registration and node actions', { exact: true }).click();
  await expect(page.getByLabel('Collateral source')).toHaveValue('funded');
  await page.getByLabel('Collateral source').selectOption('existing');
  await expect(page.getByLabel('Collateral transaction ID')).toBeVisible();
  await page.getByLabel('Collateral source').selectOption('funded');
  await expect(page.getByLabel('Collateral transaction ID')).toBeHidden();
  await page.getByText('Advanced registration and node actions', { exact: true }).click();
  await page.getByLabel('Public cold-wallet descriptor').fill(JSON.stringify({ key_commitment: key, address }));
  await expect(page.getByText('Verified collateral address')).toBeVisible();
  await page.getByLabel('Public service IP and port').fill('1.2.3.4:18369');
  await page.getByLabel('Owner P2MR address').fill('owner-fixture');
  await page.getByLabel('Voting P2MR address').fill('voter-fixture');
  await page.getByLabel('Payout address', { exact: true }).fill('payee-fixture');
  await page.getByRole('button', { name: 'Prepare operation' }).click();
  await expect(page.getByRole('button', { name: 'Review and sign in Pali' })).toBeEnabled();
  expect(fixture.preparations()).toHaveLength(1);
  const [request] = fixture.preparations();
  await expect(page.getByText('Network fee (satoshis)', { exact: true })).toBeVisible();
  expect(request.changes.ownerLeafVersion).toBe(0xc6);
  expect(request.changes.collateralAddress).toBe(address);
  expect(request.changes.collateralKeyCommitment).toBe(key);
  expect(request).not.toHaveProperty('collateralDescriptor');
  expect(request).not.toHaveProperty('collateralOutpoint');
  expect(fixture.submissions()).toBe(0);
});


test('a prepared request on another genesis cannot reach wallet signing', async ({ page }) => {
  const fixture = await fixtures(page, { mismatchedPrepared: true });
  await page.goto('/nodes');
  await page.getByRole('button', { name: /My Sentry node/ }).click();
  await page.getByRole('combobox', { name: 'NEVM address', exact: true }).selectOption('set');
  await page.getByLabel('New NEVM address').fill(ADDRESS);
  await page.getByRole('button', { name: 'Prepare update' }).click();
  await expect(page.getByRole('button', { name: 'Review and sign in Pali' })).toBeDisabled();
  expect(fixture.preparations()).toHaveLength(1);
  expect(fixture.submissions()).toBe(0);
  expect(await page.evaluate(() => window.__walletCalls.some(method => ['sys_signSentryOperation', 'sys_sign'].includes(method)))).toBe(false);
});


test('verified public testnet can prepare a selected SHRINCS funding output', async ({ page }) => {
  const { sentryP2MRAddress, sentryCollateralRootFromCommitment } = await import('@sidhujag/sysweb3-sentry');
  const key = '91'.repeat(32);
  const address = sentryP2MRAddress(sentryCollateralRootFromCommitment(TESTNET_GENESIS, key), 'tsys');
  const receive = sentryP2MRAddress('42'.repeat(32), 'tsys');
  const change = sentryP2MRAddress('53'.repeat(32), 'tsys');
  const fixture = await fixtures(page, { funded: true, nativeAccount: true, nativeActive: true, nativeTestnet: { receive, change } });
  await page.goto('/nodes?setup=register');
  await page.getByText('Advanced registration and node actions', { exact: true }).click();
  await page.getByLabel('Collateral source').selectOption('selected');
  await page.getByLabel('Collateral transaction ID').fill(HASH);
  await page.getByLabel('Collateral output index').fill('1');
  await page.getByLabel('Public cold-wallet descriptor').fill(JSON.stringify({ key_commitment: key, address }));
  await page.getByLabel('Public service IP and port').fill('1.2.3.4:18369');
  await page.getByLabel('Owner P2MR address').fill('owner-fixture');
  await page.getByLabel('Voting P2MR address').fill('voter-fixture');
  await page.getByLabel('Payout address', { exact: true }).fill('payee-fixture');
  await page.getByRole('button', { name: 'Prepare operation' }).click();
  await expect(page.getByRole('button', { name: 'Review and sign in Pali' })).toBeEnabled();
  expect(fixture.preparations()).toHaveLength(1);
  expect(fixture.preparations()[0]).toMatchObject({
    network: 'testnet', xpub: receive, changeAddress: change, fundingProfile: 'p2mr-hd-v1',
    fundingOutpoint: { txid: HASH, vout: 1 },
  });
  expect(fixture.submissions()).toBe(0);
});
