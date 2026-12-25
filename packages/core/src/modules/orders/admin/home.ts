// Home's order reads: the newest orders, and how much order work waits (each
// count the total of an orders tab), in one batch instead of a list request
// per tab.
import { orders } from "@scalius/database/schema";
import type { Database } from "@scalius/database/client";
import { fromMinor } from "@scalius/shared/money";
import { capTotal } from "@scalius/shared/pagination";
import { desc, isNull, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { COUNT_PROBE_COLUMN, cappedCountQuery } from "../../../utils/keyset";
import { disputesAwaitingResponse, disputesAwaitingResponseQueries } from "../../payments";
import { orderListConditions, orderListLeads, type OrderListView } from "./list";

/** The newest orders, as Home lists them. */
export function recentOrdersQuery(db: Database, limit: number) {
    return db
        .select({
            id: orders.id,
            orderNumber: orders.orderNumber,
            customerName: orders.customerName,
            totalAmountMinor: orders.totalAmountMinor,
            currencyCode: orders.currencyCode,
            currencyDecimalPlaces: orders.currencyDecimalPlaces,
            status: orders.status,
            createdAt: orders.createdAt,
        })
        .from(orders)
        .where(isNull(orders.deletedAt))
        .orderBy(desc(orders.createdAt))
        .limit(limit);
}

type RecentOrderRow = Awaited<ReturnType<typeof recentOrdersQuery>>[number];

export function presentRecentOrders(rows: readonly RecentOrderRow[]) {
    return rows.map(({ totalAmountMinor, currencyDecimalPlaces, ...order }) => ({
        ...order,
        totalAmount: fromMinor(totalAmountMinor, currencyDecimalPlaces),
    }));
}

/** The order tabs Home counts. */
const HOME_VIEWS = ["unfulfilled", "overdue", "money_to_return", "refunds_to_resolve"] as const satisfies readonly OrderListView[];

export async function readHomeOrders(db: Database, recentLimit: number) {
    const leads = await Promise.all(HOME_VIEWS.map((view) => orderListLeads(db, { search: null, view })));
    // Built outside a promise: a query is a thenable, and resolving to one would run it on its own.
    const counts = HOME_VIEWS.map((view, index) => {
        const { conditions } = orderListConditions(db, { search: null, view, leadWithMatches: leads[index]! });
        return cappedCountQuery(db, db.select(COUNT_PROBE_COLUMN).from(orders).where(sql.join(conditions, sql` AND `)).$dynamic());
    });
    const [recent, disputed, nearest, ...counted] = await db.batch([
        recentOrdersQuery(db, recentLimit),
        ...disputesAwaitingResponseQueries(db),
        ...counts,
    ] as unknown as [BatchItem<"sqlite">]) as unknown as [
        RecentOrderRow[],
        ...Parameters<typeof disputesAwaitingResponse>,
        ...Array<Array<{ count: number }>>,
    ];
    /** As the tab's own total: exact up to the count cap, "at least" past it. */
    const total = (view: (typeof HOME_VIEWS)[number]) => {
        const { total: count, totalIsCapped: atLeast } = capTotal(counted[HOME_VIEWS.indexOf(view)]?.[0]?.count ?? 0);
        return { count, atLeast };
    };
    return {
        recentOrders: presentRecentOrders(recent),
        toFulfil: total("unfulfilled"),
        overdueInvoices: total("overdue"),
        moneyToReturn: total("money_to_return"),
        refundsToResolve: total("refunds_to_resolve"),
        disputes: disputesAwaitingResponse(disputed, nearest),
    };
}
