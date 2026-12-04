import { z } from 'zod';

import {
  PlanningRequestSchema, PlanningEndpointResponseSchema, PlanningResultSchema,
  type PlanningEndpointResponse, type PlanningEndpointError as EndpointErrorCode,
} from '../../../shared/schemas/planning-endpoint.ts';
import { IsoDateTimeSchema } from '../../../shared/schemas/common.ts';
import { planAndExplainSchedule } from './planning-service.ts';
import { loadPlanningRecords, PlanningEndpointError, type PlanningUserClient } from './planning-records.ts';
import { prepareProposalReplacement } from './planning-persistence.ts';
import { createUsageStore, type UsageRpcClient } from './usage-store.ts';
import type { ProviderOptions } from './llm/provider-config.ts';

const headers = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info',
  'Cache-Control': 'no-store',
};

export type PlanningHandlerDependencies = {
  createUserClient: (authorization: string) => PlanningUserClient;
  createUsageClient: () => UsageRpcClient;
  getEnv?: (name: Parameters<NonNullable<ProviderOptions['getEnv']>>[0] | 'PLANNING_EXPLANATION_MODE' | 'PLANNING_ENABLED') => string | undefined;
  now?: () => Date;
  fetch?: typeof globalThis.fetch;
  plan?: typeof planAndExplainSchedule;
};

