package dev.buildmesh.remote

import java.net.URLDecoder
import java.nio.charset.StandardCharsets
import java.time.Instant
import java.time.LocalDate
import java.time.OffsetDateTime
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray

data class RoomPullRequest(
    val number: Long,
    val url: String,
    val title: String,
    val state: String,
    val draft: Boolean,
)

data class RoomCircuitRun(val runId: Long, val name: String, val state: String)

data class RoomMessage(
    val id: String,
    val author: String,
    val kind: String,
    val text: String,
    val at: Long,
    val nodeId: Long?,
    val recipient: String?,
    val recipientNodeId: Long?,
    val receipt: String?,
    val event: String?,
    val status: String?,
    val choices: List<String>,
    val requestKey: String?,
    val pr: RoomPullRequest?,
    val circuit: RoomCircuitRun?,
)

private fun JsonObject.optionalNumber(key: String): Long? = (this[key] as? JsonPrimitive)?.longOrNull

private fun JsonObject.optionalText(key: String): String? = (this[key] as? JsonPrimitive)?.contentOrNull

private fun JsonObject.stringList(key: String): List<String> =
    (this[key] as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull }.orEmpty()

fun readRoomMessages(response: JsonElement): List<RoomMessage> = response.objects().map { readRoomMessage(it) }

private fun readRoomMessage(obj: JsonObject): RoomMessage = RoomMessage(
    id = obj.text("id"),
    author = obj.text("author"),
    kind = obj.text("kind"),
    text = obj.text("text"),
    at = obj.number("at"),
    nodeId = obj.optionalNumber("nodeId"),
    recipient = obj.optionalText("recipient"),
    recipientNodeId = obj.optionalNumber("recipientNodeId"),
    receipt = obj.optionalText("receipt"),
    event = obj.optionalText("event"),
    status = obj.optionalText("status"),
    choices = obj.stringList("choices"),
    requestKey = obj.optionalText("requestKey"),
    pr = obj.objectAt("pr")?.let { pr ->
        RoomPullRequest(
            number = pr.number("number"),
            url = pr.text("url"),
            title = pr.text("title"),
            state = pr.text("state"),
            draft = pr.flag("draft"),
        )
    },
    circuit = obj.objectAt("circuit")?.let { run ->
        RoomCircuitRun(runId = run.number("runId"), name = run.text("name"), state = run.text("state"))
    },
)

data class RoomSendFailure(val target: String, val nodeId: Long?, val message: String)

data class RoomSendOutcome(val failures: List<RoomSendFailure>, val companionTask: JsonObject?)

fun readRoomSendOutcome(response: JsonElement): RoomSendOutcome {
    val obj = response.obj()
    val failures = (obj["failures"] as? JsonArray ?: unexpectedResponse("room send outcome")).map { element ->
        val failure = element.obj()
        RoomSendFailure(
            target = failure.text("target"),
            nodeId = failure.optionalNumber("nodeId"),
            message = failure.text("message"),
        )
    }
    return RoomSendOutcome(failures, obj.objectAt("companionTask"))
}

data class RoomRecipient(val kind: String, val nodeId: Long?)

fun roomSendBody(text: String, recipients: List<RoomRecipient>): JsonObject = buildJsonObject {
    put("text", text)
    putJsonArray("recipients") {
        recipients.forEach { recipient ->
            addJsonObject {
                put("kind", recipient.kind)
                recipient.nodeId?.let { put("nodeId", it) }
            }
        }
    }
}

fun companionRespondBody(revision: Long, approved: Boolean): JsonObject = buildJsonObject {
    put("revision", revision)
    put("approved", approved)
}

fun readMeshGitHubUrl(response: JsonElement): String? =
    response.obj().text("url").takeIf { it.isNotBlank() }

fun messageEvent(message: RoomMessage): String? {
    val event = message.event?.takeIf { it.isNotEmpty() }
    if (event != null) return event
    val id = message.id
    return when {
        id.startsWith("status/") -> if (id.endsWith("/awaiting_input")) "question" else "status"
        id.startsWith("transcript/") -> "transcript"
        id.startsWith("pr/") || id.startsWith("pr-merged/") || id.startsWith("pr-closed/") -> "pr"
        id.startsWith("circuit/") -> "circuit"
        else -> null
    }
}

fun isNewsworthy(message: RoomMessage): Boolean =
    message.kind != "user" && messageEvent(message) != "status"

fun unreadCount(messages: List<RoomMessage>, readAt: Long?): Int {
    if (readAt == null) return 0
    var count = 0
    for (message in messages) if (message.at > readAt && isNewsworthy(message)) count += 1
    return count
}

fun openPullRequests(messages: List<RoomMessage>): Map<Long, RoomPullRequest> {
    val open = linkedMapOf<Long, RoomPullRequest>()
    for (message in messages) {
        val pr = message.pr ?: continue
        if (messageEvent(message) != "pr") continue
        val nodeId = message.nodeId ?: continue
        if (pr.state == "open") open[nodeId] = pr
        else if (open[nodeId]?.number == pr.number) open.remove(nodeId)
    }
    return open
}

sealed interface ChatView {
    data object All : ChatView
    data object Attention : ChatView
    data object Prs : ChatView
    data object Companion : ChatView
    data class Node(val nodeId: Long) : ChatView
}

internal fun parseTimestamp(raw: String?): Long? {
    val value = raw?.takeIf { it.isNotBlank() } ?: return null
    return runCatching { Instant.parse(value).toEpochMilli() }.getOrNull()
        ?: runCatching { OffsetDateTime.parse(value).toInstant().toEpochMilli() }.getOrNull()
}

