package dev.buildmesh.remote

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put

const val UPLINK_TURNS = 60
const val UPLINK_MAX_TURNS = 400

private const val OPEN_TAIL = 3
internal const val UPLINK_MAX_ENTRIES = 1_500
internal const val UNCONFIRMED_LINGERS_MS = 600_000L
internal const val SENT_LINGERS_MS = 30_000L

const val STOP_SEQUENCE = "\u001b"

enum class UplinkStepKind(val wire: String, val doing: String, val done: String) {
    Command("command", "Running", "Ran"),
    Edit("edit", "Editing", "Edited"),
    Read("read", "Reading", "Read"),
    Search("search", "Searching", "Searched"),
    Web("web", "Fetching", "Fetched"),
    Plan("plan", "Planning", "Planned"),
    Agent("agent", "Delegating", "Delegated"),
    Other("other", "Using", "Used"),
}

data class UplinkStep(val tool: String, val kind: UplinkStepKind, val target: String? = null, val diff: String? = null, val detail: String? = null)

sealed interface UplinkEntry {
    val key: String

    data class Prompt(override val key: String, val text: String) : UplinkEntry
    data class Reply(override val key: String, val text: String) : UplinkEntry
    data class Work(override val key: String, val steps: List<UplinkStep>) : UplinkEntry
}

data class UplinkMeta(
    val status: String,
    val observedAtMs: Long,
    val statusSinceMs: Long? = null,
    val revision: String = "",
    val hasEarlier: Boolean = false,
    val unavailable: String? = null,
    val sync: String = "following",
    val readOnly: String? = null,
) {
    val working get() = status == "running"
}

data class NodeUplink(val meta: UplinkMeta, val entries: List<UplinkEntry>, val since: String? = null, val unchanged: Boolean = false)

data class UplinkRequest(val revision: String?, val since: String?, val turns: Int)

data class HeldUplink(val meta: UplinkMeta, val entries: List<UplinkEntry>, val turns: Int)

private fun uplinkStep(body: JsonObject) = UplinkStep(
    tool = body.text("tool"),
    kind = UplinkStepKind.entries.firstOrNull { it.wire == body.text("kind") } ?: UplinkStepKind.Other,
    target = body.optionalText("target"),
    diff = body.optionalText("diff"),
    detail = body.optionalText("detail"),
)

private fun uplinkEntry(body: JsonObject): UplinkEntry? = when (body.text("type")) {
    "prompt" -> UplinkEntry.Prompt(body.text("key"), body.text("text"))
    "reply" -> UplinkEntry.Reply(body.text("key"), body.text("text"))
    "work" -> UplinkEntry.Work(body.text("key"), body.arrayAt("steps").map(::uplinkStep))
    else -> null
}

fun nodeUplink(response: JsonElement): NodeUplink {
    val body = response.obj()
    if (body["entries"] !is JsonArray) unexpectedResponse("conversation")
    return NodeUplink(
        meta = UplinkMeta(
            status = body.text("status"),
            observedAtMs = body.number("observed_at_ms"),
            statusSinceMs = body.optionalNumber("status_since_ms"),
            revision = body.text("revision"),
            hasEarlier = body.flag("has_earlier"),
            unavailable = body.optionalText("unavailable"),
            sync = body.text("sync"),
            readOnly = body.optionalText("read_only"),
        ),
        entries = body.arrayAt("entries").mapNotNull(::uplinkEntry),
        since = body.optionalText("since"),
        unchanged = body.flag("unchanged"),
    )
}

fun uplinkPromptBody(text: String, key: String): JsonObject = buildJsonObject { put("text", text); put("key", key) }

fun uplinkFiles(response: JsonElement): List<String> =
    (response as? JsonArray ?: unexpectedResponse("file")).mapNotNull { (it as? JsonPrimitive)?.contentOrNull }

fun hasUplink(node: JsonObject, providers: List<JsonObject>): Boolean =
    providerForNode(node, providers)?.objectAt("capabilities")?.text("structured_chat") in setOf("projected", "native")

fun uplinkRequest(held: HeldUplink?, turns: Int, whole: Boolean = false): UplinkRequest {
    if (held == null || whole || held.turns != turns || held.meta.revision.isEmpty()) return UplinkRequest(null, null, turns)
    val since = if (held.entries.size > OPEN_TAIL) held.entries[held.entries.size - OPEN_TAIL].key else null
    return UplinkRequest(held.meta.revision, since, turns)
}

private fun reuse(held: List<UplinkEntry>, next: List<UplinkEntry>): List<UplinkEntry> {
    val byKey = held.associateBy { it.key }
    return next.map { entry -> byKey[entry.key]?.takeIf { it == entry } ?: entry }
}

fun mergeUplink(held: HeldUplink?, next: NodeUplink, turns: Int): HeldUplink {
    val before = held?.entries.orEmpty()
    if (held != null && next.unchanged) return HeldUplink(next.meta.copy(hasEarlier = held.meta.hasEarlier), before, turns)
    if (held != null && next.meta.unavailable in setOf("shape_changed", "unreadable")) {
        return HeldUplink(next.meta.copy(revision = "", hasEarlier = held.meta.hasEarlier), before, turns)
    }
    if (held == null || next.since == null) return HeldUplink(next.meta, reuse(before, next.entries), turns)
    val at = before.indexOfLast { it.key == next.since }
    if (at < 0) return HeldUplink(next.meta.copy(revision = ""), reuse(before, next.entries), turns)
    val merged = before.take(at) + reuse(before.drop(at), next.entries)
    val kept = merged.takeLast(UPLINK_MAX_ENTRIES)
    return HeldUplink(next.meta.copy(hasEarlier = kept.size < merged.size || held.meta.hasEarlier), kept, turns)
}

