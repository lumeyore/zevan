<div align="center">

# <img src="../apps/zevan-desktop/icons/128x128.png" alt="Zevan" width="32" height="32" align="absmiddle" />&nbsp; Zevan

**Pasarela MCP de escritorio para flujos multiagente.**

Centraliza los servicios MCP repartidos entre Claude Code, Cursor, Codex y otros clientes: configura una sola vez y compártelos en todos.

<p>
  <img src="https://img.shields.io/badge/version-v0.2.1-4d6bfe" alt="version">
  <a href="../LICENSE"><img src="https://img.shields.io/badge/License-MIT-yellow.svg" alt="license"></a>
  <a href="#compatibilidad"><img src="https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-4d6bfe" alt="platform"></a>
  <a href="#compatibilidad"><img src="https://img.shields.io/badge/MCP-2025--03--26%20%7C%202026--07--28-339933" alt="MCP"></a>
  <a href="https://linux.do/"><img src="https://img.shields.io/badge/LINUX-DO-FFB003.svg" alt="LINUX DO"></a>
</p>

[English](../README.md) · [简体中文](./README.zh-CN.md) · [繁體中文](./README.zh-TW.md) · [日本語](./README.ja.md) · [한국어](./README.ko.md) · [Deutsch](./README.de.md) · [Français](./README.fr.md) · **Español**

<a href="#vista-previa">Vista previa</a> · <a href="#instalación">Instalación</a> · <a href="#clientes-compatibles">Clientes compatibles</a> · <a href="#seguridad">Seguridad</a> · <a href="#compatibilidad">Compatibilidad</a>

<img src="./images/en/overview-light.png" alt="Resumen · Enrutamiento en vivo y servicios gestionados" />

</div>

---

## ¿Qué problema resuelve Zevan?

Cada agente de IA mantiene su propia configuración MCP de forma independiente: cada vez que agregas o ajustas un servicio tienes que repetir el cambio en todos los clientes. Además, la mayoría de los agentes comparten su configuración MCP entre todas las sesiones por defecto, de modo que un servicio dedicado a un proyecto también se carga en otras sesiones y ocupa espacio en la ventana de contexto.

Zevan ofrece un punto de entrada MCP local unificado. Cada cliente solo se conecta una vez a la pasarela, mientras los servicios upstream se mantienen desde un único panel y se comparten entre clientes. La pasarela aísla los servicios por proyecto activo y enruta automáticamente las herramientas necesarias, evitando que herramientas ajenas entren en otras sesiones.

![Diagrama de arquitectura de Zevan](./images/en/architecture.png)

## Por qué Zevan

