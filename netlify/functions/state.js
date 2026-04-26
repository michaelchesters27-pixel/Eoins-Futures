const { loadDashboardState, jsonHeaders } = require('./lib/scanner-engine');

exports.handler = async function handler() {
  try {
    const result = await loadDashboardState();
    return { statusCode: 200, headers: jsonHeaders(), body: JSON.stringify(result) };
  } catch (error) {
    return { statusCode: 500, headers: jsonHeaders(), body: JSON.stringify({ ok: false, error: error.message || 'State error' }) };
  }
};
