import { Ionicons } from '@expo/vector-icons';
import { Stack, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { useSQLiteContext } from 'expo-sqlite';
import { useCallback, useState } from 'react';
import {
  Alert,
  FlatList,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import {
  deleteAbsence,
  loadActiveCourseBundle,
  updateAbsenceJustified,
} from '../../db/repository';
import { calculateCourseSummary } from '../../domain/calculator';
import type { AbsenceRecord, AbsenceSource, AbsenceStatus, ModuleSummary } from '../../domain/types';

type FilterMode = 'ALL' | 'UNJUSTIFIED' | 'JUSTIFIED';

const STATUS_COLORS: Record<AbsenceStatus, { bg: string; text: string }> = {
  OK:      { bg: '#DCFCE7', text: '#166534' },
  AVISO:   { bg: '#FEF9C3', text: '#854D0E' },
  CRITICO: { bg: '#FFEDD5', text: '#9A3412' },
  FUERA:   { bg: '#FEE2E2', text: '#991B1B' },
};

const SOURCE_LABELS: Record<AbsenceSource, string> = {
  MANUAL: 'Manual',
  PASEN_WEBVIEW: 'iPasen / Séneca',
  CSV: 'CSV',
};

export default function ModuleDetailScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const moduleId = Number(id);
  const db = useSQLiteContext();

  const [summary, setSummary] = useState<ModuleSummary | null>(null);
  const [absences, setAbsences] = useState<AbsenceRecord[]>([]);
  const [filter, setFilter] = useState<FilterMode>('ALL');

  const load = useCallback(async () => {
    if (!Number.isFinite(moduleId)) return;
    const bundle = await loadActiveCourseBundle(db);
    const calc = calculateCourseSummary(
      bundle.course,
      bundle.modules,
      bundle.periods,
      bundle.slots,
      bundle.nonTeachingDays,
      bundle.absences
    );
    setSummary(calc.modules.find((m) => m.module.id === moduleId) ?? null);
    setAbsences(bundle.absences.filter((a) => a.moduleId === moduleId));
  }, [db, moduleId]);

  useFocusEffect(
    useCallback(() => {
      void load();
    }, [load])
  );

  const confirmDelete = (item: AbsenceRecord) => {
    Alert.alert(
      'Eliminar falta',
      `¿Quieres borrar la falta del ${item.date} (${item.hours}h)?`,
      [
        { text: 'Cancelar', style: 'cancel' },
        {
          text: 'Borrar',
          style: 'destructive',
          onPress: () => {
            void deleteAbsence(db, item.id).then(load);
          },
        },
      ]
    );
  };

  const handleToggleJustified = async (item: AbsenceRecord) => {
    await updateAbsenceJustified(db, item.id, !item.justified);
    await load();
  };

  const unjustifiedCount = absences.filter((a) => !a.justified).length;
  const justifiedCount = absences.filter((a) => a.justified).length;

  const filtered = absences.filter((a) => {
    if (filter === 'UNJUSTIFIED') return !a.justified;
    if (filter === 'JUSTIFIED') return a.justified;
    return true;
  });

  if (!summary) {
    return (
      <View style={styles.center}>
        <Stack.Screen options={{ title: 'Detalle del módulo' }} />
        <Text style={{ color: '#4B5563' }}>Cargando datos del módulo...</Text>
      </View>
    );
  }

  const palette = STATUS_COLORS[summary.status];
  const progress = Math.min(summary.consumedOfQuotaPct, 100);

  return (
    <View style={styles.container}>
      <Stack.Screen options={{ title: `${summary.module.code} · Faltas` }} />

      <View style={styles.headerCard}>
        <View style={styles.headerTop}>
          <View style={{ flex: 1 }}>
            <Text style={styles.headerCode}>
              {summary.module.code} · {summary.totalHours}h (umbral {Math.round(summary.threshold * 100)}%)
            </Text>
            <Text style={styles.headerName}>{summary.module.fullName}</Text>
          </View>
          <View style={[styles.badge, { backgroundColor: palette.bg }]}>
            <Text style={[styles.badgeText, { color: palette.text }]}>{summary.status}</Text>
          </View>
        </View>

        <View style={styles.barTrack}>
          <View style={[styles.barFill, { width: `${progress}%`, backgroundColor: palette.text }]} />
        </View>

        <View style={styles.kpiRow}>
          <Kpi label="Cupo" value={`${summary.quotaHours}h`} />
          <Kpi label="Injustif." value={`${summary.unjustifiedHours}h`} />
          <Kpi label="Justif." value={`${summary.justifiedHours}h`} />
          <Kpi
            label="Restantes"
            value={`${summary.remainingHours}h`}
            danger={summary.remainingHours < 0}
          />
        </View>
      </View>

      <View style={styles.filterRow}>
        <FilterChip
          label={`Todas (${absences.length})`}
          active={filter === 'ALL'}
          onPress={() => setFilter('ALL')}
        />
        <FilterChip
          label={`Injustif. (${unjustifiedCount})`}
          active={filter === 'UNJUSTIFIED'}
          onPress={() => setFilter('UNJUSTIFIED')}
        />
        <FilterChip
          label={`Justif. (${justifiedCount})`}
          active={filter === 'JUSTIFIED'}
          onPress={() => setFilter('JUSTIFIED')}
        />
      </View>

      <FlatList
        data={filtered}
        keyExtractor={(item) => String(item.id)}
        contentContainerStyle={{ paddingBottom: 28, gap: 10 }}
        ListEmptyComponent={
          <View style={styles.emptyBox}>
            <Ionicons name="checkmark-circle-outline" size={36} color="#9CA3AF" />
            <Text style={styles.emptyText}>
              No hay faltas registradas en esta vista.
            </Text>
          </View>
        }
        renderItem={({ item }) => (
          <View style={styles.absenceCard}>
            <View style={styles.absenceTop}>
              <Text style={styles.absenceDate}>
                {item.date} · {item.hours}h
              </Text>
              <View
                style={[
                  styles.statusPill,
                  { backgroundColor: item.justified ? '#DCFCE7' : '#FEE2E2' },
                ]}
              >
                <Text
                  style={{
                    fontSize: 11,
                    fontWeight: '700',
                    color: item.justified ? '#166534' : '#991B1B',
                  }}
                >
                  {item.justified ? 'JUSTIFICADA' : 'INJUSTIFICADA'}
                </Text>
              </View>
            </View>

            <Text style={styles.metaText}>
              Origen: {SOURCE_LABELS[item.source]}
            </Text>
            <Text style={styles.noteText}>
              {item.note ? item.note : 'Sin motivo o justificante registrado'}
            </Text>

            <View style={styles.actionsRow}>
              <TouchableOpacity
                style={styles.actionBtn}
                onPress={() => void handleToggleJustified(item)}
              >
                <Ionicons name="swap-horizontal-outline" size={16} color="#0F172A" />
                <Text style={styles.actionText}>
                  {item.justified ? 'Marcar injustificada' : 'Marcar justificada'}
                </Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[styles.actionBtn, styles.deleteBtn]}
                onPress={() => confirmDelete(item)}
              >
                <Ionicons name="trash-outline" size={16} color="#B91C1C" />
                <Text style={[styles.actionText, { color: '#B91C1C' }]}>Borrar</Text>
              </TouchableOpacity>
            </View>
          </View>
        )}
      />
    </View>
  );
}

