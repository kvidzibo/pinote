package io.github.kvidzibo.pinote.store

import android.database.SQLException
import android.database.sqlite.SQLiteDatabase
import io.github.kvidzibo.pinote.link.IPV4
import io.github.kvidzibo.pinote.link.LiveEvent
import io.github.kvidzibo.pinote.link.MAX_ID
import io.github.kvidzibo.pinote.link.long
import io.github.kvidzibo.pinote.link.string
import java.io.File
import java.io.IOException
import java.util.concurrent.atomic.AtomicLong
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

private const val VERSION = 3
// live_links.ended: 0 active, 1 final page saved. Older clients treat 2 (closed, more pages) as ended.
private const val CLOSING = 2
/** The bytes of a text that a cursor returns for certain: its window has 2 MB. */
private const val WINDOW_TEXT = 1_000_000

private inline fun <T> sqlite(work: () -> T): T = try { work() } catch (error: SQLException) { throw IOException(error) }

class TaskStore(dir: File, private val now: () -> Long = System::currentTimeMillis) {
    private val db = sqlite {
        SQLiteDatabase.openDatabase(
            File(dir, "tasks.db"),
            SQLiteDatabase.OpenParams.Builder().addOpenFlags(SQLiteDatabase.CREATE_IF_NECESSARY)
                // A commit is on disk before it returns: a saved task stays saved through a power loss.
                .setJournalMode(SQLiteDatabase.JOURNAL_MODE_WAL).setSynchronousMode(SQLiteDatabase.SYNC_MODE_FULL)
                // Android's own handler deletes a database it finds damaged.
                .setErrorHandler {}.build(),
        )
    }

    /** The highest task number given out. */
    private val issued = AtomicLong()

    /** What the database holds: a write changes only what differs from it. */
    private var written = try {
        sqlite {
            val saved = start(File(dir, "tasks.json"))
            issued.set(long("SELECT COALESCE(MAX(id), 0) FROM tasks"))
            val hashes = db.rawQuery("SELECT hash FROM images", null).use { rows ->
                buildSet { while (rows.moveToNext()) add(rows.getString(0)) }
            }
            // Additive tables: older versions can continue reading and writing ordinary tasks.
            db.execSQL("CREATE TABLE IF NOT EXISTS live_links (task INTEGER PRIMARY KEY, pc TEXT NOT NULL, run TEXT UNIQUE NOT NULL, cursor INTEGER NOT NULL, unread INTEGER NOT NULL, ended INTEGER NOT NULL, pending_id TEXT, pending_text TEXT)")
            db.execSQL("CREATE TABLE IF NOT EXISTS live_drafts (run TEXT PRIMARY KEY NOT NULL, text TEXT NOT NULL, draft_images TEXT NOT NULL, pending_id TEXT, pending_images TEXT NOT NULL)")
            db.execSQL("CREATE TABLE IF NOT EXISTS live_events (run TEXT NOT NULL, seq INTEGER NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL, detail TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(run,seq))")
            // Keep the six-column event layout writable by older clients.
            db.execSQL("CREATE TABLE IF NOT EXISTS live_times (run TEXT NOT NULL, seq INTEGER NOT NULL, ms INTEGER NOT NULL, PRIMARY KEY(run,seq))")
            val links = db.rawQuery("""
                SELECT task, live_links.pc, live_links.run, cursor, unread, ended, live_links.pending_id, pending_text,
                       live_drafts.text, draft_images, CASE WHEN live_links.pending_id = live_drafts.pending_id THEN pending_images END
                FROM live_links JOIN tasks ON tasks.id=task LEFT JOIN live_drafts ON live_links.run=live_drafts.run
                WHERE tasks.deleted IS NULL
            """.trimIndent(), null).use { rows ->
                buildMap {
                    fun refs(column: Int) = rows.getString(column)?.takeIf { it.isNotEmpty() }?.split(' ')?.toSet().orEmpty()
                    while (rows.moveToNext()) put(rows.getLong(0), LiveLink(rows.getString(1), rows.getString(2), rows.getLong(3),
                        rows.getInt(4) != 0, rows.getInt(5) == 1, rows.getString(6), rows.getString(7),
                        rows.getString(8).orEmpty(), refs(9), refs(10), closing = rows.getInt(5) == CLOSING))
                }
            }
            val used = hashes.intersect(saved.tasks.hashes() + links.attachmentHashes())
            transaction { removeImages(hashes - used) }
            saved.copy(images = used.associateWith { Photo(reader(it)) }, live = links)
        }
    } catch (error: IOException) {
        db.close()
        throw error
    }

