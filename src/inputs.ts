/**
 * Reads and validates the action inputs.
 *
 * Everything that can be wrong with an input is reported here, before any
 * network call, so a misconfigured workflow fails fast with a message that
 * names the input to fix.
 */

/** How the action proves who it is. */
export type Credentials =
  | {
      kind: 'api-key';
      apiKey: string;
      apiSecret: string;
      delegationId: string;
    }
  | {
      kind: 'access-token';
      accessToken: string;
    };

export interface ActionInputs {
  credentials: Credentials;
  /** Workspace gateway GraphQL endpoint. */
  apiUrl: string;
  /** Global gateway GraphQL endpoint (sign-in and token exchange). */
  globalApiUrl: string;
  /** FluidGrids web app, used for run links and as the request Origin. */
  appUrl: string;
  /** Workspace to run in; resolved from the delegation when empty. */
  workspaceId?: string;
  workflowKey: string;
  /** Exact version; when empty the active version, else the newest one. */
  version?: string;
  /** Trigger node to start from; when empty the workflow's single manual trigger. */
  triggerNodeId?: string;
  /** Payload handed to the trigger node. */
  triggerData?: Record<string, unknown>;
  idempotencyKey?: string;
  wait: boolean;
  /** Overall wait budget, in milliseconds. */
  timeoutMs: number;
  /** Largest `result` output, in bytes of UTF-8. */
  resultMaxBytes: number;
  /** Whether the job summary shows the run's result. */
  summaryResult: boolean;
}

/** Reads one input by its action.yml name; returns '' when unset. */
export type InputReader = (name: string) => string;

export class InputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InputError';
  }
}

export const DEFAULT_API_URL = 'https://graphqlworkspaces.burdenoff.com/workspaces/graphql';
export const DEFAULT_GLOBAL_API_URL = 'https://graphql.burdenoff.com/global/graphql';
export const DEFAULT_APP_URL = 'https://app.fluidgrids.ai';
export const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
export const DEFAULT_RESULT_MAX_BYTES = 32 * 1024;
/** GitHub caps a job's outputs at 1 MiB in total; keep one output well below it. */
const RESULT_MAX_BYTES_CEILING = 512 * 1024;
/** Room for the truncation envelope ({"truncated":true,"bytes":...,"preview":"..."}). */
const RESULT_MAX_BYTES_FLOOR = 256;
/** A run cannot outlive a GitHub job (6 h on hosted runners). */
const TIMEOUT_CEILING_MS = 6 * 60 * 60 * 1000;
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

function trimmed(read: InputReader, name: string): string {
  return read(name).trim();
}

function optional(read: InputReader, name: string): string | undefined {
  const value = trimmed(read, name);
  return value === '' ? undefined : value;
}

/** Parses an http(s) URL; plain http is only allowed for a local gateway. */
export function parseUrl(name: string, value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new InputError(`Input "${name}" is not a valid URL.`);
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOCAL_HOSTS.has(url.hostname))) {
    throw new InputError(`Input "${name}" must use https.`);
  }
  if (url.username || url.password) {
    throw new InputError(`Input "${name}" must not contain credentials.`);
  }
  return url.toString().replace(/\/+$/, '');
}

/**
 * Parses a duration: a number of seconds ("600") or a number with a unit
 * ("90s", "10m", "1h"). Returns milliseconds.
 */
export function parseDuration(name: string, value: string): number {
  const match = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h)?$/i.exec(value.trim());
  if (!match) {
    throw new InputError(`Input "${name}" must be a number of seconds or a duration such as 90s, 10m or 1h.`);
  }
  const amount = Number(match[1]);
  const unit = (match[2] ?? 's').toLowerCase();
  const factor = unit === 'ms' ? 1 : unit === 's' ? 1000 : unit === 'm' ? 60_000 : 3_600_000;
  const ms = Math.round(amount * factor);
  if (ms <= 0) {
    throw new InputError(`Input "${name}" must be greater than zero.`);
  }
  if (ms > TIMEOUT_CEILING_MS) {
    throw new InputError(`Input "${name}" must be at most 6h.`);
  }
  return ms;
}

