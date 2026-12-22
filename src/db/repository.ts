import type { SQLiteDatabase } from 'expo-sqlite';
import type {
  AbsenceRecord,
  AbsenceSource,
  CourseConfig,
  ModuleItem,
  NonTeachingDay,
  SchedulePeriod,
  ScheduleSlot,
} from '../domain/types';

export async function loadActiveCourseBundle(db: SQLiteDatabase) {
  const courseRow = await db.getFirstAsync<{
    id: number;
    name: string;
    start_date: string;
    end_date: string;
    default_threshold: number;
    use_fixed_hours: number;
  }>('SELECT * FROM courses ORDER BY id ASC LIMIT 1');

  if (!courseRow) throw new Error('No hay ningún curso configurado');

  const course: CourseConfig = {
    id: courseRow.id,
    name: courseRow.name,
    startDate: courseRow.start_date,
    endDate: courseRow.end_date,
    defaultThreshold: courseRow.default_threshold,
    useFixedHours: courseRow.use_fixed_hours === 1,
  };

  const moduleRows = await db.getAllAsync<{
    id: number;
    course_id: number;
    code: string;
    full_name: string;
    aliases: string;
    fixed_hours: number;
    threshold_override: number | null;
  }>('SELECT * FROM modules WHERE course_id = ? ORDER BY fixed_hours DESC', course.id);

  const modules: ModuleItem[] = moduleRows.map((r) => ({
    id: r.id,
    courseId: r.course_id,
    code: r.code,
    fullName: r.full_name,
    aliases: r.aliases,
    fixedHours: r.fixed_hours,
    thresholdOverride: r.threshold_override,
  }));

  const periodRows = await db.getAllAsync<{
    id: number;
    course_id: number;
    label: string;
    start_date: string;
    end_date: string;
  }>('SELECT * FROM schedule_periods WHERE course_id = ? ORDER BY start_date ASC', course.id);

  const periods: SchedulePeriod[] = periodRows.map((r) => ({
    id: r.id,
    courseId: r.course_id,
    label: r.label,
    startDate: r.start_date,
    endDate: r.end_date,
  }));

  const slotRows = await db.getAllAsync<{
    id: number;
    period_id: number;
    day_of_week: number;
    slot_order: number;
    module_id: number;
    hours: number;
  }>(
    `SELECT ss.* FROM schedule_slots ss
     INNER JOIN schedule_periods sp ON sp.id = ss.period_id
     WHERE sp.course_id = ?`,
    course.id
  );

  const slots: ScheduleSlot[] = slotRows.map((r) => ({
    id: r.id,
    periodId: r.period_id,
    dayOfWeek: r.day_of_week,
    slotOrder: r.slot_order,
    moduleId: r.module_id,
    hours: r.hours,
  }));

  const nonTeachingDays = await db.getAllAsync<NonTeachingDay>(
    'SELECT date, reason FROM non_teaching_days ORDER BY date ASC'
  );

  const absenceRows = await db.getAllAsync<{
    id: number;
    course_id: number;
    module_id: number;
    date: string;
    hours: number;
    justified: number;
    note: string;
    source: AbsenceSource;
    external_key: string | null;
  }>('SELECT * FROM absences WHERE course_id = ? ORDER BY date DESC, id DESC', course.id);

  const absences: AbsenceRecord[] = absenceRows.map((r) => ({
    id: r.id,
    courseId: r.course_id,
    moduleId: r.module_id,
    date: r.date,
    hours: r.hours,
    justified: r.justified === 1,
    note: r.note,
    source: r.source,
    externalKey: r.external_key,
  }));

  return { course, modules, periods, slots, nonTeachingDays, absences };
}

