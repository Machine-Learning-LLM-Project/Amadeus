import { useFocusEffect } from 'expo-router';
import { useCallback, useMemo, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { clockLabel, entriesForDay, moveDay } from '@/components/day-agenda';
import { Action } from '@/components/record-list';
import { usePlanner } from '@/components/use-planner';
import { decideBlock, planSchedule } from '@/lib/planner';
import { useAuth } from '@/lib/auth';
import { planningEndpointEnabled } from '@/lib/planning-config';
import { createPlanningActions, type PlanningDisplay } from '@/lib/planning-actions';
import { plannerFingerprint } from '@/lib/planning-view';
import { PlanningNotes } from '@/components/planning-notes';

const dateHeading = new Intl.DateTimeFormat('en-US', {
  weekday: 'long', month: 'long', day: 'numeric', timeZone: 'UTC',
});
const weekdayName = new Intl.DateTimeFormat('en-US', { weekday: 'short', timeZone: 'UTC' });
const palette = {
  Class: { ink: '#245B55', paper: '#E9F2EF' },
  'Work session': { ink: '#354F83', paper: '#EDF1FA' },
  Commitment: { ink: '#7D532E', paper: '#F7EFE5' },
};

export default function ScheduleScreen() {
  const { session } = useAuth();
  return session ? <ScheduleForUser key={session.user.id} userId={session.user.id} /> : <View style={styles.content}><Text>Sign in to view your schedule.</Text></View>;
}

function ScheduleForUser({ userId }: { userId: string }) {
  const { data, error, refresh } = usePlanner();
  const [chosenDay, setDay] = useState<string | null>(null);
  const [display, setDisplay] = useState<PlanningDisplay>({ busy: null, message: '', saved: null });
  const actions = useMemo(() => createPlanningActions({ request: () => planSchedule(userId),
    reload: refresh, decide: decideBlock, publish: setDisplay }), [refresh, userId]);
  useFocusEffect(useCallback(() => {
    actions.focus();
    return () => actions.blur();
  }, [actions]));
  const { busy: saving } = display;
  const saved = data && display.saved?.fingerprint === plannerFingerprint(data) ? display.saved.response : null;
  const message = display.saved && !saved ? 'Your records have changed. Previous planning notes are no longer shown.' : display.message;

  if (!data) return <View style={styles.content}>
    <Text>{error ? 'Couldn’t load your schedule.' : 'Loading your schedule…'}</Text>
    {error && <Action title="Retry" onPress={refresh} />}
  </View>;
  const day = chosenDay ?? data.today;
  const selected = new Date(day + 'T12:00:00Z');
  const monday = moveDay(day, -((selected.getUTCDay() + 6) % 7));
  const entries = entriesForDay(day, data);

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      <Text style={styles.caption}>My schedule · {data.timezone}</Text>
      <Text accessibilityRole="header" style={styles.heading}>{dateHeading.format(selected)}</Text>
      <View style={styles.navigation}>
        <Pressable accessibilityRole="button" accessibilityLabel="Previous week"
          onPress={() => setDay(moveDay(day, -7))} style={styles.navButton}>
          <Text style={styles.navText}>‹ Week</Text>
        </Pressable>
        <Text style={styles.year}>{selected.getUTCFullYear()}</Text>
        <Pressable accessibilityRole="button" accessibilityLabel="Next week"
          onPress={() => setDay(moveDay(day, 7))} style={styles.navButton}>
          <Text style={styles.navText}>Week ›</Text>
        </Pressable>
      </View>
      <View style={styles.week}>
        {Array.from({ length: 7 }, (_, index) => {
          const value = moveDay(monday, index);
          const date = new Date(value + 'T12:00:00Z');
          const active = value === day;
          return (
            <Pressable key={value} accessibilityRole="button" accessibilityState={{ selected: active }}
              accessibilityLabel={dateHeading.format(date)} onPress={() => setDay(value)}
              style={[styles.day, active && styles.selected]}>
              <Text style={[styles.weekday, active && styles.white]}>{weekdayName.format(date)}</Text>
              <Text style={[styles.number, active && styles.white]}>{date.getUTCDate()}</Text>
            </Pressable>
          );
        })}
      </View>
      <View style={styles.plan}>
        <Action title={saving === 'plan' ? 'Planning…' : 'Plan my week'} disabled={saving !== null || !planningEndpointEnabled} onPress={() => actions.plan(data)} />
        <Action title="Refresh schedule" secondary disabled={saving !== null} onPress={() => { actions.invalidate(); void refresh(); }} />
      </View>
      <Text style={styles.detail}>{planningEndpointEnabled ? 'Planning: authenticated backend · controlled testing'
        : 'Planning is disabled until the backend is approved for testing. Your saved schedule and session decisions are available.'}</Text>
      <View style={styles.agenda}>
        {!!message && <Text accessibilityLiveRegion="polite" style={styles.detail}>{message}</Text>}
        {error && <Text style={styles.warning}>The schedule could not be refreshed. Previously loaded sessions are shown.</Text>}
        {saved && <PlanningNotes response={saved} data={data} />}
        {entries.map(entry => {
          const color = palette[entry.kind];
          return (
            <View key={entry.key} style={styles.row}>
              <View style={styles.hours}>
                <Text style={styles.start}>{clockLabel(entry.start)}</Text>
                <Text style={styles.end}>{clockLabel(entry.end)}</Text>
              </View>
              <View style={[styles.event, { backgroundColor: color.paper, borderLeftColor: color.ink }]}>
                <Text style={[styles.kind, { color: color.ink }]}>{entry.kind}</Text>
                <Text style={styles.title}>{entry.title}</Text>
                {entry.detail && <Text style={styles.detail}>{entry.detail}</Text>}
                {entry.proposalId && <View style={styles.actions}>
                  <Action title={saving === entry.proposalId ? 'Saving…' : 'Accept'} disabled={saving !== null}
                    onPress={() => actions.decide(entry.proposalId!, 'accepted')} />
                  <Action title="Reject" secondary disabled={saving !== null}
                    onPress={() => actions.decide(entry.proposalId!, 'rejected')} />
                </View>}
              </View>
            </View>
          );
        })}
        {entries.length === 0 && <Text style={styles.empty}>Nothing scheduled for this day.</Text>}
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#FAFBF8' },
  content: { width: '100%', maxWidth: 740, alignSelf: 'center', paddingHorizontal: 16,
    paddingTop: 28, paddingBottom: 36 },
  caption: { color: '#52665D', fontSize: 14, fontWeight: '600' },
  heading: { color: '#19392F', fontSize: 32, fontWeight: '700', marginTop: 5 },
  navigation: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginTop: 12 },
  navButton: { minHeight: 44, paddingHorizontal: 8, justifyContent: 'center' },
  navText: { color: '#255B48', fontSize: 15, fontWeight: '600' },
  year: { color: '#58655F', fontSize: 14 },
  week: { flexDirection: 'row', backgroundColor: '#EDF1EC', borderRadius: 14, padding: 3 },
  day: { flex: 1, alignItems: 'center', justifyContent: 'center', minHeight: 60, borderRadius: 11 },
  selected: { backgroundColor: '#245441' },
  weekday: { color: '#52605A', fontSize: 12 },
  number: { color: '#243D31', fontWeight: '700', fontSize: 18, marginTop: 3 },
  white: { color: '#FFFFFF' },
  plan: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 16, marginBottom: 8 },
  warning: { color: '#7D532E', fontSize: 14, lineHeight: 20 },
  agenda: { marginTop: 24, gap: 12 },
  row: { flexDirection: 'row', alignItems: 'flex-start', gap: 10 },
  hours: { minWidth: 72, paddingTop: 12, gap: 4 },
  start: { color: '#21372D', fontSize: 14, fontWeight: '700' },
  end: { color: '#57655F', fontSize: 13 },
  event: { flex: 1, borderRadius: 10, borderLeftWidth: 3, padding: 14, gap: 4 },
  kind: { fontSize: 12, fontWeight: '700' },
  title: { color: '#162D26', fontSize: 18, fontWeight: '600' },
  detail: { color: '#47564D', fontSize: 14, lineHeight: 20 },
  empty: { color: '#52605A', paddingVertical: 24, textAlign: 'center' },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 6 },
});