    /** A number no task has had: safe to call from any thread. */
    fun newId(): Long = issued.incrementAndGet()

    /** Keeps a number that an earlier process gave out from being given out again. */
    fun reserve(id: Long) {
        issued.accumulateAndGet(id, ::maxOf)
    }

    /** What was written last, or nothing yet. */
    fun read(): Saved = written

    /** Saved before it returns: the tasks that changed, all of them or none. */
    fun write(saved: Saved) {
        val imagesChanged = saved.images !== written.images
        sqlite {
            transaction {
                put(written, saved)
                if (imagesChanged) {
                    for (hash in saved.images.keys - written.images.keys) {
                        db.execSQL("INSERT INTO images VALUES (?, ?)", arrayOf(hash, saved.images.getValue(hash).read()))
                    }
                    removeImages(written.images.keys - saved.images.keys)
                }
            }
        }
        if (imagesChanged) for ((hash, image) in saved.images) if (image !== written.images[hash]) image.read = reader(hash)
        written = saved
    }

    /** Commit each page before advancing its cursor. Re-fetching a page after a crash is harmless. */
    fun append(run: String, events: List<LiveEvent>) = sqlite {
        transaction {
            if (written.live.values.any { it.run == run }) for (e in events) {
                db.execSQL("INSERT OR IGNORE INTO live_events VALUES (?,?,?,?,?,?)", arrayOf<Any>(run, e.seq, e.kind, e.text, e.detail, e.at))
                if (e.durationMs != null) db.execSQL("INSERT OR IGNORE INTO live_times VALUES (?,?,?)", arrayOf<Any>(run, e.seq, e.durationMs))
            }
        }
    }

    fun history(run: String, before: Long = Long.MAX_VALUE) = sqlite {
        db.rawQuery("SELECT seq, kind, text, detail, at, ms FROM live_events LEFT JOIN live_times USING(run,seq) WHERE run=? AND seq<? ORDER BY seq DESC LIMIT 100",
            arrayOf(run, before.toString())).use { rows ->
            buildList {
                while (rows.moveToNext()) add(LiveEvent(rows.getLong(0), rows.getString(1), rows.getString(2), rows.getString(3), rows.getLong(4),
                    if (rows.isNull(5)) null else rows.getLong(5)))
            }.asReversed()
        }
    }

    // CursorWindow cannot hold a 4 MiB blob. Read bounded slices instead.
    private fun reader(hash: String): () -> ByteArray = {
        sqlite {
            val out = java.io.ByteArrayOutputStream()
            do {
                val part = db.rawQuery("SELECT substr(data, ?, 524288) FROM images WHERE hash = ?", arrayOf((out.size() + 1).toString(), hash)).use {
                    if (!it.moveToFirst()) throw IOException("Image unavailable")
                    it.getBlob(0)
                }
                out.write(part)
            } while (part.size == 524288 && out.size() < IMAGE_LIMIT)
            out.toByteArray()
        }
    }

    private fun removeImages(hashes: Set<String>) {
        for (hash in hashes) db.execSQL("DELETE FROM images WHERE hash = ?", arrayOf(hash))
    }

