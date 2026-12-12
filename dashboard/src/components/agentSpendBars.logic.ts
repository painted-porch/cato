/**
 * Row logic for the "Cost by agent" chart, kept apart from React so it can be
 * tested on its own.
 *
 * The cost summary has one slice per agent and role. An agent that worked
 * tasks (role `worker`) and also had Marcus make model calls on its behalf
 * (role `planner`) has two slices, so the chart has two rows for it. Each row
 * needs its own key, and the two rows need labels that tell them apart.
 */

import type { AgentSlice } from '../services/costService';

/** Width in viewBox units of one character of the 12px monospace label. */
export const LABEL_CHAR_WIDTH = 7.3;
/** The label column is never narrower than this many viewBox units. */
export const MIN_LABEL_COLUMN = 140;
/**
 * The label column is never wider than this many viewBox units: half of the
 * chart's 640, so the bars and the cost always keep the other half.
 */
export const MAX_LABEL_COLUMN = 320;
/** Gap between the end of a label and the start of its bar. */
const LABEL_GAP = 16;
/** The longest label the widest column can show; longer ones are shortened. */
export const MAX_LABEL_CHARS = Math.floor(
  (MAX_LABEL_COLUMN - LABEL_GAP) / LABEL_CHAR_WIDTH,
);
/** Marks a shortened agent id. */
const ELLIPSIS = '…';

/** One row of the chart. */
export interface AgentRow {
  /** Unique among the rows of one chart. */
  key: string;
  /** The text drawn to the left of the bar. */
  label: string;
  /** The tooltip: whose calls the row counts, what they cost and how many. */
  title: string;
  /** The slice the row draws. */
  slice: AgentSlice;
}

/**
 * Format a dollar amount the way the chart prints it.
 *
 * @param value - an amount in US dollars
 * @returns two decimals from one dollar up, four below it
 */
export function formatUsd(value: number): string {
  if (value >= 1) return `$${value.toFixed(2)}`;
  return `$${value.toFixed(4)}`;
}

/**
 * Build one row's label, shortening the agent id when the label is too long.
 *
 * Only the agent id is cut, and an ellipsis marks the cut. The role, when the
 * label carries one, is always kept whole, because it is what tells two rows
 * of one agent apart.
 *
 * @param agentId - the agent's id
 * @param role - the role to add after the id, or `null` for the id alone
 * @returns a label of at most `MAX_LABEL_CHARS` characters
 */
function rowLabel(agentId: string, role: string | null): string {
  const suffix = role === null ? '' : ` · ${role}`;
  const full = `${agentId}${suffix}`;
  if (full.length <= MAX_LABEL_CHARS) return full;
  const room = Math.max(1, MAX_LABEL_CHARS - suffix.length - ELLIPSIS.length);
  return `${agentId.slice(0, room)}${ELLIPSIS}${suffix}`;
}

/**
 * Turn the summary's agent slices into the chart's rows.
 *
 * Rows are ordered from the most expensive to the least. An agent with one
 * slice is labelled by its id alone; an agent with several has the role added
 * to every one of its rows, so no two rows read the same. A label too long
 * for the chart is shortened; the tooltip always carries the whole id.
 *
 * @param agents - the `by_agent` slices of a cost summary
 * @returns one row per slice, each with a unique key
 */
export function agentRows(agents: AgentSlice[]): AgentRow[] {
  const sorted = [...agents].sort((a, b) => b.cost_usd - a.cost_usd);

  const slicesPerAgent = new Map<string, number>();
  for (const slice of sorted) {
    slicesPerAgent.set(slice.agent_id, (slicesPerAgent.get(slice.agent_id) ?? 0) + 1);
  }

  const timesSeen = new Map<string, number>();
  return sorted.map((slice) => {
    const base = `${slice.agent_id}|${slice.role}`;
    const seen = timesSeen.get(base) ?? 0;
    timesSeen.set(base, seen + 1);
    const shared = (slicesPerAgent.get(slice.agent_id) ?? 0) > 1;
    return {
      key: seen === 0 ? base : `${base}|${seen}`,
      label: rowLabel(slice.agent_id, shared ? slice.role : null),
      title:
        `${slice.agent_id}, ${slice.role}: ${formatUsd(slice.cost_usd)} ` +
        `in ${slice.events} ${slice.events === 1 ? 'event' : 'events'}`,
      slice,
    };
  });
}

/**
 * Width the label column needs so that no label is cut off.
 *
 * @param rows - the chart's rows
 * @returns a width in viewBox units, from `MIN_LABEL_COLUMN` to
 *   `MAX_LABEL_COLUMN`
 */
export function labelColumnWidth(rows: AgentRow[]): number {
  const longest = rows.reduce((max, row) => Math.max(max, row.label.length), 0);
  const needed = Math.ceil(longest * LABEL_CHAR_WIDTH) + LABEL_GAP;
  return Math.min(MAX_LABEL_COLUMN, Math.max(MIN_LABEL_COLUMN, needed));
}
