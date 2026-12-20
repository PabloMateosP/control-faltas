import { Ionicons } from '@expo/vector-icons';
import { useFocusEffect, useRouter } from 'expo-router';
import { useSQLiteContext } from 'expo-sqlite';
import { useCallback, useState } from 'react';
import { FlatList, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { loadActiveCourseBundle } from '../../db/repository';
import { calculateCourseSummary } from '../../domain/calculator';
import type { AbsenceStatus, CourseCalculationResult, CourseConfig } from '../../domain/types';

const STATUS_COLORS: Record<AbsenceStatus, { bg: string; text: string }> = {
  OK:      { bg: '#DCFCE7', text: '#166534' },
  AVISO:   { bg: '#FEF9C3', text: '#854D0E' },
  CRITICO: { bg: '#FFEDD5', text: '#9A3412' },
  FUERA:   { bg: '#FEE2E2', text: '#991B1B' },
};

export default function SummaryScreen() {
  const db = useSQLiteContext();
  const router = useRouter();
  const [course, setCourse] = useState<CourseConfig | null>(null);
  const [result, setResult] = useState<CourseCalculationResult | null>(null);

  const refresh = useCallback(async () => {
    const bundle = await loadActiveCourseBundle(db);
    const calc = calculateCourseSummary(
      bundle.course,
      bundle.modules,
      bundle.periods,
      bundle.slots,
      bundle.nonTeachingDays,
      bundle.absences
    );
    setCourse(bundle.course);
    setResult(calc);
  }, [db]);

  useFocusEffect(
    useCallback(() => {
      void refresh();
    }, [refresh])
  );

  if (!course || !result) {
    return (
      <View style={styles.center}>
        <Text>Cargando datos...</Text>
      </View>
    );
  }

  return (
    <View style={styles.container}>
      <View style={styles.headerCard}>
        <Text style={styles.title}>{course.name}</Text>
        <Text style={styles.subtitle}>
          Umbral: {Math.round(course.defaultThreshold * 100)}% ·{' '}
          {course.useFixedHours
            ? 'Horas manuales por módulo'
            : `${result.teachingDaysTotal} días lectivos (${course.startDate} → ${course.endDate})`}
        </Text>
        <View style={styles.kpiRow}>
          <Kpi label="Horas" value={`${result.totalCourseHours}h`} />
          <Kpi label="Cupo" value={`${result.totalQuotaHours}h`} />
          <Kpi label="Faltas" value={`${result.totalUnjustifiedHours}h`} />
          <Kpi label="Quedan" value={`${result.totalRemainingHours}h`} />
        </View>
      </View>

      <FlatList
        data={result.modules}
        keyExtractor={(item) => String(item.module.id)}
        contentContainerStyle={{ paddingBottom: 24, gap: 10 }}
        renderItem={({ item }) => {
          const palette = STATUS_COLORS[item.status];
          const progress = Math.min(item.consumedOfQuotaPct, 100);
          return (
            <TouchableOpacity
              style={styles.card}
              activeOpacity={0.75}
              onPress={() =>
                router.push({
                  pathname: '/modulo/[id]',
                  params: { id: String(item.module.id) },
                })
              }
            >
              <View style={styles.cardTop}>
                <View style={{ flex: 1 }}>
                  <Text style={styles.modCode}>
                    {item.module.code} · {item.totalHours}h (cupo {item.quotaHours}h al{' '}
                    {Math.round(item.threshold * 100)}%)
                  </Text>
                  <Text style={styles.modName}>{item.module.fullName}</Text>
                </View>
                <View style={[styles.badge, { backgroundColor: palette.bg }]}>
                  <Text style={[styles.badgeText, { color: palette.text }]}>{item.status}</Text>
                </View>
                <Ionicons name="chevron-forward" size={18} color="#9CA3AF" />
              </View>

              <View style={styles.barTrack}>
                <View
                  style={[
                    styles.barFill,
                    { width: `${progress}%`, backgroundColor: palette.text },
                  ]}
                />
              </View>

              <Text style={styles.metrics}>
                Injustificadas: {item.unjustifiedHours}h · Justificadas: {item.justifiedHours}h · Restantes:{' '}
                <Text
                  style={{
                    color: item.remainingHours < 0 ? '#991B1B' : '#111827',
                    fontWeight: '700',
                  }}
                >
                  {item.remainingHours}h
                </Text>{' '}
                · {item.consumedOfTotalPct}% total ({item.consumedOfQuotaPct}% del cupo)
              </Text>
            </TouchableOpacity>
          );
        }}
      />
    </View>
  );
}

function Kpi({ label, value }: { label: string; value: string }) {
  return (
    <View style={{ alignItems: 'center', flex: 1 }}>
      <Text style={{ fontSize: 12, color: '#CBD5E1' }}>{label}</Text>
      <Text style={{ fontSize: 16, fontWeight: '700', color: '#FFFFFF' }}>{value}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  center: { flex: 1, justifyContent: 'center', alignItems: 'center' },
  container: { flex: 1, backgroundColor: '#F3F4F6', padding: 14 },
  headerCard: { backgroundColor: '#0F172A', borderRadius: 14, padding: 14, marginBottom: 12 },
  title: { color: '#FFFFFF', fontSize: 16, fontWeight: '700' },
  subtitle: { color: '#94A3B8', fontSize: 12, marginTop: 4 },
  kpiRow: { flexDirection: 'row', marginTop: 12 },
  card: { backgroundColor: '#FFFFFF', borderRadius: 12, padding: 12, elevation: 1 },
  cardTop: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  modCode: { fontSize: 13, fontWeight: '700', color: '#111827' },
  modName: { fontSize: 12, color: '#6B7280', marginTop: 2 },
  badge: { paddingHorizontal: 10, paddingVertical: 4, borderRadius: 999 },
  badgeText: { fontSize: 11, fontWeight: '700' },
  barTrack: { height: 7, backgroundColor: '#E5E7EB', borderRadius: 99, marginVertical: 10, overflow: 'hidden' },
  barFill: { height: '100%', borderRadius: 99 },
  metrics: { fontSize: 12, color: '#374151' },
});