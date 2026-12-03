/**
 * Every authenticated callable module, by the name in its route
 * `/api/callable/{module}/{action}`. The server routes through this map and
 * the role-matrix tests sweep it, so the two can never disagree about which
 * actions exist.
 */
import type { CallableHandler } from "../lib/callable";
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

export const CALLABLE_MODULES: Readonly<Record<string, CallableHandler>> = Object.freeze({
  staffAdmin,
  catalogAdmin,
  tablesAdmin,
  billing,
  kitchen,
  qrOrdersAdmin,
  websiteOrdersAdmin,
  dashboard,
  queries,
  waiter,
});
