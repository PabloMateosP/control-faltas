import type { ModuleItem } from '../domain/types';

export interface ParsedAbsenceCandidate {
  date: string;         // YYYY-MM-DD
  rawModule: string;
  matchedModuleId: number | null;
  hours: number;
  justified: boolean;
  note: string;
  externalKey: string;
}

// Script inyectado localmente en seneca.juntadeandalucia.es (sin salida de red externa)
export const PASEN_EXTRACT_SCRIPT = `
(function() {
  try {
    const rows = Array.from(document.querySelectorAll('table tr'));
    const extracted = [];
    const dateRegex = /\\b(\\d{2})\\/(\\d{2})\\/(\\d{4})\\b/;

    for (const tr of rows) {
      const cells = Array.from(tr.querySelectorAll('td')).map(td =>
        (td.innerText || td.textContent || '').replace(/\\s+/g, ' ').trim()
      );
      if (cells.length < 2) continue;

      const rowText = cells.join(' | ');
      const dateMatch = rowText.match(dateRegex);
      if (!dateMatch) continue;

      const justified = /justificad/i.test(rowText) && !/no\\s+justificad|injustificad/i.test(rowText);
      const hoursMatch = rowText.match(/(\\d+(?:[.,]\\d+)?)\\s*h/i);

      extracted.push({
        rawDate: dateMatch[0],
        cells,
        rawText: rowText,
        justified,
        hoursHint: hoursMatch ? Number(hoursMatch[1].replace(',', '.')) : 1,
      });
    }

    window.ReactNativeWebView.postMessage(JSON.stringify({
      type: 'PASEN_ROWS',
      url: window.location.href,
      rows: extracted
    }));
  } catch (err) {
    window.ReactNativeWebView.postMessage(JSON.stringify({
      type: 'PASEN_ERROR',
      message: String(err)
    }));
  }
})();
true;
`;

function normalizeText(value: string): string {
  return value
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim();
}

export function ddmmyyyyToIso(raw: string): string | null {
  const m = raw.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (!m) return null;
  return `${m[3]}-${m[2]}-${m[1]}`;
}

export function matchModuleByText(text: string, modules: ModuleItem[]): ModuleItem | null {
  const haystack = normalizeText(text);
  for (const mod of modules) {
    const terms = [mod.code, mod.fullName, ...mod.aliases.split('|')]
      .map(normalizeText)
      .filter((t) => t.length >= 2);
    if (terms.some((term) => haystack.includes(term))) {
      return mod;
    }
  }
  return null;
}

export function parsePasenPayload(
  rawRows: Array<{
    rawDate: string;
    cells: string[];
    rawText: string;
    justified: boolean;
    hoursHint: number;
  }>,
  modules: ModuleItem[]
): ParsedAbsenceCandidate[] {
  const candidates: ParsedAbsenceCandidate[] = [];

  for (const row of rawRows) {
    const iso = ddmmyyyyToIso(row.rawDate);
    if (!iso) continue;

    const matched = matchModuleByText(row.rawText, modules);
    const hours = Number.isFinite(row.hoursHint) && row.hoursHint > 0 ? row.hoursHint : 1;
    const rawModule = row.cells[1] ?? row.cells[0] ?? 'Desconocido';

    // Clave determinista para no duplicar si se vuelve a sincronizar
    const keyBase = normalizeText(`${iso}|${matched?.code ?? rawModule}|${hours}|${row.cells.join('|')}`);
    const externalKey = `PASEN-${keyBase.slice(0, 96)}`;

    candidates.push({
      date: iso,
      rawModule,
      matchedModuleId: matched?.id ?? null,
      hours,
      justified: row.justified,
      note: row.rawText.slice(0, 120),
      externalKey,
    });
  }

  return candidates;
}