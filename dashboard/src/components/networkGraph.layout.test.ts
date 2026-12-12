/**
 * Unit tests for the network graph's layout.
 *
 * The graph used to place every node by dividing the canvas evenly, with no
 * regard for how wide a node's label is. Two nodes in one design-origin
 * column could sit 40 pixels apart under labels 135 pixels wide, so labels
 * ran into each other; in a dense view the text was unreadable. These tests
 * hold the layout to its one promise: at rest, no node's label or circle
 * overlaps another node's, whatever the shape of the graph.
 *
 * Run with ``npm test``.
 */

import { describe, expect, it } from 'vitest';
import {
  LABEL_MAX_WIDTH,
  LABEL_MIN_WIDTH,
  fitTransform,
  labelWidthLimit,
  layoutGraph,
  wrapLabel,
  type LayoutNode,
} from './networkGraph.layout';

// -----------------------------------------------------------------
// Fixtures
// -----------------------------------------------------------------

/** Six pixels a character: close to the dashboard's 11px label font. */
const measure = (text: string): number => text.length * 6;

const GAP = 16;
const RADIUS = 20;

function node(
  id: string,
  depth: number,
  group: string | null,
  labelWidth = 120,
): LayoutNode {
  return { id, depth, group, labelWidth, labelLines: 2 };
}

/** The horizontal room a node takes: its label, or its circle if wider. */
const footprint = (n: LayoutNode): number => Math.max(n.labelWidth, RADIUS * 2);

/** The smallest slack between neighbours in any layer; negative is overlap. */
function tightestSlack(
  nodes: LayoutNode[],
  positions: Map<string, { x: number; y: number }>,
): number {
  let slack = Infinity;
  const depths = new Set(nodes.map((n) => n.depth));
  depths.forEach((depth) => {
    const layer = nodes
      .filter((n) => n.depth === depth)
      .sort((a, b) => positions.get(a.id)!.x - positions.get(b.id)!.x);
    for (let i = 1; i < layer.length; i++) {
      const distance = positions.get(layer[i].id)!.x - positions.get(layer[i - 1].id)!.x;
      const needed = (footprint(layer[i]) + footprint(layer[i - 1])) / 2 + GAP;
      slack = Math.min(slack, distance - needed);
    }
  });
  return slack;
}

/** The shape that showed the defect: four design streams, crowded layer 1. */
function fourStreams(): { nodes: LayoutNode[]; groups: string[] } {
  return {
    groups: ['lifecycle', 'physics', 'rendering', 'input'],
    nodes: [
      node('state', 0, null),
      node('tech', 0, null),
      node('docs', 1, 'lifecycle'),
      node('input', 1, 'lifecycle'),
      node('physics', 1, 'physics'),
      node('help', 1, 'physics'),
      node('lifecycle', 1, 'rendering'),
      node('compose', 2, null),
      node('verify', 3, null),
    ],
  };
}

// -----------------------------------------------------------------
// layoutGraph
// -----------------------------------------------------------------

describe('layoutGraph', () => {
  it('keeps neighbours in a layer apart by their label widths', () => {
    const { nodes, groups } = fourStreams();

    const { positions } = layoutGraph(nodes, groups, { width: 1058, height: 572 });

    expect(tightestSlack(nodes, positions)).toBeGreaterThanOrEqual(0);
  });

  it('keeps neighbours apart when a layer is wider than the canvas', () => {
    const nodes = Array.from({ length: 15 }, (_, i) => node(`n${i}`, 0, null, 80));

    const { positions } = layoutGraph(nodes, [], { width: 800, height: 400 });

    expect(tightestSlack(nodes, positions)).toBeGreaterThanOrEqual(0);
  });

  it('reports bounds wider than the canvas when a layer cannot fit', () => {
    const nodes = Array.from({ length: 15 }, (_, i) => node(`n${i}`, 0, null, 80));

    const { bounds } = layoutGraph(nodes, [], { width: 800, height: 400 });

    expect(bounds.maxX - bounds.minX).toBeGreaterThan(800);
  });

  it('stays inside the canvas when every layer fits', () => {
    const { nodes, groups } = fourStreams();

    const { bounds } = layoutGraph(nodes, groups, { width: 1058, height: 572 });

    expect([bounds.minX >= 0, bounds.maxX <= 1058]).toEqual([true, true]);
  });

  it('keeps design streams in their left-to-right order', () => {
    const { nodes, groups } = fourStreams();

    const { positions } = layoutGraph(nodes, groups, { width: 1058, height: 572 });

    const x = (id: string): number => positions.get(id)!.x;
    expect([x('docs') < x('physics'), x('help') < x('lifecycle')]).toEqual([true, true]);
  });

  it('puts a node that is alone in its layer at the centre', () => {
    const { nodes, groups } = fourStreams();

    const { positions } = layoutGraph(nodes, groups, { width: 1058, height: 572 });

    expect(positions.get('compose')!.x).toBeCloseTo(1058 / 2, 5);
  });

  it('leaves room under each layer for a two-line label', () => {
    const nodes = Array.from({ length: 12 }, (_, i) => node(`n${i}`, i, null));

    const { positions } = layoutGraph(nodes, [], { width: 800, height: 300 });

    const gaps = nodes
      .slice(1)
      .map((n, i) => positions.get(n.id)!.y - positions.get(nodes[i].id)!.y);
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(96);
  });

  it('spreads layers over the full height when there is room to spare', () => {
    const nodes = [node('a', 0, null), node('b', 1, null)];

    const { positions } = layoutGraph(nodes, [], { width: 800, height: 600 });

    expect(positions.get('b')!.y - positions.get('a')!.y).toBeGreaterThan(200);
  });

  it('returns an empty layout for no nodes', () => {
    const { positions } = layoutGraph([], [], { width: 800, height: 600 });

    expect(positions.size).toBe(0);
  });
});

