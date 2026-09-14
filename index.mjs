/**
 * Jacq API proxy.
 *
 * The default mode exposes the existing OpenAI-compatible Responses and Chat
 * Completions endpoints. Passing --openrouter makes /v1/chat/completions use
 * OpenRouter's normalized request/response envelope. /v1/models always uses
 * OpenRouter's current model-list envelope.
 */

import http from 'http';
import crypto from 'crypto';
import path from 'path';
import { pathToFileURL } from 'url';
import WebSocket from 'ws';
import { loadStoredApiKey, CLIENT_VERSION as AUTH_CLIENT_VERSION } from './auth.mjs';
import {
  OpenRouterRequestError,
  buildOpenRouterChatChunk,
  buildOpenRouterChatResponse,
  buildOpenRouterModelsResponse,
  buildOpenRouterUsage,
  cloneJson,
  createOpenRouterError,
  createOpenRouterId,
  extractExternalToolCalls,
  formatMessagesForJacq,
  messagesMatchPrefix,
  parseReasoningControl,
  reasoningControlToThinking,
  reasoningDetailsFromText,
} from './openrouter.mjs';

const PORT = Number.parseInt(process.env.PORT || '8000', 10);
const JACQ_HTTP_URL = (process.env.JACQ_HTTP_URL || 'https://jacq.relace.run').replace(/\/+$/, '');
const JACQ_WS_URL = (process.env.JACQ_WS_URL || 'wss://jacq.relace.run').replace(/\/+$/, '').replace(/\/ws$/, '');
const CLIENT_VERSION = AUTH_CLIENT_VERSION;
const DESKTOP_SCHEME = 'jacq';
const USER_AGENT = `Jacq/${CLIENT_VERSION.split('+')[0]}`;
const OPENROUTER_MODE = process.argv.includes('--openrouter');
const DEFAULT_API_KEY = process.env.JACQ_API_KEY || loadStoredApiKey() || '';
const TURN_TIMEOUT_MS = Number(process.env.JACQ_TURN_TIMEOUT_MS || 5 * 60 * 1000);
const MAX_BODY_BYTES = Number(process.env.MAX_BODY_BYTES || 20 * 1024 * 1024);

const FALLBACK_MODELS = [
  {
    model_id: 'auto',
    name: 'Jacq Auto',
    tier: 'standard',
    supports_vision: true,
    supports_reasoning: true,
    reasoning_mode: 'always',
    reasoning_efforts: [],
    default_reasoning_effort: null,
    price_per_m_input_tokens: '0',
    price_per_m_output_tokens: '0',
  },
  {
    model_id: 'glm-5.3-flash',
    name: 'GLM 5.3 Flash',
    tier: 'standard',
    supports_vision: true,
    supports_reasoning: true,
    reasoning_mode: 'effort',
    reasoning_efforts: ['low', 'high', 'max'],
    default_reasoning_effort: 'high',
    price_per_m_input_tokens: '0.15',
    price_per_m_output_tokens: '0.5',
  },
  {
    model_id: 'gpt-5.6-luna',
    name: 'GPT-5.6 Luna',
    tier: 'premium',
    supports_vision: true,
    supports_reasoning: true,
    reasoning_mode: 'effort',
    reasoning_efforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
    default_reasoning_effort: 'medium',
    supports_reasoning_pro: true,
    price_per_m_input_tokens: '0.2',
    price_per_m_output_tokens: '1.2',
  },
  {
    model_id: 'kimi-k2.7',
    name: 'Kimi K2.7',
    tier: 'standard',
    supports_vision: true,
    supports_reasoning: true,
    reasoning_mode: 'always',
    reasoning_efforts: [],
    default_reasoning_effort: null,
    price_per_m_input_tokens: '0.95',
    price_per_m_output_tokens: '4.0',
  },
  {
    model_id: 'kimi-k3',
    name: 'Kimi K3',
    tier: 'standard',
    supports_vision: true,
    supports_reasoning: true,
    reasoning_mode: 'effort',
    reasoning_efforts: ['low', 'high', 'max'],
    default_reasoning_effort: 'max',
    price_per_m_input_tokens: '3.0',
    price_per_m_output_tokens: '15.0',
  },
];

class JacqHttpError extends Error {
  constructor(status, body, message = null) {
    const detail = body?.detail;
    super(message || detail?.message || body?.error?.message || body?.error || `Jacq request failed (HTTP ${status})`);
    this.name = 'JacqHttpError';
    this.status = status;
    this.body = body;
    this.code = detail?.code || body?.error?.code;
  }
}

