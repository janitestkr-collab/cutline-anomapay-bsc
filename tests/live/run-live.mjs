import { spawnSync } from 'node:child_process';

const res = spawnSync(process.execPath, ['--test', 'tests/live/live-smoke.test.ts'], {
  stdio: 'inherit',
  env: { ...process.env, CUTLINE_LIVE: '1' },
});
process.exit(res.status ?? 1);
