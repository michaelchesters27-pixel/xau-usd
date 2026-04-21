const { runScan, jsonHeaders } = require('./lib/scanner-engine');

exports.handler = async function handler(event) {
  try {
    console.log('[scan-active] scheduled invocation', new Date().toISOString(), event?.body || '');
    const result = await runScan({ trigger: 'ACTIVE' });
    console.log('[scan-active] completed', result?.ok, result?.dashboard?.scanner?.state || result?.message || '');
    return { statusCode: 200, headers: jsonHeaders(), body: JSON.stringify(result) };
  } catch (error) {
    console.error('[scan-active] failed', error);
    return { statusCode: 500, headers: jsonHeaders(), body: JSON.stringify({ ok: false, error: error.message || 'Active scan error' }) };
  }
};

exports.config = {
  schedule: '* * * * 1-5',
};
