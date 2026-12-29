package io.github.kvidzibo.pinote.ui

import android.content.SharedPreferences
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.TextFieldValue
import androidx.core.content.edit
import io.github.kvidzibo.pinote.editor.Edit
import io.github.kvidzibo.pinote.editor.imageRef
import io.github.kvidzibo.pinote.editor.backspace
import io.github.kvidzibo.pinote.editor.isEmptyTask
import io.github.kvidzibo.pinote.editor.lineStart
import io.github.kvidzibo.pinote.editor.newline
import io.github.kvidzibo.pinote.editor.promptPrefix
import io.github.kvidzibo.pinote.editor.typed
import io.github.kvidzibo.pinote.link.BadPairingCode
import io.github.kvidzibo.pinote.link.KeystoreVault
import io.github.kvidzibo.pinote.link.LinkClient
import io.github.kvidzibo.pinote.link.RequestOrder
import io.github.kvidzibo.pinote.link.MAX_REQUEST_BYTES
import io.github.kvidzibo.pinote.link.MAX_REQUEST_TASKS
import io.github.kvidzibo.pinote.link.Outcome
import io.github.kvidzibo.pinote.link.SuggestionSync
import io.github.kvidzibo.pinote.link.tagsRequest
import io.github.kvidzibo.pinote.link.promptsRequest
import io.github.kvidzibo.pinote.link.Reply
import io.github.kvidzibo.pinote.link.SEND_REPLY_MS
import io.github.kvidzibo.pinote.link.parsePairingCode
import io.github.kvidzibo.pinote.link.transferRequest
import io.github.kvidzibo.pinote.link.liveRequest
import io.github.kvidzibo.pinote.store.LiveLink
import io.github.kvidzibo.pinote.store.Photo
import io.github.kvidzibo.pinote.store.attachmentHashes
import io.github.kvidzibo.pinote.store.encoded
import io.github.kvidzibo.pinote.store.hashes
import io.github.kvidzibo.pinote.store.imageHashes
import io.github.kvidzibo.pinote.store.photos
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import io.github.kvidzibo.pinote.store.Pairing
import io.github.kvidzibo.pinote.store.Saved
import io.github.kvidzibo.pinote.store.Task
import io.github.kvidzibo.pinote.store.TaskState
import io.github.kvidzibo.pinote.store.TaskStore
import java.io.File
import java.io.IOException
import java.security.GeneralSecurityException
import java.security.ProviderException
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread
import kotlin.coroutines.resume
import kotlin.coroutines.suspendCoroutine

enum class Screen { EDITOR, TASKS, SCAN, LIVE }

private const val START = "# "
private fun blank() = TextFieldValue(START, TextRange(START.length))

/**
 * What the screens show and do. The state is read and changed on the main thread only, and holds every change at
 * once; the database is written on one other thread, in the order asked, so that it catches up with the state.
 */
class Model(dir: File, private val options: SharedPreferences, private val pauseMs: Long = 650, private val cancelReminder: (Long) -> Unit = {}) {
    private val client = LinkClient()
    private val main = Handler(Looper.getMainLooper())
    private val files = Executors.newSingleThreadExecutor()
    private val store = try { TaskStore(dir) } catch (_: IOException) { null }
    private var saved by mutableStateOf(store?.read())
    private val saveLater = Runnable { save() }
    private var liveDraftDirty = false
    private val saveLiveDraft = Runnable { liveDraftDirty = false; write() }
    private var saveWaits = false
    private var unsaved = false
    private val undone = ArrayDeque<TextFieldValue>()
    private val undoImages = mutableSetOf<String>()
    private var typedAt = 0L
    /** The task of the editor as it was before its text was erased: text that comes back is that task still. */
    private var erased: Task? = null

