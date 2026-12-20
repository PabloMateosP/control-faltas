# Control de Faltas - 2º ASIR (IES Ciudad Jardín, Sevilla)

Aplicación móvil multiplataforma (Android & iOS) diseñada para alumnos de Formación Profesional (Grado Superior) para controlar el límite de faltas de asistencia y prevenir la pérdida de evaluación continua (límite del 20%).

## 🎯 Objetivo y Criterio de Cálculo

La aplicación replica y automatiza el sistema de cálculo anual ponderado por tramos horarios del centro[cite: 1]:
- **Periodo lectivo:** Del 15/09/2026 al 25/02/2027 (102 días lectivos, 612 horas totales de curso)[cite: 1].
- **Criterio anual único:** 20% de faltas injustificadas máximas sobre el total de horas por módulo[cite: 1].
- **Tramos horarios aplicados:**
  - *Horario Antiguo (15/09 - 21/09):* 5 días lectivos[cite: 1].
  - *Horario Nuevo (22/09 - 25/02):* 97 días lectivos[cite: 1].
- **Exclusiones:** Fines de semana y 18 días no lectivos/festivos oficiales (Navidad, Semana de la Comunidad Educativa, festividades nacionales y provinciales)[cite: 1].
- **Estados de alerta:**
  - 🟢 **OK:** Menos del 50% del cupo consumido[cite: 1].
  - 🟡 **AVISO:** Entre el 50% y el 75% del cupo[cite: 1].
  - 🟠 **CRÍTICO:** Entre el 75% y el 100% del cupo[cite: 1].
  - 🔴 **FUERA:** Cupo superado (Riesgo de pérdida de evaluación continua)[cite: 1].

## 📱 Características Principales

1. **Sincronización híbrida con iPasen / Séneca:**
   - Acceso web seguro dentro del dispositivo (`WebView` local con cookies persistentes).
   - Extracción automatizada sin servidores externos (privacidad total).
   - Recordatorio opcional de credenciales cifradas con `expo-secure-store`.
   - Recordatorio de la última URL exacta de la tabla de faltas.
2. **Importación CSV:** Carga masiva de faltas desde ficheros de texto delimitados por `,` o `;`.
3. **Registro Manual y Detalle por Módulo:**
   - Alta rápida de ausencias indicando fecha, horas y justificación.
   - Detalle individualizado por asignatura con filtro (*Todas / Justificadas / Injustificadas*).
   - Posibilidad de cambiar el estado de justificación o borrar cualquier falta.
4. **Configuración Dinámica:**
   - Cambio de fecha de inicio/fin del curso.
   - Ajuste de umbral porcentual (general o específico por módulo)[cite: 1].
   - Modo de horas fijas manuales (si no se desea usar calendario semanal)[cite: 1].
   - Gestión de días de libre disposición o festivos locales[cite: 1].

## 🛠️ Stack Tecnológico

- **Framework:** React Native con Expo SDK 58 (TypeScript)[cite: 2].
- **Enrutador:** Expo Router v4 (File-based routing)[cite: 2].
- **Base de Datos:** SQLite (`expo-sqlite`) con transacciones asíncronas locales.
- **Seguridad:** `expo-secure-store` (Keychain en iOS / Keystore en Android) para credenciales locales.
- **WebView:** `react-native-webview`.

## 🚀 Instalación y Desarrollo Local

1. Clonar el repositorio:
   ```bash
   git clone [https://github.com/PabloMateosP/control-faltas.git](https://github.com/PabloMateosP/control-faltas.git)
   cd control-faltas
   ```

2. Instalar dependencias
   ```bash
   npm install
   ```

3. Ejecutar en desarollo
   ```bash
   npx expo install
   ```

