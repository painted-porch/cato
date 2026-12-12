/**
 * Layout for the network graph: where each task node goes, how its label is
 * wrapped, and how the whole graph is scaled to fit the canvas.
 *
 * Everything here is plain arithmetic with no React, D3 or DOM, so it can be
 * tested directly. ``NetworkGraphView`` measures label text, calls these
 * functions, and draws the result.
 *
 * The one promise of this module: at rest, no node's label or circle
 * overlaps another node's. Nodes in a layer are placed where the design-stream
 * columns suggest, then pushed apart until each has the room its own label
 * needs. If a layer needs more room than the canvas has, the layout grows past
 * the canvas and ``fitTransform`` scales the whole graph down to show it.
 */

/** Widest a label may be, in pixels, when the graph has room. */
export const LABEL_MAX_WIDTH = 128;
/** Narrowest a label is allowed to become in a crowded graph, in pixels. */
export const LABEL_MIN_WIDTH = 64;
/** Empty space kept between two neighbouring labels, in pixels. */
export const LABEL_GAP = 16;
/** Radius of a task node's circle, in pixels. */
export const NODE_RADIUS = 20;
/** Distance from a node's centre to the baseline of its first label line. */
export const LABEL_OFFSET = 35;
/** Height of one label line, in pixels. */
export const LABEL_LINE_HEIGHT = 13;
/** Most lines a label is wrapped onto. */
export const LABEL_MAX_LINES = 2;
/** Space kept clear around the graph inside the canvas, in pixels. */
export const CANVAS_PADDING = 50;
/**
 * Least vertical distance between two layers: a circle, a two-line label
 * under it, and clear space before the next layer's circle.
 */
export const MIN_LAYER_GAP = 96;

const ELLIPSIS = '…';

/** Returns the rendered width of a string, in pixels. */
export type Measure = (text: string) => number;

/** A label wrapped onto lines, and the width of its widest line. */
export interface WrappedLabel {
  lines: string[];
  width: number;
}

/** What the layout needs to know about one node. */
export interface LayoutNode {
  id: string;
  /** Distance from a root: 0 for a task with no dependencies. */
  depth: number;
  /** The design stream this node belongs to, or null for none. */
  group: string | null;
  /** Width of the node's wrapped label, in pixels. */
  labelWidth: number;
  /** Number of lines in the node's wrapped label. */
  labelLines: number;
}

export interface LayoutOptions {
  /** Canvas width in pixels. */
  width: number;
  /** Canvas height in pixels. */
  height: number;
}

export interface Point {
  x: number;
  y: number;
}

