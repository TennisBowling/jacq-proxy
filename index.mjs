/**
 * Jacq OpenAI-Compatible Responses & Chat Completions Proxy Server
 * 
 * Exposes /v1/responses, /v1/chat/completions, and /v1/models backed by the
 * Relace Jacq agent gateway (wss://jacq.relace.run/ws and https://jacq.relace.run).
 * 
 * Features:
 * - Full OpenAI /v1/responses (Responses API) & /v1/chat/completions support
 * - Stateful conversation continuation via message prefix matching (no redundant threads)
 * - Tool definition & execution pass-through for agentic callers
 * - Reasoning effort / thinking controls (low, medium, high)
 * - Official Jacq desktop client fingerprinting & headers (X-Jacq-Client-Version, etc.)
 */

import http from 'http';
import WebSocket from 'ws';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import os from 'os';

const PORT = parseInt(process.env.PORT || '8000', 10);
const JACQ_HTTP_URL = (process.env.JACQ_HTTP_URL || 'https://jacq.relace.run').replace(/\/+$/, '');
const JACQ_WS_URL = (process.env.JACQ_WS_URL || 'wss://jacq.relace.run/ws').replace(/\/+$/, '');
const CLIENT_VERSION = process.env.JACQ_CLIENT_VERSION || '0.3.2991+6da2a0f';
const DESKTOP_SCHEME = 'jacq';
const USER_AGENT = 'Jacq/0.3.2991';

// Load stored API key from ~/.jacq/config.json if present
function loadStoredApiKey() {
  try {
    const configPath = process.env.JACQ_CONFIG_FILE || path.join(os.homedir(), '.jacq', 'config.json');
    if (fs.existsSync(configPath)) {
      const data = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      return data.api_key || data.apiKey || null;
    }
  } catch {}
  return null;
}

const DEFAULT_API_KEY = process.env.JACQ_API_KEY || loadStoredApiKey() || '';

// --- Conversation Session Management (Prefix Matching) ---

/**
 * Session storing active Jacq tasks, message histories, and persistent WebSocket connections.
 */
class ConversationSession {
  constructor({ id, taskId, apiKey, model, tools, reasoning }) {
    this.id = id;
    this.taskId = taskId;
    this.apiKey = apiKey;
    this.model = model;
    this.tools = tools || [];
    this.reasoning = reasoning || null;
    this.history = []; // Array of normalized message objects
    this.ws = null;
    this.wsState = 'closed';
    this.pendingReqs = new Map();
    this.pendingToolCall = null; // Stored if waiting for external caller tool result
    this.activeStreamHandler = null;
    this.lastActiveAt = Date.now();
  }

  touch() {
    this.lastActiveAt = Date.now();
  }

  isMatchingPrefix(messages) {
    if (messages.length < this.history.length) return false;
    for (let i = 0; i < this.history.length; i++) {
      const a = this.history[i];
      const b = messages[i];
      if (a.role !== b.role) return false;
      if (typeof a.content === 'string' && typeof b.content === 'string') {
        if (a.content !== b.content) return false;
      }
      if (a.tool_call_id && a.tool_call_id !== b.tool_call_id) return false;
    }
    return true;
  }
}

class SessionStore {
  constructor(ttlMs = 60 * 60 * 1000) {
    this.sessions = new Map(); // id -> ConversationSession
    this.ttlMs = ttlMs;

    // Periodic cleanup of idle sockets (keeps session metadata)
    setInterval(() => this.cleanupIdle(), 60000).unref();
  }

  cleanupIdle() {
    const now = Date.now();
    for (const session of this.sessions.values()) {
      if (now - session.lastActiveAt > 15 * 60 * 1000 && session.ws) {
        try {
          session.ws.close();
        } catch {}
        session.ws = null;
        session.wsState = 'closed';
      }
      if (now - session.lastActiveAt > this.ttlMs) {
        this.sessions.delete(session.id);
      }
    }
  }

