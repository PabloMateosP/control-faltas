import { Ionicons } from '@expo/vector-icons';
import { useFocusEffect } from 'expo-router';
import { useSQLiteContext } from 'expo-sqlite';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Button,
  FlatList,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import {
  WebView,
  type WebViewMessageEvent,
  type WebViewNavigation,
} from 'react-native-webview';
import {
  addAbsence,
  deleteSetting,
  getSetting,
  loadActiveCourseBundle,
  setSetting,
} from '../../db/repository';
import type { AbsenceSource, ModuleItem } from '../../domain/types';
import {
  buildPasenAutoLoginScript,
  clearCredentials,
  loadCredentials,
  saveCredentials,
  type SavedCredentials,
} from '../../services/credentials';
import { pickAndParseCsv } from '../../services/csvImporter';
import {
  PASEN_EXTRACT_SCRIPT,
  parsePasenPayload,
  type ParsedAbsenceCandidate,
} from '../../services/pasenParser';

const PASEN_URL = 'https://seneca.juntadeandalucia.es/';
const KEY_LAST_URL = 'pasen_last_url';
const KEY_LAST_SYNC = 'pasen_last_sync';
const KEY_AUTO_LOGIN = 'pasen_auto_login_enabled';
const KEY_AUTO_LOGIN_PAUSED = 'pasen_auto_login_paused';
const KEY_WEEKLY_SCHEDULE_PREFIX = 'pasen_weekly_schedule_v1_';
const FULL_DAY_KEY_PREFIX = 'seneca:fullday:';

// Déjalo en true solo para depurar sin enviar credenciales (abre el portal visible).
const AUTO_LOGIN_DRY_RUN = false;
const SYNC_TIMEOUT_MS = 25000;

const ALLOWED_PASEN_HOST_RE = /^https:\/\/([a-z0-9-]+\.)?juntadeandalucia\.es(?:\/|$|\?)/i;
const STRICT_SENECA_ORIGIN_RE = /^https:\/\/seneca\.juntadeandalucia\.es(?:\/|$|\?)/i;

// --- Horario semanal genérico y expansión de días completos ---

type WeeklySchedule = Record<number, Record<number, number>>;

const WEEKDAYS: Array<{ id: number; short: string; label: string }> = [
  { id: 1, short: 'L', label: 'Lunes' },
  { id: 2, short: 'M', label: 'Martes' },
  { id: 3, short: 'X', label: 'Miércoles' },
  { id: 4, short: 'J', label: 'Jueves' },
  { id: 5, short: 'V', label: 'Viernes' },
];

const FULL_DAY_RE =
  /\b(d[ií]a\s*completo|d\.?\s*completo|todo\s+el\s+d[ií]a|jornada\s+completa|todas?\s+las?\s+horas|ausencia\s+diaria|total\s+d[ií]a)\b/i;

const TIME_RANGE_RE = /(\d{1,2}):(\d{2})\s*[-–a]\s*(\d{1,2}):(\d{2})/i;

function scheduleSettingKey(courseId: number): string {
  return `${KEY_WEEKLY_SCHEDULE_PREFIX}${courseId}`;
}

function getModuleShortLabel(mod: ModuleItem): string {
  const r = mod as unknown as Record<string, unknown>;
  for (const key of ['code', 'shortName', 'short_name', 'abbreviation', 'name', 'title']) {
    const val = r[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return `Módulo #${mod.id}`;
}

function getModuleDisplayName(mod: ModuleItem): string {
  const r = mod as unknown as Record<string, unknown>;
  const code =
    typeof r.code === 'string' && r.code.trim()
      ? r.code.trim()
      : typeof r.shortName === 'string' && r.shortName.trim()
        ? r.shortName.trim()
        : typeof r.short_name === 'string' && r.short_name.trim()
          ? r.short_name.trim()
          : '';
  const name =
    typeof r.name === 'string' && r.name.trim()
      ? r.name.trim()
      : typeof r.title === 'string' && r.title.trim()
        ? r.title.trim()
        : '';

  if (code && name && code.toLowerCase() !== name.toLowerCase()) {
    return `${code} · ${name}`;
  }
  return name || code || `Módulo #${mod.id}`;
}

function parseWeeklySchedule(raw: string | null, validModuleIds: Set<number>): WeeklySchedule {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: WeeklySchedule = {};
    for (const [dayKey, dayVal] of Object.entries(parsed as Record<string, unknown>)) {
      const weekday = Number(dayKey);
      if (weekday < 1 || weekday > 5 || !dayVal || typeof dayVal !== 'object' || Array.isArray(dayVal)) {
        continue;
      }
      const cleanDay: Record<number, number> = {};
      for (const [modKey, hrsVal] of Object.entries(dayVal as Record<string, unknown>)) {
        const modId = Number(modKey);
        const hrs = Number(hrsVal);
        if (validModuleIds.has(modId) && Number.isFinite(hrs) && hrs > 0 && hrs <= 12) {
          cleanDay[modId] = hrs;
        }
      }
      if (Object.keys(cleanDay).length > 0) {
        out[weekday] = cleanDay;
      }
    }
    return out;
  } catch {
    return {};
  }
}

function getWeekdayTotalHours(schedule: WeeklySchedule, weekday: number): number {
  const day = schedule[weekday];
  if (!day) return 0;
  return Object.values(day).reduce((acc, hrs) => acc + (hrs || 0), 0);
}

function getScheduleSummary(schedule: WeeklySchedule): { days: number; hours: number } {
  let days = 0;
  let hours = 0;
  for (const w of WEEKDAYS) {
    const total = getWeekdayTotalHours(schedule, w.id);
    if (total > 0) {
      days += 1;
      hours += total;
    }
  }
  return { days, hours };
}

function parseSingleDate(raw: string): Date | null {
  const clean = raw.trim();
  let m = /^(\d{4})-(\d{2})-(\d{2})/.exec(clean);
  if (m) {
    const y = Number(m[1]);
    const mo = Number(m[2]);
    const da = Number(m[3]);
    const d = new Date(y, mo - 1, da);
    return d.getFullYear() === y && d.getMonth() === mo - 1 && d.getDate() === da ? d : null;
  }
  m = /^(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})/.exec(clean);
  if (m) {
    const da = Number(m[1]);
    const mo = Number(m[2]);
    const y = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
    const d = new Date(y, mo - 1, da);
    return d.getFullYear() === y && d.getMonth() === mo - 1 && d.getDate() === da ? d : null;
  }
  return null;
}

