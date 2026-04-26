const DEFAULT_SETTINGS = {
  scannerName: 'EQuinn HSMT Background Scanner v2',
  pair: 'NQ / ES',
  marketASymbol: 'NQM2026',
  marketBSymbol: 'ESM2026',
  focusMarket: 'NQ',
  confirmMarket: 'ES',
  timezoneBase: 'America/New_York',
  primaryTimeframe: '3min',
  secondaryTimeframe: '5min',
  htfTimeframe: '15min',
  htfEmaFast: 20,
  htfEmaSlow: 50,
  requireHtfBias: true,
  activeSessions: [
    { start: '09:30', end: '11:30' },
    { start: '13:30', end: '15:30' }
  ],
  activeScanIntervalMin: 1,
  monitorEnabled: true,
  monitorStart: '11:30',
  monitorEnd: '16:00',
  monitorScanIntervalMin: 5,
  weekendScanning: false,
  divergenceLookbackBars: 36,
  swingPivotLeft: 2,
  swingPivotRight: 2,
  divergenceMinTicks: 4,
  orderBlockLookbackBars: 24,
  imbalanceWindowBars: 6,
  requireDualImbalance: true,
  useVwapConfluence: true,
  vwapBandAtrMultiplier: 0.5,
  requireCloseThroughOb: true,
  requireM5Agreement: true,
  retestLookbackBars: 3,
  confirmationBodyMinPct: 0.55,
  confirmationCloseAwayTicks: 2,
  tickSize: 0.25,
  entryBufferTicks: 1,
  stopBufferTicks: 2,
  maxChaseTicks: 6,
  minRR: 1.5,
  cooldownMin: 30,
  blockSameDirectionDuringCooldown: true,
  maxIdeasPerSession: 1,
  showCloseState: true,
  closeThresholdPassed: 7,
};

function mergeSettings(stored = {}) {
  return {
    ...DEFAULT_SETTINGS,
    ...stored,
    activeSessions: Array.isArray(stored.activeSessions) && stored.activeSessions.length ? stored.activeSessions : DEFAULT_SETTINGS.activeSessions,
  };
}

module.exports = {
  DEFAULT_SETTINGS,
  mergeSettings,
};
