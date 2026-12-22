<div align="center">

# <img src="../apps/zevan-desktop/icons/128x128.png" alt="Zevan" width="32" height="32" align="absmiddle" />&nbsp; Zevan

**Pasarela MCP local y biblioteca de habilidades para clientes de IA.**

Comparte servidores MCP y habilidades entre Claude Code, Cursor y Codex. Elige qué herramientas puede usar cada proyecto.

<p>
  <img src="https://img.shields.io/badge/version-v0.3.0-4d6bfe" alt="version">
  <a href="../LICENSE"><img src="https://img.shields.io/badge/License-MIT-yellow.svg" alt="license"></a>
  <a href="#seguridad-y-compatibilidad"><img src="https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-4d6bfe" alt="platform"></a>
  <a href="#seguridad-y-compatibilidad"><img src="https://img.shields.io/badge/MCP-2025--03--26%20%7C%202026--07--28-339933" alt="MCP"></a>
  <a href="https://linux.do/"><img src="https://img.shields.io/badge/LINUX-DO-FFB003.svg" alt="LINUX DO"></a>
</p>

[English](../README.md) · [简体中文](./README.zh-CN.md) · [繁體中文](./README.zh-TW.md) · [日本語](./README.ja.md) · [한국어](./README.ko.md) · [Deutsch](./README.de.md) · [Français](./README.fr.md) · **Español**

<a href="#inicio-rápido">Inicio rápido</a> · <a href="#capacidades-clave">Capacidades clave</a> · <a href="#vista-previa">Vista previa</a> · <a href="#clientes-compatibles">Clientes compatibles</a> · <a href="#seguridad-y-compatibilidad">Seguridad y compatibilidad</a>

<img src="./images/en/overview-light.png" width="880" alt="Resumen · Enrutamiento en vivo y estado gestionado" />

</div>

---

## ¿Qué problema resuelve Zevan?

Al trabajar a la vez con varios clientes de IA como Claude Code, Cursor y Codex, suelen surgir tres problemas:

- **Configuración dispersa**: cada cliente utiliza rutas, formatos y estructuras distintos; cada cambio en un servicio upstream requiere sincronizar varios archivos, y las carpetas locales de habilidades se desincronizan con facilidad.
- **Interferencia de servicios ajenos al proyecto**: la mayoría de los clientes cargan la misma lista MCP de usuario en todas las sesiones, exponiendo bases de datos, documentos o herramientas internas de un proyecto en otros espacios de trabajo.
- **Inflación de herramientas y procesos residentes**: al sumar servicios upstream, las definiciones completas de parámetros se cargan en el contexto en cada turno, mientras que los subprocesos locales `stdio` y contenedores Docker permanecen consumiendo memoria incluso sin actividad.

Zevan coloca una pasarela MCP local y una biblioteca central de habilidades entre los clientes y los recursos upstream, separando acceso, configuración y ciclo de vida de los procesos.

## Visión general de la arquitectura

El núcleo de Zevan está escrito en Rust y la aplicación de escritorio se basa en Tauri 2. Por defecto expone un punto de entrada MCP sobre HTTP en la dirección loopback local `http://127.0.0.1:18765/gateway`. Cada cliente de IA solo conserva una entrada hacia Zevan, mientras todos los servicios upstream se administran centralmente y surten efecto al guardar. Las habilidades se guardan en una biblioteca central y se instalan en clientes, en el directorio compartido (`~/.agents/skills`) o en proyectos mediante enlaces simbólicos o copias independientes.

![Diagrama de arquitectura de Zevan](./images/en/architecture.png)

## Inicio rápido

### 1. Instalar e iniciar

