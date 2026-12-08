import { NextRequest, NextResponse } from 'next/server';
import { simulateArchitecture } from '@/lib/sim/load-simulator';
import { ArchitectureBlueprint } from '@/lib/types';
import { monitorApiRoute } from "@/lib/monitoring/api-monitoring";
import * as Sentry from "@sentry/nextjs";

export async function POST(request: NextRequest) {
  return monitorApiRoute(
    { route: "/api/simulate", method: "POST", request },
    async () => {
      try {
        const architecture: ArchitectureBlueprint = await request.json();

        if (
          !architecture ||
          !Array.isArray(architecture.services) ||
          (architecture.connections && !Array.isArray(architecture.connections))
        ) {
          return NextResponse.json(
            { error: 'Valid architecture blueprint required' },
            { status: 400 }
          );
        }

        const targetParam = Number(
          new URL(request.url).searchParams.get('targetRps')
        );
        const metrics = simulateArchitecture(architecture, {
          targetRps:
            Number.isFinite(targetParam) && targetParam > 0
              ? Math.min(targetParam, 10_000_000)
              : undefined,
        });

        return NextResponse.json(metrics);
      } catch (error) {
        console.error('Error in simulate API:', error);
        Sentry.captureException(error);
        return NextResponse.json(
          { error: 'Failed to simulate load' },
          { status: 500 }
        );
      }
    }
  );
}

