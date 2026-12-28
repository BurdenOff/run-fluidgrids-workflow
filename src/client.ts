/**
 * A small GraphQL client for the FluidGrids public API.
 *
 * It signs in the way any external caller does:
 *
 * 1. `authenticateAPIKey` (global gateway) exchanges the app's API key and
 *    secret for an app token.
 * 2. `exchangeOwnDelegation` (global gateway) turns the app token into an
 *    app-as-user token for the delegation the user granted the app.
 * 3. `issueWorkspaceToken` (workspace gateway) issues the workspace token.
 *
 * Every FluidGrids call then carries both tokens, the workspace id and the
 * product (`x-product-slug` plus the app Origin). Tokens are renewed before
 * they expire and once more if the gateway answers 401, so a long wait never
 * fails on an expired token. Each token is handed to `onSecret` as soon as it
 * is known, so the runner masks it in every later log line.
 */

import type { Credentials } from './inputs';

export const USER_AGENT = 'run-fluidgrids-workflow/1';
/** Renew a token this long before it expires. */
const RENEW_MARGIN_MS = 60_000;
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_ATTEMPTS = 4;

export type FetchFn = (input: string, init: RequestInit) => Promise<Response>;

export interface ClientOptions {
  apiUrl: string;
  globalApiUrl: string;
  appUrl: string;
  credentials: Credentials;
  workspaceId?: string;
  /** Called with every secret value the client learns (tokens), to mask it. */
  onSecret: (value: string) => void;
  fetch?: FetchFn;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** An error from the FluidGrids API, with the GraphQL error code when there is one. */
export class FluidGridsApiError extends Error {
  readonly code?: string;
  readonly status?: number;
  readonly transient: boolean;

  constructor(message: string, options: { code?: string; status?: number; transient?: boolean } = {}) {
    super(message);
    this.name = 'FluidGridsApiError';
    this.code = options.code;
    this.status = options.status;
    this.transient = options.transient ?? false;
  }
}

interface GraphQLErrorEntry {
  message?: unknown;
  path?: unknown;
  extensions?: { code?: unknown };
}

interface GraphQLBody<T> {
  data?: T | null;
  errors?: GraphQLErrorEntry[];
}

const UNAUTHENTICATED_CODES = new Set(['UNAUTHENTICATED', 'INVALID_TOKEN', 'TOKEN_EXPIRED']);

/**
 * What the workspace gateway answers, with HTTP 404 and the code NOT_FOUND, when the tenant registry
 * does not know the workspace or organization (BOFF-35698). Right after a workspace was created the
 * registry can lag for a moment, so the answer is retried like a 5xx (BOFF-36385).
 */
const ROUTING_NOT_FOUND_MESSAGES = new Set([
  'Workspace not found',
  'Organization not found',
  'Tenant not found',
]);
const ROUTING_NOT_FOUND_MESSAGE =
  'The workspace was not found. If it was created a moment ago, run the job again in a few seconds; otherwise check "workspace-id".';

const AUTHENTICATE_API_KEY = `
  mutation FluidGridsActionAuthenticateApiKey($input: APIKeyInput!) {
    authenticateAPIKey(input: $input) { success token expiresIn error }
  }
`;

const EXCHANGE_OWN_DELEGATION = `
  mutation FluidGridsActionExchangeDelegation($input: ExchangeOwnDelegationInput!) {
    exchangeOwnDelegation(input: $input) { accessToken expiresIn allowedWorkspaceIds }
  }
`;

const ISSUE_WORKSPACE_TOKEN = `
  mutation FluidGridsActionIssueWorkspaceToken($input: IssueWorkspaceTokenInput!) {
    issueWorkspaceToken(input: $input) { success token expiresAt error { code message } }
  }
`;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function firstError(errors: GraphQLErrorEntry[] | undefined): { message: string; code?: string } {
  const entry = errors?.[0];
  const message =
    typeof entry?.message === 'string' && entry.message !== '' ? entry.message : 'Unknown error';
  const code = typeof entry?.extensions?.code === 'string' ? entry.extensions.code : undefined;
  return { message, code };
}

function isRoutingNotFound(status: number, errors: GraphQLErrorEntry[]): boolean {
  return (
    status === 404 &&
    errors.every(
      (entry) =>
        entry.path === undefined &&
        entry.extensions?.code === 'NOT_FOUND' &&
        typeof entry.message === 'string' &&
        ROUTING_NOT_FOUND_MESSAGES.has(entry.message)
    )
  );
}

export class FluidGridsClient {
  private readonly options: ClientOptions;
  private readonly fetchFn: FetchFn;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly origin: string;

