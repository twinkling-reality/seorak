// Baseline demo OverviewSnapshot.
// Domain builders live in ./baseline/*; this file keeps existing import paths stable.
export {
  DEFAULT_PERIOD_DAYS,
  buildDemoProjects,
  rollupProjects,
  createBaselineOverview,
  buildBaselineMachine,
  buildOvernightMachine,
} from './baseline/index.js';