    /** The saved tasks cannot be read: nothing is shown or written, so that they are not replaced. */
    val unreadable = saved == null
    var screen by mutableStateOf(Screen.EDITOR)
    val all get() = saved?.tasks ?: emptyList()
    /** The task in the editor. It is in [all] while it has text. */
    var id by mutableLongStateOf(newId()); private set
    /** The number this process started with: while it is [id], no task has been started or opened here. */
    private val firstId = id
    var editor by mutableStateOf(blank()); private set
    var tag by mutableStateOf(saved?.lastTag); private set
    // A task from the computer may hold nothing but a marker.
    val written get() = !isEmptyTask(editor.text) || all.any { it.id == id && it.text == editor.text }
    internal var barOrder by mutableStateOf(BarItem.order(options.getString("barOrder", null))); private set

    internal fun saveBarOrder(order: List<BarItem>) {
        barOrder = order
        options.edit {
            if (order == BarItem.entries) remove("barOrder")
            else putString("barOrder", order.joinToString(",") { it.name })
        }
    }

    var showTagFilter by mutableStateOf(options.getBoolean("showTagFilter", true)); private set
    var saveOnEmptyLine by mutableStateOf(options.getBoolean("saveOnEmptyLine", false)); private set

    var newTask = true; private set
    var taskAdded by mutableStateOf(false); private set
    var canUndo by mutableStateOf(false); private set
    /** The database does not hold the state: shown until a write succeeds. */
    var saveFailed by mutableStateOf(false); private set

    val savedTags get() = saved?.tags.orEmpty()
    fun tags(including: Set<String> = emptySet()) =
        (all.mapNotNull { it.tag } + savedTags + listOfNotNull(tag) + including).distinct().sortedBy { it.lowercase() }

    private fun tagsWith(name: String) = (savedTags + name).distinct()

    fun setTagSaved(name: String, keep: Boolean) {
        val next = if (keep) tagsWith(name) else savedTags.filterNot { it == name }
        commit(saved?.copy(tags = next))
    }

    val computers get() = saved?.computers.orEmpty()
    private val suggestions = SuggestionSync(computers.map { it.key },
        { options.getStringSet(it, null).orEmpty() },
        { key, names -> options.edit { putStringSet(key, names) } })
    var promptNames: List<String> by mutableStateOf(suggestions.promptNames); private set
    internal var pcTags by mutableStateOf(suggestions.tags); private set
    // null is browsing; an empty set keeps selection mode open with nothing checked.
    var selection by mutableStateOf<Set<Long>?>(null)
    val selected get() = selection.orEmpty()
    var sending by mutableStateOf<Pairing?>(null); private set
    var pickingReminder by mutableStateOf<Long?>(null)
    var message by mutableStateOf<String?>(null)

    /** The copies a computer just accepted, until the user keeps or deletes them on this phone. */
    class Sent(val ids: Set<Long>, val computer: String)
    var sent by mutableStateOf<Sent?>(null)
    var fresh by mutableStateOf(emptySet<Long>()); private set
    private val order = RequestOrder()
    private var visible = false
    private val polling = mutableSetOf<String>()
    private var pairing = false
    internal val live = LiveSessions(store, files, main, { saved }, ::commit, ::commitDraft, cancelReminder, { message = it },
        { if (screen == Screen.LIVE) id else null }, { !restoring && !pairing },
        { pc, request -> order.send(pc.key) { exchange(pc, request(it), 15000) } })
    private val poll = object : Runnable {
        override fun run() {
            if (!visible) return
            if (!pairing) for (pc in computers) if (pc.key != sending?.key && polling.add(pc.key)) receive(pc)
            main.postDelayed(this, 4000)
        }
    }

    fun toggleTagFilter() {
        showTagFilter = !showTagFilter
        options.edit { putBoolean("showTagFilter", showTagFilter) }
    }

    fun toggleSaveOnEmptyLine() {
        saveOnEmptyLine = !saveOnEmptyLine
        options.edit { putBoolean("saveOnEmptyLine", saveOnEmptyLine) }
    }

    fun foreground(on: Boolean) {
        visible = on
        if (!on) suggestions.reset()
        live.foreground(on)
        main.removeCallbacks(poll)
        if (on) poll.run()
    }

    internal var promptQuery by mutableStateOf<String?>(null); private set
    private var saveAfterPrompt = false

    private fun clearPrompt() {
        promptQuery = null
        saveAfterPrompt = false
    }

