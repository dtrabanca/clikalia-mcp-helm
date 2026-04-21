# Deploying to Kubernetes via clikalia-infra

Clikalia uses a **pure GitOps** model. You never apply manifests directly to the cluster. Instead, you add a YAML values file to [clikalia-infra](https://github.com/ClikaliaTech/clikalia-infra) and ArgoCD handles the rest.

---

## How it works

```
1. You push a values file to clikalia-infra (this guide)
       ↓
2. ArgoCD detects the change (every ~3 minutes)
       ↓
3. ArgoCD renders the helmchart-infra-application Helm chart
   with your values file
       ↓
4. ArgoCD applies the resulting Kubernetes resources:
   Deployment, Service, ServiceAccount, PDB, DopplerSecret
       ↓
5. The Doppler operator injects secrets into your pod as env vars
       ↓
6. Your MCP server is running
```

---

## Step 1 — Build and publish a Docker image

The CI/CD pipeline in this repo handles image builds automatically:

| Event | Image tag | Use |
|-------|-----------|-----|
| Push to `master` | `<name>-mcp-rc-<timestamp>` | Dev deployment |
| Tag `<name>-mcp-v1.2.3` (from release PR) | `<name>-mcp-v1.2.3`, `latest` | Production |

Images are pushed to:
```
europe-west1-docker.pkg.dev/infra-359008/docker/<your-service>-mcp
```

To trigger a dev image build: merge to `master`. The `cicd-rc.yml` workflow runs automatically.

---

## Step 2 — Create a Doppler project

Before deploying, create the Doppler project that will hold your secrets:

1. Go to [Doppler](https://dashboard.doppler.com) → **Create Project** → name it `clikalia-mcp-<your-service>`
2. Add a `dev` config (and `prd` when ready for production)
3. Add your secrets. Minimum required:

| Variable | Value |
|----------|-------|
| `AUTH_MODE` | `api-key` or `oauth` |
| `SERVICE_API_KEY` | API key for your external service |
| `API_KEY` | (if `AUTH_MODE=api-key`) The key Claude will use to authenticate |

For `AUTH_MODE=oauth` see the full variable list in [README.md](../README.md#authmodeauth).

4. In **Access** → create a **Service Token** with read access → you will need this in Step 3.

> The Doppler operator in the cluster reads secrets using this service token and injects them as a Kubernetes Secret, which the pod mounts as environment variables.

---

## Step 3 — Add a values file to clikalia-infra

Create a PR in [ClikaliaTech/clikalia-infra](https://github.com/ClikaliaTech/clikalia-infra) adding one file:

**Path:** `esp/env/dev/helm/es/applications/<your-service>-mcp.yaml`

```yaml
name: <your-service>-mcp-app
serviceAccount: <your-service>-mcp-app
projectId: infra-esp-dev-373710
environment: dev

image: europe-west1-docker.pkg.dev/infra-359008/docker/<your-service>-mcp
tag: <your-service>-mcp-rc-<timestamp>    # from the CI build output

replicas: 2
containerPort: 3000

services:
  - name: <your-service>-mcp-app

dopplerSecret:
  name: <your-service>-mcp-app
  tokenSecretName: doppler-token
  project: clikalia-mcp-<your-service>
  config: dev

pdb:
  minAvailable: 1

readinessProbePath: /readyz
livenessProbePath:  /healthz
```

> **`tag`** is the Docker image tag. Use the RC tag output by the `cicd-rc.yml` CI run (visible in the GitHub Actions log or Artifact Registry).

> **`dopplerSecret.tokenSecretName: doppler-token`** references an existing cluster Secret that holds the Doppler service token for the namespace. This Secret is pre-created by the platform team — you do not need to create it.

### Optional: Kubernetes RBAC

If your MCP calls the Kubernetes API (e.g. listing pods, reading logs), add a `clusterRole` block:

```yaml
clusterRole:
  rules:
    - apiGroups: [""]
      resources: ["pods", "pods/log", "events"]
      verbs: ["get", "list", "watch"]
    - apiGroups: ["apps"]
      resources: ["deployments"]
      verbs: ["get", "list", "watch", "patch"]
```

This creates a `ClusterRole` and `ClusterRoleBinding` bound to your service account. Only add this if your tools actually need Kubernetes API access.

### Optional: resource limits

```yaml
cpuRequest:    100m
memoryRequest: 192Mi
cpuLimit:      500m
memoryLimit:   512Mi
```

---

## Step 4 — Store the Doppler service token

The `dopplerSecret.tokenSecretName: doppler-token` field references a pre-existing cluster Secret. The platform team creates this Secret per namespace using the service token from Doppler.

Share your Doppler service token with the platform team (via a secure channel) so they can add it before you merge your PR.

---

## Step 5 — Merge and observe

1. Get your PR reviewed and merged into the `feature/...` or `master` branch of `clikalia-infra`.
2. Within ~3 minutes ArgoCD detects the change and begins syncing.
3. Check the ArgoCD dashboard at [argocd.dev.clikaliaes.com](https://argocd.dev.clikaliaes.com) — find your application and verify it reaches **Healthy / Synced**.
4. Test the MCP endpoint:
   ```bash
   curl https://<your-service>-mcp.dev.clikaliaes.com/healthz
   # → {"status":"ok","uptimeSeconds":12}
   ```

---

## Promoting to production

1. Merge a release PR (created automatically by `release-please`) to tag the production image.
2. Add a production values file at `esp/env/pro/helm/es/applications/<your-service>-mcp.yaml` with:
   - `environment: pro`
   - `projectId: <prod-project-id>`
   - `tag: <your-service>-mcp-v1.2.3` (the release tag)
   - `dopplerSecret.config: prd`
   - `replicas: 2` or more
3. Open a PR in `clikalia-infra` targeting the `main`/`master` branch.

---

## Useful references

| Resource | URL |
|----------|-----|
| ArgoCD (dev) | https://argocd.dev.clikaliaes.com |
| Artifact Registry | https://console.cloud.google.com/artifacts/docker/infra-359008/europe-west1/docker |
| Doppler | https://dashboard.doppler.com |
| clikalia-infra repo | https://github.com/ClikaliaTech/clikalia-infra |
| helmchart-infra-application | ClikaliaTech/helmchart-infra-monorepo |
