import { FunctionsHttpError } from '@supabase/supabase-js';
import type { SupabaseClient } from '@supabase/supabase-js';

import { PlanningEndpointResponseSchema, PlanningRequestSchema,
  type PlanningEndpointResponse } from '../../shared/schemas/planning-endpoint.ts';

export type PlanningReply =
  | { kind: 'response'; response: PlanningEndpointResponse }
  | { kind: 'authentication' | 'busy' | 'unavailable' | 'invalid_response' | 'disabled' };

type Dependencies = {
  auth: Pick<SupabaseClient['auth'], 'getSession'>;
  functions: Pick<SupabaseClient['functions'], 'invoke'>;
  randomUUID: () => string;
};

/** One submission per account in this app process, including across screen remounts. */
export function createPlanningClient({ auth, functions, randomUUID }: Dependencies) {
  const active = new Set<string>();
  return async (userId: string): Promise<PlanningReply> => {
    if (active.has(userId)) return { kind: 'busy' };
    active.add(userId);
    try {
      const { data, error } = await auth.getSession();
      const session = data.session;
      if (error || !session || session.user.id !== userId) return { kind: 'authentication' };
      const body = PlanningRequestSchema.parse({ requestId: randomUUID() });
      const reply = await functions.invoke('plan-week', {
        method: 'POST', body, headers: { Authorization: `Bearer ${session.access_token}` },
      });
      let payload: unknown = reply.data;
      if (reply.error) {
        if (!(reply.error instanceof FunctionsHttpError)) return { kind: 'unavailable' };
        try { payload = await reply.error.context.json(); }
        catch { return { kind: 'invalid_response' }; }
      }
      const parsed = PlanningEndpointResponseSchema.safeParse(payload);
      if (!parsed.success || (parsed.data.requestId !== null && parsed.data.requestId !== body.requestId) ||
        (reply.error && parsed.data.status === 'saved') ||
        (parsed.data.workflow?.candidate && parsed.data.workflow.candidate.schedule.userId !== userId)) {
        return { kind: 'invalid_response' };
      }
      return { kind: 'response', response: parsed.data };
    } catch {
      return { kind: 'unavailable' };
    } finally { active.delete(userId); }
  };
}
