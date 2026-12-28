import { useCallback, useEffect, useState } from 'react';
import type { FootprintReading, LeakFinding } from '@seorak/types';

import {
  readFootprint,
  readLeaks,
  readResources,
  type FootprintAvailability,
  type FootprintRead,
  type ResourceList,
} from '../../lib/footprint/footprintClient.js';

export interface FootprintReads {
  /** Null until the first read answers. */
  footprint: FootprintRead<FootprintReading> | null;
  resources: FootprintRead<ResourceList> | null;
  leaks: FootprintRead<LeakFinding[]> | null;
  /** The generation of the read on screen; -1 until the first answers. */
  answeredGeneration: number;
}

const LOADING: FootprintReads = { footprint: null, resources: null, leaks: null, answeredGeneration: -1 };

/**
 * The section's three reads, asked together. A reload keeps the last answer on
 * screen until the new one lands, so a refresh never blanks the list.
 *
 * Each read has a generation, counted up by every reload. A reload aborts the
 * read before it, so only the newest generation's answer ever lands, and
 * `answeredGeneration > g` means a read that started after generation `g` has
 * answered.
 *
 * `availability` is the one the view read at mount; every read goes by it, so a
 * descriptor lost mid-life cannot change where the section reads from.
 */
export function useFootprint(
  availability: FootprintAvailability,
  leakDays: 7 | 30 = 7,
): FootprintReads & { generation: number; reload: () => void } {
  const [reads, setReads] = useState<FootprintReads>(LOADING);
  const [generation, setGeneration] = useState(0);

  // Footprint + resources reload only when availability or manual reload generation changes.
  useEffect(() => {
    const controller = new AbortController();
    void Promise.all([
      readFootprint(controller.signal, availability),
      readResources(controller.signal, availability),
    ]).then(([footprint, resources]) => {
      if (!controller.signal.aborted) {
        setReads((prev) => ({
          ...prev,
          footprint,
          resources,
          answeredGeneration: generation,
        }));
      }
    });
    return () => controller.abort();
  }, [generation, availability]);

  // Leaks also refetch independently when leakDays (7d vs 30d) toggles, avoiding
  // redundant full-disk /footprint and /resources round-trips.
  useEffect(() => {
    const controller = new AbortController();
    const leaksPromise =
      leakDays === 7
        ? readLeaks(controller.signal, availability)
        : readLeaks(controller.signal, availability, leakDays);
    void leaksPromise.then((leaks) => {
      if (!controller.signal.aborted) {
        setReads((prev) => ({
          ...prev,
          leaks,
          answeredGeneration: Math.max(prev.answeredGeneration, generation),
        }));
      }
    });
    return () => controller.abort();
  }, [generation, availability, leakDays]);

  const reload = useCallback(() => setGeneration((n) => n + 1), []);
  return { ...reads, generation, reload };
}