/** The box that holds every circle and label of a laid-out graph. */
export interface Bounds {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

export interface GraphLayout {
  positions: Map<string, Point>;
  bounds: Bounds;
}

/** A pan-and-zoom transform: scale ``k``, then translate by ``x`` and ``y``. */
export interface Transform {
  k: number;
  x: number;
  y: number;
}

/**
 * Cut a string so that it, plus an ellipsis, fits in a width.
 *
 * @param text - the text to cut
 * @param maxWidth - the room available, in pixels
 * @param measure - returns the rendered width of a string
 * @returns the longest prefix that fits, with an ellipsis appended
 */
function truncate(text: string, maxWidth: number, measure: Measure): string {
  let kept = text.trimEnd();
  while (kept.length > 0 && measure(kept + ELLIPSIS) > maxWidth) {
    kept = kept.slice(0, -1).trimEnd();
  }
  return kept + ELLIPSIS;
}

/**
 * Wrap a task name onto at most two lines of a given width.
 *
 * Lines break between words. A name that still does not fit ends in an
 * ellipsis; a single word wider than the limit is cut the same way. The full
 * name stays available to the user as the node's tooltip.
 *
 * @param name - the task name
 * @param maxWidth - the widest a line may be, in pixels
 * @param measure - returns the rendered width of a string
 * @returns the lines to draw and the width of the widest one
 */
export function wrapLabel(name: string, maxWidth: number, measure: Measure): WrappedLabel {
  const words = name.trim().split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let index = 0;

  while (index < words.length && lines.length < LABEL_MAX_LINES) {
    let line = words[index];
    if (measure(line) > maxWidth) {
      // One word wider than the label: cut it, and stop, because whatever
      // followed it can no longer be read in order.
      lines.push(truncate(line, maxWidth, measure));
      index = words.length;
      break;
    }
    index += 1;
    while (index < words.length && measure(`${line} ${words[index]}`) <= maxWidth) {
      line = `${line} ${words[index]}`;
      index += 1;
    }
    const isLastLine = lines.length === LABEL_MAX_LINES - 1;
    if (isLastLine && index < words.length) {
      line = truncate(line, maxWidth, measure);
    }
    lines.push(line);
  }

  if (lines.length === 0) lines.push('');
  return { lines, width: Math.max(...lines.map(measure)) };
}

/**
 * Decide how wide labels may be for a graph of a given density.
 *
 * A sparse graph gets full-width labels. A graph whose densest layer is
 * crowded gets narrower ones, so more of it fits on the canvas before the
 * whole graph has to be scaled down.
 *
 * @param availableWidth - canvas width left after padding, in pixels
 * @param densestLayerCount - the number of nodes in the fullest layer
 * @returns the label width limit, in pixels
 */
export function labelWidthLimit(availableWidth: number, densestLayerCount: number): number {
  const perNode = Math.floor(availableWidth / Math.max(1, densestLayerCount)) - LABEL_GAP;
  return Math.min(LABEL_MAX_WIDTH, Math.max(LABEL_MIN_WIDTH, perNode));
}

/** The horizontal room a node takes: its label, or its circle if wider. */
function footprint(node: LayoutNode): number {
  return Math.max(node.labelWidth, NODE_RADIUS * 2);
}

/**
 * Place the nodes of one layer along the x axis.
 *
 * Each node starts at a target: ungrouped nodes are spread across the whole
 * canvas, and each design stream's nodes are spread across that stream's
 * column. Neighbours are then pushed apart until each pair is separated by
 * half of each one's footprint plus a gap.
 *
 * @param layer - the nodes of one layer
 * @param groups - design streams, in left-to-right order
 * @param left - x of the left edge of the usable canvas
 * @param right - x of the right edge of the usable canvas
 * @returns each node paired with its x position, left to right
 */
function placeLayer(
  layer: LayoutNode[],
  groups: string[],
  left: number,
  right: number,
): Array<{ node: LayoutNode; x: number }> {
  const available = right - left;
  const targets = new Map<string, number>();

  const ungrouped = layer.filter((n) => n.group === null || !groups.includes(n.group));
  ungrouped.forEach((n, i) => {
    targets.set(n.id, left + (available * (i + 1)) / (ungrouped.length + 1));
  });

  const columnWidth = groups.length > 0 ? available / groups.length : available;
  groups.forEach((group, column) => {
    const members = layer.filter((n) => n.group === group);
    members.forEach((n, i) => {
      const columnLeft = left + column * columnWidth;
      targets.set(n.id, columnLeft + (columnWidth * (i + 1)) / (members.length + 1));
    });
  });

  // Stable sort: nodes with equal targets keep the order they were given in.
  const placed = layer
    .map((node, order) => ({ node, order, x: targets.get(node.id)! }))
    .sort((a, b) => a.x - b.x || a.order - b.order);

  const separation = (i: number): number =>
    (footprint(placed[i].node) + footprint(placed[i - 1].node)) / 2 + LABEL_GAP;

  let span = 0;
  for (let i = 1; i < placed.length; i++) span += separation(i);
  const leftLimit = left + footprint(placed[0].node) / 2;
  const rightLimit = right - footprint(placed[placed.length - 1].node) / 2;

  if (span <= rightLimit - leftLimit) {
    // The layer fits. Move nodes off their targets only as far as needed:
    // push right past the left neighbour, then pull back inside the canvas.
    placed[0].x = Math.max(placed[0].x, leftLimit);
    for (let i = 1; i < placed.length; i++) {
      placed[i].x = Math.max(placed[i].x, placed[i - 1].x + separation(i));
    }
    const last = placed.length - 1;
    placed[last].x = Math.min(placed[last].x, rightLimit);
    for (let i = last - 1; i >= 0; i--) {
      placed[i].x = Math.min(placed[i].x, placed[i + 1].x - separation(i + 1));
    }
  } else {
    // The layer needs more room than the canvas has. Pack it at the minimum
    // spacing, centred, and let it run past both edges; the caller scales
    // the whole graph down to show it.
    placed[0].x = (left + right) / 2 - span / 2;
    for (let i = 1; i < placed.length; i++) {
      placed[i].x = placed[i - 1].x + separation(i);
    }
  }

  return placed.map(({ node, x }) => ({ node, x }));
}

/**
 * Lay out a layered task graph so that no two nodes overlap.
 *
 * @param nodes - every node to place
 * @param groups - design streams, in left-to-right order
 * @param options - the canvas size
 * @returns each node's position, and the box that holds the whole graph
 */
export function layoutGraph(
  nodes: LayoutNode[],
  groups: string[],
  options: LayoutOptions,
): GraphLayout {
  const positions = new Map<string, Point>();
  if (nodes.length === 0) {
    return { positions, bounds: { minX: 0, maxX: options.width, minY: 0, maxY: options.height } };
  }

  const left = CANVAS_PADDING;
  const right = Math.max(left, options.width - CANVAS_PADDING);
  const layerCount = Math.max(...nodes.map((n) => n.depth)) + 1;
  const layerGap = Math.max(
    MIN_LAYER_GAP,
    (options.height - CANVAS_PADDING * 2) / layerCount,
  );

  const bounds: Bounds = { minX: Infinity, maxX: -Infinity, minY: Infinity, maxY: -Infinity };
  for (let depth = 0; depth < layerCount; depth++) {
    const layer = nodes.filter((n) => n.depth === depth);
    if (layer.length === 0) continue;
    const y = CANVAS_PADDING + depth * layerGap;
    placeLayer(layer, groups, left, right).forEach(({ node, x }) => {
      positions.set(node.id, { x, y });
      const half = footprint(node) / 2;
      const labelBottom = y + LABEL_OFFSET + (node.labelLines - 1) * LABEL_LINE_HEIGHT + 4;
      bounds.minX = Math.min(bounds.minX, x - half);
      bounds.maxX = Math.max(bounds.maxX, x + half);
      bounds.minY = Math.min(bounds.minY, y - NODE_RADIUS);
      bounds.maxY = Math.max(bounds.maxY, labelBottom);
    });
  }

  return { positions, bounds };
}

/**
 * Work out the pan and zoom that shows a whole graph in a viewport.
 *
 * A graph larger than the viewport is scaled down until it fits. A graph
 * that already fits is never enlarged. The graph is centred left to right
 * and, when it had to be moved, starts at the top.
 *
 * @param bounds - the box that holds the whole graph
 * @param viewportWidth - width of the visible canvas, in pixels
 * @param viewportHeight - height of the visible canvas, in pixels
 * @param margin - clear space kept inside the viewport's edges
 * @returns the transform to apply to the graph
 */
export function fitTransform(
  bounds: Bounds,
  viewportWidth: number,
  viewportHeight: number,
  margin = 24,
): Transform {
  const width = Math.max(1, bounds.maxX - bounds.minX);
  const height = Math.max(1, bounds.maxY - bounds.minY);
  const k = Math.min(
    1,
    (viewportWidth - margin * 2) / width,
    (viewportHeight - margin * 2) / height,
  );
  const x = viewportWidth / 2 - (k * (bounds.minX + bounds.maxX)) / 2;
  const fitsAsLaidOut = k === 1 && bounds.minY >= 0 && bounds.maxY <= viewportHeight;
  const y = fitsAsLaidOut ? 0 : margin - k * bounds.minY;
  return { k, x, y };
}
