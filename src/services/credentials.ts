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

// Script seguro para rellenar el formulario una sola vez dentro del WebView
export function buildPasenAutoLoginScript(username: string, password: string): string {
  const safeUser = JSON.stringify(username);
  const safePass = JSON.stringify(password);

  return `
  (function() {
    try {
      if (window.location.origin !== 'https://seneca.juntadeandalucia.es') return;

      const passInput = document.querySelector('input[type="password"]');
      if (!passInput) {
        window.ReactNativeWebView.postMessage(JSON.stringify({ type: 'NO_LOGIN_FORM' }));
        return;
      }

      const scope = passInput.form || document;
      const userInput = scope.querySelector(
        'input[type="text"], input[type="email"], input:not([type])'
      );
      if (!userInput) return;

      const setNativeValue = (el, val) => {
        const setter = Object.getOwnPropertyDescriptor(
          window.HTMLInputElement.prototype,
          'value'
        ).set;
        setter.call(el, val);
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      };

      setNativeValue(userInput, ${safeUser});
      setNativeValue(passInput, ${safePass});

      const submitBtn = scope.querySelector('button[type="submit"], input[type="submit"]');
      if (passInput.form && typeof passInput.form.requestSubmit === 'function') {
        passInput.form.requestSubmit(submitBtn || undefined);
      } else if (submitBtn) {
        submitBtn.click();
      }

      window.ReactNativeWebView.postMessage(JSON.stringify({ type: 'LOGIN_SUBMITTED' }));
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