import { Ionicons } from '@expo/vector-icons';
import { useFocusEffect } from 'expo-router';
import { useSQLiteContext } from 'expo-sqlite';
import { useCallback, useState } from 'react';
import {
  Alert,
  Button,
  KeyboardAvoidingView,
  Modal,
  Platform,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import {
  addModule,
  addNonTeachingDay,
  deleteAllModules,
  deleteModule,
  loadActiveCourseBundle,
  removeNonTeachingDay,
  updateCourseSettings,
  updateModuleDetails,
} from '../../db/repository';
import { calculateCourseSummary } from '../../domain/calculator';
import type { CourseConfig, ModuleItem, NonTeachingDay } from '../../domain/types';

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function formatPct(decimal: number): string {
  return String(Math.round(decimal * 1000) / 10);
}

export default function ConfigScreen() {
  const db = useSQLiteContext();

  const [courseId, setCourseId] = useState(1);
  const [savedCourse, setSavedCourse] = useState<CourseConfig | null>(null);
  const [courseName, setCourseName] = useState('');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [thresholdPct, setThresholdPct] = useState('20');
  const [useFixedHours, setUseFixedHours] = useState(false);

  const [modules, setModules] = useState<ModuleItem[]>([]);
  const [scheduledHoursByMod, setScheduledHoursByMod] = useState<Record<number, number>>({});
  const [absenceCountByMod, setAbsenceCountByMod] = useState<Record<number, number>>({});

  const [holidays, setHolidays] = useState<NonTeachingDay[]>([]);
  const [newHolidayDate, setNewHolidayDate] = useState('');
  const [newHolidayReason, setNewHolidayReason] = useState('');

  // Estado del modal de alta / edición de asignaturas
  const [modalVisible, setModalVisible] = useState(false);
  const [editingModuleId, setEditingModuleId] = useState<number | null>(null);
  const [codeDraft, setCodeDraft] = useState('');
  const [nameDraft, setNameDraft] = useState('');
  const [hoursDraft, setHoursDraft] = useState('');
  const [pctDraft, setPctDraft] = useState('');
  const [aliasesDraft, setAliasesDraft] = useState('');
  const [savingModule, setSavingModule] = useState(false);

  const load = useCallback(async () => {
    const b = await loadActiveCourseBundle(db);
    setCourseId(b.course.id);
    setSavedCourse(b.course);
    setCourseName(b.course.name);
    setStartDate(b.course.startDate);
    setEndDate(b.course.endDate);
    setThresholdPct(formatPct(b.course.defaultThreshold));
    setUseFixedHours(b.course.useFixedHours);
    setModules(b.modules);
    setHolidays(b.nonTeachingDays);

    const calcSchedule = calculateCourseSummary(
      { ...b.course, useFixedHours: false },
      b.modules,
      b.periods,
      b.slots,
      b.nonTeachingDays,
      b.absences
    );
    const schedHours: Record<number, number> = {};
    for (const item of calcSchedule.modules) {
      schedHours[item.module.id] = item.totalHours;
    }
    setScheduledHoursByMod(schedHours);

    const absCounts: Record<number, number> = {};
    for (const a of b.absences) {
      absCounts[a.moduleId] = (absCounts[a.moduleId] ?? 0) + 1;
    }
    setAbsenceCountByMod(absCounts);
  }, [db]);

  useFocusEffect(
    useCallback(() => {
      void load();
    }, [load])
  );

  const saveGeneral = async () => {
    const cleanName = courseName.trim();
    const cleanStart = startDate.trim();
    const cleanEnd = endDate.trim();
    const pct = Number(thresholdPct.replace(',', '.'));

    if (!cleanName) {
      Alert.alert('Nombre requerido', 'Introduce un nombre para el curso o carrera.');
      return;
    }
    if (!Number.isFinite(pct) || pct <= 0 || pct >= 100) {
      Alert.alert('Porcentaje inválido', 'Introduce un número entre 1 y 99 (ej. 20 o 15).');
      return;
    }
    if (!ISO_DATE_RE.test(cleanStart) || !ISO_DATE_RE.test(cleanEnd)) {
      Alert.alert('Fecha inválida', 'Usa el formato YYYY-MM-DD (ej. 2026-09-15).');
      return;
    }
    if (cleanStart > cleanEnd) {
      Alert.alert('Rango inválido', 'La fecha de inicio no puede ser posterior a la de fin.');
      return;
    }

    await updateCourseSettings(db, courseId, {
      name: cleanName,
      startDate: cleanStart,
      endDate: cleanEnd,
      defaultThreshold: pct / 100,
      useFixedHours,
    });
    await load();
    Alert.alert('Guardado', 'Parámetros del curso actualizados.');
  };

  const openCreateModal = () => {
    setEditingModuleId(null);
    setCodeDraft('');
    setNameDraft('');
    setHoursDraft('');
    setPctDraft('');
    setAliasesDraft('');
    setModalVisible(true);
  };

  const openEditModal = (m: ModuleItem) => {
    setEditingModuleId(m.id);
    setCodeDraft(m.code);
    setNameDraft(m.fullName);
    setHoursDraft(String(m.fixedHours));
    setPctDraft(m.thresholdOverride !== null ? formatPct(m.thresholdOverride) : '');
    setAliasesDraft(m.aliases ? m.aliases.replace(/\|/g, ', ') : '');
    setModalVisible(true);
  };

  const closeModal = () => {
    if (savingModule) return;
    setModalVisible(false);
  };

  const enableFixedHoursMode = async () => {
    if (!savedCourse) return;
    await updateCourseSettings(db, courseId, {
      name: savedCourse.name,
      startDate: savedCourse.startDate,
      endDate: savedCourse.endDate,
      defaultThreshold: savedCourse.defaultThreshold,
      useFixedHours: true,
    });
    await load();
  };

  const handleSaveModule = async () => {
    const cleanCode = codeDraft.trim().toUpperCase();
    const cleanName = nameDraft.trim();
    const rawHours = hoursDraft.trim();
    const fixedHours = rawHours === '' ? 0 : Number(rawHours.replace(',', '.'));
    const rawPct = pctDraft.trim();
    const thresholdOverride = rawPct === '' ? null : Number(rawPct.replace(',', '.')) / 100;
    const normalizedAliases = aliasesDraft
      .split(/[,|]/)
      .map((s) => s.trim())
      .filter(Boolean)
      .join('|');

    if (!cleanCode || !cleanName) {
      Alert.alert('Faltan datos', 'El código y el nombre completo son obligatorios.');
      return;
    }
    if (!Number.isFinite(fixedHours) || fixedHours < 0) {
      Alert.alert('Horas inválidas', 'Introduce un número igual o mayor que 0.');
      return;
    }
    if (
      thresholdOverride !== null &&
      (!Number.isFinite(thresholdOverride) || thresholdOverride <= 0 || thresholdOverride >= 1)
    ) {
      Alert.alert('Umbral inválido', 'El porcentaje propio debe estar entre 1 y 99.');
      return;
    }

    const duplicate = modules.some(
      (m) => m.id !== editingModuleId && m.code.toUpperCase() === cleanCode
    );
    if (duplicate) {
      Alert.alert('Código duplicado', `Ya existe una asignatura con el código ${cleanCode}.`);
      return;
    }

    const wasCreating = editingModuleId === null;
    setSavingModule(true);
    try {
      if (editingModuleId === null) {
        await addModule(db, {
          courseId,
          code: cleanCode,
          fullName: cleanName,
          aliases: normalizedAliases,
          fixedHours,
          thresholdOverride,
        });
      } else {
        await updateModuleDetails(db, {
          id: editingModuleId,
          code: cleanCode,
          fullName: cleanName,
          aliases: normalizedAliases,
          fixedHours,
          thresholdOverride,
        });
      }

      setModalVisible(false);
      await load();

      if (wasCreating && !savedCourse?.useFixedHours) {
        Alert.alert(
          'Asignatura añadida',
          `${cleanCode} se ha creado con ${fixedHours}h fijas. Como ahora mismo tienes activo el cálculo por horario semanal, aparecerá con 0h hasta que actives "Usar horas fijas manuales".`,
          [
            { text: 'Dejar como está', style: 'cancel' },
            {
              text: 'Activar horas fijas',
              onPress: () => {
                void enableFixedHoursMode();
              },
            },
          ]
        );
      }
    } catch {
      Alert.alert('Error', 'No se pudo guardar la asignatura. Comprueba que el código no esté repetido.');
    } finally {
      setSavingModule(false);
    }
  };

  const confirmDeleteModule = (m: ModuleItem) => {
    const absCount = absenceCountByMod[m.id] ?? 0;
    const message =
      absCount > 0
        ? `¿Quieres eliminar ${m.code} (${m.fullName})? También se borrarán sus ${absCount} faltas registradas y sus huecos de horario.`
        : `¿Quieres eliminar ${m.code} (${m.fullName})?`;

    Alert.alert('Eliminar asignatura', message, [
      { text: 'Cancelar', style: 'cancel' },
      {
        text: 'Eliminar',
        style: 'destructive',
        onPress: () => {
          void deleteModule(db, m.id).then(load);
        },
      },
    ]);
  };

  const confirmDeleteAllModules = () => {
    Alert.alert(
      'Vaciar todas las asignaturas',
      `Se borrarán las ${modules.length} asignaturas actuales y todas sus faltas asociadas. Útil para empezar de cero con otro grado, carrera o curso.`,
      [
        { text: 'Cancelar', style: 'cancel' },
        {
          text: 'Vaciar todo',
          style: 'destructive',
          onPress: () => {
            void deleteAllModules(db, courseId).then(load);
          },
        },
      ]
    );
  };

  return (
    <ScrollView
      style={styles.container}
      contentContainerStyle={{ paddingBottom: 40, gap: 14 }}
      keyboardShouldPersistTaps="handled"
    >
      <View style={styles.card}>
        <Text style={styles.h2}>Criterio general del curso</Text>
        <Text style={styles.label}>Nombre del curso / carrera / grado</Text>
        <TextInput
          style={styles.input}
          value={courseName}
          onChangeText={setCourseName}
          placeholder="Ej. 1º Ingeniería Informática"
        />
        <Text style={styles.label}>Umbral global de faltas (%)</Text>
        <TextInput
          style={styles.input}
          value={thresholdPct}
          onChangeText={setThresholdPct}
          keyboardType="decimal-pad"
        />
        <Text style={styles.label}>Inicio (YYYY-MM-DD)</Text>
        <TextInput style={styles.input} value={startDate} onChangeText={setStartDate} />
        <Text style={styles.label}>Fin del curso / antes de FCT (YYYY-MM-DD)</Text>
        <TextInput style={styles.input} value={endDate} onChangeText={setEndDate} />
        <View style={styles.switchRow}>
          <Text style={{ flex: 1, fontSize: 13, color: '#1F2937' }}>
            Usar horas fijas manuales en vez del horario
          </Text>
          <Switch value={useFixedHours} onValueChange={setUseFixedHours} />
        </View>
        <Button title="Guardar configuración" onPress={() => void saveGeneral()} />
      </View>

      <View style={styles.card}>
        <View style={styles.sectionHeader}>
          <Text style={styles.h2}>Asignaturas ({modules.length})</Text>
          <View style={styles.headerActions}>
            {modules.length > 0 && (
              <TouchableOpacity style={styles.clearBtn} onPress={confirmDeleteAllModules}>
                <Text style={styles.clearBtnText}>Vaciar</Text>
              </TouchableOpacity>
            )}
            <TouchableOpacity style={styles.addBtn} onPress={openCreateModal}>
              <Ionicons name="add" size={16} color="#FFFFFF" />
              <Text style={styles.addBtnText}>Añadir</Text>
            </TouchableOpacity>
          </View>
        </View>

        <Text style={styles.helperText}>
          {useFixedHours
            ? 'Modo horas fijas activo: se usan las horas totales configuradas en cada asignatura.'
            : 'Modo horario semanal activo: las asignaturas nuevas sin hueco en el calendario mostrarán 0h hasta que actives horas fijas.'}
        </Text>

        {modules.length === 0 ? (
          <View style={styles.emptyBox}>
            <Text style={styles.emptyText}>
              No hay asignaturas. Pulsa «Añadir» para crear las de tu grado, carrera o curso.
            </Text>
          </View>
        ) : (
          modules.map((m) => {
            const schedHours = scheduledHoursByMod[m.id] ?? 0;
            const absCount = absenceCountByMod[m.id] ?? 0;
            const missingSchedule = !useFixedHours && schedHours === 0;

            return (
              <View key={m.id} style={styles.modRow}>
                <View style={{ flex: 1 }}>
                  <Text style={styles.modTitle} numberOfLines={1}>
                    {m.code} · {m.fullName}
                  </Text>
                  <Text style={styles.modMeta}>
                    {useFixedHours ? `${m.fixedHours}h fijas` : `${schedHours}h horario (${m.fixedHours}h fijas)`}
                    {' · '}
                    {m.thresholdOverride !== null
                      ? `Umbral ${formatPct(m.thresholdOverride)}%`
                      : `Global (${thresholdPct}%)`}
                    {absCount > 0 ? ` · ${absCount} falta(s)` : ''}
                  </Text>
                  {missingSchedule && (
                    <View style={styles.warnRow}>
                      <Ionicons name="warning-outline" size={13} color="#B45309" />
                      <Text style={styles.warnText}>0h en el horario semanal</Text>
                    </View>
                  )}
                </View>

                <View style={styles.modActions}>
                  <TouchableOpacity
                    style={styles.iconBtn}
                    onPress={() => openEditModal(m)}
                    accessibilityLabel={`Editar ${m.code}`}
                  >
                    <Ionicons name="create-outline" size={18} color="#0F172A" />
                  </TouchableOpacity>
                  <TouchableOpacity
                    style={[styles.iconBtn, styles.deleteIconBtn]}
                    onPress={() => confirmDeleteModule(m)}
                    accessibilityLabel={`Eliminar ${m.code}`}
                  >
                    <Ionicons name="trash-outline" size={18} color="#B91C1C" />
                  </TouchableOpacity>
                </View>
              </View>
            );
          })
        )}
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
            if (!ISO_DATE_RE.test(newHolidayDate.trim())) {
              Alert.alert('Fecha inválida', 'Usa el formato YYYY-MM-DD.');
              return;
            }
            void addNonTeachingDay(
              db,
              newHolidayDate.trim(),
              newHolidayReason.trim() || 'No lectivo'
            ).then(() => {
              setNewHolidayDate('');
              setNewHolidayReason('');
              return load();
            });
          }}
        />
        {holidays.map((h) => (
          <View key={h.date} style={styles.holRow}>
            <Text style={{ flex: 1, fontSize: 12, color: '#374151' }}>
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

      <Modal
        visible={modalVisible}
        transparent
        animationType="fade"
        onRequestClose={closeModal}
      >
        <KeyboardAvoidingView
          style={styles.modalBackdrop}
          behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        >
          <View style={styles.modalCard}>
            <View style={styles.modalHeader}>
              <Text style={styles.h2}>
                {editingModuleId === null ? 'Nueva asignatura' : 'Editar asignatura'}
              </Text>
              <TouchableOpacity onPress={closeModal}>
                <Ionicons name="close" size={22} color="#4B5563" />
              </TouchableOpacity>
            </View>

            <ScrollView
              contentContainerStyle={{ gap: 8, paddingBottom: 8 }}
              keyboardShouldPersistTaps="handled"
            >
              <Text style={styles.label}>Código / siglas (obligatorio, único)</Text>
              <TextInput
                style={styles.input}
                placeholder="Ej. CALC, MAT1, SRI..."
                value={codeDraft}
                onChangeText={setCodeDraft}
                autoCapitalize="characters"
                autoCorrect={false}
              />

              <Text style={styles.label}>Nombre completo (obligatorio)</Text>
              <TextInput
                style={styles.input}
                placeholder="Ej. Cálculo I"
                value={nameDraft}
                onChangeText={setNameDraft}
              />

              <View style={{ flexDirection: 'row', gap: 10 }}>
                <View style={{ flex: 1 }}>
                  <Text style={styles.label}>Horas totales fijas</Text>
                  <TextInput
                    style={styles.input}
                    placeholder="Ej. 60"
                    value={hoursDraft}
                    onChangeText={setHoursDraft}
                    keyboardType="decimal-pad"
                  />
                </View>
                <View style={{ flex: 1 }}>
                  <Text style={styles.label}>% propio (opcional)</Text>
                  <TextInput
                    style={styles.input}
                    placeholder={`Global (${thresholdPct}%)`}
                    value={pctDraft}
                    onChangeText={setPctDraft}
                    keyboardType="decimal-pad"
                  />
                </View>
              </View>

              <Text style={styles.label}>Alias para iPasen / CSV (opcional, separados por coma)</Text>
              <TextInput
                style={styles.input}
                placeholder="Ej. calculo, cálculo 1, calc"
                value={aliasesDraft}
                onChangeText={setAliasesDraft}
                autoCapitalize="none"
              />
            </ScrollView>

            <View style={styles.modalFooter}>
              <View style={{ flex: 1 }}>
                <Button title="Cancelar" color="#6B7280" onPress={closeModal} />
              </View>
              <View style={{ flex: 1 }}>
                <Button
                  title={savingModule ? 'Guardando...' : 'Guardar'}
                  disabled={savingModule}
                  onPress={() => void handleSaveModule()}
                />
              </View>
            </View>
          </View>
        </KeyboardAvoidingView>
      </Modal>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#F3F4F6', padding: 14 },
  card: { backgroundColor: '#FFF', borderRadius: 12, padding: 12, gap: 8 },
  h2: { fontSize: 15, fontWeight: '700', color: '#0F172A' },
  label: { fontSize: 12, color: '#4B5563' },
  input: {
    borderWidth: 1,
    borderColor: '#D1D5DB',
    borderRadius: 8,
    paddingHorizontal: 9,
    paddingVertical: 8,
    backgroundColor: '#FFF',
    color: '#111827',
  },
  switchRow: { flexDirection: 'row', alignItems: 'center', marginVertical: 4, gap: 8 },
  sectionHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  headerActions: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  clearBtn: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
    backgroundColor: '#FEE2E2',
  },
  clearBtnText: { fontSize: 12, fontWeight: '700', color: '#B91C1C' },
  addBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
    backgroundColor: '#0F172A',
  },
  addBtnText: { fontSize: 12, fontWeight: '700', color: '#FFFFFF' },
  helperText: { fontSize: 12, color: '#6B7280', lineHeight: 16 },
  emptyBox: {
    padding: 16,
    borderRadius: 8,
    backgroundColor: '#F9FAFB',
    borderWidth: 1,
    borderColor: '#E5E7EB',
  },
  emptyText: { fontSize: 12, color: '#6B7280', textAlign: 'center' },
  modRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingVertical: 8,
    borderTopWidth: 1,
    borderTopColor: '#F1F5F9',
  },
  modTitle: { fontSize: 13, fontWeight: '700', color: '#111827' },
  modMeta: { fontSize: 11, color: '#6B7280', marginTop: 2 },
  warnRow: { flexDirection: 'row', alignItems: 'center', gap: 4, marginTop: 3 },
  warnText: { fontSize: 11, color: '#B45309', fontWeight: '600' },
  modActions: { flexDirection: 'row', gap: 6 },
  iconBtn: {
    width: 34,
    height: 34,
    borderRadius: 8,
    backgroundColor: '#F1F5F9',
    alignItems: 'center',
    justifyContent: 'center',
  },
  deleteIconBtn: { backgroundColor: '#FEE2E2' },
  holRow: { flexDirection: 'row', alignItems: 'center', paddingTop: 4 },
  modalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(15, 23, 42, 0.55)',
    justifyContent: 'center',
    padding: 18,
  },
  modalCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 14,
    padding: 16,
    maxHeight: '88%',
    gap: 10,
  },
  modalHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  modalFooter: { flexDirection: 'row', gap: 10, marginTop: 4 },
});