import type { SQLiteDatabase } from 'expo-sqlite';

const MODULES = [
  { code: 'SRI',   name: 'Servicio de Red e Internet',                            aliases: 'servicios de red e internet|sri|red e internet', fixed: 104 },
  { code: 'ASO',   name: 'Administracion de Sistemas Operativos',                 aliases: 'administración de sistemas operativos|aso',     fixed: 99 },
  { code: 'IAW',   name: 'Implantacion de Aplicaciones Web',                      aliases: 'implantación de aplicaciones web|iaw',          fixed: 84 },
  { code: 'OPT',   name: 'Optativa',                                              aliases: 'optativa|opt',                                  fixed: 64 },
  { code: 'SAD',   name: 'Seguridad y Alta Disponibilidad',                       aliases: 'seguridad y alta disponibilidad|sad',           fixed: 62 },
  { code: 'ASGBD', name: 'Administracion de Sistemas Gestores de Bases de Datos', aliases: 'bases de datos|sgbd|asgbd',                     fixed: 61 },
  { code: 'IPE',   name: 'Itinerario Personal para la Empleabilidad',             aliases: 'itinerario personal|ipe',                       fixed: 61 },
  { code: 'PROY',  name: 'Proyecto Intermodular',                                 aliases: 'proyecto|proy',                                 fixed: 39 },
  { code: 'ING',   name: 'Ingles Profesional',                                    aliases: 'inglés|ingles|ing',                             fixed: 38 },
];

const SCHEDULE_OLD: Record<number, string[]> = {
  1: ['PROY', 'ING', 'SAD', 'IPE', 'ASGBD', 'ASGBD'],
  2: ['SRI',  'SRI', 'IPE', 'OPT', 'OPT',   'ASO'],
  3: ['OPT',  'IAW', 'ING', 'SAD', 'SAD',   'SRI'],
  4: ['ASGBD','PROY','ASO', 'ASO', 'IAW',   'IAW'],
  5: ['IPE',  'IAW', 'SRI', 'SRI', 'ASO',   'ASO'],
};

const SCHEDULE_NEW: Record<number, string[]> = {
  1: ['IPE',  'PROY', 'SAD', 'ING',   'ASO', 'ASO'],
  2: ['SRI',  'SRI',  'IPE', 'ASO',   'OPT', 'OPT'],
  3: ['OPT',  'IAW',  'IPE', 'SAD',   'SAD', 'SRI'],
  4: ['PROY', 'ASGBD','ASO', 'ASO',   'IAW', 'IAW'],
  5: ['ASGBD','ASGBD','SRI', 'SRI',   'IAW', 'ING'],
};

const NON_TEACHING_DAYS: Array<[string, string]> = [
  ['2026-10-12', 'Dia de la Hispanidad'],
  ['2026-11-02', 'Lunes siguiente a Todos los Santos'],
  ['2026-12-07', 'Lunes siguiente al Dia de la Constitucion'],
  ['2026-12-08', 'Dia de la Inmaculada Concepcion'],
  ['2026-12-24', 'Vacaciones de Navidad'],
  ['2026-12-25', 'Dia de Navidad'],
  ['2026-12-28', 'Vacaciones de Navidad'],
  ['2026-12-29', 'Vacaciones de Navidad'],
  ['2026-12-30', 'Vacaciones de Navidad'],
  ['2026-12-31', 'Vacaciones de Navidad'],
  ['2027-01-01', 'Dia de Ano Nuevo'],
  ['2027-01-04', 'Vacaciones de Navidad'],
  ['2027-01-05', 'Vacaciones de Navidad'],
  ['2027-01-06', 'Dia de la Epifania'],
  ['2027-01-07', 'Vacaciones de Navidad - provincial'],
  ['2027-01-08', 'Vacaciones de Navidad - provincial'],
  ['2027-02-26', 'Dia de la Comunidad Educativa'],
  ['2027-03-01', 'Lunes siguiente al Dia de Andalucia'],
];

export async function seedInitialCourseIfEmpty(db: SQLiteDatabase): Promise<void> {
  const existing = await db.getFirstAsync<{ cnt: number }>('SELECT COUNT(*) as cnt FROM courses');
  if (existing && existing.cnt > 0) return;

  await db.withTransactionAsync(async () => {
    const courseRes = await db.runAsync(
      `INSERT INTO courses (name, start_date, end_date, default_threshold, use_fixed_hours)
       VALUES (?, ?, ?, ?, ?)`,
      '2º ASIR - IES Ciudad Jardin (2026/2027)',
      '2026-09-15',
      '2027-02-25',
      0.2,
      0
    );
    const courseId = courseRes.lastInsertRowId;

    const moduleIds = new Map<string, number>();
    for (const m of MODULES) {
      const modRes = await db.runAsync(
        `INSERT INTO modules (course_id, code, full_name, aliases, fixed_hours)
         VALUES (?, ?, ?, ?, ?)`,
        courseId,
        m.code,
        m.name,
        m.aliases,
        m.fixed
      );
      moduleIds.set(m.code, modRes.lastInsertRowId);
    }

    const oldPeriodId = (
      await db.runAsync(
        `INSERT INTO schedule_periods (course_id, label, start_date, end_date) VALUES (?, ?, ?, ?)`,
        courseId,
        'Antiguo',
        '2026-09-15',
        '2026-09-21'
      )
    ).lastInsertRowId;

    const newPeriodId = (
      await db.runAsync(
        `INSERT INTO schedule_periods (course_id, label, start_date, end_date) VALUES (?, ?, ?, ?)`,
        courseId,
        'Nuevo',
        '2026-09-22',
        '2027-02-25'
      )
    ).lastInsertRowId;

    const insertSchedule = async (periodId: number, table: Record<number, string[]>) => {
      for (const [dowStr, codes] of Object.entries(table)) {
        const dow = Number(dowStr);
        for (let i = 0; i < codes.length; i++) {
          const modId = moduleIds.get(codes[i]);
          if (!modId) continue;
          await db.runAsync(
            `INSERT INTO schedule_slots (period_id, day_of_week, slot_order, module_id, hours)
             VALUES (?, ?, ?, ?, 1)`,
            periodId,
            dow,
            i + 1,
            modId
          );
        }
      }
    };

    await insertSchedule(oldPeriodId, SCHEDULE_OLD);
    await insertSchedule(newPeriodId, SCHEDULE_NEW);

    for (const [date, reason] of NON_TEACHING_DAYS) {
      await db.runAsync(
        `INSERT OR IGNORE INTO non_teaching_days (date, reason) VALUES (?, ?)`,
        date,
        reason
      );
    }
  });
}