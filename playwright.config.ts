import { defineConfig, devices } from '@playwright/test';

const SCRATCH_ROOT =
  '/Users/vinh/Library/Application Support/orca/chat-scratch/151283f7dfc49380900a0afa7984e12d';

export default defineConfig({
  testDir: './tests/e2e',
  outputDir: `${SCRATCH_ROOT}/playwright-test-results`,
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 45_000,
  expect: {
    timeout: 10_000,
  },
  reporter: [['list']],
  use: {
    baseURL: 'http://127.0.0.1:4321',
    trace: 'off',
    screenshot: 'only-on-failure',
    video: 'off',
    launchOptions: {
      args: [
        '--use-gl=angle',
        '--use-angle=swiftshader',
        '--enable-unsafe-swiftshader',
        '--ignore-gpu-blocklist',
      ],
    },
  },
  projects: [
    {
      name: 'chromium',
      use: {
        ...devices['Desktop Chrome'],
        viewport: { width: 1280, height: 800 },
      },
    },
  ],
  webServer: {
    command: 'npx astro preview --host 127.0.0.1 --port 4321',
    url: 'http://127.0.0.1:4321/graphstudio/',
    reuseExistingServer: true,
    timeout: 60_000,
  },
});
