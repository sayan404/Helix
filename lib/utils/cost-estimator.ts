import { ArchitectureBlueprint, CostEstimation } from '../types';

// Load simulation lives in lib/sim/load-simulator.ts (graph-based model).

export function estimateCost(architecture: ArchitectureBlueprint): CostEstimation {
  const serviceCount = architecture.services.filter(s => s.type === 'service').length;
  const dbCount = architecture.services.filter(s => s.type === 'database').length;
  const cacheCount = architecture.services.filter(s => s.type === 'cache').length;
  const queueCount = architecture.services.filter(s => s.type === 'queue').length;
  
  // Base compute cost per service (assuming small instances)
  const computeCost = serviceCount * 50; // $50/month per service
  
  // Database costs
  const storageCost = dbCount * 100; // $100/month per database
  
  // Network and additional services
  const networkCost = serviceCount * 20; // $20/month network per service
  const additionalCost = (cacheCount * 30) + (queueCount * 40); // Cache: $30, Queue: $40
  
  const total = computeCost + storageCost + networkCost + additionalCost;
  
  return {
    monthly_cost: total,
    breakdown: {
      compute: computeCost,
      storage: storageCost,
      network: networkCost,
      additional: additionalCost,
    },
    assumptions: [
      `${serviceCount} services @ $50/month each`,
      `${dbCount} databases @ $100/month each`,
      `Network traffic @ $20/service/month`,
      `${cacheCount} cache instances @ $30/month each`,
      `${queueCount} message queues @ $40/month each`,
      'Estimates based on moderate traffic (1M requests/month)',
      'Costs may vary based on actual usage and cloud provider',
    ],
  };
}