  private accessToken?: string;
  private accessExpiresAt = Number.POSITIVE_INFINITY;
  private workspaceToken?: string;
  private workspaceExpiresAt = 0;
  private resolvedWorkspaceId?: string;

  constructor(options: ClientOptions) {
    this.options = options;
    this.fetchFn = options.fetch ?? ((input, init) => fetch(input, init));
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? defaultSleep;
    this.origin = new URL(options.appUrl).origin;
    this.resolvedWorkspaceId = options.workspaceId;
  }

  /** The workspace the client acts in (known after `authenticate`). */
  get workspaceId(): string | undefined {
    return this.resolvedWorkspaceId;
  }

  /** Signs in and issues the workspace token. */
  async authenticate(): Promise<void> {
    await this.signIn();
    await this.issueWorkspaceToken();
  }

  /**
   * Runs one FluidGrids operation on the workspace gateway.
   *
   * `retry` allows retries on network errors and 5xx answers; only pass it for
   * reads and for mutations that carry an idempotency key.
   */
  async request<T>(query: string, variables: Record<string, unknown>, retry: boolean): Promise<T> {
    let renewedAfter401 = false;
    for (let attempt = 1; ; attempt += 1) {
      await this.ensureFreshTokens();
      try {
        return await this.post<T>(this.options.apiUrl, query, variables, this.workspaceHeaders());
      } catch (error) {
        if (!(error instanceof FluidGridsApiError)) throw error;
        if (error.status === 401 && !renewedAfter401) {
          // The tokens were revoked or expired early: sign in again once.
          renewedAfter401 = true;
          this.accessToken = undefined;
          this.workspaceToken = undefined;
          attempt -= 1;
          continue;
        }
        if (!retry || !error.transient || attempt >= MAX_ATTEMPTS) throw error;
        await this.sleep(1000 * 2 ** (attempt - 1));
      }
    }
  }

  private workspaceHeaders(): Record<string, string> {
    return {
      authorization: `Bearer ${this.accessToken as string}`,
      'x-workspace-authorization': `Bearer ${this.workspaceToken as string}`,
      'x-workspace-id': this.resolvedWorkspaceId as string,
      'x-product-slug': 'fluidgrids',
      origin: this.origin,
    };
  }

  private async ensureFreshTokens(): Promise<void> {
    const now = this.now();
    if (this.accessToken === undefined || this.accessExpiresAt - RENEW_MARGIN_MS <= now) {
      await this.signIn();
      await this.issueWorkspaceToken();
      return;
    }
    if (this.workspaceToken === undefined || this.workspaceExpiresAt - RENEW_MARGIN_MS <= now) {
      await this.issueWorkspaceToken();
    }
  }

  private remember(token: string): string {
    this.options.onSecret(token);
    return token;
  }

  private async signIn(): Promise<void> {
    const { credentials } = this.options;
    if (credentials.kind === 'access-token') {
      this.accessToken = this.remember(credentials.accessToken);
      this.accessExpiresAt = Number.POSITIVE_INFINITY;
      return;
    }

    const auth = await this.withRetry(() =>
      this.post<{
        authenticateAPIKey: { success: boolean; token: string | null; error: string | null };
      }>(
        this.options.globalApiUrl,
        AUTHENTICATE_API_KEY,
        { input: { apiKey: credentials.apiKey, apiSecret: credentials.apiSecret } },
        {}
      )
    );
    const appToken = auth.authenticateAPIKey.token;
    if (!auth.authenticateAPIKey.success || !appToken) {
      throw new FluidGridsApiError(
        `The API key was not accepted: ${auth.authenticateAPIKey.error ?? 'no token returned'}.`,
        { code: 'INVALID_CREDENTIALS' }
      );
    }
    this.remember(appToken);

    const exchanged = await this.withRetry(() =>
      this.post<{
        exchangeOwnDelegation: { accessToken: string; expiresIn: number; allowedWorkspaceIds: string[] };
      }>(
        this.options.globalApiUrl,
        EXCHANGE_OWN_DELEGATION,
        { input: { delegationId: credentials.delegationId } },
        { authorization: `Bearer ${appToken}` }
      )
    ).catch((error: unknown) => {
      if (error instanceof FluidGridsApiError && error.code === 'NOT_FOUND') {
        throw new FluidGridsApiError(
          'The delegation was not found for this app. Check "delegation-id": it must belong to the ' +
            "API key's app, be active, have an expiry date and name specific workspaces.",
          { code: 'NOT_FOUND' }
        );
      }
      throw error;
    });
    const delegated = exchanged.exchangeOwnDelegation;
    this.accessToken = this.remember(delegated.accessToken);
    this.accessExpiresAt = this.now() + delegated.expiresIn * 1000;
    this.workspaceToken = undefined;

    const allowed = delegated.allowedWorkspaceIds;
    if (this.resolvedWorkspaceId === undefined) {
      if (allowed.length !== 1) {
        throw new FluidGridsApiError(
          `The delegation covers ${allowed.length} workspaces; set "workspace-id" to choose one.`,
          { code: 'WORKSPACE_REQUIRED' }
        );
      }
      this.resolvedWorkspaceId = allowed[0];
    } else if (allowed.length > 0 && !allowed.includes(this.resolvedWorkspaceId)) {
      throw new FluidGridsApiError(
        'The delegation does not cover the workspace in "workspace-id". Grant the app access to it.',
        { code: 'FORBIDDEN' }
      );
    }
  }

