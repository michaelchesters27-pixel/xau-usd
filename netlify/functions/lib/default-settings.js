const DEFAULT_SETTINGS = {
  pair: 'XAU/USD',
  filterTimeframe: '1h',
  contextTimeframe: '15min',
  triggerTimeframe: '5min',
  monitorTimeframe: '1min',
  lightSessions: [
    { start: '07:00', end: '08:00' },
  ],
  activeSessions: [
    { start: '08:00', end: '10:30' },
    { start: '13:30', end: '16:30' },
  ],
  lightScanIntervalMin: 5,
  activeScanIntervalMin: 1,
  monitorEnabled: true,
  monitorStart: '16:30',
  monitorEnd: '22:00',
  monitorScanIntervalMin: 60,
  weekendScanning: false,
  biasEmaFast: 20,
  biasEmaSlow: 50,
  atrLength: 14,
  h1RefreshIntervalMin: 30,
  m15RefreshIntervalMin: 5,
  asiaSessionStart: '00:00',
  asiaSessionEnd: '08:00',
  roundNumberStep: 50,
  levelTolerance: 2.0,
  minSweepDistance: 0.6,
  triggerSweepLookback: 8,
  triggerBodyPctMin: 0.35,
  triggerWickPctMin: 0.25,
  requireLevelReclaim: true,
  entryBuffer: 0.2,
  stopBuffer: 0.35,
  stopAtrSanityMultiple: 0.8,
  ideaValidityMinutes: 30,
  tp1RR: 1.5,
  tp2RR: 3.0,
  buildingThresholdPct: 55,
  pointSize: 0.1,
};

function coerceSessions(sessions, fallback) {
  return Array.isArray(sessions) && sessions.length
    ? sessions.map((s, idx) => ({
        start: s?.start || fallback[idx]?.start || fallback[0].start,
        end: s?.end || fallback[idx]?.end || fallback[0].end,
      }))
    : fallback;
}

function mergeSettings(stored = {}) {
  return {
    ...DEFAULT_SETTINGS,
    ...stored,
    lightSessions: coerceSessions(stored.lightSessions, DEFAULT_SETTINGS.lightSessions),
    activeSessions: coerceSessions(stored.activeSessions, DEFAULT_SETTINGS.activeSessions),
  };
}

module.exports = {
  DEFAULT_SETTINGS,
  mergeSettings,
};
