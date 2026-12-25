/**
 * Starts a FluidGrids workflow run and follows it to the end.
 */

import { FluidGridsApiError, type FluidGridsClient } from './client';

/** Node types of the "Trigger Manually" node a run is started from. */
export const MANUAL_TRIGGER_TYPES: ReadonlySet<string> = new Set(['internal:api', 'trigger:api']);

export const TERMINAL_STATUSES: ReadonlySet<string> = new Set([
  'COMPLETED',
  'FAILED',
  'CANCELLED',
  'TERMINATED',
]);

const FIRST_POLL_MS = 2_000;
const MAX_POLL_MS = 15_000;
const POLL_GROWTH = 1.5;

const WORKFLOW_VERSIONS = `
  query FluidGridsActionVersions($workflowKey: String!) {
    workflowVersions(workflowKey: $workflowKey) { version isActive status createdAt }
  }
`;

const WORKFLOW_DEFINITION = `
  query FluidGridsActionDefinition($workflowKey: String!, $version: String!) {
    workflowDefinition(workflowKey: $workflowKey, version: $version) { definitionJson }
  }
`;

const TRIGGER_WORKFLOW = `
  mutation FluidGridsActionTrigger($input: TriggerWorkflowInput!) {
    triggerWorkflow(input: $input) { runId status version triggerNodeId }
  }
`;

const RUN_STATUS = `
  query FluidGridsActionRunStatus($id: ID!) {
    workflowRun(id: $id) { id status progress errorMessage }
  }
`;

const RUN_DETAIL = `
  query FluidGridsActionRunDetail($id: ID!) {
    workflowRun(id: $id) {
      id status progress errorMessage errorType startedAt completedAt duration triggerNodeId
      nodeStates { nodeId nodeType status output endTime }
    }
  }
`;

interface WorkflowVersion {
  version: string;
  isActive: boolean;
  status: string;
  createdAt: string;
}

interface DefinitionNode {
  id?: unknown;
  type?: unknown;
  label?: unknown;
}

export interface NodeState {
  nodeId: string;
  nodeType: string;
  status: string;
  output: unknown;
  endTime: string | null;
}

export interface RunDetail {
  id: string;
  status: string;
  progress: number | null;
  errorMessage: string | null;
  errorType?: string | null;
  startedAt?: string | null;
  completedAt?: string | null;
  duration?: number | null;
  triggerNodeId?: string;
  nodeStates?: NodeState[];
}

export interface StartedRun {
  runId: string;
  version: string;
  triggerNodeId: string;
}

export interface Logger {
  info(message: string): void;
}

/**
 * Puts server-provided text on one line before it is logged, so a line break
 * in it can never start a workflow command (a line beginning with `::`).
 */
export function oneLine(text: string): string {
  return text.replace(/[\r\n]+/g, ' ');
}

/** The version to run: the given one, else the active one, else the newest. */
export async function resolveVersion(
  client: FluidGridsClient,
  workflowKey: string,
  version: string | undefined
): Promise<string> {
  if (version !== undefined) return version;
  const data = await client.request<{ workflowVersions: WorkflowVersion[] }>(
    WORKFLOW_VERSIONS,
    { workflowKey },
    true
  );
  const versions = data.workflowVersions;
  if (versions.length === 0) {
    throw new FluidGridsApiError(
      `No workflow with key "${workflowKey}" in this workspace. Check "workflow-key" and "workspace-id".`,
      { code: 'NOT_FOUND' }
    );
  }
  const active = versions.find((entry) => entry.isActive);
  if (active) return active.version;
  const newest = [...versions].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
  return (newest as WorkflowVersion).version;
}

/** Reads the node list of a definition, whichever of its two shapes it has. */
export function definitionNodes(definitionJson: unknown): DefinitionNode[] {
  if (definitionJson === null || typeof definitionJson !== 'object') return [];
  const root = definitionJson as { nodes?: unknown; data?: { nodes?: unknown } };
  const nodes = root.data?.nodes ?? root.nodes;
  return Array.isArray(nodes) ? (nodes as DefinitionNode[]) : [];
}

/** The trigger node to start from: the given one, else the single Trigger Manually node. */
export async function resolveTriggerNode(
  client: FluidGridsClient,
  workflowKey: string,
  version: string,
  triggerNodeId: string | undefined
): Promise<string> {
  if (triggerNodeId !== undefined) return triggerNodeId;
  const data = await client.request<{ workflowDefinition: { definitionJson: unknown } | null }>(
    WORKFLOW_DEFINITION,
    { workflowKey, version },
    true
  );
  if (data.workflowDefinition === null) {
    throw new FluidGridsApiError(`Workflow "${workflowKey}" has no version "${version}".`, {
      code: 'NOT_FOUND',
    });
  }
  const triggers = definitionNodes(data.workflowDefinition.definitionJson).filter(
    (node) =>
      typeof node.id === 'string' && typeof node.type === 'string' && MANUAL_TRIGGER_TYPES.has(node.type)
  );
  if (triggers.length === 1) return (triggers[0] as DefinitionNode).id as string;
  if (triggers.length === 0) {
    throw new FluidGridsApiError(
      `Version "${version}" of "${workflowKey}" has no Trigger Manually node. Add one, or set ` +
        '"trigger-node-id" to the trigger node to start from.',
      { code: 'NO_MANUAL_TRIGGER' }
    );
  }
  const ids = triggers.map((node) => node.id as string).join(', ');
  throw new FluidGridsApiError(
    `Version "${version}" of "${workflowKey}" has several Trigger Manually nodes (${ids}). ` +
      'Set "trigger-node-id" to choose one.',
    { code: 'AMBIGUOUS_TRIGGER' }
  );
}

