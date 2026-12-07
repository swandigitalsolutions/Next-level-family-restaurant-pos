/**
 * Every authenticated callable module, by the name in its route
 * `/api/callable/{module}/{action}`. The server routes through this map and
 * the role-matrix tests sweep it, so the two can never disagree about which
 * actions exist.
 */
import type { CallableHandler } from "../lib/callable";
import { menuChanged, tablesChanged } from "../lib/broadcastClient";
import { handler as staffAdmin } from "../handlers/callable/staffAdmin";
import { handler as catalogAdmin } from "../handlers/callable/catalogAdmin";
import { handler as tablesAdmin } from "../handlers/callable/tablesAdmin";
import { handler as billing } from "../handlers/callable/billing";
import { handler as kitchen } from "../handlers/callable/kitchen";
import { handler as qrOrdersAdmin } from "../handlers/callable/qrOrdersAdmin";
import { handler as websiteOrdersAdmin } from "../handlers/callable/websiteOrdersAdmin";
import { handler as dashboard } from "../handlers/callable/dashboard";
import { handler as queries } from "../handlers/callable/queries";
import { handler as waiter } from "../handlers/callable/waiter";
import { handler as reports } from "../handlers/callable/reports";

/** Every action that can change a table's state. After one succeeds, all
 * tills and waiter tablets are told to refetch (lib/broadcastClient). */
const TABLE_ACTIONS = new Set([
  "billing.openTable", "billing.settleTable", "billing.moveTable", "billing.moveItems", "billing.releaseTable",
  "queries.saveTableSession", "waiter.createOrder", "waiter.resubmitOrder", "waiter.cancelOrder",
  "qrOrdersAdmin.setQrOrderStatus", "qrOrdersAdmin.rejectQrOrder", "qrOrdersAdmin.pushQrOrderToBill",
  "kitchen.acceptOrderToKitchen", "tablesAdmin.createTable", "tablesAdmin.updateTable", "tablesAdmin.deleteTable",
]);
/** Every catalog write (#41): after one succeeds, tills and tablets refetch the menu. */
const MENU_ACTIONS = new Set([
  "catalogAdmin.upsertCategory", "catalogAdmin.deleteCategory", "catalogAdmin.upsertCatalogItem",
  "catalogAdmin.uploadItemImage", "catalogAdmin.deleteCatalogItem",
]);
function signalChanges(module: string, h: CallableHandler): CallableHandler {
  const wrapped = async (event: Parameters<CallableHandler>[0]) => {
    const res = await h(event);
    const action = `${module}.${event.pathParameters?.action ?? ""}`;
    if (typeof res === "object" && res.statusCode === 200) {
      if (TABLE_ACTIONS.has(action)) await tablesChanged();
      if (MENU_ACTIONS.has(action)) await menuChanged();
    }
    return res;
  };
  return Object.assign(wrapped, { actionNames: h.actionNames });
}

export const CALLABLE_MODULES: Readonly<Record<string, CallableHandler>> = Object.freeze({
  staffAdmin,
  catalogAdmin: signalChanges("catalogAdmin", catalogAdmin),
  tablesAdmin: signalChanges("tablesAdmin", tablesAdmin),
  billing: signalChanges("billing", billing),
  kitchen: signalChanges("kitchen", kitchen),
  qrOrdersAdmin: signalChanges("qrOrdersAdmin", qrOrdersAdmin),
  websiteOrdersAdmin,
  dashboard,
  queries: signalChanges("queries", queries),
  waiter: signalChanges("waiter", waiter),
  reports,
});
