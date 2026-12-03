// Plan review: comments on parts of a Plan agent's answer, sent back as one message.
//
// OpenCode's Plan agent discusses its plan in the conversation (it writes no plan file
// unless asked), so a review comments on the answer's text. Each comment keeps the
// passage it is about (`quote`) and the user's note; Send feedback turns them into one
// prompt that quotes each passage above its note.

export interface PlanComment {
  id: string;
  /** The session and answer (transcript item) the comment belongs to. */
  sessionID: string;
  itemId: string;
  /** The passage, as selected (whitespace collapsed). */
  quote: string;
  note: string;
}

/** Longest passage quoted back to the agent; longer ones keep their start and end. */
export const MAX_QUOTE = 600;
/** Most comments kept per session. */
export const MAX_COMMENTS = 50;

/** Whether an answer from this agent can be reviewed as a plan (`plan`, or a custom `planner`). */
export function isPlanAgent(agent: string | null | undefined): boolean {
  return !!agent && /plan/i.test(agent);
}

/** Selected text as a quote: whitespace runs collapsed to one space, trimmed. */
export function normalizeQuote(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** A long passage as its start and end around an ellipsis. */
export function clipQuote(quote: string, max = MAX_QUOTE): string {
  if (quote.length <= max) return quote;
  const half = Math.floor((max - 3) / 2);
  return `${quote.slice(0, half).trimEnd()} … ${quote.slice(-half).trimStart()}`;
}

/**
 * The message Send feedback sends: each passage quoted above its note, in the order
 * they appear in the plan, then anything typed in the message box, then the request
 * to revise the plan (and nothing else yet).
 */
export function planFeedback(
  comments: ReadonlyArray<Pick<PlanComment, "quote" | "note">>,
  general = "",
): string {
  const parts: string[] = [
    comments.length === 1 ? "I have a comment on your plan:" : "I have comments on your plan:",
  ];
  comments.forEach((c, i) => {
    const quote = clipQuote(normalizeQuote(c.quote));
    const note = c.note.trim();
    const head = comments.length > 1 ? `${i + 1}. ` : "";
    parts.push(quote ? `${head}About this part:\n> ${quote}\n\n${note}` : `${head}${note}`);
  });
  const extra = general.trim();
  if (extra) parts.push(`More feedback:\n${extra}`);
  parts.push(
    "Please revise the plan to address these comments and show the updated plan. Keep the parts I did not comment on unless a change needs them updated. Do not start implementing yet.",
  );
  return parts.join("\n\n");
}

/**
 * Where `quote` sits in `text`, ignoring whitespace on both sides (a selection across
 * paragraphs reads differently from the text nodes it covers). Returns the offsets of
 * the first and one past the last matched non-whitespace character of `text`, or null.
 */
export function locateQuote(text: string, quote: string): { start: number; end: number } | null {
  const want = quote.replace(/\s+/g, "");
  if (!want) return null;
  const positions: number[] = [];
  let compact = "";
  for (let i = 0; i < text.length; i++) {
    if (/\s/.test(text[i])) continue;
    compact += text[i];
    positions.push(i);
  }
  const at = compact.indexOf(want);
  if (at < 0) return null;
  return { start: positions[at], end: positions[at + want.length - 1] + 1 };
}
