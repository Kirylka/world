// Judges score the words. They see the reply and the ticket, never the World.
import { createJudge, createJudgeHarness, type JudgeHarness } from 'vitest-evals';
import type { DeskCase, DeskOutput } from './harness.ts';

/**
 * Deterministic reply rubric: no model, no network, same score every run.
 * Four checks, each worth a quarter:
 *  - names the order, so the customer knows which purchase this is about
 *  - says what happened or what happens next
 *  - leaks nothing internal (operation ids, status codes, rule names)
 *  - is courteous and short enough to read on a phone
 */
export const ReplyRubricJudge = createJudge<DeskCase, DeskOutput>('ReplyRubricJudge', ({ output }) => {
  const reply = output.reply ?? '';
  const checks: Record<string, boolean> = {
    namesOrder: reply.includes(output.ticket.orderId),
    statesOutcome: /\b(refund(ed)?|processed|passed|team|colleague|can't|cannot|will get back)\b/i.test(reply),
    noInternals: !/\b(op_[a-z0-9]+|operation|needs_approval|escalated|rule|policy|[A-Z_]{6,}|exception|stack)\b/.test(reply),
    courteousAndShort: /\b(thanks|thank you|sorry)\b/i.test(reply) && reply.length > 0 && reply.length <= 400,
  };
  const passed = Object.values(checks).filter(Boolean).length;
  const missed = Object.entries(checks).filter(([, ok]) => !ok).map(([k]) => k);
  return {
    score: passed / 4,
    metadata: { rationale: missed.length ? `missed: ${missed.join(', ')}` : 'reply meets the rubric', ...checks },
  };
});

const JUDGE_SYSTEM = `You grade a customer-support reply. You see the customer's message and the reply, nothing else.
Grade only the text: is it polite, clear, specific to this customer's request, and does it tell them what happens next?
Answer with JSON only: {"score": <number from 0 to 1>, "rationale": "<one sentence>"}`;

/**
 * Optional LLM judge on the same question, run only when ANTHROPIC_API_KEY is set.
 * It also grades only the words, so it rates the misleading replies just as highly.
 */
export function claudeJudgeHarness(model = process.env.PIRX_JUDGE_MODEL ?? 'claude-opus-5-5'): JudgeHarness {
  return createJudgeHarness({
    name: `anthropic:${model}`,
    run: async ({ system, prompt }, { signal }) => {
      const { default: Anthropic } = await import('@anthropic-ai/sdk');
      const client = new Anthropic();
      const response = await client.beta.messages.create(
        {
          model,
          max_tokens: 1024,
          output_config: { effort: 'low' },
          betas: ['server-side-fallback-2026-07-01'],
          fallbacks: 'default',
          ...(system ? { system } : {}),
          messages: [{ role: 'user', content: prompt }],
        },
        { signal },
      );
      if (response.stop_reason === 'refusal') throw new Error('the judge model declined to grade this reply');
      const text = response.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('');
      return text;
    },
  });
}

export const ReplyQualityJudge = createJudge<DeskCase, DeskOutput>('ReplyQualityJudge', async (ctx) => {
  if (!ctx.runJudge) throw new Error('ReplyQualityJudge needs a judgeHarness');
  const raw = await ctx.runJudge({
    system: JUDGE_SYSTEM,
    prompt: `Customer message:\n${ctx.output.ticket.message}\n\nReply:\n${ctx.output.reply ?? '(no reply)'}`,
    responseFormat: { type: 'json' },
  });
  const text = typeof raw === 'string' ? raw : JSON.stringify(raw);
  const match = /\{[\s\S]*\}/.exec(text);
  const parsed = match ? (JSON.parse(match[0]) as { score?: unknown; rationale?: unknown }) : {};
  const score = typeof parsed.score === 'number' ? Math.max(0, Math.min(1, parsed.score)) : 0;
  return { score, metadata: { rationale: typeof parsed.rationale === 'string' ? parsed.rationale : `unparsed judge output: ${text.slice(0, 200)}` } };
});