fun attentionMessages(
    messages: List<RoomMessage>,
    nodes: List<JsonObject>,
    openedAt: Long = 0L,
): List<RoomMessage> {
    val fallbackAt = openedAt.takeIf { it > 0 } ?: messages.maxOfOrNull { it.at } ?: 0L
    val current = mutableListOf<RoomMessage>()
    for (node in nodes) {
        if (node.text("status") != NEEDS_PERSON_STATUS) continue
        val request = nodeInputRequest(node) ?: continue
        val nodeId = node.number("id")
        var asked: RoomMessage? = null
        for (index in messages.indices.reversed()) {
            val message = messages[index]
            if (message.nodeId != nodeId || messageEvent(message) != "question") continue
            if (message.requestKey.isNullOrEmpty() || message.requestKey == request.key) asked = message
            break
        }
        current += asked ?: RoomMessage(
            id = "live-question/$nodeId/${request.key}",
            author = node.text("name"),
            kind = "node",
            text = request.message.ifEmpty { nodeLabel(node) },
            at = parseTimestamp(node.objectAt("lifecycle")?.text("timestamp")) ?: fallbackAt,
            nodeId = nodeId,
            recipient = null,
            recipientNodeId = null,
            receipt = null,
            event = "question",
            status = node.text("status"),
            choices = request.choices,
            requestKey = request.key,
            pr = null,
            circuit = null,
        )
    }
    return current.sortedBy { it.at }
}

fun openQuestionIds(messages: List<RoomMessage>, nodes: List<JsonObject>, openedAt: Long = 0L): Set<String> =
    attentionMessages(messages, nodes, openedAt).map { it.id }.toSet()

private fun companionMessages(messages: List<RoomMessage>): List<RoomMessage> =
    messages.filter { it.kind == "assistant" || (it.kind == "user" && it.recipient == "Companion") }

fun viewMessages(view: ChatView, messages: List<RoomMessage>, nodes: List<JsonObject>): List<RoomMessage> =
    viewMessages(view, messages, nodes, openedAt = 0L)

fun viewMessages(
    view: ChatView,
    messages: List<RoomMessage>,
    nodes: List<JsonObject>,
    openedAt: Long,
): List<RoomMessage> = when (view) {
    ChatView.All -> messages
    ChatView.Attention -> attentionMessages(messages, nodes, openedAt)
    ChatView.Prs -> messages.filter { messageEvent(it) == "pr" }
    ChatView.Companion -> companionMessages(messages)
    is ChatView.Node -> messages.filter { it.nodeId == view.nodeId || it.recipientNodeId == view.nodeId }
}

data class ChatCounts(val all: Int, val attention: Int, val prs: Int, val companion: Int, val unread: Int)

private fun countsOf(messages: List<RoomMessage>, nodes: List<JsonObject>, unread: Int): ChatCounts = ChatCounts(
    all = messages.size,
    attention = nodes.count { it.text("status") == NEEDS_PERSON_STATUS },
    prs = messages.count { messageEvent(it) == "pr" },
    companion = companionMessages(messages).size,
    unread = unread,
)

fun chatCounts(messages: List<RoomMessage>, nodes: List<JsonObject>): ChatCounts =
    countsOf(messages, nodes, unread = messages.count(::isNewsworthy))

fun chatCounts(messages: List<RoomMessage>, nodes: List<JsonObject>, readAt: Long?): ChatCounts =
    countsOf(messages, nodes, unread = unreadCount(messages, readAt))

private const val GROUP_WINDOW_MS = 5 * 60_000L
private const val ACTIVITY_FOLD = 4

private fun localDay(at: Long): LocalDate =
    Instant.ofEpochMilli(at).atZone(ZoneId.systemDefault()).toLocalDate()

private fun dayLabel(at: Long): String =
    DateTimeFormatter.ofPattern("EEE, MMM d, yyyy", Locale.getDefault())
        .format(Instant.ofEpochMilli(at).atZone(ZoneId.systemDefault()))

sealed interface RoomRow {
    val foldable: Boolean
    val foldedText: String?

    data class DayDivider(val at: Long, val label: String) : RoomRow {
        override val foldable: Boolean get() = false
        override val foldedText: String? get() = null
    }

    data class UnreadDivider(val at: Long) : RoomRow {
        override val foldable: Boolean get() = false
        override val foldedText: String? get() = null
    }

    data class Message(val message: RoomMessage, val grouped: Boolean) : RoomRow {
        override val foldable: Boolean get() = true
        override val foldedText: String get() = message.text
    }

    data class Question(
        val message: RoomMessage,
        val question: String,
        val choices: List<String>,
        val open: Boolean,
        val label: String,
        val requestMode: String?,
    ) : RoomRow {
        override val foldable: Boolean get() = true
        override val foldedText: String get() = question
    }

    data class PullRequest(val message: RoomMessage, val pr: RoomPullRequest, val chip: String) : RoomRow {
        override val foldable: Boolean get() = false
        override val foldedText: String? get() = null
    }

    data class Activity(
        val message: RoomMessage,
        val circuit: RoomCircuitRun?,
        val status: String,
        val author: String,
        val line: String,
    ) : RoomRow {
        override val foldable: Boolean get() = false
        override val foldedText: String? get() = null
    }

    data class ActivityFold(
        val rows: List<RoomMessage>,
        override val foldedText: String,
        val lastAt: Long,
    ) : RoomRow {
        override val foldable: Boolean get() = true
    }
}

private enum class RowKind { Activity, Pr, Question, Message }

private fun rowKind(message: RoomMessage): RowKind {
    val event = messageEvent(message)
    return when {
        event == "status" || event == "circuit" -> RowKind.Activity
        event == "pr" && message.pr != null -> RowKind.Pr
        event == "question" -> RowKind.Question
        else -> RowKind.Message
    }
}

private data class PreparedRow(
    val message: RoomMessage,
    val kind: RowKind,
    val newDay: Boolean,
    val unreadStart: Boolean,
    val grouped: Boolean,
)

fun activityStatus(message: RoomMessage): String {
    val circuit = message.circuit
    if (circuit != null) {
        return when (circuit.state) {
            "completed" -> "ready"
            "failed" -> "error"
            else -> "idle"
        }
    }
    val raw = message.status?.takeIf { it.isNotEmpty() } ?: message.id.substringAfterLast('/')
    return if (MeshStatusTable.find(raw) != null) raw else "idle"
}

