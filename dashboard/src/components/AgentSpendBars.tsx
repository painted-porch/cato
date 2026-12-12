/**
 * Horizontal bar chart of per-agent spend in the active experiment.
 *
 * Renders one row per ``AgentSlice`` from the experiment summary, sorted
 * by ``cost_usd`` descending. The summary has one slice per agent and
 * role, so an agent with both worker and planner cost has two rows; the
 * row logic in ``agentSpendBars.logic.ts`` gives each its own key and a
 * label that names the role. Uses D3 to compute the scale and React to
 * render the SVG primitives — same hybrid the rest of Cato uses
 * (NetworkGraphView, AgentSwimLanesView).
 */

import { useMemo } from 'react';
import * as d3 from 'd3';
import type { AgentSlice } from '../services/costService';
import { agentRows, formatUsd, labelColumnWidth } from './agentSpendBars.logic';
import './AgentSpendBars.css';

interface Props {
  agents: AgentSlice[];
  /** Total height in px. Defaults to 32 × number of rows + margins. */
  height?: number;
  /** Click handler — frontend wires this to an agent drill-in panel. */
  onAgentClick?: (agentId: string) => void;
}

const MARGIN = { top: 8, right: 64, bottom: 8 };
const ROW_HEIGHT = 28;

const ROLE_COLORS: Record<string, string> = {
  planner: '#7c3aed',     // purple
  worker: '#0ea5e9',      // sky
  creator: '#10b981',     // emerald
  monitor: '#f59e0b',     // amber
  subagent: '#8b5cf6',    // violet
};

const AgentSpendBars = ({ agents, height, onAgentClick }: Props) => {
  // Sorted defensively — backend already orders by cost_usd DESC but the
  // parent may have remapped.
  const rows = useMemo(() => agentRows(agents), [agents]);

  const totalHeight =
    height ?? rows.length * ROW_HEIGHT + MARGIN.top + MARGIN.bottom;
  const width = 640;
  const marginLeft = labelColumnWidth(rows);
  const innerWidth = width - marginLeft - MARGIN.right;

  const xScale = useMemo(() => {
    const maxCost = d3.max(rows, (d) => d.slice.cost_usd) ?? 0.0001;
    return d3.scaleLinear().domain([0, maxCost]).range([0, innerWidth]);
  }, [rows, innerWidth]);

  if (rows.length === 0) {
    return (
      <div className="agent-spend-empty">
        No agent activity yet — events will appear when the next worker turn lands.
      </div>
    );
  }

  return (
    <svg
      className="agent-spend-bars"
      width="100%"
      height={totalHeight}
      viewBox={`0 0 ${width} ${totalHeight}`}
      preserveAspectRatio="xMidYMid meet"
      role="img"
      aria-label="Per-agent spend"
    >
      <g transform={`translate(${marginLeft},${MARGIN.top})`}>
        {rows.map((row, i) => {
          const a = row.slice;
          const y = i * ROW_HEIGHT;
          const barWidth = xScale(a.cost_usd);
          const color = ROLE_COLORS[a.role] ?? '#64748b';
          return (
            <g
              key={row.key}
              className="agent-spend-row"
              transform={`translate(0,${y})`}
              onClick={() => onAgentClick?.(a.agent_id)}
              style={{ cursor: onAgentClick ? 'pointer' : 'default' }}
            >
              <title>{row.title}</title>
              <text
                className="agent-label"
                x={-8}
                y={ROW_HEIGHT / 2}
                textAnchor="end"
                dominantBaseline="middle"
              >
                {row.label}
              </text>
              <rect
                x={0}
                y={4}
                width={barWidth}
                height={ROW_HEIGHT - 8}
                fill={color}
                opacity={0.85}
                rx={3}
              />
              <text
                className="agent-cost"
                x={barWidth + 8}
                y={ROW_HEIGHT / 2}
                dominantBaseline="middle"
              >
                {formatUsd(a.cost_usd)}
              </text>
            </g>
          );
        })}
      </g>
    </svg>
  );
};

export default AgentSpendBars;
