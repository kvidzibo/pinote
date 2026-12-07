package io.github.kvidzibo.pinote.store

import android.database.SQLException
import android.database.sqlite.SQLiteDatabase
import java.io.File
import java.io.IOException
import org.json.JSONException
import org.json.JSONObject
import org.json.JSONTokener

private const val VERSION = 1
/** A row that a cursor holds whole: its window has 2 MB, and a character takes up to three bytes. */
private const val WINDOW_CHARS = 500_000

private inline fun <T> sqlite(work: () -> T): T = try { work() } catch (error: SQLException) { throw IOException(error) }

/**
 * The database that holds what is [Saved]. A row also carries what a later sync needs: `rev`, the number of the
 * change that wrote it last, counted over all tasks, and `deleted`, the time the task was deleted. A deleted task
 * keeps its row, without its text, so that the deletion can be passed on.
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

    /** What the database holds: a write changes only what differs from it. */
    private var written = try { sqlite { start(File(dir, "tasks.json")) } } catch (error: IOException) { db.close(); throw error }

    /** What was written last, or nothing yet. */
    fun read(): Saved = written

    /** Saved before it returns: the tasks that changed, all of them or none. */
    fun write(saved: Saved) {
        sqlite { transaction { put(written, saved) } }
        written = saved
    }

    /** Makes the tables on the first start, with the tasks of the file that versions before 0.3 kept them in. */
    private fun start(old: File): Saved {
        when (db.version) {
            0 -> transaction {
                db.execSQL("CREATE TABLE tasks (id TEXT PRIMARY KEY NOT NULL, text TEXT NOT NULL, tag TEXT, state TEXT NOT NULL, created INTEGER NOT NULL, updated INTEGER NOT NULL, deleted INTEGER, rev INTEGER NOT NULL)")
                db.execSQL("CREATE INDEX tasks_rev ON tasks (rev)")
                db.execSQL("CREATE TABLE settings (name TEXT PRIMARY KEY NOT NULL, value TEXT)")
                readOldTasks(old)?.let { put(Saved(), it) }
                db.version = VERSION
            }
            VERSION -> {}
            else -> throw IOException("tasks.db is of a newer version")
        }
        // Its tasks are in the database since the transaction that made the tables.
        old.delete()
        val tasks = db.rawQuery("SELECT id, CASE WHEN length(text) <= $WINDOW_CHARS THEN text END, tag, state, created, updated FROM tasks WHERE deleted IS NULL ORDER BY rowid", null).use { rows ->
            buildList {
                while (rows.moveToNext()) {
                    val state = TaskState.entries.firstOrNull { it.name == rows.getString(3) } ?: throw IOException("tasks.db is not readable")
                    val id = rows.getString(0)
                    // A longer text is read without a cursor, which refuses a row larger than its window.
                    val text = rows.getString(1) ?: db.compileStatement("SELECT text FROM tasks WHERE id = ?").use { it.bindString(1, id); it.simpleQueryForString() }
                    add(Task(id, text, rows.getString(2), state, rows.getLong(4), rows.getLong(5)))
                }
            }
        }
        return Saved(tasks, db.rawQuery("SELECT value FROM settings WHERE name = 'lastTag'", null).use { if (it.moveToFirst()) it.getString(0) else null })
    }

    private fun put(from: Saved, to: Saved) {
        val before = from.tasks.associateBy { it.id }
        for (task in to.tasks) if (before[task.id] != task) db.execSQL(
            "INSERT INTO tasks (id, text, tag, state, created, updated, rev) VALUES (?, ?, ?, ?, ?, ?, (SELECT COALESCE(MAX(rev), 0) + 1 FROM tasks)) " +
                "ON CONFLICT (id) DO UPDATE SET text = excluded.text, tag = excluded.tag, state = excluded.state, created = excluded.created, " +
                "updated = excluded.updated, deleted = NULL, rev = excluded.rev",
            arrayOf<Any?>(task.id, task.text, task.tag, task.state.name, task.created, task.updated),
        )
        for (id in before.keys - to.tasks.mapTo(HashSet()) { it.id }) db.execSQL(
            "UPDATE tasks SET text = '', tag = NULL, deleted = ?, rev = (SELECT MAX(rev) + 1 FROM tasks) WHERE id = ?", arrayOf<Any?>(now(), id),
        )
        if (from.lastTag != to.lastTag) db.execSQL("INSERT OR REPLACE INTO settings (name, value) VALUES ('lastTag', ?)", arrayOf<Any?>(to.lastTag))
    }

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

/** The tasks of `tasks.json`, or nothing if there is no file. A file that is not that is refused, not read as empty. */
private fun readOldTasks(file: File): Saved? {
    if (!file.exists()) return null
    fun bad(): Nothing = throw IOException("${file.name} is not readable")
    fun JSONObject.string(name: String) = opt(name) as? String ?: bad()
    fun JSONObject.stringOrNull(name: String) = if (opt(name) == JSONObject.NULL) null else string(name)
    fun JSONObject.long(name: String) = when (val value = opt(name)) { is Int -> value.toLong(); is Long -> value; else -> bad() }
    return try {
        val whole = JSONTokener(file.readText())
        val saved = whole.nextValue() as? JSONObject ?: bad()
        if (whole.nextClean() != '\u0000') bad()
        val tasks = saved.optJSONArray("tasks") ?: bad()
        Saved(
            List(tasks.length()) { index ->
                val task = tasks.optJSONObject(index) ?: bad()
                val state = TaskState.entries.firstOrNull { it.name == task.string("state") } ?: bad()
                Task(task.string("id"), task.string("text"), task.stringOrNull("tag"), state, task.long("created"), task.long("updated"))
            },
            saved.stringOrNull("lastTag"),
        // Two tasks under one ID would be one row.
        ).also { if (it.tasks.distinctBy(Task::id).size != it.tasks.size) bad() }
    } catch (_: JSONException) {
        bad()
    }
}