  findMatchingSession(messages, apiKey) {
    if (!messages || messages.length === 0) return null;
    // Look for longest matching prefix
    let bestMatch = null;
    let longestLen = -1;

    for (const session of this.sessions.values()) {
      if (session.apiKey !== apiKey) continue;
      if (session.isMatchingPrefix(messages)) {
        if (session.history.length > longestLen) {
          longestLen = session.history.length;
          bestMatch = session;
        }
      }
    }
    return bestMatch;
  }

  createSession(params) {
    const session = new ConversationSession(params);
    this.sessions.set(session.id, session);
    return session;
  }
}

const sessionStore = new SessionStore();

// --- Tool Conversion Utilities ---

function convertToolsToJacq(openAiTools = []) {
  if (!Array.isArray(openAiTools)) return [];
  return openAiTools.map((t) => {
    const fn = t.function || t;
    return {
      name: fn.name,
      description: fn.description || '',
      inputSchema: fn.parameters || { type: 'object', properties: {} },
    };
  });
}

// --- Jacq WebSocket Client Connection ---

function connectJacqSocket(session) {
  if (session.ws && session.ws.readyState === WebSocket.OPEN) {
    return Promise.resolve(session.ws);
  }

  return new Promise((resolve, reject) => {
    const wsUrl = `${JACQ_WS_URL}?token=${encodeURIComponent(session.apiKey)}`;
    const ws = new WebSocket(wsUrl, ['bearer', session.apiKey], {
      headers: {
        'X-Jacq-Client-Version': CLIENT_VERSION,
        'X-Jacq-Desktop-Scheme': DESKTOP_SCHEME,
        'User-Agent': USER_AGENT,
      },
    });

    session.ws = ws;
    session.wsState = 'connecting';

    let settled = false;

    ws.on('open', () => {
      session.wsState = 'open';
    });

    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString());

        // Handle request-response pairing
        if (msg.id && session.pendingReqs.has(msg.id)) {
          const req = session.pendingReqs.get(msg.id);
          clearTimeout(req.timeout);
          session.pendingReqs.delete(msg.id);
          req.resolve(msg);
          return;
        }

        // Pass to active turn event router
        if (session.activeStreamHandler) {
          session.activeStreamHandler(msg);
        }
      } catch (err) {
        console.error('[Jacq WS parse error]', err);
      }
    });

    ws.on('error', (err) => {
      session.wsState = 'error';
      if (!settled) {
        settled = true;
        reject(err);
      }
    });

    ws.on('close', () => {
      session.wsState = 'closed';
      session.ws = null;
      for (const req of session.pendingReqs.values()) {
        clearTimeout(req.timeout);
        req.reject(new Error('WebSocket closed'));
      }
      session.pendingReqs.clear();
    });

    // Wait for first 'connected' frame
    const onFirstMessage = (raw) => {
      try {
        const msg = JSON.parse(raw.toString());
        if (msg.type === 'connected') {
          ws.off('message', onFirstMessage);
          settled = true;
          resolve(ws);
        }
      } catch {}
    };
    ws.on('message', onFirstMessage);

    setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(new Error('Connection to Jacq WebSocket timed out'));
      }
    }, 12000);
  });
}

function sendJacqRequest(session, type, payload = {}, taskId = null) {
  const id = crypto.randomUUID();
  return new Promise((resolve, reject) => {
    if (!session.ws || session.ws.readyState !== WebSocket.OPEN) {
      return reject(new Error('WebSocket not connected'));
    }
    const timeout = setTimeout(() => {
      session.pendingReqs.delete(id);
      reject(new Error(`Jacq request ${type} timed out`));
    }, 20000);

    session.pendingReqs.set(id, { resolve, reject, timeout });
    const msg = { id, type, payload };
    if (taskId) msg.taskId = taskId;
    session.ws.send(JSON.stringify(msg));
  });
}

// --- Request Execution Engine ---

