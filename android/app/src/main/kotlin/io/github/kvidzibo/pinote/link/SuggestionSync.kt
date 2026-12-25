package io.github.kvidzibo.pinote.link

/** Main-thread state. A failed or unsupported request leaves that computer's last good list intact. */
internal class SuggestionSync(
    keys: List<String>,
    read: (String) -> Set<String>,
    private val persist: (String, Set<String>?) -> Unit,
) {
    private val prompts = keys.associateWithTo(mutableMapOf()) { read("prompts:$it") }
    private val pcTags = keys.associateWithTo(mutableMapOf()) { read("tags:$it") }
    private val connected = mutableSetOf<String>()

    val promptNames get() = prompts.values.flatten().distinct().sorted()
    val tags get() = pcTags.values.flatten().distinct().sortedWith(String.CASE_INSENSITIVE_ORDER)

    fun reset() = connected.clear()

    // Count attempts, not successes: older desktops may reject every request for names.
    fun shouldRefresh(key: String, poll: Reply?): Boolean {
        if (poll == Reply.Accepted || poll is Reply.Delivery) return connected.add(key)
        connected.remove(key)
        return false
    }

    fun update(key: String, reply: Reply?) {
        if (key !in connected) return
        fun replace(cache: MutableMap<String, Set<String>>, pref: String, names: List<String>) {
            val next = names.toSet()
            if (cache[key] == next) return
            cache[key] = next
            persist(pref, next)
        }
        when (reply) {
            is Reply.Prompts -> replace(prompts, "prompts:$key", reply.names)
            is Reply.Tags -> replace(pcTags, "tags:$key", reply.names)
            else -> return
        }
    }

    fun forget(key: String) {
        connected.remove(key)
        prompts.remove(key)
        pcTags.remove(key)
        persist("prompts:$key", null)
        persist("tags:$key", null)
    }
}
