export interface SystemNode {
  id: string;
  name: string;
  /**
   * Free-form role, e.g. "service", "vector-db", "workflow-engine",
   * "payment-provider". How it behaves comes from kindOf() in lib/roles.
   */
  type: string;
  technology?: string;
  description?: string;
  /** Instances/nodes to run; unset = default for the design's scaling model. */
  replicas?: number;
  /**
   * Logo: "si:<slug>" for a brand icon, or a small uploaded data: image.
   * Unset = picked automatically from the technology. Never sent to models.
   */
  logo?: string;
}

export interface SystemEdge {
  source: string;
  target: string;
  type: "sync" | "async" | "pub-sub";
  protocol?: string;
}

export interface ArchitectureBlueprint {
  id: string;
  prompt: string;
  services: SystemNode[];
  connections: SystemEdge[];
  patterns: string[];
  scaling_model: "horizontal" | "vertical" | "hybrid";
  summary: string;
  estimated_cost?: CostEstimation;
  created_at: string;
  updated_at: string;
  product_description?: string;
  workflow_documentation?: {
    components: Array<{
      id: string;
      name: string;
      description: string;
      endpoints?: Array<{
        method: string;
        path: string;
        description: string;
        request?: any;
        response?: any;
      }>;
    }>;
    workflows: Array<{
      name: string;
      description: string;
      steps: Array<{
        component: string;
        action: string;
        description: string;
      }>;
    }>;
  };
}

export interface CostEstimation {
  monthly_cost: number;
  breakdown: {
    compute: number;
    storage: number;
    network: number;
    additional: number;
  };
  assumptions: string[];
}

export interface SimulatedNode {
  id: string;
  name: string;
  type: SystemNode["type"];
  technology?: string;
  /** Human-readable capacity model used, e.g. "Node.js instance". */
  model: string;
  instances: number;
  /** Total sustainable throughput across instances. */
  capacity_rps: number;
  /** Calls this component receives per incoming request. */
  calls_per_request: number;
  /** Load at the target RPS. */
  load_rps: number;
  /** ρ at the target RPS (>= 1 means saturated). */
  utilization: number;
  /** Mean time spent in this component at the target RPS. */
  latency_ms: number;
  status: "ok" | "warm" | "hot" | "saturated";
  /** False for async consumers: users don't wait on them. */
  on_request_path: boolean;
}

export interface ScalabilityMetrics {
  /** Entry RPS at which the first component saturates. */
  max_rps: number;
  avg_latency_ms: number;
  p95_latency_ms: number;
  p99_latency_ms: number;
  load_points: Array<{
    load: number;
    latency: number;
    p95_latency?: number;
    success_rate: number;
  }>;
  /** RPS the latency/utilization figures were evaluated at. */
  target_rps?: number;
  success_rate?: number;
  bottleneck?: {
    id: string;
    name: string;
    type: SystemNode["type"];
    capacity_rps: number;
    calls_per_request: number;
    on_request_path: boolean;
    suggestion: string;
  } | null;
  nodes?: SimulatedNode[];
  assumptions?: string[];
  note?: string;
}

export interface CodeTemplate {
  service_name: string;
  files: {
    [filename: string]: string;
  };
}

export interface ExportPackage {
  architecture: ArchitectureBlueprint;
  code_templates: CodeTemplate[];
  docker_compose: string;
  dockerfile: string;
}