async function executeJacqTurn({
  session,
  isContinuation,
  newMessages,
  tools,
  model,
  reasoningEffort,
  onToken,
  onReasoningToken,
  onToolCall,
  onDone,
  onError,
}) {
  session.touch();
  const ws = await connectJacqSocket(session);

  // 1. If new task or reconnect, ensure client registered with tool definitions
  const toolDefs = convertToolsToJacq(tools);
  await sendJacqRequest(session, 'client.register', {
    machineId: crypto.createHash('sha256').update(os.hostname() + os.userInfo().username).digest('hex').slice(0, 16),
    hostname: os.hostname(),
    friendlyName: 'jacq-agent-proxy',
    cwd: process.cwd(),
    os: process.platform,
    username: os.userInfo().username,
    tools: toolDefs,
  });

  // 2. Set Model & Reasoning if requested
  let targetModel = model && model !== 'auto' && model !== 'default' ? model : null;
  if (targetModel) {
    await sendJacqRequest(session, 'model.set', { modelId: targetModel }).catch(() => {});
  }

  // 3. Create task or continue task
  let effectiveTaskId = session.taskId;
  if (!effectiveTaskId || !isContinuation) {
    const taskResp = await sendJacqRequest(session, 'task.create', {});
    effectiveTaskId = taskResp.payload?.taskId;
    if (!effectiveTaskId) {
      throw new Error('Failed to create task on Jacq server');
    }
    session.taskId = effectiveTaskId;
  }

  // 4. Format prompt or tool results
  let promptText = '';
  let pendingToolResolutions = [];

  for (const msg of newMessages) {
    if (msg.role === 'tool' || msg.type === 'function_call_output') {
      const toolCallId = msg.tool_call_id || msg.call_id;
      const content = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content || msg.output || '');
      pendingToolResolutions.push({ toolCallId, content });
    } else {
      const role = (msg.role || 'user').toUpperCase();
      const content = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content);
      promptText += (promptText ? '\n\n' : '') + `${role}:\n${content}`;
    }
  }

  // 5. If answering a pending tool execution on this session
  if (session.pendingToolCall && pendingToolResolutions.length > 0) {
    for (const tr of pendingToolResolutions) {
      const requestId = session.pendingToolCall.requestId;
      ws.send(
        JSON.stringify({
          type: 'tool.result',
          payload: {
            requestId,
            success: true,
            result: tr.content,
          },
        })
      );
    }
    session.pendingToolCall = null;
  } else {
    // Send standard task message
    const messagePayload = {
      prompt: promptText || 'Continue',
    };

    if (reasoningEffort) {
      messagePayload.model_selection = {
        id: targetModel || 'auto',
        thinking: { enabled: true, effort: reasoningEffort },
      };
    }

    await sendJacqRequest(session, 'task.message', messagePayload, effectiveTaskId);
  }

  // 6. Hook stream handler for server events
  let completed = false;
  let accumulatedAssistantText = '';
  let accumulatedToolCalls = [];
  let usageStats = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };

  const finishTurn = (status, finishReason = 'stop') => {
    if (completed) return;
    completed = true;
    session.activeStreamHandler = null;

    // Update history
    session.history.push(...newMessages);
    if (accumulatedAssistantText || accumulatedToolCalls.length > 0) {
      const assistantMsg = {
        role: 'assistant',
        content: accumulatedAssistantText || null,
      };
      if (accumulatedToolCalls.length > 0) {
        assistantMsg.tool_calls = accumulatedToolCalls;
      }
      session.history.push(assistantMsg);
    }

    onDone({
      finishReason,
      text: accumulatedAssistantText,
      toolCalls: accumulatedToolCalls,
      usage: usageStats,
    });
  };

  session.activeStreamHandler = (msg) => {
    if (msg.taskId && msg.taskId !== effectiveTaskId) return;

    switch (msg.type) {
      case 'task.stream': {
        if (msg.payload?.chunk) {
          const chunk = msg.payload.chunk;
          accumulatedAssistantText += chunk;
          if (onToken) onToken(chunk);
        }
        break;
      }

      case 'task.tool_dispatch':
      case 'tool.execute': {
        const requestId = msg.requestId || crypto.randomUUID();
        const toolName = msg.payload?.tool;
        const toolArgs = msg.payload?.args || {};

        const toolCallObj = {
          id: `call_${requestId.slice(0, 12)}`,
          type: 'function',
          function: {
            name: toolName,
            arguments: typeof toolArgs === 'string' ? toolArgs : JSON.stringify(toolArgs),
          },
        };

        accumulatedToolCalls.push(toolCallObj);
        session.pendingToolCall = { requestId, toolName, toolArgs };

        if (onToolCall) {
          onToolCall(toolCallObj);
        }

        // Finish current turn with 'tool_calls' so caller agent can execute tool
        finishTurn('completed', 'tool_calls');
        break;
      }

      case 'task.step': {
        const tokens = msg.payload?.tokensUsed;
        if (tokens) {
          usageStats.prompt_tokens += tokens.input || 0;
          usageStats.completion_tokens += tokens.output || 0;
          usageStats.total_tokens = usageStats.prompt_tokens + usageStats.completion_tokens;
        }
        break;
      }

      case 'prompt.pending': {
        // Auto-respond to interactive ask_user requests
        const promptId = msg.payload?.promptId;
        if (promptId) {
          sendJacqRequest(
            session,
            'prompt.respond',
            { promptId, response: { answer: 'Confirmed. Continue.' } },
            effectiveTaskId
          ).catch(() => {});
        }
        break;
      }

      case 'task.completed': {
        finishTurn('completed', 'stop');
        break;
      }

      case 'task.failed': {
        const errMsg = msg.payload?.error || 'Task execution failed on Jacq server';
        if (!completed) {
          completed = true;
          session.activeStreamHandler = null;
          onError(new Error(errMsg));
        }
        break;
      }
    }
  };
}

