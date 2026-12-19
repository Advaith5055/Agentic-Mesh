import { Activity, Bot, Database, GitCompareArrows, LayoutDashboard, ListChecks, Network } from 'lucide-react';
import { startDashboard } from '../shared/bootstrap.jsx';
import { TaskDetailView } from '../shared/views/tasks.jsx';
import { ActivityView, DataView, ModelView, ReplicationView, TopologyView } from '../shared/views/mesh.jsx';
import { ExecutorOverview, ExecutionsView } from './ExecutorViews.jsx';

startDashboard({
  app: 'executor',
  consoleName: 'Executor console',
  // eslint-disable-next-line no-undef
  defaultNodeUrl: __DEFAULT_NODE_URL__,
  nav: () => [
    { path: '/', label: 'Overview', icon: LayoutDashboard },
    { path: '/executions', label: 'Executions', icon: ListChecks },
    { path: '/replication', label: 'Replication', icon: GitCompareArrows },
    { path: '/activity', label: 'Agent activity', icon: Activity },
    { path: '/topology', label: 'Topology', icon: Network },
    { path: '/data', label: 'Data', icon: Database },
    { path: '/model', label: 'Model', icon: Bot },
  ],
  routes: [
    { path: '/', title: 'Overview', render: () => <ExecutorOverview /> },
    { path: '/executions', title: 'Executions', render: () => <ExecutionsView /> },
    { path: '/tasks/:id', title: 'Execution', render: ({ id }) => <TaskDetailView id={id} backHref="#/executions" backLabel="Back to Executions" /> },
    { path: '/replication', title: 'Replication', render: () => <ReplicationView /> },
    { path: '/activity', title: 'Agent activity', render: () => <ActivityView /> },
    { path: '/topology', title: 'Topology', render: () => <TopologyView /> },
    { path: '/data', title: 'Data', render: () => <DataView note="This node’s replica. Executors write only by committing approved plans or direct changes; every write is validated first and replicated to all peers." /> },
    { path: '/model', title: 'Model', render: () => <ModelView /> },
  ],
});
