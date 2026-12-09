const { payloadSchema, validatePayload } = require('./schema');
const { PipelineError } = require('./errors');
function createGemini(config, fetchImpl = fetch) {
  return async (images, saveRaw) => {
    let response;
    try {
      response = await fetchImpl(`https://generativelanguage.googleapis.com/v1beta/models/${config.model}:generateContent`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': config.apiKey },
        signal: AbortSignal.timeout(config.timeoutMs),
        body: JSON.stringify({ systemInstruction: { parts: [{ text: config.prompt }] },
          contents: [{ role: 'user', parts: images.flatMap(image => [
            { text: `Package panel: ${image.side}` },
            { inlineData: { mimeType: image.mime, data: image.buffer.toString('base64') } }
          ]) }], generationConfig: { temperature: 0, candidateCount: 1,
            maxOutputTokens: config.maxOutputTokens, responseMimeType: 'application/json', responseJsonSchema: payloadSchema } })
      });
    } catch (error) {
      throw new PipelineError(error.name === 'TimeoutError' ? 'gemini_timeout' : 'gemini_unavailable', 502);
    }
    const raw = await response.text();
    const rawRef = await saveRaw(raw);
    if (!response.ok) throw new PipelineError(response.status === 429 ? 'gemini_rate_limited' : 'gemini_http_error', 502);
    let provider;
    try { provider = JSON.parse(raw); } catch { throw new PipelineError('invalid_provider_json', 502); }
    const candidate = provider.candidates?.[0];
    if (provider.promptFeedback?.blockReason || candidate?.finishReason !== 'STOP') throw new PipelineError('gemini_incomplete_or_blocked', 502);
    const text = candidate.content?.parts?.filter(p => !p.thought && typeof p.text === 'string').map(p => p.text).join('');
    let payload;
    try { payload = JSON.parse(text); } catch { throw new PipelineError('invalid_model_json', 502); }
    validatePayload(payload);
    return { payload, rawRef, model: provider.modelVersion || config.model };
  };
}
module.exports = { createGemini };
