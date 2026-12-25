// Test-only: card facts on a randomised catalogue (card-facts.oracle.d1.test.ts,
// its PostgreSQL and Turso twins): the facets
// fixture's catalogue with key specs in groups (a number with its unit, an
// enum, a blank value, a "Brand" row, a deleted attribute), pack sizes under
// two slugs, colour axes whose values carry their own swatch or the swatch
// facet's, a size axis and an "other" axis, units sold above and below the
// threshold, and delivery rates.
import type { DatabaseSync } from "node:sqlite";
import { rng, seedCatalogue } from "./facets-live.fixture";

export function seedCardFactsCatalogue(s: DatabaseSync, seed: number, size: number): void {
    seedCatalogue(s, seed, size);
    const random = rng(seed * 5 + 1);
    s.exec(`
        INSERT INTO attribute_groups (id, name, sort_order) VALUES ('atg_perf_group', 'Performance', 0), ('atg_body_group', 'Body', 1), ('atg_gone_group', 'Gone', 2);
        UPDATE attribute_groups SET deleted_at = 1700000000 WHERE id = 'atg_gone_group';
        UPDATE product_attributes SET key_spec = 1, group_id = 'atg_perf_group' WHERE id IN ('attr_screen', 'attr_color');
        UPDATE product_attributes SET key_spec = 1, group_id = 'atg_body_group' WHERE id = 'attr_material';
        UPDATE product_attributes SET key_spec = 1, group_id = 'atg_gone_group' WHERE id = 'attr_wifi';
        UPDATE product_attributes SET key_spec = 1 WHERE id IN ('attr_legacy', 'attr_hidden');
        UPDATE product_attributes SET deleted_at = 1700000000, key_spec = 1 WHERE id = 'attr_gone';
        INSERT INTO product_attributes (id, name, slug, filterable, value_type, facet_display, sort_order, key_spec) VALUES
            ('attr_pack', 'Pack size', 'pack-size', 0, 'text', 'checkbox', 8, 0),
            ('attr_net', 'Net weight', 'net-weight', 0, 'text', 'checkbox', 9, 0),
            ('attr_blank', '  ', 'blank', 0, 'text', 'checkbox', 10, 1),
            ('attr_swatch', 'Shade', 'shade', 1, 'enum', 'swatch', 0, 0);
        INSERT INTO attribute_values (id, attribute_id, value, normalized_value, sort_order, swatch_hex) VALUES
            ('atv_shade_chalk', 'attr_swatch', 'Chalk', 'chalk', 0, '#f4f1ea'), ('atv_shade_navy', 'attr_swatch', 'Navy', 'navy', 1, '#1f2a44');
        INSERT INTO delivery_zones (id, name) VALUES ('dz_cards', 'Cards');
        INSERT INTO shipping_methods (id, name, fee_minor, is_active, zone_id) VALUES
            ('sm_cards_a', 'Near', ${3000 + random(5000)}, 1, 'dz_cards'), ('sm_cards_off', 'Old', 100, 0, 'dz_cards');
    `);
    const ids = (s.prepare("SELECT id FROM products ORDER BY id").all() as Array<{ id: string }>).map((row) => row.id);
    for (const id of ids) {
        if (random(3) === 0) s.prepare("INSERT INTO product_sales_stats (product_id, sold_30d) VALUES (?, ?)").run(id, [0, 9, 10, 129][random(4)]!);
        if (random(4) === 0) s.prepare("INSERT INTO product_attribute_values (id, product_id, attribute_id, value) VALUES (?, ?, 'attr_pack', ?)").run(`pav_pack_${id}`, id, `${1 + random(5)} kg`);
        if (random(4) === 0) s.prepare("INSERT INTO product_attribute_values (id, product_id, attribute_id, value) VALUES (?, ?, 'attr_net', ?)").run(`pav_net_${id}`, id, `${100 * (1 + random(9))} gm`);
        if (random(6) === 0) s.prepare("INSERT INTO product_attribute_values (id, product_id, attribute_id, value) VALUES (?, ?, 'attr_blank', 'x')").run(`pav_blank_${id}`, id);
        if (random(5) === 0) s.prepare("UPDATE product_attribute_values SET value = '  ' WHERE product_id = ? AND attribute_id = 'attr_material'").run(id);
    }
    // The fixture's option products: shade is a colour axis by name, or by its standard mapping; some values carry their own swatch.
    s.exec(`
        UPDATE product_option_definitions SET standard_mapping = CASE WHEN (product_id LIKE '%0' OR product_id LIKE '%3') THEN 'color' ELSE standard_mapping END WHERE normalized_name = 'shade';
        UPDATE product_option_definitions SET normalized_name = 'colour', name = 'Colour' WHERE normalized_name = 'shade' AND (product_id LIKE '%1' OR product_id LIKE '%4' OR product_id LIKE '%7');
        UPDATE product_option_values SET swatch_color = '#00aa11' WHERE normalized_value = 'chalk' AND (option_definition_id LIKE '%2' OR option_definition_id LIKE '%5');
    `);
}
