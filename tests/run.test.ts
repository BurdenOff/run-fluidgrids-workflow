import { describe, expect, test } from 'bun:test';
import { FluidGridsClient } from '../src/client';
import {
  definitionNodes,
  oneLine,
  resolveTriggerNode,
  resolveVersion,
  runResult,
  startRun,
  trimResult,
  waitForRun,
  type RunDetail,
} from '../src/run';
import { APP, FakeApi, GLOBAL, WSPACE, data, nodeState } from './fake-api';

function signedIn(api: FakeApi) {
  api.signInOk();
  return new FluidGridsClient({
    apiUrl: WSPACE,
    globalApiUrl: GLOBAL,
    appUrl: APP,
    credentials: { kind: 'api-key', apiKey: 'k', apiSecret: 's', delegationId: 'd' },
    onSecret: () => undefined,
    fetch: api.fetch,
    sleep: async () => undefined,
  });
}

describe('resolveVersion', () => {
  test('keeps an explicit version without a request', async () => {
    const api = new FakeApi();
    expect(await resolveVersion(signedIn(api), 'k', 'v9')).toBe('v9');
    expect(api.requests).toHaveLength(0);
  });

  test('prefers the active version', async () => {
    const api = new FakeApi();
    api.always(
      'FluidGridsActionVersions',
      data({
        workflowVersions: [
          { version: 'v3', isActive: false, status: 'DRAFT', createdAt: '2026-03-01T00:00:00Z' },
          { version: 'v2', isActive: true, status: 'ACTIVE', createdAt: '2026-02-01T00:00:00Z' },
        ],
      })
    );
    expect(await resolveVersion(signedIn(api), 'k', undefined)).toBe('v2');
    expect(api.calls('FluidGridsActionVersions')[0]?.variables).toEqual({ workflowKey: 'k' });
  });

  test('falls back to the newest version', async () => {
    const api = new FakeApi();
    api.always(
      'FluidGridsActionVersions',
      data({
        workflowVersions: [
          { version: 'v1', isActive: false, status: 'DRAFT', createdAt: '2026-01-01T00:00:00Z' },
          { version: 'v3', isActive: false, status: 'DRAFT', createdAt: '2026-03-01T00:00:00Z' },
          { version: 'v2', isActive: false, status: 'DRAFT', createdAt: '2026-02-01T00:00:00Z' },
        ],
      })
    );
    expect(await resolveVersion(signedIn(api), 'k', undefined)).toBe('v3');
  });

  test('reports an unknown workflow', async () => {
    const api = new FakeApi();
    api.always('FluidGridsActionVersions', data({ workflowVersions: [] }));
    await expect(resolveVersion(signedIn(api), 'missing', undefined)).rejects.toThrow(
      'No workflow with key "missing" in this workspace.'
    );
  });
});

describe('definitionNodes', () => {
  test('reads both definition shapes and ignores anything else', () => {
    expect(definitionNodes({ data: { nodes: [{ id: 'a' }] } })).toEqual([{ id: 'a' }]);
    expect(definitionNodes({ nodes: [{ id: 'b' }] })).toEqual([{ id: 'b' }]);
    expect(definitionNodes({ nodes: 'x' })).toEqual([]);
    expect(definitionNodes(null)).toEqual([]);
    expect(definitionNodes('text')).toEqual([]);
  });
});

