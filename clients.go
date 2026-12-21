package main

import (
	"sync"

	"github.com/databricks/databricks-sdk-go/client"
	"github.com/databricks/databricks-sdk-go/config"
	"github.com/databricks/databricks-sdk-go/service/catalog"
	"github.com/databricks/databricks-sdk-go/service/compute"
	"github.com/databricks/databricks-sdk-go/service/files"
	"github.com/databricks/databricks-sdk-go/service/iam"
	"github.com/databricks/databricks-sdk-go/service/jobs"
	"github.com/databricks/databricks-sdk-go/service/pipelines"
	"github.com/databricks/databricks-sdk-go/service/sql"
	"github.com/databricks/databricks-sdk-go/service/workspace"
)

// apiClients holds only the service clients the app uses. Building these
// directly, not through the SDK's all-in-one WorkspaceClient, keeps every
// unused Databricks service out of the binary.
type apiClients struct {
	checks            identityReads
	connectedUser     string // guarded by clientPool.mu
	api               *client.DatabricksClient
	me                *iam.CurrentUserAPI
	users             *iam.UsersV2API
	groups            *iam.GroupsV2API
	servicePrincipals *iam.ServicePrincipalsV2API
	jobs              *jobs.JobsAPI
	pipelines         *pipelines.PipelinesAPI
	warehouses        *sql.WarehousesAPI
	catalogs          *catalog.CatalogsAPI
	metastores        *catalog.MetastoresAPI
	schemas           *catalog.SchemasAPI
	tables            *catalog.TablesAPI
	volumes           *catalog.VolumesAPI
	secretsUC         *catalog.SecretsUcAPI
	grants            *catalog.GrantsAPI
	files             *files.FilesAPI
	workspace         *workspace.WorkspaceAPI
	repos             *workspace.ReposAPI
	clusters          *compute.ClustersAPI
}

type clientInit struct {
	done chan struct{}
	c    *apiClients
	err  error
}

// clientPool caches one set of API clients per profile, shared by services.
type clientPool struct {
	cfgPath string
	// cliPath returns the Databricks CLI location, or "" when not installed.
	// OAuth profiles need it to fetch tokens.
	cliPath func() string

	mu      sync.RWMutex
	clients map[string]*apiClients
	pending map[string]*clientInit
	gens    map[string]uint64
}

func newClientPool(cfgPath string, cliPath func() string) *clientPool {
	return &clientPool{
		cfgPath: cfgPath,
		cliPath: cliPath,
		clients: map[string]*apiClients{},
		pending: map[string]*clientInit{},
		gens:    map[string]uint64{},
	}
}

func (p *clientPool) get(profile string) (*apiClients, error) {
	// Fast path: cache hit under RLock without calling cliPath().
	p.mu.RLock()
	if c, ok := p.clients[profile]; ok {
		p.mu.RUnlock()
		return c, nil
	}
	p.mu.RUnlock()

	for {
		p.mu.Lock()
		if c, ok := p.clients[profile]; ok {
			p.mu.Unlock()
			return c, nil
		}
		if call := p.pending[profile]; call != nil {
			p.mu.Unlock()
			<-call.done
			return call.c, call.err
		}
		gen := p.gens[profile]
		call := &clientInit{done: make(chan struct{})}
		if p.pending == nil {
			p.pending = map[string]*clientInit{}
		}
		p.pending[profile] = call
		p.mu.Unlock()

		// Perform CLI lookup and SDK client initialization outside p.mu so
		// slow/expiring profiles never block other workspaces.
		cli := ""
		if p.cliPath != nil {
			cli = p.cliPath()
		}
		c, err := p.build(profile, cli)

		p.mu.Lock()
		if p.pending[profile] == call {
			delete(p.pending, profile)
		}
		if err == nil && p.gens[profile] == gen {
			if p.clients == nil {
				p.clients = map[string]*apiClients{}
			}
			p.clients[profile] = c
		}
		call.c = c
		call.err = err
		close(call.done)
		p.mu.Unlock()
		return c, err
	}
}

func (p *clientPool) build(profile, cli string) (*apiClients, error) {
	api, err := client.New(&config.Config{
		Profile:           profile,
		ConfigFile:        p.cfgPath,
		DatabricksCliPath: cli,
	})
	if err != nil {
		return nil, err
	}
	return &apiClients{
		api:               api,
		me:                iam.NewCurrentUser(api),
		users:             iam.NewUsersV2(api),
		groups:            iam.NewGroupsV2(api),
		servicePrincipals: iam.NewServicePrincipalsV2(api),
		jobs:              jobs.NewJobs(api),
		pipelines:         pipelines.NewPipelines(api),
		warehouses:        sql.NewWarehouses(api),
		catalogs:          catalog.NewCatalogs(api),
		metastores:        catalog.NewMetastores(api),
		schemas:           catalog.NewSchemas(api),
		tables:            catalog.NewTables(api),
		volumes:           catalog.NewVolumes(api),
		secretsUC:         catalog.NewSecretsUc(api),
		grants:            catalog.NewGrants(api),
		files:             files.NewFiles(api),
		workspace:         workspace.NewWorkspace(api),
		repos:             workspace.NewRepos(api),
		clusters:          compute.NewClusters(api),
	}, nil
}

// drop forgets a profile's clients, for example after a new sign-in.
func (p *clientPool) drop(profile string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.gens == nil {
		p.gens = map[string]uint64{}
	}
	p.gens[profile]++
	delete(p.clients, profile)
	delete(p.pending, profile)
}
