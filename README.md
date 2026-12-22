```text
# --------------------------------------------------------------------
#   _____    ____    _   _   _______   _____     ____    _
#  / ____|  / __ \  | \ | | |__   __| |  __ \   / __ \  | |
# | |      | |  | | |  \| |    | |    | |__) | | |  | | | |
# | |      | |  | | | . ` |    | |    |  _  /  | |  | | | |
# | |____  | |__| | | |\  |    | |    | | \ \  | |__| | | |____
#  \_____|  \____/  |_| \_|    |_|    |_|  \_\  \____/  |______|
#
#    ______             _        _______             _____
#   |  ____|     /\     | |      |__   __|     /\     / ____|
#   | |__       /  \    | |         | |       /  \   | (___
#   |  __|     / /\ \   | |         | |      / /\ \   \___ \
#   | |       / ____ \  | |____     | |     / ____ \  ____) |
#   |_|      /_/    \_\ |______|    |_|    /_/    \_\|_____/
# --------------------------------------------------------------------
# Control de Faltas | 2º ASIR - IES Ciudad Jardín (Sevilla)
```

Aplicación móvil multiplataforma (Android e iOS) orientada al alumnado de Formación Profesional de Grado Superior para el seguimiento de ausencias y la prevención de la pérdida de evaluación continua (límite anual del 20%). Funciona íntegramente en local sobre el dispositivo, sin servidores intermedios.

---

## Criterio de cálculo

La aplicación replica y automatiza el cómputo anual ponderado por tramos horarios del centro:

- **Periodo lectivo:** del `15/09/2026` al `25/02/2027` (`102` días lectivos, `612` horas totales de curso).
- **Criterio anual único:** máximo del `20%` de faltas injustificadas sobre el total de horas de cada módulo.
- **Exclusiones:** fines de semana y `18` días no lectivos/festivos oficiales (Navidad, Semana de la Comunidad Educativa y festividades nacionales y provinciales).

### Tramos horarios aplicados

| Tramo | Periodo | Días lectivos |
| :--- | :--- | :---: |
| Horario antiguo | 15/09/2026 - 21/09/2026 | 5 |
| Horario nuevo | 22/09/2026 - 25/02/2027 | 97 |

### Estados de alerta

| Estado | Cupo consumido | Descripción |
| :--- | :--- | :--- |
| `OK` | `< 50%` | Margen seguro de asistencia. |
| `AVISO` | `50% - 75%` | Seguimiento recomendado. |
| `CRITICO` | `75% - 100%` | Proximidad al límite de evaluación continua. |
| `FUERA` | `> 100%` | Cupo superado; riesgo de pérdida de evaluación continua. |

---

## Funcionalidades

### 1. Sincronización con iPasen / Séneca
- Integración mediante `WebView` local con cookies persistentes y acceso directo al portal oficial (`https://seneca.juntadeandalucia.es/`).
- Extracción automatizada de la tabla de faltas en segundo plano con vista previa antes de guardar y deduplicación por clave externa (`externalKey`).
- Detección y cierre automático de modales informativos y avisos de sesión caducada.
- Recordatorio de la última URL de la tabla de faltas (con opción de olvido manual) y auto-login opcional.

### 2. Horario semanal y faltas de día completo
- Editor opcional de horas por módulo de lunes a viernes, almacenado en la base de datos local por curso activo.
- Reparto automático de ausencias de día completo (justificadas o injustificadas) entre los módulos correspondientes a cada día laborable.
- Descuento automático de las horas individuales ya registradas en la misma fecha y módulo para evitar duplicidades.

### 3. Importación CSV
- Carga masiva de ausencias desde archivos delimitados por coma (`,`) o punto y coma (`;`).
- Formato compatible:

```text
fecha;modulo;horas;justificada;motivo
```

### 4. Registro manual y detalle por módulo
- Alta rápida de ausencias indicando fecha, horas y estado de justificación.
- Vista individual por módulo con filtros (`Todas`, `Justificadas`, `Injustificadas`).
- Edición del estado de justificación y eliminación de registros.

### 5. Configuración dinámica
- Modificación de las fechas de inicio y fin de curso.
- Ajuste del umbral porcentual de forma global o por módulo.
- Modo de horas fijas manuales como alternativa al calendario semanal.
- Gestión de días de libre disposición y festivos locales.

---

## Seguridad y privacidad

- **Arquitectura local-first:** la extracción y el almacenamiento se ejecutan exclusivamente en el dispositivo; no existe backend ni telemetría externa.
- **Almacén cifrado:** el guardado opcional de credenciales utiliza `expo-secure-store` (Keystore en Android / Keychain en iOS).
- **Control de navegación en WebView:** restricción de carga al dominio `*.juntadeandalucia.es` y ejecución de scripts de sesión únicamente bajo el origen exacto `https://seneca.juntadeandalucia.es`.
- **Protección ante rechazos:** si Séneca rechaza un intento de auto-login, el acceso automático entra en pausa hasta que el usuario actualice las credenciales o lo reactive manualmente.

---

## Stack tecnológico

| Capa | Tecnología |
| :--- | :--- |
| Framework | React Native con Expo (TypeScript) |
| Navegación | Expo Router (file-based routing) |
| Persistencia local | SQLite (`expo-sqlite`) con operaciones asíncronas |
| Almacenamiento seguro | `expo-secure-store` |
| Navegador embebido | `react-native-webview` |
| Iconografía UI | `@expo/vector-icons` (`Ionicons`) |
| Compilación | EAS Build |

---

## Estructura del proyecto

```text
control-faltas/
├── assets/                   # Iconos y recursos gráficos
├── scripts/                  # Scripts auxiliares del proyecto
├── src/
│   ├── app/
│   │   └── (tabs)/
│   │       ├── _layout.tsx   # Navegación por pestañas
│   │       └── sync.tsx      # Sincronización Séneca/CSV y horario semanal
│   ├── db/
│   │   └── repository.ts     # Capa de acceso a SQLite
│   ├── domain/
│   │   └── types.ts          # Tipos de dominio (cursos, módulos, faltas)
│   └── services/
│       ├── credentials.ts    # Almacén cifrado y script de auto-login
│       ├── csvImporter.ts    # Lector e importador de ficheros CSV
│       └── pasenParser.ts    # Script de extracción y parser de Séneca
├── app.json                  # Configuración de Expo
├── eas.json                  # Perfiles de compilación EAS
├── package.json
└── tsconfig.json
```

---

## Instalación y desarrollo local

### Requisitos previos
- Node.js y `npm`
- Expo Go en el dispositivo físico o un emulador Android/iOS

### Pasos

1. Clonar el repositorio:

```bash
git clone [https://github.com/PabloMateosP/control-faltas.git](https://github.com/PabloMateosP/control-faltas.git)
cd control-faltas
```

2. Instalar dependencias:

```bash
npm install
```

3. Iniciar el servidor de desarrollo:

```bash
npx expo start
```

Comandos útiles durante el desarrollo:

```bash
# Arrancar limpiando caché de Metro
npx expo start -c

# Comprobación de tipos TypeScript
npx tsc --noEmit
```

---

## Generación de APK (EAS Build)

Para compilar un APK instalable directamente en Android usando el perfil `preview` configurado en `eas.json`:

```bash
npx eas-cli login
npx eas-cli build -p android --profile preview
```

Al finalizar el proceso en EAS, la terminal mostrará el enlace de descarga y el código QR del binario generado.

---

## Licencia

Distribuido bajo los términos indicados en el archivo [`LICENSE`](LICENSE).