export function parseBoolean(name: string, value: string, fallback: boolean): boolean {
  const normalized = value.trim().toLowerCase();
  if (normalized === '') return fallback;
  if (['true', 'yes', '1', 'on'].includes(normalized)) return true;
  if (['false', 'no', '0', 'off'].includes(normalized)) return false;
  throw new InputError(`Input "${name}" must be true or false.`);
}

function parsePositiveInt(name: string, value: string, fallback: number, ceiling: number): number {
  if (value.trim() === '') return fallback;
  if (!/^\d+$/.test(value.trim())) {
    throw new InputError(`Input "${name}" must be a whole number.`);
  }
  const parsed = Number(value.trim());
  if (parsed < RESULT_MAX_BYTES_FLOOR || parsed > ceiling) {
    throw new InputError(`Input "${name}" must be between ${RESULT_MAX_BYTES_FLOOR} and ${ceiling}.`);
  }
  return parsed;
}

/** Parses the `inputs` JSON. It must be an object: it becomes the trigger payload. */
export function parseTriggerData(value: string): Record<string, unknown> | undefined {
  if (value.trim() === '') return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new InputError(`Input "inputs" is not valid JSON: ${reason}`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new InputError('Input "inputs" must be a JSON object, for example {"name": "value"}.');
  }
  return parsed as Record<string, unknown>;
}

function readCredentials(read: InputReader): Credentials {
  const apiKey = optional(read, 'api-key');
  const apiSecret = optional(read, 'api-secret');
  const delegationId = optional(read, 'delegation-id');
  const accessToken = optional(read, 'access-token');

  if (accessToken !== undefined) {
    if (apiKey !== undefined || apiSecret !== undefined) {
      throw new InputError('Set either "access-token" or "api-key" and "api-secret", not both.');
    }
    return { kind: 'access-token', accessToken };
  }
  const missing = [
    apiKey === undefined ? 'api-key' : undefined,
    apiSecret === undefined ? 'api-secret' : undefined,
    delegationId === undefined ? 'delegation-id' : undefined,
  ].filter((name): name is string => name !== undefined);
  if (missing.length > 0) {
    throw new InputError(
      `Missing input ${missing.map((name) => `"${name}"`).join(', ')}. ` +
        'Create an API key and a workspace delegation for an app under Developer in FluidGrids, ' +
        'store the key and secret as repository secrets, and pass them with the delegation ID.'
    );
  }
  return {
    kind: 'api-key',
    apiKey: apiKey as string,
    apiSecret: apiSecret as string,
    delegationId: delegationId as string,
  };
}

export function readInputs(read: InputReader): ActionInputs {
  const credentials = readCredentials(read);

  const workflowKey = optional(read, 'workflow-key');
  if (workflowKey === undefined) {
    throw new InputError('Input "workflow-key" is required.');
  }

  const workspaceId = optional(read, 'workspace-id');
  if (credentials.kind === 'access-token' && workspaceId === undefined) {
    throw new InputError('Input "workspace-id" is required with "access-token".');
  }

  const timeout = optional(read, 'timeout');
  return {
    credentials,
    apiUrl: parseUrl('api-url', optional(read, 'api-url') ?? DEFAULT_API_URL),
    globalApiUrl: parseUrl('global-api-url', optional(read, 'global-api-url') ?? DEFAULT_GLOBAL_API_URL),
    appUrl: parseUrl('app-url', optional(read, 'app-url') ?? DEFAULT_APP_URL),
    workspaceId,
    workflowKey,
    version: optional(read, 'version'),
    triggerNodeId: optional(read, 'trigger-node-id'),
    triggerData: parseTriggerData(read('inputs')),
    idempotencyKey: optional(read, 'idempotency-key'),
    wait: parseBoolean('wait', read('wait'), true),
    timeoutMs: timeout === undefined ? DEFAULT_TIMEOUT_MS : parseDuration('timeout', timeout),
    resultMaxBytes: parsePositiveInt(
      'result-max-bytes',
      read('result-max-bytes'),
      DEFAULT_RESULT_MAX_BYTES,
      RESULT_MAX_BYTES_CEILING
    ),
    summaryResult: parseBoolean('summary-result', read('summary-result'), false),
  };
}
