import { describe, expect, test } from 'bun:test';
import {
  DEFAULT_API_URL,
  DEFAULT_APP_URL,
  DEFAULT_GLOBAL_API_URL,
  DEFAULT_RESULT_MAX_BYTES,
  DEFAULT_TIMEOUT_MS,
  InputError,
  parseBoolean,
  parseDuration,
  parseTriggerData,
  parseUrl,
  readInputs,
} from '../src/inputs';

function reader(values: Record<string, string>) {
  return (name: string) => values[name] ?? '';
}

const apiKeyInputs = {
  'api-key': 'boff_key',
  'api-secret': 'secret',
  'delegation-id': 'del-1',
  'workflow-key': 'deploy-check',
};

describe('readInputs', () => {
  test('applies defaults with API key credentials', () => {
    const inputs = readInputs(reader(apiKeyInputs));
    expect(inputs.credentials).toEqual({
      kind: 'api-key',
      apiKey: 'boff_key',
      apiSecret: 'secret',
      delegationId: 'del-1',
    });
    expect(inputs.apiUrl).toBe(DEFAULT_API_URL);
    expect(inputs.globalApiUrl).toBe(DEFAULT_GLOBAL_API_URL);
    expect(inputs.appUrl).toBe(DEFAULT_APP_URL);
    expect(inputs.workspaceId).toBeUndefined();
    expect(inputs.wait).toBe(true);
    expect(inputs.timeoutMs).toBe(DEFAULT_TIMEOUT_MS);
    expect(inputs.resultMaxBytes).toBe(DEFAULT_RESULT_MAX_BYTES);
    expect(inputs.summaryResult).toBe(false);
    expect(inputs.triggerData).toBeUndefined();
  });

  test('reads every optional input', () => {
    const inputs = readInputs(
      reader({
        ...apiKeyInputs,
        'workspace-id': ' ws-9 ',
        version: 'v3',
        'trigger-node-id': 'start',
        inputs: '{"sha":"abc"}',
        'idempotency-key': 'deploy-42',
        wait: 'false',
        timeout: '2m',
        'result-max-bytes': '4096',
        'summary-result': 'true',
        'api-url': 'https://api.example.com/workspaces/graphql/',
        'global-api-url': 'https://auth.example.com/global/graphql',
        'app-url': 'https://alphaapp.fluidgrids.ai',
      })
    );
    expect(inputs.workspaceId).toBe('ws-9');
    expect(inputs.version).toBe('v3');
    expect(inputs.triggerNodeId).toBe('start');
    expect(inputs.triggerData).toEqual({ sha: 'abc' });
    expect(inputs.idempotencyKey).toBe('deploy-42');
    expect(inputs.wait).toBe(false);
    expect(inputs.timeoutMs).toBe(120_000);
    expect(inputs.resultMaxBytes).toBe(4096);
    expect(inputs.summaryResult).toBe(true);
    expect(inputs.apiUrl).toBe('https://api.example.com/workspaces/graphql');
  });

  test('accepts an access token with a workspace', () => {
    const inputs = readInputs(reader({ 'access-token': 'tok', 'workspace-id': 'ws', 'workflow-key': 'k' }));
    expect(inputs.credentials).toEqual({ kind: 'access-token', accessToken: 'tok' });
  });

  test('refuses an access token without a workspace', () => {
    expect(() => readInputs(reader({ 'access-token': 'tok', 'workflow-key': 'k' }))).toThrow(
      'Input "workspace-id" is required with "access-token".'
    );
  });

  test('refuses an access token together with an API key', () => {
    expect(() =>
      readInputs(reader({ ...apiKeyInputs, 'access-token': 'tok', 'workspace-id': 'ws' }))
    ).toThrow('not both');
  });

  test('names every missing credential input', () => {
    expect(() => readInputs(reader({ 'workflow-key': 'k', 'api-key': 'x' }))).toThrow(
      'Missing input "api-secret", "delegation-id".'
    );
  });

  test('requires the workflow key', () => {
    expect(() => readInputs(reader({ ...apiKeyInputs, 'workflow-key': ' ' }))).toThrow(
      'Input "workflow-key" is required.'
    );
  });

  test('validates the result size', () => {
    expect(() => readInputs(reader({ ...apiKeyInputs, 'result-max-bytes': 'big' }))).toThrow('whole number');
    expect(() => readInputs(reader({ ...apiKeyInputs, 'result-max-bytes': '100' }))).toThrow('between 256');
    expect(() => readInputs(reader({ ...apiKeyInputs, 'result-max-bytes': '9999999' }))).toThrow(
      'between 256'
    );
  });
});

describe('parseUrl', () => {
  test('requires https except for a local gateway', () => {
    expect(() => parseUrl('api-url', 'http://example.com/graphql')).toThrow('must use https');
    expect(parseUrl('api-url', 'http://localhost:4003/workspaces/graphql')).toBe(
      'http://localhost:4003/workspaces/graphql'
    );
  });

  test('refuses malformed URLs and embedded credentials', () => {
    expect(() => parseUrl('api-url', 'not a url')).toThrow('not a valid URL');
    expect(() => parseUrl('api-url', 'https://user:pw@example.com')).toThrow('must not contain credentials');
  });
});

describe('parseDuration', () => {
  test('reads seconds and units', () => {
    expect(parseDuration('timeout', '600')).toBe(600_000);
    expect(parseDuration('timeout', '90s')).toBe(90_000);
    expect(parseDuration('timeout', '1.5m')).toBe(90_000);
    expect(parseDuration('timeout', '1h')).toBe(3_600_000);
    expect(parseDuration('timeout', '500ms')).toBe(500);
  });

  test('refuses bad, zero and too long durations', () => {
    expect(() => parseDuration('timeout', 'soon')).toThrow(InputError);
    expect(() => parseDuration('timeout', '0')).toThrow('greater than zero');
    expect(() => parseDuration('timeout', '7h')).toThrow('at most 6h');
  });
});

describe('parseBoolean', () => {
  test('reads common spellings and the fallback', () => {
    expect(parseBoolean('wait', 'YES', false)).toBe(true);
    expect(parseBoolean('wait', 'off', true)).toBe(false);
    expect(parseBoolean('wait', '', true)).toBe(true);
    expect(() => parseBoolean('wait', 'maybe', true)).toThrow('true or false');
  });
});

describe('parseTriggerData', () => {
  test('reads a JSON object', () => {
    expect(parseTriggerData('{"a":1}')).toEqual({ a: 1 });
    expect(parseTriggerData('  ')).toBeUndefined();
  });

  test('refuses invalid JSON and non-objects', () => {
    expect(() => parseTriggerData('{')).toThrow('not valid JSON');
    expect(() => parseTriggerData('[1]')).toThrow('must be a JSON object');
    expect(() => parseTriggerData('null')).toThrow('must be a JSON object');
  });
});