private fun activityRow(message: RoomMessage): RoomRow.Activity {
    val circuit = message.circuit
    val line = if (circuit != null) "Run #${circuit.runId} ${circuit.state} · ${circuit.name}"
        else message.text.substringBefore('\n')
    return RoomRow.Activity(
        message = message,
        circuit = circuit,
        status = activityStatus(message),
        author = if (circuit != null) "Circuits" else message.author,
        line = line,
    )
}

private fun activityFoldLabel(rows: List<RoomMessage>): String {
    val names = rows.map { if (it.circuit != null) "Circuits" else it.author }.distinct()
    val shown = names.take(3).joinToString(", ")
    val more = if (names.size > 3) " and ${names.size - 3} more" else ""
    return "${rows.size} status updates · $shown$more"
}

private fun pullRequestRow(message: RoomMessage): RoomRow.PullRequest {
    val pr = message.pr ?: unexpectedResponse("room pull request")
    val chip = when {
        pr.state == "merged" -> "Merged"
        pr.state == "closed" -> "Closed"
        pr.draft -> "Draft"
        else -> "Open"
    }
    return RoomRow.PullRequest(message, pr, chip)
}

private fun questionRow(
    message: RoomMessage,
    openQuestions: Set<String>,
    nodeById: Map<Long, JsonObject>,
): RoomRow.Question {
    val lines = message.text.split('\n')
    val choices = if (message.choices.isNotEmpty()) message.choices
        else lines.filter { it.startsWith("- ") }.map { it.removePrefix("- ") }
    val offered = choices.map { "- $it" }.toSet()
    val question = lines.filter { it !in offered }.joinToString("\n")
    val node = message.nodeId?.let { nodeById[it] }
    val open = message.id in openQuestions && node != null
    val request = if (open) node?.let { nodeInputRequest(it) } else null
    val label = when {
        !open -> "asked"
        request?.mode == "permission" || request?.mode == "confirmation" -> "needs permission"
        request?.mode == "question" -> "needs an answer"
        else -> "needs you"
    }
    return RoomRow.Question(
        message = message,
        question = question,
        choices = choices.distinct(),
        open = open,
        label = label,
        requestMode = request?.mode,
    )
}

fun roomRows(messages: List<RoomMessage>, unreadSince: Long?, unreadUntil: Long?, now: Long): List<RoomRow> =
    roomRows(messages, emptyList(), unreadSince, unreadUntil, now)

fun roomRows(
    messages: List<RoomMessage>,
    nodes: List<JsonObject>,
    unreadSince: Long?,
    unreadUntil: Long?,
    now: Long,
): List<RoomRow> {
    val prepared = mutableListOf<PreparedRow>()
    var unreadShown = false
    for (index in messages.indices) {
        val message = messages[index]
        val previous = messages.getOrNull(index - 1)
        val newDay = previous == null || localDay(message.at) != localDay(previous.at)
        val unreadStart = !unreadShown && unreadSince != null && message.at > unreadSince &&
            (unreadUntil == null || message.at <= unreadUntil) && message.kind != "user"
        if (unreadStart) unreadShown = true
        val kind = rowKind(message)
        val grouped = previous != null && kind == RowKind.Message && !newDay && !unreadStart &&
            rowKind(previous) == RowKind.Message && previous.kind == message.kind &&
            previous.nodeId == message.nodeId && previous.author == message.author &&
            previous.recipient == message.recipient && message.at - previous.at < GROUP_WINDOW_MS
        prepared += PreparedRow(message, kind, newDay, unreadStart, grouped)
    }
    val openQuestions = if (nodes.isEmpty()) emptySet() else openQuestionIds(messages, nodes)
    val nodeById = nodes.associateBy { it.number("id") }
    val rows = mutableListOf<RoomRow>()
    var index = 0
    while (index < prepared.size) {
        val row = prepared[index]
        val message = row.message
        if (row.newDay) rows += RoomRow.DayDivider(message.at, dayLabel(message.at))
        if (row.unreadStart) rows += RoomRow.UnreadDivider(message.at)
        var end = index
        if (row.kind == RowKind.Activity) {
            while (end + 1 < prepared.size && prepared[end + 1].kind == RowKind.Activity &&
                !prepared[end + 1].newDay && !prepared[end + 1].unreadStart) end += 1
        }
        if (row.kind == RowKind.Activity && end - index + 1 >= ACTIVITY_FOLD) {
            val group = prepared.subList(index, end + 1).map { it.message }
            rows += RoomRow.ActivityFold(group, activityFoldLabel(group), group.last().at)
            index = end + 1
            continue
        }
        rows += when (row.kind) {
            RowKind.Activity -> activityRow(message)
            RowKind.Pr -> pullRequestRow(message)
            RowKind.Question -> questionRow(message, openQuestions, nodeById)
            RowKind.Message -> RoomRow.Message(message, row.grouped)
        }
        index += 1
    }
    return rows
}

private val ROSTER_RANK = mapOf(
    "awaiting_input" to 0,
    "error" to 1,
    "lost" to 1,
    "running" to 2,
    "spawning" to 2,
    "pending" to 2,
)

fun sortRoster(nodes: List<JsonObject>): List<JsonObject> = nodes.sortedWith(
    compareBy<JsonObject>(
        { ROSTER_RANK[it.text("status")] ?: 3 },
        { it.number("position") },
        { it.number("id") },
    ),
)

fun rosterLine(node: JsonObject, latest: RoomMessage?): String {
    val request = nodeInputRequest(node)
    if (request != null && request.message.isNotEmpty()) return request.message
    val latestMessage = latest ?: return nodeLabel(node)
    val firstLine = latestMessage.text.split('\n').firstOrNull { it.trim().isNotEmpty() }?.trim()
    if (firstLine != null && messageEvent(latestMessage) != "status") {
        return firstLine.replace(Regex("^#+\\s*"), "").replace(Regex("[*_`]"), "")
    }
    return nodeLabel(node)
}

data class NodeActivity(val latest: Map<Long, RoomMessage>, val lastAt: Map<Long, Long>)

