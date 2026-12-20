import {
  AbsenceRecord,
  AbsenceStatus,
  CourseCalculationResult,
  CourseConfig,
  ModuleItem,
  ModuleSummary,
  NonTeachingDay,
  SchedulePeriod,
  ScheduleSlot,
} from './types';

function parseIsoUtc(iso: string): Date {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}

function formatIsoUtc(date: Date): string {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function getStatusFromQuotaRatio(quotaRatio: number): AbsenceStatus {
  if (quotaRatio >= 1) return 'FUERA';
  if (quotaRatio >= 0.75) return 'CRITICO';
  if (quotaRatio >= 0.5) return 'AVISO';
  return 'OK';
}

export function calculateCourseSummary(
  course: CourseConfig,
  modules: ModuleItem[],
  periods: SchedulePeriod[],
  slots: ScheduleSlot[],
  nonTeachingDays: NonTeachingDay[],
  absences: AbsenceRecord[]
): CourseCalculationResult {
  const holidays = new Set(nonTeachingDays.map((d) => d.date));
  const daysByPeriod: Record<number, number> = {};
  const hoursByModuleAndPeriod = new Map<number, Record<number, number>>();

  for (const p of periods) daysByPeriod[p.id] = 0;
  for (const m of modules) hoursByModuleAndPeriod.set(m.id, {});

  // Índice rápido: periodId -> dayOfWeek -> slots[]
  const slotIndex = new Map<string, ScheduleSlot[]>();
  for (const s of slots) {
    const key = `${s.periodId}-${s.dayOfWeek}`;
    const arr = slotIndex.get(key) ?? [];
    arr.push(s);
    slotIndex.set(key, arr);
  }

  let teachingDaysTotal = 0;

  if (!course.useFixedHours) {
    const start = parseIsoUtc(course.startDate);
    const end = parseIsoUtc(course.endDate);
    const sortedPeriods = [...periods].sort((a, b) => a.startDate.localeCompare(b.startDate));

    for (let cursor = new Date(start); cursor <= end; cursor.setUTCDate(cursor.getUTCDate() + 1)) {
      const jsDow = cursor.getUTCDay(); // 0=Dom, 1=Lun .. 5=Vie, 6=Sab
      if (jsDow === 0 || jsDow === 6) continue;

      const iso = formatIsoUtc(cursor);
      if (holidays.has(iso)) continue;

      // Usa el tramo que cubre la fecha; si la amplías fuera de los límites, usa el primero o el último
      let activePeriod = sortedPeriods.find((p) => iso >= p.startDate && iso <= p.endDate);
      if (!activePeriod && sortedPeriods.length > 0) {
        if (iso < sortedPeriods[0].startDate) {
          activePeriod = sortedPeriods[0];
        } else if (iso > sortedPeriods[sortedPeriods.length - 1].endDate) {
          activePeriod = sortedPeriods[sortedPeriods.length - 1];
        }
      }
      if (!activePeriod) continue;

      teachingDaysTotal += 1;
      daysByPeriod[activePeriod.id] = (daysByPeriod[activePeriod.id] ?? 0) + 1;

      const daySlots = slotIndex.get(`${activePeriod.id}-${jsDow}`) ?? [];
      for (const slot of daySlots) {
        const modMap = hoursByModuleAndPeriod.get(slot.moduleId);
        if (!modMap) continue;
        modMap[activePeriod.id] = (modMap[activePeriod.id] ?? 0) + slot.hours;
      }
    }
  }

  const unjustifiedByModule = new Map<number, number>();
  const justifiedByModule = new Map<number, number>();

  for (const a of absences) {
    if (a.justified) {
      justifiedByModule.set(a.moduleId, (justifiedByModule.get(a.moduleId) ?? 0) + a.hours);
    } else {
      unjustifiedByModule.set(a.moduleId, (unjustifiedByModule.get(a.moduleId) ?? 0) + a.hours);
    }
  }

  const summaries: ModuleSummary[] = modules.map((mod) => {
    const hoursByPeriod = hoursByModuleAndPeriod.get(mod.id) ?? {};
    const computedHours = Object.values(hoursByPeriod).reduce((acc, h) => acc + h, 0);
    const totalHours = course.useFixedHours ? mod.fixedHours : computedHours;

    const threshold = mod.thresholdOverride ?? course.defaultThreshold;
    const quotaHours = round2(totalHours * threshold);
    const unjustifiedHours = round2(unjustifiedByModule.get(mod.id) ?? 0);
    const justifiedHours = round2(justifiedByModule.get(mod.id) ?? 0);
    const remainingHours = round2(quotaHours - unjustifiedHours);

    const consumedOfTotalPct = totalHours > 0 ? round1((unjustifiedHours / totalHours) * 100) : 0;
    const quotaRatio = quotaHours > 0 ? unjustifiedHours / quotaHours : 0;
    const consumedOfQuotaPct = round1(quotaRatio * 100);

    return {
      module: mod,
      hoursByPeriod,
      totalHours,
      threshold,
      quotaHours,
      unjustifiedHours,
      justifiedHours,
      remainingHours,
      consumedOfTotalPct,
      consumedOfQuotaPct,
      status: getStatusFromQuotaRatio(quotaRatio),
    };
  });

  const totalCourseHours = round2(summaries.reduce((s, m) => s + m.totalHours, 0));
  const totalQuotaHours = round2(summaries.reduce((s, m) => s + m.quotaHours, 0));
  const totalUnjustifiedHours = round2(summaries.reduce((s, m) => s + m.unjustifiedHours, 0));
  const totalRemainingHours = round2(totalQuotaHours - totalUnjustifiedHours);
  const totalConsumedPct =
    totalCourseHours > 0 ? round1((totalUnjustifiedHours / totalCourseHours) * 100) : 0;

  return {
    modules: summaries,
    teachingDaysTotal,
    daysByPeriod,
    totalCourseHours,
    totalQuotaHours,
    totalUnjustifiedHours,
    totalRemainingHours,
    totalConsumedPct,
  };
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}