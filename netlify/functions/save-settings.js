const { saveRuntimeSettings, jsonHeaders } = require('./lib/scanner-engine');

exports.handler = async function handler(event) {
  try {
    if (event.httpMethod !== 'POST') {
      return { statusCode: 405, headers: jsonHeaders(), body: JSON.stringify({ ok: false, error: 'Method not allowed' }) };
    }
    const payload = JSON.parse(event.body || '{}');
    const result = await saveRuntimeSettings(payload);
    return { statusCode: 200, headers: jsonHeaders(), body: JSON.stringify(result) };
  } catch (error) {
    return { statusCode: 500, headers: jsonHeaders(), body: JSON.stringify({ ok: false, error: error.message || 'Save settings error' }) };
  }
};