describe('resolveTriggerNode', () => {
  const definition = (nodes: unknown[]) =>
    data({ workflowDefinition: { definitionJson: { data: { nodes } } } });

  test('keeps an explicit trigger node without a request', async () => {
    const api = new FakeApi();
    expect(await resolveTriggerNode(signedIn(api), 'k', 'v1', 'start')).toBe('start');
    expect(api.requests).toHaveLength(0);
  });

  test('finds the single Trigger Manually node', async () => {
    const api = new FakeApi();
    api.always(
      'FluidGridsActionDefinition',
      definition([
        { id: 'hook', type: 'internal:webhook' },
        { id: 'start', type: 'internal:api' },
        { id: 'code', type: 'internal:code' },
      ])
    );
    expect(await resolveTriggerNode(signedIn(api), 'k', 'v1', undefined)).toBe('start');
    expect(api.calls('FluidGridsActionDefinition')[0]?.variables).toEqual({
      workflowKey: 'k',
      version: 'v1',
    });
  });

  test('accepts the legacy trigger:api type', async () => {
    const api = new FakeApi();
    api.always('FluidGridsActionDefinition', definition([{ id: 'legacy', type: 'trigger:api' }]));
    expect(await resolveTriggerNode(signedIn(api), 'k', 'v1', undefined)).toBe('legacy');
  });

  test('explains a workflow without a manual trigger', async () => {
    const api = new FakeApi();
    api.always('FluidGridsActionDefinition', definition([{ id: 'hook', type: 'internal:webhook' }]));
    await expect(resolveTriggerNode(signedIn(api), 'k', 'v1', undefined)).rejects.toThrow(
      'has no Trigger Manually node'
    );
  });

  test('asks to choose between several manual triggers', async () => {
    const api = new FakeApi();
    api.always(
      'FluidGridsActionDefinition',
      definition([
        { id: 'a', type: 'internal:api' },
        { id: 'b', type: 'internal:api' },
      ])
    );
    await expect(resolveTriggerNode(signedIn(api), 'k', 'v1', undefined)).rejects.toThrow(
      'several Trigger Manually nodes (a, b)'
    );
  });

  test('reports a missing version', async () => {
    const api = new FakeApi();
    api.always('FluidGridsActionDefinition', data({ workflowDefinition: null }));
    await expect(resolveTriggerNode(signedIn(api), 'k', 'v7', undefined)).rejects.toThrow(
      'Workflow "k" has no version "v7".'
    );
  });
});

describe('startRun', () => {
  test('triggers with an idempotency key and an empty payload by default', async () => {
    const api = new FakeApi();
    api.always(
      'FluidGridsActionTrigger',
      data({ triggerWorkflow: { runId: 'run-1', status: 'accepted', version: 'v1', triggerNodeId: 'start' } })
    );
    const started = await startRun(signedIn(api), {
      workflowKey: 'k',
      version: 'v1',
      triggerNodeId: 'start',
      idempotencyKey: 'idem-1',
    });
    expect(started).toEqual({ runId: 'run-1', version: 'v1', triggerNodeId: 'start' });
    expect(api.calls('FluidGridsActionTrigger')[0]?.variables).toEqual({
      input: {
        workflowKey: 'k',
        version: 'v1',
        triggerNodeId: 'start',
        triggerData: {},
        idempotencyKey: 'idem-1',
      },
    });
  });
});

