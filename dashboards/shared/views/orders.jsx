/**
 * Purchase orders: what needs ordering once stock already on order is counted, the draft the
 * planner's agent can make from it, and the orders themselves with "received" and "cancel".
 * The draft is an ordinary request, so it is reviewed, approved and executed like any other.
 */
import { useState } from 'react';
import { useLoader, useMesh } from '../store.jsx';
import { href, navigate } from '../router.js';
import { formatDateTime, formatInt } from '../format.js';
import { ConfirmDialog, Empty, Loading, Notice, Panel, STATUS_LABELS, useToast } from '../ui.jsx';
import { ExportButton } from './import.jsx';

const DONE = ['COMPLETED', 'FAILED', 'REJECTED', 'CANCELLED'];
const ORDER_STATUS = { ordered: 'On order', received: 'Received', cancelled: 'Cancelled' };

/** Suggestions, open orders and what this node may do; reloads with the ledger and the workflow. */
export function useReorders() {
  const { api, ledgerVersion, taskList } = useMesh();
  const workflow = `${taskList.length}:${taskList.filter((t) => !DONE.includes(t.status)).length}`;
  return useLoader(() => api.reorders(), [api, ledgerVersion, workflow]);
}

/** The one action on a list of low items: have the planner's agent draft the orders. */
export function DraftReorder({ view, onChanged, compact = false }) {
  const { api } = useMesh();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  if (!view) return null;
  const count = view.suggestions.length;

  if (view.pending_task) {
    return (
      <p className={compact ? 'muted small' : 'secondary'}>
        {view.agent}’s reorder is {(STATUS_LABELS[view.pending_task.status] ?? view.pending_task.status).toLowerCase()}.{' '}
        <a href={href(`/tasks/${view.pending_task.id}`)}>Open the request</a>
      </p>
    );
  }
  if (count === 0) return null;
  if (!view.can_draft) {
    return <p className="muted small">Orders are drafted on the planner node. The plan then arrives here for review and execution.</p>;
  }
  const draft = async () => {
    setBusy(true);
    try {
      const { task } = await api.draftReorder();
      toast(`${view.agent} drafted purchase orders for ${formatInt(count)} ${count === 1 ? 'item' : 'items'}. Nothing is ordered until the plan is approved.`);
      onChanged?.();
      navigate(`/tasks/${task.id}`);
    } catch (error) {
      toast(error.message, { tone: 'bad' });
      onChanged?.();
    } finally {
      setBusy(false);
    }
  };
  return (
    <button type="button" className={`btn ${compact ? 'small' : 'primary'}`} onClick={draft} disabled={busy}>
      {busy ? 'Drafting…' : `Ask ${view.agent} to Draft ${count === 1 ? 'the Order' : `${formatInt(count)} Orders`}`}
    </button>
  );
}

