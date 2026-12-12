import { useEffect, useMemo, useRef, useState } from 'react';
import * as d3 from 'd3';
import { useShallow } from 'zustand/react/shallow';
import { useVisualizationStore } from '../store/visualizationStore';
import { Task } from '../services/dataService';
import { getTaskStateAtTime } from '../utils/timelineUtils';
import ViewModeToggle from './ViewModeToggle';
import {
  CANVAS_PADDING,
  LABEL_LINE_HEIGHT,
  LABEL_OFFSET,
  fitTransform,
  labelWidthLimit,
  layoutGraph,
  wrapLabel,
  type Transform,
  type WrappedLabel,
} from './networkGraph.layout';
import './NetworkGraphView.css';

const LEGEND_STORAGE_KEY = 'cato.networkGraph.legendOpen';

/** Read whether the legend panel was left open; open unless the user closed it. */
const readLegendOpen = (): boolean => {
  try {
    return window.localStorage.getItem(LEGEND_STORAGE_KEY) !== 'false';
  } catch {
    return true;
  }
};

type TaskStatus = 'todo' | 'in_progress' | 'done' | 'blocked';

interface GraphNode extends d3.SimulationNodeDatum {
  id: string;
  task: Task;
  status: TaskStatus;
  progress: number;
  isActive: boolean;
  isZombie: boolean;
  isBottleneck: boolean;
  isGhost: boolean;
}

interface GraphLink extends d3.SimulationLinkDatum<GraphNode> {
  source: string | GraphNode;
  target: string | GraphNode;
  isRedundant?: boolean;
}

