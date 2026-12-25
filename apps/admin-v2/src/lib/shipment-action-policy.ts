type ShipmentActionProjection = {
  status?: string | null;
  providerId?: string | null;
  providerType?: string | null;
};

export function canRefreshShipment(shipment: ShipmentActionProjection): boolean {
  return Boolean(shipment.providerId) && shipment.providerType !== "manual";
}
