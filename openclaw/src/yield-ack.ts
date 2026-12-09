import { randomUUID } from 'node:crypto';

type WaitingTurn = { sessionKey: string; acknowledgment?: string };
const waitingTurns = new Map<string, WaitingTurn>();

/** 只取成功让出回合时专门写给用户的回执。工具的 message、note 和子会话内容都不外发。 */
export function observeXbotYieldResult(
  event: { toolName: string; runId?: string; result?: unknown; error?: string },
  context: { runId?: string; sessionKey?: string },
): void {
  if (event.toolName !== 'sessions_yield' || event.error) return;
  const turn = waitingTurns.get(context.runId ?? event.runId ?? '');
  if (!turn || turn.sessionKey !== context.sessionKey) return;
  const result = event.result;
  if (!result || typeof result !== 'object' || !('details' in result)) return;
  const details = result.details;
  if (details && typeof details === 'object' && 'status' in details && details.status === 'yielded'
    && 'acknowledgment' in details && typeof details.acknowledgment === 'string') {
    turn.acknowledgment = details.acknowledgment.trim();
  }
}

export async function withXbotYieldAcknowledgment<T>(
  sessionKey: string,
  dispatch: (opts: { runId: string; onAgentRunStart: (id: string) => void }) => Promise<T>,
  deliver: (text: string) => Promise<void>,
): Promise<T> {
  const turn: WaitingTurn = { sessionKey };
  const ids = new Set<string>();
  const track = (id: string) => {
    ids.add(id);
    waitingTurns.set(id, turn);
  };
  const runId = randomUUID();
  track(runId);
  try {
    const result = await dispatch({ runId, onAgentRunStart: track });
    // OpenClaw 可能自行发送等待回执。普通发送队列排空后再补漏。
    if (turn.acknowledgment) await deliver(turn.acknowledgment);
    return result;
  } finally {
    for (const id of ids) if (waitingTurns.get(id) === turn) waitingTurns.delete(id);
  }
}
