package dev.buildmesh.remote

import java.io.IOException
import javax.net.ssl.SSLPeerUnverifiedException
import javax.net.ssl.SSLHandshakeException
import java.security.cert.CertificateFactory
import java.security.cert.X509Certificate
import java.net.URLEncoder
import java.util.UUID
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlinx.coroutines.delay
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.*
import okhttp3.*
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.RequestBody.Companion.toRequestBody

// Shape mismatches throw IllegalStateException, which friendlyError shows as-is.
// A bare cast's ClassCastException thrown while composing kills the app.
fun JsonElement.obj() = this as? JsonObject ?: unexpectedResponse("object")
fun JsonObject.text(key: String) = (this[key] as? JsonPrimitive)?.contentOrNull.orEmpty()
fun JsonObject.number(key: String) = (this[key] as? JsonPrimitive)?.longOrNull ?: 0L
fun JsonObject.flag(key: String) = (this[key] as? JsonPrimitive)?.booleanOrNull ?: false
fun JsonObject.objectAt(key: String) = this[key] as? JsonObject
fun JsonObject.arrayAt(key: String) = (this[key] as? JsonArray)?.map { it.obj() }.orEmpty()
fun JsonElement.objects() = (this as? JsonArray ?: unexpectedResponse("list")).map { it.obj() }

fun unexpectedResponse(what: String): Nothing =
    throw IllegalStateException("The desktop sent an unexpected $what response. Update Buildmesh on the desktop or on this phone.")

// `GET /api/meshes/{id}/issues` returns a GitHubIssueFeed `{items, completeness}`
// (issue #2024); desktops released before it returned a bare array.
fun issueItems(response: JsonElement): List<JsonObject> = when (response) {
    is JsonArray -> response.objects()
    is JsonObject -> (response["items"] as? JsonArray ?: unexpectedResponse("issues")).objects()
    else -> unexpectedResponse("issues")
}

class ApiResponse(val body: JsonElement, val headers: Headers)

class ApiException(val status: Int, message: String) : IOException(message) {
    /**
     * The desktop no longer accepts this credential: `auth::authorize` answers
     * 401 only when no valid device token was presented, so this is the single
     * status that may end a pairing on a data route.
     */
    val sessionRejected get() = status == 401

    /**
     * A refusal at the credential boundary: `/api/session` answers 401 or 403
     * for a stored credential it will not mint a cookie from, so restoring one
     * ends the pairing on either status.
     */
    val credentialRefused get() = sessionRejected || status == 403
}

val Exception.isNetworkFailure
    get() = this is IOException && this !is ApiException && this !is SSLHandshakeException && this !is SSLPeerUnverifiedException

interface CompanionBackend {
    suspend fun companionTask(): JsonObject?
    suspend fun cancelCompanion(id: String)
    suspend fun respondCompanion(id: String, revision: Long, approved: Boolean)
}

interface ChatBackend : CompanionBackend {
    suspend fun roomMessages(meshId: Long): List<RoomMessage>
    suspend fun sendRoomMessage(meshId: Long, text: String, recipients: List<RoomRecipient>): RoomSendOutcome
    suspend fun meshGitHubUrl(meshId: Long): String?
}

interface RelayBackend : CompanionBackend {
    suspend fun relayStream(after: Long): RelayStreamPage
    suspend fun relayRollup(): FleetRollup
    suspend fun channelCursors(): Map<Long, Long>
    suspend fun markRead(readAt: Long, meshId: Long?)
    suspend fun sendRelay(text: String, targets: List<RelayTarget>): RoomSendOutcome
}

