// Lazy loader for ?demo=1 fixture builders so real dashboard users never pay
// entry-chunk bytes for synthetic demo data.
import { useEffect, useState } from 'react';
import type { DemoData, DemoScenarioId } from './demo/index.js';
import type { Intervention, OverviewSnapshot } from './apiSchemas.js';

export interface DemoBundle {
  getDemoData: (id?: DemoScenarioId | string | null, rangeDays?: number) => DemoData;
  buildDemoInterventions: (overview: OverviewSnapshot) => Intervention[];
}

let cachedBundle: DemoBundle | null = null;
let inflight: Promise<DemoBundle> | null = null;

export function getCachedDemoBundle(): DemoBundle | null {
  return cachedBundle;
}

export function loadDemoBundle(): Promise<DemoBundle> {
  if (cachedBundle) return Promise.resolve(cachedBundle);
  if (!inflight) {
    inflight = Promise.all([
      import('./demo/index.js'),
      import('./demo/interventions.js'),
    ]).then(([demoMod, intMod]) => {
      cachedBundle = {
        getDemoData: demoMod.getDemoData,
        buildDemoInterventions: intMod.buildDemoInterventions,
      };
      return cachedBundle;
    });
  }
  return inflight;
}

export function useDemoBundle(active: boolean): DemoBundle | null {
  const [bundle, setBundle] = useState<DemoBundle | null>(() => (active ? cachedBundle : null));

  useEffect(() => {
    if (!active) return;
    if (cachedBundle) {
      setBundle(cachedBundle);
      return;
    }
    let cancelled = false;
    void loadDemoBundle().then((loaded) => {
      if (!cancelled) setBundle(loaded);
    });
    return () => {
      cancelled = true;
    };
  }, [active]);

  return active ? bundle : null;
}
