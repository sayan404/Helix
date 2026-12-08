import React, { memo, useMemo, useContext, createContext } from 'react';
import { Handle, Position, NodeProps } from 'reactflow';
import { Copy as Layers, Cpu } from 'lucide-react';
import { twMerge } from 'tailwind-merge';
import { getComponentIcon, getThemeStyles, roleVisual } from './utils/componentHelpers';
import { roleLabel } from '@/lib/roles';
import { LogoTile, useNodeLogoSrc } from './logos';
import { DiagramFxContext } from './FlowEdge';


export interface NodeLoad {
  utilization: number;
  loadRps: number;
  status: 'ok' | 'warm' | 'hot' | 'saturated';
  isBottleneck: boolean;
  onRequestPath: boolean;
}

/** Per-node load from the last simulation, keyed by node id (null = hidden). */
export const SimulationOverlayContext = createContext<Map<string, NodeLoad> | null>(null);

const LOAD_STYLES: Record<NodeLoad['status'], string> = {
  ok: 'bg-emerald-500/15 text-emerald-700 ring-emerald-500/40 dark:text-emerald-300',
  warm: 'bg-amber-400/20 text-amber-700 ring-amber-500/40 dark:text-amber-300',
  hot: 'bg-orange-500/20 text-orange-700 ring-orange-500/50 dark:text-orange-300',
  saturated: 'bg-red-500/20 text-red-700 ring-red-500/60 dark:text-red-300',
};

function LoadBadge({ load }: { load: NodeLoad }) {
  const pct = Math.round(load.utilization * 100);
  return (
    <div
      className={twMerge(
        'absolute -top-3 right-2 rounded-full px-2 py-0.5 text-[10px] font-semibold ring-1 backdrop-blur-sm',
        LOAD_STYLES[load.status]
      )}
      title={`${pct}% utilized at ${Math.round(load.loadRps).toLocaleString()} RPS${
        load.onRequestPath ? '' : ' (async, off the request path)'
      }`}
    >
      {load.isBottleneck ? 'Bottleneck · ' : ''}
      {pct > 999 ? '>999' : pct}%{load.onRequestPath ? '' : ' · async'}
    </div>
  );
}

interface CustomNodeProps extends NodeProps {
  componentLibrary?: any[];
}

const CustomNode = ({ id, data, selected }: CustomNodeProps) => {
  const load = useContext(SimulationOverlayContext)?.get(id);
  const { focusIds } = useContext(DiagramFxContext);
  const dimmed = !!focusIds && !focusIds.has(id);
  const enterDelay = Number(data.__enterDelay) || 0;
  const replicas = Number(data.replicas);
  // Dynamic lookup of component definition and styles
  const { def, styles, Icon } = useMemo(() => {
    // Roles are free-form: the look follows what the component does.
    const def = roleVisual(data.type, data.technology);
    const styles = getThemeStyles(def.colorTheme);
    const Icon = getComponentIcon(def.icon);
    return { def, styles, Icon };
  }, [data.type, data.technology]);
  const logoSrc = useNodeLogoSrc(data.logo, data.technology);

  return (
    <div
      style={{
        // Entrance stagger; the "new" glow starts once the node has landed.
        animationDelay: data.__isNew
          ? `${enterDelay}ms, ${enterDelay + 600}ms`
          : `${enterDelay}ms`,
      }}
      className={twMerge(
        "px-4 py-3 shadow-md rounded-lg border-2 w-[220px] transition-[opacity,filter,box-shadow,border-color] duration-200 group relative hover:shadow-xl",
        data.__isNew ? "node-new" : "node-enter",
        dimmed && "node-dimmed",
        styles.border,
        styles.bg,
        styles.shadow,
        selected 
          ? "ring-2 ring-offset-2 ring-indigo-500 shadow-xl dark:ring-offset-gray-900" 
          : "border-opacity-60 hover:border-opacity-100 dark:border-opacity-60 dark:hover:border-opacity-100",
        load?.isBottleneck && !selected
          ? "ring-2 ring-offset-2 ring-red-500 dark:ring-offset-gray-900 node-bottleneck"
          : ""
      )}
    >
      {load && <LoadBadge load={load} />}
      {data.__isNew && (
        <div className="absolute -top-3 left-3 rounded-full bg-emerald-500 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide text-white shadow-md shadow-emerald-500/40">
          New
        </div>
      )}
      {/* Top Handle (Target) */}
      <Handle 
        id="target-top" 
        type="target" 
        position={Position.Top} 
        className="w-3 h-3 !bg-gray-400 group-hover:!bg-indigo-500 transition-colors dark:!bg-gray-500 dark:group-hover:!bg-indigo-400" 
      />
      
      {/* Right Handle (Source) */}
      <Handle 
        id="source-right" 
        type="source" 
        position={Position.Right} 
        className="w-3 h-3 !bg-gray-400 group-hover:!bg-indigo-500 transition-colors dark:!bg-gray-500 dark:group-hover:!bg-indigo-400" 
      />

      {/* Left Handle (Target) */}
      <Handle 
        id="target-left" 
        type="target" 
        position={Position.Left} 
        className="w-3 h-3 !bg-gray-400 group-hover:!bg-indigo-500 transition-colors dark:!bg-gray-500 dark:group-hover:!bg-indigo-400" 
      />

      <div className="flex items-start justify-between mb-2">
        <div className="flex items-center gap-2">
          <LogoTile
            src={logoSrc}
            fallback={
              <div className="p-1.5 rounded-md bg-white/60 dark:bg-black/40 backdrop-blur-sm ring-1 ring-black/5 dark:ring-white/10">
                <Icon className={twMerge("w-4 h-4", styles.text, styles.darkText)} />
              </div>
            }
          />
          <span
            className="max-w-[150px] truncate text-xs font-bold uppercase tracking-wider text-gray-500 dark:text-gray-400"
            title={roleLabel(data.type)}
          >
            {roleLabel(data.type)}
          </span>
        </div>
      </div>

      <div className="font-bold text-gray-800 dark:text-gray-100 text-sm truncate" title={data.name}>
        {data.name}
      </div>
      
      <div className="mt-1 text-xs text-gray-500 dark:text-gray-400 flex items-center gap-1">
        <Cpu className="w-3 h-3 shrink-0" />
        <span className="truncate">{data.technology}</span>
        {Number.isInteger(replicas) && replicas > 1 && (
          <span
            className="ml-auto inline-flex shrink-0 items-center gap-0.5 rounded-md bg-indigo-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-indigo-600 ring-1 ring-indigo-500/30 dark:text-indigo-300"
            title={`${replicas} instances`}
          >
            <Layers className="h-2.5 w-2.5" />×{replicas}
          </span>
        )}
      </div>

      {/* Bottom Handle (Source) */}
      <Handle 
        id="source-bottom" 
        type="source" 
        position={Position.Bottom} 
        className="w-3 h-3 !bg-gray-400 group-hover:!bg-indigo-500 transition-colors dark:!bg-gray-500 dark:group-hover:!bg-indigo-400" 
      />
    </div>
  );
};

export default memo(CustomNode);

