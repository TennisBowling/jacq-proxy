import crypto from 'crypto';

const REASONING_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

export class OpenRouterRequestError extends Error {
  constructor(message, status = 400, metadata = undefined) {
    super(message);
    this.name = 'OpenRouterRequestError';
    this.status = status;
    this.metadata = metadata;
  }
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function compactObject(entries) {
  return Object.fromEntries(entries.filter(([, value]) => value !== undefined));
}

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (!isObject(value)) return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, stableValue(value[key])])
  );
}

export function cloneJson(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

export function reasoningTextFromDetails(details) {
  if (!Array.isArray(details)) return '';
  return details
    .map((detail) => {
      if (!isObject(detail)) return '';
      if (typeof detail.text === 'string') return detail.text;
      if (typeof detail.summary === 'string') return detail.summary;
      return '';
    })
    .filter(Boolean)
    .join('');
}

export function messageReasoning(message) {
  if (!isObject(message)) return '';
  if (typeof message.reasoning === 'string') return message.reasoning;
  if (typeof message.reasoning_content === 'string') return message.reasoning_content;
  if (typeof message.thinking === 'string') return message.thinking;
  return reasoningTextFromDetails(message.reasoning_details);
}

function semanticToolCall(call) {
  if (!isObject(call)) return call;
  const fn = isObject(call.function) ? call.function : {};
  return compactObject([
    ['id', call.id],
    ['type', call.type || 'function'],
    ['function', compactObject([
      ['name', fn.name],
      ['arguments', fn.arguments],
    ])],
  ]);
}

export function semanticMessage(message) {
  if (!isObject(message)) return message;
  const reasoning = messageReasoning(message);
  const details = Array.isArray(message.reasoning_details) && message.reasoning_details.length > 0
    ? message.reasoning_details
    : undefined;
  const toolCalls = Array.isArray(message.tool_calls)
    ? message.tool_calls.map(semanticToolCall)
    : undefined;

  return stableValue(compactObject([
    ['role', message.role],
    ['name', message.name],
    ['content', message.content],
    ['tool_call_id', message.tool_call_id || message.call_id],
    ['reasoning', reasoning || undefined],
    ['reasoning_details', details],
    ['tool_calls', toolCalls],
    ['audio', message.audio],
    ['images', message.images],
    ['configuration_update', message.configuration_update],
  ]));
}

export function messagesMatchPrefix(history, messages) {
  if (!Array.isArray(history) || !Array.isArray(messages) || messages.length < history.length) {
    return false;
  }
  for (let index = 0; index < history.length; index += 1) {
    if (JSON.stringify(semanticMessage(history[index])) !== JSON.stringify(semanticMessage(messages[index]))) {
      return false;
    }
  }
  return true;
}

function validateEffort(effort, field) {
  if (effort == null) return null;
  if (typeof effort !== 'string') {
    throw new OpenRouterRequestError(`${field} must be a string or null`);
  }
  // OpenRouter allows provider extensions, so retain unknown string values.
  return effort.toLowerCase();
}

function effortFromBudget(reasoningTokens, completionTokens) {
  if (!Number.isFinite(reasoningTokens) || reasoningTokens <= 0) return null;
  if (Number.isFinite(completionTokens) && completionTokens > 0) {
    const ratio = reasoningTokens / completionTokens;
    if (ratio <= 0.12) return 'minimal';
    if (ratio <= 0.3) return 'low';
    if (ratio <= 0.65) return 'medium';
    if (ratio <= 0.88) return 'high';
    return 'max';
  }
  if (reasoningTokens <= 1024) return 'low';
  if (reasoningTokens <= 4096) return 'medium';
  if (reasoningTokens <= 16384) return 'high';
  return 'max';
}

function latestMessageReasoningUpdate(messages) {
  if (!Array.isArray(messages)) return null;
  let result = null;
  for (const message of messages) {
    if (!isObject(message) || !['system', 'developer'].includes(message.role)) continue;
    const update = message.configuration_update?.reasoning;
    if (isObject(update)) result = update;
  }
  return result;
}

export function parseReasoningControl(body) {
  const reasoning = isObject(body.reasoning) ? body.reasoning : {};
  const shorthand = validateEffort(body.reasoning_effort, 'reasoning_effort');
  const nested = validateEffort(reasoning.effort, 'reasoning.effort');
  if (shorthand && nested && shorthand !== nested) {
    throw new OpenRouterRequestError(
      '"reasoning_effort" and "reasoning.effort" are both provided with conflicting values'
    );
  }

  const update = latestMessageReasoningUpdate(body.messages);
  const thinking = isObject(body.thinking) ? body.thinking : {};
  let effort = shorthand || nested || validateEffort(update?.effort, 'configuration_update.reasoning.effort');
  if (!effort) effort = validateEffort(thinking.effort, 'thinking.effort');

  const maxReasoningTokens = Number.isInteger(reasoning.max_tokens) && reasoning.max_tokens > 0
    ? reasoning.max_tokens
    : null;
  if (!effort && maxReasoningTokens) {
    effort = effortFromBudget(maxReasoningTokens, body.max_completion_tokens ?? body.max_tokens);
  }

  let enabled;
  if (typeof reasoning.enabled === 'boolean') enabled = reasoning.enabled;
  else if (typeof thinking.enabled === 'boolean') enabled = thinking.enabled;
  else if (typeof body.thinking === 'boolean') enabled = body.thinking;
  else if (effort || maxReasoningTokens || body.include_reasoning === true) enabled = true;

  if (effort === 'none') enabled = false;
  const exclude = reasoning.exclude === true || body.include_reasoning === false;
  const mode = reasoning.mode ?? (body.reasoning_pro === true ? 'pro' : null);

  return {
    enabled,
    effort,
    maxTokens: maxReasoningTokens,
    exclude,
    summary: reasoning.summary ?? null,
    pro: mode === 'pro' || reasoning.pro === true || thinking.pro === true,
    explicit: enabled !== undefined || Boolean(effort) || Boolean(maxReasoningTokens) || body.include_reasoning !== undefined,
  };
}

function nearestEffort(requested, supported) {
  if (!requested || requested === 'none') return undefined;
  if (!Array.isArray(supported) || supported.length === 0) return requested;
  if (supported.includes(requested)) return requested;

  const requestedIndex = REASONING_EFFORTS.indexOf(requested);
  if (requestedIndex < 0) return requested;
  const ranked = supported
    .map((effort) => ({ effort, distance: Math.abs(REASONING_EFFORTS.indexOf(effort) - requestedIndex) }))
    .filter(({ distance }) => Number.isFinite(distance))
    .sort((a, b) => a.distance - b.distance || REASONING_EFFORTS.indexOf(a.effort) - REASONING_EFFORTS.indexOf(b.effort));
  return ranked[0]?.effort;
}

export function reasoningControlToThinking(control, modelInfo = null) {
  if (!control?.explicit && !modelInfo) return undefined;
  if (modelInfo && modelInfo.supports_reasoning === false) return undefined;

  const supportedEfforts = modelInfo?.reasoning_efforts || [];
  const canDisable = !modelInfo
    || modelInfo.has_thinking_toggle !== false
    || supportedEfforts.includes('none');
  const defaultEnabled = modelInfo
    ? Boolean(modelInfo.supports_reasoning) && (modelInfo.has_thinking_toggle ? false : true)
    : false;
  const requestedEnabled = control.enabled ?? defaultEnabled;
  const enabled = requestedEnabled || !canDisable;
  const thinking = { enabled };
  if (!enabled) return thinking;

  const requestedEffort = control.effort || modelInfo?.default_reasoning_effort || undefined;
  const effort = nearestEffort(requestedEffort, modelInfo?.reasoning_efforts);
  if (effort && effort !== 'none') thinking.effort = effort;
  if (control.pro && modelInfo?.supports_reasoning_pro !== false) thinking.pro = true;
  return thinking;
}

export function messageContentToText(content) {
  if (typeof content === 'string') return content;
  if (content == null) return '';
  if (!Array.isArray(content)) return JSON.stringify(content);
  return content
    .map((part) => {
      if (typeof part === 'string') return part;
      if (!isObject(part)) return String(part);
      if (typeof part.text === 'string') return part.text;
      if (part.type === 'image_url') return `[image: ${part.image_url?.url || ''}]`;
      if (part.type === 'video_url') return `[video: ${part.video_url?.url || ''}]`;
      if (part.type === 'input_audio') return `[audio input${part.input_audio?.format ? ` (${part.input_audio.format})` : ''}]`;
      if (part.type === 'file') return `[file: ${part.file?.filename || part.file?.file_id || 'attachment'}]`;
      return JSON.stringify(part);
    })
    .join('\n');
}

function externalToolsInstruction(tools, toolChoice) {
  if (!Array.isArray(tools) || tools.length === 0 || toolChoice === 'none') return '';
  const functions = tools
    .filter((tool) => tool?.type === 'function' && tool.function?.name)
    .map((tool) => ({
      name: tool.function.name,
      description: tool.function.description || '',
      parameters: tool.function.parameters || { type: 'object', properties: {} },
    }));
  if (functions.length === 0) return '';
  const requiredName = isObject(toolChoice) ? toolChoice.function?.name : null;
  const requirement = toolChoice === 'required' || requiredName
    ? `You must call ${requiredName ? `the ${requiredName} function` : 'one or more of these functions'}.`
    : 'Call one of these functions only when it is needed.';
  return [
    'EXTERNAL FUNCTION INTERFACE:',
    requirement,
    'To call functions, return only JSON in this exact shape:',
    '{"__openrouter_tool_calls":[{"name":"function_name","arguments":{}}]}',
    'Do not execute an external function yourself. Available functions:',
    JSON.stringify(functions),
  ].join('\n');
}

function responseFormatInstruction(responseFormat) {
  if (!isObject(responseFormat)) return '';
  if (responseFormat.type === 'json_object') return 'Return a valid JSON object and no surrounding prose.';
  if (responseFormat.type === 'json_schema') {
    return `Return JSON matching this schema and no surrounding prose: ${JSON.stringify(responseFormat.json_schema || {})}`;
  }
  if (responseFormat.type === 'grammar' || responseFormat.type === 'python') {
    return `Follow this output format exactly: ${JSON.stringify(responseFormat)}`;
  }
  return '';
}

export function formatMessagesForJacq(messages, options = {}) {
  const blocks = [];
  const toolInstruction = externalToolsInstruction(options.tools, options.toolChoice);
  if (toolInstruction) blocks.push(`SYSTEM:\n${toolInstruction}`);
  const formatInstruction = responseFormatInstruction(options.responseFormat);
  if (formatInstruction) blocks.push(`SYSTEM:\n${formatInstruction}`);

  for (const message of messages || []) {
    if (!isObject(message)) continue;
    const role = String(message.role || 'user').toUpperCase();
    const label = message.name ? `${role} (${message.name})` : role;
    const content = messageContentToText(message.content);
    if (message.role === 'tool') {
      blocks.push(`${label} RESULT (${message.tool_call_id || message.call_id || 'unknown'}):\n${content}`);
      continue;
    }

    const pieces = [];
    const reasoning = messageReasoning(message);
    if (reasoning) pieces.push(`<thought>\n${reasoning}\n</thought>`);
    if (Array.isArray(message.reasoning_details) && message.reasoning_details.length > 0) {
      pieces.push(`<reasoning_details>${JSON.stringify(message.reasoning_details)}</reasoning_details>`);
    }
    if (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
      pieces.push(`<tool_calls>${JSON.stringify(message.tool_calls)}</tool_calls>`);
    }
    if (content) pieces.push(content);
    blocks.push(`${label}:\n${pieces.join('\n\n')}`);
  }
  return blocks.join('\n\n') || 'Continue';
}

function normalizeToolArguments(value) {
  if (typeof value === 'string') return value;
  return JSON.stringify(value ?? {});
}

export function extractExternalToolCalls(text, tools) {
  const allowed = new Set(
    (tools || []).filter((tool) => tool?.type === 'function').map((tool) => tool.function?.name).filter(Boolean)
  );
  if (allowed.size === 0 || typeof text !== 'string') return null;

  let candidate = text.trim();
  const fence = candidate.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fence) candidate = fence[1];
  let parsed;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    return null;
  }

  let requested = parsed?.__openrouter_tool_calls || parsed?.tool_calls;
  if (!Array.isArray(requested) && parsed?.name) requested = [parsed];
  if (!Array.isArray(requested) || requested.length === 0) return null;

  const calls = requested.map((call, index) => {
    const name = call?.name || call?.function?.name;
    const args = call?.arguments ?? call?.function?.arguments ?? {};
    if (!allowed.has(name)) return null;
    return {
      type: 'function',
      index,
      id: `call_${crypto.randomUUID().replaceAll('-', '').slice(0, 24)}`,
      function: { name, arguments: normalizeToolArguments(args) },
    };
  });
  return calls.every(Boolean) ? calls : null;
}