function toIsoDate(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function expandDateToSchoolDays(rawDate: string): string[] {
  const matches = rawDate.match(/(\d{4}-\d{2}-\d{2}|\d{1,2}[/-]\d{1,2}[/-]\d{2,4})/g);
  if (!matches || matches.length === 0) return [];

  const start = parseSingleDate(matches[0]);
  if (!start) return [];

  const end = matches.length >= 2 ? parseSingleDate(matches[1]) ?? start : start;
  const from = start <= end ? start : end;
  const to = start <= end ? end : start;

  const days: string[] = [];
  const cursor = new Date(from.getFullYear(), from.getMonth(), from.getDate());
  let guard = 0;

  while (cursor <= to && guard < 180) {
    const dow = cursor.getDay();
    if (dow >= 1 && dow <= 5) {
      days.push(toIsoDate(cursor));
    }
    cursor.setDate(cursor.getDate() + 1);
    guard += 1;
  }
  return days;
}

function isWideTimeRange(text: string): boolean {
  const m = TIME_RANGE_RE.exec(text);
  if (!m) return false;
  const startMin = Number(m[1]) * 60 + Number(m[2]);
  const endMin = Number(m[3]) * 60 + Number(m[4]);
  return endMin - startMin >= 240;
}

function isFullDayAbsence(candidate: ParsedAbsenceCandidate): boolean {
  if (candidate.matchedModuleId !== null) return false;
  const mod = (candidate.rawModule || '').trim();
  const note = (candidate.note || '').trim();
  if (FULL_DAY_RE.test(mod) || FULL_DAY_RE.test(note)) return true;
  if (isWideTimeRange(mod) || isWideTimeRange(note)) return true;
  if (!mod && candidate.hours >= 4) return true;
  if (!mod && note && /justific|ausencia|falta|enferm|m[eé]dic|d[ií]a/i.test(note)) return true;
  return false;
}

interface ExpandFullDayResult {
  items: ParsedAbsenceCandidate[];
  unconfiguredDates: string[];
}

function expandFullDayAbsences(
  candidates: ParsedAbsenceCandidate[],
  modules: ModuleItem[],
  weeklySchedule: WeeklySchedule,
  existingNonFullDayHours: Map<string, number>
): ExpandFullDayResult {
  const batchIndividualHours = new Map<string, number>();
  const regularRows: ParsedAbsenceCandidate[] = [];
  const fullDayRows: ParsedAbsenceCandidate[] = [];

  for (const row of candidates) {
    if (isFullDayAbsence(row)) {
      fullDayRows.push(row);
      continue;
    }
    regularRows.push(row);
    if (row.matchedModuleId !== null) {
      const normDay = expandDateToSchoolDays(row.date)[0] ?? row.date;
      const k = `${normDay}#${row.matchedModuleId}`;
      batchIndividualHours.set(k, (batchIndividualHours.get(k) ?? 0) + (row.hours || 0));
    }
  }

  if (fullDayRows.length === 0) {
    return { items: candidates, unconfiguredDates: [] };
  }

  const moduleById = new Map<number, ModuleItem>();
  for (const m of modules) moduleById.set(m.id, m);

  const out: ParsedAbsenceCandidate[] = [...regularRows];
  const emittedKeys = new Set<string>();
  const unconfiguredSet = new Set<string>();

  for (const row of fullDayRows) {
    const schoolDays = expandDateToSchoolDays(row.date);
    if (schoolDays.length === 0) {
      out.push(row);
      continue;
    }

    const baseNote = (row.note || '').trim();
    const noteText = FULL_DAY_RE.test(baseNote)
      ? baseNote
      : baseNote
        ? `${baseNote} (Día completo)`
        : 'Día completo';

    for (const isoDate of schoolDays) {
      const [y, m, d] = isoDate.split('-').map(Number);
      const weekday = new Date(y, m - 1, d).getDay();
      const dayPlan = weeklySchedule[weekday];
      const entries = dayPlan
        ? Object.entries(dayPlan)
            .map(([modIdStr, hrs]) => ({ moduleId: Number(modIdStr), hours: hrs }))
            .filter((e) => e.hours > 0 && moduleById.has(e.moduleId))
        : [];

      if (entries.length === 0) {
        unconfiguredSet.add(isoDate);
        out.push({
          ...row,
          date: isoDate,
          rawModule: row.rawModule || 'Día completo',
          note: noteText,
        });
        continue;
      }

      for (const { moduleId, hours: scheduledHours } of entries) {
        const dayModKey = `${isoDate}#${moduleId}`;
        const alreadyHours = Math.max(
          existingNonFullDayHours.get(dayModKey) ?? 0,
          batchIndividualHours.get(dayModKey) ?? 0
        );
        const missingHours = scheduledHours - alreadyHours;
        if (missingHours <= 0) continue;

        const extKey = `${FULL_DAY_KEY_PREFIX}${isoDate}:mod:${moduleId}`;
        if (emittedKeys.has(extKey)) continue;
        emittedKeys.add(extKey);

        const mod = moduleById.get(moduleId)!;
        out.push({
          ...row,
          externalKey: extKey,
          date: isoDate,
          hours: missingHours,
          justified: row.justified, // justificadas e injustificadas cuentan igual
          rawModule: `${getModuleShortLabel(mod)} (Día completo)`,
          matchedModuleId: moduleId,
          note: noteText,
        });
      }
    }
  }

  return {
    items: out,
    unconfiguredDates: Array.from(unconfiguredSet).sort(),
  };
}

// --- Scripts de WebView para Séneca ---

// Evita que un window.alert() nativo de "sesión iniciada / último acceso" congele la navegación automática.
const PASEN_PRELOAD_SCRIPT = `
(function() {
  try {
    if (window.location.origin !== 'https://seneca.juntadeandalucia.es') return;
    if (window.__cfAlertWrapped) return;
    window.__cfAlertWrapped = true;
    const origAlert = window.alert;
    const LOGIN_ALERT_RE = /iniciado\\s+sesi[oó]n|sesi[oó]n\\s+iniciada|[uú]ltimo\\s+acceso|bienvenid[oa]/i;
    window.alert = function(msg) {
      try {
        const txt = (msg == null ? '' : String(msg)).replace(/\\s+/g, ' ').trim();
        if (LOGIN_ALERT_RE.test(txt)) {
          if (window.ReactNativeWebView && window.ReactNativeWebView.postMessage) {
            window.ReactNativeWebView.postMessage(JSON.stringify({
              type: 'LOGIN_INFO_ALERT',
              text: txt.slice(0, 240)
            }));
          }
          return;
        }
      } catch (_) {}
      return origAlert.apply(this, arguments);
    };
  } catch (_) {}
})();
true;
`;

// Helper compartido para detectar sesión caducada, sesión iniciada, modales informativos
// y campos de contraseña visibles reales.
const SESSION_DOM_HELPERS = `
  const SESSION_MSG_RE = /se\\s+ha\\s+agotado\\s+el\\s+tiempo\\s+de\\s+sesi[oó]n|sesi[oó]n.{0,50}(cerrad|caducad|expirad|finalizad|terminad|interrumpid|desconectad|inactividad|no\\s+v[aá]lid|agotad|ha\\s+sido)|iniciar\\s+sesi[oó]n\\s+de\\s+nuevo|vuelva\\s+a\\s+(iniciar|acceder|entrar|identificarse)|volver\\s+a\\s+(entrar|iniciar|acceder)|acceder\\s+de\\s+nuevo|tiempo\\s+de\\s+conexi[oó]n|ha\\s+salido\\s+del\\s+sistema/i;
  const EXPIRED_TEXT_RE = /sesi[oó]n\\s+caducada|se\\s+ha\\s+agotado\\s+el\\s+tiempo\\s+de\\s+sesi[oó]n|iniciar\\s+sesi[oó]n\\s+de\\s+nuevo|vuelva\\s+a\\s+(iniciar|acceder|entrar|identificarse)|ha\\s+salido\\s+del\\s+sistema/i;
  const CLOSE_LABEL_RE = /^cerrar(\\s+(aviso|ventana|mensaje|alerta))?$/i;
  const INFO_CLOSE_LABEL_RE = /^(aceptar|cerrar|entendido|ok|continuar|de acuerdo)(\\s+(aviso|ventana|mensaje|alerta|modal))?$/i;
  const EXPIRED_SCRIPT_RE = /systemPopup/i;

  const normalizeText = (s) => (s || '').replace(/\\s+/g, ' ').trim();

  const getDocs = () => {
    const docs = [document];
    const frames = Array.from(document.querySelectorAll('iframe, frame'));
    for (const f of frames) {
      try {
        if (f.contentDocument) docs.push(f.contentDocument);
      } catch (_) {}
    }
    return docs;
  };

  const isVisible = (el) => {
    if (!el || el.disabled) return false;
    const win = el.ownerDocument && el.ownerDocument.defaultView ? el.ownerDocument.defaultView : window;
    const style = win.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width >= 8 && rect.height >= 8;
  };

  const hasLoggedInShell = () => {
    for (const doc of getDocs()) {
      if (
        doc.getElementById('menuPrincipal-SNC') ||
        doc.getElementById('paginaInicio-SNC') ||
        doc.querySelector('a[data-menulink]')
      ) {
        return true;
      }
    }
    return false;
  };

  const findVisiblePasswordInput = () => {
    for (const doc of getDocs()) {
      const inputs = Array.from(doc.querySelectorAll('input[type="password"]'));
      const found = inputs.find((el) => {
        if (!isVisible(el)) return false;
        const rect = el.getBoundingClientRect();
        return rect.width >= 20 && rect.height >= 12 && rect.right > 0 && rect.bottom > 0;
      });
      if (found) return found;
    }
    return null;
  };

  const hasExpiredInlineScript = () => {
    if (findVisiblePasswordInput()) return false;
    for (const doc of getDocs()) {
      if (doc.querySelectorAll('table td').length > 0) continue;
      const scripts = Array.from(doc.querySelectorAll('script:not([src])'));
      const hit = scripts.some((s) => {
        const txt = s.textContent || '';
        return EXPIRED_SCRIPT_RE.test(txt) && EXPIRED_TEXT_RE.test(txt);
      });
      if (hit) return true;
    }
    return false;
  };

  const getControlLabel = (el) => {
    const raw =
      el.textContent ||
      el.innerText ||
      el.value ||
      el.getAttribute('aria-label') ||
      el.getAttribute('title') ||
      '';
    return normalizeText(raw).replace(/[.,!;:×]+$/g, '').trim().toLowerCase();
  };

  const findCloseElByPattern = (msgRe, labelRe, containerSelector) => {
    const selector = 'a, button, input[type="button"], input[type="submit"], [role="button"], [onclick]';
    for (const doc of getDocs()) {
      const containers = Array.from(doc.querySelectorAll(containerSelector));
      for (const box of containers) {
        if (!isVisible(box)) continue;
        if (box.closest('#cabecera-SNC') || box.closest('#cabeceraContenedorPagina-SNC')) continue;
        const txt = normalizeText(box.textContent || box.innerText);
        if (!txt || txt.length > 1800 || !msgRe.test(txt)) continue;
        const btn = Array.from(box.querySelectorAll(selector)).find(
          (el) => isVisible(el) && labelRe.test(getControlLabel(el))
        );
        if (btn) return btn;
      }

      if (!hasLoggedInShell()) {
        const bodyText = normalizeText(doc.body && (doc.body.innerText || doc.body.textContent));
        if (bodyText && bodyText.length < 1500 && msgRe.test(bodyText) && !findVisiblePasswordInput()) {
          const btn = Array.from(doc.querySelectorAll(selector)).find(
            (el) => isVisible(el) && labelRe.test(getControlLabel(el))
          );
          if (btn) return btn;
        }
      }
    }
    return null;
  };

  const findStrictExpiredCloseEl = () =>
    findCloseElByPattern(
      EXPIRED_TEXT_RE,
      CLOSE_LABEL_RE,
      '[role="dialog"], [role="alertdialog"], .modal, .ui-dialog, .swal2-popup, .popup, .dialog, [class*="modal"], [class*="dialog"], [class*="popup"]'
    );

  const findSessionClosedCloseEl = () =>
    findCloseElByPattern(
      SESSION_MSG_RE,
      CLOSE_LABEL_RE,
      '[role="dialog"], [role="alertdialog"], .modal, .ui-dialog, .swal2-popup, .popup, .dialog, [class*="modal"], [class*="dialog"], [class*="alert"], [class*="popup"]'
    );

  // Modal específico de "Avisos / Última conexión" que Séneca abre con emergenteURL("avisos/Tablon.jsp")
  const findInicioAvisosModal = () => {
    for (const doc of getDocs()) {
      const win = doc.defaultView || window;
      const modals = Array.from(
        doc.querySelectorAll('.modal.modalInicio.show, .modal.show[id^="popup-dinamico-"]')
      );
      for (const box of modals) {
        const display = win.getComputedStyle(box).display;
        if (display === 'none' || (!isVisible(box) && !box.classList.contains('show'))) {
          continue;
        }
        const hasAvisos = Boolean(
          box.querySelector('#ventanaAvisos, #cuerpo_ventana_avisos_sistema')
        );
        const titleEl = box.querySelector('.modal-title');
        const titleTxt = normalizeText(titleEl ? (titleEl.textContent || titleEl.innerText) : '');
        const bodyTxt = normalizeText(box.textContent || box.innerText);
        const looksLikeInicioAviso =
          hasAvisos ||
          (/avisos/i.test(titleTxt) &&
            /[uú]ltima\\s+conexi[oó]n|conect[oó]\\s+por\\s+[uú]ltima\\s+vez/i.test(bodyTxt));
        if (!looksLikeInicioAviso) continue;

        const closeBtn = box.querySelector(
          '.modal-header button.close[data-dismiss="modal"], button.close[data-dismiss="modal"]'
        );
        const tclose = box.querySelector('#cab_ventana_avisos .tclose');
        return { box, closeBtn, tclose, win, doc };
      }
    }
    return null;
  };

  const closeInicioAvisosModal = (target) => {
    const { box, closeBtn, tclose, win, doc } = target;
    let method = '';
    const jq = win.jQuery || win.$;

    const forceHideBox = () => {
      try {
        box.classList.remove('show', 'in');
        box.style.display = 'none';
        box.setAttribute('aria-hidden', 'true');
        box.removeAttribute('aria-modal');
      } catch (_) {}
    };

    const cleanupBackdrop = () => {
      try {
        if (doc.querySelectorAll('.modal.show').length === 0) {
          doc.querySelectorAll('.modal-backdrop').forEach((b) => b.remove());
          doc.body.classList.remove('modal-open');
          doc.body.style.removeProperty('padding-right');
        }
      } catch (_) {}
    };

    try {
      if (jq && typeof jq(box).one === 'function') {
        jq(box).one('hidden.bs.modal', cleanupBackdrop);
      }
    } catch (_) {}

    if (closeBtn) {
      try {
        closeBtn.click();
        method = 'button.close';
      } catch (_) {}
    } else if (jq && typeof jq(box).modal === 'function') {
      try {
        jq(box).modal('hide');
        method = 'jq.modal';
      } catch (_) {}
    } else if (tclose) {
      try {
        tclose.click();
        method = 'tclose';
      } catch (_) {}
    }

    setTimeout(() => {
      try {
        const stillOpen =
          box.classList.contains('show') || win.getComputedStyle(box).display !== 'none';
        if (stillOpen) {
          if (jq && typeof jq(box).modal === 'function') {
            jq(box).modal('hide');
          } else if (
            win.top &&
            win.top.barraNavegacion &&
            typeof win.top.barraNavegacion.cierraVentanaDIV === 'function'
          ) {
            win.top.barraNavegacion.cierraVentanaDIV();
          } else if (tclose) {
            tclose.click();
          }
        }
      } catch (_) {}
      setTimeout(() => {
        try {
          const stillOpen =
            box.classList.contains('show') || win.getComputedStyle(box).display !== 'none';
          if (stillOpen) {
            forceHideBox();
          }
        } catch (_) {}
        cleanupBackdrop();
      }, 260);
    }, 160);

    return method || 'jq';
  };

  // Cierra popups informativos post-login ignorando banners fijos y menús de cabecera.
  const findInfoModalCloseEl = () => {
    const modalSelector =
      '[role="dialog"], [role="alertdialog"], .modal.show, .modal[style*="display: block"], .modal[style*="display:block"], .ui-dialog, .swal2-popup, .bootbox, [class*="systemPopup"], [class*="system-popup"]';
    const btnSelector =
      'a, button, input[type="button"], input[type="submit"], [role="button"], [onclick], .close[data-dismiss="modal"], .btn-close[data-bs-dismiss="modal"], .swal2-confirm';

    for (const doc of getDocs()) {
      const modals = Array.from(doc.querySelectorAll(modalSelector));
      for (const box of modals) {
        if (!isVisible(box)) continue;
        if (box.closest('#cabecera-SNC') || box.closest('#cabeceraContenedorPagina-SNC')) continue;
        if (box.querySelector('input[type="password"]')) continue;
        const txt = normalizeText(box.textContent || box.innerText);
        if (!txt || txt.length > 2200 || EXPIRED_TEXT_RE.test(txt)) continue;

        const buttons = Array.from(box.querySelectorAll(btnSelector)).filter(isVisible);
        const byLabel = buttons.find((el) => INFO_CLOSE_LABEL_RE.test(getControlLabel(el)));
        if (byLabel) return { el: byLabel, label: getControlLabel(byLabel) || 'aviso' };

        const byDismiss = buttons.find(
          (el) =>
            el.matches('.close[data-dismiss="modal"], .btn-close[data-bs-dismiss="modal"], .swal2-confirm')
        );
        if (byDismiss) return { el: byDismiss, label: 'cerrar aviso' };
      }
    }
    return null;
  };
`;

const PASEN_DISMISS_INICIO_MODAL_SCRIPT = `
(function() {
  try {
    if (window.location.origin !== 'https://seneca.juntadeandalucia.es') return;
    ${SESSION_DOM_HELPERS}
    const inicioModal = findInicioAvisosModal();
    if (inicioModal) {
      closeInicioAvisosModal(inicioModal);
      return;
    }
    const noticeBtn = findInfoModalCloseEl();
    if (noticeBtn) noticeBtn.el.click();
  } catch (_) {}
})();
true;
`;

const PASEN_LOGIN_PROBE_SCRIPT = `
(function() {
  try {
    if (window.location.origin !== 'https://seneca.juntadeandalucia.es') return;
    ${SESSION_DOM_HELPERS}

    const evaluate = (force) => {
      const inShell = hasLoggedInShell();
      const hasNotice =
        hasExpiredInlineScript() ||
        Boolean(findStrictExpiredCloseEl()) ||
        (!inShell && Boolean(findSessionClosedCloseEl()));

      if (hasNotice) {
        const now = Date.now();
        if (force || !window.__cfLastNoticeSentAt || now - window.__cfLastNoticeSentAt > 2500) {
          window.__cfLastNoticeSentAt = now;
          window.ReactNativeWebView.postMessage(JSON.stringify({
            type: 'PASEN_PAGE_STATE',
            url: window.location.href,
            isLoggedIn: false,
            hasLogin: false,
            hasSessionClosedNotice: true,
            hasMobileLoginBtn: false
          }));
        }
        return true;
      }

      if (inShell) {
        if (force || !window.__cfSentLoggedIn) {
          window.__cfSentLoggedIn = true;
          window.ReactNativeWebView.postMessage(JSON.stringify({
            type: 'PASEN_PAGE_STATE',
            url: window.location.href,
            isLoggedIn: true,
            hasLogin: false,
            hasSessionClosedNotice: false,
            hasMobileLoginBtn: false
          }));
        }
        return true;
      }

      const hasLogin = Boolean(findVisiblePasswordInput());
      if (hasLogin) {
        if (force || !window.__cfSentHasLogin) {
          window.__cfSentHasLogin = true;
          window.ReactNativeWebView.postMessage(JSON.stringify({
            type: 'PASEN_PAGE_STATE',
            url: window.location.href,
            isLoggedIn: false,
            hasLogin: true,
            hasSessionClosedNotice: false,
            hasMobileLoginBtn: false
          }));
        }
        return true;
      }

      const mobileBtn = document.getElementById('dropdown-login-btn');
      const hasMobileLoginBtn = Boolean(mobileBtn && isVisible(mobileBtn));
      if (hasMobileLoginBtn) {
        if (force || !window.__cfSentMobileBtn) {
          window.__cfSentMobileBtn = true;
          window.ReactNativeWebView.postMessage(JSON.stringify({
            type: 'PASEN_PAGE_STATE',
            url: window.location.href,
            isLoggedIn: false,
            hasLogin: false,
            hasSessionClosedNotice: false,
            hasMobileLoginBtn: true
          }));
        }
        return false;
      }

      if (force) {
        window.ReactNativeWebView.postMessage(JSON.stringify({
          type: 'PASEN_PAGE_STATE',
          url: window.location.href,
          isLoggedIn: false,
          hasLogin: false,
          hasSessionClosedNotice: false,
          hasMobileLoginBtn: false
        }));
      }
      return false;
    };

    const ensureObserver = () => {
      if (window.__cfAuthObserver || !document.body) return;
      const obs = new MutationObserver(() => {
        if (window.__cfObsTimer) clearTimeout(window.__cfObsTimer);
        window.__cfObsTimer = setTimeout(() => {
          if (evaluate(false) && (window.__cfSentHasLogin || window.__cfSentLoggedIn)) {
            obs.disconnect();
            window.__cfAuthObserver = null;
          }
        }, 250);
      });
      obs.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['style', 'class', 'hidden', 'disabled'],
      });
      window.__cfAuthObserver = obs;
      setTimeout(() => {
        if (window.__cfAuthObserver === obs) {
          obs.disconnect();
          window.__cfAuthObserver = null;
        }
      }, 60000);
    };

    evaluate(true);
    if (!window.__cfSentHasLogin && !window.__cfSentLoggedIn) {
      ensureObserver();
    }
  } catch (err) {
    window.ReactNativeWebView.postMessage(JSON.stringify({
      type: 'PASEN_ERROR',
      message: String(err)
    }));
  }
})();
true;
`;

const PASEN_OPEN_MOBILE_LOGIN_SCRIPT = `
(function() {
  try {
    if (window.location.origin !== 'https://seneca.juntadeandalucia.es') return;
    if (window.__cfOpenedMobileDropdown) return;
    const btn = document.getElementById('dropdown-login-btn');
    if (!btn) return;
    const style = window.getComputedStyle(btn);
    const rect = btn.getBoundingClientRect();
    if (style.display === 'none' || style.visibility === 'hidden' || rect.width < 8 || rect.height < 8) {
      return;
    }
    window.__cfOpenedMobileDropdown = true;
    btn.click();
    window.ReactNativeWebView.postMessage(JSON.stringify({ type: 'MOBILE_DROPDOWN_CLICKED' }));
  } catch (_) {}
})();
true;
`;

const PASEN_CLOSE_SESSION_NOTICE_SCRIPT = `
(function() {
  try {
    if (window.location.origin !== 'https://seneca.juntadeandalucia.es') return;
    ${SESSION_DOM_HELPERS}

    const inShell = hasLoggedInShell();
    const fromExpiredScript = hasExpiredInlineScript();
    const strictCloseEl = findStrictExpiredCloseEl();
    const closeEl = strictCloseEl || (!inShell ? findSessionClosedCloseEl() : null);

    if (!fromExpiredScript && !closeEl) {
      window.ReactNativeWebView.postMessage(JSON.stringify({ type: 'SESSION_NOTICE_NOT_FOUND' }));
      return;
    }

    try {
      if (
        window.top &&
        window.top.Navegacion &&
        typeof window.top.Navegacion.cargarTodo === 'function'
      ) {
        window.top.Navegacion.cargarTodo('../');
        window.ReactNativeWebView.postMessage(JSON.stringify({
          type: 'SESSION_NOTICE_CLICKED',
          method: 'cargarTodo'
        }));
        return;
      }
    } catch (_) {}

    if (closeEl) {
      closeEl.click();
      window.ReactNativeWebView.postMessage(JSON.stringify({
        type: 'SESSION_NOTICE_CLICKED',
        method: 'click'
      }));
      return;
    }

    if (fromExpiredScript) {
      const target = new URL('../', window.location.href).href;
      if (/^https:\\/\\/seneca\\.juntadeandalucia\\.es\\//i.test(target)) {
        (window.top || window).location.href = target;
        window.ReactNativeWebView.postMessage(JSON.stringify({
          type: 'SESSION_NOTICE_CLICKED',
          method: 'redirect'
        }));
        return;
      }
    }

    window.ReactNativeWebView.postMessage(JSON.stringify({ type: 'SESSION_NOTICE_NOT_FOUND' }));
  } catch (err) {
    window.ReactNativeWebView.postMessage(JSON.stringify({
      type: 'PASEN_ERROR',
      message: String(err)
    }));
  }
})();
true;
`;

const MAX_AUTO_NAV_ATTEMPTS = 8;
const MAX_INFO_DISMISS_ATTEMPTS = 3;

function buildAutoNavToAbsencesScript(
  skipSteps: string[],
  allowDismissNotice: boolean
): string {
  const safeSkip = JSON.stringify(skipSteps);
  const safeAllowDismiss = allowDismissNotice ? 'true' : 'false';

  return `
  (function() {
    try {
      if (window.location.origin !== 'https://seneca.juntadeandalucia.es') return;
      ${SESSION_DOM_HELPERS}

      const skip = new Set(${safeSkip});

      if (${safeAllowDismiss}) {
        const inicioModal = findInicioAvisosModal();
        if (inicioModal) {
          const method = closeInicioAvisosModal(inicioModal);
          window.ReactNativeWebView.postMessage(JSON.stringify({
            type: 'AUTO_NAV_RESULT',
            clicked: true,
            step: 'dismiss_notice',
            method,
            label: 'Avisos (Última conexión)'
          }));
          return;
        }

        const noticeBtn = findInfoModalCloseEl();
        if (noticeBtn) {
          noticeBtn.el.click();
          window.ReactNativeWebView.postMessage(JSON.stringify({
            type: 'AUTO_NAV_RESULT',
            clicked: true,
            step: 'dismiss_notice',
            method: 'generic',
            label: noticeBtn.label
          }));
          return;
        }
      }

      let onFaltasPage = false;
      for (const doc of getDocs()) {
        const headers = Array.from(doc.querySelectorAll('.content-header h1, h1.title-md, h1.title-xl'));
        if (headers.some((h) => /faltas\\s+de\\s+asistencia/i.test(normalizeText(h.textContent || h.innerText)))) {
          onFaltasPage = true;
          break;
        }
      }
      if (onFaltasPage) {
        window.ReactNativeWebView.postMessage(JSON.stringify({
          type: 'AUTO_NAV_RESULT',
          clicked: false,
          onFaltasPage: true,
          url: window.location.href
        }));
        return;
      }

      if (!skip.has('menu_faltas')) {
        let hit = null;
        for (const doc of getDocs()) {
          const links = Array.from(doc.querySelectorAll('a[data-menulink]'));
          const byExact = links.find((el) =>
            /^faltas\\s+de\\s+asistencia$/i.test(normalizeText(el.textContent || el.innerText))
          );
          if (byExact) { hit = { el: byExact, doc }; break; }

          const byPartial = links.find((el) =>
            /faltas\\s+de\\s+asistencia/i.test(normalizeText(el.textContent || el.innerText))
          );
          if (byPartial) { hit = { el: byPartial, doc }; break; }

          const byId = doc.getElementById('h1448730216');
          if (byId && byId.hasAttribute('data-menulink')) { hit = { el: byId, doc }; break; }
        }

        if (hit) {
          const win = hit.doc.defaultView || window;
          const nav = win.Navegacion || (window.top && window.top.Navegacion);
          if (!nav || typeof nav.llamadaMenu !== 'function') {
            window.ReactNativeWebView.postMessage(JSON.stringify({
              type: 'AUTO_NAV_RESULT',
              clicked: false,
              onFaltasPage: false,
              reason: 'nav_not_ready',
              url: window.location.href
            }));
            return;
          }

          let method = 'llamadaMenu';
          try {
            nav.llamadaMenu(hit.el);
          } catch (_) {
            hit.el.click();
            method = 'click_fallback';
          }

          window.ReactNativeWebView.postMessage(JSON.stringify({
            type: 'AUTO_NAV_RESULT',
            clicked: true,
            step: 'menu_faltas',
            method,
            label: normalizeText(hit.el.textContent || hit.el.innerText) || 'Faltas de asistencia'
          }));
          return;
        }
      }

      if (!skip.has('ver_todas_faltas')) {
        if (typeof window.verTodasFaltas === 'function') {
          window.verTodasFaltas();
          window.ReactNativeWebView.postMessage(JSON.stringify({
            type: 'AUTO_NAV_RESULT',
            clicked: true,
            step: 'ver_todas_faltas',
            method: 'fn',
            label: 'Faltas de asistencia hoy'
          }));
          return;
        }
        for (const doc of getDocs()) {
          const tr = doc.querySelector('tr[onclick*="verTodasFaltas"]');
          if (tr) {
            const dWin = doc.defaultView || window;
            if (typeof dWin.verTodasFaltas === 'function') {
              dWin.verTodasFaltas();
            } else {
              tr.click();
            }
            window.ReactNativeWebView.postMessage(JSON.stringify({
              type: 'AUTO_NAV_RESULT',
              clicked: true,
              step: 'ver_todas_faltas',
              method: 'tr',
              label: 'Faltas de asistencia hoy'
            }));
            return;
          }
        }
      }

      window.ReactNativeWebView.postMessage(JSON.stringify({
        type: 'AUTO_NAV_RESULT',
        clicked: false,
        onFaltasPage: false,
        docsCount: getDocs().length,
        url: window.location.href
      }));
    } catch (err) {
      window.ReactNativeWebView.postMessage(JSON.stringify({
        type: 'AUTO_NAV_RESULT',
        clicked: false,
        error: String(err)
      }));
    }
  })();
  true;
  `;
}

interface PreviewItem extends ParsedAbsenceCandidate {
  alreadySaved: boolean;
}

interface SyncBanner {
  kind: 'ok' | 'warn' | 'error';
  text: string;
}

type AutoLoginPhase = 'IDLE' | 'RUNNING' | 'DRY_RUN_DONE' | 'SUBMITTED' | 'FAILED';

function formatLastSync(iso: string | null): string {
  if (!iso) return 'Nunca';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('es-ES', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function shortenUrl(url: string): string {
  return url.replace(/^https:\/\//i, '').slice(0, 56) + (url.length > 64 ? '…' : '');
}

export default function SyncScreen() {
  const db = useSQLiteContext();
  const webViewRef = useRef<WebView>(null);

  const modeRef = useRef<'MENU' | 'WEBVIEW' | 'PREVIEW'>('MENU');
  const showWebViewRef = useRef(false);
  const promptedFailureRef = useRef(false);
  const modulesRef = useRef<ModuleItem[]>([]);
  const existingKeysRef = useRef<Set<string>>(new Set());
  const existingNonFullDayHoursRef = useRef(new Map());  
  const weeklyScheduleRef = useRef<WeeklySchedule>({});
  const autoLoginEnabledRef = useRef(false);
  const autoLoginPausedRef = useRef(false);
  const savedCredsRef = useRef<SavedCredentials | null>(null);
  const triedAutoLoginRef = useRef(false);
  const openedMobileDropdownRef = useRef(false);
  const autoLoginPhaseRef = useRef<AutoLoginPhase>('IDLE');
  const autoNavActiveRef = useRef(false);
  const autoNavAttemptsRef = useRef(0);
  const infoDismissCountRef = useRef(0);
  const autoNavClickedRef = useRef<Set<string>>(new Set());
  const closeNoticeCountRef = useRef(0);
  const lastCloseClickAtRef = useRef(0);
  const lastExtractWasManualRef = useRef(false);
  const lastProbedUrlRef = useRef('');
  const extractTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reprobeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reprobeFallbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const syncTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [courseId, setCourseId] = useState<number>(1);
  const [modules, setModules] = useState<ModuleItem[]>([]);
  const [mode, setMode] = useState<'MENU' | 'WEBVIEW' | 'PREVIEW'>('MENU');
  const [showWebView, setShowWebView] = useState(false);

  const [weeklySchedule, setWeeklySchedule] = useState<WeeklySchedule>({});
  const [showScheduleEditor, setShowScheduleEditor] = useState(false);
  const [selectedWeekday, setSelectedWeekday] = useState<number>(1);
  const [previewWarning, setPreviewWarning] = useState<string | null>(null);

  const [lastUrl, setLastUrl] = useState<string | null>(null);
  const [lastSync, setLastSync] = useState<string | null>(null);
  const [syncBanner, setSyncBanner] = useState<SyncBanner | null>(null);
  const [autoLoginEnabled, setAutoLoginEnabled] = useState(false);
  const [autoLoginPaused, setAutoLoginPaused] = useState(false);
  const [savedCreds, setSavedCreds] = useState<SavedCredentials | null>(null);

  const [showCredForm, setShowCredForm] = useState(false);
  const [userDraft, setUserDraft] = useState('');
  const [passDraft, setPassDraft] = useState('');
  const [hidePass, setHidePass] = useState(true);

  const [webSourceUrl, setWebSourceUrl] = useState(PASEN_URL);
  const [currentWebUrl, setCurrentWebUrl] = useState(PASEN_URL);
  const [webLoading, setWebLoading] = useState(false);
  const [webStatus, setWebStatus] = useState('Listo para conectar.');

  const [pending, setPending] = useState<PreviewItem[]>([]);
  const [pendingSource, setPendingSource] = useState<AbsenceSource>('PASEN_WEBVIEW');
  const [skippedAlreadySaved, setSkippedAlreadySaved] = useState(0);

  const clearExtractTimer = useCallback(() => {
    if (extractTimerRef.current) {
      clearTimeout(extractTimerRef.current);
      extractTimerRef.current = null;
    }
  }, []);

  const clearReprobeTimers = useCallback(() => {
    if (reprobeTimerRef.current) {
      clearTimeout(reprobeTimerRef.current);
      reprobeTimerRef.current = null;
    }
    if (reprobeFallbackTimerRef.current) {
      clearTimeout(reprobeFallbackTimerRef.current);
      reprobeFallbackTimerRef.current = null;
    }
  }, []);

  const clearSyncTimeout = useCallback(() => {
    if (syncTimeoutRef.current) {
      clearTimeout(syncTimeoutRef.current);
      syncTimeoutRef.current = null;
    }
  }, []);

  const closeWebView = useCallback(() => {
    clearExtractTimer();
    clearReprobeTimers();
    clearSyncTimeout();
    autoNavActiveRef.current = false;
    showWebViewRef.current = false;
    setShowWebView(false);
    modeRef.current = 'MENU';
    setMode('MENU');
  }, [clearExtractTimer, clearReprobeTimers, clearSyncTimeout]);

  const revealWebView = useCallback(
    (statusMsg?: string) => {
      clearSyncTimeout();
      showWebViewRef.current = true;
      setShowWebView(true);
      if (statusMsg) setWebStatus(statusMsg);
      webViewRef.current?.injectJavaScript(PASEN_DISMISS_INICIO_MODAL_SCRIPT);
    },
    [clearSyncTimeout]
  );

  const startSyncTimeout = useCallback(() => {
    clearSyncTimeout();
    syncTimeoutRef.current = setTimeout(() => {
      if (modeRef.current !== 'WEBVIEW' || showWebViewRef.current || promptedFailureRef.current) {
        return;
      }
      promptedFailureRef.current = true;
      Alert.alert(
        'Séneca está tardando',
        'No se ha podido completar la comprobación automática a tiempo.',
        [
          { text: 'Cancelar', style: 'cancel', onPress: closeWebView },
          {
            text: 'Ver portal',
            onPress: () => revealWebView('Revisa el portal o pulsa «Importar ahora».'),
          },
        ]
      );
    }, SYNC_TIMEOUT_MS);
  }, [clearSyncTimeout, closeWebView, revealWebView]);

  useEffect(() => {
    return () => {
      clearExtractTimer();
      clearReprobeTimers();
      clearSyncTimeout();
    };
  }, [clearExtractTimer, clearReprobeTimers, clearSyncTimeout]);

  const loadState = useCallback(async () => {
    const bundle = await loadActiveCourseBundle(db);
    const [storedUrl, storedSync, storedAutoLogin, storedPaused, storedSchedule, creds] =
      await Promise.all([
        getSetting(db, KEY_LAST_URL),
        getSetting(db, KEY_LAST_SYNC),
        getSetting(db, KEY_AUTO_LOGIN),
        getSetting(db, KEY_AUTO_LOGIN_PAUSED),
        getSetting(db, scheduleSettingKey(bundle.course.id)),
        loadCredentials(),
      ]);

    const keys = new Set<string>();
    const nonFullDayHours = new Map<string, number>();
    const validModuleIds = new Set<number>(bundle.modules.map((m) => m.id));

    for (const a of bundle.absences) {
      if (a.externalKey) keys.add(a.externalKey);

      const rec = a as unknown as Record<string, unknown>;
      const extKey = typeof rec.externalKey === 'string' ? rec.externalKey : '';
      const modId = typeof rec.moduleId === 'number' ? rec.moduleId : null;
      const dateVal = typeof rec.date === 'string' ? rec.date : '';
      const hrs = typeof rec.hours === 'number' ? rec.hours : 0;
      if (modId !== null && dateVal && hrs > 0 && !extKey.startsWith(FULL_DAY_KEY_PREFIX)) {
        const normDay = expandDateToSchoolDays(dateVal)[0] ?? dateVal;
        const k = `${normDay}#${modId}`;
        nonFullDayHours.set(k, (nonFullDayHours.get(k) ?? 0) + hrs);
      }
    }

    const parsedSchedule = parseWeeklySchedule(storedSchedule, validModuleIds);
    const enabled = storedAutoLogin === '1' && Boolean(creds);
    const paused = storedPaused === '1';

    setCourseId(bundle.course.id);
    setModules(bundle.modules);
    modulesRef.current = bundle.modules;
    existingKeysRef.current = keys;
    existingNonFullDayHoursRef.current = nonFullDayHours;

    setWeeklySchedule(parsedSchedule);
    weeklyScheduleRef.current = parsedSchedule;

    setLastUrl(storedUrl);
    setLastSync(storedSync);
    setSavedCreds(creds);
    savedCredsRef.current = creds;
    setAutoLoginEnabled(enabled);
    autoLoginEnabledRef.current = enabled;
    setAutoLoginPaused(paused);
    autoLoginPausedRef.current = paused;
  }, [db]);

  useFocusEffect(
    useCallback(() => {
      void loadState().catch((err) => {
        if (__DEV__) console.error('[SenecaSync] loadState error:', err);
      });
    }, [loadState])
  );

  const updateModuleDayHours = async (weekday: number, moduleId: number, delta: number) => {
    const prev = weeklyScheduleRef.current;
    const prevDay = { ...(prev[weekday] ?? {}) };
    const nextHours = Math.max(0, Math.min(8, (prevDay[moduleId] ?? 0) + delta));
    if (nextHours === 0) {
      delete prevDay[moduleId];
    } else {
      prevDay[moduleId] = nextHours;
    }
    const next: WeeklySchedule = { ...prev };
    if (Object.keys(prevDay).length === 0) {
      delete next[weekday];
    } else {
      next[weekday] = prevDay;
    }
    weeklyScheduleRef.current = next;
    setWeeklySchedule(next);
    await setSetting(db, scheduleSettingKey(courseId), JSON.stringify(next));
  };

  const clearWeekdaySchedule = async (weekday: number) => {
    const next: WeeklySchedule = { ...weeklyScheduleRef.current };
    delete next[weekday];
    weeklyScheduleRef.current = next;
    setWeeklySchedule(next);
    await setSetting(db, scheduleSettingKey(courseId), JSON.stringify(next));
  };

  const openScheduleForDates = useCallback((isoDates: string[]) => {
    if (isoDates.length > 0) {
      const first = parseSingleDate(isoDates[0]);
      if (first) {
        const dow = first.getDay();
        if (dow >= 1 && dow <= 5) {
          setSelectedWeekday(dow);
        }
      }
    }
    setShowScheduleEditor(true);
  }, []);

  const buildPreviewItems = (candidates: ParsedAbsenceCandidate[]): PreviewItem[] => {
    const seen = new Set<string>();
    const items: PreviewItem[] = [];
    for (const c of candidates) {
      if (seen.has(c.externalKey)) continue;
      seen.add(c.externalKey);
      items.push({
        ...c,
        alreadySaved: existingKeysRef.current.has(c.externalKey),
      });
    }
    return items;
  };

  const scheduleAutoExtract = useCallback(
    (delayMs = 900) => {
      clearExtractTimer();
      extractTimerRef.current = setTimeout(() => {
        lastExtractWasManualRef.current = false;
        webViewRef.current?.injectJavaScript(PASEN_EXTRACT_SCRIPT);
      }, delayMs);
    },
    [clearExtractTimer]
  );

  const tryContinueAutoNav = useCallback(() => {
    if (!autoNavActiveRef.current) {
      setWebStatus('Navega hasta la tabla de Faltas de asistencia.');
      return;
    }

    if (autoNavAttemptsRef.current >= MAX_AUTO_NAV_ATTEMPTS) {
      autoNavActiveRef.current = false;
      const openedFaltas =
        autoNavClickedRef.current.has('menu_faltas') ||
        autoNavClickedRef.current.has('ver_todas_faltas');

      if (!showWebViewRef.current) {
        clearSyncTimeout();
        if (!promptedFailureRef.current) {
          promptedFailureRef.current = true;
          Alert.alert(
            openedFaltas ? 'Sin faltas detectadas' : 'No se pudo abrir Faltas',
            openedFaltas
              ? 'Se abrió el apartado de Faltas, pero no se encontraron filas reconocibles.'
              : 'No se encontró automáticamente el acceso a Faltas de asistencia.',
            [
              { text: 'Cerrar', style: 'cancel', onPress: closeWebView },
              {
                text: 'Ver portal',
                onPress: () =>
                  revealWebView(
                    openedFaltas
                      ? 'Apartado de Faltas abierto. Si ya ves la tabla, pulsa «Importar ahora».'
                      : 'Entra manualmente en Faltas desde el menú.'
                  ),
              },
            ]
          );
        }
        return;
      }

      setWebStatus(
        openedFaltas
          ? 'Apartado de Faltas abierto. Si ya ves la tabla, pulsa «Importar ahora».'
          : 'No se pudo abrir Faltas automáticamente. Entra manualmente desde el menú.'
      );
      return;
    }

    autoNavAttemptsRef.current += 1;
    if (
      autoNavClickedRef.current.has('menu_faltas') ||
      autoNavClickedRef.current.has('ver_todas_faltas')
    ) {
      setWebStatus('Comprobando la tabla de faltas…');
    } else {
      setWebStatus('Accediendo a tus faltas…');
    }

    webViewRef.current?.injectJavaScript(
      buildAutoNavToAbsencesScript(
        Array.from(autoNavClickedRef.current),
        infoDismissCountRef.current < MAX_INFO_DISMISS_ATTEMPTS
      )
    );
  }, [clearSyncTimeout, closeWebView, revealWebView]);

  const scheduleReprobe = useCallback(() => {
    clearReprobeTimers();
    reprobeTimerRef.current = setTimeout(() => {
      webViewRef.current?.injectJavaScript(PASEN_LOGIN_PROBE_SCRIPT);
    }, 1000);
    reprobeFallbackTimerRef.current = setTimeout(() => {
      webViewRef.current?.injectJavaScript(PASEN_LOGIN_PROBE_SCRIPT);
    }, 2600);
  }, [clearReprobeTimers]);

  const handleManualExtract = () => {
    clearExtractTimer();
    autoNavActiveRef.current = false;
    lastExtractWasManualRef.current = true;
    setWebStatus('Leyendo tabla de faltas visible...');
    webViewRef.current?.injectJavaScript(PASEN_EXTRACT_SCRIPT);
  };

  const navigateWebView = (targetUrl: string) => {
    if (!STRICT_SENECA_ORIGIN_RE.test(targetUrl)) return;
    clearExtractTimer();
    clearReprobeTimers();
    autoNavActiveRef.current = false;
    lastProbedUrlRef.current = '';
    setCurrentWebUrl(targetUrl);
    setWebStatus('Navegando...');
    webViewRef.current?.injectJavaScript(
      `window.location.href = ${JSON.stringify(targetUrl)}; true;`
    );
  };

  const openWebView = () => {
    clearExtractTimer();
    clearReprobeTimers();
    clearSyncTimeout();
    setSyncBanner(null);
    setPreviewWarning(null);
    promptedFailureRef.current = false;
    triedAutoLoginRef.current = false;
    openedMobileDropdownRef.current = false;
    autoLoginPhaseRef.current = 'IDLE';
    autoNavActiveRef.current = true;
    autoNavAttemptsRef.current = 0;
    infoDismissCountRef.current = 0;
    autoNavClickedRef.current.clear();
    closeNoticeCountRef.current = 0;
    lastCloseClickAtRef.current = 0;
    lastExtractWasManualRef.current = false;
    lastProbedUrlRef.current = '';

    const startVisible = AUTO_LOGIN_DRY_RUN;
    const target = lastUrl && STRICT_SENECA_ORIGIN_RE.test(lastUrl) ? lastUrl : PASEN_URL;
    setWebSourceUrl(target);
    setCurrentWebUrl(target);
    setWebStatus('Conectando con Séneca…');
    showWebViewRef.current = startVisible;
    setShowWebView(startVisible);
    modeRef.current = 'WEBVIEW';
    setMode('WEBVIEW');

    if (!startVisible) {
      startSyncTimeout();
    }
  };

  const runProbeForUrl = (url: string) => {
    if (!STRICT_SENECA_ORIGIN_RE.test(url)) return;
    lastProbedUrlRef.current = url;
    webViewRef.current?.injectJavaScript(PASEN_LOGIN_PROBE_SCRIPT);
  };

  const handleNavStateChange = (navState: WebViewNavigation) => {
    if (navState.url) {
      setCurrentWebUrl(navState.url);
    }
    if (
      !navState.loading &&
      navState.url &&
      STRICT_SENECA_ORIGIN_RE.test(navState.url) &&
      navState.url !== lastProbedUrlRef.current
    ) {
      runProbeForUrl(navState.url);
    }
  };

  const handleWebViewMessage = async (event: WebViewMessageEvent) => {
    try {
      const payload = JSON.parse(event.nativeEvent.data);

      if (payload.type === 'PASEN_ERROR' || payload.type === 'LOGIN_ERROR') {
        if (payload.type === 'LOGIN_ERROR') {
          autoLoginPhaseRef.current = 'FAILED';
        }
        const errMsg = `Error: ${payload.message ?? 'no se pudo leer la página.'}`;
        setWebStatus(errMsg);
        if (!showWebViewRef.current && !promptedFailureRef.current) {
          clearSyncTimeout();
          promptedFailureRef.current = true;
          Alert.alert('Error al sincronizar', payload.message ?? 'No se pudo leer la página.', [
            { text: 'Cerrar', style: 'cancel', onPress: closeWebView },
            { text: 'Ver portal', onPress: () => revealWebView(errMsg) },
          ]);
        } else if (lastExtractWasManualRef.current) {
          Alert.alert('Error al leer la página', payload.message ?? 'Error desconocido');
        }
        return;
      }

      if (payload.type === 'LOGIN_INFO_ALERT') {
        if (__DEV__) console.log('[SenecaSync] LOGIN_INFO_ALERT', payload);
        setWebStatus('Accediendo a tus faltas…');
        return;
      }

      if (payload.type === 'MOBILE_DROPDOWN_CLICKED') {
        if (!triedAutoLoginRef.current && autoLoginPhaseRef.current === 'IDLE') {
          setWebStatus('Iniciando sesión en Séneca…');
          scheduleReprobe();
        }
        return;
      }

      if (payload.type === 'LOGIN_DRY_RUN') {
        clearReprobeTimers();
        clearSyncTimeout();
        autoLoginPhaseRef.current = 'DRY_RUN_DONE';
        const msg = `DRY_RUN OK (NO enviado) · forms=${payload.formsCount ?? '?'} isForm0=${payload.isForm0 ?? '?'} formId="${payload.formId ?? ''}" user=${payload.userLen}/${payload.expectedUserLen} pass=${payload.passLen}/${payload.expectedPassLen} btn=${payload.btnId ?? '?'}`;
        if (__DEV__) console.log('[SenecaSync]', msg, payload);
        setWebStatus(msg);
        return;
      }

      if (payload.type === 'LOGIN_FILL_FAILED') {
        clearReprobeTimers();
        clearSyncTimeout();
        autoLoginPhaseRef.current = 'FAILED';
        const msg = `Auto-login detenido: ${payload.reason} [forms=${payload.formsCount ?? '?'}, isForm0=${payload.isForm0 ?? '?'}, u=${payload.userLen ?? '?'}, p=${payload.passLen ?? '?'}]`;
        if (__DEV__) console.log('[SenecaSync]', msg, payload);
        setWebStatus(msg);
        if (!showWebViewRef.current && !promptedFailureRef.current) {
          promptedFailureRef.current = true;
          Alert.alert('No se pudo rellenar el acceso', 'Abre el portal para iniciar sesión a mano.', [
            { text: 'Cerrar', style: 'cancel', onPress: closeWebView },
            { text: 'Ver portal', onPress: () => revealWebView(msg) },
          ]);
        }
        return;
      }

      if (payload.type === 'LOGIN_SUBMITTED') {
        clearReprobeTimers();
        autoLoginPhaseRef.current = 'SUBMITTED';
        const debugMsg = `Enviado (${payload.userField}/${payload.passField}, u=${payload.userLen}, p=${payload.passLen}, isForm0=${payload.isForm0}). Esperando respuesta...`;
        if (__DEV__) console.log('[SenecaSync]', debugMsg, payload);
        setWebStatus(showWebViewRef.current ? debugMsg : 'Iniciando sesión en Séneca…');
        return;
      }

      if (payload.type === 'LOGIN_RESULT') {
        if (__DEV__) console.log('[SenecaSync] LOGIN_RESULT', payload);
        if (payload.isError) {
          clearSyncTimeout();
          await setSetting(db, KEY_AUTO_LOGIN_PAUSED, '1');
          autoLoginPausedRef.current = true;
          setAutoLoginPaused(true);
          autoLoginPhaseRef.current = 'FAILED';
          const text = `Séneca rechazó el acceso: "${payload.text}".`;
          setWebStatus(`${text} Auto-login pausado.`);
          setSyncBanner({ kind: 'error', text: `${text} Auto-login en pausa.` });
          if (!showWebViewRef.current) {
            closeWebView();
            Alert.alert('Acceso rechazado', `${text}\n\nActualiza tus credenciales para volver a intentarlo.`);
          }
        } else {
          await deleteSetting(db, KEY_AUTO_LOGIN_PAUSED);
          autoLoginPausedRef.current = false;
          setAutoLoginPaused(false);
          setWebStatus(showWebViewRef.current ? `Respuesta de Séneca: ${payload.text}` : 'Accediendo a tus faltas…');
        }
        return;
      }

      if (payload.type === 'NO_LOGIN_FORM') {
        scheduleAutoExtract();
        return;
      }

      if (payload.type === 'AUTO_NAV_RESULT') {
        if (__DEV__) console.log('[SenecaSync] AUTO_NAV_RESULT', payload);
        if (payload.clicked) {
          if (payload.step === 'dismiss_notice') {
            infoDismissCountRef.current += 1;
            setWebStatus(
              showWebViewRef.current ? `Cerrando aviso "${payload.label}"...` : 'Accediendo a tus faltas…'
            );
            scheduleAutoExtract(900);
          } else {
            if (typeof payload.step === 'string') {
              autoNavClickedRef.current.add(payload.step);
            }
            setWebStatus(
              showWebViewRef.current ? `Abriendo "${payload.label}"...` : 'Cargando tus faltas…'
            );
            scheduleAutoExtract(1800);
          }
        } else if (
          autoNavActiveRef.current &&
          autoNavAttemptsRef.current < MAX_AUTO_NAV_ATTEMPTS
        ) {
          if (
            payload.onFaltasPage ||
            autoNavClickedRef.current.has('menu_faltas') ||
            autoNavClickedRef.current.has('ver_todas_faltas')
          ) {
            setWebStatus('Comprobando la tabla de faltas…');
          }
          scheduleAutoExtract(1400);
        } else {
          autoNavActiveRef.current = false;
          const openedFaltas =
            payload.onFaltasPage ||
            autoNavClickedRef.current.has('menu_faltas') ||
            autoNavClickedRef.current.has('ver_todas_faltas');

          if (!showWebViewRef.current) {
            clearSyncTimeout();
            if (!promptedFailureRef.current) {
              promptedFailureRef.current = true;
              Alert.alert(
                openedFaltas ? 'Sin faltas detectadas' : 'No se pudo abrir Faltas',
                openedFaltas
                  ? 'Se abrió el apartado de Faltas, pero no se encontraron filas reconocibles.'
                  : 'No se encontró automáticamente el acceso a Faltas de asistencia.',
                [
                  { text: 'Cerrar', style: 'cancel', onPress: closeWebView },
                  {
                    text: 'Ver portal',
                    onPress: () =>
                      revealWebView(
                        openedFaltas
                          ? 'Apartado de Faltas abierto. Si ya ves la tabla, pulsa «Importar ahora».'
                          : 'Entra manualmente desde el menú.'
                      ),
                  },
                ]
              );
            }
            return;
          }

          setWebStatus(
            openedFaltas
              ? 'Apartado de Faltas abierto. Si ya ves la tabla, pulsa «Importar ahora».'
              : 'No se encontró el acceso directo a Faltas. Entra manualmente desde el menú.'
          );
        }
        return;
      }

      if (payload.type === 'SESSION_NOTICE_CLICKED') {
        lastProbedUrlRef.current = '';
        openedMobileDropdownRef.current = false;
        setWebStatus(
          showWebViewRef.current
            ? `Aviso cerrado (${payload.method ?? 'ok'}). Cargando pantalla de acceso...`
            : 'Renovando sesión…'
        );
        scheduleReprobe();
        return;
      }

      if (payload.type === 'SESSION_NOTICE_NOT_FOUND') {
        lastProbedUrlRef.current = '';
        scheduleReprobe();
        return;
      }

      if (payload.type === 'PASEN_PAGE_STATE') {
        if (payload.hasSessionClosedNotice) {
          clearExtractTimer();
          const now = Date.now();
          if (closeNoticeCountRef.current < 2 && now - lastCloseClickAtRef.current > 2500) {
            closeNoticeCountRef.current += 1;
            lastCloseClickAtRef.current = now;
            setWebStatus('Renovando sesión en Séneca…');
            webViewRef.current?.injectJavaScript(PASEN_CLOSE_SESSION_NOTICE_SCRIPT);
          } else if (closeNoticeCountRef.current >= 2) {
            clearSyncTimeout();
            if (!showWebViewRef.current && !promptedFailureRef.current) {
              promptedFailureRef.current = true;
              Alert.alert(
                'Aviso de sesión pendiente',
                'No se pudo cerrar el aviso automáticamente.',
                [
                  { text: 'Cerrar', style: 'cancel', onPress: closeWebView },
                  {
                    text: 'Ver portal',
                    onPress: () => revealWebView('Pulsa "Cerrar" en el aviso de Séneca para volver al acceso.'),
                  },
                ]
              );
            } else {
              setWebStatus('Pulsa "Cerrar" en el aviso de Séneca para volver al acceso.');
            }
          }
          return;
        }

        if (payload.isLoggedIn) {
          clearReprobeTimers();
          closeNoticeCountRef.current = 0;
          setWebStatus(
            autoNavActiveRef.current
              ? 'Accediendo a tus faltas…'
              : 'Comprobando si hay faltas nuevas…'
          );
          scheduleAutoExtract(autoNavActiveRef.current ? 650 : 900);
          return;
        }

        if (payload.hasLogin) {
          clearExtractTimer();
          clearReprobeTimers();
          if (
            autoLoginPhaseRef.current === 'RUNNING' ||
            autoLoginPhaseRef.current === 'DRY_RUN_DONE' ||
            autoLoginPhaseRef.current === 'FAILED'
          ) {
            return;
          }
          if (autoLoginPausedRef.current) {
            clearSyncTimeout();
            if (!showWebViewRef.current && !promptedFailureRef.current) {
              promptedFailureRef.current = true;
              Alert.alert(
                'Auto-login en pausa',
                'El acceso automático está pausado tras un fallo previo.',
                [
                  { text: 'Cerrar', style: 'cancel', onPress: closeWebView },
                  {
                    text: 'Iniciar a mano',
                    onPress: () =>
                      revealWebView('Inicia sesión a mano o actualiza tus credenciales en el menú.'),
                  },
                ]
              );
            } else {
              setWebStatus(
                'Auto-login en pausa tras un fallo previo. Actualiza tus credenciales o inicia sesión a mano.'
              );
            }
          } else if (
            autoLoginEnabledRef.current &&
            savedCredsRef.current &&
            !triedAutoLoginRef.current
          ) {
            triedAutoLoginRef.current = true;
            autoLoginPhaseRef.current = 'RUNNING';
            setWebStatus(
              AUTO_LOGIN_DRY_RUN
                ? 'Probando relleno (DRY_RUN, sin enviar)...'
                : 'Iniciando sesión en Séneca…'
            );
            webViewRef.current?.injectJavaScript(
              buildPasenAutoLoginScript(
                savedCredsRef.current.username,
                savedCredsRef.current.password,
                { dryRun: AUTO_LOGIN_DRY_RUN }
              )
            );
          } else if (
            autoLoginEnabledRef.current &&
            autoLoginPhaseRef.current === 'SUBMITTED'
          ) {
            clearSyncTimeout();
            if (!showWebViewRef.current && !promptedFailureRef.current) {
              promptedFailureRef.current = true;
              Alert.alert(
                'No se pudo iniciar sesión',
                'Séneca volvió a la pantalla de acceso. Revisa tus credenciales o entra manualmente.',
                [
                  { text: 'Cerrar', style: 'cancel', onPress: closeWebView },
                  {
                    text: 'Ver portal',
                    onPress: () =>
                      revealWebView('Séneca volvió al acceso. Revisa las credenciales o entra a mano.'),
                  },
                ]
              );
            } else {
              setWebStatus(
                'Séneca volvió al acceso. Revisa las credenciales guardadas o inicia sesión a mano.'
              );
            }
          } else {
            revealWebView('Inicia sesión en el portal oficial para revisar tus faltas.');
          }
          return;
        }

        if (payload.hasMobileLoginBtn) {
          clearExtractTimer();
          if (autoLoginPausedRef.current) {
            clearSyncTimeout();
            if (!showWebViewRef.current && !promptedFailureRef.current) {
              promptedFailureRef.current = true;
              Alert.alert(
                'Auto-login en pausa',
                'El acceso automático está pausado tras un fallo previo.',
                [
                  { text: 'Cerrar', style: 'cancel', onPress: closeWebView },
                  {
                    text: 'Iniciar a mano',
                    onPress: () =>
                      revealWebView('Pulsa "Acceso a Séneca" para iniciar sesión a mano.'),
                  },
                ]
              );
            } else {
              setWebStatus(
                'Auto-login en pausa tras un fallo previo. Pulsa "Acceso a Séneca" para entrar a mano.'
              );
            }
          } else if (
            autoLoginEnabledRef.current &&
            savedCredsRef.current &&
            !triedAutoLoginRef.current &&
            !openedMobileDropdownRef.current
          ) {
            openedMobileDropdownRef.current = true;
            setWebStatus('Iniciando sesión en Séneca…');
            webViewRef.current?.injectJavaScript(PASEN_OPEN_MOBILE_LOGIN_SCRIPT);
          } else if (!autoLoginEnabledRef.current) {
            revealWebView('Pulsa "Acceso a Séneca" en el portal oficial para iniciar sesión.');
          }
          return;
        }

        setWebStatus('Comprobando si hay faltas nuevas…');
        scheduleAutoExtract();
        return;
      }

      if (payload.type === 'PASEN_ROWS') {
        const isManual = lastExtractWasManualRef.current;
        const rawParsed = parsePasenPayload(payload.rows, modulesRef.current);
        const { items: parsed, unconfiguredDates } = expandFullDayAbsences(
          rawParsed,
          modulesRef.current,
          weeklyScheduleRef.current,
          existingNonFullDayHoursRef.current
        );

        if (__DEV__) {
          console.log('[SenecaSync] PASEN_ROWS', {
            rawCount: Array.isArray(payload.rows) ? payload.rows.length : -1,
            parsedCount: rawParsed.length,
            expandedCount: parsed.length,
            unconfiguredDates,
            sample: parsed.slice(0, 3),
          });
        }

        if (parsed.length === 0) {
          if (isManual) {
            Alert.alert(
              'Sin filas detectadas',
              'Entra en "Seguimiento del curso / Faltas de asistencia" para que la tabla esté visible.'
            );
            setWebStatus('Navega hasta la tabla de Faltas de asistencia.');
          } else {
            tryContinueAutoNav();
          }
          return;
        }

        const items = buildPreviewItems(parsed);
        const matchedItems = items.filter((i) => i.matchedModuleId !== null);
        const newMatched = matchedItems.filter((i) => !i.alreadySaved);

        if (!isManual) {
          if (matchedItems.length === 0 && unconfiguredDates.length === 0) {
            tryContinueAutoNav();
            return;
          }

          autoNavActiveRef.current = false;
          clearReprobeTimers();
          clearExtractTimer();
          clearSyncTimeout();
          closeNoticeCountRef.current = 0;

          if (typeof payload.url === 'string' && STRICT_SENECA_ORIGIN_RE.test(payload.url)) {
            await setSetting(db, KEY_LAST_URL, payload.url);
            setLastUrl(payload.url);
          }

          const nowIso = new Date().toISOString();
          await setSetting(db, KEY_LAST_SYNC, nowIso);
          setLastSync(nowIso);

          if (unconfiguredDates.length > 0 && newMatched.length === 0) {
            const datesLabel = unconfiguredDates.slice(0, 4).join(', ');
            const extra = unconfiguredDates.length > 4 ? ` (+${unconfiguredDates.length - 4})` : '';
            const msg = `Configura tu horario semanal para repartir las faltas de día completo (${datesLabel}${extra}).`;
            setSyncBanner({ kind: 'warn', text: msg });
            openScheduleForDates(unconfiguredDates);
            closeWebView();
            Alert.alert('Falta configurar el horario', msg);
            return;
          }

          if (newMatched.length === 0) {
            const savedCount = matchedItems.length;
            const msg =
              savedCount === 1
                ? 'No hay faltas nuevas (1 ya guardada).'
                : `No hay faltas nuevas (${savedCount} ya guardadas).`;
            setSyncBanner({ kind: 'ok', text: `Todo al día · ${msg}` });
            showWebViewRef.current = false;
            setShowWebView(false);
            modeRef.current = 'MENU';
            setMode('MENU');
            Alert.alert('Todo al día', msg);
            return;
          }

          setPreviewWarning(
            unconfiguredDates.length > 0
              ? `Hay días completos sin horario configurado (${unconfiguredDates.slice(0, 3).join(', ')}). Configúralo en el menú para incluirlos.`
              : null
          );
          setPendingSource('PASEN_WEBVIEW');
          setPending(newMatched);
          setSkippedAlreadySaved(matchedItems.length - newMatched.length);
          modeRef.current = 'PREVIEW';
          setMode('PREVIEW');
          return;
        }

        if (
          matchedItems.length > 0 &&
          typeof payload.url === 'string' &&
          STRICT_SENECA_ORIGIN_RE.test(payload.url)
        ) {
          closeNoticeCountRef.current = 0;
          await setSetting(db, KEY_LAST_URL, payload.url);
          setLastUrl(payload.url);
        }

        clearExtractTimer();
        clearReprobeTimers();
        clearSyncTimeout();
        setPreviewWarning(
          unconfiguredDates.length > 0
            ? `Falta configurar el horario semanal para los días completos: ${unconfiguredDates.slice(0, 3).join(', ')}.`
            : null
        );
        setPendingSource('PASEN_WEBVIEW');
        setPending(items);
        setSkippedAlreadySaved(items.filter((i) => i.alreadySaved).length);
        modeRef.current = 'PREVIEW';
        setMode('PREVIEW');
      }
    } catch (err) {
      if (__DEV__) console.error('[SenecaSync] handleWebViewMessage error:', err);
      if (lastExtractWasManualRef.current) {
        Alert.alert('Respuesta inválida del WebView', String(err));
      }
    }
  };

  const handleCsvImport = async () => {
    const rawParsed = await pickAndParseCsv(modules);
    if (rawParsed.length === 0) {
      Alert.alert(
        'Sin datos',
        'No se encontraron filas válidas en el CSV (fecha;modulo;horas;justificada;motivo).'
      );
      return;
    }
    const { items: parsed, unconfiguredDates } = expandFullDayAbsences(
      rawParsed,
      modules,
      weeklyScheduleRef.current,
      existingNonFullDayHoursRef.current
    );
    const items = buildPreviewItems(parsed);
    setPreviewWarning(
      unconfiguredDates.length > 0
        ? `Falta configurar el horario semanal para los días completos: ${unconfiguredDates.slice(0, 3).join(', ')}.`
        : null
    );
    setPendingSource('CSV');
    setPending(items);
    setSkippedAlreadySaved(items.filter((i) => i.alreadySaved).length);
    modeRef.current = 'PREVIEW';
    setMode('PREVIEW');
  };

  const confirmImport = async () => {
    let inserted = 0;
    let skipped = 0;

    for (const item of pending) {
      if (!item.matchedModuleId || item.alreadySaved) {
        skipped += 1;
        continue;
      }
      const ok = await addAbsence(db, {
        courseId,
        moduleId: item.matchedModuleId,
        date: item.date,
        hours: item.hours,
        justified: item.justified,
        note: item.note,
        source: pendingSource,
        externalKey: item.externalKey,
      });
      if (ok) {
        inserted += 1;
        existingKeysRef.current.add(item.externalKey);
        if (!item.externalKey.startsWith(FULL_DAY_KEY_PREFIX)) {
          const normDay = expandDateToSchoolDays(item.date)[0] ?? item.date;
          const k = `${normDay}#${item.matchedModuleId}`;
          existingNonFullDayHoursRef.current.set(
            k,
            (existingNonFullDayHoursRef.current.get(k) ?? 0) + item.hours
          );
        }
      } else {
        skipped += 1;
      }
    }

    if (pendingSource === 'PASEN_WEBVIEW') {
      const nowIso = new Date().toISOString();
      await setSetting(db, KEY_LAST_SYNC, nowIso);
      setLastSync(nowIso);
      setSyncBanner({
        kind: 'ok',
        text:
          inserted > 0
            ? `Sincronizado · ${inserted} ${inserted === 1 ? 'falta nueva guardada' : 'faltas nuevas guardadas'}.`
            : 'Todo al día · No se añadió ninguna falta nueva.',
      });
    }

    Alert.alert('Importación completada', `Nuevas: ${inserted} · Omitidas/duplicadas: ${skipped}`);
    setPending([]);
    setPreviewWarning(null);
    setSkippedAlreadySaved(0);
    modeRef.current = 'MENU';
    setMode('MENU');
  };

  const handleToggleAutoLogin = async (next: boolean) => {
    if (next && !savedCreds) {
      setShowCredForm(true);
      return;
    }
    setAutoLoginEnabled(next);
    autoLoginEnabledRef.current = next;
    await setSetting(db, KEY_AUTO_LOGIN, next ? '1' : '0');
    if (next) {
      await deleteSetting(db, KEY_AUTO_LOGIN_PAUSED);
      autoLoginPausedRef.current = false;
      setAutoLoginPaused(false);
      autoLoginPhaseRef.current = 'IDLE';
    }
  };

  const handleSaveCredentials = async () => {
    const cleanUser = userDraft.trim();
    if (!cleanUser || !passDraft) {
      Alert.alert('Faltan datos', 'Introduce tanto el usuario como la contraseña.');
      return;
    }
    await Promise.all([
      saveCredentials(cleanUser, passDraft),
      setSetting(db, KEY_AUTO_LOGIN, '1'),
      deleteSetting(db, KEY_AUTO_LOGIN_PAUSED),
    ]);
    const creds = { username: cleanUser, password: passDraft };
    setSavedCreds(creds);
    savedCredsRef.current = creds;
    setAutoLoginEnabled(true);
    autoLoginEnabledRef.current = true;
    setAutoLoginPaused(false);
    autoLoginPausedRef.current = false;
    autoLoginPhaseRef.current = 'IDLE';
    setSyncBanner(null);
    setUserDraft('');
    setPassDraft('');
    setShowCredForm(false);
    Alert.alert('Guardado cifrado', 'Las credenciales solo se almacenan en este dispositivo.');
  };

  const handleDeleteCredentials = () => {
    Alert.alert(
      'Borrar credenciales',
      'Se eliminarán el usuario y la contraseña cifrados del dispositivo.',
      [
        { text: 'Cancelar', style: 'cancel' },
        {
          text: 'Borrar',
          style: 'destructive',
          onPress: () => {
            void Promise.all([
              clearCredentials(),
              setSetting(db, KEY_AUTO_LOGIN, '0'),
              deleteSetting(db, KEY_AUTO_LOGIN_PAUSED),
            ]).then(() => {
              setSavedCreds(null);
              savedCredsRef.current = null;
              setAutoLoginEnabled(false);
              autoLoginEnabledRef.current = false;
              setAutoLoginPaused(false);
              autoLoginPausedRef.current = false;
              autoLoginPhaseRef.current = 'IDLE';
              setShowCredForm(false);
              setUserDraft('');
              setPassDraft('');
            });
          },
        },
      ]
    );
  };

  const handleForgetLastUrl = async () => {
    await deleteSetting(db, KEY_LAST_URL);
    setLastUrl(null);
  };

  if (mode === 'WEBVIEW') {
    const canJumpToSaved = Boolean(
      lastUrl && STRICT_SENECA_ORIGIN_RE.test(lastUrl) && currentWebUrl !== lastUrl
    );

    return (
      <View style={{ flex: 1 }}>
        {showWebView ? (
          <>
            <View style={styles.webBar}>
              <View style={styles.webBarLeft}>
                <TouchableOpacity style={styles.iconBtn} onPress={closeWebView}>
                  <Ionicons name="close" size={20} color="#0F172A" />
                </TouchableOpacity>
                <TouchableOpacity style={styles.iconBtn} onPress={() => navigateWebView(PASEN_URL)}>
                  <Ionicons name="home-outline" size={19} color="#0F172A" />
                </TouchableOpacity>
                {canJumpToSaved && lastUrl && (
                  <TouchableOpacity
                    style={styles.iconBtn}
                    onPress={() => navigateWebView(lastUrl)}
                  >
                    <Ionicons name="bookmark-outline" size={19} color="#0F172A" />
                  </TouchableOpacity>
                )}
              </View>

              <TouchableOpacity style={styles.importBtn} onPress={handleManualExtract}>
                <Ionicons name="download-outline" size={16} color="#FFFFFF" />
                <Text style={styles.importBtnText}>Importar ahora</Text>
              </TouchableOpacity>
            </View>

            <View style={styles.statusStrip}>
              {webLoading && <ActivityIndicator size="small" color="#0F172A" />}
              <Text style={styles.statusText} numberOfLines={6}>
                {webStatus}
              </Text>
            </View>
          </>
        ) : null}

        <View key="pasen-webview-host" style={{ flex: 1 }}>
          <WebView
            ref={webViewRef}
            source={{ uri: webSourceUrl }}
            originWhitelist={['https://*', 'about:blank']}
            injectedJavaScriptBeforeContentLoaded={PASEN_PRELOAD_SCRIPT}
            onShouldStartLoadWithRequest={(req) =>
              req.url === 'about:blank' || ALLOWED_PASEN_HOST_RE.test(req.url)
            }
            onLoadStart={() => setWebLoading(true)}
            onLoadEnd={(e) => {
              setWebLoading(false);
              if (e.nativeEvent.url) {
                setCurrentWebUrl(e.nativeEvent.url);
                runProbeForUrl(e.nativeEvent.url);
              }
            }}
            onNavigationStateChange={handleNavStateChange}
            onMessage={(e) => {
              void handleWebViewMessage(e);
            }}
            sharedCookiesEnabled
            thirdPartyCookiesEnabled
            domStorageEnabled
            javaScriptEnabled
            incognito={false}
            webviewDebuggingEnabled={__DEV__}
          />

          {!showWebView && (
            <View style={styles.syncOverlay}>
              <View style={styles.syncOverlayCard}>
                <ActivityIndicator size="large" color="#0F172A" />
                <Text style={styles.syncOverlayTitle}>Comprobando faltas</Text>
                <Text style={styles.syncOverlayDesc}>{webStatus}</Text>
                <TouchableOpacity style={styles.syncCancelBtn} onPress={closeWebView}>
                  <Text style={styles.syncCancelBtnText}>Cancelar</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={styles.syncPeekBtn}
                  onPress={() => revealWebView()}
                >
                  <Text style={styles.syncPeekBtnText}>Ver portal</Text>
                </TouchableOpacity>
              </View>
            </View>
          )}
        </View>
      </View>
    );
  }

  if (mode === 'PREVIEW') {
    const readyCount = pending.filter((i) => i.matchedModuleId && !i.alreadySaved).length;

    return (
      <View style={styles.container}>
        <Text style={styles.h1}>Previsualización</Text>
        <Text style={styles.previewSubtitle}>
          Nuevas listas para guardar: {readyCount}
          {skippedAlreadySaved > 0 ? ` · Ya guardadas: ${skippedAlreadySaved}` : ''}
        </Text>

        {previewWarning && (
          <View style={[styles.bannerBox, styles.bannerWarn, { marginBottom: 10 }]}>
            <Ionicons name="warning-outline" size={18} color="#92400E" />
            <Text style={[styles.bannerText, { color: '#92400E' }]}>{previewWarning}</Text>
          </View>
        )}

        <FlatList
          data={pending}
          keyExtractor={(item, idx) => `${item.externalKey}-${idx}`}
          renderItem={({ item }) => (
            <View style={[styles.row, item.alreadySaved && { opacity: 0.6 }]}>
              <Text style={{ fontWeight: '700', color: '#111827' }}>
                {item.date} · {item.hours}h · {item.justified ? 'Justificada' : 'INJUSTIFICADA'}
              </Text>
              <Text
                style={{
                  fontSize: 12,
                  marginTop: 2,
                  color: item.alreadySaved
                    ? '#4B5563'
                    : item.matchedModuleId
                      ? '#166534'
                      : '#991B1B',
                }}
              >
                {item.alreadySaved
                  ? `Ya guardada (${item.rawModule})`
                  : item.matchedModuleId
                    ? `Módulo reconocido (${item.rawModule})`
                    : `Sin mapear: "${item.rawModule}" (se omitirá)`}
              </Text>
            </View>
          )}
        />

        <View style={{ flexDirection: 'row', gap: 10, marginTop: 12 }}>
          <View style={{ flex: 1 }}>
            <Button
              title="Cancelar"
              color="#6B7280"
              onPress={() => {
                setPending([]);
                setPreviewWarning(null);
                setSkippedAlreadySaved(0);
                showWebViewRef.current = false;
                setShowWebView(false);
                modeRef.current = 'MENU';
                setMode('MENU');
              }}
            />
          </View>
          <View style={{ flex: 1 }}>
            <Button
              title={`Guardar (${readyCount})`}
              disabled={readyCount === 0}
              onPress={() => void confirmImport()}
            />
          </View>
        </View>
      </View>
    );
  }

  const scheduleSummary = getScheduleSummary(weeklySchedule);
  const selectedDayMeta = WEEKDAYS.find((w) => w.id === selectedWeekday) ?? WEEKDAYS[0];
  const selectedDayTotal = getWeekdayTotalHours(weeklySchedule, selectedWeekday);

  return (
    <ScrollView
      style={styles.container}
      contentContainerStyle={{ paddingBottom: 32, gap: 12 }}
      keyboardShouldPersistTaps="handled"
    >
      <Text style={styles.h1}>Conectar datos de asistencia</Text>

      {syncBanner && (
        <View
          style={[
            styles.bannerBox,
            syncBanner.kind === 'ok'
              ? styles.bannerOk
              : syncBanner.kind === 'warn'
                ? styles.bannerWarn
                : styles.bannerError,
          ]}
        >
          <Ionicons
            name={
              syncBanner.kind === 'ok'
                ? 'checkmark-circle-outline'
                : syncBanner.kind === 'warn'
                  ? 'warning-outline'
                  : 'alert-circle-outline'
            }
            size={18}
            color={
              syncBanner.kind === 'ok'
                ? '#166534'
                : syncBanner.kind === 'warn'
                  ? '#92400E'
                  : '#991B1B'
            }
          />
          <Text
            style={[
              styles.bannerText,
              {
                color:
                  syncBanner.kind === 'ok'
                    ? '#166534'
                    : syncBanner.kind === 'warn'
                      ? '#92400E'
                      : '#991B1B',
              },
            ]}
          >
            {syncBanner.text}
          </Text>
        </View>
      )}

      <TouchableOpacity style={styles.optionCard} onPress={openWebView} activeOpacity={0.8}>
        <View style={styles.cardHeaderRow}>
          <Ionicons name="globe-outline" size={20} color="#0F172A" />
          <Text style={styles.optTitle}>1. Sincronizar con PASEN / Séneca</Text>
        </View>
        <Text style={styles.optDesc}>
          Comprueba las faltas en segundo plano y solo te muestra las nuevas. Las credenciales (si
          las activas abajo) nunca salen de tu móvil.
        </Text>
        <Text style={styles.metaLine}>Última sincronización: {formatLastSync(lastSync)}</Text>
        {lastUrl && (
          <View style={styles.savedUrlRow}>
            <Text style={styles.savedUrlText} numberOfLines={1}>
              Ruta guardada: {shortenUrl(lastUrl)}
            </Text>
            <TouchableOpacity onPress={() => void handleForgetLastUrl()}>
              <Text style={styles.forgetLink}>Olvidar</Text>
            </TouchableOpacity>
          </View>
        )}
      </TouchableOpacity>

      <TouchableOpacity
        style={styles.optionCard}
        onPress={() => void handleCsvImport()}
        activeOpacity={0.8}
      >
        <View style={styles.cardHeaderRow}>
          <Ionicons name="document-text-outline" size={20} color="#0F172A" />
          <Text style={styles.optTitle}>2. Importar archivo CSV</Text>
        </View>
        <Text style={styles.optDesc}>
          Formato compatible: fecha;modulo;horas;justificada;motivo (admite coma o punto y coma).
        </Text>
      </TouchableOpacity>

      <View style={styles.optionCard}>
        <TouchableOpacity
          style={styles.scheduleHeaderBtn}
          onPress={() => setShowScheduleEditor((prev) => !prev)}
          activeOpacity={0.75}
        >
          <View style={{ flex: 1, gap: 4 }}>
            <View style={styles.cardHeaderRow}>
              <Ionicons name="calendar-outline" size={20} color="#0F172A" />
              <Text style={styles.optTitle}>Horario semanal (días completos)</Text>
            </View>
            <Text style={styles.optDesc}>
              {scheduleSummary.days > 0
                ? `Configurado (${scheduleSummary.days} ${scheduleSummary.days === 1 ? 'día' : 'días'} · ${scheduleSummary.hours} h/sem). Reparte faltas de día completo, justificadas o injustificadas.`
                : 'Opcional. Indica qué horas de cada módulo tienes de lunes a viernes para repartir las faltas de día completo de Séneca.'}
            </Text>
          </View>
          <Ionicons
            name={showScheduleEditor ? 'chevron-up' : 'chevron-down'}
            size={20}
            color="#475569"
          />
        </TouchableOpacity>

        {showScheduleEditor && (
          <View style={styles.scheduleBody}>
            <View style={styles.weekdayTabs}>
              {WEEKDAYS.map((day) => {
                const active = day.id === selectedWeekday;
                const dayHrs = getWeekdayTotalHours(weeklySchedule, day.id);
                return (
                  <TouchableOpacity
                    key={day.id}
                    style={[styles.weekdayTab, active && styles.weekdayTabActive]}
                    onPress={() => setSelectedWeekday(day.id)}
                  >
                    <Text style={[styles.weekdayTabText, active && styles.weekdayTabTextActive]}>
                      {day.short}
                    </Text>
                    <Text style={[styles.weekdayTabHours, active && styles.weekdayTabHoursActive]}>
                      {dayHrs}h
                    </Text>
                  </TouchableOpacity>
                );
              })}
            </View>

            {modules.length === 0 ? (
              <Text style={styles.optDesc}>
                No hay módulos cargados en el curso activo todavía.
              </Text>
            ) : (
              <View style={styles.scheduleModuleList}>
                {modules.map((mod) => {
                  const hrs = weeklySchedule[selectedWeekday]?.[mod.id] ?? 0;
                  return (
                    <View key={mod.id} style={styles.scheduleModuleRow}>
                      <Text style={styles.scheduleModuleName} numberOfLines={2}>
                        {getModuleDisplayName(mod)}
                      </Text>
                      <View style={styles.stepper}>
                        <TouchableOpacity
                          style={[styles.stepBtn, hrs === 0 && styles.stepBtnDisabled]}
                          disabled={hrs === 0}
                          onPress={() => void updateModuleDayHours(selectedWeekday, mod.id, -1)}
                        >
                          <Ionicons name="remove" size={16} color={hrs === 0 ? '#94A3B8' : '#0F172A'} />
                        </TouchableOpacity>
                        <Text style={[styles.stepValue, hrs > 0 && styles.stepValueActive]}>
                          {hrs}h
                        </Text>
                        <TouchableOpacity
                          style={styles.stepBtn}
                          onPress={() => void updateModuleDayHours(selectedWeekday, mod.id, 1)}
                        >
                          <Ionicons name="add" size={16} color="#0F172A" />
                        </TouchableOpacity>
                      </View>
                    </View>
                  );
                })}
              </View>
            )}

            <View style={styles.scheduleFooter}>
              <Text style={styles.metaLine}>
                Total {selectedDayMeta.label}: {selectedDayTotal} h (se guarda al instante)
              </Text>
              {selectedDayTotal > 0 && (
                <TouchableOpacity onPress={() => void clearWeekdaySchedule(selectedWeekday)}>
                  <Text style={styles.forgetLink}>Limpiar día</Text>
                </TouchableOpacity>
              )}
            </View>
          </View>
        )}
      </View>

      <View style={styles.optionCard}>
        <View style={styles.switchRow}>
          <View style={{ flex: 1, paddingRight: 10 }}>
            <Text style={styles.optTitle}>Recordar acceso en este móvil</Text>
            <Text style={styles.optDesc}>
              Opcional. Si caduca la sesión, cierra el aviso y hace un único intento usando el
              almacén cifrado del dispositivo.
            </Text>
          </View>
          <Switch value={autoLoginEnabled} onValueChange={(v) => void handleToggleAutoLogin(v)} />
        </View>

        {savedCreds && !showCredForm && (
          <View style={styles.credsSavedBox}>
            <Text style={styles.credsSavedText}>
              Usuario guardado: <Text style={{ fontWeight: '700' }}>{savedCreds.username}</Text>
            </Text>
            {autoLoginPaused && (
              <Text style={styles.pausedText}>
                En pausa tras un rechazo previo de Séneca. Pulsa «Actualizar» o desactiva y
                reactiva el interruptor para reintentar.
              </Text>
            )}
            <View style={{ flexDirection: 'row', gap: 14 }}>
              <TouchableOpacity
                onPress={() => {
                  setUserDraft(savedCreds.username);
                  setPassDraft('');
                  setShowCredForm(true);
                }}
              >
                <Text style={styles.editLink}>Actualizar</Text>
              </TouchableOpacity>
              <TouchableOpacity onPress={handleDeleteCredentials}>
                <Text style={styles.deleteLink}>Borrar credenciales</Text>
              </TouchableOpacity>
            </View>
          </View>
        )}

        {showCredForm && (
          <View style={styles.credForm}>
            <TextInput
              style={styles.input}
              placeholder="Usuario de iPasen / Séneca"
              value={userDraft}
              onChangeText={setUserDraft}
              autoCapitalize="none"
              autoCorrect={false}
            />
            <View style={styles.passRow}>
              <TextInput
                style={[styles.input, { flex: 1, borderWidth: 0 }]}
                placeholder="Contraseña"
                value={passDraft}
                onChangeText={setPassDraft}
                secureTextEntry={hidePass}
                autoCapitalize="none"
                autoCorrect={false}
              />
              <TouchableOpacity
                style={{ paddingHorizontal: 10 }}
                onPress={() => setHidePass((prev) => !prev)}
              >
                <Ionicons
                  name={hidePass ? 'eye-outline' : 'eye-off-outline'}
                  size={20}
                  color="#4B5563"
                />
              </TouchableOpacity>
            </View>
            <View style={{ flexDirection: 'row', gap: 8 }}>
              <View style={{ flex: 1 }}>
                <Button
                  title="Cancelar"
                  color="#6B7280"
                  onPress={() => {
                    setShowCredForm(false);
                    setUserDraft('');
                    setPassDraft('');
                  }}
                />
              </View>
              <View style={{ flex: 1 }}>
                <Button title="Guardar cifrado" onPress={() => void handleSaveCredentials()} />
              </View>
            </View>
          </View>
        )}
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, padding: 16, backgroundColor: '#F3F4F6' },
  h1: { fontSize: 18, fontWeight: '700', marginBottom: 4, color: '#111827' },
  previewSubtitle: { fontSize: 13, color: '#4B5563', marginBottom: 12 },
  bannerBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 10,
    borderWidth: 1,
  },
  bannerOk: {
    backgroundColor: '#F0FDF4',
    borderColor: '#BBF7D0',
  },
  bannerWarn: {
    backgroundColor: '#FFFBEB',
    borderColor: '#FDE68A',
  },
  bannerError: {
    backgroundColor: '#FEF2F2',
    borderColor: '#FECACA',
  },
  bannerText: { flex: 1, fontSize: 13, fontWeight: '600' },
  optionCard: { backgroundColor: '#FFFFFF', padding: 16, borderRadius: 12, gap: 6 },
  cardHeaderRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  optTitle: { fontSize: 15, fontWeight: '700', color: '#0F172A' },
  optDesc: { fontSize: 13, color: '#4B5563', lineHeight: 18 },
  metaLine: { fontSize: 12, color: '#64748B', marginTop: 4 },
  savedUrlRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: '#F1F5F9',
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
    marginTop: 4,
    gap: 8,
  },
  savedUrlText: { flex: 1, fontSize: 11, color: '#334155' },
  forgetLink: { fontSize: 12, fontWeight: '600', color: '#B91C1C' },
  scheduleHeaderBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  scheduleBody: {
    marginTop: 8,
    paddingTop: 10,
    borderTopWidth: 1,
    borderTopColor: '#E2E8F0',
    gap: 10,
  },
  weekdayTabs: {
    flexDirection: 'row',
    gap: 6,
  },
  weekdayTab: {
    flex: 1,
    alignItems: 'center',
    paddingVertical: 7,
    borderRadius: 8,
    backgroundColor: '#F1F5F9',
    borderWidth: 1,
    borderColor: '#E2E8F0',
  },
  weekdayTabActive: {
    backgroundColor: '#0F172A',
    borderColor: '#0F172A',
  },
  weekdayTabText: { fontSize: 13, fontWeight: '700', color: '#0F172A' },
  weekdayTabTextActive: { color: '#FFFFFF' },
  weekdayTabHours: { fontSize: 10, color: '#64748B', marginTop: 1 },
  weekdayTabHoursActive: { color: '#CBD5E1' },
  scheduleModuleList: { gap: 6 },
  scheduleModuleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    backgroundColor: '#F8FAFC',
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: '#E2E8F0',
  },
  scheduleModuleName: { flex: 1, fontSize: 13, color: '#1E293B', fontWeight: '500' },
  stepper: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  stepBtn: {
    width: 28,
    height: 28,
    borderRadius: 6,
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: '#CBD5E1',
    alignItems: 'center',
    justifyContent: 'center',
  },
  stepBtnDisabled: { opacity: 0.5 },
  stepValue: {
    minWidth: 26,
    textAlign: 'center',
    fontSize: 13,
    fontWeight: '600',
    color: '#64748B',
  },
  stepValueActive: { color: '#0F172A', fontWeight: '700' },
  scheduleFooter: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  switchRow: { flexDirection: 'row', alignItems: 'center' },
  credsSavedBox: {
    backgroundColor: '#F8FAFC',
    borderWidth: 1,
    borderColor: '#E2E8F0',
    borderRadius: 8,
    padding: 10,
    gap: 6,
    marginTop: 6,
  },
  credsSavedText: { fontSize: 13, color: '#1E293B' },
  pausedText: { fontSize: 12, color: '#B45309', lineHeight: 16 },
  editLink: { fontSize: 12, fontWeight: '600', color: '#0F172A' },
  deleteLink: { fontSize: 12, fontWeight: '600', color: '#B91C1C' },
  credForm: { gap: 8, marginTop: 8 },
  input: {
    borderWidth: 1,
    borderColor: '#D1D5DB',
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    backgroundColor: '#FFFFFF',
    color: '#111827',
  },
  passRow: {
    flexDirection: 'row',
    alignItems: 'center',
    borderWidth: 1,
    borderColor: '#D1D5DB',
    borderRadius: 8,
    backgroundColor: '#FFFFFF',
  },
  webBar: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: 10,
    paddingVertical: 8,
    backgroundColor: '#E2E8F0',
  },
  webBarLeft: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  iconBtn: {
    width: 34,
    height: 34,
    borderRadius: 8,
    backgroundColor: '#FFFFFF',
    alignItems: 'center',
    justifyContent: 'center',
  },
  importBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    backgroundColor: '#0F172A',
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 8,
  },
  importBtnText: { color: '#FFFFFF', fontSize: 13, fontWeight: '600' },
  statusStrip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    backgroundColor: '#F8FAFC',
    borderBottomWidth: 1,
    borderBottomColor: '#E2E8F0',
    paddingHorizontal: 12,
    paddingVertical: 7,
  },
  statusText: { flex: 1, fontSize: 12, color: '#334155' },
  syncOverlay: {
    ...StyleSheet.absoluteFill,
    backgroundColor: '#F3F4F6',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
  },
  syncOverlayCard: {
    width: '100%',
    maxWidth: 320,
    backgroundColor: '#FFFFFF',
    borderRadius: 16,
    padding: 24,
    alignItems: 'center',
    gap: 10,
    borderWidth: 1,
    borderColor: '#E2E8F0',
  },
  syncOverlayTitle: { fontSize: 17, fontWeight: '700', color: '#0F172A', marginTop: 4 },
  syncOverlayDesc: { fontSize: 13, color: '#475569', textAlign: 'center', lineHeight: 19 },
  syncCancelBtn: {
    marginTop: 8,
    paddingHorizontal: 18,
    paddingVertical: 9,
    borderRadius: 8,
    backgroundColor: '#E2E8F0',
  },
  syncCancelBtnText: { fontSize: 13, fontWeight: '600', color: '#0F172A' },
  syncPeekBtn: { marginTop: 2, paddingHorizontal: 10, paddingVertical: 6 },
  syncPeekBtnText: { fontSize: 12, color: '#64748B', textDecorationLine: 'underline' },
  row: { backgroundColor: '#FFFFFF', padding: 10, borderRadius: 8, marginBottom: 8 },
});