export async function startRun(
  client: FluidGridsClient,
  input: {
    workflowKey: string;
    version: string;
    triggerNodeId: string;
    triggerData?: Record<string, unknown>;
    idempotencyKey: string;
  }
): Promise<StartedRun> {
  const data = await client.request<{
    triggerWorkflow: { runId: string; status: string; version: string; triggerNodeId: string };
  }>(
    TRIGGER_WORKFLOW,
    {
      input: {
        workflowKey: input.workflowKey,
        version: input.version,
        triggerNodeId: input.triggerNodeId,
        triggerData: input.triggerData ?? {},
        idempotencyKey: input.idempotencyKey,
      },
    },
    // Safe to retry: a replay with the same idempotency key returns the same run.
    true
  );
  const started = data.triggerWorkflow;
  return { runId: started.runId, version: started.version, triggerNodeId: started.triggerNodeId };
}

export async function getRunDetail(client: FluidGridsClient, runId: string): Promise<RunDetail> {
  const data = await client.request<{ workflowRun: RunDetail | null }>(RUN_DETAIL, { id: runId }, true);
  if (data.workflowRun === null) {
    throw new FluidGridsApiError(`Run ${runId} was not found.`, { code: 'NOT_FOUND' });
  }
  return data.workflowRun;
}

export interface WaitOptions {
  timeoutMs: number;
  logger: Logger;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface WaitResult {
  run: RunDetail;
  timedOut: boolean;
}

/**
 * Polls the run with a growing interval (2 s up to 15 s) until it reaches a
 * terminal status or the timeout passes. Status changes are logged once each.
 * Returns the full run, with node states, at the end.
 */
export async function waitForRun(
  client: FluidGridsClient,
  runId: string,
  options: WaitOptions
): Promise<WaitResult> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const deadline = now() + options.timeoutMs;
  let delay = FIRST_POLL_MS;
  let lastLine = '';

  for (;;) {
    const data = await client.request<{ workflowRun: RunDetail | null }>(RUN_STATUS, { id: runId }, true);
    const run = data.workflowRun;
    if (run === null) {
      throw new FluidGridsApiError(`Run ${runId} was not found.`, { code: 'NOT_FOUND' });
    }
    const progress = typeof run.progress === 'number' ? ` (${Math.round(run.progress)}%)` : '';
    const line = oneLine(`Run ${runId}: ${run.status}${progress}`);
    if (line !== lastLine) {
      options.logger.info(line);
      lastLine = line;
    }
    if (TERMINAL_STATUSES.has(run.status)) {
      return { run: await getRunDetail(client, runId), timedOut: false };
    }
    const remaining = deadline - now();
    if (remaining <= 0) {
      return { run, timedOut: true };
    }
    await sleep(Math.min(delay, remaining));
    delay = Math.min(Math.round(delay * POLL_GROWTH), MAX_POLL_MS);
  }
}

/**
 * The run's result: the output of the node that finished last. The trigger
 * node only counts when no other node completed.
 */
export function runResult(run: RunDetail): unknown {
  const completed = (run.nodeStates ?? []).filter((state) => state.status === 'COMPLETED');
  const candidates = completed.some((state) => state.nodeId !== run.triggerNodeId)
    ? completed.filter((state) => state.nodeId !== run.triggerNodeId)
    : completed;
  if (candidates.length === 0) return null;
  const last = candidates.reduce((latest, state) =>
    Date.parse(state.endTime ?? '') > Date.parse(latest.endTime ?? '') ? state : latest
  );
  return last.output ?? null;
}

/**
 * Serialises the result for the `result` output. A result over the limit is
 * replaced by a small JSON object with its size and a preview, so the output
 * is always valid JSON.
 */
export function trimResult(result: unknown, maxBytes: number): { json: string; truncated: boolean } {
  const json = JSON.stringify(result ?? null);
  const bytes = Buffer.byteLength(json, 'utf8');
  if (bytes <= maxBytes) return { json, truncated: false };

  const envelope = (preview: string): string => JSON.stringify({ truncated: true, bytes, preview });
  // Shrink the preview until the envelope (with its escaping) fits.
  let previewChars = Math.max(0, maxBytes - 64);
  let candidate = envelope(json.slice(0, previewChars));
  while (Buffer.byteLength(candidate, 'utf8') > maxBytes && previewChars > 0) {
    previewChars = Math.floor(previewChars * 0.8);
    candidate = envelope(json.slice(0, previewChars));
  }
  return { json: candidate, truncated: true };
}
