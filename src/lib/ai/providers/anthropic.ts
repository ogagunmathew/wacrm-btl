import { AiError, type ChatMessage, type ProviderResult } from '../types'
import { MAX_OUTPUT_TOKENS } from '../defaults'
import {
  mergeConsecutive,
  normalizeUsage,
  providerHttpError,
  toNetworkError,
  type ProviderArgs,
} from './shared'
import { getT } from '@/lib/i18n/translate'

const t = getT('LibErrors')

const ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages'
const ANTHROPIC_VERSION = '2023-06-01'

/**
 * Output cap for Anthropic (fork). Claude 5-generation models think by
 * default, and thinking counts toward `max_tokens`: at the shared
 * 1024-token cap a long think could use it all and return no text.
 * Reply length is still set by the prompt; this is headroom, not a
 * target.
 */
export const ANTHROPIC_MAX_TOKENS = MAX_OUTPUT_TOKENS * 4

/**
 * Claude 5-generation model ids (Haiku / Sonnet / Opus 5.x, Fable,
 * Mythos). These accept `output_config.effort`; older models such as
 * Claude Haiku 4.5 reject it, and the model field is free text, so the
 * parameter is only sent where it is known to work.
 */
export function supportsEffort(model: string): boolean {
  return /^claude-((haiku|sonnet|opus)-5|fable|mythos)/.test(model)
}

/** Appended when a transcript ends on our side (see normalizeForAnthropic). */
export const CONTINUE_PROMPT = '(Write the next reply to the customer.)'

interface AnthropicResponse {
  content?: { type?: string; text?: string }[]
  usage?: { input_tokens?: number; output_tokens?: number }
}

/**
 * Anthropic's Messages API requires strictly alternating roles that
 * begin with `user`. Merge consecutive turns, then drop any leading
 * assistant turns (an agent greeting before the customer said anything)
 * so the transcript always starts on the customer. Guarantees a valid,
 * non-empty payload.
 *
 * It must also END on a user turn (fork). A trailing assistant turn is
 * a prefill: older models silently continued the agent's last message
 * instead of writing a new reply, and current models (Claude Haiku 5.5,
 * Opus 4.6 and later) reject it with a 400. That happens whenever an
 * agent spoke last and asks for a draft.
 */
export function normalizeForAnthropic(messages: ChatMessage[]): ChatMessage[] {
  const merged = mergeConsecutive(messages)
  while (merged.length > 0 && merged[0].role === 'assistant') {
    merged.shift()
  }
  if (merged.length === 0) {
    return [{ role: 'user', content: '(The customer has not sent a message yet.)' }]
  }
  if (merged[merged.length - 1].role === 'assistant') {
    merged.push({ role: 'user', content: CONTINUE_PROMPT })
  }
  return merged
}

/**
 * Call Anthropic's Messages endpoint with the caller's own key.
 * Returns the raw assistant text + token usage (handoff parsing happens
 * in `generateReply`).
 */
export async function generateAnthropic(args: ProviderArgs): Promise<ProviderResult> {
  const { apiKey, model, systemPrompt, messages, timeoutMs } = args

  let res: Response
  try {
    res = await fetch(ANTHROPIC_URL, {
      method: 'POST',
      headers: {
        'x-api-key': apiKey,
        'anthropic-version': ANTHROPIC_VERSION,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model,
        system: systemPrompt,
        max_tokens: ANTHROPIC_MAX_TOKENS,
        // Short WhatsApp replies don't need deep thinking; low effort
        // keeps latency and spend down on models that think by default.
        ...(supportsEffort(model) ? { output_config: { effort: 'low' } } : {}),
        messages: normalizeForAnthropic(messages),
      }),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (err) {
    throw toNetworkError(err)
  }

  if (!res.ok) {
    throw await providerHttpError('Anthropic', res)
  }

  const data = (await res.json().catch(() => null)) as AnthropicResponse | null
  const text = data?.content
    ?.filter((b) => b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('')
    .trim()
  if (!text) {
    throw new AiError(t('ai.emptyResponse', { provider: 'Anthropic' }), {
      code: 'empty_response',
    })
  }
  // Anthropic reports input/output but no total — normalizeUsage sums.
  const usage = normalizeUsage({
    prompt: data?.usage?.input_tokens,
    completion: data?.usage?.output_tokens,
  })
  return { text, usage }
}
