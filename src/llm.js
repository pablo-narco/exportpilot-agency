// Claude API wrapper. Every call is optional: without ANTHROPIC_API_KEY the agency
// works from open public data (agents.js, sources.js) and a rule-based chat (chat.js).
import Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import { config } from './config.js';

let client = null;
export const llmEnabled = () => Boolean(config.anthropicKey);
function getClient() {
  if (!client) client = new Anthropic({ apiKey: config.anthropicKey });
  return client;
}

/** One structured call: returns an object matching the zod schema. */
export async function structured({ system, user, schema, maxTokens = 16000 }) {
  const response = await getClient().messages.parse({
    model: config.model,
    max_tokens: maxTokens,
    system,
    messages: [{ role: 'user', content: user }],
    output_config: { effort: config.effort, format: zodOutputFormat(schema) },
  });
  if (response.stop_reason === 'refusal') throw new Error('Model declined the request');
  if (!response.parsed_output) throw new Error('Could not parse model output');
  return response.parsed_output;
}

/** Manual tool loop for the chat. `runTool(name, input)` returns a JSON-serialisable result. */
export async function toolChat({ system, messages, tools, runTool, maxTurns = 8 }) {
  const convo = [...messages];
  for (let turn = 0; turn < maxTurns; turn++) {
    const response = await getClient().messages.create({
      model: config.model,
      max_tokens: 16000,
      system,
      tools,
      messages: convo,
      output_config: { effort: config.effort },
    });
    if (response.stop_reason === 'refusal') throw new Error('Model declined the request');
    const toolUses = response.content.filter((b) => b.type === 'tool_use');
    if (response.stop_reason !== 'tool_use' || !toolUses.length) {
      return response.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
    }
    convo.push({ role: 'assistant', content: response.content });
    const results = [];
    for (const tu of toolUses) {
      try {
        const out = await runTool(tu.name, tu.input || {});
        results.push({ type: 'tool_result', tool_use_id: tu.id, content: JSON.stringify(out).slice(0, 60000) });
      } catch (e) {
        results.push({ type: 'tool_result', tool_use_id: tu.id, content: `Error: ${e.message}`, is_error: true });
      }
    }
    convo.push({ role: 'user', content: results });
  }
  return 'I ran out of steps while gathering data — please ask a narrower question.';
}
