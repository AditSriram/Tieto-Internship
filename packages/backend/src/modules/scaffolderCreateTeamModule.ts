import {
  AuthService,
  BackstageCredentials,
  coreServices,
  createBackendModule,
} from '@backstage/backend-plugin-api';
import { CatalogService, catalogServiceRef } from '@backstage/plugin-catalog-node';
import { createTemplateAction, scaffolderActionsExtensionPoint } from '@backstage/plugin-scaffolder-node';

import {
  getPostgresTeamStore,
  postgresTeamEntityProvider,
  PostgresTeamStore,
} from './postgresTeamCatalogStorage';

type MembershipOperation = 'add' | 'remove' | 'replace';

function normalizeEntityName(value: string): string {
  return value.trim().toLowerCase();
}

function extractGroupName(input: string): string {
  const normalized = normalizeEntityName(input);
  if (!normalized) {
    return '';
  }

  const refMatch = normalized.match(/^group:[^/]+\/([a-z0-9]+(?:-[a-z0-9]+)*)$/);
  if (refMatch) {
    return refMatch[1];
  }

  return normalized;
}

function uniqueMembers(members: string[]): string[] {
  return Array.from(new Set(members.map(normalizeEntityName).filter(Boolean)));
}

function applyMembershipOperation(existing: string[], incoming: string[], operation: MembershipOperation): string[] {
  const current = uniqueMembers(existing);
  const next = uniqueMembers(incoming);

  if (operation === 'replace') {
    return next;
  }

  if (operation === 'remove') {
    const toRemove = new Set(next);
    return current.filter(member => !toRemove.has(member));
  }

  return uniqueMembers([...current, ...next]);
}

async function getCatalogEntitiesByRef(
  catalog: CatalogService,
  credentials: BackstageCredentials,
  entityRefs: string[],
) {
  const response = await catalog.getEntitiesByRefs(
    { entityRefs },
    { credentials },
  );

  return new Map(entityRefs.map((entityRef, index) => [entityRef, response.items[index]]));
}

async function ensureParentGroupExists(
  catalog: CatalogService,
  credentials: BackstageCredentials,
  parent: string,
) {
  const parentRef = `group:default/${normalizeEntityName(parent)}`;
  const entity = await catalog.getEntityByRef(parentRef, { credentials });
  if (!entity) {
    throw new Error(`Parent group '${parent}' does not exist in the catalog`);
  }
}

async function ensureGeneratedUsersExist(options: {
  store: PostgresTeamStore;
  catalog: CatalogService;
  credentials: BackstageCredentials;
  memberNames: string[];
}) {
  const userRefs = options.memberNames.map(member => `user:default/${member}`);
  const existing = await getCatalogEntitiesByRef(options.catalog, options.credentials, userRefs);
  const missing = options.memberNames.filter(member => !existing.get(`user:default/${member}`));

  if (missing.length) {
    await options.store.upsertGeneratedUsers(missing);
  }
}

function createLocalCreateTeamGroupAction(options: {
  store: PostgresTeamStore;
  catalog: CatalogService;
  auth: AuthService;
}) {
  return createTemplateAction({
    id: 'local:create-team-group',
    description: 'Create a Group entity backed by PostgreSQL and synchronized into the software catalog',
    schema: {
      input: {
        teamName: z =>
          z
            .string({ description: 'Backstage group name (lowercase with hyphens)' })
            .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/),
        displayName: z => z.string({ description: 'Human readable team name' }),
        description: z => z.string({ description: 'Team description' }),
        parent: z =>
          z
            .string({ description: 'Parent group name' })
            .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/),
        members: z => z.array(z.string()).optional(),
      },
      output: {
        entityRef: z => z.string(),
        storage: z => z.string(),
      },
    },
    async handler(ctx) {
      const credentials = await options.auth.getOwnServiceCredentials();
      const members = uniqueMembers(ctx.input.members ?? []);
      const teamName = extractGroupName(ctx.input.teamName);
      const parent = normalizeEntityName(ctx.input.parent);
      const entityRef = `group:default/${teamName}`;

      if (!teamName) {
        throw new Error('teamName is required');
      }

      await ensureParentGroupExists(options.catalog, credentials, parent);

      const existing = await options.catalog.getEntityByRef(entityRef, { credentials });
      if (existing) {
        throw new Error(`Group '${entityRef}' already exists in the catalog`);
      }

      await ensureGeneratedUsersExist({
        store: options.store,
        catalog: options.catalog,
        credentials,
        memberNames: members,
      });

      await options.store.upsertTeam({
        teamName,
        displayName: ctx.input.displayName,
        description: ctx.input.description,
        parent,
        members,
      });

      await postgresTeamEntityProvider.sync();

      ctx.logger.info(`Created PostgreSQL-backed group ${entityRef}`);
      ctx.output('entityRef', entityRef);
      ctx.output('storage', 'postgres');
    },
  });
}

