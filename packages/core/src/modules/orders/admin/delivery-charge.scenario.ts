// A shop with a delivery charge inside Dhaka and another for the rest of the country, on either database.
export const DELIVERY_CHARGE_STATEMENTS = [
    `INSERT INTO places (id, name, country_code, level, parent_id, external_ids, metadata, is_active) VALUES ('city_dhaka', 'Dhaka', 'BD', 1, NULL, '{}', '{}', 1), ('zone_gulshan', 'Gulshan', 'BD', 2, 'city_dhaka', '{}', '{}', 1), ('zone_banani', 'Banani', 'BD', 2, 'city_dhaka', '{}', '{}', 1), ('city_ctg', 'Chittagong', 'BD', 1, NULL, '{}', '{}', 1), ('zone_khulshi', 'Khulshi', 'BD', 2, 'city_ctg', '{}', '{}', 1)`,
    `INSERT INTO delivery_zones (id, name) VALUES ('dz_in', 'Inside Dhaka'), ('dz_out', 'Outside Dhaka')`,
    `INSERT INTO delivery_zone_locations (zone_id, location_id) VALUES ('dz_in', 'city_dhaka')`,
    `INSERT INTO delivery_zone_regions (zone_id, country_code) VALUES ('dz_out', 'BD')`,
    `INSERT INTO shipping_methods (id, zone_id, name, fee_minor, is_active, kind) VALUES ('rate_in', 'dz_in', 'Inside Dhaka', 7000, 1, 'delivery'), ('rate_out', 'dz_out', 'Outside Dhaka', 13000, 1, 'delivery')`,
    `INSERT INTO products (id, name, slug, price_minor, is_active) VALUES ('product_1', 'Kurta', 'kurta', 80000, 1)`,
    `INSERT INTO product_variants (id, product_id, sku, price_minor, stock, reserved_stock, stock_version, is_default, track_inventory) VALUES ('variant_1', 'product_1', 'KURTA-M', 80000, 50, 0, 0, 1, 1)`,
];

/** An address in each of its two delivery zones. */
export const MOVE_TO = {
    dhaka: { shippingAddress: "House 1, Road 2, Gulshan", city: "city_dhaka", zone: "zone_gulshan", area: null },
    chittagong: { shippingAddress: "House 9, Khulshi Hill Road", city: "city_ctg", zone: "zone_khulshi", area: null },
};