class BuildmeshApi(
    origin: String,
    private val root: ByteArray? = null,
    initialCookie: String = "",
    private val persist: (DeviceSession) -> Unit = {},
    client: OkHttpClient? = null,
) : ChatBackend, RelayBackend, UplinkBackend {
    val origin = origin.trimEnd('/')
    private val base = this.origin.toHttpUrl()
    @Volatile private var credential = initialCookie
    private val cookieJar = object : CookieJar {
        override fun loadForRequest(url: HttpUrl): List<Cookie> =
            if (sameOrigin(url) && credential.isNotEmpty()) listOfNotNull(Cookie.parse(base, credential)) else emptyList()
        override fun saveFromResponse(url: HttpUrl, cookies: List<Cookie>) {
            if (!sameOrigin(url)) return
            cookies.firstOrNull { it.name == "bm_session" && it.hostOnly && it.domain == base.host && it.httpOnly && (base.scheme != "https" || it.secure) }?.let {
                credential = it.toString()
                persist(session())
            }
        }
    }
    val http = (client ?: httpClient(root?.let {
        CertificateFactory.getInstance("X.509").generateCertificate(it.inputStream()) as X509Certificate
    })).newBuilder().cookieJar(cookieJar).followRedirects(false).followSslRedirects(false).retryOnConnectionFailure(false).build()

    private fun sameOrigin(url: HttpUrl) = url.host == base.host && url.port == base.port && url.scheme == base.scheme
    fun session(): DeviceSession {
        check(credential.isNotEmpty()) { "The desktop did not return a device session." }
        return DeviceSession(origin, root, credential)
    }

    suspend fun pair(ticket: String) {
        exchange("/api/pair", ticket)
        session()
    }
    suspend fun restore() { exchange("/api/session", null) }

    private suspend fun exchange(path: String, ticket: String?) = withContext(Dispatchers.IO) {
        val request = request(path).post(ByteArray(0).toRequestBody()).apply {
            ticket?.let { header("Authorization", "Bearer $it") }
        }.build()
        execute(request).use { response ->
            ensureSuccess(response)
            check(response.code == 204) { "Unexpected session response (${response.code})." }
        }
    }

    // The embedded server serves one HTTP request per connection.
    private fun request(path: String) = Request.Builder().url(base.resolve(path)!!)
        .header("User-Agent", "Buildmesh Android/1.0").header("Connection", "close")

    suspend fun get(path: String): JsonElement = getWithHeaders(path).body
    suspend fun getWithHeaders(path: String): ApiResponse = jsonResponse(request(path).build())
    suspend fun post(path: String, body: JsonObject): JsonElement = json(request(path).post(body.toString().toRequestBody("application/json".toMediaType())).build())

    private suspend fun json(request: Request): JsonElement = jsonResponse(request).body

    private suspend fun jsonResponse(request: Request): ApiResponse = withContext(Dispatchers.IO) { execute(request).use { response ->
        ensureSuccess(response)
        val body = response.body?.string().orEmpty()
        ApiResponse(if (body.isBlank()) JsonNull else Json.parseToJsonElement(body), response.headers)
    } }

    private fun ensureSuccess(response: Response) {
        if (response.code == 207) {
            // `peekBody`, not `body.string()`: inspecting the payload must not
            // consume it. `json()` reads the body again on the way out, and a
            // consumed stream fails with "closed" once the create outcome is
            // allowed to fall through here (issue #2331 review).
            val partial = Json.parseToJsonElement(response.peekBody(Long.MAX_VALUE).string()).obj()
            // 207 is shared by two routes (issue #2331). import-and-resume
            // answers it with a bare node plus `spawn_error`, and the caller in
            // ResourceScreens catches the 207 to show that message. Create
            // answers it with a typed `outcome`, which the caller must reach —
            // throwing here would make its StartFailed branch unreachable and
            // strand a node that was genuinely committed.
            if (partial.text("outcome").isEmpty()) {
                throw ApiException(207, "Node ${partial.objectAt("node")?.number("id")} was imported, but could not start: ${partial.text("spawn_error")}. Check Work before retrying.")
            }
        }
        if (!response.isSuccessful) {
            val detail = runCatching { Json.parseToJsonElement(response.body!!.string()).obj().text("error") }.getOrDefault("")
            throw ApiException(response.code, detail.ifEmpty {
                // Only a 401 ends the pairing, so only a 401 may claim to. A 403
                // is this request being refused and belongs in an error slot
                // (issue #2317).
                if (response.code == 401) "This device is no longer authorized. Pair again from the desktop."
                else "Desktop request failed (${response.code})."
            })
        }
    }

    private suspend fun execute(request: Request): Response = suspendCancellableCoroutine { continuation ->
        val call = http.newCall(request)
        continuation.invokeOnCancellation { call.cancel() }
        call.enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) {
                if (!continuation.isCancelled) continuation.resumeWithException(e)
            }
            override fun onResponse(call: Call, response: Response) {
                continuation.resume(response) { _, value, _ -> value.close() }
            }
        })
    }

    suspend fun ticket(surface: String, nodeId: Long? = null): String {
        val body = buildJsonObject { put("surface", surface); put("node_id", nodeId?.let(::JsonPrimitive) ?: JsonNull) }
        for (attempt in 0..1) {
            val result = withContext(Dispatchers.IO) { execute(request("/api/ws-ticket").post(body.toString().toRequestBody("application/json".toMediaType())).build()).use {
                if (it.code != 429) {
                    ensureSuccess(it)
                    val ticket = Json.parseToJsonElement(it.body!!.string()).obj().text("ticket").also { value -> check(value.isNotEmpty()) }
                    return@withContext TicketAttempt(ticket, 0)
                }
                if (attempt == 1) throw ApiException(429, "The desktop is busy. Reconnecting shortly.")
                TicketAttempt(null, (it.header("Retry-After")?.toLongOrNull()?.coerceIn(0, 2) ?: 1) * 1000)
            } }
            result.ticket?.let { return it }
            delay(result.retryMillis)
        }
        error("Unreachable")
    }

    private data class TicketAttempt(val ticket: String?, val retryMillis: Long)

    fun socketRequest(surface: String, ticket: String, nodeId: Long? = null): Request {
        val path = if (surface == "events") "/ws/events" else "/ws/terminal/$nodeId"
        val url = base.resolve(path)!!.newBuilder().addQueryParameter("ticket", ticket).build()
        return Request.Builder().url(url).header("User-Agent", "Buildmesh Android/1.0").build()
    }

    suspend fun sendKeys(id: Long, sequence: String) {
        val body = inputBody(sequence)
        post("/api/nodes/$id/input", body)
    }

    suspend fun closeNode(id: Long) {
        post("/api/nodes/$id/close", JsonObject(emptyMap()))
    }

    suspend fun renameNode(id: Long, name: String): JsonObject =
        post("/api/nodes/$id/rename", renameNodeBody(name)).obj()

    suspend fun restartNode(id: Long): JsonObject =
        post("/api/nodes/$id/restart", JsonObject(emptyMap())).obj()

    override suspend fun roomMessages(meshId: Long): List<RoomMessage> = readRoomMessages(get("/api/meshes/$meshId/room"))

    override suspend fun sendRoomMessage(meshId: Long, text: String, recipients: List<RoomRecipient>): RoomSendOutcome =
        readRoomSendOutcome(post("/api/meshes/$meshId/room/messages", roomSendBody(text, recipients)))

    override suspend fun relayStream(after: Long): RelayStreamPage =
        readRelayStream(getRelay(if (after > 0L) "?after=$after" else ""))

    override suspend fun relayRollup(): FleetRollup = readFleetRollup(getRelay("/rollup"))

    override suspend fun channelCursors(): Map<Long, Long> = readChannelCursors(getRelay("/unread"))

    private suspend fun getRelay(rest: String): JsonElement {
        val body = get("/api/relay$rest")
        if (body is JsonObject && body.text("error") == "not found") throw ApiException(404, "Not found")
        return body
    }

    override suspend fun markRead(readAt: Long, meshId: Long?) { post("/api/relay/read", relayReadBody(readAt, meshId)) }

    override suspend fun sendRelay(text: String, targets: List<RelayTarget>): RoomSendOutcome =
        readRoomSendOutcome(post("/api/relay/messages", relaySendBody(text, targets)))

    override suspend fun companionTask(): JsonObject? = get("/api/companion") as? JsonObject

    override suspend fun cancelCompanion(id: String) { post("/api/companion/$id/cancel", JsonObject(emptyMap())) }

    override suspend fun respondCompanion(id: String, revision: Long, approved: Boolean) {
        post("/api/companion/$id/respond", companionRespondBody(revision, approved))
    }

    override suspend fun meshGitHubUrl(meshId: Long): String? = readMeshGitHubUrl(get("/api/meshes/$meshId/github-url"))

    private fun query(vararg fields: Pair<String, String?>): String = fields
        .mapNotNull { (name, value) -> value?.let { "$name=${URLEncoder.encode(it, "UTF-8")}" } }.joinToString("&", "?")

    override suspend fun nodeUplink(nodeId: Long, request: UplinkRequest): NodeUplink {
        val fields = query("revision" to request.revision, "since" to request.since, "turns" to request.turns.toString())
        val body = get("/api/nodes/$nodeId/uplink$fields")
        return withContext(Dispatchers.Default) { nodeUplink(body) }
    }

    override suspend fun sendUplinkPrompt(nodeId: Long, text: String, key: String): PromptState =
        uplinkDelivery(post("/api/nodes/$nodeId/uplink/prompts", uplinkPromptBody(text, key)))

    override suspend fun uplinkFiles(nodeId: Long, query: String): List<String> =
        uplinkFiles(get("/api/nodes/$nodeId/uplink/files${query("q" to query)}"))

    override suspend fun uplinkCommands(nodeId: Long): HarnessCommands =
        harnessCommands(get("/api/nodes/$nodeId/uplink/commands"))

    fun close() {
        http.dispatcher.cancelAll()
        // Conscrypt can write TLS close_notify while evicting pooled sockets.
        http.dispatcher.executorService.execute { http.connectionPool.evictAll() }
    }
}

