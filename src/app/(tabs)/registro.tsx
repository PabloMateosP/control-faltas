import { useFocusEffect } from 'expo-router';
import { useSQLiteContext } from 'expo-sqlite';
import { useCallback, useState } from 'react';
import { Alert, Button, FlatList, StyleSheet, Switch, Text, TextInput, TouchableOpacity, View } from 'react-native';
import { addAbsence, deleteAbsence, loadActiveCourseBundle } from '../../db/repository';
import type { AbsenceRecord, ModuleItem } from '../../domain/types';

export default function RegistroScreen() {
  const db = useSQLiteContext();
  const [courseId, setCourseId] = useState(1);
  const [modules, setModules] = useState<ModuleItem[]>([]);
  const [absences, setAbsences] = useState<AbsenceRecord[]>([]);
  const [selectedModId, setSelectedModId] = useState<number | null>(null);
  const [date, setDate] = useState(new Date().toISOString().slice(0, 10));
  const [hours, setHours] = useState('1');
  const [justified, setJustified] = useState(false);
  const [note, setNote] = useState('');

  const load = useCallback(async () => {
    const bundle = await loadActiveCourseBundle(db);
    setCourseId(bundle.course.id);
    setModules(bundle.modules);
    setAbsences(bundle.absences);
    setSelectedModId((prev) =>
      prev !== null && bundle.modules.some((m) => m.id === prev)
        ? prev
        : (bundle.modules[0]?.id ?? null)
    );
  }, [db]);

  useFocusEffect(
    useCallback(() => {
      void load();
    }, [load])
  );

  const onSave = async () => {
    const parsedHours = Number(hours.replace(',', '.'));
    if (!selectedModId || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(parsedHours) || parsedHours <= 0) {
      Alert.alert('Datos inválidos', 'Revisa módulo, fecha (YYYY-MM-DD) y horas > 0.');
      return;
    }
    await addAbsence(db, {
      courseId,
      moduleId: selectedModId,
      date,
      hours: parsedHours,
      justified,
      note: note.trim(),
      source: 'MANUAL',
      externalKey: null,
    });
    setNote('');
    await load();
  };

  const modById = new Map(modules.map((m) => [m.id, m.code]));

  return (
    <View style={styles.container}>
      <View style={styles.form}>
        <Text style={styles.label}>Módulo</Text>
        <View style={styles.chipWrap}>
          {modules.map((m) => (
            <TouchableOpacity
              key={m.id}
              style={[styles.chip, selectedModId === m.id && styles.chipActive]}
              onPress={() => setSelectedModId(m.id)}
            >
              <Text style={{ color: selectedModId === m.id ? '#FFF' : '#111827', fontSize: 12 }}>
                {m.code}
              </Text>
            </TouchableOpacity>
          ))}
        </View>

        <View style={{ flexDirection: 'row', gap: 10 }}>
          <View style={{ flex: 2 }}>
            <Text style={styles.label}>Fecha (YYYY-MM-DD)</Text>
            <TextInput style={styles.input} value={date} onChangeText={setDate} />
          </View>
          <View style={{ flex: 1 }}>
            <Text style={styles.label}>Horas</Text>
            <TextInput style={styles.input} value={hours} onChangeText={setHours} keyboardType="decimal-pad" />
          </View>
        </View>

        <View style={styles.switchRow}>
          <Text>¿Falta justificada? (no resta cupo)</Text>
          <Switch value={justified} onValueChange={setJustified} />
        </View>

        <TextInput
          style={styles.input}
          placeholder="Motivo / justificante (opcional)"
          value={note}
          onChangeText={setNote}
        />
        <Button title="Añadir falta" onPress={() => void onSave()} />
      </View>

      <FlatList
        data={absences}
        keyExtractor={(a) => String(a.id)}
        renderItem={({ item }) => (
          <View style={styles.item}>
            <View style={{ flex: 1 }}>
              <Text style={{ fontWeight: '700' }}>
                {item.date} · {modById.get(item.moduleId) ?? '?'} · {item.hours}h
              </Text>
              <Text style={{ fontSize: 12, color: item.justified ? '#166534' : '#991B1B' }}>
                {item.justified ? 'Justificada' : 'Injustificada'} · {item.source}
                {item.note ? ` · ${item.note}` : ''}
              </Text>
            </View>
            <Button
              title="Borrar"
              color="#DC2626"
              onPress={() => {
                void deleteAbsence(db, item.id).then(load);
              }}
            />
          </View>
        )}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, padding: 14, backgroundColor: '#F3F4F6' },
  form: { backgroundColor: '#FFF', padding: 12, borderRadius: 12, marginBottom: 12, gap: 8 },
  label: { fontSize: 12, fontWeight: '600', color: '#374151' },
  chipWrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  chip: { paddingHorizontal: 10, paddingVertical: 6, borderRadius: 8, backgroundColor: '#E5E7EB' },
  chipActive: { backgroundColor: '#0F172A' },
  input: { borderWidth: 1, borderColor: '#D1D5DB', borderRadius: 8, padding: 8, backgroundColor: '#FFF' },
  switchRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  item: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#FFF',
    padding: 10,
    borderRadius: 10,
    marginBottom: 8,
  },
});