    /** Makes the tables on the first start, with the tasks of the file that versions before 0.3 kept them in. */
    private fun start(old: File): Saved {
        when (db.version) {
            0 -> transaction {
                create()
                db.execSQL("CREATE TABLE settings (name TEXT PRIMARY KEY NOT NULL, value TEXT)")
                readOldTasks(old)?.let { put(Saved(), it) }
                db.version = VERSION
            }
            // Version 0.3 numbered its tasks by UUID, and knew no computer: the deleted ones are dropped.
            // Read before the step is committed, also by the columns version 0.3 read: a database that cannot be read is left as it was.
            1 -> return transaction {
                db.execSQL("ALTER TABLE tasks RENAME TO version1")
                db.execSQL("DROP INDEX tasks_rev")
                create()
                db.execSQL(
                    "INSERT INTO tasks (id, text, tag, state, created, updated, rev) " +
                        "SELECT row_number() OVER (ORDER BY rowid), text, tag, state, created, updated, rev FROM version1 WHERE deleted IS NULL AND id IS NOT NULL ORDER BY rowid",
                )
                db.execSQL("DROP TABLE version1")
                db.version = VERSION
                tasks()
            }
            2 -> return transaction {
                createImages()
                db.version = VERSION
                tasks()
            }
            // A file found beside a database that has its tables was not taken over: it is left alone.
            VERSION -> return tasks()
            else -> throw IOException("tasks.db is of a newer version")
        }
        return tasks().also { old.delete() }
    }

    private fun createImages() = db.execSQL("CREATE TABLE images (hash TEXT PRIMARY KEY NOT NULL, data BLOB NOT NULL)")

    private fun create() {
        createImages()
        db.execSQL("CREATE TABLE tasks (id INTEGER PRIMARY KEY NOT NULL, pc INTEGER UNIQUE, text TEXT NOT NULL, tag TEXT, state TEXT NOT NULL, created INTEGER NOT NULL, updated INTEGER NOT NULL, deleted INTEGER, rev INTEGER NOT NULL)")
        db.execSQL("CREATE INDEX tasks_rev ON tasks (rev)")
    }

    private fun state(name: String) = TaskState.entries.firstOrNull { it.name == name } ?: throw IOException("tasks.db is not readable")

    /** A longer text is read without a cursor, which refuses a row larger than its window. */
    private fun text(id: Long) = db.compileStatement("SELECT text FROM tasks WHERE id = ?").use { it.bindLong(1, id); it.simpleQueryForString() }

    private fun tasks(): Saved {
        val tasks = db.rawQuery("SELECT id, CASE WHEN length(CAST(text AS BLOB)) <= $WINDOW_TEXT THEN text END, tag, state, created, updated FROM tasks WHERE deleted IS NULL ORDER BY id", null).use { rows ->
            buildList {
                while (rows.moveToNext()) {
                    val id = rows.getLong(0)
                    add(Task(id, rows.getString(1) ?: text(id), rows.getString(2), state(rows.getString(3)), rows.getLong(4), rows.getLong(5)))
                }
            }
        }
        fun bad(): Nothing = throw IOException("tasks.db is not readable")
        val tags = setting("tags")?.let { saved -> (json(saved) as? JsonArray ?: bad()).map { it.string() ?: bad() } } ?: emptyList()
        // Held to what a scanned code may hold.
        // Read the old single pairing until the first write of the computer list.
        val computers = (setting("computers")?.let { json(it) as? JsonArray ?: bad() }
            ?: listOfNotNull(setting("pairing")?.let(::json))).map { item ->
            val it = item as? JsonObject ?: bad()
            Pairing(
                (it["hosts"] as? JsonArray ?: bad()).map { host -> host.string()?.takeIf(IPV4::matches) ?: bad() }.ifEmpty { bad() },
                it["port"].long()?.takeIf { port -> port in 1024..65535 }?.toInt() ?: bad(), it["name"].string() ?: bad(), it["key"].string() ?: bad(),
                it["received"]?.let { batch -> batch.string() ?: bad() },
                it["sent"]?.let { sent -> (sent as? JsonObject ?: bad()).entries.associate { (id, batch) ->
                    (id.toLongOrNull() ?: bad()) to (batch.string() ?: bad())
                } }.orEmpty(),
                it["default"] == JsonPrimitive(true),
            )
        }
        if (long("SELECT count(*) FROM tasks WHERE id NOT BETWEEN 1 AND $MAX_ID") > 0) bad()
        return Saved(tasks, setting("lastTag"), tags, computers)
    }

    private fun json(text: String) = try { Json.parseToJsonElement(text) } catch (_: SerializationException) { throw IOException("tasks.db is not readable") }

