import { useFocusEffect } from 'expo-router';
import { useCallback, useRef, useState } from 'react';
import { readPlanner, type Planner } from '@/lib/planner';
import { useAuth } from '@/lib/auth';

export function usePlanner() {
  const { session } = useAuth();
  const userId = session?.user.id;
  const [snapshot, setSnapshot] = useState<{ userId: string; data: Planner } | null>(null);
  const [error, setError] = useState(false);
  const request = useRef(0);
  const refresh = useCallback(async () => {
    const current = ++request.current;
    setError(false);
    if (!userId) return null;
    try {
      const result = await readPlanner(userId);
      if (current !== request.current) return null;
      setSnapshot({ userId, data: result });
      return result;
    } catch {
      if (current === request.current) setError(true);
      return null;
    }
  }, [userId]);
  useFocusEffect(useCallback(() => {
    void refresh();
    return () => { request.current++; setSnapshot(null); };
  }, [refresh]));
  const data = snapshot?.userId === userId ? snapshot?.data ?? null : null;
  return { data, error, refresh };
}
