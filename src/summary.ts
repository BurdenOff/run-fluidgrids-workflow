/**
 * The job summary: what ran, how it ended, and a link to the run in FluidGrids.
 *
 * The run's result is left out unless the workflow asks for it
 * (`summary-result: true`), because anyone who can read the repository's
 * Actions runs can read the summary.
 */

export interface SummaryInput {
  workflowKey: string;
  version?: string;
  runId?: string;
  runUrl?: string;
  status: string;
  timedOut: boolean;
  waited: boolean;
  durationMs?: number | null;
  errorMessage?: string | null;
  /** Result JSON to show, already trimmed; omitted from the summary when undefined. */
  resultJson?: string;
}

/** Escapes text for a Markdown table cell or paragraph (HTML and pipes). */
export function escapeMarkdown(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\|/g, '&#124;')
    .replace(/\r?\n/g, ' ');
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)} s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes} min ${Math.round(seconds - minutes * 60)} s`;
}

function outcomeLine(input: SummaryInput): string {
  if (input.timedOut) return 'The run did not finish before the timeout. It keeps running in FluidGrids.';
  if (!input.waited) return 'The run was started; the job did not wait for it to finish.';
  if (input.status === 'COMPLETED') return 'The run completed.';
  return `The run ended with status ${escapeMarkdown(input.status)}.`;
}

export function buildSummary(input: SummaryInput): string {
  const rows: Array<[string, string]> = [
    ['Workflow', `\`${escapeMarkdown(input.workflowKey)}\``],
    ['Version', input.version ? `\`${escapeMarkdown(input.version)}\`` : '-'],
    ['Status', `**${escapeMarkdown(input.timedOut ? `${input.status} (timed out)` : input.status)}**`],
  ];
  if (input.runId) {
    const id = `\`${escapeMarkdown(input.runId)}\``;
    rows.push(['Run', input.runUrl ? `[${id}](${input.runUrl})` : id]);
  }
  if (typeof input.durationMs === 'number') {
    rows.push(['Duration', formatDuration(input.durationMs)]);
  }

  const lines = [
    '## FluidGrids workflow run',
    '',
    outcomeLine(input),
    '',
    '| | |',
    '| --- | --- |',
    ...rows.map(([label, value]) => `| ${label} | ${value} |`),
    '',
  ];
  if (input.errorMessage) {
    lines.push(`**Error:** ${escapeMarkdown(input.errorMessage)}`, '');
  }
  if (input.runUrl) {
    lines.push(`[Open the run in FluidGrids](${input.runUrl})`, '');
  }
  if (input.resultJson !== undefined) {
    // A fence longer than any backtick run in the JSON keeps the block closed.
    const longestRun = Math.max(0, ...(input.resultJson.match(/`+/g) ?? []).map((run) => run.length));
    const fence = '`'.repeat(Math.max(3, longestRun + 1));
    lines.push(
      '<details><summary>Result</summary>',
      '',
      `${fence}json`,
      input.resultJson,
      fence,
      '',
      '</details>',
      ''
    );
  }
  return lines.join('\n');
}