fun renameNodeBody(name: String): JsonObject = buildJsonObject { put("name", name) }

fun inputBody(sequence: String): JsonObject {
    require(sequence.isNotEmpty()) { "Enter a reply first." }
    return buildJsonObject { put("seq", sequence) }.also {
        require(it.toString().toByteArray(Charsets.UTF_8).size <= 1024) { "Reply is too long. Use the terminal for longer text." }
    }
}

// A saved Launch Configuration row's `id` is the configuration's id, not a
// Spawn Option, so it travels as `configuration_id` beside its own Spawn Option.
//
// Issue #2331 — `operationKey` is generated once per submitted idea and reused
// for every retry of that submission. The desktop binds it to the node in the
// same transaction as the INSERT, so a retry after a lost response returns the
// *same* node instead of creating a second node, worktree, and process. The
// value is opaque to the server: it only has to stay equal across retries.
//
// A `null` option is the mesh default: no launch fields are sent and the
// desktop resolves its own default chain.
fun createNodeBody(meshId: Long, option: JsonObject?, prompt: String, operationKey: String): JsonObject = buildJsonObject {
    put("mesh_id", meshId)
    putLaunch(option)
    put("rows", 24); put("cols", 80)
    put("operation_key", operationKey)
    if (prompt.isNotBlank()) put("prompt", prompt.trim())
}

