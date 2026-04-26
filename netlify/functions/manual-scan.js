const { runScan, jsonHeaders } = require('./lib/scanner-engine');

exports.handler = async function handler(event) {
  try {
    const force = event?.queryStringParameters?.force === '1';
    const result = await runScan({ trigger: force ? 'FORCE' : 'MANUAL', force });
    return { statusCode: 200, headers: jsonHeaders(), body: JSON.stringify(result) };
  } catch (error) {
    return { statusCode: 500, headers: jsonHeaders(), body: JSON.stringify({ ok: false, error: error.message || 'Manual scan error' }) };
  }
};