function bearerToken(req) {
  const authorization = req.headers.authorization || '';
  return authorization.replace(/^Bearer\s+/i, '') || DEFAULT_API_KEY;
}

function jacqHeaders(apiKey, hasBody = false) {
  const headers = {
    Authorization: `Bearer ${apiKey}`,
    'X-Jacq-Client-Version': CLIENT_VERSION,
    'X-Jacq-Desktop-Scheme': DESKTOP_SCHEME,
    'User-Agent': USER_AGENT,
  };
  if (hasBody) headers['Content-Type'] = 'application/json';
  return headers;
}

async function jacqJson(apiKey, method, route, body = undefined) {
  const response = await fetch(`${JACQ_HTTP_URL}${route}`, {
    method,
    headers: jacqHeaders(apiKey, body !== undefined),
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let data = {};
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { error: text };
    }
  }
  if (!response.ok) throw new JacqHttpError(response.status, data);
  return data;
}

let modelCache = { apiKey: null, expiresAt: 0, models: FALLBACK_MODELS };

async function getJacqModels(apiKey, { force = false } = {}) {
  if (!apiKey) return FALLBACK_MODELS;
  if (!force && modelCache.apiKey === apiKey && modelCache.expiresAt > Date.now()) {
    return modelCache.models;
  }
  try {
    const data = await jacqJson(apiKey, 'GET', '/api/models');
    if (Array.isArray(data.models) && data.models.length > 0) {
      modelCache = { apiKey, expiresAt: Date.now() + 60_000, models: data.models };
      return data.models;
    }
  } catch {
    // Model discovery is deliberately resilient so /v1/models remains useful
    // without a login and chat errors still come from the authoritative call.
  }
  return FALLBACK_MODELS;
}

function modelById(models, id) {
  if (!id || id === 'auto' || id === 'default' || id === 'openrouter/auto') return null;
  const unprefixed = id.startsWith('relace/') ? id.slice('relace/'.length) : id;
  return models.find((model) => model.model_id === unprefixed || model.id === unprefixed) || null;
}

function localModelId(id) {
  if (!id || id === 'default' || id === 'openrouter/auto') return 'auto';
  return id.startsWith('relace/') ? id.slice('relace/'.length) : id;
}

class ConversationSession {
  constructor({ id, apiKey, requestedModel, sessionId, tools, reasoning }) {
    this.id = id;
    this.taskId = null;
    this.apiKey = apiKey;
    this.requestedModel = requestedModel;
    this.effectiveModel = requestedModel;
    this.sessionId = sessionId || null;
    this.tools = tools || [];
    this.reasoning = reasoning;
    this.history = [];
    this.ws = null;
    this.wsState = 'closed';
    this.connectPromise = null;
    this.activeStreamHandler = null;
    this.queuedEvents = [];
    this.turnActive = false;
    this.lastActiveAt = Date.now();
  }

  touch() {
    this.lastActiveAt = Date.now();
  }

  close() {
    if (this.ws) {
      try { this.ws.close(); } catch {}
    }
    this.ws = null;
    this.wsState = 'closed';
  }
}

class SessionStore {
  constructor(ttlMs = 60 * 60 * 1000) {
    this.sessions = new Map();
    this.ttlMs = ttlMs;
    setInterval(() => this.cleanupIdle(), 60_000).unref();
  }

  cleanupIdle() {
    const now = Date.now();
    for (const session of this.sessions.values()) {
      if (now - session.lastActiveAt > 15 * 60 * 1000) session.close();
      if (now - session.lastActiveAt > this.ttlMs) this.sessions.delete(session.id);
    }
  }

  findMatchingSession(messages, apiKey, model, sessionId) {
    let best = null;
    let longest = -1;
    for (const session of this.sessions.values()) {
      if (session.apiKey !== apiKey || session.requestedModel !== model || session.turnActive) continue;
      if (sessionId && session.sessionId !== sessionId) continue;
      if (messages.length <= session.history.length) continue;
      if (!messagesMatchPrefix(session.history, messages)) continue;
      if (session.history.length > longest) {
        best = session;
        longest = session.history.length;
      }
    }
    return best;
  }

  create(params) {
    const session = new ConversationSession(params);
    this.sessions.set(session.id, session);
    return session;
  }
}

const sessionStore = new SessionStore();

function taskSocketUrl(taskId) {
  const url = new URL(`${JACQ_WS_URL}/ws/tasks/${taskId}`);
  url.searchParams.set('client_version', CLIENT_VERSION);
  return url.toString();
}

function deliverSessionEvent(session, message) {
  if (session.activeStreamHandler) session.activeStreamHandler(message);
  else if (session.turnActive && message.type !== 'connected') session.queuedEvents.push(message);
}

