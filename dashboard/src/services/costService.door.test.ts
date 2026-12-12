/**
 * The dashboard never asks the backend to read worker transcripts.
 *
 * The Cost tab used to POST to `/api/cost/ingest` when it opened and every
 * 30 seconds after, which made the backend sweep every Claude Code transcript
 * on the machine and write cost rows into Marcus's ledger. Cato is a reader of
 * that ledger (kernel contract, section 8), so the call and the route are
 * gone. These tests keep them gone.
 */
import { describe, expect, it } from 'vitest';
import * as costService from './costService';

/** Every source file of the dashboard, as text, keyed by its path. */
const sources = import.meta.glob('../**/*.{ts,tsx}', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;

/** The files the dashboard ships: everything except the tests. */
const shipped = Object.entries(sources).filter(
  ([path]) => !/\.test\.tsx?$/.test(path),
);

describe('the dashboard and the transcript sweep', () => {
  it('reads the dashboard source files it claims to check', () => {
    // Without this the next test would pass on an empty list.
    const paths = shipped.map(([path]) => path);

    expect(paths).toContain('../components/CostDashboard.tsx');
  });

  it('names the ingest route in no shipped file', () => {
    const offenders = shipped
      .filter(([, text]) => text.includes('/api/cost/ingest'))
      .map(([path]) => path);

    expect(offenders).toEqual([]);
  });

  it('offers no call that starts a sweep', () => {
    expect(Object.keys(costService)).not.toContain('triggerIngest');
  });
});
