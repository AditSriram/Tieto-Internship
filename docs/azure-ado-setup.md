# Azure / ADO Identity Setup

This repo uses two Entra app registrations:

1. `Backstage Sign-In` for user login (`auth.providers.microsoft`)
2. `Backstage Graph Sync` for catalog ingestion (`catalog.providers.microsoftGraphOrg`)

Using two apps is recommended to keep least privilege.

## 1) Backstage Sign-In App

Create in Azure Portal:

1. `Microsoft Entra ID` -> `App registrations` -> `New registration`
2. Name it `Backstage Sign-In`
3. Add redirect URI (Web):
   - `http://localhost:7007/api/auth/microsoft/handler/frame`

Capture:

- `Application (client) ID`
- `Directory (tenant) ID`
- A client secret from `Certificates & secrets`

Add Microsoft Graph **Delegated** permissions:

- `openid`
- `email`
- `offline_access`
- `User.Read`

Grant admin consent if required by tenant policy.

## 2) Backstage Graph Sync App

Create a second app registration:

1. `Microsoft Entra ID` -> `App registrations` -> `New registration`
2. Name it `Backstage Graph Sync`
3. Create client secret in `Certificates & secrets`

Add Microsoft Graph **Application** permissions:

- `User.Read.All`
- `GroupMember.Read.All`

Grant admin consent (required).

## 3) Map to Environment Variables

Use `.env.azure.example` as template and set:

- `AUTH_MICROSOFT_TENANT_ID`
- `AUTH_MICROSOFT_CLIENT_ID`
- `AUTH_MICROSOFT_CLIENT_SECRET`
- `GRAPH_MICROSOFT_TENANT_ID`
- `GRAPH_MICROSOFT_CLIENT_ID`
- `GRAPH_MICROSOFT_CLIENT_SECRET`

These are consumed by:

- `app-config.yaml` (development)
- `app-config.production.yaml` (production)

## 4) Roles Needed in Entra

For setup:

- `Application Administrator` or `Cloud Application Administrator` to create/manage app registrations
- `Global Administrator` (or equivalent role allowed by tenant policy) to grant admin consent for application permissions