function connectJacqSocket(session) {
  if (session.ws?.readyState === WebSocket.OPEN && session.wsState === 'open') {
    return Promise.resolve(session.ws);
  }
  if (session.connectPromise) return session.connectPromise;

  session.connectPromise = new Promise((resolve, reject) => {
    const ws = new WebSocket(taskSocketUrl(session.taskId), ['bearer', session.apiKey]);
    session.ws = ws;
    session.wsState = 'connecting';
    let settled = false;
    const connectTimeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      session.connectPromise = null;
      try { ws.close(); } catch {}
      reject(new Error('Connection to the Jacq task feed timed out'));
    }, 15_000);

    ws.on('open', () => {
      session.wsState = 'open';
    });
    ws.on('message', (raw) => {
      let message;
      try {
        message = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (message.type === 'ping') {
        ws.send(JSON.stringify({ type: 'pong', request_id: message.request_id || '' }));
        return;
      }
      if (message.type === 'connected') {
        session.effectiveModel = message.task?.model_id || session.effectiveModel;
        if (!settled) {
          settled = true;
          clearTimeout(connectTimeout);
          session.connectPromise = null;
          resolve(ws);
        }
      }
      deliverSessionEvent(session, message);
    });
    ws.on('error', (error) => {
      session.wsState = 'error';
      if (!settled) {
        settled = true;
        clearTimeout(connectTimeout);
        session.connectPromise = null;
        reject(error);
      }
    });
    ws.on('close', (code, reason) => {
      session.wsState = 'closed';
      session.ws = null;
      session.connectPromise = null;
      if (!settled) {
        settled = true;
        clearTimeout(connectTimeout);
        reject(new Error(`Jacq task feed closed (${code}${reason ? `: ${reason}` : ''})`));
      } else if (session.turnActive) {
        deliverSessionEvent(session, {
          type: 'proxy.socket_closed',
          error: `Jacq task feed closed (${code}${reason ? `: ${reason}` : ''})`,
        });
      }
    });
  });
  return session.connectPromise;
}

function modelSelection(model, thinking) {
  const id = localModelId(model);
  if (id === 'auto') return 'auto';
  const selection = { id };
  if (thinking) selection.thinking = thinking;
  return selection;
}

function taskTitle(prompt) {
  const oneLine = prompt.replace(/\s+/g, ' ').trim() || 'New chat completion';
  return oneLine.length > 50 ? `${oneLine.slice(0, 47)}...` : oneLine;
}

async function createJacqTask(session, prompt, selection) {
  session.taskId = crypto.randomUUID();
  const data = await jacqJson(session.apiKey, 'POST', '/api/tasks', {
    id: session.taskId,
    project_id: null,
    prompt,
    title: taskTitle(prompt),
    client_event_id: crypto.randomUUID(),
    model_selection: selection,
  });
  session.effectiveModel = data.task?.model_id || session.effectiveModel;
}

async function sendJacqMessage(session, prompt, selection) {
  await jacqJson(session.apiKey, 'POST', `/api/tasks/${session.taskId}/messages`, {
    prompt,
    client_event_id: crypto.randomUUID(),
    model_selection: selection,
  });
}

function eventChunk(message) {
  return message.chunk ?? message.payload?.chunk ?? '';
}

function eventReasoningChunk(message) {
  if (typeof message.reasoning === 'string') return message.reasoning;
  if (typeof message.payload?.reasoning === 'string') return message.payload.reasoning;
  if (/reasoning|thinking/i.test(message.type || '')) return eventChunk(message);
  if (message.channel === 'reasoning' || message.payload?.channel === 'reasoning') return eventChunk(message);
  return '';
}

function normalizeAgentToolCalls(message, allowedTools) {
  const allowed = new Set(
    (allowedTools || []).filter((tool) => tool?.type === 'function').map((tool) => tool.function?.name).filter(Boolean)
  );
  const uses = message.payload?.tool_uses || [];
  const matching = uses.filter((use) => allowed.has(use.tool_name));
  if (matching.length === 0) return [];
  return matching.map((use, index) => ({
    type: 'function',
    index,
    id: use.tool_use_id || `call_${crypto.randomUUID().replaceAll('-', '').slice(0, 24)}`,
    function: {
      name: use.tool_name,
      arguments: typeof use.input === 'string' ? use.input : JSON.stringify(use.input || {}),
    },
  }));
}