    internal fun choosePrompt(name: String) {
        val prefix = promptQuery ?: return
        if (name !in promptNames || !name.startsWith(prefix, ignoreCase = true)) return
        format { edit ->
            val from = edit.start - prefix.length
            Edit(edit.text.replaceRange(from, edit.start, name), from + name.length)
        }
        promptQuery = null
        saveAfterPrompt = editor.selection.start == editor.text.length
    }

    /** What the text field reports: a moved caret, or typing, including the desktop editor's Markdown rules. */
    fun type(next: TextFieldValue) {
        val before = editor
        val (old, new) = Pair(before.text, next.text)
        if (old == new) {
            if (before.selection != next.selection) clearPrompt()
            editor = next
            return
        }
        val was = Edit(old, before.selection.min, before.selection.max)
        val caret = next.selection.start
        // Typing replaces the selection and leaves the caret after it. Read so, and not by comparing the texts, a
        // character typed beside its like is placed where it was typed.
        val grown = new.length - old.length + was.end - was.start
        val inserted = if (next.selection.collapsed && grown >= 0 && caret == was.start + grown && new.startsWith(old.substring(0, was.start)) &&
            new.endsWith(old.substring(was.end))) new.substring(was.start, caret) else null
        val ruled = when {
            !next.selection.collapsed -> null
            inserted == "\n" -> {
                if (saveAfterPrompt) return finishTask()
                if (saveOnEmptyLine && was.start == was.end && lineStart(old, was.start) == was.start &&
                    (was.start == old.length || old[was.start] == '\n') && written) return finishTask()
                newline(was)
            }
            // Pasted text stays as it is.
            inserted != null -> if (inserted.length == 1 && was.start == was.end) typed(was, inserted[0]) else null
            was.start != was.end -> null
            caret == was.start - 1 && new == old.removeRange(caret, was.start) -> {
                val photo = if (old[caret] == ')') imageRef.findAll(old).firstOrNull { it.range.last == caret } else null
                if (photo == null) backspace(was) else Edit(old.removeRange(photo.range), photo.range.first)
            }
            // Enter with the word before it corrected.
            caret > 0 && new[caret - 1] == '\n' && new.length - caret == old.length - was.start && new.endsWith(old.substring(was.start)) &&
                lineStart(new, caret - 1) == lineStart(old, was.start) && old.startsWith(new.substring(0, lineStart(new, caret - 1))) ->
                newline(Edit(new.removeRange(caret - 1, caret), caret - 1))
            else -> null
        }
        editor = ruled?.let { TextFieldValue(it.text, TextRange(it.start, it.end)) } ?: next
        if (editor.text != old) changed(before, ruled != null)
    }

    val images get() = saved?.images.orEmpty()

    fun attach(task: Long, bytes: ByteArray, hash: String) {
        if (task != id || screen != Screen.EDITOR || restoring) {
            message = "Task changed. Choose the image again."
            return
        }
        if (hash !in images) saved = saved?.copy(images = images + (hash to Photo { bytes }))
        format { edit ->
            val ref = "![image](pinote:sha256-$hash)"
            Edit(edit.text.replaceRange(edit.start, edit.end, ref), edit.start + ref.length)
        }
        save()
    }

    /** A button of the format bar. */
    fun format(change: (Edit) -> Edit) {
        val before = editor
        val next = change(Edit(before.text, before.selection.min, before.selection.max))
        editor = TextFieldValue(next.text, TextRange(next.start, next.end))
        if (next.text != before.text) changed(before, true) else clearPrompt()
    }

    fun undo() {
        editor = undone.removeLastOrNull() ?: return
        clearPrompt()
        canUndo = undone.isNotEmpty()
        typedAt = 0
        saveSoon()
    }

    /** Chooses the tag of the task in the editor and of the tasks started after it. */
    fun useTag(next: String?, create: Boolean = false) {
        val name = next?.trim()?.ifEmpty { null }
        tag = name
        unsaved = true
        save(if (create && name != null) tagsWith(name) else savedTags)
    }

    /** Saves what is in the editor and clears it for a new task with the same tag. */
    fun next() {
        save()
        start()
        screen = Screen.EDITOR
    }

