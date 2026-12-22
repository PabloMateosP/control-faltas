import * as SecureStore from 'expo-secure-store';

const KEY_USER = 'pasen_user';
const KEY_PASS = 'pasen_pass';

const STORE_OPTIONS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
};

export interface SavedCredentials {
  username: string;
  password: string;
}

export async function saveCredentials(username: string, password: string): Promise<void> {
  await SecureStore.setItemAsync(KEY_USER, username.trim(), STORE_OPTIONS);
  await SecureStore.setItemAsync(KEY_PASS, password, STORE_OPTIONS);
}

export async function loadCredentials(): Promise<SavedCredentials | null> {
  const [username, password] = await Promise.all([
    SecureStore.getItemAsync(KEY_USER, STORE_OPTIONS),
    SecureStore.getItemAsync(KEY_PASS, STORE_OPTIONS),
  ]);
  if (!username || !password) return null;
  return { username, password };
}

export async function clearCredentials(): Promise<void> {
  await Promise.all([
    SecureStore.deleteItemAsync(KEY_USER, STORE_OPTIONS),
    SecureStore.deleteItemAsync(KEY_PASS, STORE_OPTIONS),
  ]);
}

export interface AutoLoginOptions {
  dryRun?: boolean;
}

export function buildPasenAutoLoginScript(
  username: string,
  password: string,
  options: AutoLoginOptions = {}
): string {
  const safeUser = JSON.stringify(username);
  const safePass = JSON.stringify(password);
  const dryRun = Boolean(options.dryRun);

  return `
  (function() {
    try {
      if (window.location.origin !== 'https://seneca.juntadeandalucia.es') return;

      // Guarda atómica: evita doble ejecución si injectJavaScript se duplica en Android
      if (window.__cfAutoLoginAttempted) return;
      window.__cfAutoLoginAttempted = true;

      const EXPECTED_USER = ${safeUser};
      const EXPECTED_PASS = ${safePass};
      const DRY_RUN = ${dryRun ? 'true' : 'false'};

      const post = (payload) => {
        window.ReactNativeWebView.postMessage(JSON.stringify(payload));
      };

      const isVisible = (el, minW, minH) => {
        if (!el || el.disabled) return false;
        const win = el.ownerDocument && el.ownerDocument.defaultView ? el.ownerDocument.defaultView : window;
        const style = win.getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
          return false;
        }
        const rect = el.getBoundingClientRect();
        return rect.width >= minW && rect.height >= minH && rect.right > 0 && rect.bottom > 0;
      };

      const setNativeValue = (win, el, val) => {
        el.focus();
        if (el.readOnly) {
          el.dispatchEvent(new win.MouseEvent('mousedown', { bubbles: true }));
          el.click();
        }
        const desc = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, 'value');
        if (desc && typeof desc.set === 'function') {
          desc.set.call(el, val);
        } else {
          el.value = val;
        }
        el.dispatchEvent(new win.Event('input', { bubbles: true }));
        el.dispatchEvent(new win.Event('change', { bubbles: true }));
        el.dispatchEvent(new win.Event('blur', { bubbles: true }));
      };

      const watchLoginMessage = () => {
        if (window.__cfLoginMsgObserver) return;
        const msgBox = document.getElementById('loginMessage');
        if (!msgBox) return;

        const reportIfFinal = () => {
          if (!msgBox.classList.contains('show')) return;
          const text = ((msgBox.querySelector('p') || msgBox).innerText || '').replace(/\\s+/g, ' ').trim();
          if (!text || /comprobando\\s+usuario/i.test(text)) return;
          if (window.__cfLastLoginResult === text) return;
          window.__cfLastLoginResult = text;
          post({
            type: 'LOGIN_RESULT',
            isError: msgBox.classList.contains('textoError') || /incorrect|bloquead|caducad|error|obligatorio/i.test(text),
            text,
          });
        };

        const obs = new MutationObserver(reportIfFinal);
        obs.observe(msgBox, {
          attributes: true,
          attributeFilter: ['class'],
          childList: true,
          subtree: true,
          characterData: true,
        });
        window.__cfLoginMsgObserver = obs;
        setTimeout(() => {
          if (window.__cfLoginMsgObserver === obs) {
            obs.disconnect();
            window.__cfLoginMsgObserver = null;
          }
        }, 15000);
      };

      const findLoginTargets = () => {
        const passInputs = Array.from(document.querySelectorAll('input[type="password"]'));
        const visiblePasses = passInputs.filter((el) => isVisible(el, 20, 12));
        const passInput =
          visiblePasses.find((el) => el.id === 'CLAVE_P' || el.name === 'CLAVE_P') ||
          visiblePasses[0] ||
          null;

        if (!passInput) {
          return { totalPassInputs: passInputs.length, passInput: null };
        }

        const scope = passInput.form || document;
        const userCandidates = Array.from(
          scope.querySelectorAll('input[type="text"], input[type="email"], input:not([type])')
        ).filter((el) => isVisible(el, 20, 12) && el !== passInput);

        const userInput =
          userCandidates.find((el) => el.id === 'USUARIO' || el.name === 'USUARIO') ||
          userCandidates[0] ||
          null;

        const entrarById = Array.from(
          scope.querySelectorAll('#Entrar, button[onclick*="comprobarclave"], input[onclick*="comprobarclave"]')
        ).find((el) => isVisible(el, 8, 8));

        const entrarByLabel = passInput.form
          ? Array.from(passInput.form.querySelectorAll('button, input[type="button"]')).find((el) => {
              if (!isVisible(el, 8, 8)) return false;
              const label = (el.innerText || el.textContent || el.value || '').replace(/\\s+/g, ' ').trim();
              return /^entrar$/i.test(label);
            })
          : null;

        return {
          totalPassInputs: passInputs.length,
          formsCount: document.forms.length,
          passInput,
          userInput,
          entrarBtn: entrarById || entrarByLabel || null,
          isForm0: Boolean(passInput.form && document.forms[0] && passInput.form === document.forms[0]),
          formId: (passInput.form && passInput.form.id) || '',
        };
      };

      let tries = 0;
      const MAX_TRIES = 32; // ~8s esperando scripts/init

      const run = () => {
        tries += 1;
        const t = findLoginTargets();
        if (!t.passInput) {
          if (tries < MAX_TRIES) {
            setTimeout(run, 250);
            return;
          }
          post({ type: 'NO_LOGIN_FORM', totalPassInputs: t.totalPassInputs });
          return;
        }

        const hasComprobarClave = typeof window.comprobarclave === 'function';
        const hasCifrar = typeof window.cifrar === 'function';
        const hasNavegador = typeof window.Navegador === 'function';
        const hasCodInterfaz = typeof window.codInterfaz !== 'undefined';

        const scriptsReady =
          document.readyState === 'complete' &&
          hasComprobarClave &&
          hasCifrar &&
          hasNavegador &&
          hasCodInterfaz;

        if (!scriptsReady && tries < MAX_TRIES) {
          setTimeout(run, 250);
          return;
        }

        const msgBox = document.getElementById('loginMessage');
        if (
          msgBox &&
          msgBox.classList.contains('show') &&
          msgBox.classList.contains('textoError')
        ) {
          const existingErr = ((msgBox.querySelector('p') || msgBox).innerText || '').trim();
          post({
            type: 'LOGIN_FILL_FAILED',
            reason: 'Ya hay un error visible en #loginMessage: ' + existingErr,
            userField: t.userInput ? (t.userInput.name || t.userInput.id || '?') : '(no)',
            passField: t.passInput.name || t.passInput.id || '?',
            userLen: t.userInput ? t.userInput.value.length : 0,
            passLen: t.passInput.value.length,
            totalPassInputs: t.totalPassInputs,
            formsCount: t.formsCount,
            isForm0: t.isForm0,
            formId: t.formId,
            passReadOnly: Boolean(t.passInput.readOnly),
          });
          return;
        }

        if (!t.userInput) {
          post({
            type: 'LOGIN_FILL_FAILED',
            reason: 'No se encontró campo de usuario visible en el mismo formulario',
            userField: '(no encontrado)',
            passField: t.passInput.name || t.passInput.id || '?',
            userLen: 0,
            passLen: 0,
            totalPassInputs: t.totalPassInputs,
            formsCount: t.formsCount,
            isForm0: t.isForm0,
            formId: t.formId,
            passReadOnly: Boolean(t.passInput.readOnly),
          });
          return;
        }

        // No enviar si supera maxlength del input (evita truncado silencioso)
        const userMax = t.userInput.maxLength > 0 ? t.userInput.maxLength : 999;
        const passMax = t.passInput.maxLength > 0 ? t.passInput.maxLength : 999;
        if (EXPECTED_USER.length > userMax || EXPECTED_PASS.length > passMax) {
          post({
            type: 'LOGIN_FILL_FAILED',
            reason: 'El usuario o la clave superan maxlength del formulario',
            userField: t.userInput.name || t.userInput.id || '?',
            passField: t.passInput.name || t.passInput.id || '?',
            userLen: EXPECTED_USER.length,
            passLen: EXPECTED_PASS.length,
            totalPassInputs: t.totalPassInputs,
            formsCount: t.formsCount,
            isForm0: t.isForm0,
            formId: t.formId,
            passReadOnly: Boolean(t.passInput.readOnly),
          });
          return;
        }

        // Escribe los valores en el formulario visible
        setNativeValue(window, t.userInput, EXPECTED_USER);
        setNativeValue(window, t.passInput, EXPECTED_PASS);

        setTimeout(() => {
          try {
            const userOk = t.userInput.value === EXPECTED_USER;
            const passOk = t.passInput.value === EXPECTED_PASS;
            const form0UserOk = Boolean(
              document.forms[0] &&
              document.forms[0]['USUARIO'] &&
              document.forms[0]['USUARIO'].value === EXPECTED_USER
            );
            const form0PassOk = Boolean(
              document.forms[0] &&
              document.forms[0]['CLAVE_P'] &&
              document.forms[0]['CLAVE_P'].value === EXPECTED_PASS
            );

            const meta = {
              userField: t.userInput.name || t.userInput.id || '(sin nombre)',
              passField: t.passInput.name || t.passInput.id || '(sin nombre)',
              userLen: t.userInput.value.length,
              passLen: t.passInput.value.length,
              expectedUserLen: EXPECTED_USER.length,
              expectedPassLen: EXPECTED_PASS.length,
              userOk,
              passOk,
              form0UserOk,
              form0PassOk,
              formsCount: t.formsCount,
              isForm0: t.isForm0,
              formId: t.formId,
              totalPassInputs: t.totalPassInputs,
              passReadOnly: Boolean(t.passInput.readOnly),
              hasComprobarClave,
              hasCifrar,
              hasNavegador,
              hasCodInterfaz,
              btnId: t.entrarBtn ? (t.entrarBtn.id || t.entrarBtn.tagName) : '(no)',
            };

            if (!userOk || !passOk) {
              post({
                type: 'LOGIN_FILL_FAILED',
                reason: 'El DOM no coincide exactamente con lo guardado',
                ...meta,
              });
              return;
            }

            if (!hasComprobarClave || !hasCifrar || !hasNavegador || !hasCodInterfaz) {
              post({
                type: 'LOGIN_FILL_FAILED',
                reason: 'Scripts de Séneca no cargados (se evita envío sin cifrado)',
                ...meta,
              });
              return;
            }

            if (!form0UserOk || !form0PassOk) {
              post({
                type: 'LOGIN_FILL_FAILED',
                reason: 'document.forms[0] no contiene las credenciales (formulario duplicado en móvil)',
                ...meta,
              });
              return;
            }

            if (!t.entrarBtn) {
              post({
                type: 'LOGIN_FILL_FAILED',
                reason: 'No se encontró #Entrar (se evita requestSubmit sin cifrado)',
                ...meta,
              });
              return;
            }

            if (DRY_RUN) {
              post({
                type: 'LOGIN_DRY_RUN',
                ...meta,
              });
              return;
            }

            // Bloqueo adicional antes de disparar comprobarclave()
            if (window.__cfLoginSubmitted) return;
            window.__cfLoginSubmitted = true;

            watchLoginMessage();
            t.entrarBtn.click();

            post({
              type: 'LOGIN_SUBMITTED',
              method: 'click:#Entrar',
              ...meta,
            });
          } catch (innerErr) {
            post({ type: 'LOGIN_ERROR', message: String(innerErr) });
          }
        }, 180);
      };

      run();
    } catch (err) {
      window.ReactNativeWebView.postMessage(JSON.stringify({
        type: 'LOGIN_ERROR',
        message: String(err),
      }));
    }
  })();
  true;
  `;
}