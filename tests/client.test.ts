import { describe, expect, test } from 'bun:test';
import { FluidGridsApiError, FluidGridsClient, USER_AGENT } from '../src/client';
import type { Credentials } from '../src/inputs';
import { APP, FakeApi, GLOBAL, WORKSPACE_ID, WSPACE, data, gqlError } from './fake-api';

const apiKey: Credentials = { kind: 'api-key', apiKey: 'boff_k', apiSecret: 's3cret', delegationId: 'del-1' };
const PING = 'query FluidGridsActionPing { ping }';

function makeClient(
  api: FakeApi,
  overrides: Partial<ConstructorParameters<typeof FluidGridsClient>[0]> = {}
) {
  const secrets: string[] = [];
  const sleeps: number[] = [];
  let clock = 1_000_000;
  const client = new FluidGridsClient({
    apiUrl: WSPACE,
    globalApiUrl: GLOBAL,
    appUrl: APP,
    credentials: apiKey,
    onSecret: (value) => secrets.push(value),
    fetch: api.fetch,
    now: () => clock,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    ...overrides,
  });
  return {
    client,
    secrets,
    sleeps,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

describe('FluidGridsClient sign-in', () => {
  test('exchanges the API key, the delegation and the workspace token, and masks each token', async () => {
    const api = new FakeApi().signInOk();
    const { client, secrets } = makeClient(api);
    await client.authenticate();

    expect(api.requests.map((r) => [r.url, r.operation])).toEqual([
      [GLOBAL, 'FluidGridsActionAuthenticateApiKey'],
      [GLOBAL, 'FluidGridsActionExchangeDelegation'],
      [WSPACE, 'FluidGridsActionIssueWorkspaceToken'],
    ]);
    const [auth, exchange, issue] = api.requests;
    expect(auth?.variables).toEqual({ input: { apiKey: 'boff_k', apiSecret: 's3cret' } });
    expect(auth?.headers.authorization).toBeUndefined();
    expect(auth?.headers['user-agent']).toBe(USER_AGENT);
    expect(exchange?.headers.authorization).toBe('Bearer app-token-1');
    expect(exchange?.variables).toEqual({ input: { delegationId: 'del-1' } });
    expect(issue?.headers.authorization).toBe('Bearer delegated-token-1');
    expect(issue?.headers['x-workspace-id']).toBe(WORKSPACE_ID);
    expect(client.workspaceId).toBe(WORKSPACE_ID);
    expect(secrets).toEqual(['app-token-1', 'delegated-token-1', 'workspace-token-1']);
  });

  test('sends both tokens, the workspace and the product on FluidGrids calls', async () => {
    const api = new FakeApi().signInOk().always('FluidGridsActionPing', data({ ping: true }));
    const { client } = makeClient(api);
    await client.authenticate();
    await client.request(PING, {}, false);

    const ping = api.calls('FluidGridsActionPing')[0];
    expect(ping?.headers).toMatchObject({
      authorization: 'Bearer delegated-token-1',
      'x-workspace-authorization': 'Bearer workspace-token-1',
      'x-workspace-id': WORKSPACE_ID,
      'x-product-slug': 'fluidgrids',
      origin: APP,
    });
  });

  test('uses an access token as given', async () => {
    const api = new FakeApi().signInOk();
    const { client, secrets } = makeClient(api, {
      credentials: { kind: 'access-token', accessToken: 'user-token' },
      workspaceId: 'ws-7',
    });
    await client.authenticate();
    expect(api.requests.map((r) => r.operation)).toEqual(['FluidGridsActionIssueWorkspaceToken']);
    expect(api.requests[0]?.headers.authorization).toBe('Bearer user-token');
    expect(secrets).toContain('user-token');
  });

  test('reports a rejected API key', async () => {
    const api = new FakeApi().always(
      'FluidGridsActionAuthenticateApiKey',
      data({ authenticateAPIKey: { success: false, token: null, expiresIn: null, error: 'revoked' } })
    );
    const { client } = makeClient(api);
    await expect(client.authenticate()).rejects.toThrow('The API key was not accepted: revoked.');
  });

  test('reports a rejected API key without a reason', async () => {
    const api = new FakeApi().always(
      'FluidGridsActionAuthenticateApiKey',
      data({ authenticateAPIKey: { success: true, token: null, expiresIn: null, error: null } })
    );
    const { client } = makeClient(api);
    await expect(client.authenticate()).rejects.toThrow('no token returned');
  });

  test('explains an unknown delegation', async () => {
    const api = new FakeApi()
      .signInOk()
      .always('FluidGridsActionExchangeDelegation', gqlError('Not found', 'NOT_FOUND', 404));
    const { client } = makeClient(api);
    await expect(client.authenticate()).rejects.toThrow('The delegation was not found for this app.');
  });

  test('passes other delegation errors through', async () => {
    const api = new FakeApi()
      .signInOk()
      .always(
        'FluidGridsActionExchangeDelegation',
        gqlError('Requested scopes must be within', 'VALIDATION_ERROR')
      );
    const { client } = makeClient(api);
    await expect(client.authenticate()).rejects.toThrow('Requested scopes must be within');
  });

  test('asks for a workspace when the delegation covers several', async () => {
    const api = new FakeApi().signInOk({ allowed: ['a', 'b'] });
    const { client } = makeClient(api);
    await expect(client.authenticate()).rejects.toThrow('covers 2 workspaces');
  });

  test('refuses a workspace the delegation does not cover', async () => {
    const api = new FakeApi().signInOk({ allowed: ['a'] });
    const { client } = makeClient(api, { workspaceId: 'b' });
    await expect(client.authenticate()).rejects.toThrow('does not cover the workspace');
  });

  test('accepts a chosen workspace the delegation covers', async () => {
    const api = new FakeApi().signInOk({ allowed: ['a', 'b'] });
    const { client } = makeClient(api, { workspaceId: 'b' });
    await client.authenticate();
    expect(client.workspaceId).toBe('b');
  });

  test('reports a refused workspace token', async () => {
    const api = new FakeApi().signInOk().always(
      'FluidGridsActionIssueWorkspaceToken',
      data({
        issueWorkspaceToken: {
          success: false,
          token: null,
          expiresAt: null,
          error: { code: 'NOT_A_MEMBER', message: 'Not a member' },
        },
      })
    );
    const { client } = makeClient(api);
    const error = await client.authenticate().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(FluidGridsApiError);
    expect((error as FluidGridsApiError).code).toBe('NOT_A_MEMBER');
    expect((error as Error).message).toContain('Not a member');
  });

  test('reports a refused workspace token without details', async () => {
    const api = new FakeApi()
      .signInOk()
      .always(
        'FluidGridsActionIssueWorkspaceToken',
        data({ issueWorkspaceToken: { success: false, token: null, expiresAt: null, error: null } })
      );
    const { client } = makeClient(api);
    const error = (await client.authenticate().catch((e: unknown) => e)) as FluidGridsApiError;
    expect(error.code).toBe('WORKSPACE_TOKEN_FAILED');
  });
});

describe('FluidGridsClient requests', () => {
  test('renews the workspace token before it expires', async () => {
    const api = new FakeApi()
      .signInOk({ workspaceExpiresAt: new Date(1_000_000 + 120_000).toISOString() })
      .always('FluidGridsActionPing', data({ ping: true }));
    const { client, advance } = makeClient(api);
    await client.authenticate();
    await client.request(PING, {}, false);
    expect(api.calls('FluidGridsActionIssueWorkspaceToken')).toHaveLength(1);
    advance(90_000);
    await client.request(PING, {}, false);
    expect(api.calls('FluidGridsActionIssueWorkspaceToken')).toHaveLength(2);
    expect(api.calls('FluidGridsActionExchangeDelegation')).toHaveLength(1);
  });

  test('renews a workspace token whose expiry it cannot read after five minutes', async () => {
    const api = new FakeApi()
      .signInOk({ workspaceExpiresAt: null })
      .always('FluidGridsActionPing', data({ ping: 1 }));
    const { client, advance } = makeClient(api);
    await client.authenticate();
    advance(4 * 60_000 + 30_000);
    await client.request(PING, {}, false);
    expect(api.calls('FluidGridsActionIssueWorkspaceToken')).toHaveLength(2);
  });

  test('signs in again when the delegated token is about to expire', async () => {
    const api = new FakeApi().signInOk().always('FluidGridsActionPing', data({ ping: 1 }));
    const { client, advance } = makeClient(api);
    await client.authenticate();
    advance(86_400_000);
    await client.request(PING, {}, false);
    expect(api.calls('FluidGridsActionExchangeDelegation')).toHaveLength(2);
  });

  test('signs in on the first request when authenticate was not called', async () => {
    const api = new FakeApi().signInOk().always('FluidGridsActionPing', data({ ping: 1 }));
    const { client } = makeClient(api);
    expect(await client.request<{ ping: number }>(PING, {}, false)).toEqual({ ping: 1 });
    expect(api.calls('FluidGridsActionAuthenticateApiKey')).toHaveLength(1);
  });

  test('signs in again once after a 401 and retries', async () => {
    const api = new FakeApi()
      .signInOk()
      .once('FluidGridsActionPing', gqlError('Dual-token authentication failed', 'UNAUTHENTICATED', 401))
      .always('FluidGridsActionPing', data({ ping: 'ok' }));
    const { client } = makeClient(api);
    await client.authenticate();
    expect(await client.request<{ ping: string }>(PING, {}, false)).toEqual({ ping: 'ok' });
    expect(api.calls('FluidGridsActionAuthenticateApiKey')).toHaveLength(2);
  });

  test('treats an UNAUTHENTICATED error in a 200 answer as a 401', async () => {
    const api = new FakeApi()
      .signInOk()
      .once('FluidGridsActionPing', gqlError('expired', 'UNAUTHENTICATED'))
      .always('FluidGridsActionPing', data({ ping: 'ok' }));
    const { client } = makeClient(api);
    await client.authenticate();
    expect(await client.request<{ ping: string }>(PING, {}, false)).toEqual({ ping: 'ok' });
  });

  test('gives up after a second 401', async () => {
    const api = new FakeApi()
      .signInOk()
      .always('FluidGridsActionPing', gqlError('Dual-token authentication failed', 'UNAUTHENTICATED', 401));
    const { client } = makeClient(api);
    await client.authenticate();
    const error = (await client.request(PING, {}, false).catch((e: unknown) => e)) as FluidGridsApiError;
    expect(error.status).toBe(401);
    expect(error.message).toBe('Dual-token authentication failed');
  });

  test('retries network errors and 5xx answers with backoff when allowed', async () => {
    const api = new FakeApi()
      .signInOk()
      .once('FluidGridsActionPing', { networkError: true })
      .once('FluidGridsActionPing', gqlError('upstream down', 'INTERNAL_SERVER_ERROR', 502))
      .always('FluidGridsActionPing', data({ ping: 'ok' }));
    const { client, sleeps } = makeClient(api);
    await client.authenticate();
    expect(await client.request<{ ping: string }>(PING, {}, true)).toEqual({ ping: 'ok' });
    expect(sleeps).toEqual([1000, 2000]);
  });

  test('stops retrying after four attempts', async () => {
    const api = new FakeApi().signInOk().always('FluidGridsActionPing', { networkError: true });
    const { client, sleeps } = makeClient(api);
    await client.authenticate();
    await expect(client.request(PING, {}, true)).rejects.toThrow(
      'Could not reach graphqlworkspaces.example.test (TypeError).'
    );
    await Bun.sleep(0);
    expect(sleeps.length).toBeLessThanOrEqual(3);
  });

  test('does not retry when retries are not allowed', async () => {
    const api = new FakeApi().signInOk().always('FluidGridsActionPing', { networkError: true });
    const { client } = makeClient(api);
    await client.authenticate();
    await client.request(PING, {}, false).catch(() => undefined);
    expect(api.calls('FluidGridsActionPing')).toHaveLength(1);
  });

  test('does not retry a client error', async () => {
    const api = new FakeApi()
      .signInOk()
      .always('FluidGridsActionPing', gqlError('Invalid input', 'BAD_USER_INPUT', 400));
    const { client } = makeClient(api);
    await client.authenticate();
    const error = (await client.request(PING, {}, true).catch((e: unknown) => e)) as FluidGridsApiError;
    expect(error.code).toBe('BAD_USER_INPUT');
    expect(error.transient).toBe(false);
    expect(api.calls('FluidGridsActionPing')).toHaveLength(1);
  });

  test('retries the gateway\'s "Workspace not found" right after creation (BOFF-36385)', async () => {
    const api = new FakeApi()
      .signInOk()
      .once('FluidGridsActionPing', gqlError('Workspace not found', 'NOT_FOUND', 404))
      .once('FluidGridsActionPing', gqlError('Workspace not found', 'NOT_FOUND', 404))
      .always('FluidGridsActionPing', data({ ping: true }));
    const { client, sleeps } = makeClient(api);
    await client.authenticate();
    await expect(client.request(PING, {}, true)).resolves.toEqual({ ping: true });
    expect(api.calls('FluidGridsActionPing')).toHaveLength(3);
    expect(sleeps).toEqual([1000, 2000]);
  });

  test('gives a clear message once the "Workspace not found" retries are used up', async () => {
    const api = new FakeApi()
      .signInOk()
      .always('FluidGridsActionPing', gqlError('Workspace not found', 'NOT_FOUND', 404));
    const { client, sleeps } = makeClient(api);
    await client.authenticate();
    const error = (await client.request(PING, {}, true).catch((e: unknown) => e)) as FluidGridsApiError;
    expect(error.code).toBe('NOT_FOUND');
    expect(error.status).toBe(404);
    expect(error.message).toContain('The workspace was not found');
    expect(error.message).toContain('workspace-id');
    expect(api.calls('FluidGridsActionPing')).toHaveLength(4);
    expect(sleeps.reduce((sum, ms) => sum + ms, 0)).toBeLessThanOrEqual(10_000);
  });

  test('retries the workspace token while the gateway does not know the workspace yet', async () => {
    const api = new FakeApi()
      .once('FluidGridsActionIssueWorkspaceToken', gqlError('Workspace not found', 'NOT_FOUND', 404))
      .signInOk();
    const { client, sleeps } = makeClient(api);
    await client.authenticate();
    expect(api.calls('FluidGridsActionIssueWorkspaceToken')).toHaveLength(2);
    expect(sleeps).toEqual([1000]);
  });

  test('does not retry a NOT_FOUND from a resolver or with another message', async () => {
    const api = new FakeApi()
      .signInOk()
      .once('FluidGridsActionPing', {
        status: 404,
        body: {
          data: null,
          errors: [{ message: 'Workspace not found', path: ['ping'], extensions: { code: 'NOT_FOUND' } }],
        },
      })
      .always('FluidGridsActionPing', gqlError('Workflow not found', 'NOT_FOUND', 404));
    const { client } = makeClient(api);
    await client.authenticate();
    const first = (await client.request(PING, {}, true).catch((e: unknown) => e)) as FluidGridsApiError;
    expect(first.transient).toBe(false);
    expect(first.message).toBe('Workspace not found');
    const second = (await client.request(PING, {}, true).catch((e: unknown) => e)) as FluidGridsApiError;
    expect(second.transient).toBe(false);
    expect(second.message).toBe('Workflow not found');
    expect(api.calls('FluidGridsActionPing')).toHaveLength(2);
  });

  test('reports an answer without data', async () => {
    const api = new FakeApi()
      .signInOk()
      .once('FluidGridsActionPing', { rawText: '<html>bad gateway</html>', status: 503 })
      .always('FluidGridsActionPing', { rawText: 'oops', status: 418 });
    const { client } = makeClient(api);
    await client.authenticate();
    const error = (await client.request(PING, {}, true).catch((e: unknown) => e)) as FluidGridsApiError;
    expect(error.message).toBe('graphqlworkspaces.example.test answered HTTP 418 without data.');
    expect(api.calls('FluidGridsActionPing')).toHaveLength(2);
  });

  test('uses a default message for an error without one', async () => {
    const api = new FakeApi().signInOk().always('FluidGridsActionPing', { body: { errors: [{}] } });
    const { client } = makeClient(api);
    await client.authenticate();
    await expect(client.request(PING, {}, false)).rejects.toThrow('Unknown error');
  });

  test('retries sign-in steps on transient failures', async () => {
    const api = new FakeApi().once('FluidGridsActionAuthenticateApiKey', { networkError: true }).signInOk();
    const { client, sleeps } = makeClient(api);
    await client.authenticate();
    expect(sleeps).toEqual([1000]);
  });

  test('does not retry a sign-in step that failed for good', async () => {
    const api = new FakeApi().always(
      'FluidGridsActionAuthenticateApiKey',
      gqlError('Invalid API key', 'INVALID_CREDENTIALS')
    );
    const { client } = makeClient(api);
    await expect(client.authenticate()).rejects.toThrow('Invalid API key');
    await Bun.sleep(0);
    expect(api.calls('FluidGridsActionAuthenticateApiKey')).toHaveLength(1);
  });

  test('never puts request variables in error messages', async () => {
    const api = new FakeApi().always('FluidGridsActionAuthenticateApiKey', { networkError: true });
    const { client } = makeClient(api, { sleep: async () => undefined });
    const error = (await client.authenticate().catch((e: unknown) => e)) as Error;
    expect(error.message).not.toContain('s3cret');
    expect(error.message).not.toContain('boff_k');
  });
});

describe('FluidGridsClient transport', () => {
  test('never follows redirects', async () => {
    const api = new FakeApi().signInOk();
    const redirects: Array<RequestInit['redirect']> = [];
    const { client } = makeClient(api, {
      fetch: (url, init) => {
        redirects.push(init.redirect);
        return api.fetch(url, init);
      },
    });
    await client.authenticate();
    expect(redirects).toEqual(['error', 'error', 'error']);
  });
});

describe('FluidGridsClient defaults', () => {
  test('uses the global fetch and a real timer for backoff', async () => {
    const api = new FakeApi().once('FluidGridsActionAuthenticateApiKey', { networkError: true }).signInOk();
    const original = globalThis.fetch;
    globalThis.fetch = ((input: string, init: RequestInit) => api.fetch(input, init)) as typeof fetch;
    try {
      const client = new FluidGridsClient({
        apiUrl: WSPACE,
        globalApiUrl: GLOBAL,
        appUrl: APP,
        credentials: apiKey,
        onSecret: () => undefined,
      });
      const started = Date.now();
      await client.authenticate();
      expect(Date.now() - started).toBeGreaterThanOrEqual(900);
      expect(api.calls('FluidGridsActionAuthenticateApiKey')).toHaveLength(2);
    } finally {
      globalThis.fetch = original;
    }
  });
});
