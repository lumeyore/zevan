<div align="center">

# <img src="../apps/zevan-desktop/icons/128x128.png" alt="Zevan" width="32" height="32" align="absmiddle" />&nbsp; Zevan

**Pasarela MCP local para múltiples clientes de IA.**

Centraliza la gestión de servicios MCP para Claude Code, Cursor, Codex y otros clientes, con aislamiento por proyecto, carga de herramientas bajo demanda y reposo automático de procesos.

<p>
  <img src="https://img.shields.io/badge/version-v0.2.3-4d6bfe" alt="version">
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

Al trabajar a la vez con varios clientes de IA como Claude Code, Cursor y Codex, la configuración de MCP suele enfrentarse a tres problemas:

- **Configuración dispersa**: cada cliente utiliza rutas de archivo, formatos y estructuras distintos; cada vez que se agrega o modifica un servicio upstream hay que sincronizarlo manualmente archivo por archivo.
- **Interferencia de servicios ajenos al proyecto**: la mayoría de los clientes cargan por defecto la misma lista MCP de nivel usuario en todas las sesiones, arrastrando bases de datos, documentos o herramientas internas de un proyecto concreto a conversaciones de otros espacios de trabajo.
- **Inflación de herramientas y procesos residentes**: al sumar servicios upstream, las definiciones completas de parámetros de decenas de herramientas se cargan en el contexto en cada turno, mientras que los subprocesos locales `stdio` y los contenedores Docker permanecen en ejecución consumiendo memoria incluso sin actividad.

Zevan introduce una pasarela MCP local entre los clientes y los servicios upstream, separando el acceso de clientes, la configuración de servicios y el ciclo de vida de los procesos.

## Visión general de la arquitectura

El núcleo de Zevan está escrito en Rust y la aplicación de escritorio se basa en Tauri 2. Por defecto expone un punto de entrada MCP sobre HTTP unificado en la dirección loopback local `http://127.0.0.1:18765/gateway`. Cada cliente de IA solo necesita conservar una entrada apuntando a Zevan, mientras todos los servicios MCP upstream se administran de forma centralizada desde la pasarela de escritorio y entran en vigor al instante tras guardar.

![Diagrama de arquitectura de Zevan](./images/en/architecture.png)

## Inicio rápido

### 1. Instalar e iniciar