    /** The editor's + and explicit save shortcuts confirm a new task. */
    fun finishTask() {
        val added = newTask
        val previous = id
        next()
        if (!added || all.none { it.id == previous }) return
        val nextId = id
        // Queue behind the write (possibly an autosave) and its result on the main thread.
        files.execute {
            main.post {
                if (id != nextId || screen != Screen.EDITOR || saveFailed) return@post
                taskAdded = true
                main.postDelayed({ if (id == nextId) taskAdded = false }, 2000)
            }
        }
    }

    /** The task that was in the editor when Android closed the app in the background, if it was kept. */
    fun reopen(task: Long, wasNew: Boolean, on: Screen, selection: TextRange) {
        val kept = all.find { it.id == task }
        if (task != id && kept != null) {
            open(kept)
            newTask = wasNew
            if (selection.max <= kept.text.length) editor = editor.copy(selection = selection)
        } else if (id == firstId && task > 0) {
            // A blank task is not saved. It gets its number back, since a photo chosen for it may still arrive.
            store?.reserve(task)
            id = task
            newTask = wasNew
        }
        when {
            on == Screen.EDITOR -> showCurrentTask()
            on == Screen.LIVE && id !in live.links -> screen = Screen.TASKS
            else -> screen = on
        }
    }

    fun open(task: Task) {
        save()
        start(task)
        tag = task.tag
        showCurrentTask()
    }

    /** Keep the current editor and its Undo history when returning to an ordinary task. */
    fun showCurrentTask() {
        screen = if (id in live.links) Screen.LIVE else Screen.EDITOR
    }

    fun showTasks() {
        save()
        screen = Screen.TASKS
    }

    /** A task completed or deleted while in the editor leaves it empty for a new one. */
    fun setState(task: Long, state: TaskState) {
        save()
        if (state == TaskState.DONE) cancelReminder(task)
        commit(saved?.setState(task, state, System.currentTimeMillis()))
        if (task == id && state == TaskState.DONE) start()
    }

    fun delete(task: Long) = delete(setOf(task))

    fun delete(ids: Set<Long>) {
        if (id in ids) { unsaved = false; start() } else save()
        commit(saved?.copy(tasks = all.filterNot { it.id in ids }, computers = computers.map { it.copy(sent = it.sent - ids) }))
        ids.forEach(cancelReminder)
        selection = null
    }

    /** Saves now what the editor holds, and its tag as the one the next launch starts with: another task takes the editor, or the app is left. */
    fun save(tags: List<String> = savedTags) {
        if (restoring) return
        main.removeCallbacks(saveLater)
        saveWaits = false
        val text = editor.text
        val at = System.currentTimeMillis()
        val next = when {
            // A late editor callback must not overwrite or erase a task once it is linked.
            !unsaved || id in live.links -> saved
            // Only what was erased here: the computer may have sent a task with nothing but a marker.
            isEmptyTask(text) && saved?.tasks?.find { it.id == id }?.text != text -> { erased = saved?.tasks?.find { it.id == id } ?: erased; saved?.delete(id) }
            else -> saved?.put(id, text, tag, at, erased?.state ?: TaskState.OPEN, erased?.created ?: at)
        }
        unsaved = false
        commit(next?.copy(lastTag = tag, tags = tags))
    }

    /** The app is left: saves, and waits for the write, since Android may close the app once this returns. */
    fun leave() {
        save()
        try { files.submit {}.get(2, TimeUnit.SECONDS) } catch (_: Exception) {}
    }

    internal fun snapshot(): Saved {
        save()
        return saved ?: throw IOException("Cannot read tasks")
    }

    var restoring by mutableStateOf(false); private set

    /** Replace only the state that was backed up. Publish after the transaction, never on a failed write. */
    internal suspend fun restore(before: Saved, backup: Saved): Boolean {
        save()
        if (saved !== before || pairing || sending != null || restoring || saveFailed) return false
        restoring = true
        val next = backup.copy(tasks = backup.tasks.map { it.copy(id = newId()) },
            computers = computers.map { it.copy(sent = emptyMap()) })
        return suspendCoroutine { result ->
            files.execute {
                val ok = try { checkNotNull(store).write(next); true } catch (_: IOException) { false }
                main.post {
                    if (ok) {
                        before.tasks.forEach { cancelReminder(it.id) }
                        saved = next
                        selection = null
                        fresh = emptySet()
                        tag = next.lastTag
                        start()
                    }
                    restoring = false
                    result.resume(ok)
                }
            }
        }
    }