export function reasoningDetailsFromText(text) {
  if (!text) return [];
  return [{ type: 'reasoning.text', text, format: 'unknown', index: 0 }];
}

export function createOpenRouterId(nowSeconds = Math.floor(Date.now() / 1000)) {
  return `gen-${nowSeconds}-${crypto.randomBytes(12).toString('base64url')}`;
}

export function createOpenRouterError(message, code, metadata = undefined) {
  return {
    error: compactObject([
      ['message', String(message || 'Unknown error')],
      ['code', Number(code) || 500],
      ['metadata', metadata],
    ]),
  };
}

function roundCost(value) {
  return Number(Number(value || 0).toFixed(12));
}

export function buildOpenRouterUsage(rawUsage = {}, modelInfo = null) {
  const cachedTokens = Math.max(0, Number(rawUsage.cached_tokens ?? rawUsage.cache_read ?? 0) || 0);
  const cacheWriteTokens = Math.max(0, Number(rawUsage.cache_write_tokens ?? rawUsage.cache_creation ?? 0) || 0);
  // Jacq reports read-cache tokens beside (rather than inside) `input`.
  // OpenRouter's prompt_tokens includes both, with cached_tokens as a subset.
  const promptTokens = Math.max(
    0,
    Number(rawUsage.prompt_tokens ?? (Number(rawUsage.input ?? 0) + cachedTokens)) || 0
  );
  const completionTokens = Math.max(0, Number(rawUsage.completion_tokens ?? rawUsage.output ?? 0) || 0);
  const visibleOutputTokens = Number(rawUsage.visible_output_tokens);
  const reasoningTokens = Math.max(
    0,
    Number.isFinite(Number(rawUsage.reasoning_tokens))
      ? Number(rawUsage.reasoning_tokens)
      : Number.isFinite(visibleOutputTokens)
        ? completionTokens - visibleOutputTokens
        : 0
  );

  const promptRate = Number(modelInfo?.price_per_m_input_tokens ?? 0) / 1_000_000;
  const completionRate = Number(modelInfo?.price_per_m_output_tokens ?? 0) / 1_000_000;
  const promptCost = roundCost(promptTokens * promptRate);
  const completionCost = roundCost(completionTokens * completionRate);
  const calculatedCost = roundCost(promptCost + completionCost);
  // This proxy is analogous to an OpenRouter BYOK route: OpenRouter would not
  // charge credits (`cost: 0`), while still reporting the provider-side cost.
  const cost = rawUsage.openrouter_cost == null ? 0 : roundCost(rawUsage.openrouter_cost);
  const upstreamCost = rawUsage.upstream_cost == null
    ? calculatedCost
    : roundCost(rawUsage.upstream_cost);

  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: promptTokens + completionTokens,
    cost,
    is_byok: true,
    prompt_tokens_details: {
      cached_tokens: cachedTokens,
      cache_write_tokens: cacheWriteTokens,
      audio_tokens: 0,
      video_tokens: 0,
    },
    cost_details: {
      upstream_inference_cost: upstreamCost,
      upstream_inference_prompt_cost: promptCost,
      upstream_inference_completions_cost: completionCost,
    },
    completion_tokens_details: {
      reasoning_tokens: reasoningTokens,
      image_tokens: 0,
      audio_tokens: 0,
    },
  };
}