describe('waitForRun', () => {
  const status = (s: string, progress: number | null = 50) =>
    data({ workflowRun: { id: 'run-1', status: s, progress, errorMessage: null } });
  const detail = (s: string) =>
    data({
      workflowRun: {
        id: 'run-1',
        status: s,
        progress: 100,
        errorMessage: null,
        triggerNodeId: 'start',
        duration: 1200,
        nodeStates: [nodeState('greet', 'COMPLETED', { ok: true }, '2026-01-01T00:00:02Z')],
      },
    });

  test('polls with growing intervals, logs each change once and returns the full run', async () => {
    const api = new FakeApi();
    api
      .once('FluidGridsActionRunStatus', status('PENDING', null))
      .once('FluidGridsActionRunStatus', status('RUNNING', 10))
      .once('FluidGridsActionRunStatus', status('RUNNING', 10))
      .once('FluidGridsActionRunStatus', status('RUNNING', 60))
      .once('FluidGridsActionRunStatus', status('COMPLETED', 100))
      .always('FluidGridsActionRunDetail', detail('COMPLETED'));
    const logs: string[] = [];
    const sleeps: number[] = [];
    const result = await waitForRun(signedIn(api), 'run-1', {
      timeoutMs: 600_000,
      logger: { info: (m) => logs.push(m) },
      now: () => 0,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    expect(result.timedOut).toBe(false);
    expect(result.run.nodeStates).toHaveLength(1);
    expect(sleeps).toEqual([2000, 3000, 4500, 6750]);
    expect(logs).toEqual([
      'Run run-1: PENDING',
      'Run run-1: RUNNING (10%)',
      'Run run-1: RUNNING (60%)',
      'Run run-1: COMPLETED (100%)',
    ]);
  });

  test('caps the interval at 15 seconds', async () => {
    const api = new FakeApi();
    for (let i = 0; i < 8; i += 1) api.once('FluidGridsActionRunStatus', status('RUNNING'));
    api
      .always('FluidGridsActionRunStatus', status('FAILED'))
      .always('FluidGridsActionRunDetail', detail('FAILED'));
    const sleeps: number[] = [];
    await waitForRun(signedIn(api), 'run-1', {
      timeoutMs: 3_600_000,
      logger: { info: () => undefined },
      now: () => 0,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    expect(Math.max(...sleeps)).toBe(15_000);
  });

  test('stops at the timeout without sleeping past it', async () => {
    const api = new FakeApi();
    api.always('FluidGridsActionRunStatus', status('WAITING'));
    let clock = 0;
    const sleeps: number[] = [];
    const result = await waitForRun(signedIn(api), 'run-1', {
      timeoutMs: 5_000,
      logger: { info: () => undefined },
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
    });
    expect(result.timedOut).toBe(true);
    expect(result.run.status).toBe('WAITING');
    expect(sleeps).toEqual([2000, 3000]);
  });

  test('reports a run that disappeared', async () => {
    const api = new FakeApi();
    api.always('FluidGridsActionRunStatus', data({ workflowRun: null }));
    await expect(
      waitForRun(signedIn(api), 'run-x', { timeoutMs: 1000, logger: { info: () => undefined } })
    ).rejects.toThrow('Run run-x was not found.');
  });

  test('reports a run whose detail disappeared', async () => {
    const api = new FakeApi();
    api
      .always('FluidGridsActionRunStatus', status('COMPLETED'))
      .always('FluidGridsActionRunDetail', data({ workflowRun: null }));
    await expect(
      waitForRun(signedIn(api), 'run-1', { timeoutMs: 1000, logger: { info: () => undefined } })
    ).rejects.toThrow('Run run-1 was not found.');
  });

  test('uses the real clock and timer by default', async () => {
    const api = new FakeApi();
    api.always('FluidGridsActionRunStatus', status('RUNNING'));
    const result = await waitForRun(signedIn(api), 'run-1', {
      timeoutMs: 5,
      logger: { info: () => undefined },
    });
    expect(result.timedOut).toBe(true);
  });
});

describe('runResult', () => {
  const base: RunDetail = {
    id: 'r',
    status: 'COMPLETED',
    progress: 100,
    errorMessage: null,
    triggerNodeId: 'start',
  };

  test('returns the output of the node that finished last, ignoring the trigger', () => {
    expect(
      runResult({
        ...base,
        nodeStates: [
          nodeState('start', 'COMPLETED', { trigger: true }, '2026-01-01T00:00:09Z', 'internal:api'),
          nodeState('a', 'COMPLETED', { step: 'a' }, '2026-01-01T00:00:02Z'),
          nodeState('b', 'COMPLETED', { step: 'b' }, '2026-01-01T00:00:05Z'),
          nodeState('c', 'SKIPPED', { step: 'c' }, '2026-01-01T00:00:07Z'),
        ],
      })
    ).toEqual({ step: 'b' });
  });

  test('falls back to the trigger output, then to null', () => {
    expect(
      runResult({ ...base, nodeStates: [nodeState('start', 'COMPLETED', { t: 1 }, '2026-01-01T00:00:00Z')] })
    ).toEqual({ t: 1 });
    expect(runResult({ ...base, nodeStates: [] })).toBeNull();
    expect(runResult({ ...base })).toBeNull();
    expect(
      runResult({ ...base, nodeStates: [nodeState('a', 'COMPLETED', null, '2026-01-01T00:00:00Z')] })
    ).toBeNull();
  });
});

describe('trimResult', () => {
  test('keeps a result within the limit', () => {
    expect(trimResult({ a: 1 }, 100)).toEqual({ json: '{"a":1}', truncated: false });
    expect(trimResult(undefined, 100)).toEqual({ json: 'null', truncated: false });
  });

  test('replaces a large result with valid JSON that fits', () => {
    const big = { text: 'x'.repeat(5000), quotes: '"'.repeat(500), emoji: '\u{1F600}'.repeat(300) };
    const { json, truncated } = trimResult(big, 1024);
    expect(truncated).toBe(true);
    expect(Buffer.byteLength(json, 'utf8')).toBeLessThanOrEqual(1024);
    const parsed = JSON.parse(json) as { truncated: boolean; bytes: number; preview: string };
    expect(parsed.truncated).toBe(true);
    expect(parsed.bytes).toBe(Buffer.byteLength(JSON.stringify(big), 'utf8'));
    expect(parsed.preview.startsWith('{"text":"xxx')).toBe(true);
  });

  test('fits the smallest allowed limit', () => {
    const { json } = trimResult({ text: '"'.repeat(2000) }, 256);
    expect(Buffer.byteLength(json, 'utf8')).toBeLessThanOrEqual(256);
  });
});

describe('oneLine', () => {
  test('joins lines so server text cannot start a workflow command', () => {
    expect(oneLine('RUNNING\n::stop-commands::x\r\nend')).toBe('RUNNING ::stop-commands::x end');
  });
});