const NetworkGraphView = () => {
  const svgRef = useRef<SVGSVGElement>(null);
  const simulationRef = useRef<d3.Simulation<GraphNode, GraphLink> | null>(null);
  const nodesRef = useRef<GraphNode[]>([]);
  // The zoom behaviour and the "whole graph in view" transform of the current
  // layout, kept so the toolbar's zoom buttons can drive the same zoom the
  // mouse wheel does.
  const zoomRef = useRef<d3.ZoomBehavior<SVGSVGElement, unknown> | null>(null);
  const fitRef = useRef<Transform | null>(null);
  const [zoomPercent, setZoomPercent] = useState(100);

  // getDagTasks() builds a new array on every call. useShallow hands back the
  // previous array while it holds the same task objects, so the graph below is
  // rebuilt when the tasks change and not on every render of this component.
  const tasks = useVisualizationStore(useShallow((state) => state.getDagTasks()));
  const currentTime = useVisualizationStore((state) => state.currentTime);
  const selectTask = useVisualizationStore((state) => state.selectTask);
  const selectedTaskId = useVisualizationStore((state) => state.selectedTaskId);

  // Lifecycle panel via store (rendered at App level to avoid covering header)
  const setLifecycleTask = useVisualizationStore((state) => state.setLifecycleTask);
  // Which design-origin pill the user is hovering — highlights linked impl nodes
  const [hoveredGhostId, setHoveredGhostId] = useState<string | null>(null);

  // The legend is a side panel beside the canvas, never on top of it, so no
  // node can sit underneath it. Closing it gives its width back to the graph.
  const [legendOpen, setLegendOpen] = useState<boolean>(readLegendOpen);
  const toggleLegend = () => {
    setLegendOpen((open) => {
      try {
        window.localStorage.setItem(LEGEND_STORAGE_KEY, String(!open));
      } catch {
        // Storage can be unavailable (private window); the panel still toggles.
      }
      return !open;
    });
  };

  // The canvas size, tracked so the graph is laid out again when the window
  // is resized or the legend panel opens or closes.
  const [canvasSize, setCanvasSize] = useState({ width: 0, height: 0 });
  useEffect(() => {
    const svgElement = svgRef.current;
    if (!svgElement) return;
    const observer = new ResizeObserver(() => {
      const width = Math.round(svgElement.clientWidth);
      const height = Math.round(svgElement.clientHeight);
      setCanvasSize((size) =>
        size.width === width && size.height === height ? size : { width, height }
      );
    });
    observer.observe(svgElement);
    return () => observer.disconnect();
  }, []);

  // Design tasks rendered as HTML pills above the DAG (option 1 header strip).
  // Sorted so pill order is stable across renders.
  const designTasks = useMemo(
    () =>
      tasks
        .filter((t) => t.display_role === 'structural')
        .slice()
        .sort((a, b) => a.name.localeCompare(b.name)),
    [tasks]
  );

  // Map ghost (design) task id -> set of impl task ids that directly depend on it.
  // Used to highlight impl nodes when a pill is hovered.
  const ghostToImpls = useMemo(() => {
    const ghostIds = new Set(designTasks.map((t) => t.id));
    const map = new Map<string, Set<string>>();
    tasks.forEach((task) => {
      if (task.display_role === 'structural') return;
      (task.dependency_ids || []).forEach((depId) => {
        if (ghostIds.has(depId)) {
          if (!map.has(depId)) map.set(depId, new Set());
          map.get(depId)!.add(task.id);
        }
      });
    });
    return map;
  }, [tasks, designTasks]);

  // Build graph structure once when tasks change
  useEffect(() => {
    if (!svgRef.current) return;

    // Clear previous
    d3.select(svgRef.current).selectAll('*').remove();

    const width = svgRef.current.clientWidth;
    const height = svgRef.current.clientHeight;
    if (width === 0 || height === 0) return;

    const svg = d3.select(svgRef.current);

    // Create container for zoom
    const g = svg.append('g');

    // Prepare static data
    const snapshot = useVisualizationStore.getState().snapshot;
    if (!snapshot || !snapshot.start_time) return;

    const startTime = new Date(snapshot.start_time).getTime();
    // Time and selection are read once here, from the store, to draw the
    // graph's first frame. The effect below keeps them current; this one
    // must not rebuild the whole graph on every tick of the timeline.
    const { currentTime: timeAtBuild, selectedTaskId: selectedAtBuild } =
      useVisualizationStore.getState();
    const currentAbsTime = startTime + timeAtBuild;

    // Ghost (structural) nodes are filtered from display — their lineage is preserved via rawDepMap
    const visibleTasks = tasks.filter(task => task.display_role !== 'structural');
    const ghostIds = new Set(tasks.filter(t => t.display_role === 'structural').map(t => t.id));

    const nodes: GraphNode[] = visibleTasks.map(task => {
      const state = getTaskStateAtTime(task, currentAbsTime);
      return {
        id: task.id, task,
        status: state.status, progress: state.progress, isActive: state.isActive,
        isZombie: state.status === 'in_progress' && !task.assigned_agent_id,
        isBottleneck: (task.dependent_task_ids?.length || 0) >= 3,
        isGhost: false,
      };
    });

    const rawDepMap = new Map<string, Set<string>>();
    tasks.forEach(task => rawDepMap.set(task.id, new Set(task.dependency_ids || [])));

    // Bridge through ghost deps so visible tasks retain correct dependency structure
    const resolveGhostDeps = (depIds: string[], visited = new Set<string>()): Set<string> => {
      const resolved = new Set<string>();
      depIds.forEach(depId => {
        if (visited.has(depId)) return;
        visited.add(depId);
        if (ghostIds.has(depId)) {
          resolveGhostDeps(Array.from(rawDepMap.get(depId) || []), visited).forEach(id => resolved.add(id));
        } else {
          resolved.add(depId);
        }
      });
      return resolved;
    };

    const depMap = new Map<string, Set<string>>();
    visibleTasks.forEach(task => {
      depMap.set(task.id, resolveGhostDeps(Array.from(rawDepMap.get(task.id) || [])));
    });

    // Get all reachable nodes from a given task (including direct deps)
    const getAllReachable = (taskId: string, visited = new Set<string>()): Set<string> => {
      if (visited.has(taskId)) return new Set();
      visited.add(taskId);

      const directDeps = depMap.get(taskId) || new Set();
      const allReachable = new Set<string>();

      directDeps.forEach(depId => {
        allReachable.add(depId);
        const transitive = getAllReachable(depId, new Set(visited));
        transitive.forEach(td => allReachable.add(td));
      });

      return allReachable;
    };

    // Compute reduced dependencies for each task (ghosts included)
    const reducedDeps = new Map<string, Set<string>>();
    visibleTasks.forEach(task => {
      const directDeps = depMap.get(task.id) || new Set();
      const reduced = new Set<string>();

      // For each direct dependency, check if it's reachable via another direct dependency
      directDeps.forEach(depId => {
        let isTransitive = false;

        // Check if this dep is reachable through any OTHER direct dependency
        directDeps.forEach(otherDepId => {
          if (depId !== otherDepId) {
            const reachableFromOther = getAllReachable(otherDepId);
            if (reachableFromOther.has(depId)) {
              isTransitive = true;
            }
          }
        });

        // Only keep if it's not transitive
        if (!isTransitive) {
          reduced.add(depId);
        }
      });

      reducedDeps.set(task.id, reduced);
    });

    // Create links using reduced dependencies only (hide redundant/transitive dependencies)
    const links: GraphLink[] = [];

    visibleTasks.forEach(task => {
      const reducedDepsForTask = reducedDeps.get(task.id) || new Set();

      reducedDepsForTask.forEach(depId => {
        if (nodes.find(n => n.id === depId)) {
          // Only add non-redundant links
          links.push({
            source: depId,
            target: task.id,
            isRedundant: false,
          });
        }
      });
    });

    // Drop orphaned nodes (no edges after ghost removal — e.g. planning artifacts)
    const connectedIds = new Set<string>();
    links.forEach(l => { connectedIds.add(l.source as string); connectedIds.add(l.target as string); });
    const visibleNodes = nodes.filter(n => connectedIds.has(n.id));
    nodesRef.current = visibleNodes;

    const allLinks = links;

    // Color scale
    const statusColor = (status: TaskStatus, isActive: boolean) => {
      if (isActive) return '#3b82f6'; // Blue for active
      switch (status) {
        case 'todo': return '#64748b'; // Gray
        case 'in_progress': return '#3b82f6'; // Blue
        case 'done': return '#10b981'; // Green
        case 'blocked': return '#ef4444'; // Red
        default: return '#64748b';
      }
    };

    // Depth: Y position — how far from a root
    const calculateDepth = (nodeId: string, depthMap: Map<string, number>): number => {
      if (depthMap.has(nodeId)) return depthMap.get(nodeId)!;
      const deps = Array.from(depMap.get(nodeId) || []);
      if (deps.length === 0) { depthMap.set(nodeId, 0); return 0; }
      const depth = Math.max(...deps.map(d => calculateDepth(d, depthMap))) + 1;
      depthMap.set(nodeId, depth);
      return depth;
    };

    const depthMap = new Map<string, number>();
    visibleNodes.forEach(n => calculateDepth(n.id, depthMap));
    const maxDepth = Math.max(...Array.from(depthMap.values()));

    // Group nodes by which ghost task they originally depended on.
    // Ghost tasks encode the design stream each impl task came from —
    // they're filtered from the display but their lineage is still in rawDepMap.
    //
    // Two maps, different purposes:
    //   - nodePrimaryGhost: one ghost per impl node for COLUMN LAYOUT.
    //     Skips convergence (maxDepth) so fan-in nodes stay centered.
    //   - ghostToImpls: all ghosts any impl depends on, for MARKER RENDERING.
    //     Includes convergence so design tasks referenced only by final
    //     integration still appear. A node contributing multiple ghosts
    //     (e.g. both 'Design System' and 'Visual Design System') registers
    //     all of them, so every referenced design task gets a marker.
    const nodePrimaryGhost = new Map<string, string>();
    const ghostToImpls = new Map<string, Set<string>>();
    visibleNodes.forEach(node => {
      const depth = depthMap.get(node.id) || 0;
      const originalDeps = Array.from(rawDepMap.get(node.id) || []);
      const ghostDeps = originalDeps.filter(depId => ghostIds.has(depId));
      if (ghostDeps.length === 0) return;

      if (depth < maxDepth) {
        nodePrimaryGhost.set(node.id, ghostDeps[0]);
      }
      ghostDeps.forEach(gId => {
        if (!ghostToImpls.has(gId)) ghostToImpls.set(gId, new Set());
        ghostToImpls.get(gId)!.add(node.id);
      });
    });

    const primaryGhostIds = Array.from(new Set(nodePrimaryGhost.values()));

    // Wrap each label to a width the graph can afford, then place the nodes
    // so that no label or circle overlaps another (see networkGraph.layout).
    const labelFont = `500 11px ${getComputedStyle(svgRef.current).fontFamily}`;
    const measureContext = document.createElement('canvas').getContext('2d');
    if (measureContext) measureContext.font = labelFont;
    const measure = (text: string): number =>
      measureContext ? Math.ceil(measureContext.measureText(text).width) : text.length * 6;

    const layerCounts = new Map<number, number>();
    visibleNodes.forEach(n => {
      const d = depthMap.get(n.id)!;
      layerCounts.set(d, (layerCounts.get(d) || 0) + 1);
    });
    const densestLayer = Math.max(1, ...Array.from(layerCounts.values()));
    const labelLimit = labelWidthLimit(width - CANVAS_PADDING * 2, densestLayer);

    const labels = new Map<string, WrappedLabel>();
    visibleNodes.forEach(n => labels.set(n.id, wrapLabel(n.task.name, labelLimit, measure)));

    const { positions, bounds } = layoutGraph(
      visibleNodes.map(n => ({
        id: n.id,
        depth: depthMap.get(n.id)!,
        group: nodePrimaryGhost.get(n.id) ?? null,
        labelWidth: labels.get(n.id)!.width,
        labelLines: labels.get(n.id)!.lines.length,
      })),
      primaryGhostIds,
      { width, height },
    );
    visibleNodes.forEach(node => {
      const position = positions.get(node.id)!;
      node.x = position.x;
      node.y = position.y;
      node.fx = position.x;
      node.fy = position.y;
    });

    // Design-origin markers are rendered as HTML pills above the SVG (see JSX below).
    // Here we just keep the column layout driven by nodePrimaryGhost / primaryGhostIds.

    // Group sibling subtasks — used for hover-highlight only (no persistent visual)
    const subtaskGroups = new Map<string, { nodes: GraphNode[]; name: string }>();
    visibleNodes.forEach(node => {
      if (!node.task.parent_task_id) return;
      const pid = node.task.parent_task_id;
      if (!subtaskGroups.has(pid)) {
        subtaskGroups.set(pid, { nodes: [], name: node.task.parent_task_name || 'Group' });
      }
      subtaskGroups.get(pid)!.nodes.push(node);
    });

    // Assign a stable hue to each parent group
    const GROUP_COLORS = ['#8b5cf6', '#06b6d4', '#f59e0b', '#ec4899', '#10b981', '#f97316', '#6366f1'];
    const parentGroupColorMap = new Map<string, string>();
    Array.from(subtaskGroups.keys()).forEach((pid, idx) => {
      parentGroupColorMap.set(pid, GROUP_COLORS[idx % GROUP_COLORS.length]);
    });

    // Create node lookup map for link resolution
    const nodeMap = new Map<string, GraphNode>();
    visibleNodes.forEach(n => nodeMap.set(n.id, n));

    // Resolve link references from IDs to actual node objects
    allLinks.forEach(link => {
      if (typeof link.source === 'string') {
        link.source = nodeMap.get(link.source)!;
      }
      if (typeof link.target === 'string') {
        link.target = nodeMap.get(link.target)!;
      }
    });

    // No need for force simulation - we have explicit positions
    const simulation = d3.forceSimulation(visibleNodes);
    simulationRef.current = simulation;


    // Draw links
    const link = g.append('g')
      .selectAll('line')
      .data(allLinks)
      .enter().append('line')
      .attr('stroke', d => d.isRedundant ? '#ef4444' : '#475569')
      .attr('stroke-width', d => d.isRedundant ? 1.5 : 2)
      .attr('stroke-opacity', d => d.isRedundant ? 0.5 : 0.6)
      .attr('stroke-dasharray', d => d.isRedundant ? '5,5' : 'none')
      .attr('marker-end', d => d.isRedundant ? 'url(#arrow-redundant)' : 'url(#arrow)');

    // Add arrow markers
    const defs = svg.append('defs');

    defs.append('marker')
      .attr('id', 'arrow')
      .attr('viewBox', '0 -5 10 10')
      .attr('refX', 25)
      .attr('refY', 0)
      .attr('markerWidth', 6)
      .attr('markerHeight', 6)
      .attr('orient', 'auto')
      .append('path')
      .attr('d', 'M0,-5L10,0L0,5')
      .attr('fill', '#475569');

    defs.append('marker')
      .attr('id', 'arrow-redundant')
      .attr('viewBox', '0 -5 10 10')
      .attr('refX', 25)
      .attr('refY', 0)
      .attr('markerWidth', 6)
      .attr('markerHeight', 6)
      .attr('orient', 'auto')
      .append('path')
      .attr('d', 'M0,-5L10,0L0,5')
      .attr('fill', '#ef4444');

    // Draw nodes
    const node = g.append('g')
      .selectAll('g')
      .data(visibleNodes)
      .enter().append('g')
      .attr('cursor', 'pointer')
      .attr('class', d => `dag-node node-${d.id}`);

    // The label may be shortened; the full name is always one hover away.
    node.append('title').text(d => d.task.name);

    // Sibling-group glow ring — shown only on hover, hidden at rest
    node.append('circle')
      .attr('class', 'sibling-ring')
      .attr('r', 30)
      .attr('fill', 'none')
      .attr('stroke', '#8b5cf6')
      .attr('stroke-width', 3)
      .attr('opacity', 0)
      .style('pointer-events', 'none');

    // Design-link highlight ring — behind the node circle, hidden by default.
    // Shown when a design-origin pill is hovered and this node depends on that design.
    node.append('circle')
      .attr('class', 'design-link-ring')
      .attr('r', 28)
      .attr('fill', 'none')
      .attr('stroke', '#a855f7')
      .attr('stroke-width', 3)
      .attr('stroke-dasharray', '3,2')
      .attr('opacity', 0)
      .style('pointer-events', 'none');

    node.append('circle')
      .attr('class', 'node-circle')
      .attr('r', 20)
      .attr('fill', d => d.isGhost ? 'transparent' : statusColor(d.status, d.isActive))
      .attr('stroke', d => {
        if (d.isGhost) return '#64748b';
        if (d.id === selectedAtBuild) return '#f59e0b';
        if (d.isZombie) return '#ef4444';
        if (d.isBottleneck) return '#f97316';
        return '#1e293b';
      })
      .attr('stroke-width', d => (d.isGhost || d.id === selectedAtBuild) ? 2 : (d.isZombie || d.isBottleneck) ? 3 : 2)
      .attr('stroke-dasharray', d => d.isGhost ? '4,3' : 'none')
      .attr('opacity', d => d.isGhost ? 0.6 : 1)
      .on('click', (_, d) => {
        if (!d.isGhost) { selectTask(d.id); setLifecycleTask(d.task); }
      });

    // Sibling hover: on mouseenter highlight all siblings, dim everything else
    node.on('mouseenter', (_, d) => {
      const pid = d.task.parent_task_id;
      if (!pid || !subtaskGroups.has(pid)) return;

      const siblingIds = new Set(subtaskGroups.get(pid)!.nodes.map(n => n.id));
      const color = parentGroupColorMap.get(pid) || '#8b5cf6';

      g.selectAll<SVGGElement, GraphNode>('.dag-node')
        .each(function(nd) {
          const isSibling = siblingIds.has(nd.id);
          const el = d3.select(this);
          el.select('.node-circle')
            .transition().duration(120)
            .attr('opacity', isSibling ? 1 : 0.12);
          el.select('.node-label')
            .transition().duration(120)
            .attr('opacity', isSibling ? 1 : 0.12);
          el.select('.node-progress')
            .transition().duration(120)
            .attr('opacity', isSibling ? 1 : 0.12);
          el.select('.sibling-ring')
            .transition().duration(120)
            .attr('opacity', isSibling ? 0.9 : 0)
            .attr('stroke', color);
        });

      g.selectAll('line')
        .transition().duration(120)
        .attr('opacity', 0.05);

    }).on('mouseleave', (_, d) => {
      const pid = d.task.parent_task_id;
      if (!pid || !subtaskGroups.has(pid)) return;

      g.selectAll<SVGGElement, GraphNode>('.dag-node')
        .each(function(nd) {
          const el = d3.select(this);
          el.select('.node-circle')
            .transition().duration(180)
            .attr('opacity', nd.isGhost ? 0.6 : 1);
          el.select('.node-label')
            .transition().duration(180)
            .attr('opacity', nd.isGhost ? 0.6 : 1);
          el.select('.node-progress')
            .transition().duration(180)
            .attr('opacity', nd.isGhost ? 0.6 : 1);
          el.select('.sibling-ring')
            .transition().duration(180)
            .attr('opacity', 0);
        });

      g.selectAll('line')
        .transition().duration(180)
        .attr('opacity', 0.6);
    });

    node.append('text')
      .attr('class', 'node-label')
      .attr('text-anchor', 'middle')
      .attr('fill', d => d.isGhost ? '#64748b' : '#e2e8f0')
      .attr('font-size', '11px')
      .attr('font-weight', '500')
      .attr('opacity', d => d.isGhost ? 0.6 : 1)
      .style('pointer-events', 'none')
      .selectAll('tspan')
      .data(d => labels.get(d.id)!.lines)
      .enter().append('tspan')
      .attr('x', 0)
      .attr('y', (_, line) => LABEL_OFFSET + line * LABEL_LINE_HEIGHT)
      .text(line => line);

    node.append('text')
      .attr('class', 'node-progress')
      .text(d => d.isGhost ? 'Design' : `${d.progress}%`)
      .attr('x', 0)
      .attr('y', 5)
      .attr('text-anchor', 'middle')
      .attr('fill', d => d.isGhost ? '#64748b' : 'white')
      .attr('font-size', '10px')
      .attr('font-weight', d => d.isGhost ? '500' : '700')
      .attr('font-style', d => d.isGhost ? 'italic' : 'normal')
      .style('pointer-events', 'none');

    // Positions are already set explicitly in hierarchical layout
    // No simulation needed - just position the elements
    simulation.stop();

    // Position nodes and links based on hierarchical layout
    link
      .attr('x1', d => (d.source as GraphNode).x!)
      .attr('y1', d => (d.source as GraphNode).y!)
      .attr('x2', d => (d.target as GraphNode).x!)
      .attr('y2', d => (d.target as GraphNode).y!);

    node.attr('transform', d => `translate(${d.x},${d.y})`);

    // Zoom behavior
    // Start with the whole graph in view. A graph wider or taller than the
    // canvas is scaled down to fit; one that fits is shown at full size.
    const fit = fitTransform(bounds, width, height);
    const zoom = d3.zoom<SVGSVGElement, unknown>()
      .scaleExtent([Math.min(0.5, fit.k), 3])
      .on('zoom', (event) => {
        g.attr('transform', event.transform);
        const percent = Math.round(event.transform.k * 100);
        setZoomPercent((current) => (current === percent ? current : percent));
      });

    zoomRef.current = zoom;
    fitRef.current = fit;
    svg.call(zoom);
    svg.call(zoom.transform, d3.zoomIdentity.translate(fit.x, fit.y).scale(fit.k));

    return () => {
      simulation.stop();
    };
    // Re-run when tasks change or the canvas is resized (not on selection!)
  }, [tasks, canvasSize.width, canvasSize.height, selectTask, setLifecycleTask]);

  // Update visual properties when time or selection changes
  useEffect(() => {
    if (!svgRef.current || nodesRef.current.length === 0) return;

    const snapshot = useVisualizationStore.getState().snapshot;
    if (!snapshot || !snapshot.start_time) return;

    const startTime = new Date(snapshot.start_time).getTime();
    const currentAbsTime = startTime + currentTime;

    const svg = d3.select(svgRef.current);

    nodesRef.current.forEach(node => {
      if (node.isGhost) return;
      const state = getTaskStateAtTime(node.task, currentAbsTime);
      node.status = state.status;
      node.progress = state.progress;
      node.isActive = state.isActive;
      node.isZombie = state.status === 'in_progress' && !node.task.assigned_agent_id;
      node.isBottleneck = (node.task.dependent_task_ids?.length || 0) >= 3;
    });

    const statusColor = (status: TaskStatus, isActive: boolean) => {
      if (isActive) return '#3b82f6';
      switch (status) {
        case 'todo': return '#64748b';
        case 'in_progress': return '#3b82f6';
        case 'done': return '#10b981';
        case 'blocked': return '#ef4444';
        default: return '#64748b';
      }
    };

    svg.selectAll('.node-circle')
      .data(nodesRef.current)
      .attr('fill', d => d.isGhost ? 'transparent' : statusColor(d.status, d.isActive))
      .attr('stroke', d => {
        if (d.isGhost) return '#64748b';
        if (d.id === selectedTaskId) return '#f59e0b';
        if (d.isZombie) return '#ef4444';
        if (d.isBottleneck) return '#f97316';
        return '#1e293b';
      })
      .attr('stroke-width', d => {
        if (d.id === selectedTaskId) return 4;
        if (d.isZombie || d.isBottleneck) return 3;
        return 2;
      })
      .attr('class', d => `node-circle ${!d.isGhost && d.isActive ? 'pulsing-node' : ''}`);

    svg.selectAll('.node-progress')
      .data(nodesRef.current)
      .text(d => d.isGhost ? 'Design' : `${d.progress}%`);

  }, [currentTime, selectedTaskId]); // Re-run when time or selection changes

  // Toggle the design-link ring on nodes depending on the hovered design pill.
  useEffect(() => {
    if (!svgRef.current) return;
    const linkedIds = hoveredGhostId
      ? ghostToImpls.get(hoveredGhostId) || new Set<string>()
      : new Set<string>();
    d3.select(svgRef.current)
      .selectAll<SVGCircleElement, GraphNode>('.design-link-ring')
      .attr('opacity', (d) => (linkedIds.has(d.id) ? 0.9 : 0));
  }, [hoveredGhostId, ghostToImpls]);

  // Toolbar zoom: the same zoom the mouse wheel drives, for people who do not
  // scroll to zoom and for getting back after panning away.
  const zoomBy = (factor: number) => {
    if (!svgRef.current || !zoomRef.current) return;
    d3.select(svgRef.current).transition().duration(150).call(zoomRef.current.scaleBy, factor);
  };
  const zoomToFit = () => {
    if (!svgRef.current || !zoomRef.current || !fitRef.current) return;
    const { k, x, y } = fitRef.current;
    d3.select(svgRef.current)
      .transition()
      .duration(200)
      .call(zoomRef.current.transform, d3.zoomIdentity.translate(x, y).scale(k));
  };

  return (
    <div className="network-graph-view">
      <div className="graph-toolbar">
        <ViewModeToggle />
        <div className="zoom-controls" role="group" aria-label="Graph zoom">
          <span className="zoom-label">Zoom</span>
          <button
            type="button"
            className="zoom-button"
            onClick={() => zoomBy(1 / 1.3)}
            aria-label="Zoom out"
            title="Zoom out"
          >
            −
          </button>
          <span className="zoom-percent" aria-live="polite">{zoomPercent}%</span>
          <button
            type="button"
            className="zoom-button"
            onClick={() => zoomBy(1.3)}
            aria-label="Zoom in"
            title="Zoom in"
          >
            +
          </button>
          <button
            type="button"
            className="zoom-button zoom-fit"
            onClick={zoomToFit}
            title="Show the whole graph"
          >
            Fit
          </button>
        </div>
      </div>
      {designTasks.length > 0 && (
        <div className="design-origins-strip">
          <div className="strip-label">Design Origins</div>
          <div className="strip-pills">
            {designTasks.map((t) => {
              const count = ghostToImpls.get(t.id)?.size ?? 0;
              const displayName = t.name.replace(/^Design\s+/i, '');
              return (
                <button
                  key={t.id}
                  type="button"
                  className={`design-pill ${hoveredGhostId === t.id ? 'active' : ''} ${
                    selectedTaskId === t.id ? 'selected' : ''
                  }`}
                  onMouseEnter={() => setHoveredGhostId(t.id)}
                  onMouseLeave={() => setHoveredGhostId(null)}
                  onClick={() => {
                    selectTask(t.id);
                    setLifecycleTask(t);
                  }}
                  title={`${t.name} — ${count} dependent task${count === 1 ? '' : 's'}`}
                >
                  <span className="pill-icon" aria-hidden>◐</span>
                  <span className="pill-name">{displayName}</span>
                  {count > 0 && <span className="pill-count">{count}</span>}
                </button>
              );
            })}
          </div>
        </div>
      )}
      <div className="network-graph-body">
      <aside
        className={`legend ${legendOpen ? 'open' : 'collapsed'}`}
        aria-label="Graph legend"
      >
        <button
          type="button"
          className="legend-toggle"
          onClick={toggleLegend}
          aria-expanded={legendOpen}
          title={legendOpen ? 'Hide the legend' : 'Show the legend'}
        >
          <span className="legend-toggle-label">Legend</span>
          <span className="legend-toggle-icon" aria-hidden>{legendOpen ? '‹' : '›'}</span>
        </button>
        {legendOpen && (
        <div className="legend-sections">
        <div className="legend-section">
          <div className="legend-title">Status</div>
          <div className="legend-item">
            <div className="legend-color" style={{ backgroundColor: '#64748b' }}></div>
            <span>Backlog</span>
          </div>
          <div className="legend-item">
            <div className="legend-color" style={{ backgroundColor: '#3b82f6' }}></div>
            <span>In Progress</span>
          </div>
          <div className="legend-item">
            <div className="legend-color" style={{ backgroundColor: '#10b981' }}></div>
            <span>Done</span>
          </div>
          <div className="legend-item">
            <div className="legend-color" style={{ backgroundColor: '#ef4444' }}></div>
            <span>Blocked</span>
          </div>
        </div>
        <div className="legend-section">
          <div className="legend-title">Design Origins</div>
          <div className="legend-item">
            <div className="legend-border" style={{ borderColor: '#a855f7', borderStyle: 'dashed', backgroundColor: 'transparent' }}></div>
            <span>Hover a pill to highlight dependents</span>
          </div>
        </div>
        <div className="legend-section">
          <div className="legend-title">Subtask Groups</div>
          <div className="legend-item">
            <div className="legend-border" style={{ borderColor: '#8b5cf6', borderStyle: 'solid', backgroundColor: 'transparent' }}></div>
            <span>Hover node to highlight siblings</span>
          </div>
        </div>
        <div className="legend-section">
          <div className="legend-title">Diagnostics</div>
          <div className="legend-item">
            <div className="legend-border" style={{ borderColor: '#ef4444', borderStyle: 'solid' }}></div>
            <span>Zombie (no agent)</span>
          </div>
          <div className="legend-item">
            <div className="legend-border" style={{ borderColor: '#f97316', borderStyle: 'solid' }}></div>
            <span>Bottleneck (3+ deps)</span>
          </div>
          <div className="legend-item">
            <div className="legend-line" style={{ borderTop: '2px dashed #ef4444' }}></div>
            <span>Redundant dep</span>
          </div>
        </div>
        </div>
        )}
      </aside>
      <svg ref={svgRef} className="network-svg" />
      </div>

    </div>
  );
};

export default NetworkGraphView;