async function executeJacqTurn({
  session,
  isContinuation,
  newMessages,
  tools,
  model,
  modelInfo,
  modelCatalog,
  reasoningControl,
  responseFormat,
  toolChoice,
  onToken,
  onReasoningToken,
  onReady,
  onDone,
  onError,
}) {
  session.touch();
  session.turnActive = true;
  const prompt = formatMessagesForJacq(newMessages, { tools, toolChoice, responseFormat });
  const thinking = reasoningControlToThinking(reasoningControl, modelInfo);
  const selection = modelSelection(model, thinking);
  const bufferForExternalTools = Array.isArray(tools) && tools.length > 0 && toolChoice !== 'none';

  let completed = false;
  let text = '';
  let reasoningText = '';
  let reasoningDetails = [];
  let toolCalls = [];
  let visibleOutputTokens = null;
  let rawUsage = {};
  let finishReason = 'stop';
  let effectiveModel = session.effectiveModel || model;
  let effectiveModelInfo = modelInfo;

  const turnTimeout = setTimeout(() => {
    fail(new Error(`Jacq turn timed out after ${TURN_TIMEOUT_MS}ms`));
  }, TURN_TIMEOUT_MS);

  const flushQueuedEvents = () => {
    const events = session.queuedEvents.splice(0);
    for (const event of events) session.activeStreamHandler?.(event);
  };

  const finish = (reason = finishReason) => {
    if (completed) return;
    completed = true;
    clearTimeout(turnTimeout);
    finishReason = reason;
    session.turnActive = false;
    session.activeStreamHandler = null;

    const promptedCalls = toolCalls.length === 0 ? extractExternalToolCalls(text, tools) : null;
    if (promptedCalls?.length) {
      toolCalls = promptedCalls;
      text = '';
      finishReason = 'tool_calls';
    } else if (bufferForExternalTools && text) {
      onToken?.(text);
    }

    reasoningDetails = reasoningDetails.length > 0 ? reasoningDetails : reasoningDetailsFromText(reasoningText);
    const assistant = {
      role: 'assistant',
      content: toolCalls.length > 0 && !text ? null : text,
    };
    if (reasoningText) assistant.reasoning = reasoningText;
    if (reasoningDetails.length > 0) assistant.reasoning_details = cloneJson(reasoningDetails);
    if (toolCalls.length > 0) assistant.tool_calls = cloneJson(toolCalls);
    session.history.push(...cloneJson(newMessages), assistant);

    onDone({
      finishReason,
      text,
      reasoningText,
      reasoningDetails,
      toolCalls,
      rawUsage: { ...rawUsage, visible_output_tokens: visibleOutputTokens },
      effectiveModel,
      effectiveModelInfo,
    });
  };

  function fail(error) {
    if (completed) return;
    completed = true;
    clearTimeout(turnTimeout);
    session.turnActive = false;
    session.activeStreamHandler = null;
    onError(error);
  }

  session.activeStreamHandler = (message) => {
    if (message.type === 'connected') {
      effectiveModel = message.task?.model_id || effectiveModel;
      session.effectiveModel = effectiveModel;
      effectiveModelInfo = modelById(modelCatalog, effectiveModel) || effectiveModelInfo;
      return;
    }
    if (message.type === 'proxy.socket_closed') {
      fail(new Error(message.error));
      return;
    }

    const reasoningChunk = eventReasoningChunk(message);
    if (reasoningChunk) {
      reasoningText += reasoningChunk;
      reasoningDetails.push({ type: 'reasoning.text', text: reasoningChunk, format: 'unknown', index: 0 });
      onReasoningToken?.(reasoningChunk);
      return;
    }

    switch (message.type) {
      case 'task.stream': {
        const chunk = eventChunk(message);
        if (!chunk) break;
        text += chunk;
        if (!bufferForExternalTools) onToken?.(chunk);
        break;
      }
      case 'task.stream.reset': {
        text = '';
        break;
      }
      case 'task.token_progress': {
        visibleOutputTokens = Number(message.output_tokens ?? message.payload?.output_tokens ?? 0);
        break;
      }
      case 'agent.message':
      case 'agent.message_aborted': {
        const authoritativeText = message.payload?.text;
        if (typeof authoritativeText === 'string') {
          if (!bufferForExternalTools && authoritativeText.startsWith(text) && authoritativeText.length > text.length) {
            onToken?.(authoritativeText.slice(text.length));
          }
          text = authoritativeText;
        }
        const tokens = message.payload?.tokens || {};
        rawUsage = {
          ...rawUsage,
          input: tokens.input ?? rawUsage.input,
          output: tokens.output ?? rawUsage.output,
          cache_read: tokens.cache_read ?? tokens.cacheRead ?? rawUsage.cache_read,
          cache_creation: tokens.cache_creation ?? tokens.cacheCreate ?? rawUsage.cache_creation,
        };
        effectiveModel = message.payload?.model_id || effectiveModel;
        session.effectiveModel = effectiveModel;
        effectiveModelInfo = modelById(modelCatalog, effectiveModel) || effectiveModelInfo;
        if (message.type === 'agent.message_aborted') finishReason = 'error';
        break;
      }
      case 'agent.tool_calls': {
        const calls = normalizeAgentToolCalls(message, tools);
        if (calls.length > 0) {
          toolCalls.push(...calls);
          finish('tool_calls');
        }
        break;
      }
      case 'task.cost': {
        if (message.thread_id && message.thread_id !== session.taskId) break;
        rawUsage = {
          ...rawUsage,
          upstream_cost: Number(message.dollar_cost ?? rawUsage.upstream_cost),
          input: message.input_tokens ?? rawUsage.input,
          output: message.output_tokens ?? rawUsage.output,
          cache_read: message.cache_read_tokens ?? rawUsage.cache_read,
          cache_creation: message.cache_write_tokens ?? rawUsage.cache_creation,
        };
        effectiveModel = message.model_id || effectiveModel;
        effectiveModelInfo = modelById(modelCatalog, effectiveModel) || effectiveModelInfo;
        break;
      }
      case 'task.failed': {
        fail(new Error(message.payload?.error || 'Task execution failed on Jacq'));
        break;
      }
      case 'task.completed': {
        finish('stop');
        break;
      }
      case 'task.transitioned': {
        const status = message.payload?.to_status;
        if (status === 'completed') finish(finishReason);
        else if (status === 'failed') fail(new Error(message.payload?.error || 'Task execution failed on Jacq'));
        else if (status === 'cancelled') fail(new Error('Task execution was cancelled on Jacq'));
        break;
      }
    }
  };

  try {
    if (isContinuation) {
      await connectJacqSocket(session);
      flushQueuedEvents();
      await sendJacqMessage(session, prompt, selection);
    } else {
      await createJacqTask(session, prompt, selection);
      await connectJacqSocket(session);
      flushQueuedEvents();
    }
    onReady?.();
  } catch (error) {
    fail(error);
  }
}