    /** Writes again after a write that failed. */
    fun retry() = write()

    /** Pairs with the computer of a scanned code, keeping the other computers; [done] gets why not, or nothing. */
    fun pair(text: String, done: (String?) -> Unit) {
        val code = try {
            parsePairingCode(text)
        } catch (error: BadPairingCode) {
            return done(error.why.text())
        }
        if (pairing) return done("Still saving the previous pairing.")
        val previous = computers
        // Addresses and names can change. The key still identifies the same
        // computer, including for a pairing saved by the single-PC app.
        val old: Pairing?
        val alias: String
        try {
            old = previous.find { it.port == code.port && KeystoreVault.matches(it.key, code.key) }
            alias = old?.key ?: "pairing-${UUID.randomUUID()}"
            if (old == null) KeystoreVault.put(alias, code.key) else code.key.fill(0)
        } catch (_: GeneralSecurityException) {
            return done(NO_KEY)
        } catch (_: ProviderException) {
            return done(NO_KEY)
        }
        pairing = true
        val pc = Pairing(code.hosts, code.port, code.name, alias, old?.received, old?.sent.orEmpty(), old?.default == true)
        commit(saved?.copy(computers = previous.filterNot { it == old } + pc))
        files.execute {
            main.post {
                pairing = false
                if (saveFailed) {
                    // Back to the pairing saved, whose key stays.
                    saved = saved?.copy(computers = previous)
                    if (old == null) KeystoreVault.delete(alias)
                    return@post done("This phone could not save the pairing. Scan the code again.")
                }
                done(null)
            }
        }
    }

    fun forget(pc: Pairing) {
        suggestions.forget(pc.key)
        promptNames = suggestions.promptNames
        pcTags = suggestions.tags
        commit(saved?.copy(computers = computers.filterNot { it.key == pc.key }))
        files.execute { if (store?.read()?.computers?.none { it.key == pc.key } == true) KeystoreVault.delete(pc.key) }
    }

    val defaultPc get() = computers.find { it.default }

    /** Makes [pc] the only default, or clears it when it already is. */
    fun toggleDefault(pc: Pairing) = commit(saved?.copy(computers = computers.map { it.copy(default = it.key == pc.key && !it.default) }))

    /** Sends the selection to the default PC. False without one, or when a repeat needs the user's confirmation. */
    fun sendToDefault(): Boolean {
        val pc = defaultPc ?: return false
        if (selected.any { it in pc.sent }) return false
        send(pc)
        return true
    }

    private class Attempt(val launch: Boolean) {
        @Volatile var cancelled = false
        @Volatile var stop: (() -> Unit)? = null
    }
    private var attempt: Attempt? = null

    fun cancelSend() {
        attempt?.let {
            it.cancelled = true; it.stop?.invoke()
            if (it.launch) message = "Stopped waiting. Pi may have started. Send the same live task again to reconnect."
        }
        attempt = null
        sending = null
    }

    private fun exchange(pc: Pairing, request: String, timeout: Int, active: Attempt? = null): Outcome = try {
        val key = KeystoreVault.get(pc.key)
        if (key == null) Outcome.NoKey else client.send(pc.hosts, pc.port, key, request, timeout) { stop ->
            active?.stop = stop
            if (active?.cancelled == true) stop()
        }
    } catch (_: Exception) { Outcome.NoUsableAnswer }

    private fun refreshSuggestions(pc: Pairing) {
        thread(isDaemon = true) {
            fun request(build: (Long) -> String) =
                (order.send(pc.key) { exchange(pc, build(it), 3000) } as? Outcome.Answered)?.reply
            val prompts = request(::promptsRequest) as? Reply.Prompts
            main.post {
                suggestions.update(pc.key, prompts)
                promptNames = suggestions.promptNames
            }
            val tags = request(::tagsRequest) as? Reply.Tags
            main.post {
                suggestions.update(pc.key, tags)
                pcTags = suggestions.tags
            }
        }
    }

