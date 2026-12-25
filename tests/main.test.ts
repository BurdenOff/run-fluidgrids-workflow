import { describe, expect, test } from 'bun:test';
import { run, runUrl, type Core } from '../src/main';
import { APP, FakeApi, GLOBAL, WORKSPACE_ID, WSPACE, data, gqlError, nodeState } from './fake-api';

class FakeCore implements Core {
  readonly outputs: Record<string, string> = {};
  readonly secrets: string[] = [];
  readonly logs: string[] = [];
  readonly warnings: string[] = [];
  failed?: string;
  summaryText = '';
  summaryFails = false;

  constructor(private readonly values: Record<string, string>) {}

  getInput(name: string): string {
    return this.values[name] ?? '';
  }
  setSecret(secret: string): void {
    this.secrets.push(secret);
  }
  setOutput(name: string, value: string): void {
    this.outputs[name] = value;
  }
  setFailed(message: string): void {
    this.failed = message;
  }
  info(message: string): void {
    this.logs.push(message);
  }
  warning(message: string): void {
    this.warnings.push(message);
  }
  readonly summary = {
    addRaw: (text: string) => {
      this.summaryText += text;
      return {
        write: async () => {
          if (this.summaryFails) throw new Error('summary file not set');
          return undefined;
        },
      };
    },
  };
}

const baseInputs = {
  'api-key': 'boff_key',
  'api-secret': 'top-secret',
  'delegation-id': 'del-1',
  'workflow-key': 'ci-check',
  inputs: '{"name":"ci"}',
  timeout: '1m',
  'api-url': WSPACE,
  'global-api-url': GLOBAL,
  'app-url': APP,
};

function scripted(finalStatus: string, extra: { errorMessage?: string | null; output?: unknown } = {}) {
  return new FakeApi()
    .signInOk()
    .always(
      'FluidGridsActionVersions',
      data({
        workflowVersions: [
          { version: 'v1', isActive: true, status: 'ACTIVE', createdAt: '2026-01-01T00:00:00Z' },
        ],
      })
    )
    .always(
      'FluidGridsActionDefinition',
      data({
        workflowDefinition: { definitionJson: { data: { nodes: [{ id: 'start', type: 'internal:api' }] } } },
      })
    )
    .always(
      'FluidGridsActionTrigger',
      data({
        triggerWorkflow: { runId: 'run-42', status: 'accepted', version: 'v1', triggerNodeId: 'start' },
      })
    )
    .once(
      'FluidGridsActionRunStatus',
      data({ workflowRun: { id: 'run-42', status: 'RUNNING', progress: 50, errorMessage: null } })
    )
    .always(
      'FluidGridsActionRunStatus',
      data({
        workflowRun: {
          id: 'run-42',
          status: finalStatus,
          progress: 100,
          errorMessage: extra.errorMessage ?? null,
        },
      })
    )
    .always(
      'FluidGridsActionRunDetail',
      data({
        workflowRun: {
          id: 'run-42',
          status: finalStatus,
          progress: 100,
          errorMessage: extra.errorMessage ?? null,
          triggerNodeId: 'start',
          duration: 2500,
          nodeStates: [
            nodeState(
              'greet',
              'COMPLETED',
              extra.output ?? { greeting: 'Hello, ci' },
              '2026-01-01T00:00:02Z'
            ),
          ],
        },
      })
    );
}

function deps(core: FakeCore, api: FakeApi) {
  return { core, fetch: api.fetch, sleep: async () => undefined, newIdempotencyKey: () => 'idem-fixed' };
}