Descarga y ejecuta el paquete de tu plataforma desde [GitHub Releases](https://github.com/lumeyore/zevan/releases): instalador NSIS y ejecutable portátil único para Windows x64 / ARM64, `.dmg` Apple Silicon / Intel para macOS, y `.deb`, `.rpm` y `.AppImage` único para Linux x64 / ARM64. Al iniciarse, la pasarela escucha por defecto en `http://127.0.0.1:18765/gateway`.

### 2. Escanear e importar configuraciones existentes

Accede a «Servicios MCP → Detección local» y pulsa «Iniciar escaneo». Zevan lee en solo lectura las configuraciones de usuario y proyecto de los clientes locales compatibles sin modificar los archivos originales. Los servicios duplicados se combinan automáticamente señalando diferencias. Los clientes sin MCP externo o conectados solo a Zevan se agrupan bajo «N clientes más sin nada que importar».

### 3. Generar token y conectar clientes

Accede a «Acceso de clientes», genera un token de entrada independiente y pulsa «Conexión 1 clic». Antes de escribir, Zevan muestra el diff completo, combina la entrada `zevan` en el formato nativo del cliente y respalda el original en `~/.zevan/backups/client-configs/`. Puedes comparar y revertir desde «Instantáneas».

Si prefieres configurar manualmente, copia el fragmento desde «Acceso de clientes → Ver fragmento de configuración»; este es un ejemplo JSON estándar:

```json
{
  "mcpServers": {
    "zevan": {
      "type": "http",
      "url": "http://127.0.0.1:18765/gateway",
      "headers": {
        "Authorization": "Bearer <tu-token-de-entrada>"
      }
    }
  }
}
```

### 4. Importar e instalar habilidades

Abre «Habilidades → Habilidades locales» para escanear carpetas existentes, agrupar copias duplicadas e importarlas a la biblioteca central, o explora el «Mercado de habilidades» para previsualizar archivos antes de importar. Desde «Habilidades → Biblioteca», instálalas en `~/.agents/skills`, en clientes concretos o en proyectos.

### Compilar desde el código fuente y modo CLI

Compilar desde el código fuente requiere Rust `1.98.1`, Node.js 22+ y pnpm 12. Compila los activos estáticos del frontend antes de iniciar la app de escritorio o la interfaz `/ui/`:

```bash
pnpm --dir ui install
pnpm --dir ui run build
cargo run -p zevan-desktop
```

Para ejecutar la pasarela sin interfaz gráfica, usa `cargo run -p zevan-core --bin zevan-gateway` (`-- --data-dir <directorio>` o `ZEVAN_HOME` opcional). La CLI ligera `zevan` se ejecuta con `cargo run -p zevan-cli -- --help` y puede registrarse en `PATH` desde «Configuración → CLI e IA» o el instalador de Windows. Consulta [CONTRIBUTING.md](./CONTRIBUTING.md) para más detalles.

## Capacidades clave

### Gestión centralizada y aislamiento por proyecto

Todos los servicios upstream se mantienen en `~/.zevan/global.json`, sin duplicar copias por proyecto. Cada servicio admite un único ámbito: **Global**, **Proyectos seleccionados** o **Sin vincular**, y puede asociarse a varios proyectos compartiendo configuración e instancia. Quitar un servicio de un proyecto o eliminar un proyecto conserva el servicio; si pierde su último proyecto asociado, pasa automáticamente a «Sin vincular».

La capa de acceso ofrece dos puntos de entrada: `/gateway` monta automáticamente los servicios del proyecto correspondiente al directorio de trabajo, mientras que `/gateway?project=<id>` aísla estrictamente un único proyecto, excluye servicios globales y bloquea ID no registrados.

### Carga de herramientas bajo demanda

En instalaciones nuevas, «Carga de herramientas bajo demanda» viene desactivada por defecto para exponer todas las herramientas nativas. Puedes activarla en «Configuración → Pasarela MCP» por servicio: los servicios con `8` herramientas o menos exponen sus herramientas nativas directamente, y los que superan `8` se pliegan en una herramienta proxy homónima que enumera los nombres y propósitos visibles; el esquema completo se carga solo al invocarlas.

Los clientes con búsqueda integrada —Claude Code, Codex, Antigravity, Cursor, Qoder, pi, OpenCode, Kiro CLI, Kimi y ZCode— siempre reciben todas las herramientas nativas. El resto sigue el ajuste global; `?tools=on-demand` o `?tools=all` permite anularlo por cliente. También puedes fijar herramientas frecuentes según el uso de 30 días o fila por fila.

### Gestión de habilidades

- **Biblioteca central y escaneo local**: detecta carpetas existentes entre clientes locales, agrupa copias idénticas o divergentes e impórtalas al directorio compartido (`~/.agents/skills`).
- **Enlaces simbólicos e instalación por proyecto**: comparte una única fuente por enlace simbólico o instala copias independientes con detección de cambios y sincronización manual. Las instalaciones gestionadas en proyectos mantienen `.git/info/exclude` automáticamente.
- **Historial de versiones y edición segura**: editor integrado con detección de ediciones concurrentes, notas locales, etiquetas con color por hash, instantáneas por habilidad, diferencias y restauración.

### Mercados MCP y de habilidades

Explora 9 fuentes integradas —7 para habilidades (ModelScope, SkillHub, ClawHub, CocoLoop, Skill0, Vercel, Cloudflare) y 2 para servidores MCP (MCP Registry, ModelScope)— además de URLs de catálogo personalizadas. Las fuentes filtrables muestran categorías con iconos y estadísticas reales de descargas, estrellas o vistas. Las habilidades se previsualizan en solo lectura sin escribir en disco antes de importar, y los registros MCP normalizan comandos y solicitan claves obligatorias.

### Estadísticas de llamadas y enrutamiento en vivo

**Resumen** incluye dos pestañas: **Enrutamiento en vivo** muestra conexiones de clientes, estado de servicios y flujo de llamadas, mientras que **Estadísticas de llamadas** presenta gráficos de `24 h`, `7 d` y `30 d`, clasificaciones Top 5 por servicio, herramienta y cliente, y un gráfico de anillo de distribución del contexto MCP. **Registros de llamadas** permite filtrar, inspeccionar cargas con ocultación automática y repetir llamadas en el acto.

### Gestión de procesos locales y Docker

Para servicios locales `stdio`, Zevan inicia el subproceso en la primera llamada, admite reutilización global, por proyecto o por sesión y limpia todo el árbol de procesos tras inactividad o al cerrar la sesión.

Para servicios HTTP/SSE locales, el modo «Gestionado» cubre binarios locales, Python, Node.js, imágenes Docker, contenedores existentes y pilas Docker Compose. Se reactivan en la primera llamada y reposan liberando memoria hasta `0 MB`. El panel lateral «Memoria» muestra el consumo en `MB` con suspensión individual o global.

### CLI `zevan` y copia remota cifrada

- **CLI `zevan` e integración en PATH**: gestiona la pasarela, los servicios MCP y las habilidades desde la terminal con la CLI `zevan` incluida, regístrala en `PATH` desde «Configuración → CLI e IA» o el instalador de Windows, e instala o sincroniza la habilidad integrada `zevan-cli`.
- **Copia remota cifrada**: respalda servicios, proyectos y habilidades en WebDAV, almacenamiento compatible con S3 o repositorios privados de GitHub con cifrado de extremo a extremo opcional, respaldo automático tras cambios, programación periódica y límites de tamaño.

### Controles habituales e interfaz

- **Sondeo automático en la primera llamada**: los servicios añadidos o importados se sondean y almacenan en caché automáticamente en la primera solicitud.
- **Protección de caché de prefijo**: suspender o reactivar servicios no altera la lista de herramientas; los cambios en mitad de una conversación esperan a una nueva sesión o se aplican con «Sincronizar».
- **Personalización y prueba por herramienta**: activa o desactiva cada herramienta, desactiva las no usadas, sobrescribe alias y descripciones y prueba llamadas sin escribir en registros.
- **Cuatro paletas e interfaz multilingüe**: cuatro estilos independientes de claro/oscuro (**Minimal Mono** por defecto, **Teal**, **Azul océano**, **Índigo**) y 8 idiomas más «Seguir al sistema».

## Vista previa

### Servicios MCP

<p align="center"><img src="./images/en/services-tools.png" width="860" alt="Servicios MCP: agrupación por ámbito único, etiquetas de color multiproyecto, estimación de tokens y llamadas en 7 días por herramienta" /><br /><sub>Agrupación por ámbito único, etiquetas de color multiproyecto, estimación de tokens y llamadas en 7 días por herramienta</sub></p>

### Proyectos

<p align="center"><img src="./images/en/projects-detail.png" width="860" alt="Proyectos: aislamiento por espacio de trabajo y servicios compartidos entre varios proyectos" /><br /><sub>Aislamiento por espacio de trabajo y servicios compartidos entre varios proyectos</sub></p>

### Acceso de clientes

<p align="center"><img src="./images/en/clients-access.png" width="860" alt="Acceso de clientes: tokens independientes por cliente, colores de ruta, estado en línea y conexión con un clic" /><br /><sub>Tokens independientes por cliente, colores de ruta, estado en línea y conexión con un clic</sub></p>

### Registros de llamadas

<p align="center"><img src="./images/en/logs-list.png" width="860" alt="Registros de llamadas: registro con filtros multidimensionales que muestra las llamadas de carga bajo demanda integrada y la latencia de los servicios upstream" /><br /><sub>Registro con filtros multidimensionales que muestra las llamadas de carga bajo demanda integrada y la latencia de los servicios upstream</sub></p>

### Configuración de ejecución

<p align="center"><img src="./images/en/settings-runtime.png" width="860" alt="Configuración de ejecución: carga de herramientas bajo demanda, protección de caché de prefijo y ocultación automática de cargas de llamadas" /><br /><sub>Carga de herramientas bajo demanda, protección de caché de prefijo y ocultación automática de cargas de llamadas</sub></p>

## Clientes compatibles

La tabla cubre la configuración de MCP. Los destinos de instalación de habilidades dependen de las opciones de la biblioteca. Zevan incorpora adaptación para 19 clientes de IA, de los cuales 16 admiten conexión en un clic y escaneo e importación en solo lectura a nivel de usuario y de proyecto:

| Cliente | Conexión 1 clic | Escaneo e importación |
| --- | --- | --- |
| Claude Code | ✓ | ✓ |
| Codex | ✓ | ✓ |
| Cursor | ✓ | ✓ |
| Antigravity | ✓ | ✓ |
| VS Code | ✓ | ✓ |
| Windsurf | ✓ | ✓ |
| Trae / Trae CN | ✓ | ✓ |
| Gemini CLI | ✓ | ✓ |
| OpenCode | ✓ | ✓ |
| ZCode | ✓ | ✓ |
| Qoder | ✓ | ✓ |
| WorkBuddy | ✓ | ✓ |
| CodeBuddy | ✓ | ✓ |
| Kiro CLI | ✓ | ✓ |
| Kimi Code | ✓ | ✓ |
| Pi | ✓ | ✓ |
| DeepSeek Harness | Solo fragmento de configuración | Solo nivel proyecto |
| Cline | Solo fragmento de configuración | — |
| Zed | Solo fragmento de configuración | — |

Zevan adapta automáticamente las rutas, formatos y convenciones de cada cliente. «Acceso de clientes» incluye además un fragmento de regla global listo para copiar en `AGENTS.md` o `CLAUDE.md`.

## Seguridad y compatibilidad

### Límites de seguridad

| Riesgo | Tratamiento |
| --- | --- |
| **Escalada de permisos de tokens** | Los tokens de entrada solo acceden a `/gateway`; la API de administración `/api/v1/*` exige un token de administración independiente que solo se envía por cabecera HTTP y nunca aparece en parámetros de URL ni en registros. |
| **Solicitudes externas y cross-origin** | La pasarela solo enlaza en la dirección loopback local `127.0.0.1` y valida `Host` y `Origin` en todas las peticiones. |
| **Acceso indebido entre proyectos y clientes** | `/gateway` monta herramientas del proyecto según el directorio de trabajo, `/gateway?project=<id>` aísla estrictamente un único proyecto y bloquea ID no registrados; cada upstream admite lista blanca de clientes. |
| **Filtración de credenciales y contaminación visual** | Las cargas de llamadas, los registros y los paquetes exportados por defecto ocultan automáticamente las credenciales; campos puramente visuales nunca entran en respuestas MCP. |

La configuración local, la base de datos SQLite `zevan.db`, las instantáneas, el historial de habilidades y los registros se guardan por defecto en `~/.zevan/`, configurable con `ZEVAN_HOME`. Antes de desinstalar, revierte la configuración de tus clientes, comprueba los enlaces simbólicos que apuntan a la biblioteca y respalda los archivos que quieras conservar antes de eliminar el directorio de datos.

### Plataformas y protocolos

| Plataforma | Arquitecturas | Formatos de distribución | Notas |
| --- | --- | --- | --- |
| Windows | x64 / ARM64 | Instalador NSIS (`-setup.exe`), portátil en archivo único (`-portable.exe`) | La app de escritorio depende del runtime del sistema WebView2 |
| macOS | Apple Silicon / Intel | `.dmg` | WebKit nativo, con actualizaciones integradas verificadas por firma |
| Linux | x64 / ARM64 | `.deb`, `.rpm`, `.AppImage` único | La app de escritorio depende de WebKitGTK y librerías de bandeja del sistema |

La pasarela expone un punto de entrada MCP sobre HTTP compatible con MCP `2025-03-26` y `2026-07-28`; hacia los servicios upstream admite `stdio`, Streamable HTTP y HTTP+SSE heredado. Los parámetros de `/gateway`, la semántica de las metaherramientas integradas, los campos de `config.json` / `global.json` y los argumentos CLI de `zevan` son interfaces estables documentadas en [CHANGELOG.md](../CHANGELOG.md); `/api/v1/*` es de uso interno para la interfaz integrada.

Zevan se ejecuta en local para una sola persona. El mercado consulta el catálogo elegido, el respaldo remoto sube instantáneas al destino configurado y los servidores remotos reciben las llamadas enviadas. La pasarela no acepta conexiones desde la red local ni desde Internet.

## Contribuir

Envía reportes de errores y propuestas en [GitHub Issues](https://github.com/lumeyore/zevan/issues) eliminando tokens y rutas locales antes de adjuntar registros o configuraciones; notifica vulnerabilidades de seguridad de forma privada siguiendo [SECURITY.md](../SECURITY.md). Para contribuir, consulta [CONTRIBUTING.md](./CONTRIBUTING.md), y revisa el historial en [CHANGELOG.md](../CHANGELOG.md).

Este proyecto se distribuye bajo la licencia [MIT](../LICENSE); las licencias de componentes de terceros constan en [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md).
