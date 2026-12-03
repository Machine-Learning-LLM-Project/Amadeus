import type { PlanningEndpointResponse } from '../../shared/schemas/planning-endpoint.ts';
import type { Planner } from './planner.ts';
import type { PlanningReply } from './planning-client.ts';
import { matchesSavedPlan, plannerFingerprint, plannerInputFingerprint, planningMessage } from './planning-view.ts';

export type PlanningDisplay = {
  busy: string | null;
  message: string;
  saved: { response: PlanningEndpointResponse; fingerprint: string } | null;
};
const empty: PlanningDisplay = { busy: null, message: '', saved: null };

export function createPlanningActions(dependencies: {
  request: () => Promise<PlanningReply>;
  reload: () => Promise<Planner | null>;
  decide: (id: string, status: 'accepted' | 'rejected') => Promise<boolean>;
  publish: (state: PlanningDisplay) => void;
}) {
  let active = false;
  let visible = true;
  let revision = 0;
  let state = empty;
  const publish = (next: PlanningDisplay) => { state = next; dependencies.publish(next); };
  const reload = async () => { try { return await dependencies.reload(); } catch { return null; } };
  return {
    focus() { visible = true; publish({ ...empty, busy: active ? state.busy : null }); },
    blur() { visible = false; publish({ ...empty, busy: active ? state.busy : null }); },
    invalidate() { revision++; publish({ ...empty, busy: active ? state.busy : null }); },
    async plan(snapshot: Planner | null) {
      if (active) return;
      active = true;
      const current = revision;
      const inputFingerprint = snapshot ? plannerInputFingerprint(snapshot) : null;
      publish({ busy: 'plan', message: 'Estimating and checking your week…', saved: null });
      try {
        let reply: PlanningReply;
        try { reply = await dependencies.request(); } catch { reply = { kind: 'unavailable' }; }
        if (current !== revision || !visible) return;
        const response = reply.kind === 'response' ? reply.response : null;
        let message = response ? planningMessage(response) : reply.kind === 'disabled'
          ? 'Weekly planning is disabled until the backend is approved for testing.' : reply.kind === 'authentication'
          ? 'Sign in again to plan your week.' : reply.kind === 'busy'
            ? 'A planning request is still running. Refresh your schedule before planning again.'
            : 'The planning outcome could not be confirmed. Check your schedule before starting another plan.';
        const shouldReload = response ? response.reloadRequired : !['authentication', 'disabled'].includes(reply.kind);
        const data = shouldReload ? await reload() : null;
        if (current !== revision || !visible) return;
        let saved: PlanningDisplay['saved'] = null;
        if (shouldReload && !data) message += response?.status === 'saved'
          ? ' The save was acknowledged, but the schedule could not be refreshed. Use Refresh schedule; do not replan to recover.'
          : ' The schedule could not be refreshed. Use Refresh schedule to check it.';
        if (response?.status === 'saved' && data) {
          if (inputFingerprint === plannerInputFingerprint(data) && matchesSavedPlan(response, data)) {
            saved = { response, fingerprint: plannerFingerprint(data) };
          }
          else message += ' The saved schedule has since changed; its explanation is no longer shown.';
        }
        publish({ busy: 'plan', message, saved });
      } finally {
        active = false;
        publish({ ...state, busy: null });
      }
    },
    async decide(id: string, status: 'accepted' | 'rejected') {
      if (active) return;
      active = true;
      const current = revision;
      publish({ busy: id, message: '', saved: null });
      let message: string;
      try {
        const changed = await dependencies.decide(id, status);
        message = changed ? (status === 'accepted' ? 'Session accepted.' : 'Session rejected.')
          : 'This suggestion has already changed. Review the refreshed schedule.';
      } catch { message = 'The decision could not be confirmed. Check the refreshed schedule before trying again.'; }
      if (current !== revision || !visible) { active = false; publish({ ...empty }); return; }
      const data = await reload();
      active = false;
      if (current === revision && visible) publish({ busy: null, message: message + (data ? '' : ' The schedule could not be refreshed.'), saved: null });
      else publish({ ...empty });
    },
  };
}
