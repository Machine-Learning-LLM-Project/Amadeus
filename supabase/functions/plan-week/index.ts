import { createClient } from '@supabase/supabase-js';

import type { Database } from '../../../shared/database.types.ts';
import { createPlanningHandler } from '../_shared/planning-handler.ts';
import { GuardrailError } from '../_shared/guardrails.ts';

const options = { auth: { persistSession: false, autoRefreshToken: false } };

Deno.serve(createPlanningHandler({
  createUserClient(authorization) {
    return createClient<Database>(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_ANON_KEY')!, {
      ...options, global: { headers: { Authorization: authorization } },
    });
  },
  createUsageClient() {
    const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, options);
    return { rpc(name, args) {
      if (name !== 'reserve_llm_usage' && name !== 'finish_llm_usage') throw new GuardrailError('usage_store_unavailable');
      return admin.rpc(name, args);
    } };
  },
  getEnv: name => Deno.env.get(name),
}));
