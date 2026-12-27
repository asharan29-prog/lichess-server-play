'use strict';
const { defineConfig } = require('playwright/test');

module.exports = defineConfig({
  testDir: __dirname,
  testMatch: '*.spec.js',
  outputDir: process.env.TEST_RESULTS || '../../.test-results',
  timeout: 30_000,
  expect: { timeout: 5_000 },
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: 0, // a flaky test is a bug: it must show
  workers: process.env.CI ? 4 : undefined,
  reporter: process.env.CI ? [['list'], ['github']] : [['list']],
});
