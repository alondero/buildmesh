package dev.buildmesh.remote

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancelChildren
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.job
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

interface UplinkBackend {
    suspend fun nodeUplink(nodeId: Long, request: UplinkRequest): NodeUplink

    suspend fun sendUplinkPrompt(nodeId: Long, text: String, key: String): PromptState
    suspend fun uplinkFiles(nodeId: Long, query: String): List<String>
    suspend fun uplinkCommands(nodeId: Long): HarnessCommands
}

interface UplinkDrafts {
    fun draft(key: String): String
    fun saveDraft(key: String, value: String)

    fun operationKey(submission: JsonObject): String
    fun settleOperation(submission: JsonObject)
}

data class UplinkReading(
    val nodeId: Long = 0L,
    val uplink: HeldUplink? = null,
    val readAt: Long = 0L,
    val error: String = "",
    val turns: Int = UPLINK_TURNS,
) {
    val loadingEarlier get() = uplink != null && uplink.turns != turns && error.isEmpty()
    val canLoadEarlier get() = uplink?.meta?.hasEarlier == true && (loadingEarlier || turns < UPLINK_MAX_TURNS)
}

data class TerminalPanel(val command: String?, val after: String?, val anchored: Boolean = true, val waiting: Int = 0, val warned: Boolean = false)

data class UplinkOutbox(
    val draft: String = "",
    val draftRevision: Int = 0,
    val sending: Boolean = false,
    val error: String = "",
    val pending: List<PendingPrompt> = emptyList(),
    val commands: HarnessCommands? = null,
    val panel: TerminalPanel? = null,
)

private const val WORKING_MS = 1_500L
private const val QUIET_MS = 5_000L

private fun draftKey(nodeId: Long) = "reply-$nodeId"
private fun sendingKey(nodeId: Long) = "uplink-sending-$nodeId"
private fun joined(first: String, second: String) = listOf(first, second).filter { it.isNotBlank() }.joinToString("\n\n")
internal fun uplinkSubmission(nodeId: Long, text: String) = buildJsonObject { put("uplink_node", nodeId); put("text", text) }

