type OrderOperationalReadStatus =
  | "loading"
  | "ready"
  | "unavailable"
  | "stale";

export interface OrderOperationalReadState {
  status: OrderOperationalReadStatus;
  refreshing: boolean;
}

export function resolveOrderOperationalReadState(input: {
  loading: boolean;
  error: boolean;
  fetching: boolean;
  hasData: boolean;
}): OrderOperationalReadState {
  if (input.loading) {
    return { status: "loading", refreshing: false };
  }

  if (input.error) {
    return {
      status: input.hasData ? "stale" : "unavailable",
      refreshing: input.fetching,
    };
  }

  return { status: "ready", refreshing: input.fetching };
}