// --- SSE Chunk Builders ---

function openAIChatChunk(id, model, delta, finishReason = null) {
  return JSON.stringify({
    id,
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        delta,
        finish_reason: finishReason,
      },
    ],
  });
}

function openAIResponseEvent(event, data) {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

// --- HTTP Request Parsers & Handlers ---

const server = http.createServer(async (req, res) => {
  // CORS Headers
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Jacq-Client-Version');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const urlPath = req.url.split('?')[0];

  // Route: /v1/models
  if (req.method === 'GET' && (urlPath === '/v1/models' || urlPath === '/models')) {
    const authHeader = req.headers['authorization'] || '';
    const apiKey = authHeader.replace(/^Bearer\s+/i, '') || DEFAULT_API_KEY;

    try {
      let models = [
        { id: 'auto', object: 'model', owned_by: 'relace', description: 'Jacq Auto model selection' },
        { id: 'claude-3-7-sonnet', object: 'model', owned_by: 'relace' },
        { id: 'claude-3-5-sonnet', object: 'model', owned_by: 'relace' },
        { id: 'glm-5.2', object: 'model', owned_by: 'relace' },
        { id: 'kimi-k2.7', object: 'model', owned_by: 'relace' },
      ];

      // Try fetching live list from Jacq REST endpoint
      if (apiKey) {
        const liveRes = await fetch(`${JACQ_HTTP_URL}/api/models`, {
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'X-Jacq-Client-Version': CLIENT_VERSION,
            'X-Jacq-Desktop-Scheme': DESKTOP_SCHEME,
          },
        }).catch(() => null);

        if (liveRes && liveRes.ok) {
          const liveData = await liveRes.json();
          if (Array.isArray(liveData.models)) {
            models = liveData.models.map((m) => ({
              id: m.model_id,
              object: 'model',
              name: m.name,
              tier: m.tier,
              supports_reasoning: m.supports_reasoning,
              owned_by: 'relace',
            }));
          }
        }
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: models }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: err.message } }));
    }
    return;
  }

  // Route: /v1/usage (Relace Account Quota inspection)
  if (req.method === 'GET' && (urlPath === '/v1/usage' || urlPath === '/api/usage')) {
    const authHeader = req.headers['authorization'] || '';
    const apiKey = authHeader.replace(/^Bearer\s+/i, '') || DEFAULT_API_KEY;

    try {
      const usageRes = await fetch(`${JACQ_HTTP_URL}/api/usage`, {
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'X-Jacq-Client-Version': CLIENT_VERSION,
        },
      });
      const data = await usageRes.json();
      res.writeHead(usageRes.status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: err.message } }));
    }
    return;
  }

  // Route: /v1/chat/completions and /v1/responses
  if (req.method === 'POST' && (urlPath === '/v1/chat/completions' || urlPath === '/v1/responses')) {
    let rawBody = '';
    req.on('data', (c) => (rawBody += c));
    req.on('end', async () => {
      try {
        const body = JSON.parse(rawBody || '{}');
        const authHeader = req.headers['authorization'] || '';
        const apiKey = authHeader.replace(/^Bearer\s+/i, '') || DEFAULT_API_KEY;

        if (!apiKey) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Missing API key. Provide Authorization: Bearer <KEY>' } }));
          return;
        }

        const isResponsesApi = urlPath === '/v1/responses';

        // Normalize messages across APIs
        let incomingMessages = [];
        if (Array.isArray(body.messages)) {
          incomingMessages = body.messages;
        } else if (Array.isArray(body.input)) {
          incomingMessages = body.input;
        } else if (typeof body.input === 'string') {
          incomingMessages = [{ role: 'user', content: body.input }];
        }

        if (body.instructions) {
          incomingMessages.unshift({ role: 'system', content: body.instructions });
        }

        const stream = Boolean(body.stream);
        const model = body.model || 'auto';
        const tools = body.tools || [];
        const reasoningEffort =
          body.reasoning_effort ||
          (typeof body.reasoning === 'object' ? body.reasoning.effort : null) ||
          (body.thinking ? 'high' : null);

        // Find or create matching conversation session (prefix matching)
        let matchingSession = sessionStore.findMatchingSession(incomingMessages, apiKey);
        let isContinuation = false;
        let newMessages = [];

        if (matchingSession) {
          isContinuation = true;
          newMessages = incomingMessages.slice(matchingSession.history.length);
        } else {
          isContinuation = false;
          newMessages = incomingMessages;
          matchingSession = sessionStore.createSession({
            id: crypto.randomUUID(),
            apiKey,
            model,
            tools,
            reasoning: reasoningEffort,
          });
        }

        const responseId = isResponsesApi ? `resp_${crypto.randomUUID()}` : `chatcmpl-${crypto.randomUUID()}`;

        // 1. Streaming Mode
        if (stream) {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
          });

          if (isResponsesApi) {
            res.write(openAIResponseEvent('response.created', {
              response: { id: responseId, status: 'in_progress', model }
            }));
            res.write(openAIResponseEvent('response.output_item.added', {
              output_index: 0,
              item: { id: `item_${crypto.randomUUID()}`, type: 'message', role: 'assistant', content: [] }
            }));
            res.write(openAIResponseEvent('response.content_part.added', {
              output_index: 0,
              content_index: 0,
              part: { type: 'text', text: '' }
            }));
          }

          await executeJacqTurn({
            session: matchingSession,
            isContinuation,
            newMessages,
            tools,
            model,
            reasoningEffort,
            onToken: (chunk) => {
              if (isResponsesApi) {
                res.write(openAIResponseEvent('response.text.delta', {
                  output_index: 0,
                  content_index: 0,
                  delta: chunk,
                }));
              } else {
                res.write(`data: ${openAIChatChunk(responseId, model, { content: chunk })}\n\n`);
              }
            },
            onToolCall: (toolCall) => {
              if (isResponsesApi) {
                res.write(openAIResponseEvent('response.output_item.added', {
                  output_index: 1,
                  item: {
                    id: toolCall.id,
                    type: 'function_call',
                    name: toolCall.function.name,
                    arguments: toolCall.function.arguments,
                  }
                }));
              } else {
                res.write(`data: ${openAIChatChunk(responseId, model, { tool_calls: [toolCall] }, 'tool_calls')}\n\n`);
              }
            },
            onDone: ({ finishReason, text, toolCalls, usage }) => {
              if (isResponsesApi) {
                res.write(openAIResponseEvent('response.text.done', {
                  output_index: 0,
                  content_index: 0,
                  text,
                }));
                res.write(openAIResponseEvent('response.completed', {
                  response: {
                    id: responseId,
                    status: finishReason === 'tool_calls' ? 'in_progress' : 'completed',
                    model,
                    usage,
                  }
                }));
              } else {
                res.write(`data: ${openAIChatChunk(responseId, model, {}, finishReason)}\n\n`);
              }
              res.write('data: [DONE]\n\n');
              res.end();
            },
            onError: (err) => {
              res.write(`data: ${JSON.stringify({ error: { message: err.message } })}\n\n`);
              res.end();
            },
          });
        } else {
          // 2. Non-Streaming Mode
          await executeJacqTurn({
            session: matchingSession,
            isContinuation,
            newMessages,
            tools,
            model,
            reasoningEffort,
            onDone: ({ finishReason, text, toolCalls, usage }) => {
              res.writeHead(200, { 'Content-Type': 'application/json' });

              if (isResponsesApi) {
                const outputItems = [];
                if (text) {
                  outputItems.push({
                    id: `item_${crypto.randomUUID()}`,
                    type: 'message',
                    role: 'assistant',
                    content: [{ type: 'text', text }],
                  });
                }
                for (const tc of toolCalls) {
                  outputItems.push({
                    id: tc.id,
                    type: 'function_call',
                    name: tc.function.name,
                    arguments: tc.function.arguments,
                  });
                }

                res.end(
                  JSON.stringify({
                    id: responseId,
                    object: 'response',
                    status: finishReason === 'tool_calls' ? 'in_progress' : 'completed',
                    model,
                    output: outputItems,
                    usage,
                  })
                );
              } else {
                const messageObj = { role: 'assistant', content: text || null };
                if (toolCalls && toolCalls.length > 0) {
                  messageObj.tool_calls = toolCalls;
                }

                res.end(
                  JSON.stringify({
                    id: responseId,
                    object: 'chat.completion',
                    created: Math.floor(Date.now() / 1000),
                    model,
                    choices: [
                      {
                        index: 0,
                        message: messageObj,
                        finish_reason: finishReason,
                      },
                    ],
                    usage,
                  })
                );
              }
            },
            onError: (err) => {
              res.writeHead(500, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: { message: err.message } }));
            },
          });
        }
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: err.message } }));
      }
    });
    return;
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: { message: `Route ${req.method} ${urlPath} not found` } }));
});

server.listen(PORT, () => {
  console.log(`=======================================================`);
  console.log(` Jacq OpenAI Responses & Chat Proxy Online`);
  console.log(` Port:             ${PORT}`);
  console.log(` Base URL:         http://localhost:${PORT}/v1`);
  console.log(` Client Version:   ${CLIENT_VERSION}`);
  console.log(` Default API Key:  ${DEFAULT_API_KEY ? 'Loaded from ~/.jacq/config.json' : 'None (provide via Bearer header)'}`);
  console.log(` Supported Routes: /v1/responses`);
  console.log(`                   /v1/chat/completions`);
  console.log(`                   /v1/models`);
  console.log(`                   /v1/usage`);
  console.log(`=======================================================`);
});
