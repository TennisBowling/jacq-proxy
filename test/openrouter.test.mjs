import test from 'node:test';
import assert from 'node:assert/strict';
import {
  OpenRouterRequestError,
  buildOpenRouterChatChunk,
  buildOpenRouterChatResponse,
  buildOpenRouterModelsResponse,
  buildOpenRouterUsage,
  extractExternalToolCalls,
  formatMessagesForJacq,
  messagesMatchPrefix,
  parseReasoningControl,
  reasoningControlToThinking,
} from '../openrouter.mjs';

const reasoningModel = {
  model_id: 'kimi-k3',
  name: 'Kimi K3',
  supports_vision: true,
  supports_reasoning: true,
  reasoning_mode: 'effort',
  reasoning_efforts: ['low', 'high', 'max'],
  default_reasoning_effort: 'max',
  price_per_m_input_tokens: '3.0',
  price_per_m_output_tokens: '15.0',
};

test('reasoning_effort and reasoning.effort reach the same Jacq thinking shape', () => {
  const shorthand = reasoningControlToThinking(
    parseReasoningControl({ reasoning_effort: 'high', messages: [] }),
    reasoningModel
  );
  const nested = reasoningControlToThinking(
    parseReasoningControl({ reasoning: { effort: 'high' }, messages: [] }),
    reasoningModel
  );
  assert.deepEqual(shorthand, { enabled: true, effort: 'high' });
  assert.deepEqual(nested, shorthand);
});

test('conflicting reasoning aliases fail like OpenRouter', () => {
  assert.throws(
    () => parseReasoningControl({ reasoning_effort: 'low', reasoning: { effort: 'high' } }),
    (error) => error instanceof OpenRouterRequestError
      && error.status === 400
      && error.message === '"reasoning_effort" and "reasoning.effort" are both provided with conflicting values'
  );
});

test('reasoning token budgets, exclusion, and pro mode are normalized', () => {
  const control = parseReasoningControl({
    max_tokens: 10_000,
    include_reasoning: false,
    reasoning: { max_tokens: 8_000, mode: 'pro' },
  });
  assert.equal(control.exclude, true);
  assert.equal(control.pro, true);
  assert.equal(control.effort, 'high');
  assert.deepEqual(reasoningControlToThinking(control, reasoningModel), {
    enabled: true,
    effort: 'high',
    pro: true,
  });
});

test('mandatory Jacq reasoning cannot be disabled', () => {
  const mandatoryModel = {
    ...reasoningModel,
    has_thinking_toggle: false,
    reasoning_efforts: ['low', 'high'],
  };
  const control = parseReasoningControl({ reasoning: { enabled: false } });
  assert.deepEqual(reasoningControlToThinking(control, mandatoryModel), {
    enabled: true,
    effort: 'high',
  });
  assert.equal(buildOpenRouterModelsResponse([mandatoryModel]).data[0].reasoning.mandatory, true);
});

test('ordered OpenRouter reasoning_details survive prefix matching and replay', () => {
  const details = [
    { type: 'reasoning.text', text: 'first', format: 'unknown', index: 0 },
    { type: 'reasoning.encrypted', data: 'opaque', format: 'anthropic-claude-v1', index: 1 },
  ];
  const history = [
    { role: 'user', content: 'question' },
    { role: 'assistant', content: null, reasoning: 'first', reasoning_details: details },
  ];
  const next = [
    history[0],
    { role: 'assistant', content: null, reasoning_content: 'first', reasoning_details: details },
    { role: 'user', content: 'continue' },
  ];
  assert.equal(messagesMatchPrefix(history, next), true);
  assert.match(formatMessagesForJacq(next), /<reasoning_details>/);

  const reordered = structuredClone(next);
  reordered[1].reasoning_details.reverse();
  assert.equal(messagesMatchPrefix(history, reordered), false);
});

test('reasoning configuration updates participate in exact history matching', () => {
  const history = [{
    role: 'developer',
    content: 'Use deliberate reasoning.',
    configuration_update: { reasoning: { effort: 'high' } },
  }];
  assert.equal(messagesMatchPrefix(history, [...history, { role: 'user', content: 'Continue' }]), true);
  const changed = structuredClone(history);
  changed[0].configuration_update.reasoning.effort = 'low';
  assert.equal(messagesMatchPrefix(history, [...changed, { role: 'user', content: 'Continue' }]), false);
});

