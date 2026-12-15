// Claude Code's AskUserQuestion tool (answered through canUseTool) as ZeroClaw-style ask_user questions: the UI, the
// question badge and notifications (server/questions.ts) already handle those. Several questions in one call are asked
// one at a time; the answers go back as updatedInput.answers keyed by question text. Pure.

/** Max wait per question before the call is denied (the turn goes on without an answer). */
export const ASK_TIMEOUT_SECS = 3600;

export type AskQuestion = { question: string; header?: string; options?: { label: string; description?: string }[]; multiSelect?: boolean };
export type Asked = { request_id: string; question: string; choices?: string[]; timeout_secs: number };

/** The call's questions (malformed entries skipped). */
export function questionsOf(input: Record<string, unknown>): AskQuestion[] {
  const qs = Array.isArray(input.questions) ? input.questions : [];
  return qs.filter((q): q is AskQuestion => !!q && typeof q === "object" && typeof (q as AskQuestion).question === "string");
}

/** ask_user frame fields for question `i` of call `toolUseId`. */
export function askFrame(toolUseId: string, q: AskQuestion, i: number): Asked {
  const header = q.header?.trim();
  const choices = (q.options ?? []).map((o) => String(o?.label ?? "")).filter(Boolean);
  return {
    request_id: `${toolUseId}#${i}`,
    question: header && !q.question.startsWith(header) ? `${header}: ${q.question}` : q.question,
    ...(choices.length && { choices }),
    timeout_secs: ASK_TIMEOUT_SECS,
  };
}

/** updatedInput for the call: its input with answers {question text: answer} (free text allowed). */
export function withAnswers(input: Record<string, unknown>, answers: string[]): Record<string, unknown> {
  const qs = questionsOf(input);
  return { ...input, answers: Object.fromEntries(qs.map((q, i) => [q.question, answers[i] ?? ""])) };
}
