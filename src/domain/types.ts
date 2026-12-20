export type AbsenceStatus = 'OK' | 'AVISO' | 'CRITICO' | 'FUERA';

export type AbsenceSource = 'MANUAL' | 'PASEN_WEBVIEW' | 'CSV';

export interface CourseConfig {
  id: number;
  name: string;
  startDate: string;          // YYYY-MM-DD
  endDate: string;            // YYYY-MM-DD
  defaultThreshold: number;   // Ej. 0.20 (20%)
  useFixedHours: boolean;     // true: usa fixedHours; false: calcula por horario y calendario
}

export interface ModuleItem {
  id: number;
  courseId: number;
  code: string;               // Ej. "SRI"
  fullName: string;           // Ej. "Servicio de Red e Internet"
  aliases: string;            // Sinónimos separados por '|' para mapear nombres de PASEN
  fixedHours: number;         // Alternativa si no se cargan horarios
  thresholdOverride: number | null; // Ej. 0.15 si un módulo concreto tiene otro %
}

export interface SchedulePeriod {
  id: number;
  courseId: number;
  label: string;              // Ej. "Antiguo", "Nuevo"
  startDate: string;          // YYYY-MM-DD inclusive
  endDate: string;            // YYYY-MM-DD inclusive
}

export interface ScheduleSlot {
  id: number;
  periodId: number;
  dayOfWeek: number;          // 1 = Lunes ... 5 = Viernes
  slotOrder: number;          // 1..6 (08:15-09:15 ... 13:45-14:45)
  moduleId: number;
  hours: number;              // Normalmente 1
}

export interface NonTeachingDay {
  date: string;               // YYYY-MM-DD
  reason: string;
}

export interface AbsenceRecord {
  id: number;
  courseId: number;
  moduleId: number;
  date: string;               // YYYY-MM-DD
  hours: number;
  justified: boolean;
  note: string;
  source: AbsenceSource;
  externalKey: string | null; // Clave única para deduplicar importaciones
}

export interface ModuleSummary {
  module: ModuleItem;
  hoursByPeriod: Record<number, number>;
  totalHours: number;
  threshold: number;
  quotaHours: number;
  unjustifiedHours: number;
  justifiedHours: number;
  remainingHours: number;
  consumedOfTotalPct: number; // Faltas / horas totales * 100 (columna '% consumido' del PDF)
  consumedOfQuotaPct: number; // Faltas / cupo * 100 (determina OK/AVISO/CRITICO/FUERA)
  status: AbsenceStatus;
}

export interface CourseCalculationResult {
  modules: ModuleSummary[];
  teachingDaysTotal: number;
  daysByPeriod: Record<number, number>;
  totalCourseHours: number;
  totalQuotaHours: number;
  totalUnjustifiedHours: number;
  totalRemainingHours: number;
  totalConsumedPct: number;
}