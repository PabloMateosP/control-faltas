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

const PASEN_URL = 'https://seneca.juntadeandalucia.es';
const KEY_LAST_URL = 'pasen_last_url';
const KEY_LAST_SYNC = 'pasen_last_sync';
const KEY_AUTO_LOGIN = 'pasen_auto_login_enabled';

const ALLOWED_PASEN_HOST_RE = /^https:\/\/([a-z0-9-]+\.)?juntadeandalucia\.es(?:\/|$|\?)/i;
const STRICT_SENECA_ORIGIN_RE = /^https:\/\/seneca\.juntadeandalucia\.es(?:\/|$|\?)/i;

// Comprueba si la vista actual muestra un formulario de inicio de sesión visible
const PASEN_LOGIN_PROBE_SCRIPT = `
(function() {
  try {
    if (window.location.origin !== 'https://seneca.juntadeandalucia.es') return;
    const passInput = document.querySelector('input[type="password"]');
    const hasLogin = Boolean(
      passInput && !passInput.disabled && passInput.getClientRects().length > 0
    );
    window.ReactNativeWebView.postMessage(JSON.stringify({
      type: 'PASEN_PAGE_STATE',
      url: window.location.href,
      hasLogin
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

interface PreviewItem extends ParsedAbsenceCandidate {
  alreadySaved: boolean;
}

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

  // Refs para evitar cierres obsoletos dentro de callbacks del WebView y temporizadores
  const modulesRef = useRef<ModuleItem[]>([]);
  const existingKeysRef = useRef<Set<string>>(new Set());
  const autoLoginEnabledRef = useRef(false);
  const savedCredsRef = useRef<SavedCredentials | null>(null);
  const triedAutoLoginRef = useRef(false);
  const lastExtractWasManualRef = useRef(false);
  const lastProbedUrlRef = useRef('');
  const extractTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [courseId, setCourseId] = useState<number>(1);
  const [modules, setModules] = useState<ModuleItem[]>([]);
  const [mode, setMode] = useState<'MENU' | 'WEBVIEW' | 'PREVIEW'>('MENU');

  // Preferencias locales y metadatos de sincronización
  const [lastUrl, setLastUrl] = useState<string | null>(null);
  const [lastSync, setLastSync] = useState<string | null>(null);
  const [autoLoginEnabled, setAutoLoginEnabled] = useState(false);
  const [savedCreds, setSavedCreds] = useState<SavedCredentials | null>(null);

  // Formulario opcional de credenciales (nunca rellena la clave guardada en texto plano)
  const [showCredForm, setShowCredForm] = useState(false);
  const [userDraft, setUserDraft] = useState('');
  const [passDraft, setPassDraft] = useState('');
  const [hidePass, setHidePass] = useState(true);

  // Estado del WebView
  const [webSourceUrl, setWebSourceUrl] = useState(PASEN_URL);
  const [currentWebUrl, setCurrentWebUrl] = useState(PASEN_URL);
  const [webLoading, setWebLoading] = useState(false);
  const [webStatus, setWebStatus] = useState('Listo para conectar.');

  // Previsualización de importación
  const [pending, setPending] = useState<PreviewItem[]>([]);
  const [pendingSource, setPendingSource] = useState<AbsenceSource>('PASEN_WEBVIEW');
  const [skippedAlreadySaved, setSkippedAlreadySaved] = useState(0);

  const clearExtractTimer = useCallback(() => {
    if (extractTimerRef.current) {
      clearTimeout(extractTimerRef.current);
      extractTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => clearExtractTimer();
  }, [clearExtractTimer]);

  const loadState = useCallback(async () => {
    const [bundle, storedUrl, storedSync, storedAutoLogin, creds] = await Promise.all([
      loadActiveCourseBundle(db),
      getSetting(db, KEY_LAST_URL),
      getSetting(db, KEY_LAST_SYNC),
      getSetting(db, KEY_AUTO_LOGIN),
      loadCredentials(),
    ]);

    const keys = new Set<string>();
    for (const a of bundle.absences) {
      if (a.externalKey) keys.add(a.externalKey);
    }

    const enabled = storedAutoLogin === '1' && Boolean(creds);

    setCourseId(bundle.course.id);
    setModules(bundle.modules);
    modulesRef.current = bundle.modules;
    existingKeysRef.current = keys;

    setLastUrl(storedUrl);
    setLastSync(storedSync);
    setSavedCreds(creds);
    savedCredsRef.current = creds;
    setAutoLoginEnabled(enabled);
    autoLoginEnabledRef.current = enabled;
  }, [db]);

  useFocusEffect(
    useCallback(() => {
      void loadState();
    }, [loadState])
  );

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

  const scheduleAutoExtract = useCallback(() => {
    clearExtractTimer();
    extractTimerRef.current = setTimeout(() => {
      lastExtractWasManualRef.current = false;
      webViewRef.current?.injectJavaScript(PASEN_EXTRACT_SCRIPT);
    }, 900);
  }, [clearExtractTimer]);

  const handleManualExtract = () => {
    clearExtractTimer();
    lastExtractWasManualRef.current = true;
    setWebStatus('Leyendo tabla de faltas visible...');
    webViewRef.current?.injectJavaScript(PASEN_EXTRACT_SCRIPT);
  };

  const navigateWebView = (targetUrl: string) => {
    if (!STRICT_SENECA_ORIGIN_RE.test(targetUrl)) return;
    clearExtractTimer();
    lastProbedUrlRef.current = '';
    setCurrentWebUrl(targetUrl);
    setWebStatus('Navegando...');
    webViewRef.current?.injectJavaScript(
      `window.location.href = ${JSON.stringify(targetUrl)}; true;`
    );
  };

  const openWebView = () => {
    clearExtractTimer();
    triedAutoLoginRef.current = false;
    lastExtractWasManualRef.current = false;
    lastProbedUrlRef.current = '';
    const target = lastUrl && STRICT_SENECA_ORIGIN_RE.test(lastUrl) ? lastUrl : PASEN_URL;
    setWebSourceUrl(target);
    setCurrentWebUrl(target);
    setWebStatus(
      target !== PASEN_URL
        ? 'Abriendo tu última ruta guardada...'
        : 'Cargando portal oficial de Séneca...'
    );
    setMode('WEBVIEW');
  };

  const closeWebView = () => {
    clearExtractTimer();
    setMode('MENU');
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
        setWebStatus(`Error: ${payload.message ?? 'no se pudo leer la página.'}`);
        if (lastExtractWasManualRef.current) {
          Alert.alert('Error al leer la página', payload.message ?? 'Error desconocido');
        }
        return;
      }

      if (payload.type === 'LOGIN_SUBMITTED') {
        setWebStatus('Acceso enviado. Esperando respuesta de Séneca...');
        return;
      }

      if (payload.type === 'NO_LOGIN_FORM') {
        scheduleAutoExtract();
        return;
      }

      if (payload.type === 'PASEN_PAGE_STATE') {
        if (payload.hasLogin) {
          clearExtractTimer();
          if (autoLoginEnabledRef.current && savedCredsRef.current && !triedAutoLoginRef.current) {
            triedAutoLoginRef.current = true;
            setWebStatus('Iniciando sesión automáticamente (1 intento)...');
            webViewRef.current?.injectJavaScript(
              buildPasenAutoLoginScript(
                savedCredsRef.current.username,
                savedCredsRef.current.password
              )
            );
          } else if (autoLoginEnabledRef.current && triedAutoLoginRef.current) {
            setWebStatus(
              'No se pudo entrar automáticamente. Revisa tus credenciales o accede a mano.'
            );
          } else {
            setWebStatus('Inicia sesión en el portal oficial para revisar tus faltas.');
          }
        } else {
          setWebStatus('Comprobando si hay faltas visibles en esta página...');
          scheduleAutoExtract();
        }
        return;
      }

      if (payload.type === 'PASEN_ROWS') {
        const isManual = lastExtractWasManualRef.current;
        const parsed = parsePasenPayload(payload.rows, modulesRef.current);

        if (parsed.length === 0) {
          if (isManual) {
            Alert.alert(
              'Sin filas detectadas',
              'Entra en "Seguimiento del curso / Faltas de asistencia" para que la tabla esté visible.'
            );
          }
          setWebStatus('Navega hasta la tabla de Faltas de asistencia.');
          return;
        }

        const items = buildPreviewItems(parsed);
        const matchedItems = items.filter((i) => i.matchedModuleId !== null);
        const newMatched = matchedItems.filter((i) => !i.alreadySaved);

        if (!isManual) {
          // En automático ignoramos páginas que no contengan módulos reconocidos (ej. agenda/eventos)
          if (matchedItems.length === 0) {
            setWebStatus('Navega hasta la tabla de Faltas de asistencia.');
            return;
          }

          if (typeof payload.url === 'string' && STRICT_SENECA_ORIGIN_RE.test(payload.url)) {
            await setSetting(db, KEY_LAST_URL, payload.url);
            setLastUrl(payload.url);
          }

          const nowIso = new Date().toISOString();
          await setSetting(db, KEY_LAST_SYNC, nowIso);
          setLastSync(nowIso);

          if (newMatched.length === 0) {
            setWebStatus(`Tabla detectada · Todo al día (${matchedItems.length} ya guardadas).`);
            return;
          }

          clearExtractTimer();
          setPendingSource('PASEN_WEBVIEW');
          setPending(newMatched);
          setSkippedAlreadySaved(matchedItems.length - newMatched.length);
          setMode('PREVIEW');
          return;
        }

        // Extracción manual: guarda la URL si hubo módulos reconocidos y muestra todo para revisar
        if (
          matchedItems.length > 0 &&
          typeof payload.url === 'string' &&
          STRICT_SENECA_ORIGIN_RE.test(payload.url)
        ) {
          await setSetting(db, KEY_LAST_URL, payload.url);
          setLastUrl(payload.url);
        }

        clearExtractTimer();
        setPendingSource('PASEN_WEBVIEW');
        setPending(items);
        setSkippedAlreadySaved(items.filter((i) => i.alreadySaved).length);
        setMode('PREVIEW');
      }
    } catch {
      if (lastExtractWasManualRef.current) {
        Alert.alert('Respuesta inválida del WebView');
      }
    }
  };

  const handleCsvImport = async () => {
    const parsed = await pickAndParseCsv(modules);
    if (parsed.length === 0) {
      Alert.alert(
        'Sin datos',
        'No se encontraron filas válidas en el CSV (fecha;modulo;horas;justificada;motivo).'
      );
      return;
    }
    const items = buildPreviewItems(parsed);
    setPendingSource('CSV');
    setPending(items);
    setSkippedAlreadySaved(items.filter((i) => i.alreadySaved).length);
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
      } else {
        skipped += 1;
      }
    }

    if (pendingSource === 'PASEN_WEBVIEW') {
      const nowIso = new Date().toISOString();
      await setSetting(db, KEY_LAST_SYNC, nowIso);
      setLastSync(nowIso);
    }

    Alert.alert('Importación completada', `Nuevas: ${inserted} · Omitidas/duplicadas: ${skipped}`);
    setPending([]);
    setSkippedAlreadySaved(0);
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
  };

  const handleSaveCredentials = async () => {
    const cleanUser = userDraft.trim();
    if (!cleanUser || !passDraft) {
      Alert.alert('Faltan datos', 'Introduce tanto el usuario como la contraseña.');
      return;
    }
    await saveCredentials(cleanUser, passDraft);
    await setSetting(db, KEY_AUTO_LOGIN, '1');
    const creds = { username: cleanUser, password: passDraft };
    setSavedCreds(creds);
    savedCredsRef.current = creds;
    setAutoLoginEnabled(true);
    autoLoginEnabledRef.current = true;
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
            ]).then(() => {
              setSavedCreds(null);
              savedCredsRef.current = null;
              setAutoLoginEnabled(false);
              autoLoginEnabledRef.current = false;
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
    const canJumpToSaved = Boolean(lastUrl && STRICT_SENECA_ORIGIN_RE.test(lastUrl) && currentWebUrl !== lastUrl);

    return (
      <View style={{ flex: 1 }}>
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
          <Text style={styles.statusText} numberOfLines={2}>
            {webStatus}
          </Text>
        </View>

        <WebView
          ref={webViewRef}
          source={{ uri: webSourceUrl }}
          originWhitelist={['https://*', 'about:blank']}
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
              title={pendingSource === 'PASEN_WEBVIEW' ? 'Volver al portal' : 'Cancelar'}
              color="#6B7280"
              onPress={() => {
                setPending([]);
                setSkippedAlreadySaved(0);
                setMode(pendingSource === 'PASEN_WEBVIEW' ? 'WEBVIEW' : 'MENU');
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

  return (
    <ScrollView
      style={styles.container}
      contentContainerStyle={{ paddingBottom: 32, gap: 12 }}
      keyboardShouldPersistTaps="handled"
    >
      <Text style={styles.h1}>Conectar datos de asistencia</Text>

      <TouchableOpacity style={styles.optionCard} onPress={openWebView} activeOpacity={0.8}>
        <View style={styles.cardHeaderRow}>
          <Ionicons name="globe-outline" size={20} color="#0F172A" />
          <Text style={styles.optTitle}>1. Sincronizar con PASEN / Séneca</Text>
        </View>
        <Text style={styles.optDesc}>
          Usa cookies locales y detecta la tabla de faltas al cargar. Las credenciales (si las
          activas abajo) nunca salen de tu móvil.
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
        <View style={styles.switchRow}>
          <View style={{ flex: 1, paddingRight: 10 }}>
            <Text style={styles.optTitle}>Recordar acceso en este móvil</Text>
            <Text style={styles.optDesc}>
              Opcional. Si caduca la sesión, hace un único intento usando el almacén cifrado
              del dispositivo.
            </Text>
          </View>
          <Switch value={autoLoginEnabled} onValueChange={(v) => void handleToggleAutoLogin(v)} />
        </View>

        {savedCreds && !showCredForm && (
          <View style={styles.credsSavedBox}>
            <Text style={styles.credsSavedText}>
              Usuario guardado: <Text style={{ fontWeight: '700' }}>{savedCreds.username}</Text>
            </Text>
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
  row: { backgroundColor: '#FFFFFF', padding: 10, borderRadius: 8, marginBottom: 8 },
});