    // Only acknowledge a committed batch, never an optimistic UI update.
    private fun receive(pc: Pairing) {
        files.execute {
            val ack = store?.read()?.computers?.find { it.key == pc.key }?.received
            main.post {
                if (!visible || pairing || sending?.key == pc.key || computers.none { it.key == pc.key }) { polling.remove(pc.key); return@post }
                val existing = images
                thread(isDaemon = true) {
                    // Older protocol-2 desktops reject the extra capability on an otherwise valid poll.
                    val answer = (order.send(pc.key) { exchange(pc, transferRequest(it, ack = ack, attachments = true), 10000) } as? Outcome.Answered)?.reply
                    val reply = if (answer == Reply.Failed("Invalid operation."))
                        (order.send(pc.key) { exchange(pc, transferRequest(it, ack = ack), 10000) } as? Outcome.Answered)?.reply
                    else answer
                    val missing = (reply as? Reply.Delivery)?.hashes.orEmpty() - existing.keys
                    val received = if (reply is Reply.Delivery && missing.isNotEmpty()) {
                        val result = (order.send(pc.key) {
                            exchange(pc, transferRequest(it, batch = reply.batch, fetch = missing), SEND_REPLY_MS)
                        } as? Outcome.Answered)?.reply as? Reply.Images
                        try { result?.data?.photos(missing) } catch (_: IllegalArgumentException) { null }
                    } else emptyMap()
                    main.post received@{
                        polling.remove(pc.key)
                        val current = computers.find { it.key == pc.key } ?: return@received
                        if (!visible || restoring || pairing) return@received
                        if (suggestions.shouldRefresh(pc.key, reply)) refreshSuggestions(current)
                        if (reply !is Reply.Delivery || reply.batch == current.received) return@received
                        if (received == null || received.keys != missing || !(images.keys + missing).containsAll(reply.hashes)) return@received
                        val at = System.currentTimeMillis()
                        val added = reply.tasks.map { it.copy(id = newId(), created = at, updated = at) }
                        fresh = fresh + added.map { it.id }
                        commit(saved?.copy(tasks = all + added, images = received + images, computers = computers.map {
                            if (it == current) it.copy(received = reply.batch) else it
                        }))
                        // Queue the acknowledgement behind the write, without waiting
                        // for another poll interval. A failed write leaves the old ack.
                        if (polling.add(pc.key)) receive(current)
                    }
                }
            }
        }
    }