/**
 * A retry-safe client identity for one submitted idea.
 *
 * `UUID.randomUUID()` is available on every supported Android level; the
 * desktop only compares this value for equality against its own ledger, so it
 * is an idempotency token rather than a secret.
 */
fun newOperationKey(): String = UUID.randomUUID().toString()

/**
 * The honest result of one create-and-start attempt (issue #2331).
 *
 * The server may commit the node row and then fail to start the process, so the
 * response is a typed outcome rather than a bare node. Branching on `outcome` —
 * never on the HTTP status — is what keeps "created but not started" from being
 * rendered as a running agent.
 */
sealed interface CreateNodeOutcome {
    val node: JsonObject

    /** The node is committed and the agent is running. */
    data class Active(override val node: JsonObject) : CreateNodeOutcome

    /** The node is committed but no process is running; it can be started. */
    data class StartPending(override val node: JsonObject, val reason: String) : CreateNodeOutcome

    /** The node is committed but the start failed. */
    data class StartFailed(override val node: JsonObject, val startError: String) : CreateNodeOutcome
}

/**
 * Read the create outcome off the wire body.
 *
 * `node` is required for every variant — that requirement is the whole point
 * of the contract: a committed node always reaches the user. A body with an
 * unrecognised `outcome` is a server newer than this client, so fail loudly
 * rather than pretending nothing was created (which would invite a duplicate).
 */
