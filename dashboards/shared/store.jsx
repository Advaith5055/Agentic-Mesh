/**
 * Live node state for a dashboard: REST snapshot first, then WebSocket events. Reconnects with
 * backoff and refetches everything after a reconnect so nothing missed while offline is lost.
 * The dashboard only displays this state; every decision is made by the node.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { createApi } from './api.js';

const MeshContext = createContext(null);
const MAX_EVENTS = 600;

const initial = {
  connection: 'connecting', // connecting | live | reconnecting | offline
  error: null,
  status: null,
  tasks: {},
  activity: [],
  peers: [],
  model: null,
  ledgerVersion: 0,
  lastEventAt: null,
  loaded: false,
  // agent layer
  agents: null, // { self, peers, dialogue, memory } from /api/agents
  conversations: {}, // id -> conversation
  agentMessages: {}, // conversation id -> messages ordered by turn
  agentStates: {}, // node id -> { state, conversation_id, ts }
  scenarioRuns: {}, // run id -> scenario run, from live events
};

function reducer(state, action) {
  switch (action.type) {
    case 'snapshot': {
      const tasks = {};
      for (const t of action.tasks) tasks[t.id] = t;
      return {
        ...state,
        status: action.status,
        tasks,
        activity: mergeEvents([], action.activity),
        peers: action.peers,
        model: action.status?.model ?? state.model,
        loaded: true,
        error: null,
        agents: action.agents ?? state.agents,
        conversations: action.conversations ? byId(action.conversations) : state.conversations,
        agentStates: action.agents ? Object.fromEntries((action.agents.states ?? []).map((s) => [s.node_id, s])) : state.agentStates,
      };
    }
    case 'agents':
      return { ...state, agents: action.agents, agentStates: { ...Object.fromEntries((action.agents.states ?? []).map((s) => [s.node_id, s])), ...state.agentStates } };
    case 'conversation': {
      const existing = state.conversations[action.conversation.id];
      if (existing && existing.revision > action.conversation.revision) return state;
      return { ...state, conversations: { ...state.conversations, [action.conversation.id]: action.conversation }, lastEventAt: Date.now() };
    }
    case 'agentMessages':
      return { ...state, agentMessages: { ...state.agentMessages, [action.id]: mergeMessages(state.agentMessages[action.id], action.messages) } };
    case 'agentMessage': {
      const id = action.message.conversation_id;
      return { ...state, agentMessages: { ...state.agentMessages, [id]: mergeMessages(state.agentMessages[id], [action.message]) }, lastEventAt: Date.now() };
    }
    case 'agentState':
      return { ...state, agentStates: { ...state.agentStates, [action.state.node_id]: action.state } };
    case 'status':
      return { ...state, status: action.status, model: action.status?.model ?? state.model };
    case 'connection':
      return { ...state, connection: action.connection, error: action.error ?? (action.connection === 'live' ? null : state.error) };
    case 'task': {
      const existing = state.tasks[action.task.id];
      if (existing && existing.revision > action.task.revision) return state;
      return { ...state, tasks: { ...state.tasks, [action.task.id]: action.task }, lastEventAt: Date.now() };
    }
    case 'activity':
      return { ...state, activity: mergeEvents(state.activity, [action.event]), lastEventAt: Date.now() };
    case 'activityOlder':
      return { ...state, activity: mergeEvents(state.activity, action.events, Infinity) };
    case 'peers':
      return { ...state, peers: action.peers };
    case 'model':
      return { ...state, model: { ...(state.model ?? {}), ...action.model } };
    case 'ledger':
      return { ...state, ledgerVersion: state.ledgerVersion + 1, lastEventAt: Date.now() };
    case 'scenario':
      return { ...state, scenarioRuns: { ...state.scenarioRuns, [action.run.id]: action.run }, lastEventAt: Date.now() };
    case 'faults':
      return state.status ? { ...state, status: { ...state.status, faults: action.faults } } : state;
    default:
      return state;
  }
}

function byId(list) {
  return Object.fromEntries(list.map((x) => [x.id, x]));
}

function mergeMessages(current = [], incoming) {
  const map = new Map(current.map((m) => [m.id, m]));
  for (const m of incoming) map.set(m.id, m);
  return [...map.values()].sort((a, b) => a.turn - b.turn);
}

function mergeEvents(current, incoming, cap = MAX_EVENTS) {
  const byId = new Map(current.map((e) => [e.id, e]));
  for (const e of incoming) byId.set(e.id, e);
  return [...byId.values()].sort((a, b) => (a.ts < b.ts ? 1 : a.ts > b.ts ? -1 : 0)).slice(0, cap);
}

export function MeshProvider({ baseUrl, children }) {
  const api = useMemo(() => createApi(baseUrl), [baseUrl]);
  const [state, dispatch] = useReducer(reducer, initial);
  const retry = useRef(0);
  const socketRef = useRef(null);

  const loadSnapshot = useCallback(async () => {
    // The agent endpoints are optional: a node without an agent (or an older node) still loads.
    const [status, tasks, activity, peers, agents, conversations] = await Promise.all([
      api.status(), api.tasks(), api.activity({ limit: 300 }), api.peers(),
      api.agents().catch(() => null), api.conversations({ limit: 100 }).catch(() => null),
    ]);
    dispatch({ type: 'snapshot', status, tasks: tasks.tasks, activity: activity.events, peers: peers.peers, agents, conversations: conversations?.conversations ?? null });
  }, [api]);

  useEffect(() => {
    let closed = false;
    let timer;

    const connect = async () => {
      try {
        await loadSnapshot();
      } catch (error) {
        dispatch({ type: 'connection', connection: retry.current ? 'reconnecting' : 'offline', error: error.message });
        schedule();
        return;
      }
      const socket = new WebSocket(api.wsUrl());
      socketRef.current = socket;
      socket.onopen = () => {
        retry.current = 0;
        dispatch({ type: 'connection', connection: 'live' });
      };
      socket.onmessage = (message) => {
        let data;
        try {
          data = JSON.parse(message.data);
        } catch {
          return;
        }
        const { type, payload } = data;
        if (type === 'hello') {
          dispatch({ type: 'status', status: payload.status });
          dispatch({ type: 'peers', peers: payload.peers });
        } else if (type === 'task') dispatch({ type: 'task', task: payload });
        else if (type === 'activity') dispatch({ type: 'activity', event: payload });
        else if (type === 'peers') dispatch({ type: 'peers', peers: payload });
        else if (type === 'model') dispatch({ type: 'model', model: payload });
        else if (type === 'ledger') dispatch({ type: 'ledger' });
        else if (type === 'conversation') dispatch({ type: 'conversation', conversation: payload });
        else if (type === 'agent_message') dispatch({ type: 'agentMessage', message: payload });
        else if (type === 'agent_state') dispatch({ type: 'agentState', state: payload });
        else if (type === 'scenario') dispatch({ type: 'scenario', run: payload });
        else if (type === 'faults') dispatch({ type: 'faults', faults: payload });
      };
      socket.onclose = () => {
        if (closed) return;
        dispatch({ type: 'connection', connection: 'reconnecting', error: 'Live connection lost' });
        schedule();
      };
      socket.onerror = () => socket.close();
    };

    const schedule = () => {
      if (closed) return;
      retry.current += 1;
      const delay = Math.min(15_000, 1000 * 2 ** Math.min(retry.current - 1, 4));
      timer = setTimeout(connect, delay);
    };

    dispatch({ type: 'connection', connection: 'connecting' });
    connect();
    return () => {
      closed = true;
      clearTimeout(timer);
      socketRef.current?.close();
    };
  }, [api, loadSnapshot]);

  // Counts and clocks change with every write; refresh the status block periodically.
  useEffect(() => {
    const t = setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      api.status().then((status) => dispatch({ type: 'status', status })).catch(() => {});
      // Peer events fire on status changes only; refresh so "last seen" and clocks stay current.
      api.peers().then(({ peers }) => dispatch({ type: 'peers', peers })).catch(() => {});
      // Agent profiles carry live stats (thoughts, overrides, memory); peers' arrive with heartbeats.
      api.agents().then((agents) => dispatch({ type: 'agents', agents })).catch(() => {});
    }, 5000);
    return () => clearInterval(t);
  }, [api]);

  const loadOlderActivity = useCallback(async () => {
    const oldest = state.activity.at(-1)?.ts;
    const { events } = await api.activity({ limit: 200, before: oldest });
    dispatch({ type: 'activityOlder', events });
    return events.length;
  }, [api, state.activity]);

  const upsertTask = useCallback((task) => task && dispatch({ type: 'task', task }), []);
  const loadConversation = useCallback(
    async (id) => {
      const { conversation, messages } = await api.conversation(id);
      dispatch({ type: 'conversation', conversation });
      dispatch({ type: 'agentMessages', id, messages });
      return conversation;
    },
    [api],
  );

  const value = useMemo(
    () => ({
      ...state,
      api,
      reload: loadSnapshot,
      loadOlderActivity,
      upsertTask,
      loadConversation,
      taskList: Object.values(state.tasks).sort((a, b) => (a.created_at < b.created_at ? 1 : -1)),
      conversationList: Object.values(state.conversations).sort((a, b) => (a.created_at < b.created_at ? 1 : -1)),
    }),
    [state, api, loadSnapshot, loadOlderActivity, upsertTask, loadConversation],
  );
  return <MeshContext.Provider value={value}>{children}</MeshContext.Provider>;
}

export function useMesh() {
  const ctx = useContext(MeshContext);
  if (!ctx) throw new Error('useMesh must be used inside <MeshProvider>');
  return ctx;
}

/** Re-renders every `ms` so relative times ("2 min ago") stay current. */
export function useNow(ms = 15_000) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

/** Runs an async loader, re-running when deps change; returns { data, error, loading, reload }. */
export function useLoader(loader, deps) {
  const [state, setState] = useState({ data: null, error: null, loading: true });
  const run = useCallback(() => {
    let cancelled = false;
    setState((s) => ({ ...s, loading: true }));
    loader()
      .then((data) => !cancelled && setState({ data, error: null, loading: false }))
      .catch((error) => !cancelled && setState((s) => ({ data: s.data, error, loading: false })));
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  useEffect(() => run(), [run]);
  return { ...state, reload: run };
}