function createLocalManageTeamMembersAction(options: {
  store: PostgresTeamStore;
  catalog: CatalogService;
  auth: AuthService;
}) {
  return createTemplateAction({
    id: 'local:add-team-members',
    description: 'Manage members in an existing PostgreSQL-backed Group entity',
    schema: {
      input: {
        teamName: z =>
          z
            .string({
              description:
                'Existing PostgreSQL-backed team group name or entity ref (for example team-mustang or group:default/team-mustang)',
            })
            .regex(/^(group:[^/]+\/)?[a-z0-9]+(-[a-z0-9]+)*$/),
        operation: z => z.enum(['add', 'remove', 'replace']).default('add'),
        members: z => z.array(z.string()).min(1),
      },
      output: {
        entityRef: z => z.string(),
        groupName: z => z.string(),
        storage: z => z.string(),
      },
    },
    async handler(ctx) {
      const credentials = await options.auth.getOwnServiceCredentials();
      const teamName = extractGroupName(ctx.input.teamName);
      const operation = (ctx.input.operation ?? 'add') as MembershipOperation;
      const members = uniqueMembers(ctx.input.members);
      const entityRef = `group:default/${teamName}`;

      if (!teamName) {
        throw new Error('teamName is required');
      }

      const existingTeam = await options.store.getTeam(teamName);
      if (!existingTeam) {
        const existingCatalogEntity = await options.catalog.getEntityByRef(entityRef, { credentials });
        if (existingCatalogEntity) {
          throw new Error(
            `Group '${entityRef}' exists, but it is not PostgreSQL-backed. Only teams created through this template can be updated here.`,
          );
        }

        throw new Error(`Group '${entityRef}' does not exist in PostgreSQL-backed storage`);
      }

      const nextMembers = applyMembershipOperation(existingTeam.members, members, operation);

      if (operation !== 'remove') {
        await ensureGeneratedUsersExist({
          store: options.store,
          catalog: options.catalog,
          credentials,
          memberNames: nextMembers,
        });
      }

      await options.store.updateTeamMembers(teamName, nextMembers);
      await postgresTeamEntityProvider.sync();

      ctx.logger.info(`Updated PostgreSQL-backed group ${entityRef} with operation '${operation}'`);
      ctx.output('entityRef', entityRef);
      ctx.output('groupName', teamName);
      ctx.output('storage', 'postgres');
    },
  });
}

export const scaffolderCreateTeamModule = createBackendModule({
  pluginId: 'scaffolder',
  moduleId: 'local-create-team-group',
  register({ registerInit }) {
    registerInit({
      deps: {
        auth: coreServices.auth,
        config: coreServices.rootConfig,
        catalog: catalogServiceRef,
        scaffolderActions: scaffolderActionsExtensionPoint,
      },
      async init({ auth, config, catalog, scaffolderActions }) {
        const store = await getPostgresTeamStore(config);

        scaffolderActions.addActions(
          createLocalCreateTeamGroupAction({ store, catalog, auth }),
          createLocalManageTeamMembersAction({ store, catalog, auth }),
        );
      },
    });
  },
});

export default scaffolderCreateTeamModule;