fun readCreateNodeOutcome(body: JsonObject): CreateNodeOutcome = when (val outcome = body.text("outcome")) {
    "active" -> CreateNodeOutcome.Active(requireNotNull(body.objectAt("node")) { "active outcome without a node" })
    "start_pending" -> CreateNodeOutcome.StartPending(
        requireNotNull(body.objectAt("node")) { "start_pending outcome without a node" },
        body.text("reason").ifEmpty { "The agent was created but not started." },
    )
    "start_failed" -> CreateNodeOutcome.StartFailed(
        requireNotNull(body.objectAt("node")) { "start_failed outcome without a node" },
        body.text("start_error").ifEmpty { "The agent could not be started." },
    )
    else -> error("Unsupported create outcome '$outcome'; update the app.")
}

fun launchProviderId(option: JsonObject): String = option.objectAt("configuration")?.text("spawn_option_id")
    ?: option.text("selection_provider").ifEmpty { option.text("id") }

fun JsonObjectBuilder.putLaunch(option: JsonObject?) {
    val configuration = option?.objectAt("configuration")
    option?.let { put("provider", launchProviderId(it)) }
    configuration?.let { put("configuration_id", it.text("id")) }
    option?.text("login_id")?.takeIf { it.isNotEmpty() }?.let { put("login_id", it) }
}

// Archive resume accepts a Spawn Option only; it has no field that could carry
// a saved configuration.
fun launchableWithoutConfiguration(option: JsonObject) = option.objectAt("configuration") == null

// A harness without startup prefill can still take a prompt: the desktop types
// it into the terminal once the agent has started. Desktops older than
// `accepts_initial_prompt` only report `supports_prefill`.
fun supportsPrompt(option: JsonObject): Boolean {
    val capabilities = option.objectAt("capabilities") ?: return false
    return capabilities.flag("accepts_initial_prompt") || capabilities.flag("supports_prefill")
}

// The backend menu in its own order (ADR-0016: no client re-sorts it), minus
// rows that cannot launch now. Issue and PR spawns always carry a prompt.
fun launchOptions(providers: List<JsonObject>, needsPrompt: Boolean, includeUnavailable: Boolean = false): List<JsonObject> = providers
    .filter { (includeUnavailable || it.text("unavailable_reason").isEmpty()) && (!needsPrompt || supportsPrompt(it)) &&
        (!it.flag("is_proxied") || it.objectAt("configuration") != null) }
    .flatMap { row ->
        val configuration = row.objectAt("configuration")
        val native = providers.firstOrNull { it.text("harness_id") == row.text("harness_id") &&
            !it.flag("is_proxied") && it.objectAt("configuration") == null }
        val logins = (native?.get("logins") as? JsonArray)?.map { it.obj() }.orEmpty()
        if (logins.size < 2) listOf(row) else logins.filter { login ->
            configuration == null || offeredUnderLogin(configuration, login.text("id"))
        }.map { login -> buildJsonObject {
            row.forEach { (key, value) -> put(key, value) }
            put("id", JsonArray(listOf(JsonPrimitive(row.text("id")), JsonPrimitive(login.text("id")))).toString())
            put("selection_provider", row.text("id"))
            put("login_id", login.text("id")); put("login_label", login.text("label"))
            put("label", "${row.text("label")} · ${login.text("label")}")
            if (!login.flag("is_default") && !login.flag("signed_in")) {
                put("unavailable_reason", "Not signed in. Sign in from desktop Settings.")
            }
        } }
    }