function openAIResponseEvent(event, data) {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function simpleUsage(rawUsage) {
  const prompt = Number(rawUsage.prompt_tokens ?? (
    Number(rawUsage.input ?? 0) + Number(rawUsage.cache_read ?? rawUsage.cached_tokens ?? 0)
  )) || 0;
  const completion = Number(rawUsage.output ?? rawUsage.completion_tokens ?? 0) || 0;
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion };
}

function writeJson(res, status, body, extraHeaders = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json', ...extraHeaders });
  res.end(JSON.stringify(body));
}

function errorMetadata(error) {
  if (error instanceof JacqHttpError) {
    return {
      error_type: error.code || 'provider_error',
      provider_name: 'Relace',
      raw: error.body,
    };
  }
  return error.metadata;
}

function errorStatus(error, fallback = 500) {
  return Number(error.status) || fallback;
}

function sendRequestError(res, error, openRouter = false, fallback = 500) {
  const status = errorStatus(error, fallback);
  if (openRouter) {
    writeJson(res, status, createOpenRouterError(error.message, status, errorMetadata(error)));
  } else {
    writeJson(res, status, { error: { message: error.message } });
  }
}

function setCorsHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, Authorization, HTTP-Referer, X-Title, X-OpenRouter-Title, X-OpenRouter-Categories, X-Session-Id, X-Jacq-Client-Version'
  );
  res.setHeader('Access-Control-Expose-Headers', 'X-Generation-Id, X-Provider-Name');
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    let size = 0;
    let settled = false;
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      if (settled) return;
      size += Buffer.byteLength(chunk);
      if (size > MAX_BODY_BYTES) {
        settled = true;
        reject(new OpenRouterRequestError(`Request body exceeds ${MAX_BODY_BYTES} bytes`, 413));
        return;
      }
      raw += chunk;
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      if (!raw) return resolve({});
      try {
        const body = JSON.parse(raw);
        if (body === null || typeof body !== 'object' || Array.isArray(body)) {
          throw new OpenRouterRequestError('Request body must be a JSON object');
        }
        resolve(body);
      } catch (error) {
        reject(error instanceof OpenRouterRequestError
          ? error
          : new OpenRouterRequestError(`Invalid JSON request body: ${error.message}`));
      }
    });
    req.on('error', (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
  });
}