function Kpi({ label, value, danger }: { label: string; value: string; danger?: boolean }) {
  return (
    <View style={{ alignItems: 'center', flex: 1 }}>
      <Text style={{ fontSize: 11, color: '#CBD5E1' }}>{label}</Text>
      <Text style={{ fontSize: 15, fontWeight: '700', color: danger ? '#FCA5A5' : '#FFFFFF' }}>
        {value}
      </Text>
    </View>
  );
}

function FilterChip({
  label,
  active,
  onPress,
}: {
  label: string;
  active: boolean;
  onPress: () => void;
}) {
  return (
    <TouchableOpacity
      onPress={onPress}
      style={[styles.chip, active && styles.chipActive]}
    >
      <Text style={[styles.chipText, active && { color: '#FFFFFF' }]}>{label}</Text>
    </TouchableOpacity>
  );
}

const styles = StyleSheet.create({
  center: { flex: 1, justifyContent: 'center', alignItems: 'center' },
  container: { flex: 1, backgroundColor: '#F3F4F6', padding: 14 },
  headerCard: { backgroundColor: '#0F172A', borderRadius: 14, padding: 14, marginBottom: 12 },
  headerTop: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  headerCode: { color: '#FFFFFF', fontSize: 15, fontWeight: '700' },
  headerName: { color: '#94A3B8', fontSize: 12, marginTop: 2 },
  badge: { paddingHorizontal: 10, paddingVertical: 4, borderRadius: 999 },
  badgeText: { fontSize: 11, fontWeight: '700' },
  barTrack: { height: 7, backgroundColor: '#334155', borderRadius: 99, marginVertical: 12, overflow: 'hidden' },
  barFill: { height: '100%', borderRadius: 99 },
  kpiRow: { flexDirection: 'row' },
  filterRow: { flexDirection: 'row', gap: 8, marginBottom: 12 },
  chip: {
    flex: 1,
    paddingVertical: 8,
    borderRadius: 10,
    backgroundColor: '#E5E7EB',
    alignItems: 'center',
  },
  chipActive: { backgroundColor: '#0F172A' },
  chipText: { fontSize: 12, fontWeight: '600', color: '#374151' },
  absenceCard: { backgroundColor: '#FFFFFF', borderRadius: 12, padding: 12, gap: 6 },
  absenceTop: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  absenceDate: { fontSize: 14, fontWeight: '700', color: '#111827' },
  statusPill: { paddingHorizontal: 8, paddingVertical: 3, borderRadius: 999 },
  metaText: { fontSize: 12, color: '#6B7280' },
  noteText: { fontSize: 13, color: '#374151', lineHeight: 18 },
  actionsRow: { flexDirection: 'row', gap: 8, marginTop: 6 },
  actionBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 5,
    paddingVertical: 7,
    borderRadius: 8,
    backgroundColor: '#F1F5F9',
  },
  deleteBtn: { backgroundColor: '#FEE2E2', flex: 0.45 },
  actionText: { fontSize: 12, fontWeight: '600', color: '#0F172A' },
  emptyBox: {
    backgroundColor: '#FFFFFF',
    borderRadius: 12,
    padding: 28,
    alignItems: 'center',
    gap: 8,
  },
  emptyText: { fontSize: 13, color: '#6B7280', textAlign: 'center' },
});