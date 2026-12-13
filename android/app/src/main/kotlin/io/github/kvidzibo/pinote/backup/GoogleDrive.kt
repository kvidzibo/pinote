package io.github.kvidzibo.pinote.backup

import io.github.kvidzibo.pinote.link.string
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder
import java.time.Instant
import java.util.UUID
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject

private const val FIELDS = "id,name,createdTime,sha256Checksum"
private const val FILES = "/drive/v3/files"
private val filename = Regex("pinote-v1-[a-f0-9-]{36}(-before)?[.]json")

private fun JsonObject.file(): Copy {
    val id = requireNotNull(this["id"].string())
    require(id.matches(Regex("[a-zA-Z0-9_-]+")))
    return Copy(id, requireNotNull(this["name"].string()), Instant.parse(this["createdTime"].string()),
        requireNotNull(this["sha256Checksum"].string()))
}

private fun ByteArray.json() = Json.parseToJsonElement(decodeToString()).jsonObject

internal class GoogleDrive(private val token: String) : Drive {
    override fun list(): List<Copy> = buildList {
        var page: String? = null
        do {
            val next = page?.let { "&pageToken=" + URLEncoder.encode(it, "UTF-8") }.orEmpty()
            val response = request("$FILES?spaces=appDataFolder&q=trashed%3Dfalse&fields=nextPageToken,files($FIELDS)$next").json()
            for (item in response.getValue("files").jsonArray) {
                if (filename.matches(item.jsonObject["name"].string().orEmpty())) add(item.jsonObject.file())
            }
            page = response["nextPageToken"].string()
        } while (page != null)
        sortByDescending { it.time }
    }

    override fun upload(name: String, bytes: ByteArray): Copy {
        val boundary = UUID.randomUUID().toString()
        val part = "--$boundary\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n"
        val metadata = """{"name":"$name","parents":["appDataFolder"]}"""
        return request("/upload$FILES?uploadType=multipart&fields=$FIELDS", "POST") {
            setRequestProperty("Content-Type", "multipart/related; boundary=$boundary")
            doOutput = true
            val start = "$part$metadata\r\n$part".encodeToByteArray()
            val end = "\r\n--$boundary--\r\n".encodeToByteArray()
            setFixedLengthStreamingMode(start.size + bytes.size + end.size)
            outputStream.use { it.write(start); it.write(bytes); it.write(end) }
        }.json().file()
    }

    override fun download(id: String) = request("$FILES/$id?alt=media")

    override fun delete(id: String) {
        request("$FILES/$id", "DELETE")
    }

    private fun request(path: String, method: String = "GET", send: HttpURLConnection.() -> Unit = {}): ByteArray {
        val connection = URL("https://www.googleapis.com$path").openConnection() as HttpURLConnection
        try {
            with(connection) {
                requestMethod = method
                connectTimeout = 15_000
                readTimeout = 30_000
                instanceFollowRedirects = false
                useCaches = false
                setRequestProperty("Authorization", "Bearer $token")
                send()
                when (val status = responseCode) {
                    204 -> return byteArrayOf()
                    200, 201 -> return inputStream.use { it.readNBytes(MAX_BYTES + 1) }.also {
                        if (it.size > MAX_BYTES) throw BackupError("Drive response exceeds 8 MB.")
                    }
                    401, 403 -> throw BackupError("Drive denied access. Check storage and reconnect your account.")
                    else -> throw BackupError("Drive request failed ($status). Try again.")
                }
            }
        } finally {
            connection.disconnect()
        }
    }
}