function perMillionToPerToken(value) {
  if (value == null || value === '') return '0';
  const match = String(value).trim().match(/^(\d+)(?:\.(\d+))?$/);
  if (!match) return String(Number(value) / 1_000_000);
  const fraction = match[2] || '';
  const digits = `${match[1]}${fraction}`.replace(/^0+/, '') || '0';
  if (digits === '0') return '0';
  const scale = fraction.length + 6;
  const result = digits.length <= scale
    ? `0.${'0'.repeat(scale - digits.length)}${digits}`
    : `${digits.slice(0, digits.length - scale)}.${digits.slice(digits.length - scale)}`;
  return result.replace(/\.?0+$/, '');
}

const BASE_SUPPORTED_PARAMETERS = [
  'max_tokens',
  'max_completion_tokens',
  'response_format',
  'stop',
  'tools',
  'tool_choice',
];

export function jacqModelToOpenRouter(model) {
  const id = model.model_id || model.id;
  const supportsVision = Boolean(model.supports_vision);
  const supportsReasoning = Boolean(model.supports_reasoning);
  const supportedParameters = [...BASE_SUPPORTED_PARAMETERS];
  if (supportsReasoning) supportedParameters.push('reasoning', 'reasoning_effort', 'include_reasoning');

  const result = {
    id,
    canonical_slug: id,
    hugging_face_id: null,
    name: model.name || id,
    created: Number(model.created || 0),
    description: model.description || `${model.name || id} served by Relace Jacq.`,
    context_length: model.context_length ?? null,
    architecture: {
      modality: supportsVision ? 'text+image->text' : 'text->text',
      input_modalities: supportsVision ? ['text', 'image'] : ['text'],
      output_modalities: ['text'],
      tokenizer: model.tokenizer || 'Other',
      instruct_type: null,
    },
    pricing: {
      prompt: perMillionToPerToken(model.price_per_m_input_tokens),
      completion: perMillionToPerToken(model.price_per_m_output_tokens),
    },
    top_provider: {
      context_length: model.context_length ?? null,
      max_completion_tokens: model.max_completion_tokens ?? null,
      is_moderated: false,
    },
    per_request_limits: null,
    supported_parameters: supportedParameters,
    default_parameters: {},
    supported_voices: null,
    knowledge_cutoff: model.knowledge_cutoff ?? null,
    expiration_date: null,
    links: { details: `/api/v1/models/${id}/endpoints` },
  };

  if (supportsReasoning) {
    const supportedEfforts = model.reasoning_efforts || [];
    const canDisable = model.has_thinking_toggle !== false || supportedEfforts.includes('none');
    result.reasoning = {
      mandatory: model.reasoning_mode === 'always' || !canDisable,
      default_enabled: model.reasoning_mode === 'always' || !model.has_thinking_toggle,
      supported_efforts: supportedEfforts,
      default_effort: model.default_reasoning_effort ?? null,
    };
  }
  return result;
}

