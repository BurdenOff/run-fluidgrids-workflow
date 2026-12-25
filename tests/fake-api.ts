/**
 * A scripted fake of the FluidGrids gateways for tests: each GraphQL
 * operation (by its operation name) answers from a queue or a handler, and
 * every request is recorded with its headers and variables.
 */

import type { FetchFn } from '../src/client';

export interface RecordedRequest {
  url: string;
  operation: string;
  headers: Record<string, string>;
  variables: Record<string, unknown>;
}

export type Reply =
  { status?: number; body: unknown } | { networkError: true } | { rawText: string; status: number };

type Handler = (request: RecordedRequest) => Reply;

export const GLOBAL = 'https://graphql.example.test/global/graphql';
export const WSPACE = 'https://graphqlworkspaces.example.test/workspaces/graphql';
export const APP = 'https://app.example.test';
export const WORKSPACE_ID = 'ws-1';

export function data(payload: unknown, status = 200): Reply {
  return { status, body: { data: payload } };
}

export function gqlError(message: string, code?: string, status = 200): Reply {
  return { status, body: { data: null, errors: [{ message, extensions: code ? { code } : {} }] } };
}

export class FakeApi {
  readonly requests: RecordedRequest[] = [];
  private readonly handlers = new Map<string, Handler[]>();
  private readonly fallbacks = new Map<string, Handler>();

  /** Answers the next call of `operation` once (queued in order). */
  once(operation: string, reply: Reply | Handler): this {
    const handler: Handler = typeof reply === 'function' ? reply : () => reply;
    const queue = this.handlers.get(operation) ?? [];
    queue.push(handler);
    this.handlers.set(operation, queue);
    return this;
  }

  /** Answers every call of `operation` not covered by `once`. */
  always(operation: string, reply: Reply | Handler): this {
    this.fallbacks.set(operation, typeof reply === 'function' ? reply : () => reply);
    return this;
  }

  calls(operation: string): RecordedRequest[] {
    return this.requests.filter((request) => request.operation === operation);
  }

  readonly fetch: FetchFn = async (url, init) => {
    const body = JSON.parse(String(init.body)) as { query: string; variables: Record<string, unknown> };
    const operation = /(?:query|mutation)\s+(\w+)/.exec(body.query)?.[1] ?? 'anonymous';
    const headers = Object.fromEntries(
      Object.entries((init.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v])
    );
    const request: RecordedRequest = { url, operation, headers, variables: body.variables };
    this.requests.push(request);

    const queued = this.handlers.get(operation)?.shift();
    const handler = queued ?? this.fallbacks.get(operation);
    if (!handler) throw new Error(`FakeApi: no reply scripted for ${operation}`);
    const reply = handler(request);
    if ('networkError' in reply) throw new TypeError('fetch failed');
    if ('rawText' in reply) return new Response(reply.rawText, { status: reply.status });
    return new Response(JSON.stringify(reply.body), {
      status: reply.status ?? 200,
      headers: { 'content-type': 'application/json' },
    });
  };

  /** Scripts a successful API-key sign-in for one workspace. */
  signInOk(options: { allowed?: string[]; workspaceExpiresAt?: string | null } = {}): this {
    return this.always(
      'FluidGridsActionAuthenticateApiKey',
      data({
        authenticateAPIKey: { success: true, token: 'app-token-1', expiresIn: 86400, error: null },
      })
    )
      .always(
        'FluidGridsActionExchangeDelegation',
        data({
          exchangeOwnDelegation: {
            accessToken: 'delegated-token-1',
            expiresIn: 86400,
            allowedWorkspaceIds: options.allowed ?? [WORKSPACE_ID],
          },
        })
      )
      .always(
        'FluidGridsActionIssueWorkspaceToken',
        data({
          issueWorkspaceToken: {
            success: true,
            token: 'workspace-token-1',
            expiresAt:
              options.workspaceExpiresAt === undefined
                ? '2100-01-01T00:00:00.000Z'
                : options.workspaceExpiresAt,
            error: null,
          },
        })
      );
  }
}

export function nodeState(
  nodeId: string,
  status: string,
  output: unknown,
  endTime: string,
  nodeType = 'internal:code'
) {
  return { nodeId, nodeType, status, output, endTime };
}
