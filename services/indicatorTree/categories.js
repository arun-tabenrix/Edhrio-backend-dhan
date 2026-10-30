'use strict';

/**
 * Hierarchical Indicator Categories Taxonomy
 */
const CATEGORIES = {
  TREND: {
    id: 'TREND',
    label: 'Trend Following',
    description: 'Indicators that identify market direction and trend strength',
    subcategories: {
      MOVING_AVERAGES: {
        id: 'MOVING_AVERAGES',
        label: 'Moving Averages',
        description: 'Single and multiple moving average smoothers'
      },
      DIRECTIONAL: {
        id: 'DIRECTIONAL',
        label: 'Direction & Trend Filters',
        description: 'Directional movement, trend stops, and trailing bands'
      }
    }
  },
  MOMENTUM: {
    id: 'MOMENTUM',
    label: 'Momentum & Oscillators',
    description: 'Indicators measuring the rate of price change and overbought/oversold levels',
    subcategories: {
      OSCILLATORS: {
        id: 'OSCILLATORS',
        label: 'Oscillators',
        description: 'Bounded and unbounded momentum oscillators'
      },
      VELOCITY: {
        id: 'VELOCITY',
        label: 'Velocity & Rate of Change',
        description: 'Pure velocity and distance momentum'
      }
    }
  },
  VOLATILITY: {
    id: 'VOLATILITY',
    label: 'Volatility & Channels',
    description: 'Measures of market dispersion, price envelopes, and volatility breakout bands',
    subcategories: {
      BANDS_CHANNELS: {
        id: 'BANDS_CHANNELS',
        label: 'Bands & Channels',
        description: 'Dynamic price envelopes based on variance or true range'
      },
      RANGE_DISPERSION: {
        id: 'RANGE_DISPERSION',
        label: 'Range & Dispersion',
        description: 'True range, standard deviation, and volatility metrics'
      }
    }
  },
  VOLUME: {
    id: 'VOLUME',
    label: 'Volume & Liquidity',
    description: 'Volume flow, cumulative indicators, and institutional volume profiling',
    subcategories: {
      FLOW: {
        id: 'FLOW',
        label: 'Volume Flow & Pressure',
        description: 'Volume-weighted accumulation and directional flow'
      },
      PROFILE: {
        id: 'PROFILE',
        label: 'Volume Profiles & VWAP',
        description: 'Price-volume distribution and anchor-based VWAP'
      }
    }
  },
  PIVOTS: {
    id: 'PIVOTS',
    label: 'Support & Resistance Pivots',
    description: 'Calculated mathematical support and resistance levels from previous periods',
    subcategories: {
      PERIODIC_PIVOTS: {
        id: 'PERIODIC_PIVOTS',
        label: 'Periodic Pivots',
        description: 'Daily, Weekly, and Monthly multi-level pivots'
      }
    }
  },
  CUSTOM: {
    id: 'CUSTOM',
    label: 'Proprietary & Hybrid Oscillators',
    description: 'Custom multi-component strategy indicators and composite oscillators',
    subcategories: {
      COMPOSITE: {
        id: 'COMPOSITE',
        label: 'Composite Strategy Indicators',
        description: 'Multi-indicator hybrids, DNA box oscillators, and ribbon compression'
      }
    }
  }
};

module.exports = {
  CATEGORIES
};

