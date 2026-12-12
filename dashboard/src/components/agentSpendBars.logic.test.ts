/**
 * Unit tests for the "Cost by agent" chart's row logic.
 *
 * The cost summary has one slice per agent and role. An agent that worked
 * tasks (role `worker`) and also had Marcus make model calls on its behalf
 * (role `planner`) therefore has two slices. The chart used to draw both under
 * the same name and give both the same React key, so the same agent appeared
 * twice with nothing to tell the rows apart and React warned about duplicate
 * keys on every render.
 */

import { describe, expect, it } from 'vitest';
import type { AgentSlice } from '../services/costService';
import {
  LABEL_CHAR_WIDTH,
  MAX_LABEL_CHARS,
  MAX_LABEL_COLUMN,
  MIN_LABEL_COLUMN,
  agentRows,
  labelColumnWidth,
} from './agentSpendBars.logic';

/** An agent id far longer than the label column can show. */
const LONG_ID = 'agent_' + 'x'.repeat(120);

function makeSlice(over: Partial<AgentSlice>): AgentSlice {
  return {
    agent_id: 'agent_1',
    role: 'worker',
    events: 1,
    tokens: 0,
    cost_usd: 0,
    tasks_worked: 0,
    sessions: 0,
    turns: 0,
    ...over,
  };
}

/** One agent with a worker slice and a planner slice, and one with only a worker slice. */
const twoRolesForOneAgent: AgentSlice[] = [
  makeSlice({ agent_id: 'agent_1', role: 'worker', cost_usd: 2.86, events: 500 }),
  makeSlice({ agent_id: 'agent_2', role: 'worker', cost_usd: 2.6, events: 400 }),
  makeSlice({ agent_id: 'agent_1', role: 'planner', cost_usd: 0.008, events: 3 }),
];

describe('agentRows', () => {
  it('returns no rows for no slices', () => {
    expect(agentRows([])).toEqual([]);
  });

  it('labels an agent with one slice by its id alone', () => {
    const rows = agentRows([makeSlice({ agent_id: 'agent_7' })]);

    expect(rows.map((r) => r.label)).toEqual(['agent_7']);
  });

  it('adds the role to every row of an agent that has more than one', () => {
    const labels = agentRows(twoRolesForOneAgent).map((r) => r.label);

    expect(labels).toEqual(['agent_1 · worker', 'agent_2', 'agent_1 · planner']);
  });

  it('gives every row a different key', () => {
    const keys = agentRows(twoRolesForOneAgent).map((r) => r.key);

    expect(new Set(keys).size).toBe(keys.length);
  });

  it('keeps keys different even when the same agent and role repeat', () => {
    const keys = agentRows([
      makeSlice({ agent_id: 'agent_1', role: 'worker', cost_usd: 2 }),
      makeSlice({ agent_id: 'agent_1', role: 'worker', cost_usd: 1 }),
    ]).map((r) => r.key);

    expect(new Set(keys).size).toBe(2);
  });

  it('orders rows from the most expensive to the least', () => {
    const costs = agentRows([
      makeSlice({ agent_id: 'a', cost_usd: 0.5 }),
      makeSlice({ agent_id: 'b', cost_usd: 3 }),
      makeSlice({ agent_id: 'c', cost_usd: 1 }),
    ]).map((r) => r.slice.cost_usd);

    expect(costs).toEqual([3, 1, 0.5]);
  });

  it('says in the tooltip whose calls the row counts, and how many', () => {
    const planner = agentRows(twoRolesForOneAgent)[2];

    expect(planner.title).toBe('agent_1, planner: $0.0080 in 3 events');
  });

  it('shortens a label that is too long for the column', () => {
    const [row] = agentRows([makeSlice({ agent_id: LONG_ID })]);

    expect(row.label.length).toBe(MAX_LABEL_CHARS);
  });

  it('marks a shortened label with an ellipsis', () => {
    const [row] = agentRows([makeSlice({ agent_id: LONG_ID })]);

    expect(row.label.endsWith('…')).toBe(true);
  });

  it('keeps the role on a shortened label, so two rows of one agent still differ', () => {
    const labels = agentRows([
      makeSlice({ agent_id: LONG_ID, role: 'worker', cost_usd: 2 }),
      makeSlice({ agent_id: LONG_ID, role: 'planner', cost_usd: 1 }),
    ]).map((r) => r.label);

    expect(labels.map((l) => l.slice(l.indexOf('…')))).toEqual([
      '… · worker',
      '… · planner',
    ]);
  });

  it('keeps the whole agent id in the tooltip of a shortened label', () => {
    const [row] = agentRows([makeSlice({ agent_id: LONG_ID })]);

    expect(row.title.startsWith(`${LONG_ID}, worker:`)).toBe(true);
  });

  it('writes "1 event", not "1 events"', () => {
    const [row] = agentRows([makeSlice({ agent_id: 'agent_1', cost_usd: 0.0024, events: 1 })]);

    expect(row.title).toBe('agent_1, worker: $0.0024 in 1 event');
  });
});

describe('labelColumnWidth', () => {
  it('never goes below the minimum for short labels', () => {
    const rows = agentRows([makeSlice({ agent_id: 'a1' })]);

    expect(labelColumnWidth(rows)).toBe(MIN_LABEL_COLUMN);
  });

  it('grows to fit the longest label', () => {
    const rows = agentRows([
      makeSlice({ agent_id: 'agent_unicorn_1', role: 'worker', cost_usd: 2 }),
      makeSlice({ agent_id: 'agent_unicorn_1', role: 'planner', cost_usd: 1 }),
    ]);
    const longest = 'agent_unicorn_1 · planner'.length;

    expect(labelColumnWidth(rows)).toBeGreaterThanOrEqual(longest * LABEL_CHAR_WIDTH);
  });

  it('never grows past the maximum, however long an agent id is', () => {
    const rows = agentRows([makeSlice({ agent_id: LONG_ID })]);

    expect(labelColumnWidth(rows)).toBeLessThanOrEqual(MAX_LABEL_COLUMN);
  });

  it('leaves at least half of a 640-unit chart for the bars and the cost', () => {
    expect(MAX_LABEL_COLUMN).toBeLessThanOrEqual(320);
  });
});