fun nodeActivity(messages: List<RoomMessage>): NodeActivity {
    val latest = linkedMapOf<Long, RoomMessage>()
    val lastAt = linkedMapOf<Long, Long>()
    for (message in messages) {
        val nodeId = message.nodeId ?: continue
        if (message.kind != "node") continue
        lastAt[nodeId] = message.at
        val event = messageEvent(message)
        if (event == "status" || event == "pr") continue
        latest[nodeId] = message
    }
    return NodeActivity(latest, lastAt)
}

data class CircuitTally(val completed: Int, val failed: Int, val cancelled: Int)

data class ChatDigest(
    val since: Long,
    val merged: List<RoomMessage>,
    val opened: List<RoomMessage>,
    val questions: List<RoomMessage>,
    val finished: List<RoomMessage>,
    val failed: List<RoomMessage>,
    val circuits: CircuitTally,
    val updates: Int,
    val empty: Boolean,
)

private val FINISHED_STATUSES = setOf("completed", "ready")
private val FAILED_STATUSES = setOf("error", "lost")

private fun latestPerNode(messages: List<RoomMessage>): List<RoomMessage> {
    val latest = linkedMapOf<String, RoomMessage>()
    for (message in messages) {
        val key = message.nodeId?.let { "node:$it" } ?: "author:${message.author}"
        latest[key] = message
    }
    return latest.values.sortedByDescending { it.at }
}

fun buildDigest(messages: List<RoomMessage>, since: Long, until: Long = Long.MAX_VALUE): ChatDigest {
    val merged = linkedMapOf<Long, RoomMessage>()
    val opened = linkedMapOf<Long, RoomMessage>()
    val settled = mutableSetOf<Long>()
    val questions = mutableListOf<RoomMessage>()
    val finished = mutableListOf<RoomMessage>()
    val failed = mutableListOf<RoomMessage>()
    var completedRuns = 0
    var failedRuns = 0
    var cancelledRuns = 0
    var updates = 0
    for (message in messages) {
        val event = messageEvent(message)
        val pr = message.pr
        if (event == "pr" && pr != null && pr.state != "open") settled += pr.number
        if (message.at <= since || message.at > until) continue
        if (event == "pr" && pr != null) {
            if (pr.state == "merged") merged[pr.number] = message
            else if (pr.state == "open") opened[pr.number] = message
        } else if (event == "question") {
            questions += message
        } else if (event == "status") {
            val status = message.status
            if (status != null && status in FINISHED_STATUSES) finished += message
            else if (status != null && status in FAILED_STATUSES) failed += message
        } else if (event == "circuit" && message.circuit != null) {
            when (message.circuit.state) {
                "completed" -> completedRuns += 1
                "failed" -> failedRuns += 1
                "cancelled" -> cancelledRuns += 1
            }
        } else if (message.kind == "node" || message.kind == "assistant") {
            updates += 1
        }
    }
    val mergedList = merged.values.sortedByDescending { it.at }
    val openedList = opened.values
        .filter { entry -> entry.pr != null && entry.pr.number !in settled }
        .sortedByDescending { it.at }
    val resolvedQuestions = latestPerNode(questions)
    val resolvedFinished = latestPerNode(finished)
    val resolvedFailed = latestPerNode(failed)
    val circuits = CircuitTally(completedRuns, failedRuns, cancelledRuns)
    val circuitRuns = completedRuns + failedRuns + cancelledRuns
    val empty = mergedList.isEmpty() && openedList.isEmpty() && resolvedQuestions.isEmpty() &&
        resolvedFinished.isEmpty() && resolvedFailed.isEmpty() && circuitRuns == 0 && updates == 0
    return ChatDigest(
        since = since,
        merged = mergedList,
        opened = openedList,
        questions = resolvedQuestions,
        finished = resolvedFinished,
        failed = resolvedFailed,
        circuits = circuits,
        updates = updates,
        empty = empty,
    )
}

fun describeSpan(ms: Long): String {
    val minutes = maxOf(1L, Math.round(ms / 60_000.0))
    if (minutes < 60) return "$minutes ${if (minutes == 1L) "minute" else "minutes"}"
    val hours = Math.round(minutes / 60.0)
    if (hours < 48) return "$hours ${if (hours == 1L) "hour" else "hours"}"
    val days = Math.round(hours / 24.0)
    return "$days days"
}

fun startOfDay(now: Long): Long =
    Instant.ofEpochMilli(now).atZone(ZoneId.systemDefault()).toLocalDate()
        .atStartOfDay(ZoneId.systemDefault()).toInstant().toEpochMilli()

fun shortAge(at: Long, now: Long): String {
    val seconds = maxOf(0L, Math.round((now - at) / 1000.0))
    if (seconds < 60) return "now"
    val minutes = seconds / 60
    if (minutes < 60) return "${minutes}m"
    val hours = minutes / 60
    if (hours < 24) return "${hours}h"
    return "${hours / 24}d"
}

enum class DigestRange { Away, Hour, Today, Day }

data class DigestRangeOption(val range: DigestRange, val label: String, val since: Long)

private const val HOUR_MS = 60 * 60_000L

fun digestRangeOptions(now: Long, readAt: Long?): List<DigestRangeOption> {
    val options = mutableListOf<DigestRangeOption>()
    if (readAt != null) options += DigestRangeOption(DigestRange.Away, "Since you left", readAt)
    options += DigestRangeOption(DigestRange.Hour, "Last hour", now - HOUR_MS)
    options += DigestRangeOption(DigestRange.Today, "Today", startOfDay(now))
    options += DigestRangeOption(DigestRange.Day, "Last 24 hours", now - 24 * HOUR_MS)
    return options
}

data class MentionTarget(
    val id: String,
    val kind: String,
    val nodeId: Long?,
    val name: String,
    val status: String,
)

val COMPANION_MENTION_TARGET = MentionTarget(
    id = "assistant",
    kind = "assistant",
    nodeId = null,
    name = "Companion",
    status = "",
)

fun buildMentionTargets(nodes: List<JsonObject>): List<MentionTarget> =
    listOf(COMPANION_MENTION_TARGET) + nodes
        .filter { it.text("provider") != "terminal" }
        .map { node ->
            val id = node.number("id")
            MentionTarget(
                id = id.toString(),
                kind = "node",
                nodeId = id,
                name = node.text("name"),
                status = node.text("status"),
            )
        }

