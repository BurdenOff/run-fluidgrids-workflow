import { describe, expect, test } from 'bun:test';
import { buildSummary, escapeMarkdown } from '../src/summary';

describe('escapeMarkdown', () => {
  test('escapes HTML, pipes and newlines', () => {
    expect(escapeMarkdown('<b>a|b</b> & c\nd')).toBe('&lt;b&gt;a&#124;b&lt;/b&gt; &amp; c d');
  });
});

describe('buildSummary', () => {
  test('lists the run with a link and its duration', () => {
    const text = buildSummary({
      workflowKey: 'ci|check',
      version: 'v1',
      runId: 'run-1',
      runUrl: 'https://app.fluidgrids.ai/workflows/runs/run-1',
      status: 'COMPLETED',
      timedOut: false,
      waited: true,
      durationMs: 750,
    });
    expect(text).toContain('| Workflow | `ci&#124;check` |');
    expect(text).toContain('| Run | [`run-1`](https://app.fluidgrids.ai/workflows/runs/run-1) |');
    expect(text).toContain('| Duration | 750 ms |');
  });

  test('formats seconds and minutes', () => {
    const base = { workflowKey: 'k', status: 'COMPLETED', timedOut: false, waited: true };
    expect(buildSummary({ ...base, durationMs: 2500 })).toContain('2.5 s');
    expect(buildSummary({ ...base, durationMs: 125_000 })).toContain('2 min 5 s');
  });

  test('handles a run that never started', () => {
    const text = buildSummary({
      workflowKey: 'k',
      status: 'ERROR',
      timedOut: false,
      waited: true,
      errorMessage: 'Invalid <key>',
    });
    expect(text).toContain('| Version | - |');
    expect(text).not.toContain('| Run |');
    expect(text).toContain('**Error:** Invalid &lt;key&gt;');
    expect(text).not.toContain('Open the run');
  });

  test('shows a run id without a link', () => {
    expect(
      buildSummary({ workflowKey: 'k', runId: 'r', status: 'ERROR', timedOut: false, waited: true })
    ).toContain('| Run | `r` |');
  });
});
