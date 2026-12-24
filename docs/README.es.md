<div align="center">

# <img src="../apps/zevan-desktop/icons/128x128.png" alt="Zevan" width="32" height="32" align="absmiddle" />&nbsp; Zevan

**El centro local de capacidades para clientes de IA**

<p>
  <a href="https://github.com/lumeyore/zevan/releases"><img src="https://img.shields.io/badge/version-v0.3.0-4d6bfe" alt="version"></a>
  <a href="../LICENSE"><img src="https://img.shields.io/badge/License-MIT-yellow.svg" alt="license"></a>
  <a href="#clientes-y-plataformas"><img src="https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-4d6bfe" alt="platform"></a>
  <a href="#cómo-funciona"><img src="https://img.shields.io/badge/MCP-2025--03--26%20%7C%202026--07--28-339933" alt="MCP"></a>
  <a href="https://linux.do/"><img src="https://img.shields.io/badge/LINUX-DO-FFB003.svg" alt="LINUX DO"></a>
</p>

[English](../README.md) · [简体中文](./README.zh-CN.md) · [繁體中文](./README.zh-TW.md) · [日本語](./README.ja.md) · [한국어](./README.ko.md) · [Deutsch](./README.de.md) · [Français](./README.fr.md) · **Español**

Zevan es una aplicación de escritorio que gestiona en un solo lugar los servicios MCP y los skills que usan Claude Code, Cursor, Codex y otros clientes. Cada servicio se configura una sola vez, de cada skill se guarda una sola copia y ambos pueden asignarse por proyecto. Los procesos locales y los contenedores Docker arrancan al usarse y se liberan tras quedar inactivos.

<p><img src="./images/en/overview-light.png" alt="Resumen de Zevan con el enrutamiento en vivo entre clientes, pasarela y servicios MCP" width="880" /></p>

</div>

## Por qué Zevan

| Ahora | Con Zevan |
| --- | --- |
| Cada cliente tiene su propia configuración MCP, con ruta y formato distintos; cambiar un servicio obliga a editar varios sitios | Una sola configuración y todos los clientes conectados al mismo punto de entrada |
| El mismo skill está copiado en varias carpetas; al editar uno, el resto queda desactualizado | Una sola copia en la biblioteca de skills instalada mediante enlaces simbólicos en cada cliente; cualquier cambio se sincroniza al instante |
| Las herramientas de base de datos del proyecto A también aparecen en las sesiones del proyecto B | Los servicios se vinculan a proyectos y la IA monta las herramientas del proyecto actual |
| Los servicios locales y contenedores consumen memoria aunque nadie los llame | Zevan controla su arranque y parada: se inician al usarse y se liberan tras quedar inactivos |

## Inicio rápido