data class MentionTrigger(val start: Int, val end: Int, val query: String)

fun findMentionTrigger(text: String, caret: Int): MentionTrigger? {
    val end = maxOf(0, minOf(caret, text.length))
    val before = text.substring(0, end)
    val at = before.lastIndexOf('@')
    if (at == -1) return null
    if (at > 0 && !before[at - 1].isWhitespace()) return null
    val query = before.substring(at + 1)
    if (query.contains('\n') || query.contains('\r')) return null
    return MentionTrigger(at, end, query)
}

private data class RankedTarget(val target: MentionTarget, val order: Int, val rank: Int)

fun filterMentionTargets(targets: List<MentionTarget>, query: String): List<MentionTarget> {
    if (query.isEmpty()) return targets
    val q = query.lowercase()
    return targets.mapIndexedNotNull { order, target ->
        val name = target.name.lowercase()
        if (!name.contains(q)) return@mapIndexedNotNull null
        var rank = 2
        if (name.startsWith(q)) {
            rank = 0
        } else {
            var pos = name.indexOf(q)
            while (pos != -1) {
                if (pos > 0 && name[pos - 1] in "-_/ ") {
                    rank = 1
                    break
                }
                pos = name.indexOf(q, pos + 1)
            }
        }
        RankedTarget(target, order, rank)
    }.sortedWith(compareBy({ it.rank }, { it.order })).map { it.target }
}

fun insertMention(text: String, trigger: MentionTrigger, target: MentionTarget): Pair<String, Int> {
    val insertion = "@${target.name}${if (text.drop(trigger.end).startsWith(" ")) "" else " "}"
    val nextText = text.take(trigger.start) + insertion + text.drop(trigger.end)
    return nextText to (trigger.start + 1 + target.name.length + 1)
}

private data class MentionSpan(val start: Int, val end: Int, val target: MentionTarget)

private fun isMentionStart(text: String, index: Int): Boolean =
    index == 0 || text[index - 1].isWhitespace()

private fun isMentionBoundary(text: String, endIndex: Int): Boolean {
    if (endIndex >= text.length) return true
    val ch = text[endIndex]
    return ch.isWhitespace() || ch in ",:;.!?)}]"
}

private fun scanMentionSpans(text: String, targets: List<MentionTarget>): List<MentionSpan> {
    val candidates = targets.sortedByDescending { it.name.length }
    val spans = mutableListOf<MentionSpan>()
    var index = 0
    while (index < text.length) {
        if (text[index] == '@' && isMentionStart(text, index)) {
            var matched = false
            for (candidate in candidates) {
                val end = index + 1 + candidate.name.length
                if (end <= text.length &&
                    text.substring(index + 1, end).lowercase() == candidate.name.lowercase() &&
                    isMentionBoundary(text, end)
                ) {
                    spans += MentionSpan(index, end, candidate)
                    index = end
                    matched = true
                    break
                }
            }
            if (matched) continue
        }
        index += 1
    }
    return spans
}

private fun skipLeadingSpans(text: String, spans: List<MentionSpan>): Int {
    var pos = 0
    while (pos < text.length && text[pos].isWhitespace()) pos += 1
    while (true) {
        val span = spans.firstOrNull { it.start == pos } ?: return pos
        pos = span.end
        if (pos < text.length && text[pos] in ",:;" &&
            (pos + 1 >= text.length || text[pos + 1].isWhitespace())
        ) pos += 1
        while (pos < text.length && text[pos].isWhitespace()) pos += 1
    }
}

data class ResolvedTargets(val tagged: List<MentionTarget>, val recipients: List<MentionTarget>, val body: String)

fun resolveMessageTargets(
    text: String,
    targets: List<MentionTarget>,
    fallback: MentionTarget = COMPANION_MENTION_TARGET,
): ResolvedTargets {
    val spans = scanMentionSpans(text, targets)
    val tagged = mutableListOf<MentionTarget>()
    for (span in spans) {
        if (tagged.none { it.id == span.target.id }) tagged += span.target
    }
    val recipients = if (tagged.isNotEmpty()) tagged.toList() else listOf(fallback)
    val pos = skipLeadingSpans(text, spans)
    return ResolvedTargets(tagged, recipients, text.substring(pos).trim())
}

fun prependMention(draft: String, target: MentionTarget, targets: List<MentionTarget>): String {
    if (resolveMessageTargets(draft, targets).tagged.any { it.id == target.id }) return draft
    if (draft.trim().isEmpty()) return "@${target.name} "
    val spans = scanMentionSpans(draft, targets)
    val pos = skipLeadingSpans(draft, spans)
    val remainder = draft.substring(pos)
    val prefix = draft.substring(0, pos)
    val separator = if (prefix.isNotEmpty() && !prefix.last().isWhitespace()) " " else ""
    val tail = if (remainder.trim().isNotEmpty()) " $remainder" else " "
    return "$prefix$separator@${target.name}$tail"
}

private val CODE_EXTENSIONS = setOf(
    "ts", "tsx", "js", "jsx", "mjs", "cjs", "json", "md", "mdx", "rs", "toml", "yaml", "yml", "css", "scss", "html",
    "py", "go", "java", "kt", "kts", "swift", "c", "h", "cpp", "hpp", "cs", "rb", "php", "sh", "ps1", "sql", "txt",
    "lock", "xml", "svg", "png", "jpg", "jpeg", "gif", "webp", "log", "env", "ini", "cfg", "gradle", "vue", "svelte",
)

private val PATH_SHAPE = Regex("""^(?:~/|\.{1,2}/|/|[A-Za-z]:[\\/])?[\w@.+-]+(?:[\\/][\w@.+\[\]()-]+)*$""")
private val LINE_SUFFIX = Regex(""":(\d+)(?::\d+)?$""")