function chatMessages(body, isResponsesApi, openRouterMode) {
  if (Array.isArray(body.messages)) return body.messages;
  if (!isResponsesApi && typeof body.prompt === 'string') return [{ role: 'user', content: body.prompt }];
  if (isResponsesApi) {
    if (Array.isArray(body.input)) return body.input;
    if (typeof body.input === 'string') return [{ role: 'user', content: body.input }];
  }
  if (openRouterMode) throw new OpenRouterRequestError('messages is required and must contain at least one message');
  return [];
}

function filterModels(models, requestUrl) {
  const q = requestUrl.searchParams.get('q')?.toLowerCase();
  const inputModalities = requestUrl.searchParams.get('input_modalities')?.split(',').filter(Boolean);
  const outputModalities = requestUrl.searchParams.get('output_modalities')?.split(',').filter(Boolean);
  const supported = requestUrl.searchParams.get('supported_parameters')?.split(',').filter(Boolean);
  const minPrice = Number(requestUrl.searchParams.get('min_price'));
  const maxPrice = Number(requestUrl.searchParams.get('max_price'));

  let result = models.filter((model) => {
    if (q && !`${model.model_id} ${model.name}`.toLowerCase().includes(q)) return false;
    const inputs = model.supports_vision ? ['text', 'image'] : ['text'];
    if (inputModalities?.length && !inputModalities.every((item) => inputs.includes(item))) return false;
    if (outputModalities?.length && !outputModalities.includes('all') && !outputModalities.includes('text')) return false;
    if (supported?.includes('reasoning') && !model.supports_reasoning) return false;
    const promptPrice = Number(model.price_per_m_input_tokens || 0);
    if (Number.isFinite(minPrice) && requestUrl.searchParams.has('min_price') && promptPrice < minPrice) return false;
    if (Number.isFinite(maxPrice) && requestUrl.searchParams.has('max_price') && promptPrice > maxPrice) return false;
    return true;
  });

  const sort = requestUrl.searchParams.get('sort');
  if (sort === 'pricing-low-to-high') {
    result = [...result].sort((a, b) => Number(a.price_per_m_input_tokens || 0) - Number(b.price_per_m_input_tokens || 0));
  } else if (sort === 'pricing-high-to-low') {
    result = [...result].sort((a, b) => Number(b.price_per_m_input_tokens || 0) - Number(a.price_per_m_input_tokens || 0));
  }
  return result;
}

async function handleModels(req, res, requestUrl) {
  try {
    const models = filterModels(await getJacqModels(bearerToken(req), { force: true }), requestUrl);
    writeJson(res, 200, buildOpenRouterModelsResponse(models));
  } catch (error) {
    sendRequestError(res, error, true);
  }
}

async function handleUsage(req, res) {
  const apiKey = bearerToken(req);
  if (!apiKey) return writeJson(res, 401, { error: { message: 'Missing API key' } });
  try {
    const data = await jacqJson(apiKey, 'GET', '/api/usage');
    writeJson(res, 200, data);
  } catch (error) {
    sendRequestError(res, error);
  }
}

function setGenerationHeaders(res, responseId) {
  res.setHeader('X-Generation-Id', responseId);
  res.setHeader('X-Provider-Name', 'Relace');
}

function streamOpenRouterError(res, context, error) {
  const status = errorStatus(error);
  const chunk = buildOpenRouterChatChunk({
    ...context,
    delta: { content: '', role: 'assistant' },
    finishReason: 'error',
  });
  chunk.error = createOpenRouterError(error.message, status, errorMetadata(error)).error;
  res.write(`data: ${JSON.stringify(chunk)}\n\n`);
  res.end();
}