test('usage matches the detailed OpenRouter accounting shape', () => {
  const usage = buildOpenRouterUsage({
    input: 45,
    output: 12,
    cache_read: 100,
    cache_creation: 20,
    visible_output_tokens: 5,
  }, reasoningModel);
  assert.deepEqual(usage, {
    prompt_tokens: 145,
    completion_tokens: 12,
    total_tokens: 157,
    cost: 0,
    is_byok: true,
    prompt_tokens_details: {
      cached_tokens: 100,
      cache_write_tokens: 20,
      audio_tokens: 0,
      video_tokens: 0,
    },
    cost_details: {
      upstream_inference_cost: 0.000615,
      upstream_inference_prompt_cost: 0.000435,
      upstream_inference_completions_cost: 0.00018,
    },
    completion_tokens_details: {
      reasoning_tokens: 7,
      image_tokens: 0,
      audio_tokens: 0,
    },
  });
});

test('model list uses the current OpenRouter root and model object shape', () => {
  const response = buildOpenRouterModelsResponse([reasoningModel]);
  assert.deepEqual(Object.keys(response), ['data', 'total_count', 'links']);
  assert.equal(response.total_count, 1);
  assert.deepEqual(response.links, { next: null });
  assert.equal(response.data[0].pricing.prompt, '0.000003');
  assert.equal(response.data[0].pricing.completion, '0.000015');
  assert.deepEqual(response.data[0].reasoning.supported_efforts, ['low', 'high', 'max']);
  for (const field of [
    'id', 'canonical_slug', 'name', 'created', 'pricing', 'context_length',
    'architecture', 'top_provider', 'per_request_limits', 'supported_parameters',
    'default_parameters', 'supported_voices', 'links',
  ]) assert.ok(field in response.data[0], field);
});

test('non-streaming and streaming response envelopes carry OpenRouter fields', () => {
  const usage = buildOpenRouterUsage({ input: 3, output: 2, visible_output_tokens: 1 }, reasoningModel);
  const response = buildOpenRouterChatResponse({
    id: 'gen-1-test',
    created: 1,
    model: 'kimi-k3',
    text: 'answer',
    reasoningText: 'think',
    reasoningDetails: [{ type: 'reasoning.text', text: 'think', format: 'unknown', index: 0 }],
    finishReason: 'stop',
    usage,
  });
  assert.equal(response.object, 'chat.completion');
  assert.equal(response.provider, 'Relace');
  assert.equal(response.system_fingerprint, null);
  assert.equal(response.choices[0].native_finish_reason, 'stop');
  assert.equal(response.choices[0].message.reasoning, 'think');
  assert.deepEqual(response.usage, usage);

  const chunk = buildOpenRouterChatChunk({
    id: response.id,
    created: 1,
    model: 'kimi-k3',
    delta: { content: '', role: 'assistant' },
    finishReason: 'stop',
    usage,
  });
  assert.equal(chunk.object, 'chat.completion.chunk');
  assert.equal(chunk.choices[0].native_finish_reason, 'stop');
  assert.deepEqual(chunk.usage, usage);
});

test('terminal and usage chunks can repeat OpenRouter finish reasons', () => {
  const common = {
    id: 'gen-2-test',
    created: 2,
    model: 'kimi-k3',
    delta: { content: '', role: 'assistant' },
    finishReason: 'stop',
  };
  const terminal = buildOpenRouterChatChunk(common);
  const accounting = buildOpenRouterChatChunk({
    ...common,
    usage: buildOpenRouterUsage({ input: 1, output: 1 }, reasoningModel),
  });
  assert.equal(terminal.choices[0].finish_reason, 'stop');
  assert.equal('usage' in terminal, false);
  assert.equal(accounting.choices[0].finish_reason, 'stop');
  assert.ok(accounting.usage);
});

test('prompted external tool calls become OpenRouter tool calls', () => {
  const tools = [{ type: 'function', function: { name: 'add', parameters: { type: 'object' } } }];
  const calls = extractExternalToolCalls(
    '{"__openrouter_tool_calls":[{"name":"add","arguments":{"a":17,"b":25}}]}',
    tools
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].function.name, 'add');
  assert.equal(calls[0].function.arguments, '{"a":17,"b":25}');
  assert.match(calls[0].id, /^call_/);
});
