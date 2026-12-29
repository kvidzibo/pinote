package io.github.kvidzibo.pinote.store

enum class TaskState { OPEN, IN_PROGRESS, DONE }

/** A task on this phone: Markdown text whose first line is the title. [id] is never given to another task. */
data class Task(val id: Long, val text: String, val tag: String?, val state: TaskState, val created: Long, val updated: Long)

/** One saved computer. Its key stays in the Keystore under [key]. */
data class Pairing(val hosts: List<String>, val port: Int, val name: String, val key: String,
    val received: String? = null, val sent: Map<Long, String> = emptyMap(), val default: Boolean = false)

/** Local composer and receipt state. Attachment sets authorize only explicitly added photos, not pasted hashes. */
data class LiveLink(val pc: String, val run: String, val cursor: Long = 0, val unread: Boolean = false,
    val ended: Boolean = false, val pendingId: String? = null, val pendingText: String? = null,
    val draft: String = "", internal val draftImages: Set<String> = emptySet(), internal val pendingImages: Set<String> = emptySet(),
    val closing: Boolean = false) {
    // A closed run is read-only even while its remaining output pages are being fetched.
    internal val closed get() = closing || ended

    internal fun stageReply(key: String, text: String): LiveLink? {
        if (pendingId != null) return this
        if (text.isBlank() || text.length > LIVE_REPLY_LIMIT) return null
        val refs = liveImageHashes(text)
        if (!draftImages.containsAll(refs)) return null
        val pending = copy(pendingId = key, pendingText = text, pendingImages = refs)
        // A stale submit does not erase newer composer text.
        return if (text == draft) pending.copy(draft = "", draftImages = emptySet()) else pending
    }

    // A retry must keep its receipt. Returning to the editor instead starts a new message.
    internal val canEditPending get() = !closed && draft.isEmpty() && pendingText != null

    internal fun dismissPending() = if (canEditPending)
        clearPending().copy(draft = pendingText.orEmpty(), draftImages = pendingImages)
    else clearPending()

    internal fun clearPending() = copy(pendingId = null, pendingText = null, pendingImages = emptySet())
}

internal const val LIVE_REPLY_LIMIT = 16384

internal fun Map<Long, LiveLink>.attachmentHashes() = values.flatMapTo(mutableSetOf()) { it.draftImages + it.pendingImages }

data class Saved(val tasks: List<Task> = emptyList(), val lastTag: String? = null, val tags: List<String> = emptyList(), val computers: List<Pairing> = emptyList(), val images: Map<String, Photo> = emptyMap(), val live: Map<Long, LiveLink> = emptyMap()) {
    internal fun withLiveDraft(id: Long, text: String, bytes: ByteArray?, hash: String?, undoImages: Set<String> = emptySet()): Saved? {
        val link = live[id] ?: return this
        if (text.length > LIVE_REPLY_LIMIT) return null
        val refs = if (bytes != null || link.draftImages.isNotEmpty()) liveImageHashes(text) else emptySet()
        val keep = link.draftImages.intersect(refs + undoImages)
        if (bytes == null && text == link.draft && keep == link.draftImages) return this
        return if (bytes == null) copy(live = live + (id to link.copy(draft = text, draftImages = keep))) else {
            if (bytes.size !in 1..IMAGE_LIMIT) return null
            val original = bytes.copyOf()
            val attached = original.digest()
            if (attached !in refs || hash != null && attached != hash) return null
            copy(live = live + (id to link.copy(draft = text, draftImages = keep + attached)),
                images = if (attached in images) images else images + (attached to Photo { original }))
        }
    }

    /** With the task's text and tag under [id], added with [state] and [created] if it is not there. */
    fun put(id: Long, text: String, tag: String?, at: Long, state: TaskState = TaskState.OPEN, created: Long = at): Saved =
        if (tasks.none { it.id == id }) copy(tasks = tasks + Task(id, text, tag, state, created, at))
        else copy(tasks = tasks.map { if (it.id == id && (it.text != text || it.tag != tag)) it.copy(text = text, tag = tag, updated = at) else it })

    fun setState(id: Long, state: TaskState, at: Long): Saved = copy(tasks = tasks.map { if (it.id == id && it.state != state) it.copy(state = state, updated = at) else it })

    fun delete(id: Long): Saved = copy(tasks = tasks.filter { it.id != id })
}
