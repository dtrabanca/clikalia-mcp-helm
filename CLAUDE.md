# clikalia-mcp-REPLACE_ME

MCP server for **MyService** — deployed on Kubernetes via clikalia-infra GitOps, accessible via Streamable HTTP.

---

## Crear un nuevo MCP desde esta plantilla

### Paso 1 — Renombrar placeholders

Busca `my-service`, `my-service-mcp`, `MyService`, `REPLACE_ME` en todo el repo y reemplaza con el nombre real de tu servicio.

Ficheros a tocar:

- [ ] `service-mcp/package.json` — `name`, `description`, `keywords`
- [ ] `service-mcp/src/toolDefinitions.ts` — `MCP_SERVER_INFO.name`, nombres y descripciones de tools
- [ ] `service-mcp/src/serviceClient.ts` — renombrar fichero, implementar llamadas a la API, actualizar nombres de env vars
- [ ] `service-mcp/src/mcpServer.ts` — actualizar import, añadir handlers de tools
- [ ] `service-mcp/tests/serviceClient.test.mjs` — actualizar import, añadir tests reales
- [ ] `.github/workflows/cicd-rc.yml` — renombrar fichero, actualizar `VERSION_PREFIX` y tag de imagen
- [ ] `.github/workflows/notify-hub.yml` — actualizar el prefijo de versión (línea `VERSION=\"${VERSION#*-v}\"`)
- [ ] `mcp-hub.json` — rellenar todos los campos (ver sección más abajo)
- [ ] `release-please-config.json` — actualizar `package-name`
- [ ] `.release-please-manifest.json` — actualizar key para que coincida con el directorio del paquete
- [ ] `Dockerfile` — sin cambios salvo que el directorio no sea `service-mcp`

### Paso 2 — Configurar Azure AD (AUTH_MODE=oauth)

Crea dos app registrations en Entra:

**App de recurso** (`clikalia-mcp-<nombre>`) — el servidor MCP en sí:
1. Azure Portal → App registrations → New registration
2. En **Expose an API** → añadir scope `access_as_user` (type: User)
3. En **Manifest** → `requestedAccessTokenVersion: 2`
4. Apunta el `Application (client) ID` → será `CLIENT_ID` en Doppler
5. En **Authentication** → añadir el `Identifier URI` → será `OAUTH_APP_ID_URI` en Doppler
6. *(Opcional)* Crea app roles `<nombre>.read` / `<nombre>.write` si necesitas RBAC por rol

**App de cliente Claude** (`clikalia-mcp-<nombre>-claude`) — la app que usa Claude.ai para autenticarse:
1. Azure Portal → App registrations → New registration
2. En **Authentication** → Web → Redirect URIs: `https://claude.ai/api/mcp/auth_callback` y `https://claude.com/api/mcp/auth_callback`
3. En **API permissions** → Add permission → selecciona la app de recurso → `access_as_user`
4. Apunta el `Application (client) ID` → será `OAUTH_CLIENT_APP_CLIENT_ID` en Doppler
5. En el **Enterprise Application** de esta app: asigna los usuarios/grupos que podrán conectarse

> **Importante:** `CLIENT_ID` = app de recurso. `OAUTH_CLIENT_APP_CLIENT_ID` = app de cliente Claude. Son dos apps distintas. Intercambiarlos rompe el flujo OAuth.

### Paso 3 — Configurar Doppler

Crea el proyecto `clikalia-mcp-<nombre>` en Doppler con config `dev` (y `prd` cuando corresponda).

Variables obligatorias para `AUTH_MODE=oauth`:

| Variable | Valor |
|---|---|
| `AUTH_MODE` | `oauth` |
| `PUBLIC_BASE_URL` | `https://<nombre>-mcp.dev.clikaliaes.com` |
| `TENANT_ID` | ID del tenant de Entra |
| `CLIENT_ID` | Client ID de la **app de recurso** (`clikalia-mcp-<nombre>`) |
| `OAUTH_APP_ID_URI` | Identifier URI de la app de recurso |
| `OAUTH_CLIENT_APP_CLIENT_ID` | Client ID de la **app de cliente Claude** (`clikalia-mcp-<nombre>-claude`) |
| `OAUTH_REQUIRED_SCOPES` | `access_as_user` (o el scope/rol que corresponda) |

