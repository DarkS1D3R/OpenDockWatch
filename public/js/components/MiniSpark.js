import { METRICS_HISTORY_LEN } from '../constants.js';
import { padSlots, sparkPaths, isIdleSeries } from '../lib/spark.js';

// The cell-sized sparkline in each List-view row - stripped SparkTile drawing with no header/
// axis/legend/crosshair (see docs/architecture/frontend.md). Scale is per container against its own peak, not shared
// across rows (which would flatten quiet containers to a line) - the peak goes in the title attr.
export default {
  name: 'MiniSpark',
  props: {
    samples: { type: Array, required: true },
    variant: { type: String, required: true }, // 'cpu' | 'mem' - selects the spark-*-<variant> classes
    idleBelow: { type: Number, default: null }, // dim and flatten a series whose every sample is under this
    slotCount: { type: Number, default: METRICS_HISTORY_LEN },
  },
  computed: {
    slots() {
      return padSlots(this.samples, this.slotCount);
    },
    peak() {
      const real = this.samples.filter((v) => v != null);
      return real.length ? Math.max(...real) : 0;
    },
    idle() {
      return isIdleSeries(this.samples, this.idleBelow);
    },
    paths() {
      // Peak 0 pins every point to the bottom, so a 0.02% blip is not scaled up to full height.
      return sparkPaths(this.slots, this.idle ? 0 : this.peak);
    },
    hasData() {
      return this.paths.line !== '';
    },
  },
  template: `
    <span class="mini-spark" :class="{ 'mini-spark-idle': idle }">
      <svg v-if="hasData" class="mini-spark-svg" viewBox="0 0 100 30" preserveAspectRatio="none">
        <path v-if="!idle" :class="'spark-area spark-area-' + variant" :d="paths.area"></path>
        <path :class="'spark-line spark-line-' + variant" :d="paths.line" vector-effect="non-scaling-stroke"></path>
      </svg>
      <span v-else class="mini-spark-empty"></span>
    </span>
  `,
};