export async function addAbsence(
  db: SQLiteDatabase,
  payload: Omit<AbsenceRecord, 'id'>
): Promise<boolean> {
  const res = await db.runAsync(
    `INSERT OR IGNORE INTO absences (course_id, module_id, date, hours, justified, note, source, external_key)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    payload.courseId,
    payload.moduleId,
    payload.date,
    payload.hours,
    payload.justified ? 1 : 0,
    payload.note,
    payload.source,
    payload.externalKey
  );
  return res.changes > 0;
}

export async function deleteAbsence(db: SQLiteDatabase, id: number): Promise<void> {
  await db.runAsync('DELETE FROM absences WHERE id = ?', id);
}

export async function updateCourseSettings(
  db: SQLiteDatabase,
  courseId: number,
  patch: {
    name?: string;
    startDate: string;
    endDate: string;
    defaultThreshold: number;
    useFixedHours: boolean;
  }
): Promise<void> {
  await db.runAsync(
    `UPDATE courses
     SET name = COALESCE(?, name),
         start_date = ?,
         end_date = ?,
         default_threshold = ?,
         use_fixed_hours = ?
     WHERE id = ?`,
    patch.name ?? null,
    patch.startDate,
    patch.endDate,
    patch.defaultThreshold,
    patch.useFixedHours ? 1 : 0,
    courseId
  );
}

export async function updateModuleConfig(
  db: SQLiteDatabase,
  moduleId: number,
  fixedHours: number,
  thresholdOverride: number | null
): Promise<void> {
  await db.runAsync(
    `UPDATE modules SET fixed_hours = ?, threshold_override = ? WHERE id = ?`,
    fixedHours,
    thresholdOverride,
    moduleId
  );
}

export async function addNonTeachingDay(
  db: SQLiteDatabase,
  date: string,
  reason: string
): Promise<void> {
  await db.runAsync(
    `INSERT OR REPLACE INTO non_teaching_days (date, reason) VALUES (?, ?)`,
    date,
    reason
  );
}

export async function removeNonTeachingDay(db: SQLiteDatabase, date: string): Promise<void> {
  await db.runAsync('DELETE FROM non_teaching_days WHERE date = ?', date);
}

export async function updateAbsenceJustified(
  db: SQLiteDatabase,
  id: number,
  justified: boolean
): Promise<void> {
  await db.runAsync(
    'UPDATE absences SET justified = ? WHERE id = ?',
    justified ? 1 : 0,
    id
  );
}

export async function getSetting(db: SQLiteDatabase, key: string): Promise<string | null> {
  const row = await db.getFirstAsync<{ value: string }>(
    'SELECT value FROM app_settings WHERE key = ?',
    key
  );
  return row?.value ?? null;
}

export async function setSetting(
  db: SQLiteDatabase,
  key: string,
  value: string
): Promise<void> {
  await db.runAsync(
    'INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)',
    key,
    value
  );
}

export async function deleteSetting(db: SQLiteDatabase, key: string): Promise<void> {
  await db.runAsync('DELETE FROM app_settings WHERE key = ?', key);
}

export async function addModule(
  db: SQLiteDatabase,
  payload: {
    courseId: number;
    code: string;
    fullName: string;
    aliases: string;
    fixedHours: number;
    thresholdOverride: number | null;
  }
): Promise<number> {
  const res = await db.runAsync(
    `INSERT INTO modules (course_id, code, full_name, aliases, fixed_hours, threshold_override)
     VALUES (?, ?, ?, ?, ?, ?)`,
    payload.courseId,
    payload.code,
    payload.fullName,
    payload.aliases,
    payload.fixedHours,
    payload.thresholdOverride
  );
  return res.lastInsertRowId;
}

export async function updateModuleDetails(
  db: SQLiteDatabase,
  payload: {
    id: number;
    code: string;
    fullName: string;
    aliases: string;
    fixedHours: number;
    thresholdOverride: number | null;
  }
): Promise<void> {
  await db.runAsync(
    `UPDATE modules
     SET code = ?, full_name = ?, aliases = ?, fixed_hours = ?, threshold_override = ?
     WHERE id = ?`,
    payload.code,
    payload.fullName,
    payload.aliases,
    payload.fixedHours,
    payload.thresholdOverride,
    payload.id
  );
}

export async function deleteModule(db: SQLiteDatabase, moduleId: number): Promise<void> {
  await db.withTransactionAsync(async () => {
    await db.runAsync('DELETE FROM absences WHERE module_id = ?', moduleId);
    await db.runAsync('DELETE FROM schedule_slots WHERE module_id = ?', moduleId);
    await db.runAsync('DELETE FROM modules WHERE id = ?', moduleId);
  });
}

export async function deleteAllModules(db: SQLiteDatabase, courseId: number): Promise<void> {
  await db.withTransactionAsync(async () => {
    await db.runAsync('DELETE FROM absences WHERE course_id = ?', courseId);
    await db.runAsync(
      `DELETE FROM schedule_slots
       WHERE period_id IN (SELECT id FROM schedule_periods WHERE course_id = ?)`,
      courseId
    );
    await db.runAsync('DELETE FROM modules WHERE course_id = ?', courseId);
  });
}