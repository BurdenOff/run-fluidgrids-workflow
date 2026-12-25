/**
 * The action: start a FluidGrids workflow run, optionally wait for it, and
 * report the outcome as step outputs and a job summary.
 */

import { randomUUID } from 'node:crypto';
import { FluidGridsClient, type FetchFn } from './client';
import { readInputs, type ActionInputs } from './inputs';
import {
  oneLine,
  resolveTriggerNode,
  resolveVersion,
  runResult,
  startRun,
  trimResult,
  waitForRun,
  type RunDetail,
} from './run';
import { buildSummary } from './summary';

/** The part of `@actions/core` the action uses (injected for tests). */
export interface Core {
  getInput(name: string): string;
  setSecret(secret: string): void;
  setOutput(name: string, value: string): void;
  setFailed(message: string): void;
  info(message: string): void;
  warning(message: string): void;
  summary: { addRaw(text: string, addEOL?: boolean): { write(): Promise<unknown> } };
}

export interface Dependencies {
  core: Core;
  fetch?: FetchFn;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  newIdempotencyKey?: () => string;
}

/** Link to a run in the FluidGrids app, in the run's workspace. */
export function runUrl(appUrl: string, runId: string, workspaceId: string | undefined): string {
  const url = new URL(`/workflows/runs/${encodeURIComponent(runId)}`, `${appUrl}/`);
  if (workspaceId) url.searchParams.set('workspace', workspaceId);
  return url.toString();
}

function maskInputSecrets(core: Core, inputs: ActionInputs): void {
  const { credentials } = inputs;
  if (credentials.kind === 'access-token') {
    core.setSecret(credentials.accessToken);
  } else {
    core.setSecret(credentials.apiKey);
    core.setSecret(credentials.apiSecret);
  }
}

async function writeSummary(core: Core, markdown: string): Promise<void> {
  try {
    await core.summary.addRaw(markdown, true).write();
  } catch (error) {
    // A summary is a convenience; never fail the run's outcome because of it.
    core.warning(
      `Could not write the job summary: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}

export async function run(deps: Dependencies): Promise<void> {
  const { core } = deps;
  let inputs: ActionInputs;
  try {
    inputs = readInputs((name) => core.getInput(name));
  } catch (error) {
    core.setFailed(error instanceof Error ? error.message : String(error));
    return;
  }
  maskInputSecrets(core, inputs);

  const client = new FluidGridsClient({
    apiUrl: inputs.apiUrl,
    globalApiUrl: inputs.globalApiUrl,
    appUrl: inputs.appUrl,
    credentials: inputs.credentials,
    workspaceId: inputs.workspaceId,
    onSecret: (value) => core.setSecret(value),
    fetch: deps.fetch,
    now: deps.now,
    sleep: deps.sleep,
  });

  let version: string | undefined;
  let runId: string | undefined;
  let link: string | undefined;
  try {
    await client.authenticate();
    version = await resolveVersion(client, inputs.workflowKey, inputs.version);
    const triggerNodeId = await resolveTriggerNode(client, inputs.workflowKey, version, inputs.triggerNodeId);
    core.info(
      oneLine(`Starting ${inputs.workflowKey} version ${version} from trigger node ${triggerNodeId}.`)
    );

    const started = await startRun(client, {
      workflowKey: inputs.workflowKey,
      version,
      triggerNodeId,
      triggerData: inputs.triggerData,
      idempotencyKey: inputs.idempotencyKey ?? (deps.newIdempotencyKey ?? randomUUID)(),
    });
    runId = started.runId;
    link = runUrl(inputs.appUrl, runId, client.workspaceId);
    core.setOutput('run-id', runId);
    core.setOutput('run-url', link);
    core.setOutput('version', started.version);
    core.info(`Run started: ${link}`);

    if (!inputs.wait) {
      core.setOutput('status', 'STARTED');
      await writeSummary(
        core,
        buildSummary({
          workflowKey: inputs.workflowKey,
          version: started.version,
          runId,
          runUrl: link,
          status: 'STARTED',
          timedOut: false,
          waited: false,
        })
      );
      return;
    }

    const { run: finished, timedOut } = await waitForRun(client, runId, {
      timeoutMs: inputs.timeoutMs,
      logger: { info: (message) => core.info(message) },
      now: deps.now,
      sleep: deps.sleep,
    });
    report(core, inputs, finished, timedOut, link, started.version);
    await writeSummary(
      core,
      buildSummary({
        workflowKey: inputs.workflowKey,
        version: started.version,
        runId,
        runUrl: link,
        status: finished.status,
        timedOut,
        waited: true,
        durationMs: finished.duration,
        errorMessage: finished.errorMessage,
        resultJson:
          inputs.summaryResult && !timedOut
            ? trimResult(runResult(finished), inputs.resultMaxBytes).json
            : undefined,
      })
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    core.setOutput('status', 'ERROR');
    core.setOutput('error', message);
    core.setFailed(message);
    await writeSummary(
      core,
      buildSummary({
        workflowKey: inputs.workflowKey,
        version,
        runId,
        runUrl: link,
        status: 'ERROR',
        timedOut: false,
        waited: inputs.wait,
        errorMessage: message,
      })
    );
  }
}

function report(
  core: Core,
  inputs: ActionInputs,
  finished: RunDetail,
  timedOut: boolean,
  link: string,
  version: string
): void {
  core.setOutput('status', timedOut ? 'TIMED_OUT' : finished.status);
  if (!timedOut) {
    const { json, truncated } = trimResult(runResult(finished), inputs.resultMaxBytes);
    core.setOutput('result', json);
    if (truncated) {
      core.warning(
        `The run's result is larger than ${inputs.resultMaxBytes} bytes; the "result" output holds a preview.`
      );
    }
  }
  if (finished.errorMessage) core.setOutput('error', finished.errorMessage);

  if (timedOut) {
    core.setFailed(
      `Run ${finished.id} of ${inputs.workflowKey} (${version}) did not finish within the timeout; ` +
        `its last status was ${finished.status}. It keeps running in FluidGrids: ${link}`
    );
  } else if (finished.status !== 'COMPLETED') {
    const reason = finished.errorMessage ? `: ${finished.errorMessage}` : '.';
    core.setFailed(
      `Run ${finished.id} of ${inputs.workflowKey} (${version}) ended ${finished.status}${reason} ${link}`
    );
  } else {
    core.info(`Run ${finished.id} completed.`);
  }
}