// -----------------------------------------------------------------
// fitTransform
// -----------------------------------------------------------------

describe('fitTransform', () => {
  it('shrinks a graph that is wider than the viewport until it fits', () => {
    const bounds = { minX: -400, maxX: 1600, minY: 0, maxY: 300 };

    const { k, x } = fitTransform(bounds, 1000, 600);

    const left = bounds.minX * k + x;
    const right = bounds.maxX * k + x;
    expect([k < 1, left >= 0, right <= 1000]).toEqual([true, true, true]);
  });

  it('shrinks a graph that is taller than the viewport until it fits', () => {
    const bounds = { minX: 0, maxX: 500, minY: 0, maxY: 1500 };

    const { k, y } = fitTransform(bounds, 1000, 600);

    expect([k < 1, bounds.maxY * k + y <= 600]).toEqual([true, true]);
  });

  it('never enlarges a graph that already fits', () => {
    const bounds = { minX: 100, maxX: 500, minY: 20, maxY: 300 };

    expect(fitTransform(bounds, 1000, 600).k).toBe(1);
  });

  it('centres a graph that is narrower than the viewport', () => {
    const bounds = { minX: 100, maxX: 300, minY: 20, maxY: 300 };

    const { k, x } = fitTransform(bounds, 1000, 600);

    expect(((bounds.minX + bounds.maxX) / 2) * k + x).toBeCloseTo(500, 5);
  });
});

// -----------------------------------------------------------------
// wrapLabel
// -----------------------------------------------------------------

describe('wrapLabel', () => {
  it('keeps a short name on one line, whole', () => {
    expect(wrapLabel('Design', 120, measure).lines).toEqual(['Design']);
  });

  it('breaks a long name between words onto two lines', () => {
    const { lines } = wrapLabel('Implement Game Physics Engine', 120, measure);

    expect(lines).toEqual(['Implement Game', 'Physics Engine']);
  });

  it('ends the second line with an ellipsis when the name is cut', () => {
    const { lines } = wrapLabel(
      'Implement the collision detection and response subsystem',
      120,
      measure,
    );

    expect([lines.length, lines[1].endsWith('…')]).toEqual([2, true]);
  });

  it('never returns a line wider than the limit', () => {
    const names = [
      'Implement the collision detection and response subsystem',
      'Supercalifragilisticexpialidocious integration',
      'A',
      'Create codex-snake-game integration verification',
    ];

    const widest = Math.max(
      ...names.flatMap((name) => wrapLabel(name, 96, measure).lines.map(measure)),
    );

    expect(widest).toBeLessThanOrEqual(96);
  });

  it('cuts a single word that is wider than the limit', () => {
    const { lines } = wrapLabel('Supercalifragilisticexpialidocious', 96, measure);

    expect([lines.length, lines[0].endsWith('…')]).toEqual([1, true]);
  });

  it('reports the width of its widest line', () => {
    const wrapped = wrapLabel('Implement Game Physics Engine', 120, measure);

    expect(wrapped.width).toBe(Math.max(...wrapped.lines.map(measure)));
  });

  it('returns one empty line for an empty name', () => {
    expect(wrapLabel('', 120, measure).lines).toEqual(['']);
  });
});

// -----------------------------------------------------------------
// labelWidthLimit
// -----------------------------------------------------------------

describe('labelWidthLimit', () => {
  it('gives labels their full width when the densest layer is sparse', () => {
    expect(labelWidthLimit(1000, 3)).toBe(LABEL_MAX_WIDTH);
  });

  it('narrows labels when the densest layer is crowded', () => {
    const limit = labelWidthLimit(1000, 10);

    expect([limit < LABEL_MAX_WIDTH, limit >= LABEL_MIN_WIDTH]).toEqual([true, true]);
  });

  it('never narrows labels below the readable minimum', () => {
    expect(labelWidthLimit(600, 40)).toBe(LABEL_MIN_WIDTH);
  });
});