    private fun putTasks(from: List<Task>, to: List<Task>) {
        val before = from.associateBy { it.id }
        // A number given out elsewhere is not given out again.
        for (task in to) issued.accumulateAndGet(task.id, ::maxOf)
        for (task in to) if (before[task.id] != task) db.execSQL(
            "INSERT INTO tasks (id, text, tag, state, created, updated, rev) VALUES (?, ?, ?, ?, ?, ?, (SELECT COALESCE(MAX(rev), 0) + 1 FROM tasks)) " +
                "ON CONFLICT (id) DO UPDATE SET text = excluded.text, tag = excluded.tag, state = excluded.state, created = excluded.created, " +
                "updated = excluded.updated, deleted = NULL, rev = excluded.rev",
            arrayOf<Any?>(task.id, task.text, task.tag, task.state.name, task.created, task.updated),
        )
        for (id in before.keys - to.mapTo(HashSet()) { it.id }) db.execSQL(
            "UPDATE tasks SET text = '', tag = NULL, deleted = ?, rev = (SELECT MAX(rev) + 1 FROM tasks) WHERE id = ?", arrayOf<Any?>(now(), id),
        )
    }

    private fun put(from: Saved, to: Saved) {
        if (from.tasks !== to.tasks) putTasks(from.tasks, to.tasks)
        if (from.live != to.live) {
            for ((id, link) in from.live) if (to.live[id]?.run != link.run) {
                db.execSQL("DELETE FROM live_drafts WHERE run=?", arrayOf(link.run))
                db.execSQL("DELETE FROM live_times WHERE run=?", arrayOf(link.run))
                db.execSQL("DELETE FROM live_events WHERE run=?", arrayOf(link.run))
                db.execSQL("DELETE FROM live_links WHERE task=?", arrayOf(id))
            }
            for ((id, link) in to.live) {
                val old = from.live[id]?.takeIf { it.run == link.run }
                if (old?.copy(draft = link.draft, draftImages = link.draftImages, pendingImages = link.pendingImages) != link) db.execSQL(
                    "INSERT OR REPLACE INTO live_links VALUES (?,?,?,?,?,?,?,?)",
                    arrayOf<Any?>(id, link.pc, link.run, link.cursor, if (link.unread) 1 else 0,
                        when { link.closing -> CLOSING; link.ended -> 1; else -> 0 }, link.pendingId, link.pendingText))
                if (old?.draft != link.draft || old.draftImages != link.draftImages || old.pendingImages != link.pendingImages ||
                    old.pendingId != link.pendingId) db.execSQL(
                    "INSERT OR REPLACE INTO live_drafts VALUES (?,?,?,?,?)",
                    // Only references in the draft survive restart, not photos held by the open editor for undo.
                    arrayOf<Any?>(link.run, link.draft, link.draftImages.intersect(liveImageHashes(link.draft)).joinToString(" "),
                        link.pendingId, link.pendingImages.joinToString(" ")))
            }
        }
        if (from.tags != to.tags) setSetting("tags", JsonArray(to.tags.map(::JsonPrimitive)).toString())
        if (from.lastTag != to.lastTag) setSetting("lastTag", to.lastTag)
        if (from.computers != to.computers) {
            setSetting("computers", JsonArray(to.computers.map { pc ->
                buildJsonObject {
                    put("hosts", JsonArray(pc.hosts.map(::JsonPrimitive)))
                    put("port", pc.port); put("name", pc.name); put("key", pc.key)
                    pc.received?.let { put("received", it) }
                    if (pc.default) put("default", true)
                    put("sent", buildJsonObject { for ((id, batch) in pc.sent) put(id.toString(), batch) })
                }
            }).toString())
            setSetting("pairing", null)
        }
    }

    private fun setting(name: String): String? = db.compileStatement("SELECT (SELECT value FROM settings WHERE name = ?)").use { it.bindString(1, name); it.simpleQueryForString() }

    private fun setSetting(name: String, value: String?) = db.execSQL("INSERT OR REPLACE INTO settings (name, value) VALUES (?, ?)", arrayOf<Any?>(name, value))

    private fun long(sql: String) = db.compileStatement(sql).use { it.simpleQueryForLong() }

    private inline fun <T> transaction(work: () -> T): T {
        db.beginTransaction()
        try {
            val result = work()
            db.setTransactionSuccessful()
            return result
        } finally {
            db.endTransaction()
        }
    }
}