1. Descarga e inicia el instalador desde [GitHub Releases](https://github.com/lumeyore/zevan/releases). La pasarela escucha por defecto en `http://127.0.0.1:18765/gateway`.
2. Escanea las configuraciones MCP y skills existentes en el equipo y elige qué elementos importar.
3. Abre «Clientes», genera un token de entrada para el cliente y pulsa «Conexión 1 clic». Antes de escribir puedes revisar el diff; la configuración original se respalda en `~/.zevan/backups/client-configs/`.

> [!NOTE]
> Al importar un skill local individualmente, la carpeta original se sustituye por un enlace simbólico a la biblioteca de skills. En la importación por lotes, esta opción viene desmarcada por defecto.

También puedes configurarlo manualmente. La mayoría de los clientes usan este formato; el fragmento exacto de cada cliente se copia en «Clientes → Ver fragmento de configuración»:

```json
{
  "mcpServers": {
    "zevan": {
      "type": "http",
      "url": "http://127.0.0.1:18765/gateway",
      "headers": { "Authorization": "Bearer <tu token de entrada>" }
    }
  }
}
```

### Línea de comandos

El instalador incluye el comando `zevan`, que puedes añadir al `PATH` desde «Configuración → CLI e IA». Se conecta a la instancia de Zevan en ejecución y con `--json` devuelve salida en JSON para scripts y llamadas desde IA.

```bash
# Registrar un proyecto y añadir un servicio exclusivo para ese proyecto; --test prueba la conexión primero y cancela si falla
zevan project add my-app --root /path/to/my-app
zevan mcp add context7 --url https://mcp.context7.com/mcp --scope project:my-app --test

# Cambiar el servicio a global para todos los proyectos y listar los servicios
zevan mcp scope context7 global
zevan mcp list
```

Consulta todos los comandos con `zevan guide`. Si quieres que la IA gestione servicios y skills directamente, instala el skill integrado `zevan-cli` en tu cliente.

## Cómo funciona

Los clientes solo se conectan a Zevan, que reenvía cada llamada al servicio MCP correspondiente. Un servicio puede ser global o vincularse a uno o varios proyectos; los que no tienen ninguna asignación quedan como «Sin vincular» y no se exponen a ningún cliente.

**Enrutamiento por proyecto**. Las herramientas que ve la IA dependen del punto de entrada al que se conecte el cliente:

| Punto de entrada | Herramientas disponibles | Caso de uso |
| --- | --- | --- |
| `/gateway` | Al inicio solo servicios globales. Cuando la IA llama a `zevan__use_project` según el directorio de trabajo, se suman los servicios de ese proyecto | Uso diario: una sola configuración para todos los proyectos |
| `/gateway?project=<id>` | Solo los servicios de ese proyecto, sin servicios globales | Proyectos que requieren aislamiento estricto |

El punto de entrada predeterminado reduce herramientas irrelevantes, pero no es un control de acceso: la IA puede montar cualquier proyecto registrado.

**Ciclo de vida de procesos**. Los servicios `stdio` arrancan al usarse y todo su árbol de procesos se libera tras quedar inactivos. Los servicios HTTP/SSE locales también pueden ser gestionados por Zevan —ejecutables locales, Python, Node.js, imágenes Docker, contenedores existentes y Docker Compose— con el mismo arranque bajo demanda y suspensión por inactividad. El tiempo de inactividad por defecto es de 10 minutos.

**Carga bajo demanda**. Cuando un servicio tiene demasiadas herramientas, esta opción agrupa los servicios con más de 8 herramientas en una sola herramienta proxy que la IA despliega cuando la necesita, y permite fijar las herramientas frecuentes. Viene desactivada por defecto.

## Funciones principales

### Gestión de servicios MCP

Cada herramienta puede activarse, desactivarse, renombrarse o cambiar su descripción de forma independiente, y también puedes limitar qué clientes ven cada servicio. Las herramientas se pueden probar desde la interfaz y, si algo falla, consultar el `stderr` del servicio.

<p align="center"><img src="./images/en/services-tools.png" alt="Lista de servicios MCP agrupada por Global, Proyecto y Sin vincular, con conteo de herramientas, estimación de contexto y uso de memoria" width="860" /></p>

### Biblioteca de skills

Escanea las carpetas de skills de cada cliente, detecta skills con el mismo nombre y distingue si apuntan a la misma carpeta, tienen contenido idéntico o contenido distinto. Cuando difieren, puedes comparar versiones antes de elegir cuál importar.

Los skills se pueden instalar en el directorio compartido `~/.agents/skills`, en un cliente concreto o en un proyecto concreto. Al instalarlos en un proyecto, Zevan mantiene `.git/info/exclude` automáticamente sin afectar los skills ya rastreados por Git en el repositorio. Editar o actualizar un skill en Zevan conserva su historial de versiones para comparar y revertir.

<p align="center"><img src="./images/en/skills-library.png" alt="Vista de tarjetas de la biblioteca de skills con grupos, etiquetas y estado de instalación por cliente" width="860" /></p>

### Mercado en línea

Incluye 9 fuentes integradas y permite añadir las tuyas:

- **Skills**: ModelScope, SkillHub, ClawHub, CocoLoop, Skill0, Vercel, Cloudflare
- **Servicios MCP**: MCP Registry, ModelScope

Puedes previsualizar los archivos de un skill antes de importarlo. En los servicios MCP se rellenan automáticamente el transporte y los parámetros de arranque, señalando los campos obligatorios que falten.

### Estadísticas, registros y copias de seguridad

El Resumen contabiliza las llamadas en ventanas de 24 horas, 7 días y 30 días, muestra los servicios, herramientas y clientes más usados y estima el contexto que ocupa cada servicio. Cada llamada queda registrada para filtrarla, revisar argumentos y resultados censurados o repetirla en el acto.

Las configuraciones y skills pueden respaldarse en WebDAV, almacenamiento compatible con S3 o un repositorio privado de GitHub, con cifrado local y sincronización automática.

<p align="center"><img src="./images/en/overview-stats.png" alt="Página de estadísticas con volumen de llamadas, top 5 y distribución de contexto MCP" width="860" /></p>

## Clientes y plataformas

Los siguientes 16 clientes admiten conexión 1 clic, además de escaneo e importación de configuraciones a nivel de usuario y de proyecto:

Claude Code · Codex · Cursor · Antigravity · VS Code · Windsurf · Trae / Trae CN · Gemini CLI · OpenCode · ZCode · Qoder · WorkBuddy · CodeBuddy · Kiro CLI · Kimi Code · Pi

DeepSeek Harness, Cline y Zed ofrecen fragmentos de configuración para pegar manualmente; DeepSeek Harness además admite escaneo e importación de configuraciones a nivel de proyecto.

| Plataforma | Arquitectura | Paquete | Requisitos |
| --- | --- | --- | --- |
| Windows | x64 / ARM64 | `-setup.exe`, `-portable.exe` | Runtime de WebView2 |
| macOS | Apple Silicon / Intel | `.dmg` | Ninguno |
| Linux | x64 / ARM64 | `.deb`, `.rpm`, `.AppImage` | WebKitGTK y bibliotecas de bandeja del sistema |

<details>
<summary><b>Parámetros de la pasarela y compatibilidad</b></summary>

- **Protocolo**: la pasarela es compatible con MCP `2025-03-26` y `2026-07-28`, y conecta servicios `stdio`, Streamable HTTP y HTTP+SSE heredado.
- **Carga bajo demanda**: añade `?tools=on-demand` al punto de entrada para forzar el plegado, o `?tools=all` para expandir todas las herramientas. Claude Code, Codex, Antigravity, Cursor, Qoder, Pi, OpenCode, Kiro CLI, Kimi Code y ZCode incorporan su propia búsqueda de herramientas y reciben siempre todas las herramientas salvo que se indique `?tools=on-demand` explícitamente.
- **Cambios en sesión activa**: con «Protección de caché de prefijo» activada, los cambios en la lista de herramientas se aplican en nuevas sesiones o al pulsar «Sincronizar» manualmente.
- **Directorio de datos**: `~/.zevan/` por defecto, modificable con `ZEVAN_HOME`. Las actualizaciones migran los datos automáticamente; una versión anterior abre datos más nuevos en solo lectura.
- **Interfaces estables**: parámetros de `/gateway`, metaherramientas, campos de `config.json` y `global.json`, y argumentos de la CLI `zevan`. `/api/v1/*` es solo para la interfaz integrada y puede cambiar.

</details>

<details>
<summary><b>Seguridad y privacidad</b></summary>

- **Red**: la pasarela escucha únicamente en `127.0.0.1` y valida `Host` y `Origin` en cada solicitud. Al explorar el mercado, hacer copias remotas o llamar a servicios MCP remotos se accede a las direcciones externas correspondientes.
- **Tokens**: un token de entrada solo accede a `/gateway`. La API de administración usa un token distinto enviado únicamente por cabecera HTTP, nunca en URLs ni registros.
- **Aislamiento de proyectos**: `/gateway?project=<id>` rechaza IDs de proyecto no registrados. Además, en cada servicio se pueden limitar los clientes autorizados.
- **Censura de datos**: los registros de llamadas, logs de ejecución y paquetes exportados por defecto ocultan automáticamente las credenciales.
- **Cifrado de copias**: opcional con `Argon2id + AES-256-GCM`, cifrado en local antes de subir.
- **Desinstalación**: restaura primero la configuración de los clientes desde «Instantáneas», revisa los enlaces simbólicos hacia la biblioteca de skills y los archivos que quieras conservar, y después elimina `~/.zevan/`.

</details>

## Desarrollo

Zevan está desarrollado con Rust y Tauri 2. Para compilar desde el código fuente se requiere Rust `1.98.1`, Node.js 22+ y pnpm 12:

```bash
pnpm --dir ui install
pnpm --dir ui run build
cargo run -p zevan-desktop

# Ejecutar solo la pasarela, sin la interfaz de escritorio
cargo run -p zevan-core --bin zevan-gateway -- --data-dir <directorio>
```

Antes de enviar código, lee [CONTRIBUTING.md](./CONTRIBUTING.md). Reporta errores y sugerencias en [GitHub Issues](https://github.com/lumeyore/zevan/issues), eliminando tokens y rutas locales antes de adjuntar registros o configuraciones. Para vulnerabilidades de seguridad, sigue el proceso privado de [SECURITY.md](../SECURITY.md). Los cambios por versión constan en [CHANGELOG.md](../CHANGELOG.md).

## Licencia

[MIT](../LICENSE). Las licencias de componentes de terceros figuran en [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md).
