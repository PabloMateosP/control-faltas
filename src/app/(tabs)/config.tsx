import { useFocusEffect } from 'expo-router';
import { useSQLiteContext } from 'expo-sqlite';
import { useCallback, useState } from 'react';
import { Alert, Button, ScrollView, StyleSheet, Switch, Text, TextInput, View } from 'react-native';
import {
  addNonTeachingDay,
  loadActiveCourseBundle,
  removeNonTeachingDay,
  updateCourseSettings,
  updateModuleConfig,
} from '../../db/repository';
import type { ModuleItem, NonTeachingDay } from '../../domain/types';

export default function ConfigScreen() {
  const db = useSQLiteContext();
  const [courseId, setCourseId] = useState(1);
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [thresholdPct, setThresholdPct] = useState('20');
  const [useFixedHours, setUseFixedHours] = useState(false);
  const [modules, setModules] = useState<ModuleItem[]>([]);
  const [holidays, setHolidays] = useState<NonTeachingDay[]>([]);
  const [newHolidayDate, setNewHolidayDate] = useState('');
  const [newHolidayReason, setNewHolidayReason] = useState('');
  const [fixedDrafts, setFixedDrafts] = useState<Record<number, string>>({});
  const [pctDrafts, setPctDrafts] = useState<Record<number, string>>({});

  const load = useCallback(async () => {
    const b = await loadActiveCourseBundle(db);
    setCourseId(b.course.id);
    setStartDate(b.course.startDate);
    setEndDate(b.course.endDate);
    setThresholdPct(String(Math.round(b.course.defaultThreshold * 1000) / 10));
    setUseFixedHours(b.course.useFixedHours);
    setModules(b.modules);
    setHolidays(b.nonTeachingDays);

    const f: Record<number, string> = {};
    const p: Record<number, string> = {};
    for (const m of b.modules) {
      f[m.id] = String(m.fixedHours);
      p[m.id] = m.thresholdOverride !== null ? String(Math.round(m.thresholdOverride * 1000) / 10) : '';
    }
    setFixedDrafts(f);
    setPctDrafts(p);
  }, [db]);

  useFocusEffect(
    useCallback(() => {
      void load();
    }, [load])
  );

  const saveGeneral = async () => {
    const pct = Number(thresholdPct.replace(',', '.'));
    if (!Number.isFinite(pct) || pct <= 0 || pct >= 100) {
      Alert.alert('Porcentaje inválido', 'Introduce un número entre 1 y 99 (ej. 20 o 15).');
      return;
    }
    await updateCourseSettings(db, courseId, {
      startDate: startDate.trim(),
      endDate: endDate.trim(),
      defaultThreshold: pct / 100,
      useFixedHours,
    });
    Alert.alert('Guardado', 'Parámetros del curso actualizados.');
  };

  const saveModuleRow = async (m: ModuleItem) => {
    const fixed = Number((fixedDrafts[m.id] ?? '0').replace(',', '.'));
    const rawPct = (pctDrafts[m.id] ?? '').trim();
    const override = rawPct === '' ? null : Number(rawPct.replace(',', '.')) / 100;
    if (!Number.isFinite(fixed) || fixed < 0) return;
    if (override !== null && (!Number.isFinite(override) || override <= 0 || override >= 1)) return;
    await updateModuleConfig(db, m.id, fixed, override);
    await load();
    Alert.alert('Módulo actualizado', `${m.code} guardado.`);
  };

  return (
    <ScrollView style={styles.container} contentContainerStyle={{ paddingBottom: 40, gap: 14 }}>
      <View style={styles.card}>
        <Text style={styles.h2}>Criterio general del curso</Text>
        <Text style={styles.label}>Umbral global de faltas (%)</Text>
        <TextInput style={styles.input} value={thresholdPct} onChangeText={setThresholdPct} keyboardType="decimal-pad" />
        <Text style={styles.label}>Inicio (YYYY-MM-DD)</Text>
        <TextInput style={styles.input} value={startDate} onChangeText={setStartDate} />
        <Text style={styles.label}>Fin antes de FCT (YYYY-MM-DD)</Text>
        <TextInput style={styles.input} value={endDate} onChangeText={setEndDate} />
        <View style={styles.switchRow}>
          <Text style={{ flex: 1 }}>Usar horas fijas manuales en vez del horario</Text>
          <Switch value={useFixedHours} onValueChange={setUseFixedHours} />
        </View>
        <Button title="Guardar configuración" onPress={() => void saveGeneral()} />
      </View>

      <View style={styles.card}>
        <Text style={styles.h2}>Horas y umbral por módulo (opcional)</Text>
        {modules.map((m) => (
          <View key={m.id} style={styles.modRow}>
            <Text style={{ fontWeight: '700', width: 58 }}>{m.code}</Text>
            <TextInput
              style={[styles.input, { flex: 1 }]}
              placeholder="Horas"
              value={fixedDrafts[m.id] ?? ''}
              onChangeText={(v) => setFixedDrafts((prev) => ({ ...prev, [m.id]: v }))}
              keyboardType="decimal-pad"
            />
            <TextInput
              style={[styles.input, { flex: 1 }]}
              placeholder="% global"
              value={pctDrafts[m.id] ?? ''}
              onChangeText={(v) => setPctDrafts((prev) => ({ ...prev, [m.id]: v }))}
              keyboardType="decimal-pad"
            />
            <Button title="OK" onPress={() => void saveModuleRow(m)} />
          </View>
        ))}
      </View>

      <View style={styles.card}>
        <Text style={styles.h2}>Días no lectivos / libre disposición</Text>
        <View style={{ flexDirection: 'row', gap: 6 }}>
          <TextInput
            style={[styles.input, { flex: 1 }]}
            placeholder="YYYY-MM-DD"
            value={newHolidayDate}
            onChangeText={setNewHolidayDate}
          />
          <TextInput
            style={[styles.input, { flex: 1.5 }]}
            placeholder="Motivo"
            value={newHolidayReason}
            onChangeText={setNewHolidayReason}
          />
        </View>
        <Button
          title="Añadir día no lectivo"
          onPress={() => {
            if (!/^\d{4}-\d{2}-\d{2}$/.test(newHolidayDate)) return;
            void addNonTeachingDay(db, newHolidayDate, newHolidayReason || 'No lectivo').then(() => {
              setNewHolidayDate('');
              setNewHolidayReason('');
              return load();
            });
          }}
        />
        {holidays.map((h) => (
          <View key={h.date} style={styles.holRow}>
            <Text style={{ flex: 1, fontSize: 12 }}>
              {h.date} — {h.reason}
            </Text>
            <Button
              title="×"
              color="#DC2626"
              onPress={() => {
                void removeNonTeachingDay(db, h.date).then(load);
              }}
            />
          </View>
        ))}
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#F3F4F6', padding: 14 },
  card: { backgroundColor: '#FFF', borderRadius: 12, padding: 12, gap: 8 },
  h2: { fontSize: 15, fontWeight: '700', color: '#0F172A' },
  label: { fontSize: 12, color: '#4B5563' },
  input: { borderWidth: 1, borderColor: '#D1D5DB', borderRadius: 8, padding: 7, backgroundColor: '#FFF' },
  switchRow: { flexDirection: 'row', alignItems: 'center', marginVertical: 4 },
  modRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  holRow: { flexDirection: 'row', alignItems: 'center', paddingTop: 4 },
});