const { runScan, jsonHeaders } = require('./lib/scanner-engine');

exports.handler = async function handler() {
  try {
    const result = await runScan({ trigger: 'ACTIVE' });
    return { statusCode: 200, headers: jsonHeaders(), body: JSON.stringify(result) };
  } catch (error) {
    return { statusCode: 500, headers: jsonHeaders(), body: JSON.stringify({ ok: false, error: error.message || 'Active scan error' }) };
  }
};

exports.config = {
  schedule: '* * * * 1-5',
};