enum class PromptState { Sending, Sent, Queued, Unconfirmed }

fun uplinkDelivery(response: JsonElement): PromptState = when (response.obj().text("delivery")) {
    "taken" -> PromptState.Sent
    "queued" -> PromptState.Queued
    else -> PromptState.Unconfirmed
}

data class PendingPrompt(val key: String, val text: String, val state: PromptState, val after: String?, val sentAt: Long)

fun lastPromptKey(entries: List<UplinkEntry>): String? = entries.lastOrNull { it is UplinkEntry.Prompt }?.key

fun unsettledPrompts(pending: List<PendingPrompt>, entries: List<UplinkEntry>, working: Boolean, now: Long): List<PendingPrompt> {
    var matched = -1
    return pending.filter { prompt ->
        if (prompt.state == PromptState.Sending) return@filter true
        val after = maxOf(matched, entries.indexOfLast { it.key == prompt.after })
        val recorded = (after + 1..entries.lastIndex).firstOrNull { entries[it] is UplinkEntry.Prompt }
        if (recorded != null) {
            matched = recorded
            return@filter false
        }
        working || now - prompt.sentAt < if (prompt.state == PromptState.Unconfirmed) UNCONFIRMED_LINGERS_MS else SENT_LINGERS_MS
    }
}

fun stepVerb(step: UplinkStep, doing: Boolean = false): String = if (doing) step.kind.doing else step.kind.done

fun stepTarget(step: UplinkStep): String? = when {
    step.kind != UplinkStepKind.Other -> step.target
    step.target.isNullOrEmpty() -> step.tool
    else -> "${step.tool} · ${step.target}"
}

fun stepLine(step: UplinkStep, doing: Boolean = false): String =
    listOfNotNull(stepVerb(step, doing), stepTarget(step)?.takeIf { it.isNotEmpty() }).joinToString(" ")

fun workSummary(steps: List<UplinkStep>): String {
    fun part(kind: UplinkStepKind, verb: String, one: String, files: Boolean = false): String? {
        val matching = steps.filter { it.kind == kind }
        val count = if (files) matching.distinctBy { it.target }.size else matching.size
        return if (count == 0) null else "$verb $count $one${if (count == 1) "" else "s"}"
    }
    return listOfNotNull(
        part(UplinkStepKind.Edit, "edited", "file", files = true),
        part(UplinkStepKind.Command, "ran", "command"),
        part(UplinkStepKind.Read, "read", "file", files = true),
        part(UplinkStepKind.Search, "searched", "time"),
        part(UplinkStepKind.Web, "fetched", "page"),
        part(UplinkStepKind.Agent, "started", "agent"),
        "updated the plan".takeIf { steps.any { it.kind == UplinkStepKind.Plan } },
        part(UplinkStepKind.Other, "used", "other tool"),
    ).joinToString(", ").replaceFirstChar { it.uppercaseChar() }
}

fun syncNotice(sync: String): String? = when (sync) {
    "following" -> null
    "behind" -> "Uplink is out of sync with the terminal. The agent is still working there."
    else -> "Uplink is out of sync with the terminal. It could not read this session."
}

const val QUEUED_NOTE = "Queued. The agent takes it after its current step."
const val UNCONFIRMED_NOTE = "Not confirmed. Check the terminal: the message may still be waiting to be sent there."

fun workingLine(meta: UplinkMeta, heldMs: Long): String {
    val since = meta.statusSinceMs ?: return "Working"
    return "Working · ${formatElapsed(meta.observedAtMs + maxOf(0L, heldMs) - since)}"
}

data class FileMention(val start: Int, val query: String)

private val MENTION = Regex("""(?:^|\s)@([^\s@]*)\z""")

fun fileMentionAt(text: String, caret: Int): FileMention? {
    val query = MENTION.find(text.take(caret))?.groupValues?.get(1) ?: return null
    return FileMention(caret - query.length - 1, query)
}

fun withAnswer(draft: String, answer: String, choices: List<String>): String {
    val typed = draft.trim()
    return if (typed.isEmpty() || typed == answer || typed in choices) answer else "${draft.trimEnd()}\n$answer"
}

fun insertAt(text: String, start: Int, end: Int, insert: String): Pair<String, Int> {
    val after = text.substring(end)
    val gap = if (after.firstOrNull()?.isWhitespace() == true) "" else " "
    val head = text.substring(0, start) + insert + gap
    return head + after to head.length + if (gap.isEmpty()) 1 else 0
}

enum class DiffLineKind { Added, Removed, Plain }

fun diffLineKind(line: String): DiffLineKind = when {
    line.startsWith("+++ ") || line.startsWith("--- ") -> DiffLineKind.Plain
    line.startsWith("+") -> DiffLineKind.Added
    line.startsWith("-") -> DiffLineKind.Removed
    else -> DiffLineKind.Plain
}

fun rowKeys(entries: List<UplinkEntry>): List<String> {
    val seen = mutableMapOf<String, Int>()
    return entries.map { entry ->
        val repeat = seen.merge(entry.key, 1, Int::plus)!! - 1
        if (repeat == 0) entry.key else "${entry.key}#$repeat"
    }
}