async function handleChat(req, res, requestUrl) {
  const isResponsesApi = requestUrl.pathname === '/v1/responses';
  const openRouterChat = OPENROUTER_MODE && !isResponsesApi;
  let body;
  try {
    body = await readJsonBody(req);
  } catch (error) {
    return sendRequestError(res, error, openRouterChat, 400);
  }

  const apiKey = bearerToken(req);
  if (!apiKey) {
    const error = new OpenRouterRequestError('Missing API key. Provide Authorization: Bearer <KEY>', 401);
    return sendRequestError(res, error, openRouterChat, 401);
  }

  let incomingMessages;
  let reasoningControl;
  try {
    incomingMessages = chatMessages(body, isResponsesApi, openRouterChat);
    if (openRouterChat && incomingMessages.length === 0) {
      throw new OpenRouterRequestError('messages is required and must contain at least one message');
    }
    if (body.instructions) incomingMessages.unshift({ role: 'system', content: body.instructions });
    reasoningControl = parseReasoningControl({ ...body, messages: incomingMessages });
  } catch (error) {
    return sendRequestError(res, error, openRouterChat, 400);
  }

  const stream = Boolean(body.stream);
  const requestedModel = localModelId(body.model || 'auto');
  const tools = Array.isArray(body.tools) ? body.tools : [];
  const sessionId = body.session_id || req.headers['x-session-id'] || null;
  const models = await getJacqModels(apiKey);
  const requestedModelInfo = modelById(models, requestedModel);
  let session = sessionStore.findMatchingSession(incomingMessages, apiKey, requestedModel, sessionId);
  const isContinuation = Boolean(session);
  let newMessages;
  if (session) {
    newMessages = incomingMessages.slice(session.history.length);
    session.tools = tools;
    session.reasoning = reasoningControl;
  } else {
    newMessages = incomingMessages;
    session = sessionStore.create({
      id: crypto.randomUUID(),
      apiKey,
      requestedModel,
      sessionId,
      tools,
      reasoning: reasoningControl,
    });
  }

  const created = Math.floor(Date.now() / 1000);
  const responseId = openRouterChat
    ? createOpenRouterId(created)
    : isResponsesApi
      ? `resp_${crypto.randomUUID()}`
      : `chatcmpl-${crypto.randomUUID()}`;
  setGenerationHeaders(res, responseId);

  const execution = {
    session,
    isContinuation,
    newMessages,
    tools,
    model: requestedModel,
    modelInfo: requestedModelInfo,
    modelCatalog: models,
    reasoningControl,
    responseFormat: body.response_format,
    toolChoice: body.tool_choice,
  };

  if (stream) {
    const startSse = () => {
      if (res.headersSent) return;
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
    };

    if (isResponsesApi) {
      startSse();
      res.write(openAIResponseEvent('response.created', {
        response: { id: responseId, object: 'response', status: 'in_progress', model: requestedModel },
      }));
    } else if (!openRouterChat) {
      startSse();
    }

    const streamContext = { id: responseId, created, model: requestedModel, provider: 'Relace' };
    await executeJacqTurn({
      ...execution,
      onReady: startSse,
      onToken: (chunk) => {
        if (res.destroyed) return;
        if (isResponsesApi) {
          res.write(openAIResponseEvent('response.output_text.delta', {
            output_index: 0,
            content_index: 0,
            delta: chunk,
          }));
        } else if (openRouterChat) {
          startSse();
          res.write(`data: ${JSON.stringify(buildOpenRouterChatChunk({
            ...streamContext,
            model: session.effectiveModel || requestedModel,
            delta: { content: chunk, role: 'assistant' },
          }))}\n\n`);
        } else {
          res.write(`data: ${JSON.stringify({
            id: responseId,
            object: 'chat.completion.chunk',
            created,
            model: requestedModel,
            choices: [{ index: 0, delta: { content: chunk }, finish_reason: null }],
          })}\n\n`);
        }
      },
      onReasoningToken: (chunk) => {
        if (res.destroyed || reasoningControl.exclude || !openRouterChat) return;
        startSse();
        res.write(`data: ${JSON.stringify(buildOpenRouterChatChunk({
          ...streamContext,
          model: session.effectiveModel || requestedModel,
          delta: {
            content: '',
            role: 'assistant',
            reasoning: chunk,
            reasoning_details: [{ type: 'reasoning.text', text: chunk, format: 'unknown', index: 0 }],
          },
        }))}\n\n`);
      },
      onDone: ({ finishReason, text, reasoningText, toolCalls, rawUsage, effectiveModel, effectiveModelInfo }) => {
        if (res.destroyed) return;
        startSse();
        if (isResponsesApi) {
          res.write(openAIResponseEvent('response.output_text.done', {
            output_index: 0,
            content_index: 0,
            text,
          }));
          res.write(openAIResponseEvent('response.completed', {
            response: {
              id: responseId,
              object: 'response',
              status: 'completed',
              model: effectiveModel,
              output: [],
              usage: simpleUsage(rawUsage),
            },
          }));
        } else if (openRouterChat) {
          const finalContext = { ...streamContext, model: effectiveModel || requestedModel };
          if (toolCalls.length > 0) {
            res.write(`data: ${JSON.stringify(buildOpenRouterChatChunk({
              ...finalContext,
              delta: { content: '', role: 'assistant', tool_calls: toolCalls },
            }))}\n\n`);
          }
          const terminalDelta = {
            content: '',
            role: 'assistant',
            ...(!reasoningControl.exclude && reasoningText ? { reasoning: null } : {}),
          };
          // OpenRouter intentionally repeats the terminal choice: once without
          // usage, then once more on the final accounting chunk.
          res.write(`data: ${JSON.stringify(buildOpenRouterChatChunk({
            ...finalContext,
            delta: terminalDelta,
            finishReason,
          }))}\n\n`);
          const usage = buildOpenRouterUsage(rawUsage, effectiveModelInfo);
          res.write(`data: ${JSON.stringify(buildOpenRouterChatChunk({
            ...finalContext,
            delta: terminalDelta,
            finishReason,
            usage,
          }))}\n\n`);
        } else {
          res.write(`data: ${JSON.stringify({
            id: responseId,
            object: 'chat.completion.chunk',
            created,
            model: effectiveModel || requestedModel,
            choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
            usage: simpleUsage(rawUsage),
          })}\n\n`);
        }
        res.write('data: [DONE]\n\n');
        res.end();
      },
      onError: (error) => {
        if (res.destroyed) return;
        if (openRouterChat && !res.headersSent) sendRequestError(res, error, true);
        else if (openRouterChat) streamOpenRouterError(res, streamContext, error);
        else {
          res.write(`data: ${JSON.stringify({ error: { message: error.message } })}\n\n`);
          res.end();
        }
      },
    });
    return;
  }

  await executeJacqTurn({
    ...execution,
    onDone: ({ finishReason, text, reasoningText, reasoningDetails, toolCalls, rawUsage, effectiveModel, effectiveModelInfo }) => {
      if (isResponsesApi) {
        const output = [];
        if (reasoningText) {
          output.push({
            id: `reasoning_${crypto.randomUUID()}`,
            type: 'reasoning',
            summary: [{ type: 'summary_text', text: reasoningText }],
          });
        }
        if (text) {
          output.push({
            id: `msg_${crypto.randomUUID()}`,
            type: 'message',
            role: 'assistant',
            status: 'completed',
            content: [{ type: 'output_text', text, annotations: [] }],
          });
        }
        for (const toolCall of toolCalls) {
          output.push({
            id: toolCall.id,
            type: 'function_call',
            call_id: toolCall.id,
            name: toolCall.function.name,
            arguments: toolCall.function.arguments,
            status: 'completed',
          });
        }
        writeJson(res, 200, {
          id: responseId,
          object: 'response',
          created_at: created,
          status: 'completed',
          model: effectiveModel || requestedModel,
          output,
          usage: simpleUsage(rawUsage),
        });
      } else if (openRouterChat) {
        const usage = buildOpenRouterUsage(rawUsage, effectiveModelInfo);
        writeJson(res, 200, buildOpenRouterChatResponse({
          id: responseId,
          created,
          model: effectiveModel || requestedModel,
          provider: 'Relace',
          text,
          reasoningText,
          reasoningDetails,
          toolCalls,
          finishReason,
          usage,
          excludeReasoning: reasoningControl.exclude,
        }));
      } else {
        const message = { role: 'assistant', content: text || null };
        if (reasoningText) message.reasoning_content = reasoningText;
        if (toolCalls.length > 0) message.tool_calls = toolCalls;
        writeJson(res, 200, {
          id: responseId,
          object: 'chat.completion',
          created,
          model: effectiveModel || requestedModel,
          choices: [{ index: 0, message, finish_reason: finishReason }],
          usage: simpleUsage(rawUsage),
        });
      }
    },
    onError: (error) => sendRequestError(res, error, openRouterChat),
  });
}