    fun send(destination: Pairing, launch: Boolean = false) {
        if (sending != null) return
        val pc = computers.find { it.key == destination.key } ?: return
        val tasks = all.filter { it.id in selected }.sortedBy { it.id }
        if (tasks.isEmpty()) return
        if (launch && (tasks.size != 1 || tasks.single().tag == null || tasks.single().state == TaskState.DONE || tasks.single().id in live.links)) {
            message = "Choose one unfinished task with a project tag and no live session."
            return
        }
        val limit = "Select fewer tasks. One transfer carries up to 4 MB of text, 6 MB of images or $MAX_REQUEST_TASKS tasks."
        if (tasks.size > MAX_REQUEST_TASKS || tasks.sumOf { it.text.length.toLong() + (it.tag?.length ?: 0) } > MAX_REQUEST_BYTES) {
            message = limit
            return
        }
        if (saveFailed) { message = "The last change is not saved. Tap Retry before sending."; return }
        val active = Attempt(launch)
        attempt = active
        sending = pc
        val available = images
        // The persisted phone ID and creation time make a retry refer to this very launch,
        // even if the process dies after the computer accepts it but before we save the receipt.
        val durable = if (launch) files.submit<Boolean> { tasks.single() in store?.read()?.tasks.orEmpty() } else null
        thread(isDaemon = true) {
            if (durable != null && !durable.get()) {
                main.post {
                    if (attempt === active) {
                        attempt = null; sending = null
                        message = "Save the task on this phone before starting Pi."
                    }
                }
                return@thread
            }
            // Repeat the same batch after a lost reply. A confirmed resend
            // includes the prior receipt and deliberately creates new copies.
            val seed = if (launch) "live:" + pc.key + ":" + tasks.single().let { "${it.id}:${it.created}" }
                else pc.key + tasks.map { pc.sent[it.id] } + transferRequest(0, tasks)
            val batch = UUID.nameUUIDFromBytes(seed.toByteArray()).toString()
            val offered = tasks.hashes().intersect(available.keys).associateWith { JsonNull }
            fun payload(at: Long, images: JsonObject?) = if (launch) liveRequest(at, batch, 0, tasks.single(), images)
                else transferRequest(at, tasks, batch, images = images)
            fun deliver(images: JsonObject?, limit: Int) = order.send(pc.key) {
                val request = payload(it, images)
                if (request.toByteArray().size + 28 > limit) null else exchange(pc, request, SEND_REPLY_MS, active)
            }
            val first = deliver(if (offered.isEmpty()) null else JsonObject(offered), MAX_REQUEST_BYTES)
            val missing = ((first as? Outcome.Answered)?.reply as? Reply.Missing)?.hashes
            val outcome = when {
                missing == null || active.cancelled -> first
                missing.isEmpty() || !offered.keys.containsAll(missing) -> Outcome.NoUsableAnswer
                else -> try {
                    val data = available.filterKeys { it in missing }.encoded(8 * 1024 * 1024)
                    if (data == null) null else deliver(JsonObject(offered + data), 12 * 1024 * 1024)
                } catch (_: IOException) { Outcome.NoUsableAnswer }
            }
            main.post {
                if (attempt !== active) return@post
                attempt = null
                sending = null
                val reply = (outcome as? Outcome.Answered)?.reply
                message = when {
                    outcome == null -> limit
                    launch && reply is Reply.Live && reply.run == batch -> {
                        val task = tasks.single()
                        if (task !in all || computers.none { it.key == pc.key }) return@post
                        val started = saved?.setState(task.id, TaskState.IN_PROGRESS, System.currentTimeMillis())
                        commit(started?.copy(live = live.links + (task.id to LiveLink(pc.key, batch))))
                        selection = null
                        live.refresh()
                        if (screen == Screen.TASKS || id == task.id) open(all.first { it.id == task.id })
                        null
                    }
                    !launch && reply == Reply.Accepted -> {
                        commit(saved?.copy(computers = computers.map {
                            if (it.key == pc.key) it.copy(sent = it.sent + tasks.associate { task -> task.id to batch }) else it
                        }))
                        sent = Sent(tasks.map { it.id }.toSet(), pc.title())
                        null
                    }
                    offered.isNotEmpty() && reply == Reply.Failed("Invalid operation.") ->
                        "Update Pinote on the computer to send tasks with images."
                    reply is Reply.Failed -> reply.error
                    else -> outcome.problem(pc.title()).run { (listOf(title) + tips).joinToString("\n") }
                }
            }
        }
    }

    private fun newId() = store?.newId() ?: 0L

    // An emptied editor can still be retyped or undone until another task takes its place.
    fun reminderTask(task: Long) = (all.find { it.id == task } ?: erased?.takeIf { it.id == task })
        ?.takeUnless { it.state == TaskState.DONE }

    private fun start(task: Task? = null) {
        if (erased != null && all.none { it.id == id }) cancelReminder(id)
        clearPrompt()
        newTask = task == null
        taskAdded = false
        id = task?.id ?: newId()
        editor = if (task == null) blank() else TextFieldValue(task.text, TextRange(task.text.length))
        erased = null
        undone.clear()
        undoImages.clear()
        canUndo = false
        if (images.isNotEmpty()) commit(saved)
    }

