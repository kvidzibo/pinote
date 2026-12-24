package io.github.kvidzibo.pinote.link

/** Main-thread state. Only a successful prompts reply replaces a computer's offline suggestions. */
internal class PromptSync(
    keys: List<String>,
    read: (String) -> Set<String>,
    private val persist: (String, Set<String>?) -> Unit,
) {
    private val cached = keys.associateWithTo(mutableMapOf(), read)
    private val connected = mutableSetOf<String>()

    val names get() = cached.values.flatten().distinct().sorted()

    fun reset() = connected.clear()

    // Count attempts, not successes: older desktops may reject every prompts request.
    fun shouldRefresh(key: String, poll: Reply?): Boolean {
        if (poll == Reply.Accepted || poll is Reply.Delivery) return connected.add(key)
        connected.remove(key)
        return false
    }

    fun update(key: String, reply: Reply?) {
        if (key !in connected || reply !is Reply.Prompts) return
        val names = reply.names.toSet()
        if (cached[key] == names) return
        cached[key] = names
        persist(key, names)
    }

    fun forget(key: String) {
        connected.remove(key)
        cached.remove(key)
        persist(key, null)
    }
}