export const server = http.createServer(async (req, res) => {
  setCorsHeaders(res);
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const requestUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const route = requestUrl.pathname;
  if (req.method === 'GET' && (route === '/v1/models' || route === '/models')) {
    await handleModels(req, res, requestUrl);
    return;
  }
  if (req.method === 'GET' && (route === '/v1/usage' || route === '/api/usage')) {
    await handleUsage(req, res);
    return;
  }
  if (req.method === 'POST' && (route === '/v1/chat/completions' || route === '/v1/responses')) {
    await handleChat(req, res, requestUrl);
    return;
  }
  const error = new OpenRouterRequestError(`Route ${req.method} ${route} not found`, 404);
  sendRequestError(res, error, OPENROUTER_MODE, 404);
});

function printHelp() {
  console.log([
    'Usage: node index.mjs [--openrouter]',
    '',
    '  --openrouter  Make /v1/chat/completions use OpenRouter request, response,',
    '                streaming, reasoning, error, and usage envelopes.',
    '',
    `Environment: PORT=${PORT}, JACQ_HTTP_URL, JACQ_WS_URL, JACQ_API_KEY`,
  ].join('\n'));
}

const isMain = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    printHelp();
  } else {
    server.listen(PORT, () => {
      console.log(`Jacq proxy running on port ${PORT}${OPENROUTER_MODE ? ' (OpenRouter chat mode)' : ''}`);
    });
  }
}
