package io.github.kvidzibo.pinote.store

import android.database.SQLException
import android.database.sqlite.SQLiteDatabase
import io.github.kvidzibo.pinote.link.IPV4
import io.github.kvidzibo.pinote.link.MAX_ID
import io.github.kvidzibo.pinote.link.MAX_LINK
import io.github.kvidzibo.pinote.link.MAX_REQUEST_BYTES
import io.github.kvidzibo.pinote.link.MAX_REQUEST_TASKS
import io.github.kvidzibo.pinote.link.Reply
import io.github.kvidzibo.pinote.link.SyncTask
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

private const val VERSION = 2
/** The bytes of a text that a cursor returns for certain: its window has 2 MB. */
private const val WINDOW_TEXT = 1_000_000

private inline fun <T> sqlite(work: () -> T): T = try { work() } catch (error: SQLException) { throw IOException(error) }

/** The phone's changes since the computer last answered, `null` when more than a request can carry, and what names that answer. */
class Outbox(val link: String?, val last: Long, val tasks: List<SyncTask>?)

/**
 * The database that holds what is [Saved]. A row also carries what a sync needs: `pc`, the computer's number for the
 * task once the phone has learnt it, `rev`, the number of the change that wrote it last, counted over all tasks, and
 * `deleted`, the time the task was deleted. A deleted task keeps its row, without its text, so that the deletion can
 * be passed on and its number is not given out again.
 *
 * The settings hold, besides what [Saved] has, `link` and `last`, which name the computer's last answer, and
 * `synced`, the `rev` up to which the computer has every change.
 *
 * A database that cannot be read, or that a newer version made, is refused and left as it is.
 */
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
        sqlite { start(File(dir, "tasks.json")).also { issued.set(long("SELECT COALESCE(MAX(id), 0) FROM tasks")) } }
    } catch (error: IOException) {
        db.close()
        throw error
    }

    /** A number no task has had: safe to call from any thread. */
    fun newId(): Long = issued.incrementAndGet()

    /** What was written last, or nothing yet. */
    fun read(): Saved = written

    /** Saved before it returns: the tasks that changed, all of them or none. */
    fun write(saved: Saved) {
        sqlite { transaction { put(written, saved) } }
        written = saved
    }

    /**
     * The changes the computer does not have yet. A deletion goes also without the computer's number: a request whose
     * answer was lost may have brought it the task.
     */
    fun outbox(): Outbox = sqlite {
        val link = setting("link")
        val synced = setting("synced") ?: "0"
        // Counted before they are read, which more than a request can carry might not survive.
        fun fits() = db.rawQuery("SELECT count(*) <= $MAX_REQUEST_TASKS AND coalesce(sum(length(CAST(text AS BLOB))), 0) <= $MAX_REQUEST_BYTES FROM tasks WHERE rev > ?", arrayOf(synced))
            .use { it.moveToFirst() && it.getInt(0) == 1 }
        // A computer that has not named a link starts over before it takes any task.
        val tasks = if (link == null) emptyList() else if (!fits()) null else db.rawQuery(
            "SELECT id, pc, CASE WHEN length(CAST(text AS BLOB)) <= $WINDOW_TEXT THEN text END, tag, state, deleted FROM tasks " +
                "WHERE rev > ? ORDER BY id",
            arrayOf(synced),
        ).use { rows ->
            buildList<SyncTask> {
                while (rows.moveToNext()) {
                    val id = rows.getLong(0)
                    val pc = if (rows.isNull(1)) null else rows.getLong(1)
                    if (!rows.isNull(5)) add(SyncTask(id, pc, "", null, null))
                    else add(SyncTask(id, pc, rows.getString(2) ?: text(id), rows.getString(3), state(rows.getString(4))))
                }
            }
        }
        Outbox(link, setting("last")?.toLong() ?: 0, tasks)
    }

    /**
     * Takes the computer's answer to the request [outbox] made, all of it or nothing: from then on the computer has
     * every change written before, and the phone holds what the answer told it to.
     */
    fun take(reply: Reply.Synced): Saved {
        var taken = written
        sqlite {
            transaction {
                for ((id, pc) in reply.ids) db.execSQL("UPDATE tasks SET pc = ? WHERE id = ?", arrayOf<Any?>(pc, id))
                val at = now()
                for (task in reply.tasks) {
                    val id = db.compileStatement("SELECT (SELECT id FROM tasks WHERE pc = ?)").use { it.bindLong(1, task.pc); it.simpleQueryForString()?.toLong() }
                    when {
                        task.state == null -> if (id != null) db.execSQL(
                            "UPDATE tasks SET text = '', tag = NULL, deleted = ?, rev = (SELECT MAX(rev) + 1 FROM tasks) WHERE id = ? AND deleted IS NULL", arrayOf<Any?>(at, id),
                        )
                        // A task deleted here comes back under its number.
                        id != null -> db.execSQL(
                            "UPDATE tasks SET text = ?, tag = ?, state = ?, updated = ?, deleted = NULL, rev = (SELECT MAX(rev) + 1 FROM tasks) " +
                                "WHERE id = ? AND (text IS NOT ? OR tag IS NOT ? OR state IS NOT ? OR deleted IS NOT NULL)",
                            arrayOf<Any?>(task.text, task.tag, task.state.name, at, id, task.text, task.tag, task.state.name),
                        )
                        else -> db.execSQL(
                            "INSERT INTO tasks (id, pc, text, tag, state, created, updated, rev) VALUES (?, ?, ?, ?, ?, ?, ?, (SELECT COALESCE(MAX(rev), 0) + 1 FROM tasks))",
                            arrayOf<Any?>(newId(), task.pc, task.text, task.tag, task.state.name, at, at),
                        )
                    }
                }
                setSetting("tags", JsonArray(reply.tags.map(::JsonPrimitive)).toString())
                setSetting("last", reply.seq.toString())
                setSetting("synced", long("SELECT COALESCE(MAX(rev), 0) FROM tasks").toString())
                // Read before the answer is confirmed: what the phone shows is what it confirms.
                taken = tasks()
            }
        }
        written = taken
        return taken
    }

    /** How many tasks the next sync sends: before the computer has named a link, every task but the deleted. */
    fun unsent(): Int = sqlite {
        long("SELECT count(*) FROM tasks WHERE rev > ${setting("synced") ?: "0"}" + if (setting("link") == null) " AND deleted IS NULL" else "").toInt()
    }

    /** The computer does not know this phone: it gets every task again, under [link], and no deletion. */
    fun reset(link: String) = sqlite {
        transaction {
            db.execSQL("UPDATE tasks SET pc = NULL")
            db.execSQL("UPDATE tasks SET rev = 0 WHERE deleted IS NOT NULL")
            setSetting("link", link)
            setSetting("last", "0")
            setSetting("synced", "0")
        }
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
            1 -> {
                var migrated = Saved()
                // Read before the step is committed, also by the columns version 0.3 read: a database that cannot be read is left as it was.
                transaction {
                    db.execSQL("ALTER TABLE tasks RENAME TO version1")
                    db.execSQL("DROP INDEX tasks_rev")
                    create()
                    db.execSQL(
                        "INSERT INTO tasks (id, text, tag, state, created, updated, rev) " +
                            "SELECT row_number() OVER (ORDER BY rowid), text, tag, state, created, updated, rev FROM version1 WHERE deleted IS NULL AND id IS NOT NULL ORDER BY rowid",
                    )
                    db.execSQL("DROP TABLE version1")
                    db.version = VERSION
                    migrated = tasks()
                }
                return migrated
            }
            // A file found beside a database that has its tables was not taken over: it is left alone.
            VERSION -> return tasks()
            else -> throw IOException("tasks.db is of a newer version")
        }
        return tasks().also { old.delete() }
    }

    private fun create() {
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
        val pairing = setting("pairing")?.let { saved ->
            val it = json(saved) as? JsonObject ?: bad()
            Pairing(
                (it["hosts"] as? JsonArray ?: bad()).map { host -> host.string()?.takeIf(IPV4::matches) ?: bad() }.ifEmpty { bad() },
                it["port"].long()?.takeIf { port -> port in 1024..65535 }?.toInt() ?: bad(), it["name"].string() ?: bad(), it["key"].string() ?: bad(),
            )
        }
        // As a sync writes them: an answer's number, and a change that was written.
        setting("last")?.let { it.toLongOrNull()?.takeIf { last -> last in 0..MAX_ID } ?: bad() }
        setting("link")?.let { if (it.length !in 1..MAX_LINK) bad() }
        // Numbers as the computer takes them: one it refuses would refuse every change sent with it.
        if (long("SELECT count(*) FROM tasks WHERE id NOT BETWEEN 1 AND $MAX_ID OR pc NOT BETWEEN 1 AND $MAX_ID") > 0) bad()
        setting("synced")?.let { it.toLongOrNull()?.takeIf { synced -> synced in 0..long("SELECT COALESCE(MAX(rev), 0) FROM tasks") } ?: bad() }
        return Saved(tasks, setting("lastTag"), tags, pairing)
    }

    private fun json(text: String) = try { Json.parseToJsonElement(text) } catch (_: SerializationException) { throw IOException("tasks.db is not readable") }

    private fun put(from: Saved, to: Saved) {
        val before = from.tasks.associateBy { it.id }
        // A number given out elsewhere is not given out again.
        for (task in to.tasks) issued.accumulateAndGet(task.id, ::maxOf)
        for (task in to.tasks) if (before[task.id] != task) db.execSQL(
            "INSERT INTO tasks (id, text, tag, state, created, updated, rev) VALUES (?, ?, ?, ?, ?, ?, (SELECT COALESCE(MAX(rev), 0) + 1 FROM tasks)) " +
                "ON CONFLICT (id) DO UPDATE SET text = excluded.text, tag = excluded.tag, state = excluded.state, created = excluded.created, " +
                "updated = excluded.updated, deleted = NULL, rev = excluded.rev",
            arrayOf<Any?>(task.id, task.text, task.tag, task.state.name, task.created, task.updated),
        )
        for (id in before.keys - to.tasks.mapTo(HashSet()) { it.id }) db.execSQL(
            "UPDATE tasks SET text = '', tag = NULL, deleted = ?, rev = (SELECT MAX(rev) + 1 FROM tasks) WHERE id = ?", arrayOf<Any?>(now(), id),
        )
        if (from.lastTag != to.lastTag) setSetting("lastTag", to.lastTag)
        if (from.pairing != to.pairing) setSetting("pairing", to.pairing?.let {
            buildJsonObject { put("hosts", JsonArray(it.hosts.map(::JsonPrimitive))); put("port", it.port); put("name", it.name); put("key", it.key) }.toString()
        })
    }

    private fun setting(name: String): String? = db.compileStatement("SELECT (SELECT value FROM settings WHERE name = ?)").use { it.bindString(1, name); it.simpleQueryForString() }

    private fun setSetting(name: String, value: String?) = db.execSQL("INSERT OR REPLACE INTO settings (name, value) VALUES (?, ?)", arrayOf<Any?>(name, value))

    private fun long(sql: String) = db.compileStatement(sql).use { it.simpleQueryForLong() }

    private inline fun transaction(work: () -> Unit) {
        db.beginTransaction()
        try {
            work()
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
    }
}