export function OrdersView({ onOpen }) {
  const { api } = useMesh();
  const toast = useToast();
  const reorders = useReorders();
  const [confirm, setConfirm] = useState(null); // { order, action: 'received' | 'cancelled' }
  const [busy, setBusy] = useState(false);
  const view = reorders.data;

  const close = async () => {
    const { order, action } = confirm;
    setBusy(true);
    try {
      await api.mutate([{ op: 'UPDATE', table: 'purchase_orders', where: { id: order.id }, data: { status: action } }]);
      toast(action === 'received' ? `Received ${formatInt(order.quantity)} ${order.item_name}. Stock is updated on every node.` : `Cancelled the order for ${order.item_name}.`);
      setConfirm(null);
      reorders.reload();
    } catch (error) {
      toast(error.message, { tone: 'bad' });
    } finally {
      setBusy(false);
    }
  };

  if (reorders.error && !view) return <Notice tone="bad">{reorders.error.message}</Notice>;
  if (!view) return <Loading />;
  const open = view.orders.filter((o) => o.status === 'ordered');

  return (
    <>
      <Panel
        title="Needs ordering"
        hint={view.suggestions.length ? `${formatInt(view.suggestions.length)} ${view.suggestions.length === 1 ? 'item is' : 'items are'} low with too little on order` : undefined}
        actions={<DraftReorder view={view} onChanged={reorders.reload} compact />}
      >
        {view.suggestions.length === 0 ? (
          <Empty title="Nothing needs ordering">No item is at or below its reorder level without enough already on order.</Empty>
        ) : (
          <>
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Item</th>
                    <th className="num">In stock</th>
                    <th className="num">Reorder at</th>
                    <th className="num">On order</th>
                    <th className="num">Sold in {view.window_days} days</th>
                    <th className="num">Suggested order</th>
                    <th>Supplier</th>
                  </tr>
                </thead>
                <tbody>
                  {view.suggestions.map((s) => (
                    <tr key={s.item_id}>
                      <td><button type="button" className="link-btn" onClick={() => onOpen('items', s.item_id)}>{s.name}</button> <span className="muted small">{s.sku}</span></td>
                      <td className="num">{formatInt(s.stock)}</td>
                      <td className="num">{formatInt(s.reorder_level)}</td>
                      <td className="num">{formatInt(s.on_order)}</td>
                      <td className="num">{formatInt(s.sold)}</td>
                      <td className="num"><strong>{formatInt(s.quantity)}</strong></td>
                      <td>{s.supplier ?? <span className="muted">None on record</span>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="muted small order-rule">
              The suggested order brings stock up to twice the reorder level, or to the reorder level plus {view.window_days} days of sales when that is more.
              {view.automatic ? ` ${view.agent} drafts these by itself as stock runs low.` : ''}
            </p>
          </>
        )}
      </Panel>

      <Panel title="Purchase orders" hint={`${formatInt(open.length)} on order`} actions={view.orders.length > 0 ? <ExportButton table="purchase_orders" /> : undefined}>
        {view.orders.length === 0 ? (
          <Empty title="No orders yet">Orders appear here once a reorder plan is approved and executed.</Empty>
        ) : (
          <>
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Ordered</th>
                    <th>Item</th>
                    <th className="num">Quantity</th>
                    <th>Supplier</th>
                    <th>Status</th>
                    {view.can_receive && <th><span className="sr-only">Actions</span></th>}
                  </tr>
                </thead>
                <tbody>
                  {view.orders.map((o) => (
                    <tr key={o.id}>
                      <td className="nowrap">{formatDateTime(o.ordered_at)}</td>
                      <td><button type="button" className="link-btn" onClick={() => onOpen('purchase_orders', o.id)}>{o.item_name}</button> <span className="muted small">{o.item_sku}</span></td>
                      <td className="num">{formatInt(o.quantity)}</td>
                      <td>{o.supplier_name ?? <span className="muted">—</span>}</td>
                      <td className="nowrap">
                        <span className="order-status" data-s={o.status}>{ORDER_STATUS[o.status] ?? o.status}</span>
                        {o.closed_at && <span className="muted small"> · {formatDateTime(o.closed_at)}</span>}
                      </td>
                      {view.can_receive && (
                        <td className="row-actions">
                          {o.status === 'ordered' && (
                            <>
                              <button type="button" className="btn small" onClick={() => setConfirm({ order: o, action: 'received' })}>Receive<span className="sr-only"> the order for {o.item_name}</span></button>
                              <button type="button" className="btn small ghost" onClick={() => setConfirm({ order: o, action: 'cancelled' })}>Cancel<span className="sr-only"> the order for {o.item_name}</span></button>
                            </>
                          )}
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {!view.can_receive && open.length > 0 && (
              <p className="muted small order-rule">This node cannot write data. To close an order from here, send a request such as “Receive the order for {open[0].item_name}”.</p>
            )}
          </>
        )}
      </Panel>

      <ConfirmDialog
        open={Boolean(confirm)}
        title={confirm?.action === 'cancelled' ? 'Cancel this order?' : 'Receive this order?'}
        confirmLabel={confirm?.action === 'cancelled' ? 'Cancel Order' : 'Receive Order'}
        tone={confirm?.action === 'cancelled' ? 'danger' : 'primary'}
        busy={busy}
        onCancel={() => setConfirm(null)}
        onConfirm={close}
      >
        {confirm?.action === 'cancelled' ? (
          <p>The order of {formatInt(confirm.order.quantity)} {confirm.order.item_name} is closed without changing stock. It stays in the list as a record.</p>
        ) : confirm ? (
          <p>
            This records a delivery of {formatInt(confirm.order.quantity)} {confirm.order.item_name} and raises its stock from {formatInt(confirm.order.item_stock)} to{' '}
            {formatInt(confirm.order.item_stock + confirm.order.quantity)} on every node.
          </p>
        ) : null}
      </ConfirmDialog>
    </>
  );
}