class UplinkController(
    scope: CoroutineScope,
    private val backend: () -> UplinkBackend?,
    private val drafts: UplinkDrafts,
    private val onRejected: () -> Unit,
    private val clock: () -> Long = System::currentTimeMillis,
) {
    private val work = CoroutineScope(scope.coroutineContext + SupervisorJob(scope.coroutineContext.job))
    private val mutableReading = MutableStateFlow(UplinkReading())
    val reading = mutableReading.asStateFlow()
    private val mutableOutboxes = MutableStateFlow<Map<Long, UplinkOutbox>>(emptyMap())
    val outboxes = mutableOutboxes.asStateFlow()
    private val wake = Channel<Unit>(Channel.CONFLATED)
    private var wantWhole = false

    private fun outbox(nodeId: Long) = mutableOutboxes.value[nodeId] ?: UplinkOutbox()

    private fun updateOutbox(nodeId: Long, change: (UplinkOutbox) -> UplinkOutbox) =
        mutableOutboxes.update { it + (nodeId to change(it[nodeId] ?: UplinkOutbox())) }

    fun reset() {
        work.coroutineContext.cancelChildren()
        mutableReading.value = UplinkReading()
        mutableOutboxes.value = emptyMap()
    }

    fun open(nodeId: Long) {
        mutableReading.update { if (it.nodeId == nodeId) it else UplinkReading(nodeId) }
        if (outbox(nodeId).sending) return
        val cutOff = drafts.draft(sendingKey(nodeId))
        val draft = joined(cutOff, drafts.draft(draftKey(nodeId)))
        if (cutOff.isNotEmpty()) drafts.saveDraft(sendingKey(nodeId), "")
        if (draft != outbox(nodeId).draft) replaceDraft(nodeId, draft)
    }

    suspend fun follow(nodeId: Long) {
        open(nodeId)
        wantWhole = true
        wake.tryReceive()
        while (true) {
            val whole = wantWhole
            wantWhole = false
            read(nodeId, whole)
            val working = reading.value.uplink?.meta?.working == true
            withTimeoutOrNull(if (working) WORKING_MS else QUIET_MS) { wake.receive() }
        }
    }

    fun refresh(whole: Boolean = false) {
        wantWhole = wantWhole || whole
        wake.trySend(Unit)
    }

    fun loadEarlier() {
        mutableReading.update { it.copy(turns = minOf(it.turns * 2, UPLINK_MAX_TURNS)) }
        refresh()
    }

    private suspend fun read(nodeId: Long, whole: Boolean) {
        val client = backend() ?: return
        val before = reading.value
        if (before.nodeId != nodeId) return
        try {
            val next = client.nodeUplink(nodeId, uplinkRequest(before.uplink, before.turns, whole))
            val uplink = mergeUplink(before.uplink, next, before.turns)
            mutableReading.update { if (it.nodeId == nodeId) it.copy(uplink = uplink, readAt = clock(), error = "") else it }
            val panel = outbox(nodeId).panel
            if (panel != null && !panel.anchored) {
                updateOutbox(nodeId) { it.copy(panel = it.panel?.copy(after = lastPromptKey(uplink.entries), anchored = true)) }
            } else if (panel != null && promptsSince(uplink.entries, panel.after) > panel.waiting) hidePanel(nodeId)
            val pending = outbox(nodeId).pending
            if (pending.isNotEmpty() && unsettledPrompts(pending, uplink.entries, uplink.meta.working, clock()).isEmpty()) {
                updateOutbox(nodeId) { it.copy(pending = emptyList()) }
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            if (e is ApiException && e.sessionRejected) onRejected()
            else mutableReading.update { if (it.nodeId == nodeId) it.copy(error = friendlyError(e)) else it }
        }
    }

    fun typed(nodeId: Long, text: String) {
        drafts.saveDraft(draftKey(nodeId), text)
        updateOutbox(nodeId) { it.copy(draft = text) }
    }

    fun replaceDraft(nodeId: Long, text: String) {
        drafts.saveDraft(draftKey(nodeId), text)
        updateOutbox(nodeId) { it.copy(draft = text, draftRevision = it.draftRevision + 1) }
    }

    fun answer(nodeId: Long, answer: String, choices: List<String>) {
        val current = outbox(nodeId).draft.ifEmpty { drafts.draft(draftKey(nodeId)) }
        replaceDraft(nodeId, withAnswer(current, answer, choices))
    }

    fun send(nodeId: Long) {
        val box = outbox(nodeId)
        val text = box.draft.trim()
        val client = backend() ?: return
        if (text.isEmpty() || box.sending) return
        val panel = box.panel
        if (panel != null && !panel.warned) {
            updateOutbox(nodeId) { it.copy(error = PANEL_WARNING, panel = panel.copy(warned = true)) }
            return
        }
        val inTerminal = showsInTerminal(text, box.commands?.commands.orEmpty())
        val submission = uplinkSubmission(nodeId, text)
        val key = drafts.operationKey(submission)
        val after = lastPromptKey(held(nodeId)?.entries.orEmpty())
        drafts.saveDraft(sendingKey(nodeId), text)
        replaceDraft(nodeId, "")
        updateOutbox(nodeId) {
            if (inTerminal) it.copy(sending = true, error = "", panel = newPanel(nodeId, text))
            else it.copy(sending = true, error = "", pending = it.pending + PendingPrompt(key, text, PromptState.Sending, after, clock()))
        }
        work.launch {
            try {
                val state = client.sendUplinkPrompt(nodeId, text, key)
                drafts.saveDraft(sendingKey(nodeId), "")
                drafts.settleOperation(submission)
                updateOutbox(nodeId) { current ->
                    current.copy(sending = false, pending = current.pending.map {
                        if (it.key == key) it.copy(state = state, sentAt = clock()) else it
                    })
                }
                if (panel != null && !inTerminal) hidePanel(nodeId)
                if (reading.value.nodeId == nodeId) refresh()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                drafts.saveDraft(sendingKey(nodeId), "")
                replaceDraft(nodeId, joined(text, outbox(nodeId).draft))
                updateOutbox(nodeId) { current ->
                    current.copy(sending = false, error = friendlyError(e), pending = current.pending.filterNot { it.key == key })
                }
                if (holdsUnsentText(friendlyError(e))) updateOutbox(nodeId) { it.copy(panel = newPanel(nodeId, null).copy(warned = true)) }
                else if (inTerminal && panel == null) hidePanel(nodeId)
                if (e is ApiException && e.sessionRejected) onRejected()
            }
        }
    }

    private fun held(nodeId: Long) = reading.value.takeIf { it.nodeId == nodeId }?.uplink

    private fun newPanel(nodeId: Long, command: String?): TerminalPanel {
        val held = held(nodeId)
        val entries = held?.entries.orEmpty()
        val waiting = unsettledPrompts(outbox(nodeId).pending, entries, working = true, now = clock()).size
        return TerminalPanel(command, lastPromptKey(entries), anchored = held != null, waiting = waiting)
    }

    fun openPanel(nodeId: Long) = updateOutbox(nodeId) { it.copy(panel = newPanel(nodeId, null)) }

    fun hidePanel(nodeId: Long) = updateOutbox(nodeId) {
        it.copy(panel = null, error = if (it.error == PANEL_WARNING) "" else it.error)
    }

    suspend fun loadCommands(nodeId: Long) {
        val commands = try {
            backend()?.uplinkCommands(nodeId) ?: return
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            outbox(nodeId).commands ?: HarnessCommands()
        }
        updateOutbox(nodeId) { it.copy(commands = commands) }
    }

    suspend fun files(nodeId: Long, query: String): List<String> = try {
        backend()?.uplinkFiles(nodeId, query).orEmpty()
    } catch (e: CancellationException) {
        throw e
    } catch (e: Exception) {
        emptyList()
    }
}
