import { Config } from '@backstage/config';
import { Entity } from '@backstage/catalog-model';
import { DeferredEntity, EntityProvider, EntityProviderConnection } from '@backstage/plugin-catalog-node';
import { Pool, PoolConfig } from 'pg';

const POSTGRES_MANAGED_TAG = 'postgres-managed';

type StoredTeam = {
  team_name: string;
  display_name: string;
  description: string;
  parent_group: string;
  members: string[];
};

type StoredUser = {
  user_name: string;
  display_name: string;
};

type UpsertTeamInput = {
  teamName: string;
  displayName: string;
  description: string;
  parent: string;
  members: string[];
};

function normalizeName(value: string): string {
  return value.trim().toLowerCase();
}

function buildDisplayName(name: string): string {
  return name
    .split('-')
    .map(part => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

function readPoolConfig(config: Config): PoolConfig {
  const databaseConfig = config.getConfig('backend.database.connection');

  return {
    host: databaseConfig.getString('host'),
    port: databaseConfig.getOptionalNumber('port') ?? 5432,
    user: databaseConfig.getString('user'),
    password: databaseConfig.getOptionalString('password'),
    database: databaseConfig.getOptionalString('database') ?? 'backstage',
  };
}

function teamToEntity(team: StoredTeam): Entity {
  return {
    apiVersion: 'backstage.io/v1alpha1',
    kind: 'Group',
    metadata: {
      name: team.team_name,
      description: team.description,
      tags: [POSTGRES_MANAGED_TAG],
      annotations: {
        'local.backstage.io/storage': 'postgres',
      },
    },
    spec: {
      type: 'team',
      parent: team.parent_group,
      children: [],
      profile: {
        displayName: team.display_name,
      },
      members: team.members,
    },
  };
}

function userToEntity(user: StoredUser, memberOf: string[]): Entity {
  return {
    apiVersion: 'backstage.io/v1alpha1',
    kind: 'User',
    metadata: {
      name: user.user_name,
      tags: [POSTGRES_MANAGED_TAG],
      annotations: {
        'local.backstage.io/storage': 'postgres',
      },
    },
    spec: {
      profile: {
        displayName: user.display_name,
      },
      memberOf,
    },
  };
}

export class PostgresTeamStore {
  private readonly pool: Pool;
  private schemaReady?: Promise<void>;

  constructor(config: Config) {
    this.pool = new Pool(readPoolConfig(config));
  }

  async ensureSchema() {
    if (!this.schemaReady) {
      this.schemaReady = (async () => {
        await this.pool.query(`
          CREATE TABLE IF NOT EXISTS managed_team_groups (
            team_name TEXT PRIMARY KEY,
            display_name TEXT NOT NULL,
            description TEXT NOT NULL,
            parent_group TEXT NOT NULL,
            members JSONB NOT NULL DEFAULT '[]'::jsonb,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
          )
        `);

        await this.pool.query(`
          CREATE TABLE IF NOT EXISTS managed_team_users (
            user_name TEXT PRIMARY KEY,
            display_name TEXT NOT NULL,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
          )
        `);
      })();
    }

    await this.schemaReady;
  }

  async getTeam(teamName: string): Promise<StoredTeam | undefined> {
    await this.ensureSchema();

    const result = await this.pool.query<StoredTeam>(
      `
        SELECT team_name, display_name, description, parent_group, members
        FROM managed_team_groups
        WHERE team_name = $1
      `,
      [normalizeName(teamName)],
    );

    return result.rows[0];
  }

  async upsertTeam(input: UpsertTeamInput) {
    await this.ensureSchema();

    await this.pool.query(
      `
        INSERT INTO managed_team_groups (team_name, display_name, description, parent_group, members)
        VALUES ($1, $2, $3, $4, $5::jsonb)
        ON CONFLICT (team_name) DO UPDATE
        SET
          display_name = EXCLUDED.display_name,
          description = EXCLUDED.description,
          parent_group = EXCLUDED.parent_group,
          members = EXCLUDED.members,
          updated_at = NOW()
      `,
      [
        normalizeName(input.teamName),
        input.displayName.trim(),
        input.description.trim(),
        normalizeName(input.parent),
        JSON.stringify(input.members.map(normalizeName)),
      ],
    );
  }

  async updateTeamMembers(teamName: string, members: string[]) {
    await this.ensureSchema();

    await this.pool.query(
      `
        UPDATE managed_team_groups
        SET
          members = $2::jsonb,
          updated_at = NOW()
        WHERE team_name = $1
      `,
      [normalizeName(teamName), JSON.stringify(members.map(normalizeName))],
    );
  }

  async upsertGeneratedUsers(userNames: string[]) {
    await this.ensureSchema();

    for (const userName of userNames.map(normalizeName).filter(Boolean)) {
      await this.pool.query(
        `
          INSERT INTO managed_team_users (user_name, display_name)
          VALUES ($1, $2)
          ON CONFLICT (user_name) DO NOTHING
        `,
        [userName, buildDisplayName(userName)],
      );
    }
  }

  async listTeams(): Promise<StoredTeam[]> {
    await this.ensureSchema();

    const result = await this.pool.query<StoredTeam>(
      `
        SELECT team_name, display_name, description, parent_group, members
        FROM managed_team_groups
        ORDER BY team_name
      `,
    );

    return result.rows;
  }

  async listUsers(): Promise<StoredUser[]> {
    await this.ensureSchema();

    const result = await this.pool.query<StoredUser>(
      `
        SELECT user_name, display_name
        FROM managed_team_users
        ORDER BY user_name
      `,
    );

    return result.rows;
  }
}

export class PostgresTeamEntityProvider implements EntityProvider {
  private connection?: EntityProviderConnection;
  private store?: PostgresTeamStore;
  private syncTask: Promise<void> = Promise.resolve();

  getProviderName(): string {
    return 'postgres-team-entity-provider';
  }

  async connect(connection: EntityProviderConnection): Promise<void> {
    this.connection = connection;
    await this.sync();
  }

  setStore(store: PostgresTeamStore) {
    this.store = store;
  }

  async sync(): Promise<void> {
    if (!this.connection || !this.store) {
      return;
    }

    this.syncTask = this.syncTask.catch(() => undefined).then(async () => {
      const teams = await this.store!.listTeams();
      const users = await this.store!.listUsers();
      const memberOf = new Map<string, string[]>();

      for (const team of teams) {
        for (const member of team.members.map(normalizeName)) {
          const current = memberOf.get(member) ?? [];
          current.push(team.team_name);
          memberOf.set(member, current);
        }
      }

      const entities: DeferredEntity[] = [
        ...teams.map(team => ({
          entity: teamToEntity(team),
          locationKey: `group:${team.team_name}`,
        })),
        ...users.map(user => ({
          entity: userToEntity(user, memberOf.get(user.user_name) ?? []),
          locationKey: `user:${user.user_name}`,
        })),
      ];

      await this.connection!.applyMutation({
        type: 'full',
        entities,
      });
    });

    await this.syncTask;
  }
}

let storePromise: Promise<PostgresTeamStore> | undefined;

export async function getPostgresTeamStore(config: Config): Promise<PostgresTeamStore> {
  if (!storePromise) {
    storePromise = (async () => {
      const store = new PostgresTeamStore(config);
      await store.ensureSchema();
      return store;
    })();
  }

  return storePromise;
}

export const postgresTeamEntityProvider = new PostgresTeamEntityProvider();
export { POSTGRES_MANAGED_TAG };