  private async issueWorkspaceToken(): Promise<void> {
    const workspaceId = this.resolvedWorkspaceId as string;
    const issued = await this.withRetry(() =>
      this.post<{
        issueWorkspaceToken: {
          success: boolean;
          token: string | null;
          expiresAt: string | null;
          error: { code: string; message: string } | null;
        };
      }>(
        this.options.apiUrl,
        ISSUE_WORKSPACE_TOKEN,
        { input: { workspaceId } },
        { authorization: `Bearer ${this.accessToken as string}`, 'x-workspace-id': workspaceId }
      )
    );
    const result = issued.issueWorkspaceToken;
    if (!result.success || !result.token) {
      throw new FluidGridsApiError(
        `No workspace token for workspace ${workspaceId}: ${result.error?.message ?? 'unknown reason'}.`,
        { code: result.error?.code ?? 'WORKSPACE_TOKEN_FAILED' }
      );
    }
    this.workspaceToken = this.remember(result.token);
    const expiresAt = result.expiresAt ? Date.parse(result.expiresAt) : Number.NaN;
    // Without a readable expiry, renew after five minutes.
    this.workspaceExpiresAt = Number.isNaN(expiresAt) ? this.now() + 5 * 60_000 : expiresAt;
  }

  /** Retries an idempotent sign-in step on network errors and 5xx answers. */
  private async withRetry<T>(call: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await call();
      } catch (error) {
        if (!(error instanceof FluidGridsApiError) || !error.transient || attempt >= MAX_ATTEMPTS) {
          throw error;
        }
        await this.sleep(1000 * 2 ** (attempt - 1));
      }
    }
  }

  private async post<T>(
    url: string,
    query: string,
    variables: Record<string, unknown>,
    headers: Record<string, string>
  ): Promise<T> {
    let response: Response;
    try {
      response = await this.fetchFn(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          'user-agent': USER_AGENT,
          ...headers,
        },
        body: JSON.stringify({ query, variables }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        // Never follow a redirect: it could carry the tokens or the API secret to another host.
        redirect: 'error',
      });
    } catch (error) {
      // Only the reason is reported: the request itself (and its variables) never is.
      const reason = error instanceof Error ? error.name : 'Error';
      throw new FluidGridsApiError(`Could not reach ${new URL(url).host} (${reason}).`, {
        transient: true,
      });
    }

    let body: GraphQLBody<T> | undefined;
    try {
      body = (await response.json()) as GraphQLBody<T>;
    } catch {
      body = undefined;
    }

    if (body?.errors !== undefined && body.errors.length > 0) {
      const { message, code } = firstError(body.errors);
      const status =
        response.status === 200 && code !== undefined && UNAUTHENTICATED_CODES.has(code)
          ? 401
          : response.status;
      const routingNotFound = isRoutingNotFound(response.status, body.errors);
      throw new FluidGridsApiError(routingNotFound ? ROUTING_NOT_FOUND_MESSAGE : message, {
        code,
        status,
        transient: routingNotFound || (response.status >= 500 && response.status !== 501),
      });
    }
    if (!response.ok || body?.data === undefined || body.data === null) {
      throw new FluidGridsApiError(`${new URL(url).host} answered HTTP ${response.status} without data.`, {
        status: response.status,
        transient: response.status >= 500 || response.status === 408,
      });
    }
    return body.data;
  }
}
