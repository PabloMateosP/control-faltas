import * as DocumentPicker from 'expo-document-picker';
import { File } from 'expo-file-system';
import type { ModuleItem } from '../domain/types';
import { ddmmyyyyToIso, matchModuleByText, ParsedAbsenceCandidate } from './pasenParser';

export async function pickAndParseCsv(modules: ModuleItem[]): Promise<ParsedAbsenceCandidate[]> {
  const result = await DocumentPicker.getDocumentAsync({
    type: ['text/csv', 'text/plain', 'application/csv'],
    copyToCacheDirectory: true,
  });

  if (result.canceled || !result.assets?.[0]) return [];

  const file = new File(result.assets[0].uri);
  const content = await file.text();
  return parseCsvText(content, modules);
}

// Formato esperado: fecha;modulo;horas;justificada;motivo
export function parseCsvText(csv: string, modules: ModuleItem[]): ParsedAbsenceCandidate[] {
  const lines = csv
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  if (lines.length === 0) return [];

  const delimiter = lines[0].includes(';') ? ';' : ',';
  const startIdx = /fecha/i.test(lines[0]) ? 1 : 0;
  const output: ParsedAbsenceCandidate[] = [];

  for (let i = startIdx; i < lines.length; i++) {
    const cols = lines[i].split(delimiter).map((c) => c.trim().replace(/^"|"$/g, ''));
    if (cols.length < 3) continue;

    const rawDate = cols[0];
    const iso = /^\d{4}-\d{2}-\d{2}$/.test(rawDate) ? rawDate : ddmmyyyyToIso(rawDate);
    if (!iso) continue;

    const rawModule = cols[1];
    const matched = matchModuleByText(rawModule, modules);
    const hours = Number(cols[2].replace(',', '.'));
    if (!Number.isFinite(hours) || hours <= 0) continue;

    const justRaw = (cols[3] ?? 'No').toLowerCase();
    const justified = justRaw === 'si' || justRaw === 'sí' || justRaw === 'true' || justRaw === '1';
    const note = cols[4] ?? '';

    output.push({
      date: iso,
      rawModule,
      matchedModuleId: matched?.id ?? null,
      hours,
      justified,
      note,
      externalKey: `CSV-${iso}-${matched?.code ?? rawModule}-${hours}-${note.slice(0, 24)}`,
    });
  }

  return output;
}