### Paso 4 — Implementar los tools

1. `src/toolDefinitions.ts` — añadir entrada a `TOOL_DEFINITIONS`
2. `src/serviceClient.ts` — implementar la llamada a la API con tipado TypeScript
3. `src/mcpServer.ts` — añadir handler en `createToolHandlers`
4. `tests/serviceClient.test.mjs` — añadir casos de test
5. `mcp-hub.json` — añadir nombre del tool a `tools[]`

### Paso 5 — Desplegar en Kubernetes

Ver **[deploy/DEPLOY.md](deploy/DEPLOY.md)** para la guía completa de despliegue vía clikalia-infra GitOps.

Resumen:
1. Push a `master` → CI genera imagen RC automáticamente
2. Añade fichero de valores en `clikalia-infra/esp/env/dev/helm/es/applications/`
3. Configura secretos en Doppler
4. Abre PR en `clikalia-infra` → ArgoCD despliega en ~3 minutos tras merge

---

## Sincronización automática con clikalia-mcp-hub

> Cada vez que se publique el servidor, **dos ficheros** son los responsables de que aparezca en el hub. Sin ellos, no hay sync.

### Ficheros obligatorios

#### `mcp-hub.json` (raíz del repo)

```json
{
  "name": "my-service",
  "display_name": "My Service",
  "description": "Una frase que describe qué puede hacer Claude con este servidor.",
  "version": "0.1.0",
  "category": "observability",
  "transport": "streamable-http",
  "source": {
    "type": "remote",
    "url_dev":  "https://my-service-mcp.dev.clikaliaes.com/mcp",
    "url_prod": "https://my-service-mcp.clikaliaes.com/mcp",
    "k8s_manifests": "deploy/k8s/",
    "source_repo": "ClikaliaTech/clikalia-mcp-my-service"
  },
  "auth": {
    "type": "oauth",
    "description": "OAuth 2.0 via Microsoft Entra ID."
  },
  "tools": ["tool_one", "tool_two"]
}
```

#### `.github/workflows/notify-hub.yml`

Ya incluido en esta plantilla. Se activa en dos situaciones:

| Evento | Cuándo |
|---|---|
| Push a `master` con cambios en `mcp-hub.json` | Cuando actualizas metadatos, tools, etc. |
| Release publicado | Cuando release-please crea una nueva versión |

---

## Commands

```bash
cd service-mcp
npm install           # instalar dependencias
npm run build         # compilar TypeScript → dist/
npm run typecheck     # type-check sin emitir ficheros
npm test              # ejecutar tests (usa tsx para resolver imports TS)
npm run lint          # análisis estático
npm run dev           # servidor HTTP con live reload (localhost:3000)
```

## Architecture

```
server-http.ts       → HTTP entry point (K8s)
server-stdio.ts      → stdio entry point (local Claude Desktop)
src/
  mcpServer.ts       → MCP server wiring (tool dispatch + RBAC)
  toolDefinitions.ts → tool schemas (TypeScript)
  serviceClient.ts   → external API calls (TypeScript)
  permissions.ts     → Entra app-role → tool mapping
  auth.ts            → outbound OAuth2 Client Credentials
  httpApp.ts         → Express app + /mcp route
  httpAuth.ts        → inbound auth: none / api-key / oauth proxy
  httpConfig.ts      → env config loader
  logger.ts          → structured JSON logging
  utils.ts           → shared helpers (AppError, requestJson, etc.)
  types.ts           → shared TypeScript interfaces
```

## Deployment

Todo el despliegue se hace vía GitOps a través de [clikalia-infra](https://github.com/ClikaliaTech/clikalia-infra). Ver **[deploy/DEPLOY.md](deploy/DEPLOY.md)** para la guía completa.

No usar `kubectl apply` directamente.