/** One handler instance coordinates only its own worker, never other Edge instances. */
export function createPlanningHandler(dependencies: PlanningHandlerDependencies) {
  const active = new Set<string>();
  const seen = new Map<string, number>();

  return async (request: Request): Promise<Response> => {
    let requestId: string | null = null;
    let lockedUser: string | null = null;
    let lockedRequest: string | null = null;
    let planned: Awaited<ReturnType<typeof planAndExplainSchedule>> | null = null;
    const reply = (httpStatus: number, error: EndpointErrorCode | null, persistence: PlanningEndpointResponse['persistence'] = 'not_attempted') => {
      const saved = persistence === 'saved';
      const result = PlanningEndpointResponseSchema.parse({
        status: saved ? 'saved' : planned ? 'not_saved' : 'error', requestId,
        workflow: planned?.workflow ?? null, explanation: planned?.explanation ?? null,
        persistence, savedProposalCount: saved ? planned!.workflow.candidate!.schedule.blocks.length : null,
        reloadRequired: persistence !== 'not_attempted' || error === 'duplicate_request' || error === 'planning_in_progress',
        error, automaticRetryAllowed: false,
      });
      return Response.json(result, { status: httpStatus, headers });
    };
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers });
    if (request.method !== 'POST') return reply(405, 'method_not_allowed');
    const authorization = request.headers.get('authorization') ?? '';
    const token = /^Bearer (\S+)$/i.exec(authorization)?.[1];
    if (!token) return reply(401, 'authentication_required');

    try {
      if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
        return reply(400, 'invalid_request');
      }
      const reader = request.body?.getReader();
      if (!reader) return reply(400, 'invalid_request');
      const chunks: Uint8Array[] = [];
      let length = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          length += value.byteLength;
          if (length > 1024) { await reader.cancel(); return reply(400, 'invalid_request'); }
          chunks.push(value);
        }
      } catch { return reply(400, 'invalid_request'); }
      const bytes = new Uint8Array(length);
      let offset = 0;
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
      try { requestId = PlanningRequestSchema.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))).requestId; }
      catch { return reply(400, 'invalid_request'); }

      let student: PlanningUserClient;
      try { student = dependencies.createUserClient(authorization); }
      catch { return reply(503, 'invalid_configuration'); }
      let userId: string;
      try {
        const { data, error } = await student.auth.getUser(token);
        const identity = z.uuid().safeParse(data?.user?.id);
        if (error || !identity.success) return reply(401, 'authentication_required');
        userId = identity.data;
      } catch { return reply(503, 'authentication_unavailable'); }

      try {
        if (dependencies.getEnv?.('PLANNING_ENABLED') !== 'true') return reply(503, 'invalid_configuration');
      } catch { return reply(503, 'invalid_configuration'); }

      const instant = (dependencies.now ?? (() => new Date()))();
      const planningTime = IsoDateTimeSchema.parse(instant.toISOString());
      const milliseconds = Date.parse(planningTime);
      for (const [key, expires] of seen) if (expires <= milliseconds) seen.delete(key);
      if (active.has(userId)) return reply(409, 'planning_in_progress');
      const key = userId + ':' + requestId;
      if (seen.has(key)) return reply(409, 'duplicate_request');
      if (seen.size >= 1000) return reply(503, 'coordinator_full');
      seen.set(key, Infinity);
      active.add(userId); lockedUser = userId; lockedRequest = key;

      const records = await loadPlanningRecords(student, userId);
      let explanationMode: 'mock' | 'live';
      try {
        const configured = dependencies.getEnv?.('PLANNING_EXPLANATION_MODE');
        if (configured !== undefined && configured !== '' && configured !== 'mock' && configured !== 'live') throw new Error('Invalid mode');
        explanationMode = configured === 'live' ? 'live' : 'mock';
      } catch { return reply(503, 'invalid_configuration'); }
      let usageClient: UsageRpcClient;
      try { usageClient = dependencies.createUsageClient(); }
      catch { return reply(503, 'invalid_configuration'); }
      const result = await (dependencies.plan ?? planAndExplainSchedule)({
        ...structuredClone(records), authenticatedUserId: userId, now: planningTime,
        store: createUsageStore(usageClient), explanationMode,
        getEnv: name => dependencies.getEnv?.(name), fetch: dependencies.fetch,
      });
      try {
        planned = PlanningResultSchema.parse(result);
      } catch { return reply(503, 'invalid_planning_result'); }

      try { prepareProposalReplacement(planned, records, userId, planningTime); }
      catch (error) {
        if (error instanceof PlanningEndpointError) {
          if (error.code === 'invalid_planning_result') { planned = null; return reply(503, error.code); }
          const reason = planned.workflow.status === 'failed' ? planned.workflow.failure.reason : planned.explanation.failure?.reason;
          return reply(reason === 'budget_exceeded' ? 429 : error.httpStatus, error.code);
        }
        planned = null; return reply(503, 'invalid_planning_result');
      }
      // The RPC guards proposal IDs; this also detects changes to other inputs before the final write.
      let current;
      try { current = await loadPlanningRecords(student, userId); }
      catch (error) {
        if (error instanceof PlanningEndpointError && error.code !== 'database_unavailable') return reply(409, 'inputs_changed', 'conflict');
        return reply(503, 'database_unavailable');
      }
      if (JSON.stringify(current) !== JSON.stringify(records)) return reply(409, 'inputs_changed', 'conflict');
      const replacement = prepareProposalReplacement(planned, records, userId, planningTime);
      try {
        const { data, error } = await student.rpc('replace_proposals', replacement);
        if (error) {
          if (error.code === 'P0001' && error.message === 'schedule_changed') return reply(409, 'schedule_changed', 'conflict');
          if (/^(22|23)/.test(error.code) || ['42501', 'PGRST202'].includes(error.code)) return reply(503, 'persistence_rejected', 'rejected');
          return reply(503, 'persistence_unknown', 'unknown');
        }
        if (data !== null && data !== undefined) return reply(503, 'persistence_unknown', 'unknown');
        return reply(200, null, 'saved');
      } catch { return reply(503, 'persistence_unknown', 'unknown'); }
    } catch (error) {
      if (error instanceof PlanningEndpointError) {
        if (error.code === 'invalid_planning_result') planned = null;
        return reply(error.httpStatus, error.code);
      }
      const code = planned ? 'invalid_planning_result' : 'database_unavailable';
      planned = null;
      return reply(503, code);
    } finally {
      if (lockedUser && lockedRequest) {
        let expires = Infinity;
        try {
          const completedAt = (dependencies.now ?? (() => new Date()))().getTime();
          if (Number.isFinite(completedAt)) expires = completedAt + 10 * 60_000;
        } catch { /* Keep replay blocked if the coordination clock is unavailable. */ }
        seen.set(lockedRequest, expires);
        active.delete(lockedUser);
      }
    }
  };
}