fun offeredUnderLogin(configuration: JsonObject, login: String): Boolean {
    val routed = configuration.text("provider_route_id").isNotEmpty() || configuration.text("spawn_option_id").contains(':')
    return if (routed) login == "default" else configuration.text("login_id").let { it.isEmpty() || it == login }
}

// The row a mesh pins as its default, if the menu has it. Without one the
// app-wide default applies, which the phone cannot see.
fun meshDefaultName(mesh: JsonObject?, providers: List<JsonObject>): String? {
    val id = mesh?.text("default_provider").orEmpty().ifEmpty { return null }
    return providers.firstOrNull { it.text("id") == id && launchableWithoutConfiguration(it) }?.text("label")
}

fun meshReviewerName(mesh: JsonObject?, providers: List<JsonObject>): String? {
    val reviewer = mesh?.text("reviewer_provider").orEmpty().trim()
    val effective = if (reviewer.isEmpty()) mesh else mesh?.let {
        JsonObject(it + ("default_provider" to JsonPrimitive(reviewer)))
    }
    return meshDefaultName(effective, providers)
}

// The desktop renders the issue prompt from its template; the phone sends
// only a title hint for the node name.
fun issueSpawnBody(issue: JsonObject, option: JsonObject?): JsonObject = buildJsonObject {
    put("title", issue.text("title")); putLaunch(option)
}

// The head fields the desktop PR probe hands `create_pr_node`; the backend
// renders the review prompt.
fun pullSpawnBody(pr: PhonePullRequest, option: JsonObject?, confirmSharedBranch: Boolean = false): JsonObject = buildJsonObject {
    put("title", pr.title); put("head_ref", pr.head); put("head_sha", pr.headSha)
    put("head_repo_owner", pr.headOwner); put("head_repo_clone_url", pr.headRepo)
    putLaunch(option)
    if (confirmSharedBranch) put("confirm_shared_branch", true)
}

data class PrSource(val head: String, val base: String)

// `GET /api/meshes/{id}/pr/source?node_id=` comes from the resolver the create
// route uses, so the branches shown are the branches published.
fun prSource(response: JsonElement): PrSource {
    val source = response.obj()
    return PrSource(source.text("head_branch"), source.text("base_branch")).also {
        if (it.head.isEmpty() || it.base.isEmpty()) unexpectedResponse("pull request source")
    }
}

// PRs come from an agent node's worktree. `head_branch` pins the previewed
// branch, so a worktree that moved since the preview is rejected rather than
// published; a blank base lets the mesh's base ref decide.
fun pullRequestBody(nodeId: Long, title: String, body: String, source: PrSource, base: String): JsonObject = buildJsonObject {
    put("title", title.trim()); put("body", body); put("node_id", nodeId); put("head_branch", source.head)
    base.trim().takeIf { it.isNotEmpty() }?.let { put("base_branch", it) }
}

fun nodeLabel(node: JsonObject): String {
    val status = node.text("status")
    val lifecycle = node.objectAt("lifecycle")?.takeIf { it.text("status") == status }
    return when (lifecycle?.text("kind")) {
        "background_running" -> "Waiting for background work"
        "question_requested" -> "Needs an answer"
        "permission_requested" -> "Needs permission"
        // The status label comes from the generated table (STATUS_CONFIG), so a
        // status this build does not know says so instead of echoing a
        // capitalised guess that reads like a real state.
        else -> MeshStatusTable.resolve(status).label
    }
}
