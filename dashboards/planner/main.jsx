import { Activity, Bot, Database, Hand, KanbanSquare, LayoutDashboard, Network } from 'lucide-react';
import { startDashboard } from '../shared/bootstrap.jsx';
import { ApprovalsView, TaskDetailView, WorkflowBoard } from '../shared/views/tasks.jsx';
import { ActivityView, DataView, ModelView, TopologyView } from '../shared/views/mesh.jsx';
import { PlannerOverview } from './PlannerOverview.jsx';

startDashboard({
  app: 'planner',
  consoleName: 'Planner console',
  // eslint-disable-next-line no-undef
  defaultNodeUrl: __DEFAULT_NODE_URL__,
  nav: ({ tasks }) => [
    { path: '/', label: 'Overview', icon: LayoutDashboard },
    { path: '/workflow', label: 'Workflow', icon: KanbanSquare },
    { path: '/approvals', label: 'Approvals', icon: Hand, count: Object.values(tasks).filter((t) => t.status === 'AWAITING_APPROVAL').length },
    { path: '/activity', label: 'Agent activity', icon: Activity },
    { path: '/topology', label: 'Topology', icon: Network },
    { path: '/data', label: 'Data', icon: Database },
    { path: '/model', label: 'Model', icon: Bot },
  ],
  routes: [
    { path: '/', title: 'Overview', render: () => <PlannerOverview /> },
    { path: '/workflow', title: 'Workflow', render: () => <WorkflowBoard /> },
    { path: '/approvals', title: 'Approvals', render: () => <ApprovalsView /> },
    { path: '/tasks/:id', title: 'Task', render: ({ id }) => <TaskDetailView id={id} /> },
    { path: '/activity', title: 'Agent activity', render: () => <ActivityView /> },
    { path: '/topology', title: 'Topology', render: () => <TopologyView /> },
    { path: '/data', title: 'Data', render: () => <DataView note="Read-only view of this node’s replica. Planner nodes never write; changes arrive through approved plans executed elsewhere and replicated here." /> },
    { path: '/model', title: 'Model', render: () => <ModelView /> },
  ],
});
