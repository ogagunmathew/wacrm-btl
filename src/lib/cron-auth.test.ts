import { afterEach, describe, expect, it, vi } from 'vitest';
import { refuseUnlessCron } from './cron-auth';

const req = (secret?: string) =>
  new Request('https://x.test/api/broadcasts/cron', {
    headers: secret === undefined ? {} : { 'x-cron-secret': secret },
  });

describe('refuseUnlessCron', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('answers 503 until the secret is configured', () => {
    vi.stubEnv('AUTOMATION_CRON_SECRET', '');
    expect(refuseUnlessCron(req('anything'))?.status).toBe(503);
  });

  it('refuses a missing or wrong secret', () => {
    vi.stubEnv('AUTOMATION_CRON_SECRET', 's3cret');
    expect(refuseUnlessCron(req())?.status).toBe(401);
    expect(refuseUnlessCron(req('nope'))?.status).toBe(401);
    expect(refuseUnlessCron(req('s3cret-longer'))?.status).toBe(401);
  });

  it('lets the right secret through', () => {
    vi.stubEnv('AUTOMATION_CRON_SECRET', 's3cret');
    expect(refuseUnlessCron(req('s3cret'))).toBeNull();
  });
});
