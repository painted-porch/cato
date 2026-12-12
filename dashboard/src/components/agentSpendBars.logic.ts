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
/** Gap between the end of a label and the start of its bar. */
const LABEL_GAP = 16;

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
 * Turn the summary's agent slices into the chart's rows.
 *
 * Rows are ordered from the most expensive to the least. An agent with one
 * slice is labelled by its id alone; an agent with several has the role added
 * to every one of its rows, so no two rows read the same.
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
      label: shared ? `${slice.agent_id} · ${slice.role}` : slice.agent_id,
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
 * @returns a width in viewBox units, at least `MIN_LABEL_COLUMN`
 */
export function labelColumnWidth(rows: AgentRow[]): number {
  const longest = rows.reduce((max, row) => Math.max(max, row.label.length), 0);
  return Math.max(MIN_LABEL_COLUMN, Math.ceil(longest * LABEL_CHAR_WIDTH) + LABEL_GAP);
}