    private fun changed(before: TextFieldValue, whole: Boolean) {
        saveAfterPrompt = false
        promptQuery = promptPrefix(Edit(editor.text, editor.selection.min, editor.selection.max))
        val at = SystemClock.uptimeMillis()
        // Typing without a pause is undone as one step; a rule or a button is a step of its own.
        if (whole || undone.isEmpty() || at - typedAt > pauseMs) {
            undone.addLast(before)
            if (images.isNotEmpty()) undoImages.addAll(imageHashes(before.text))
            if (undone.size > 200) undone.removeFirst()
        }
        typedAt = if (whole) 0 else at
        canUndo = true
        saveSoon()
    }

    /** The text is saved within the pause of the change, also while the typing goes on. */
    private fun saveSoon() {
        unsaved = true
        if (saveWaits) return
        saveWaits = true
        main.postDelayed(saveLater, pauseMs)
    }

    // Text-only edits do not need to prune the shared image collection. Coalesce the writes, not the state.
    private fun commitDraft(change: Saved) {
        if (change == saved) return
        saved = change
        if (liveDraftDirty) return
        liveDraftDirty = true
        main.postDelayed(saveLiveDraft, pauseMs)
    }

    private fun commit(change: Saved?) {
        if (change == null) return
        val flushDraft = liveDraftDirty
        if (flushDraft) {
            liveDraftDirty = false
            main.removeCallbacks(saveLiveDraft)
        }
        val next = if (change.live.isEmpty()) change else {
            val ids = change.tasks.mapTo(HashSet()) { it.id }
            change.copy(live = change.live.filterKeys { it in ids })
        }
        val kept = if (next.images.isEmpty()) next else {
            val keep = next.tasks.hashes()
            keep.addAll(undoImages)
            keep.addAll(next.live.attachmentHashes())
            next.copy(images = next.images.filterKeys { it in keep })
        }
        if (kept == saved) { if (flushDraft || saveFailed) write(); return }
        saved = kept
        write()
    }

    private fun write() {
        val whole = saved ?: return
        files.execute {
            val failed = try { store?.write(whole); false } catch (_: IOException) { true }
            main.post { saveFailed = failed }
        }
    }
}

private data class Problem(val title: String, val tips: List<String> = emptyList())

/** The name of the computer, for sentences. */
fun Pairing.title() = "${name.ifEmpty { "Computer" }} · $port"

private fun String.capitalised() = replaceFirstChar(Char::uppercase)

private val NO_PAIRING_KEY = Problem("This phone has lost the pairing key")
private const val NO_KEY = "This phone could not keep the pairing key. Scan the code again."

/**
 * What happened and the remedies, the usual one first. The phone cannot ask the computer why it does not answer, and
 * one signal has several causes, so no cause is named as fact.
 */
private fun Outcome.problem(name: String): Problem = when (this) {
    is Outcome.Answered -> Problem("Unexpected answer from $name")
    Outcome.Refused -> Problem(
        "${name.capitalised()} refused the connection",
        listOf("The phone link is off when Pinote starts and after 10 minutes without use: switch it on in Settings → Phone on the computer.",
            "A new pairing code or a new address there? Pair again."),
    )
    Outcome.Unreachable -> Problem(
        "Could not reach $name",
        listOf("Is the phone on the same Wi-Fi as the computer?", "Is the link on in Settings → Phone on the computer?", "Has the computer's address changed? Pair again."),
    )
    Outcome.NoUsableAnswer -> Problem(
        "${name.capitalised()} gave no usable answer",
        listOf("Switch the link off and on in Settings → Phone on the computer.", "If this repeats, pair again."),
    )
    Outcome.TooLarge -> Problem("The answer is too large for this phone")
    Outcome.NoKey -> NO_PAIRING_KEY
}

private fun BadPairingCode.Why.text(): String = when (this) {
    BadPairingCode.Why.NOT_A_CODE -> "This is not a Pinote pairing code. Scan the code in Settings → Phone on the computer."
    BadPairingCode.Why.VERSION -> "This code is for another version: update Pinote on the phone or the computer."
    BadPairingCode.Why.HOSTS -> "The code holds no usable address of the computer. Create a new pairing code and scan it."
    BadPairingCode.Why.PORT -> "The code holds no usable port. Create a new pairing code and scan it."
    BadPairingCode.Why.KEY -> "The code holds no usable key. Create a new pairing code and scan it."
}
