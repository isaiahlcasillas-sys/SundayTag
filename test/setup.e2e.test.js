// First run on a church computer: the admin account is created in the browser, only on that computer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import { createRequire } from 'node:module';
import { startApp } from './helpers.js';

const { chromium } = createRequire(import.meta.url)('playwright');

test('first-run setup creates the admin from the church computer only', async () => {
  const app = await startApp({ ADMIN_EMAIL: '', ADMIN_PASSWORD: '', HOST: '0.0.0.0' });
  const browser = await chromium.launch();
  try {
    // Another device on the Wi-Fi (simulated with this machine's network address) may not do setup.
    const lan = Object.values(os.networkInterfaces()).flat().find((a) => a && a.family === 'IPv4' && !a.internal)?.address;
    if (lan) {
      const port = new URL(app.base).port;
      const r = await fetch(`http://${lan}:${port}/api/setup`, {
        method: 'POST', headers: { 'x-sundaytag': '1', 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Intruder', email: 'x@example.org', password: 'long-password-1' }),
      });
      assert.equal(r.status, 403);
    }

    const page = await browser.newPage();
    page.setDefaultTimeout(8000);
    await page.goto(app.base);
    await page.getByText('First-time setup').waitFor();
    await page.getByLabel('Your name').fill('Pat Admin');
    await page.getByLabel('Email').fill('pat@example.org');
    await page.getByLabel('Password').fill('long-password-1');
    await page.getByRole('button', { name: 'Create account & continue' }).click();
    await page.getByRole('heading', { name: 'Settings' }).waitFor();

    // After setup, the setup endpoint is closed and normal sign-in works.
    const again = await fetch(`${app.base}/api/setup`, {
      method: 'POST', headers: { 'x-sundaytag': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Second', email: 'y@example.org', password: 'long-password-2' }),
    });
    assert.equal(again.status, 409);
    const me = await (await fetch(`${app.base}/api/me`)).json();
    assert.equal(me.needsSetup, false);
  } finally {
    await browser.close();
    await app.stop();
  }
});