Descarga y ejecuta el paquete de tu plataforma desde [GitHub Releases](https://github.com/lumeyore/zevan/releases): instalador NSIS y ejecutable portátil único para Windows x64 / ARM64, `.dmg` Apple Silicon / Intel para macOS, y `.deb`, `.rpm` y `.AppImage` único para Linux x64 / ARM64. Al iniciarse, la pasarela escucha por defecto en `http://127.0.0.1:18765/gateway`.

### 2. Escanear e importar configuraciones existentes

Accede a «Importar config» y pulsa «Iniciar escaneo». Zevan detecta en modo solo lectura las configuraciones de nivel usuario y de proyecto de los clientes locales compatibles sin modificar ningún archivo de origen. Los servicios definidos por duplicado entre clientes se combinan automáticamente señalando los campos divergentes; solo queda marcar los deseados e importar. Los clientes sin MCP externo configurado o conectados únicamente a Zevan se agrupan en la barra de filtros bajo «N clientes más sin nada que importar», con información emergente que detalla la lista completa de clientes para verificar el alcance del escaneo.

### 3. Generar token y conectar clientes

Accede a «Acceso de clientes», genera un token de entrada independiente para el cliente objetivo y pulsa «Conexión 1 clic». Antes de escribir, Zevan muestra el diff completo, combina la entrada `zevan` en el formato nativo del cliente y guarda una copia de seguridad del archivo original en `~/.zevan/backups/client-configs/`. Cuando sea necesario restaurar, puedes comparar diferencias y revertir con un clic desde «Instantáneas».

Si prefieres configurar manualmente, copia el fragmento listo para cada cliente desde «Acceso de clientes → Ver fragmento de configuración». Zevan adapta automáticamente las diferencias de campos entre clientes; a continuación se muestra el ejemplo JSON estándar:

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

### Compilar desde el código fuente y modo CLI

Compilar desde el código fuente requiere Rust `1.98.1`, Node.js 22+ y pnpm 12. Antes de iniciar la aplicación de escritorio o la interfaz integrada `/ui/`, compila los activos estáticos del frontend:

```bash
pnpm --dir ui install
pnpm --dir ui run build
cargo run -p zevan-desktop
```

Para ejecutar la pasarela en modo CLI sin interfaz gráfica, ejecuta `cargo run -p zevan-core --bin zevan`. Puedes indicar un directorio de datos independiente mediante `--data-dir <directorio>` o la variable de entorno `ZEVAN_HOME`. Los requisitos completos del entorno y las normas de contribución se detallan en [CONTRIBUTING.md](./CONTRIBUTING.md).

## Capacidades clave

### Gestión centralizada y aislamiento por proyecto

Todos los servicios upstream se mantienen en un único archivo `~/.zevan/global.json`, sin duplicar copias por proyecto. Cada servicio admite un único ámbito: **Global**, **Proyectos seleccionados** o **Sin vincular**, y puede asociarse a varios proyectos a la vez compartiendo configuración e instancia en ejecución. Quitar un servicio de un proyecto o eliminar un proyecto conserva siempre el servicio en sí; si se quita su último proyecto asociado, pasa automáticamente a «Sin vincular» en espera y nunca queda expuesto de forma global.

La capa de acceso ofrece dos puntos de entrada: `/gateway` monta automáticamente los servicios asociados al proyecto correspondiente al directorio de trabajo actual, mientras que `/gateway?project=<id>` proporciona aislamiento estricto exponiendo únicamente los servicios del proyecto indicado, excluyendo los servicios globales y bloqueando cualquier ID de proyecto no registrado.

### Carga de herramientas bajo demanda

Al conectar varios servicios upstream, una misma sesión suele acumular decenas de definiciones de herramientas cuya inyección completa ocupa una parte considerable del contexto en cada turno. En instalaciones nuevas, «Carga de herramientas bajo demanda» viene desactivada por defecto para exponer de entrada todas las herramientas nativas. Puedes activarla en «Configuración → Ejecución básica» y se aplica por servicio MCP: los servicios con `8` herramientas o menos siguen exponiendo directamente sus herramientas nativas, mientras que los que superan `8` se agrupan en una única herramienta proxy con el mismo nombre cuya descripción enumera todos los nombres visibles y su propósito; el modelo carga el esquema completo de parámetros solo cuando necesita usar una herramienta.

Los clientes con búsqueda de herramientas integrada —Claude Code, Codex, Antigravity, Cursor, Qoder, pi, OpenCode, Kiro CLI, Kimi y ZCode— siempre reciben todas las herramientas nativas sin importar el estado de este interruptor. El resto de los clientes (como Windsurf, Trae, Gemini CLI, VS Code, CodeBuddy, WorkBuddy, Cline, Zed o clientes personalizados) siguen el ajuste global; para anularlo en un cliente o una sesión de depuración concreta, añade `?tools=on-demand` a la URL de la pasarela para forzar la agrupación por servicio o `?tools=all` para forzar la exposición completa de todas las herramientas nativas. Para servicios plegados, también puedes fijar con un clic las herramientas frecuentes de los últimos 30 días para que permanezcan directamente visibles para la IA (con vista previa en vivo del contexto), o fijarlas fila por fila a nivel global y por proyecto.

### Gestión de procesos locales y Docker

Para servicios upstream locales `stdio`, Zevan inicia el subproceso bajo demanda en la primera llamada, admite reutilización con política global, por proyecto o por sesión, y limpia automáticamente todo el árbol de procesos tras inactividad o al cerrar la sesión.

Para servicios HTTP/SSE que escuchan en puertos locales, Zevan también ofrece modo de ejecución «Gestionado», compatible con binarios locales, Python, Node.js, imágenes Docker, contenedores existentes y pilas Docker Compose. Los servicios gestionados se reactivan automáticamente en la primera llamada y pasan a reposo tras inactividad liberando memoria hasta `0 MB`. El panel lateral «Memoria» muestra en tiempo real el consumo en `MB` del núcleo de Zevan y de cada proceso o contenedor activo, y permite suspender servicios de forma individual o todos a la vez con «Suspender todo».

### Controles habituales y observabilidad

- **Sondeo automático en la primera llamada**: los servicios añadidos o importados no requieren pruebas manuales una por una; en la primera solicitud dirigida a un upstream sin sondear, la pasarela lo sondea automáticamente y almacena su catálogo de herramientas en caché local.
- **Protección de caché de prefijo**: suspender o reactivar un servicio no altera la lista de herramientas visible para el cliente. Con «Protección de caché de prefijo» activada, los cambios de configuración a mitad de conversación se difieren hasta una nueva sesión, y se pueden aplicar al instante pulsando «Sincronizar».
- **Personalización y prueba por herramienta**: desde «Servicios MCP» y «Proyectos» se puede activar o desactivar cada herramienta por separado, desactivar con un clic las herramientas sin llamadas recientes mediante «Desactivar sin uso», y sobrescribir alias o descripciones a nivel global o por cliente sin modificar el upstream. La lista incluye una «Prueba de herramienta» integrada con argumentos JSON que valida la respuesta en el acto sin quedar registrada en los registros de llamadas.
- **Enrutamiento en vivo, registros ocultos e interfaz multilingüe**: «Resumen» y la vista de detalle de proyecto muestran la topología de enrutamiento en tiempo real con el flujo de llamadas y el estado de cada servicio. «Registros de llamadas» permite filtrar por proyecto, cliente, servicio y estado, revisar entradas y salidas con ocultación automática de credenciales y repetir la solicitud en el acto. La app de escritorio, la bandeja del sistema y los diálogos nativos admiten 8 idiomas además de «Seguir al sistema», con cambio instantáneo desde «Configuración» o el panel `Ctrl+K` / `⌘K`.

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

Zevan incorpora adaptación de configuración para 19 clientes de IA habituales, de los cuales 16 admiten conexión por combinación en un clic así como escaneo e importación en solo lectura a nivel de usuario y de proyecto:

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

Zevan adapta automáticamente las rutas, formatos y convenciones de campos de cada cliente sin ajustes manuales. La página «Acceso de clientes» incluye además un fragmento de regla global listo para copiar en `AGENTS.md` o `CLAUDE.md` con el fin de orientar de forma estable las llamadas a `zevan__use_project` y `zevan__call_tool` según el directorio activo.

## Seguridad y compatibilidad

### Límites de seguridad

| Riesgo | Tratamiento |
| --- | --- |
| **Escalada de permisos de tokens** | Los tokens de entrada solo acceden a `/gateway`; la API de administración `/api/v1/*` exige un token de administración independiente que solo se envía por cabecera HTTP y nunca aparece en parámetros de URL ni en registros. |
| **Solicitudes externas y cross-origin** | La pasarela solo enlaza en la dirección loopback local `127.0.0.1` y valida `Host` y `Origin` en todas las peticiones. |
| **Acceso indebido entre proyectos y clientes** | `/gateway` monta herramientas del proyecto según el directorio de trabajo, `/gateway?project=<id>` aísla estrictamente un único proyecto y bloquea ID no registrados; cada upstream admite lista blanca de clientes en modo «Todos» o «Seleccionados». |
| **Filtración de credenciales y contaminación visual** | Las cargas de llamadas, los registros de ejecución y los paquetes de configuración exportados por defecto ocultan automáticamente las credenciales; campos puramente visuales como notas y colores de ruta nunca entran en respuestas del protocolo MCP. |

La configuración local, la base de datos SQLite `zevan.db`, las instantáneas y los registros se guardan por defecto en `~/.zevan/`, ubicación configurable mediante la variable de entorno `ZEVAN_HOME`. Antes de desinstalar, revierte la configuración de tus clientes con un clic desde «Instantáneas» y elimina después el directorio de datos.

### Plataformas y protocolos

| Plataforma | Arquitecturas | Formatos de distribución | Notas |
| --- | --- | --- | --- |
| Windows | x64 / ARM64 | Instalador NSIS (`-setup.exe`), portátil en archivo único (`-portable.exe`) | La app de escritorio depende del runtime del sistema WebView2 |
| macOS | Apple Silicon / Intel | `.dmg` | WebKit nativo, con actualizaciones integradas verificadas por firma |
| Linux | x64 / ARM64 | `.deb`, `.rpm`, `.AppImage` único | La app de escritorio depende de WebKitGTK y librerías de bandeja del sistema |

La pasarela expone hacia el exterior un punto de entrada MCP sobre HTTP puro compatible con MCP `2025-03-26` y `2026-07-28`; hacia los servicios upstream admite `stdio`, Streamable HTTP y HTTP+SSE heredado. Los parámetros de `/gateway`, la semántica de las metaherramientas integradas, los campos de `config.json` / `global.json` y los argumentos CLI de `zevan` son interfaces estables cuya evolución se gestiona mediante migraciones automáticas documentadas en [CHANGELOG.md](../CHANGELOG.md); `/api/v1/*` es de uso interno para la interfaz de administración integrada y puede variar entre versiones.

Zevan está concebido como una pasarela MCP local monousuario; actualmente no admite despliegue remoto en red local o pública, sistemas de cuentas multiinquilino, proxy de protocolos ajenos a MCP ni un mercado de servicios MCP.

## Contribuir

Envía reportes de errores y propuestas en [GitHub Issues](https://github.com/lumeyore/zevan/issues) eliminando tokens y rutas locales antes de adjuntar registros o configuraciones; notifica las vulnerabilidades de seguridad de forma privada siguiendo [SECURITY.md](../SECURITY.md). Para contribuir con código o documentación, consulta [CONTRIBUTING.md](./CONTRIBUTING.md), y revisa el historial de cambios en [CHANGELOG.md](../CHANGELOG.md).

Este proyecto se distribuye bajo la licencia [MIT](../LICENSE); las licencias de componentes de terceros constan en [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md).
