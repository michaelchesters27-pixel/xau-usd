const { runScan, jsonHeaders } = require('./lib/scanner-engine');

exports.handler = async function handler(event) {
  try {
    console.log('[scan-monitor] scheduled invocation', new Date().toISOString(), event?.body || '');
    const result = await runScan({ trigger: 'MONITOR' });
    console.log('[scan-monitor] completed', result?.ok, result?.dashboard?.scanner?.state || result?.message || '');
    return { statusCode: 200, headers: jsonHeaders(), body: JSON.stringify(result) };
  } catch (error) {
    console.error('[scan-monitor] failed', error);
    return { statusCode: 500, headers: jsonHeaders(), body: JSON.stringify({ ok: false, error: error.message || 'Monitor scan error' }) };
  }
};

exports.config = {
  schedule: '0 * * * 1-5',
};