fun filePathFromCode(code: String): String? {
    val text = code.trim()
    if (text.isEmpty() || text.length > 260 || text.any { it.isWhitespace() }) return null
    val path = text.replace(LINE_SUFFIX, "")
    if (!PATH_SHAPE.matches(path)) return null
    val name = path.split(Regex("""[\\/]""")).lastOrNull().orEmpty()
    val dot = name.lastIndexOf('.')
    val extension = if (dot > 0) name.substring(dot + 1).lowercase() else ""
    if (extension !in CODE_EXTENSIONS) return null
    return path
}

fun isAbsolutePath(path: String): Boolean =
    path.startsWith("/") || path.startsWith("~/") ||
        Regex("""^[A-Za-z]:[\\/]""").containsMatchIn(path) || path.startsWith("\\\\")

private fun comparable(path: String): String =
    path.replace('\\', '/').replace(Regex("""/+$"""), "").lowercase()

fun resolveChatPath(path: String, basePath: String?): String? {
    if (basePath.isNullOrEmpty() || Regex("""^(?://|\\\\|~)""").containsMatchIn(path)) return null
    if (path.split(Regex("""[\\/]""")).contains("..")) return null
    if (isAbsolutePath(path)) {
        return if (comparable(path).startsWith("${comparable(basePath)}/")) path else null
    }
    val separator = if (basePath.contains('\\') && !basePath.contains('/')) "\\" else "/"
    val relative = path.replace(Regex("""^\.[\\/]"""), "")
    return "${basePath.replace(Regex("""[\\/]+$"""), "")}$separator$relative"
}

fun filePathFromLink(href: String): String? {
    val decoded = runCatching {
        URLDecoder.decode(href.replace("+", "%2B"), StandardCharsets.UTF_8.name())
    }.getOrNull() ?: return null
    return filePathFromCode(decoded)
}

fun isWebUrl(href: String): Boolean =
    Regex("""^(https?:|mailto:)""", RegexOption.IGNORE_CASE).containsMatchIn(href)

data class IssueReference(val start: Int, val end: Int, val number: Long)

private val ISSUE_REFERENCE = Regex("""(^|[\s(\[{,;:])#(\d{1,7})(?![\w-])""")

fun findIssueReferences(text: String): List<IssueReference> {
    val spans = mutableListOf<IssueReference>()
    for (match in ISSUE_REFERENCE.findAll(text)) {
        val prefix = match.groups[1]?.value?.length ?: 0
        val digits = match.groups[2]?.value ?: continue
        val start = match.range.first + prefix
        spans += IssueReference(start, start + 1 + digits.length, digits.toLong())
    }
    return spans
}

sealed interface ChatInline {
    data class Text(val text: String) : ChatInline

    data class Code(val code: String, val filePath: String?, val resolvedPath: String?) : ChatInline

    data class Strong(val children: List<ChatInline>) : ChatInline

    data class Emphasis(val children: List<ChatInline>) : ChatInline

    data class Link(
        val href: String,
        val children: List<ChatInline>,
        val filePath: String?,
        val resolvedPath: String?,
        val web: Boolean,
    ) : ChatInline

    data class IssueRef(val text: String, val number: Long) : ChatInline
}

sealed interface ChatBlock {
    data class Paragraph(val inlines: List<ChatInline>) : ChatBlock
    data class Heading(val level: Int, val inlines: List<ChatInline>) : ChatBlock
    data class BulletItem(val inlines: List<ChatInline>) : ChatBlock
    data class OrderedItem(val number: Int, val inlines: List<ChatInline>) : ChatBlock
    data class BlockQuote(val blocks: List<ChatBlock>) : ChatBlock
    data class CodeBlock(val language: String?, val code: String) : ChatBlock
    data object Rule : ChatBlock
}

private val FENCE = Regex("""^ {0,3}(`{3,}|~{3,})(.*)$""")
private val ATX_HEADING = Regex("""^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$""")
private val RULE = Regex("""^ {0,3}(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$""")
private val BULLET = Regex("""^ {0,3}[-+*]\s+(.*)$""")
private val ORDERED = Regex("""^ {0,3}(\d{1,9})[.)]\s+(.*)$""")
private val BLOCKQUOTE = Regex("""^ {0,3}> ?(.*)$""")
private val SETEXT = Regex("""^ {0,3}(=+|-+)\s*$""")
private const val ESCAPABLE = "\\`*_{}[]()#+-.!>~"

fun parseChatBlocks(text: String): List<ChatBlock> = parseChatBlocks(text, basePath = null)

fun parseChatBlocks(text: String, basePath: String?): List<ChatBlock> =
    parseBlockLines(text.replace("\r\n", "\n").replace('\r', '\n').split('\n'), basePath)

private fun isClosingFence(line: String, fenceChar: Char, fenceLength: Int): Boolean {
    val trimmed = line.trimStart(' ')
    if (line.length - trimmed.length > 3) return false
    var count = 0
    while (count < trimmed.length && trimmed[count] == fenceChar) count++
    return count >= fenceLength && trimmed.substring(count).isBlank()
}

private fun startsBlock(line: String): Boolean =
    FENCE.matchEntire(line) != null || ATX_HEADING.matchEntire(line) != null || RULE.matches(line) ||
        BLOCKQUOTE.matchEntire(line) != null || BULLET.matchEntire(line) != null || ORDERED.matchEntire(line) != null

private fun listItemContent(first: String, lines: List<String>, start: Int): Pair<String, Int> {
    var index = start
    val parts = mutableListOf(first)
    while (index < lines.size) {
        val candidate = lines[index]
        if (candidate.isBlank() || startsBlock(candidate)) break
        if (!candidate.startsWith("  ") && !candidate.startsWith("\t")) break
        parts += candidate.trim()
        index += 1
    }
    return parts.joinToString("\n") to index
}

private fun skipBlankLines(lines: List<String>, start: Int): Int {
    var index = start
    while (index < lines.size && lines[index].isBlank()) index += 1
    return index
}

private fun parseBlockLines(lines: List<String>, basePath: String?): List<ChatBlock> {
    val blocks = mutableListOf<ChatBlock>()
    var index = 0
    while (index < lines.size) {
        val line = lines[index]
        if (line.isBlank()) {
            index += 1
            continue
        }
        val fence = FENCE.matchEntire(line)
        if (fence != null) {
            val marker = fence.groupValues[1]
            val fenceChar = marker[0]
            val fenceLength = marker.length
            val info = fence.groupValues[2].trim()
            val language = info.split(Regex("""\s+""")).firstOrNull()?.takeIf { it.isNotEmpty() }
            index += 1
            val content = mutableListOf<String>()
            while (index < lines.size && !isClosingFence(lines[index], fenceChar, fenceLength)) {
                content += lines[index]
                index += 1
            }
            if (index < lines.size) index += 1
            blocks += ChatBlock.CodeBlock(language, content.joinToString("\n"))
            continue
        }
        val heading = ATX_HEADING.matchEntire(line)
        if (heading != null) {
            val level = heading.groupValues[1].length
            val content = heading.groupValues[2].trim()
            blocks += ChatBlock.Heading(level, parseInlines(content, basePath, allowRefs = true))
            index += 1
            continue
        }
        if (RULE.matches(line)) {
            blocks += ChatBlock.Rule
            index += 1
            continue
        }
        val quote = BLOCKQUOTE.matchEntire(line)
        if (quote != null) {
            val quoted = mutableListOf<String>()
            while (index < lines.size) {
                val match = BLOCKQUOTE.matchEntire(lines[index]) ?: break
                quoted += match.groupValues[1]
                index += 1
            }
            blocks += ChatBlock.BlockQuote(parseBlockLines(quoted, basePath))
            continue
        }
        if (BULLET.matchEntire(line) != null) {
            while (index < lines.size) {
                val match = BULLET.matchEntire(lines[index]) ?: break
                val (content, next) = listItemContent(match.groupValues[1], lines, index + 1)
                blocks += ChatBlock.BulletItem(parseInlines(content, basePath, allowRefs = true))
                index = next
                val nextLine = skipBlankLines(lines, index)
                if (nextLine < lines.size && BULLET.matchEntire(lines[nextLine]) != null) index = nextLine
                else break
            }
            continue
        }
        val ordered = ORDERED.matchEntire(line)
        if (ordered != null) {
            val startNumber = ordered.groupValues[1].toIntOrNull() ?: 1
            var offset = 0
            while (index < lines.size) {
                val match = ORDERED.matchEntire(lines[index]) ?: break
                val (content, next) = listItemContent(match.groupValues[2], lines, index + 1)
                blocks += ChatBlock.OrderedItem(startNumber + offset, parseInlines(content, basePath, allowRefs = true))
                offset += 1
                index = next
                val nextLine = skipBlankLines(lines, index)
                if (nextLine < lines.size && ORDERED.matchEntire(lines[nextLine]) != null) index = nextLine
                else break
            }
            continue
        }
        if (line.startsWith("    ") || line.startsWith("\t")) {
            val content = mutableListOf<String>()
            while (index < lines.size) {
                val candidate = lines[index]
                if (candidate.isBlank()) {
                    content += ""
                    index += 1
                    continue
                }
                if (candidate.startsWith("    ")) content += candidate.substring(4)
                else if (candidate.startsWith("\t")) content += candidate.substring(1)
                else break
                index += 1
            }
            while (content.isNotEmpty() && content.last().isEmpty()) content.removeAt(content.size - 1)
            blocks += ChatBlock.CodeBlock(null, content.joinToString("\n"))
            continue
        }
        val paragraphLines = mutableListOf<String>()
        while (index < lines.size && lines[index].isNotBlank()) {
            val current = lines[index]
            if (paragraphLines.isNotEmpty()) {
                val setext = SETEXT.matchEntire(current)
                if (setext != null) {
                    val level = if (setext.groupValues[1].startsWith("=")) 1 else 2
                    blocks += ChatBlock.Heading(level, parseInlines(paragraphLines.joinToString("\n"), basePath, allowRefs = true))
                    paragraphLines.clear()
                    index += 1
                    break
                }
                if (startsBlock(current)) break
            }
            paragraphLines += current.trim()
            index += 1
        }
        if (paragraphLines.isNotEmpty()) {
            blocks += ChatBlock.Paragraph(parseInlines(paragraphLines.joinToString("\n"), basePath, allowRefs = true))
        }
    }
    return blocks
}

private val URL_AUTOLINK = Regex("""https?://[^\s<>"`']+""", RegexOption.IGNORE_CASE)

private fun urlEnd(raw: String, start: Int, rawEnd: Int): Int {
    var end = rawEnd
    while (end > start && raw[end - 1] in ".,;:!?") end -= 1
    while (end > start && raw[end - 1] == ')') {
        val piece = raw.substring(start, end)
        if (piece.count { it == ')' } > piece.count { it == '(' }) end -= 1 else break
    }
    return end
}

private data class InlineSpan(val start: Int, val end: Int, val inline: ChatInline)

private fun appendText(raw: String, out: MutableList<ChatInline>, allowRefs: Boolean) {
    if (raw.isEmpty()) return
    if (!allowRefs) {
        out += ChatInline.Text(raw)
        return
    }
    val spans = mutableListOf<InlineSpan>()
    for (ref in findIssueReferences(raw)) {
        spans += InlineSpan(ref.start, ref.end, ChatInline.IssueRef(raw.substring(ref.start, ref.end), ref.number))
    }
    for (match in URL_AUTOLINK.findAll(raw)) {
        val start = match.range.first
        val end = urlEnd(raw, start, match.range.last + 1)
        if (end > start) {
            val href = raw.substring(start, end)
            spans += InlineSpan(start, end, ChatInline.Link(href, listOf(ChatInline.Text(href)), null, null, true))
        }
    }
    spans.sortBy { it.start }
    var cursor = 0
    for (span in spans) {
        if (span.start < cursor) continue
        if (span.start > cursor) out += ChatInline.Text(raw.substring(cursor, span.start))
        out += span.inline
        cursor = span.end
    }
    if (cursor < raw.length) out += ChatInline.Text(raw.substring(cursor))
}

private fun findBacktickClose(text: String, from: Int, runLength: Int): Int {
    var index = from
    while (index < text.length) {
        if (text[index] != '`') {
            index += 1
            continue
        }
        var length = 1
        while (index + length < text.length && text[index + length] == '`') length += 1
        if (length == runLength) return index
        index += length
    }
    return -1
}

private fun stripCodePadding(raw: String): String {
    val value = raw.replace('\n', ' ')
    if (value.length >= 2 && value.startsWith(" ") && value.endsWith(" ") && value.any { it != ' ' }) {
        return value.substring(1, value.length - 1)
    }
    return value
}

private fun canOpenEmphasis(text: String, index: Int, ch: Char): Boolean {
    val next = text.getOrNull(index + 1) ?: return false
    if (next.isWhitespace()) return false
    if (ch == '_') {
        val previous = text.getOrNull(index - 1)
        if (previous != null && previous.isLetterOrDigit()) return false
    }
    return true
}

private fun findEmphasisClose(text: String, contentStart: Int, ch: Char): Int {
    var index = contentStart + 1
    while (index < text.length) {
        if (text[index] == '\\') {
            index += 2
            continue
        }
        if (text[index] == ch) {
            val previous = text[index - 1]
            if (!previous.isWhitespace()) {
                val next = text.getOrNull(index + 1)
                if (ch != '_' || next == null || !next.isLetterOrDigit()) return index
            }
        }
        index += 1
    }
    return -1
}

private fun findDelimiterClose(text: String, contentStart: Int, marker: String, ch: Char): Int {
    var index = contentStart + 1
    while (index <= text.length - marker.length) {
        if (text[index] == '\\') {
            index += 2
            continue
        }
        if (text.startsWith(marker, index)) {
            val previous = text[index - 1]
            val next = text.getOrNull(index + marker.length)
            if (!previous.isWhitespace() && (ch != '_' || next == null || !next.isLetterOrDigit())) return index
        }
        index += 1
    }
    return -1
}

private fun extractHref(target: String): String {
    if (target.startsWith("<")) {
        val end = target.indexOf('>')
        if (end > 0) return target.substring(1, end)
    }
    val space = target.indexOfFirst { it.isWhitespace() }
    return if (space >= 0) target.substring(0, space) else target
}

private data class ParsedLink(val inline: ChatInline.Link, val end: Int)

private fun parseLink(text: String, start: Int, basePath: String?): ParsedLink? {
    var depth = 0
    var index = start + 1
    var closeBracket = -1
    while (index < text.length) {
        val ch = text[index]
        if (ch == '\\') {
            index += 2
            continue
        }
        if (ch == '[') depth += 1
        else if (ch == ']') {
            if (depth == 0) {
                closeBracket = index
                break
            }
            depth -= 1
        }
        index += 1
    }
    if (closeBracket == -1) return null
    if (closeBracket + 1 >= text.length || text[closeBracket + 1] != '(') return null
    var parenDepth = 0
    var cursor = closeBracket + 2
    var closeParen = -1
    while (cursor < text.length) {
        val ch = text[cursor]
        if (ch == '\\') {
            cursor += 2
            continue
        }
        if (ch == '(') parenDepth += 1
        else if (ch == ')') {
            if (parenDepth == 0) {
                closeParen = cursor
                break
            }
            parenDepth -= 1
        }
        cursor += 1
    }
    if (closeParen == -1) return null
    val href = extractHref(text.substring(closeBracket + 2, closeParen).trim())
    val label = text.substring(start + 1, closeBracket)
    val children = parseInlines(label, basePath, allowRefs = false)
    val path = filePathFromLink(href)
    val inline = ChatInline.Link(
        href = href,
        children = children,
        filePath = path,
        resolvedPath = path?.let { resolveChatPath(it, basePath) },
        web = isWebUrl(href),
    )
    return ParsedLink(inline, closeParen + 1)
}

private fun parseInlines(text: String, basePath: String?, allowRefs: Boolean): List<ChatInline> {
    val out = mutableListOf<ChatInline>()
    val buffer = StringBuilder()
    fun flush() {
        if (buffer.isEmpty()) return
        appendText(buffer.toString(), out, allowRefs)
        buffer.setLength(0)
    }
    var index = 0
    while (index < text.length) {
        val ch = text[index]
        if (ch == '\\' && index + 1 < text.length && text[index + 1] in ESCAPABLE) {
            buffer.append(text[index + 1])
            index += 2
            continue
        }
        if (ch == '`') {
            var run = 1
            while (index + run < text.length && text[index + run] == '`') run += 1
            val close = findBacktickClose(text, index + run, run)
            if (close >= 0) {
                flush()
                val code = stripCodePadding(text.substring(index + run, close))
                val path = filePathFromCode(code)
                out += ChatInline.Code(code, path, path?.let { resolveChatPath(it, basePath) })
                index = close + run
                continue
            }
            buffer.append(text, index, index + run)
            index += run
            continue
        }
        if (ch == '[') {
            val link = parseLink(text, index, basePath)
            if (link != null) {
                flush()
                out += link.inline
                index = link.end
                continue
            }
        }
        if (ch == '<') {
            val end = text.indexOf('>', index + 1)
            if (end > index) {
                val inner = text.substring(index + 1, end)
                if (isWebUrl(inner)) {
                    flush()
                    out += ChatInline.Link(inner, listOf(ChatInline.Text(inner)), null, null, true)
                    index = end + 1
                    continue
                }
            }
        }
        if (ch == '*' || ch == '_') {
            val marker = ch.toString() + ch
            if (text.startsWith(marker, index)) {
                val close = findDelimiterClose(text, index + 2, marker, ch)
                if (close > index + 2) {
                    flush()
                    val children = parseInlines(text.substring(index + 2, close), basePath, allowRefs)
                    out += ChatInline.Strong(children)
                    index = close + 2
                    continue
                }
            }
            if (canOpenEmphasis(text, index, ch)) {
                val close = findEmphasisClose(text, index + 1, ch)
                if (close > index + 1) {
                    flush()
                    val children = parseInlines(text.substring(index + 1, close), basePath, allowRefs)
                    out += ChatInline.Emphasis(children)
                    index = close + 1
                    continue
                }
            }
        }
        buffer.append(ch)
        index += 1
    }
    flush()
    return out
}