- **Mantén una sola configuración upstream.** Agrega, edita, activa o desactiva cualquier servicio desde la consola de escritorio; cada cliente conserva únicamente una entrada hacia la pasarela local y los cambios se aplican al instante al guardar.
- **Carga bajo demanda por proyecto.** El punto de entrada predeterminado expone inicialmente las herramientas globales (`Global`) y el índice de proyectos registrados; al entrar en un espacio de trabajo se montan las herramientas exclusivas de ese proyecto para que las demás no entren en el contexto del modelo.
- **Arranque bajo demanda y liberación automática de procesos.** Los servicios locales `stdio` solo inician su subproceso en la primera llamada, admiten reutilización global, por proyecto o por sesión, y limpian el árbol de procesos al quedar inactivos o finalizar la sesión.
- **Servicios locales HTTP/SSE en modo Gestionado.** Los binarios locales, Python, Node.js y Docker (imagen gestionada, contenedor existente o pila Compose) también pueden ejecutarse en modo `Gestionado`: se activan en la primera llamada (`Activo`) y pasan a `En reposo` tras un periodo de inactividad para liberar RAM. El panel lateral «Memoria» resume el consumo de Zevan y cada servicio activo, y permite suspender servicios uno a uno o todos a la vez.
- **Conexión 1 clic para los principales agentes con instantáneas de respaldo.** Zevan combina la entrada `zevan` según el formato propio de cada cliente, respalda automáticamente el archivo original antes de escribir y permite comparar cambios y revertir con un clic desde «Instantáneas». → [Clientes compatibles](#clientes-compatibles)
- **Tokens independientes y alcance de visibilidad por cliente.** Genera tokens de entrada dedicados por cliente para distinguir el origen en la topología y los registros, y restringe cada upstream a «Todos» o a clientes «Seleccionados». → [Seguridad](#seguridad)
- **Visualización en tiempo real del enrutamiento de herramientas.** Resumen y Proyectos muestran con conexiones animadas qué clientes acceden a qué servicios globales o de proyecto, qué herramienta se ejecuta y el estado de cada servicio (`Listo`, `Sin conectar`, `Sin conexión`, `Desactivado`).
- **Nativo en Rust, ligero en segundo plano.** El núcleo de la pasarela está escrito en Rust y la aplicación de escritorio usa Tauri 2, manteniendo un consumo mínimo de memoria incluso en ejecución continua.
- **Sin romper la caché de prefijo del modelo.** Suspender o reactivar servicios no altera la lista de herramientas que ven los clientes. Con «Protección de caché de prefijo» activada, los cambios realizados a mitad de una conversación se difieren hasta la siguiente sesión, reduciendo invalidaciones innecesarias de caché.

## Vista previa

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./images/en/overview-light.png" alt="Resumen · Enrutamiento en vivo y servicios gestionados" /><br />
      <sub>Resumen · Enrutamiento en vivo y servicios gestionados</sub>
    </td>
    <td width="50%" align="center">
      <img src="./images/en/overview-dark.png" alt="Resumen · Tema oscuro" /><br />
      <sub>Resumen · Tema oscuro</sub>
    </td>
  </tr>
</table>

<details>
<summary>Ver más capturas de pantalla de la interfaz</summary>

#### Paneles flotantes de Resumen

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./images/en/overview-context.png" alt="Desglose de tokens del contexto actual: residente global y proyecto bajo demanda" /><br />
      <sub>Desglose de tokens del contexto actual: residente global y proyecto bajo demanda</sub>
    </td>
    <td width="50%" align="center">
      <img src="./images/en/overview-resource.png" alt="Detalle del panel Memoria y suspensión masiva con un clic" /><br />
      <sub>Detalle del panel Memoria y suspensión masiva con un clic</sub>
    </td>
  </tr>
</table>

#### Servicios MCP

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./images/en/services-tools.png" alt="Estimación de tokens por herramienta, llamadas en 7 días y desactivación de herramientas sin uso" /><br />
      <sub>Estimación de tokens por herramienta, llamadas en 7 días y desactivación de herramientas sin uso</sub>
    </td>
    <td width="50%" align="center">
      <img src="./images/en/services-managed.png" alt="Gestión de Docker Compose y política de reposo bajo demanda" /><br />
      <sub>Gestión de Docker Compose y política de reposo bajo demanda</sub>
    </td>
  </tr>
  <tr>
    <td colspan="2" align="center">
      <img src="./images/en/services-add-managed.png" alt="Añadir servicio y configuración gestionada de proceso local o contenedor" width="50%" /><br />
      <sub>Añadir servicio y configuración gestionada de proceso local o contenedor</sub>
    </td>
  </tr>
</table>

#### Proyectos

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./images/en/projects-list.png" alt="Tarjetas de múltiples proyectos y estado de sesiones activas" /><br />
      <sub>Tarjetas de múltiples proyectos y estado de sesiones activas</sub>
    </td>
    <td width="50%" align="center">
      <img src="./images/en/projects-detail.png" alt="Servicios dedicados por proyecto y punto de entrada aislado" /><br />
      <sub>Servicios dedicados por proyecto y punto de entrada aislado</sub>
    </td>
  </tr>
  <tr>
    <td colspan="2" align="center">
      <img src="./images/en/projects-routing.png" alt="Enrutamiento en vivo por proyecto y aislamiento entre proyectos" width="50%" /><br />
      <sub>Enrutamiento en vivo por proyecto y aislamiento entre proyectos</sub>
    </td>
  </tr>
</table>

#### Acceso de clientes e instantáneas

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./images/en/clients-access.png" alt="Tokens por cliente, colores de ruta y alcance de visibilidad" /><br />
      <sub>Tokens por cliente, colores de ruta y alcance de visibilidad</sub>
    </td>
    <td width="50%" align="center">
      <img src="./images/en/clients-setup-diff.png" alt="Verificación previa de conexión 1 clic y diff completo" /><br />
      <sub>Verificación previa de conexión 1 clic y diff completo</sub>
    </td>
  </tr>
  <tr>
    <td colspan="2" align="center">
      <img src="./images/en/clients-snapshots.png" alt="Comparación de instantáneas históricas y reversión con un clic" width="50%" /><br />
      <sub>Comparación de instantáneas históricas y reversión con un clic</sub>
    </td>
  </tr>
</table>

#### Importar config

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./images/en/import-supported.png" alt="Detección automática de 19 clientes de IA populares" /><br />
      <sub>Detección automática de 19 clientes de IA populares</sub>
    </td>
    <td width="50%" align="center">
      <img src="./images/en/import-scan-diff.png" alt="Escaneo de solo lectura, deduplicación y diff entre clientes" /><br />
      <sub>Escaneo de solo lectura, deduplicación y diff entre clientes</sub>
    </td>
  </tr>
</table>

#### Registros de llamadas

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./images/en/logs-list.png" alt="Filtros multidimensionales y flujo de llamadas en tiempo real" /><br />
      <sub>Filtros multidimensionales y flujo de llamadas en tiempo real</sub>
    </td>
    <td width="50%" align="center">
      <img src="./images/en/logs-inspector.png" alt="Inspector detallado con ocultación automática y repetición directa" /><br />
      <sub>Inspector detallado con ocultación automática y repetición directa</sub>
    </td>
  </tr>
</table>

#### Configuración y acceso rápido

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./images/en/settings-runtime.png" alt="Ejecución básica, ocultación automática y protección de caché de prefijo" /><br />
      <sub>Ejecución básica, ocultación automática y protección de caché de prefijo</sub>
    </td>
    <td width="50%" align="center">
      <img src="./images/en/command-palette-dark.png" alt="Paleta global de navegación rápida Ctrl+K" /><br />
      <sub>Paleta global de navegación rápida Ctrl+K</sub>
    </td>
  </tr>
</table>

</details>

## Clientes compatibles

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

Las diferencias de formato se generan automáticamente para cada cliente; Antigravity y Windsurf utilizan `serverUrl`.

## Otras capacidades

| Capacidad | Descripción |
| --- | --- |
| **Prueba de conexión y ejecución de herramientas** | Comprueba la conectividad y recupera las herramientas antes de guardar; prueba cualquier herramienta con parámetros JSON directamente sin registrarla en los logs ni estadísticas. |
| **Registros de llamadas y auditoría** | Filtra el historial por cliente, servicio o estado, inspecciona latencia, errores y cargas de entrada/salida con credenciales ocultas, y vuelve a ejecutar la llamada en el acto. |
| **Sondas remotas y recomprobación sin conexión** | Comprueba automáticamente el estado de los servicios remotos globales y de proyectos activos; los servicios en estado `Sin conexión` se reintentan en segundo plano y admiten recomprobación manual con un clic. |
| **Reglas de enrutamiento bajo demanda** | La página «Acceso de clientes» incluye un fragmento de regla listo para copiar en `AGENTS.md` o `CLAUDE.md` y activar de forma estable `zevan__use_project` y `zevan__call_tool`. |
| **Migración de configuración y actualizaciones en la app** | Exporta paquetes de configuración saneados con vista previa de diferencias antes de importar; la app de escritorio detecta nuevas versiones, valida firmas y actualiza directamente. |
| **Estimación de tokens y personalización de herramientas** | Estima el peso en tokens de contexto por servicio y herramienta; usa «Personalizar» para definir alias y descripciones por defecto o por cliente sin modificar el servicio upstream. |
| **Protección de caché de prefijo** | Al activarla, detiene las actualizaciones de la lista de herramientas a mitad de conversación para evitar invalidaciones de la caché de prefijo del modelo, con sincronización manual cuando haga falta. |
| **Interfaz multilingüe** | Admite 8 idiomas (inglés, chino simplificado y tradicional, japonés, coreano, alemán, francés y español) además de «Seguir al sistema»; cambio instantáneo sin recargar desde «Configuración» o `Ctrl+K`, cubriendo la consola, la bandeja del sistema, los diálogos nativos y el diagnóstico de conflicto de puertos. |

## Instalación

Descarga el paquete de tu plataforma desde [GitHub Releases](https://github.com/lumeyore/zevan/releases) y ejecútalo: instalador NSIS y ejecutable portátil único (x64 / ARM64) para Windows, `.dmg` (Apple Silicon / Intel) para macOS, y `.deb`, `.rpm` y `.AppImage` único (x64 / ARM64) para Linux. La pasarela escucha por defecto en `http://127.0.0.1:18765/gateway`. Al iniciarla por primera vez, escanea tus configuraciones locales en «Importar config» o agrega servicios en «Servicios MCP», luego crea un token en «Acceso de clientes» y pulsa «Conexión 1 clic».

Si prefieres configurar manualmente, copia el bloque correspondiente desde «Acceso de clientes → Ver fragmento de configuración». A continuación se muestra un ejemplo JSON genérico; en Antigravity y Windsurf sustituye `url` por `serverUrl`:

```json
{
  "mcpServers": {
    "zevan": {
      "type": "http",
      "url": "http://127.0.0.1:18765/gateway",
      "headers": {
        "Authorization": "Bearer <tu-token-de-acceso>"
      }
    }
  }
}
```

### Compilar desde el código fuente

```bash
pnpm --dir ui install
pnpm --dir ui run build
cargo run -p zevan-desktop
```

Consulta los requisitos de entorno, modo CLI, puertas de prueba y guía de contribución en [docs/CONTRIBUTING.md](./CONTRIBUTING.md).

## Seguridad

| Riesgo | Cómo responde Zevan |
| --- | --- |
| **Escalada de permisos de tokens** | Los tokens de entrada solo acceden a `/gateway`; los endpoints de administración `/api/v1/*` únicamente aceptan el token de administración independiente mediante cabeceras HTTP. |
| **Accesos externos y peticiones cross-origin** | La pasarela escucha exclusivamente en el bucle local `127.0.0.1` y valida `Host` y `Origin` en todas las solicitudes. |
| **Cruce de herramientas entre proyectos** | `/gateway` carga las herramientas del proyecto bajo demanda según el espacio de trabajo; `/gateway?project=<id>` expone únicamente los servicios dedicados del proyecto indicado y bloquea proyectos no registrados. |
| **Filtración de credenciales en registros y exportaciones** | Las cargas de llamadas, los registros de ejecución y los paquetes exportados por defecto ocultan automáticamente las credenciales; campos solo visuales como notas o colores nunca entran en respuestas del protocolo MCP. |

La configuración local, la base de datos `zevan.db`, las instantáneas y los registros se almacenan por defecto en `~/.zevan/` y pueden reubicarse con la variable de entorno `ZEVAN_HOME`. Antes de desinstalar, revierte la configuración de tus clientes desde «Instantáneas» y elimina ese directorio para una limpieza completa.

## Compatibilidad

| Plataforma | Arquitecturas | Formatos de distribución | Notas |
| --- | --- | --- | --- |
| Windows | x64 / ARM64 | Instalador NSIS (`-setup.exe`), portátil en archivo único (`-portable.exe`) | La app de escritorio requiere el runtime del sistema WebView2 |
| macOS | Apple Silicon / Intel | `.dmg` | WebKit nativo; admite actualizaciones firmadas integradas |
| Linux | x64 / ARM64 | `.deb`, `.rpm`, `.AppImage` único | La app de escritorio requiere WebKitGTK y librerías de bandeja del sistema |

- Hacia el exterior, la pasarela expone únicamente un punto de entrada MCP sobre HTTP puro compatible con MCP `2025-03-26` y `2026-07-28`; hacia los servicios upstream admite `stdio`, Streamable HTTP y HTTP+SSE heredado.
- **Niveles de estabilidad de interfaz**: el punto de entrada `/gateway` y sus parámetros de consulta, los nombres y la semántica de las metaherramientas integradas (`zevan__use_project` y `zevan__call_tool`), los campos de esquema de `config.json` y `global.json`, y los argumentos CLI de `zevan` son interfaces estables cuyos cambios pasan por migraciones versionadas documentadas en el CHANGELOG. La API `/api/v1` es interna para la consola integrada y puede cambiar entre versiones.

## Licencia

Envía reportes de errores y propuestas en [GitHub Issues](https://github.com/lumeyore/zevan/issues); reporta vulnerabilidades de seguridad de forma privada según [SECURITY.md](../SECURITY.md).

Licenciado bajo [MIT](../LICENSE); las licencias de componentes de código abierto de terceros se encuentran en [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md).