export function buildOpenRouterModelsResponse(models) {
  const data = (models || []).map(jacqModelToOpenRouter);
  return { data, total_count: data.length, links: { next: null } };
}

export function buildOpenRouterChatResponse({
  id,
  created,
  model,
  provider = 'Relace',
  text,
  reasoningText,
  reasoningDetails,
  toolCalls,
  finishReason,
  usage,
  excludeReasoning = false,
}) {
  const message = {
    role: 'assistant',
    content: toolCalls?.length && !text ? null : text || '',
    refusal: null,
  };
  if (!excludeReasoning) {
    message.reasoning = reasoningText || null;
    if (reasoningDetails?.length) message.reasoning_details = reasoningDetails;
  }
  if (toolCalls?.length) message.tool_calls = toolCalls;

  return {
    id,
    object: 'chat.completion',
    created,
    model,
    provider,
    system_fingerprint: null,
    service_tier: null,
    choices: [{
      index: 0,
      logprobs: null,
      finish_reason: finishReason,
      native_finish_reason: finishReason,
      message,
    }],
    usage,
  };
}

export function buildOpenRouterChatChunk({
  id,
  created,
  model,
  provider = 'Relace',
  delta,
  finishReason = null,
  usage,
}) {
  const chunk = {
    id,
    object: 'chat.completion.chunk',
    created,
    model,
    provider,
    choices: [{
      index: 0,
      delta,
      finish_reason: finishReason,
      native_finish_reason: finishReason,
    }],
  };
  if (usage) {
    chunk.service_tier = null;
    chunk.usage = usage;
  }
  return chunk;
}
