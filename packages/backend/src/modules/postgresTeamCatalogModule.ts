import { coreServices, createBackendModule } from '@backstage/backend-plugin-api';
import { catalogProcessingExtensionPoint } from '@backstage/plugin-catalog-node/alpha';

import { getPostgresTeamStore, postgresTeamEntityProvider } from './postgresTeamCatalogStorage';

export const postgresTeamCatalogModule = createBackendModule({
  pluginId: 'catalog',
  moduleId: 'postgres-team-catalog-provider',
  register({ registerInit }) {
    registerInit({
      deps: {
        config: coreServices.rootConfig,
        catalogProcessing: catalogProcessingExtensionPoint,
      },
      async init({ config, catalogProcessing }) {
        const store = await getPostgresTeamStore(config);
        postgresTeamEntityProvider.setStore(store);
        catalogProcessing.addEntityProvider(postgresTeamEntityProvider);
      },
    });
  },
});

export default postgresTeamCatalogModule;
