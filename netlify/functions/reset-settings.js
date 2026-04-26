const { resetRuntimeSettings, jsonHeaders } = require('./lib/scanner-engine');

exports.handler = async function handler(event) {
  try {
    if (event.httpMethod !== 'POST') {
      return { statusCode: 405, headers: jsonHeaders(), body: JSON.stringify({ ok: false, error: 'Method not allowed' }) };
    }
    const result = await resetRuntimeSettings();
    return { statusCode: 200, headers: jsonHeaders(), body: JSON.stringify(result) };
  } catch (error) {
    return { statusCode: 500, headers: jsonHeaders(), body: JSON.stringify({ ok: false, error: error.message || 'Reset settings error' }) };
  }
};