describe('run', () => {
  test('starts the run, waits, and reports outputs and a summary', async () => {
    const core = new FakeCore(baseInputs);
    const api = scripted('COMPLETED');
    await run(deps(core, api));

    expect(core.failed).toBeUndefined();
    const link = `${APP}/workflows/runs/run-42?workspace=${WORKSPACE_ID}`;
    expect(core.outputs).toEqual({
      'run-id': 'run-42',
      'run-url': link,
      version: 'v1',
      status: 'COMPLETED',
      result: '{"greeting":"Hello, ci"}',
    });
    expect(api.calls('FluidGridsActionTrigger')[0]?.variables).toEqual({
      input: {
        workflowKey: 'ci-check',
        version: 'v1',
        triggerNodeId: 'start',
        triggerData: { name: 'ci' },
        idempotencyKey: 'idem-fixed',
      },
    });
    expect(core.secrets).toEqual(
      expect.arrayContaining([
        'boff_key',
        'top-secret',
        'app-token-1',
        'delegated-token-1',
        'workspace-token-1',
      ])
    );
    expect(core.summaryText).toContain('The run completed.');
    expect(core.summaryText).toContain(`[Open the run in FluidGrids](${link})`);
    expect(core.summaryText).not.toContain('Hello, ci');
    expect(core.logs).toContain(`Run started: ${link}`);
  });

  test('never logs or summarises a secret or token', async () => {
    const core = new FakeCore(baseInputs);
    await run(deps(core, scripted('COMPLETED')));
    const everything = [
      ...core.logs,
      ...core.warnings,
      core.summaryText,
      ...Object.values(core.outputs),
    ].join('\n');
    for (const secret of ['top-secret', 'app-token-1', 'delegated-token-1', 'workspace-token-1']) {
      expect(everything).not.toContain(secret);
    }
  });

  test('shows the result in the summary when asked', async () => {
    const core = new FakeCore({ ...baseInputs, 'summary-result': 'true' });
    await run(deps(core, scripted('COMPLETED', { output: { code: '```' } })));
    expect(core.summaryText).toContain('<details><summary>Result</summary>');
    expect(core.summaryText).toContain('````json');
  });

  test('uses an explicit idempotency key', async () => {
    const core = new FakeCore({ ...baseInputs, 'idempotency-key': 'deploy-7' });
    const api = scripted('COMPLETED');
    await run(deps(core, api));
    expect(
      (api.calls('FluidGridsActionTrigger')[0]?.variables.input as { idempotencyKey: string }).idempotencyKey
    ).toBe('deploy-7');
  });

  test('generates a random idempotency key by default', async () => {
    const core = new FakeCore(baseInputs);
    const api = scripted('COMPLETED');
    await run({ core, fetch: api.fetch, sleep: async () => undefined });
    const key = (api.calls('FluidGridsActionTrigger')[0]?.variables.input as { idempotencyKey: string })
      .idempotencyKey;
    expect(key).toMatch(/^[0-9a-f-]{36}$/);
  });

  test('fails the job when the run fails', async () => {
    const core = new FakeCore(baseInputs);
    await run(deps(core, scripted('FAILED', { errorMessage: 'Node "greet" failed' })));
    expect(core.outputs.status).toBe('FAILED');
    expect(core.outputs.error).toBe('Node "greet" failed');
    expect(core.failed).toContain('ended FAILED: Node "greet" failed');
    expect(core.summaryText).toContain('The run ended with status FAILED.');
    expect(core.summaryText).toContain('**Error:** Node "greet" failed');
  });

  test('fails the job when the run is cancelled without a message', async () => {
    const core = new FakeCore(baseInputs);
    await run(deps(core, scripted('CANCELLED')));
    expect(core.failed).toMatch(/ended CANCELLED\. https:/);
  });

  test('fails the job when the run does not finish in time', async () => {
    const core = new FakeCore({ ...baseInputs, timeout: '3s' });
    const api = scripted('RUNNING');
    let clock = 0;
    await run({
      ...deps(core, api),
      now: () => clock,
      sleep: async (ms: number) => {
        clock += ms;
      },
    });
    expect(core.outputs.status).toBe('TIMED_OUT');
    expect(core.outputs.result).toBeUndefined();
    expect(core.failed).toContain('did not finish within the timeout');
    expect(core.summaryText).toContain('RUNNING (timed out)');
  });

  test('warns when the result was trimmed', async () => {
    const core = new FakeCore({ ...baseInputs, 'result-max-bytes': '256' });
    await run(deps(core, scripted('COMPLETED', { output: { text: 'x'.repeat(2000) } })));
    expect(JSON.parse(core.outputs.result as string).truncated).toBe(true);
    expect(core.warnings[0]).toContain('larger than 256 bytes');
  });

  test('returns right after the start when not waiting', async () => {
    const core = new FakeCore({ ...baseInputs, wait: 'false' });
    const api = scripted('COMPLETED');
    await run(deps(core, api));
    expect(core.failed).toBeUndefined();
    expect(core.outputs.status).toBe('STARTED');
    expect(api.calls('FluidGridsActionRunStatus')).toHaveLength(0);
    expect(core.summaryText).toContain('did not wait');
  });

  test('fails on invalid inputs before any request', async () => {
    const core = new FakeCore({ ...baseInputs, inputs: 'not json' });
    const api = scripted('COMPLETED');
    await run(deps(core, api));
    expect(core.failed).toContain('Input "inputs" is not valid JSON');
    expect(api.requests).toHaveLength(0);
  });

  test('fails with the API error when the run cannot be started', async () => {
    const core = new FakeCore(baseInputs);
    const api = scripted('COMPLETED').always(
      'FluidGridsActionAuthenticateApiKey',
      gqlError('Invalid API key', 'INVALID_CREDENTIALS')
    );
    await run(deps(core, api));
    expect(core.failed).toBe('Invalid API key');
    expect(core.outputs.status).toBe('ERROR');
    expect(core.summaryText).toContain('**Error:** Invalid API key');
  });

  test('reports a summary failure as a warning only', async () => {
    const core = new FakeCore(baseInputs);
    core.summaryFails = true;
    await run(deps(core, scripted('COMPLETED')));
    expect(core.failed).toBeUndefined();
    expect(core.warnings[0]).toContain('Could not write the job summary');
  });

  test('masks an access token', async () => {
    const core = new FakeCore({
      'access-token': 'user-token',
      'workspace-id': WORKSPACE_ID,
      'workflow-key': 'ci-check',
      'api-url': WSPACE,
      'global-api-url': GLOBAL,
      'app-url': APP,
    });
    await run(deps(core, scripted('COMPLETED')));
    expect(core.secrets[0]).toBe('user-token');
    expect(core.failed).toBeUndefined();
  });

  test('reports non-Error throws', async () => {
    const core = new FakeCore(baseInputs);
    const throwingFetch = async () => {
      throw 'boom';
    };
    await run({ core, fetch: throwingFetch, sleep: async () => undefined });
    expect(core.failed).toContain('Could not reach');
  });
});

describe('runUrl', () => {
  test('links to the run in its workspace', () => {
    expect(runUrl('https://app.fluidgrids.ai', 'r/1', 'ws')).toBe(
      'https://app.fluidgrids.ai/workflows/runs/r%2F1?workspace=ws'
    );
    expect(runUrl('https://app.fluidgrids.ai', 'r1', undefined)).toBe(
      'https://app.fluidgrids.ai/workflows/runs/r1'
    );
  });
});
