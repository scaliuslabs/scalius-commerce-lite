// The files apps make (`ctx.files.create`): one row a file, its bytes in R2
// under `private/app-files/<app>/<file>/`, one object for each piece written,
// so a job can add to a file without reading it. The row is written first and
// names no piece until they are stored (`revision` 0), so nothing is ever in
// R2 that no row leads to; the sweep removes the file's whole prefix, then the
// row. A file is never public: a route of its app, or staff in the dashboard,
// is what hands it out.
import { sql, type InferSelectModel } from "drizzle-orm";
import { check, index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { UNIX_NOW } from "./shared";

export const appFiles = sqliteTable("app_files", {
    /** `fil_` + 24 random URL-safe characters. */
    id: text("id").primaryKey(),
    /** The app that made it; only this app reads it. */
    pluginId: text("plugin_id").notNull(),
    name: text("name").notNull(),
    mediaType: text("media_type").notNull(),
    /** Its pieces in order: `[[key, bytes], …]`, the object of each at `private/app-files/<app>/<id>/<key>`. */
    piecesJson: text("pieces_json").notNull().default("[]"),
    sizeBytes: integer("size_bytes").notNull().default(0),
    /** 0 until its first bytes are stored, one more with each write. */
    revision: integer("revision").notNull().default(0),
    /** The job step that wrote last (`<job>:<step>`), when that run began (ms), and how many pieces there were before it: a step run again starts from there. */
    step: text("step"),
    stepStartedAt: integer("step_started_at"),
    stepPieces: integer("step_pieces"),
    createdAt: integer("created_at").notNull().default(UNIX_NOW),
    /** Past it nobody reads the file; deleting it moves this to now. */
    expiresAt: integer("expires_at").notNull(),
}, (table) => [
    index("app_files_app_idx").on(table.pluginId, table.expiresAt, table.sizeBytes),
    index("app_files_expiry_idx").on(table.expiresAt),
    check("app_files_id_shape", sql`substr(${table.id}, 1, 4) = 'fil_' AND length(${table.id}) = 28`),
    check("app_files_app_shape", sql`length(${table.pluginId}) BETWEEN 3 AND 100`),
    check("app_files_name_length", sql`length(${table.name}) BETWEEN 1 AND 120`),
    check("app_files_pieces_shape", sql`json_valid(${table.piecesJson}) AND json_type(${table.piecesJson}) = 'array' AND length(${table.piecesJson}) <= 32768`),
    check("app_files_size_whole", sql`${table.sizeBytes} >= 0 AND ${table.revision} >= 0`),
    check("app_files_step_shape", sql`(${table.step} IS NULL) = (${table.stepStartedAt} IS NULL) AND (${table.step} IS NULL) = (${table.stepPieces} IS NULL)`),
]);

export type AppFileRow = InferSelectModel<typeof appFiles>;
