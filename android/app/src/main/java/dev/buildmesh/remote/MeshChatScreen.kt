package dev.buildmesh.remote

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.sizeIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.ExpandLess
import androidx.compose.material.icons.filled.ExpandMore
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

private const val DIGEST_AWAY_MS = 10 * 60_000L
private const val HOUR_MS = 60 * 60_000L
private const val DAY_MS = 24 * HOUR_MS
private const val COLLAPSED_BLOCKS = 3
private const val COLLAPSED_CHARS = 600

private val QUICK_ASKS = listOf(
    "Catch me up" to "Catch me up: what has this mesh done since I last checked, and what needs my decision?",
    "Who needs me?" to "Which nodes are waiting on me, and what is each one asking?",
    "What merged today?" to "Which pull requests merged today? List each with its link and the node that raised it.",
    "Status of every node" to "Give me a one-line status for every node in this mesh, flagging anything stuck or failing.",
)
private val COMPANION_RUNNING = setOf("running", "confirming", "cancelling")
private val WORKING_STATUSES = setOf("running", "spawning", "pending")
private val TIME_FORMAT by lazy { SimpleDateFormat("HH:mm", Locale.getDefault()) }

internal fun companionRunning(task: JsonObject?): Boolean = task != null && task.text("status") in COMPANION_RUNNING

internal fun formatTime(at: Long): String = TIME_FORMAT.format(Date(at))

private fun authorOf(message: RoomMessage, nodeById: Map<Long, JsonObject>): String =
    message.nodeId?.let { nodeById[it]?.text("name") } ?: message.author

private fun recipientOf(message: RoomMessage, nodeById: Map<Long, JsonObject>): String? =
    message.recipient?.let { stored -> message.recipientNodeId?.let { nodeById[it]?.text("name") } ?: stored }

internal fun basePathOf(node: JsonObject?): String? =
    node?.let { it.text("worktree_path").ifEmpty { it.text("path") }.ifEmpty { null } }

internal fun adoptTask(current: JsonObject?, incoming: JsonObject?): JsonObject? {
    if (incoming == null || current == null) return incoming
    if (incoming.text("id") == current.text("id") && current.number("revision") >= incoming.number("revision")) return current
    if (incoming.number("generation") < current.number("generation")) return current
    return incoming
}

private fun lastStep(task: JsonObject?): String {
    val steps = task?.get("steps") as? JsonArray
    val last = steps?.lastOrNull() as? JsonPrimitive
    return last?.content?.takeIf { it.isNotEmpty() } ?: "Companion is working…"
}

private fun rowKey(row: RoomRow): String = when (row) {
    is RoomRow.DayDivider -> "day-${row.at}"
    is RoomRow.UnreadDivider -> "unread-${row.at}"
    is RoomRow.Message -> "message-${row.message.id}"
    is RoomRow.Question -> "question-${row.message.id}"
    is RoomRow.PullRequest -> "pr-${row.message.id}"
    is RoomRow.Activity -> "activity-${row.message.id}"
    is RoomRow.ActivityFold -> "fold-${row.rows.firstOrNull()?.id}-${row.lastAt}"
}

private fun activityRowOf(message: RoomMessage, nodeById: Map<Long, JsonObject>): RoomRow.Activity {
    val circuit = message.circuit
    val status = activityStatus(message)
    val line = if (circuit != null) "Run #${circuit.runId} ${circuit.state} · ${circuit.name}"
    else message.text.lineSequence().firstOrNull().orEmpty()
    return RoomRow.Activity(message, circuit, status, authorOf(message, nodeById), line)
}

private fun emptyText(view: ChatView, viewNode: JsonObject?, fallback: MentionTarget): String = when (view) {
    ChatView.Attention -> "Nobody is waiting on you."
    ChatView.Prs -> "No pull requests yet. They appear here as nodes open and merge them."
    ChatView.Companion -> "Ask Companion how the mesh is getting on, or pick a question below."
    is ChatView.Node -> "No messages with ${viewNode?.text("name") ?: "this node"} yet." +
        if (fallback.kind == "node") " Anything you send here goes to it."
        else " It is a plain terminal, so messages here still go to Companion."
    ChatView.All -> "Start the conversation with Companion. New nodes will report here as they work."
}

private val CHANNEL_ROOMY_HEIGHT = 560.dp

@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@Composable
fun MeshChatScreen(
    backend: ChatBackend,
    meshId: Long,
    nodes: List<JsonObject>,
    store: ChatDraftStore,
    openNode: (Long) -> Unit,
    openChanges: (Long) -> Unit,
    feed: FeedSource = AppEventFeed.feed,
) {
    val scope = rememberCoroutineScope()
    val listState = rememberLazyListState()
    val members = remember(nodes) { nodes.filter { it.text("status") != "archived" } }
    val nodeById = remember(nodes) { nodes.associateBy { it.number("id") } }
    var messages by remember { mutableStateOf(emptyList<RoomMessage>()) }
    var task by remember { mutableStateOf<JsonObject?>(null) }
    var githubUrl by remember { mutableStateOf<String?>(null) }
    var error by remember { mutableStateOf("") }
    var sending by remember { mutableStateOf(false) }
    var acting by remember { mutableStateOf(false) }
    var view by remember { mutableStateOf<ChatView>(ChatView.All) }
    var field by remember(meshId) { mutableStateOf(TextFieldValue(store.chatDraft(meshId))) }
    var focused by remember { mutableStateOf(false) }
    var dismissedStart by remember { mutableStateOf<Int?>(null) }
    var rosterOpen by remember { mutableStateOf(false) }
    var reloads by remember { mutableIntStateOf(0) }
    val lifecycleOwner = LocalLifecycleOwner.current
    var foreground by remember { mutableStateOf(lifecycleOwner.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) }
    DisposableEffect(lifecycleOwner) {
        val observer = LifecycleEventObserver { _, event ->
            when (event) {
                Lifecycle.Event.ON_RESUME -> foreground = true
                Lifecycle.Event.ON_PAUSE -> foreground = false
                else -> Unit
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
    }
    val openedAt = remember(meshId) { System.currentTimeMillis() }
    val unreadSince = remember(meshId) { store.chatReadAt(meshId).takeIf { it > 0L } }
    var now by remember { mutableLongStateOf(openedAt) }
    var digestRange by remember(meshId) {
        mutableStateOf(if (unreadSince != null && openedAt - unreadSince >= DIGEST_AWAY_MS) DigestRange.Away else null)
    }
    var digestRequested by remember { mutableStateOf(false) }
    val draft = field.text

    fun setDraft(text: String, caret: Int = text.length) {
        field = TextFieldValue(text, TextRange(caret.coerceIn(0, text.length)))
        store.saveChatDraft(meshId, text)
    }

    LaunchedEffect(meshId, reloads) {
        try {
            messages = backend.roomMessages(meshId)
            error = ""
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            error = friendlyError(e)
        }
    }
    LaunchedEffect(meshId) {
        try {
            task = adoptTask(task, backend.companionTask())
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            error = friendlyError(e)
        }
        try {
            githubUrl = backend.meshGitHubUrl(meshId)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            githubUrl = null
        }
    }
    DisposableEffect(feed, meshId) {
        val listener = ScopedFeedListener(
            scope = scope,
            opened = { reloads++ },
            frame = { event ->
                when (event) {
                    is FeedEvent.RoomUpdated -> if (event.meshId == meshId) reloads++
                    is FeedEvent.CompanionUpdated -> task = adoptTask(task, event.task)
                    else -> Unit
                }
            },
            refused = { error = "This device is no longer authorized. Scan a fresh invitation from the desktop." },
        )
        feed.attach(listener)
        onDispose { feed.detach(listener) }
    }
    LaunchedEffect(openedAt) {
        while (true) {
            delay(30_000)
            now = System.currentTimeMillis()
        }
    }
    LaunchedEffect(view, members) {
        val node = (view as? ChatView.Node)?.let { nodeById[it.nodeId] }
        if (view is ChatView.Node && (node == null || node.text("status") == "archived")) view = ChatView.All
    }

    val mentionTargets = remember(members) { buildMentionTargets(members) }
    val viewNode = (view as? ChatView.Node)?.let { nodeById[it.nodeId] }
    val fallbackTarget = (view as? ChatView.Node)?.let { current ->
        mentionTargets.firstOrNull { it.kind == "node" && it.nodeId == current.nodeId }
    } ?: COMPANION_MENTION_TARGET
    val resolved = resolveMessageTargets(draft, mentionTargets, fallbackTarget)
    val needsCompanion = resolved.recipients.any { it.kind == "assistant" }
    val ownTask = task?.takeIf { it.number("mesh_id") == meshId }
    val companionBusy = companionRunning(task)
    val canSend = resolved.body.isNotEmpty() && !sending && (!needsCompanion || !companionBusy)
    val visible = viewMessages(view, messages, members, openedAt)
    val rows = roomRows(visible, members, if (view == ChatView.Attention) null else unreadSince, openedAt, now)
    val openPrs = openPullRequests(messages)
    val activity = nodeActivity(messages)
    val waiting = members.filter { it.text("status") == NEEDS_PERSON_STATUS }
    val working = members.count { it.text("status") in WORKING_STATUSES }
    val openPrCount = members.count { openPrs.containsKey(it.number("id")) }
    val mergedToday = buildDigest(messages, startOfDay(now)).merged.size
    val trigger = if (focused && !sending) findMentionTrigger(draft, field.selection.end) else null
    val matches = if (trigger != null) filterMentionTargets(mentionTargets, trigger.query) else emptyList()
    val menuOpen = trigger != null && trigger.start != dismissedStart && matches.isNotEmpty()
    LaunchedEffect(trigger?.start, dismissedStart) {
        if (dismissedStart != null && (trigger == null || trigger.start != dismissedStart)) dismissedStart = null
    }
    val ranges = digestRangeOptions(now, unreadSince)
    val digest = digestRange?.let { range ->
        val since = when (range) {
            DigestRange.Away -> unreadSince ?: openedAt
            DigestRange.Hour -> now - HOUR_MS
            DigestRange.Day -> now - DAY_MS
            DigestRange.Today -> startOfDay(now)
        }
        buildDigest(messages, since, if (range == DigestRange.Away) openedAt else Long.MAX_VALUE)
    }
    val digestVisible = digestRange != null && (digestRequested || digest?.empty == false)
    val canReply: (Long) -> Boolean = { id -> members.any { it.number("id") == id && it.text("provider") != "terminal" } }

    fun targetFor(nodeId: Long): MentionTarget? {
        val node = members.firstOrNull { it.number("id") == nodeId && it.text("provider") != "terminal" } ?: return null
        return mentionTargets.firstOrNull { it.kind == "node" && it.nodeId == nodeId }
            ?: MentionTarget(nodeId.toString(), "node", nodeId, node.text("name"), node.text("status"))
    }

    fun pick(item: MentionTarget) {
        val current = findMentionTrigger(draft, field.selection.end) ?: return
        val next = insertMention(draft, current, item)
        setDraft(next.first, next.second)
        dismissedStart = current.start
    }

    fun replyTo(nodeId: Long) {
        val target = targetFor(nodeId) ?: return
        setDraft(prependMention(draft, target, mentionTargets))
        dismissedStart = null
    }

    fun draftAnswer(message: RoomMessage, choice: String) {
        val target = message.nodeId?.let { targetFor(it) } ?: return
        val current = draft.trim()
        val answer = choice.replace("`", "")
        setDraft(prependMention(if (current.isEmpty()) answer else "$current $answer", target, mentionTargets))
        dismissedStart = null
    }

    fun send(quickAsk: String? = null) {
        val submitted = if (quickAsk != null) resolveMessageTargets(quickAsk, emptyList(), COMPANION_MENTION_TARGET)
        else resolveMessageTargets(draft, mentionTargets, fallbackTarget)
        val submittedNeedsCompanion = submitted.recipients.any { it.kind == "assistant" }
        if (submitted.body.isEmpty() || sending || (submittedNeedsCompanion && companionBusy)) return
        sending = true
        error = ""
        scope.launch {
            try {
                val outcome = backend.sendRoomMessage(meshId, submitted.body, submitted.recipients.map { RoomRecipient(it.kind, it.nodeId) })
                outcome.companionTask?.let { task = adoptTask(task, it) }
                val failed = outcome.failures.map { failure ->
                    val name = submitted.recipients.firstOrNull { it.kind == "node" && it.nodeId == failure.nodeId }?.name ?: failure.target
                    name to failure.message
                }
                when {
                    failed.isEmpty() -> if (quickAsk == null) setDraft("")
                    failed.size == submitted.recipients.size || quickAsk != null ->
                        error = if (failed.size == 1) failed[0].second else failed.joinToString("; ") { "${it.first}: ${it.second}" }
                    else -> {
                        setDraft(failed.joinToString(" ") { "@${it.first}" } + " " + submitted.body)
                        error = failed.joinToString("; ") { "${it.first}: ${it.second}" }
                    }
                }
                reloads++
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                error = friendlyError(e)
            } finally {
                sending = false
            }
        }
    }

    fun act(block: suspend () -> Unit) {
        if (acting) return
        acting = true
        scope.launch {
            try {
                block()
                task = adoptTask(task, backend.companionTask())
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                error = friendlyError(e)
            } finally {
                acting = false
            }
        }
    }

    val following by rememberFollowing(listState, meshId to view)
    var viewport by remember { mutableIntStateOf(0) }
    LaunchedEffect(rows, view, viewport) {
        if (following && rows.isNotEmpty()) listState.scrollToEndOf(rows.lastIndex)
    }
    LaunchedEffect(following, messages.lastOrNull()?.at, foreground) {
        if (following && foreground && messages.isNotEmpty()) store.saveChatReadAt(meshId, maxOf(messages.last().at, System.currentTimeMillis()))
    }
    DisposableEffect(meshId) {
        onDispose { if (following && foreground && messages.isNotEmpty()) store.saveChatReadAt(meshId, maxOf(messages.last().at, System.currentTimeMillis())) }
    }

    Column(Modifier.fillMaxSize().background(MeshColors.background).imePadding().testTag("mesh-chat")) {
        val short = LocalWindowLayout.current.height < CHANNEL_ROOMY_HEIGHT
        val typing = short && WindowInsets.isImeVisible
        val headerItems: @Composable RowScope.() -> Unit = { ChatHeaderItems(
            nodeCount = members.size,
            working = working,
            waitingCount = waiting.size,
            openPrCount = openPrCount,
            mergedToday = mergedToday,
            digestVisible = digestVisible,
            onToggleDigest = {
                if (digestVisible) {
                    digestRange = null
                    digestRequested = false
                } else {
                    digestRequested = true
                    digestRange = if (unreadSince != null && openedAt - unreadSince >= DIGEST_AWAY_MS) DigestRange.Away else DigestRange.Today
                }
            },
            onNeedsYou = { view = ChatView.Attention },
            onTeam = { rosterOpen = true },
        ) }
        val tabs: @Composable RowScope.() -> Unit = { ChatTabItems(
            view = view,
            waitingCount = waiting.size,
            memberName = if (view == ChatView.Companion) "Companion" else viewNode?.text("name"),
            onSelect = { view = it },
            onCloseMember = { view = ChatView.All },
        ) }
        if (!short) {
            FlowRow(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp), Arrangement.spacedBy(10.dp),
                itemVerticalAlignment = Alignment.CenterVertically) { headerItems() }
            FlowRow(Modifier.fillMaxWidth().padding(horizontal = 12.dp), Arrangement.spacedBy(4.dp),
                itemVerticalAlignment = Alignment.CenterVertically) { tabs() }
        } else if (!typing) {
            Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(horizontal = 12.dp),
                Arrangement.spacedBy(8.dp), Alignment.CenterVertically) { tabs(); headerItems() }
        }
        val currentRange = digestRange
        if (digestVisible && digest != null && currentRange != null && !typing) {
            DigestPanel(
                modifier = if (short) Modifier.heightIn(max = 140.dp) else Modifier,
                digest = digest,
                range = currentRange,
                ranges = ranges,
                now = now,
                authorName = { authorOf(it, nodeById) },
                onRange = { digestRequested = true; digestRange = it },
                onShowQuestions = { view = ChatView.Attention },
                onClose = { digestRange = null; digestRequested = false },
            )
        }
        LazyColumn(
            state = listState,
            modifier = Modifier.weight(1f).fillMaxWidth().onSizeChanged { viewport = it.height }.testTag("mesh-chat-log"),
            contentPadding = PaddingValues(horizontal = 16.dp, vertical = 12.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            if (rows.isEmpty()) {
                item {
                    Text(
                        emptyText(view, viewNode, fallbackTarget),
                        style = MaterialTheme.typography.bodyMedium,
                        color = MeshColors.secondary,
                        modifier = Modifier.padding(vertical = 24.dp),
                    )
                }
            }
            items(rows, key = { rowKey(it) }) { row ->
                RoomRowView(
                    row = row,
                    nodeById = nodeById,
                    githubUrl = githubUrl,
                    canReply = canReply,
                    onReply = { replyTo(it) },
                    onAnswer = { message, choice -> draftAnswer(message, choice) },
                    openNode = openNode,
                    openChanges = openChanges,
                )
            }
        }
        if (ownTask != null && companionRunning(ownTask)) {
            CompanionStrip(
                step = lastStep(ownTask),
                confirmable = ownTask.text("confirmation").isNotEmpty(),
                busy = acting,
                onConfirm = { act { backend.respondCompanion(ownTask.text("id"), ownTask.number("revision"), true) } },
                onCancel = { act { backend.cancelCompanion(ownTask.text("id")) } },
            )
        }
        ChatComposer(
            draft = field,
            onDraft = { next ->
                field = next
                store.saveChatDraft(meshId, next.text)
            },
            sending = sending,
            canSend = canSend,
            placeholder = if (fallbackTarget.kind == "node") "Message ${fallbackTarget.name}, or type @ to tag someone else…"
            else "Message Companion, or type @ to tag a node…",
            tagged = resolved.tagged,
            recipients = resolved.recipients,
            fallback = fallbackTarget,
            menuOpen = menuOpen,
            matches = matches,
            error = error,
            notice = if (companionBusy && ownTask == null && needsCompanion) "Companion is busy with another request." else "",
            quickAsks = draft.isEmpty() && !companionBusy && (view == ChatView.All || view == ChatView.Companion) && !short,
            short = short,
            onQuickAsk = { send(it) },
            onPick = { pick(it) },
            onSend = { send() },
            onFocus = { focused = it },
        )
    }
    if (rosterOpen) {
        RosterSheet(
            members = members,
            activity = activity,
            openPrs = openPrs,
            view = view,
            companionBusy = companionRunning(ownTask),
            companionLine = if (companionRunning(ownTask)) lastStep(ownTask) else "Ask how the mesh is getting on",
            now = now,
            onSelect = { view = it; rosterOpen = false },
            openNode = { rosterOpen = false; openNode(it) },
            onDismiss = { rosterOpen = false },
        )
    }
}

@Composable
internal fun TapTarget(
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    contentAlignment: Alignment = Alignment.CenterStart,
    content: @Composable BoxScope.() -> Unit,
) {
    Box(
        modifier.clickable(role = Role.Button, onClick = onClick).sizeIn(minWidth = 48.dp, minHeight = 48.dp),
        contentAlignment = contentAlignment,
        content = content,
    )
}

@Composable
private fun ChatHeaderItems(
    nodeCount: Int,
    working: Int,
    waitingCount: Int,
    openPrCount: Int,
    mergedToday: Int,
    digestVisible: Boolean,
    onToggleDigest: () -> Unit,
    onNeedsYou: () -> Unit,
    onTeam: () -> Unit,
) {
    Text("$nodeCount ${if (nodeCount == 1) "node" else "nodes"}", style = MaterialTheme.typography.labelSmall, color = MeshColors.secondary)
    if (working > 0) {
        Row(horizontalArrangement = Arrangement.spacedBy(4.dp), verticalAlignment = Alignment.CenterVertically) {
            Box(Modifier.size(8.dp).background(MeshColors.status("running"), CircleShape))
            Text("$working working", style = MaterialTheme.typography.labelSmall, color = MeshColors.secondary)
        }
    }
    if (waitingCount > 0) {
        TapTarget(onNeedsYou) {
            Surface(
                color = MeshColors.amber.copy(alpha = 0.10f),
                shape = MaterialTheme.shapes.small,
                border = BorderStroke(1.dp, MeshColors.attentionRing),
            ) {
                Text(
                    "$waitingCount ${if (waitingCount == 1) "needs you" else "need you"}",
                    style = MaterialTheme.typography.labelSmall,
                    color = MeshColors.amberStrong,
                    modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp),
                )
            }
        }
    }
    if (openPrCount > 0) {
        Text(
            "$openPrCount open ${if (openPrCount == 1) "pull request" else "pull requests"}",
            style = MaterialTheme.typography.labelSmall,
            color = MeshColors.secondary,
        )
    }
    if (mergedToday > 0) Text("$mergedToday merged today", style = MaterialTheme.typography.labelSmall, color = MeshColors.greenStrong)
    MeshTextButton(onClick = onTeam, contentPadding = PaddingValues(horizontal = 8.dp, vertical = 2.dp)) { Text("Team") }
    OutlinedButton(
        onClick = onToggleDigest,
        colors = buildmeshSecondaryButtonColors(),
        border = BorderStroke(1.dp, if (digestVisible) MeshColors.borderStrong else MeshColors.borderDefault),
        shape = MaterialTheme.shapes.small,
        contentPadding = PaddingValues(horizontal = 10.dp, vertical = 2.dp),
    ) { Text("Recap") }
}

@Composable
private fun ChatTabItems(view: ChatView, waitingCount: Int, memberName: String?, onSelect: (ChatView) -> Unit, onCloseMember: () -> Unit) {
    TabChip("Activity", view == ChatView.All) { onSelect(ChatView.All) }
    TabChip("Needs you", view == ChatView.Attention, waitingCount) { onSelect(ChatView.Attention) }
    TabChip("Pull requests", view == ChatView.Prs) { onSelect(ChatView.Prs) }
    if (memberName != null) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(
                memberName,
                style = MaterialTheme.typography.labelMedium,
                color = MeshColors.text,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.padding(start = 8.dp).widthIn(max = 200.dp),
            )
            IconButton(onClick = onCloseMember) {
                Icon(Icons.Default.Close, "Back to all activity", tint = MeshColors.secondary)
            }
        }
    }
}

@Composable
internal fun TabChip(label: String, selected: Boolean, count: Int = 0, onClick: () -> Unit) {
    Box(
        Modifier.selectable(selected = selected, role = Role.Tab, onClick = onClick).sizeIn(minWidth = 48.dp, minHeight = 48.dp),
        contentAlignment = Alignment.Center,
    ) {
        Surface(color = if (selected) MeshColors.cardHover else Color.Transparent, shape = MaterialTheme.shapes.small) {
            Row(
                modifier = Modifier.padding(horizontal = 8.dp, vertical = 6.dp),
                horizontalArrangement = Arrangement.spacedBy(4.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(label, style = MaterialTheme.typography.labelMedium, color = if (selected) MeshColors.text else MeshColors.secondary)
                if (count > 0) Text(count.toString(), style = MaterialTheme.typography.labelSmall, color = MeshColors.amberStrong)
            }
        }
    }
}

@Composable
private fun DigestPanel(
    modifier: Modifier,
    digest: ChatDigest,
    range: DigestRange,
    ranges: List<DigestRangeOption>,
    now: Long,
    authorName: (RoomMessage) -> String,
    onRange: (DigestRange) -> Unit,
    onShowQuestions: () -> Unit,
    onClose: () -> Unit,
) {
    val title = if (range == DigestRange.Away) "While you were away · ${describeSpan(now - digest.since)}"
    else ranges.firstOrNull { it.range == range }?.label.orEmpty()
    val circuitRuns = digest.circuits.completed + digest.circuits.failed + digest.circuits.cancelled
    Surface(color = MeshColors.surface, modifier = modifier.fillMaxWidth().testTag("mesh-chat-digest")) {
        Column(Modifier.verticalScroll(rememberScrollState()).padding(horizontal = 16.dp, vertical = 10.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(title, style = MaterialTheme.typography.titleSmall, color = MeshColors.text)
                Spacer(Modifier.weight(1f))
                IconButton(onClick = onClose) {
                    Icon(Icons.Default.Close, "Close recap", tint = MeshColors.secondary)
                }
            }
            FlowRow(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                ranges.forEach { option -> TabChip(option.label, option.range == range) { onRange(option.range) } }
            }
            if (digest.empty) {
                Text("Nothing new in this window.", style = MaterialTheme.typography.bodySmall, color = MeshColors.secondary)
            } else {
                if (digest.merged.isNotEmpty()) {
                    DigestSection(digest.merged.size, if (digest.merged.size == 1) "pull request merged" else "pull requests merged", MeshColors.greenStrong) {
                        digest.merged.forEach { DigestPullRequest(it, authorName(it)) }
                    }
                }
                if (digest.opened.isNotEmpty()) {
                    DigestSection(digest.opened.size, if (digest.opened.size == 1) "pull request open" else "pull requests open", MeshColors.text) {
                        digest.opened.forEach { DigestPullRequest(it, authorName(it)) }
                    }
                }
                if (digest.questions.isNotEmpty()) {
                    DigestSection(digest.questions.size, if (digest.questions.size == 1) "question asked" else "questions asked", MeshColors.amberStrong) {
                        digest.questions.forEach { DigestLine(authorName(it), it.text.lineSequence().firstOrNull().orEmpty()) }
                        MeshTextButton(onClick = onShowQuestions, contentPadding = PaddingValues(horizontal = 4.dp, vertical = 2.dp)) {
                            Text("See who is waiting now", style = MaterialTheme.typography.bodySmall, color = MeshColors.accentStrong)
                        }
                    }
                }
                if (digest.finished.isNotEmpty()) {
                    DigestSection(digest.finished.size, if (digest.finished.size == 1) "node finished" else "nodes finished", MeshColors.text) {
                        Text(digest.finished.joinToString(", ") { authorName(it) }, style = MaterialTheme.typography.bodySmall, color = MeshColors.secondary)
                    }
                }
                if (digest.failed.isNotEmpty()) {
                    DigestSection(digest.failed.size, if (digest.failed.size == 1) "node failed" else "nodes failed", MeshColors.redStrong) {
                        Text(digest.failed.joinToString(", ") { authorName(it) }, style = MaterialTheme.typography.bodySmall, color = MeshColors.secondary)
                    }
                }
                if (circuitRuns > 0) {
                    DigestSection(circuitRuns, if (circuitRuns == 1) "circuit run finished" else "circuit runs finished", MeshColors.text) {
                        Text(
                            listOfNotNull(
                                digest.circuits.completed.takeIf { it > 0 }?.let { "$it succeeded" },
                                digest.circuits.failed.takeIf { it > 0 }?.let { "$it failed" },
                                digest.circuits.cancelled.takeIf { it > 0 }?.let { "$it cancelled" },
                            ).joinToString(" · "),
                            style = MaterialTheme.typography.bodySmall,
                            color = MeshColors.secondary,
                        )
                    }
                }
                if (digest.updates > 0) {
                    DigestSection(digest.updates, if (digest.updates == 1) "update from the team" else "updates from the team", MeshColors.text) {}
                }
            }
        }
    }
}

@Composable
private fun DigestSection(count: Int, label: String, tone: Color, content: @Composable () -> Unit) {
    Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
        Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.Bottom) {
            Text(count.toString(), style = MaterialTheme.typography.titleSmall, color = tone)
            Text(label, style = MaterialTheme.typography.labelSmall, color = MeshColors.muted)
        }
        content()
    }
}

@Composable
private fun DigestPullRequest(message: RoomMessage, author: String) {
    val uriHandler = LocalUriHandler.current
    val pr = message.pr ?: return
    Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
        TapTarget({ runCatching { uriHandler.openUri(pr.url) } }, Modifier.weight(1f)) {
            Text(
                "#${pr.number} ${pr.title}",
                style = MaterialTheme.typography.bodySmall,
                color = MeshColors.accentStrong,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
        Text(author, style = MaterialTheme.typography.labelSmall, color = MeshColors.muted)
    }
}

@Composable
private fun DigestLine(author: String, line: String) {
    Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
        Text(author, style = MaterialTheme.typography.labelMedium, color = MeshColors.text)
        Text(line, style = MaterialTheme.typography.bodySmall, color = MeshColors.secondary, maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
}

@Composable
private fun RoomRowView(
    row: RoomRow,
    nodeById: Map<Long, JsonObject>,
    githubUrl: String?,
    canReply: (Long) -> Boolean,
    onReply: (Long) -> Unit,
    onAnswer: (RoomMessage, String) -> Unit,
    openNode: (Long) -> Unit,
    openChanges: (Long) -> Unit,
) {
    when (row) {
        is RoomRow.DayDivider -> DividerRow(row.label, false)
        is RoomRow.UnreadDivider -> DividerRow("New", true)
        is RoomRow.Message -> MessageRow(row, nodeById, githubUrl, canReply, onReply, openNode, openChanges)
        is RoomRow.Question -> QuestionRow(row, nodeById, githubUrl, canReply, onReply, onAnswer, openNode, openChanges)
        is RoomRow.PullRequest -> PullRequestRow(row, nodeById)
        is RoomRow.Activity -> ActivityRow(row, nodeById, openNode)
        is RoomRow.ActivityFold -> ActivityFoldRow(row, nodeById, openNode)
    }
}

@Composable
internal fun DividerRow(label: String, strong: Boolean) {
    val color = if (strong) MeshColors.borderStrong else MeshColors.borderSubtle
    Row(
        modifier = Modifier.fillMaxWidth().padding(vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        HorizontalDivider(Modifier.weight(1f), color = color)
        Text(
            label,
            style = MaterialTheme.typography.labelSmall,
            color = if (strong) MeshColors.text else MeshColors.muted,
            fontWeight = if (strong) FontWeight.SemiBold else FontWeight.Normal,
        )
        HorizontalDivider(Modifier.weight(1f), color = color)
    }
}

@Composable
private fun AvatarBadge(message: RoomMessage, author: String) {
    val label = when (message.kind) {
        "assistant" -> "✦"
        "user" -> "You"
        else -> author.filter { it.isLetterOrDigit() }.take(2).uppercase(Locale.getDefault()).ifEmpty { "?" }
    }
    Surface(
        color = when (message.kind) {
            "assistant" -> MeshColors.violetStrongDim
            "user" -> MeshColors.cardHover
            else -> MeshColors.selection
        },
        shape = CircleShape,
        modifier = Modifier.size(26.dp),
    ) {
        Box(contentAlignment = Alignment.Center) {
            Text(
                label,
                style = MaterialTheme.typography.labelSmall,
                color = if (message.kind == "assistant") MeshColors.violetStrong else MeshColors.text,
            )
        }
    }
}

@Composable
private fun AuthorName(message: RoomMessage, author: String, color: Color, onOpen: (() -> Unit)?, modifier: Modifier = Modifier) {
    val content: @Composable () -> Unit = {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            AvatarBadge(message, author)
            Text(author, style = MaterialTheme.typography.labelLarge, color = color, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
    }
    if (onOpen != null) TapTarget(onOpen, modifier) { content() } else Box(modifier) { content() }
}

@Composable
private fun MessageRow(
    row: RoomRow.Message,
    nodeById: Map<Long, JsonObject>,
    githubUrl: String?,
    canReply: (Long) -> Boolean,
    onReply: (Long) -> Unit,
    openNode: (Long) -> Unit,
    openChanges: (Long) -> Unit,
) {
    val message = row.message
    val author = authorOf(message, nodeById)
    val node = message.nodeId?.let { nodeById[it] }
    val active = node != null && node.text("status") != "archived"
    val basePath = basePathOf(node)
    var expanded by remember(message.id) { mutableStateOf(false) }
    val blocks = remember(message.text, basePath) { parseChatBlocks(message.text, basePath) }
    val collapsible = blocks.size > COLLAPSED_BLOCKS || message.text.length > COLLAPSED_CHARS
    val indent = if (row.grouped) 0.dp else 34.dp
    Column(Modifier.fillMaxWidth().padding(top = if (row.grouped) 0.dp else 6.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
        if (!row.grouped) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                AuthorName(message, author, if (active) MeshColors.text else MeshColors.muted,
                    onOpen = if (active) ({ openNode(node!!.number("id")) }) else null, modifier = Modifier.weight(1f, fill = false))
                recipientOf(message, nodeById)?.let { Text("to $it", style = MaterialTheme.typography.labelSmall, color = MeshColors.muted) }
                Text(formatTime(message.at), style = MaterialTheme.typography.labelSmall, color = MeshColors.muted)
            }
        }
        ChatMessageText(
            text = message.text,
            basePath = basePath,
            githubUrl = githubUrl,
            onOpenPath = { if (node != null) openChanges(node.number("id")) },
            modifier = Modifier.padding(start = indent),
            maxBlocks = if (collapsible && !expanded) COLLAPSED_BLOCKS else Int.MAX_VALUE,
        )
        message.receipt?.takeIf { it.isNotEmpty() }?.let {
            Text(it, style = MaterialTheme.typography.labelSmall, color = MeshColors.amberStrong, modifier = Modifier.padding(start = indent))
        }
        Row(modifier = Modifier.padding(start = indent), horizontalArrangement = Arrangement.spacedBy(4.dp)) {
            if (collapsible) {
                MeshTextButton(onClick = { expanded = !expanded }, contentPadding = PaddingValues(horizontal = 6.dp, vertical = 2.dp)) {
                    Text(if (expanded) "Show less" else "Show full message", style = MaterialTheme.typography.labelSmall, color = MeshColors.secondary)
                }
            }
            if (message.nodeId != null && canReply(message.nodeId)) {
                MeshTextButton(onClick = { onReply(message.nodeId) }, contentPadding = PaddingValues(horizontal = 6.dp, vertical = 2.dp)) {
                    Text("Reply", style = MaterialTheme.typography.labelSmall, color = MeshColors.secondary)
                }
            }
        }
    }
}

@Composable
private fun QuestionRow(
    row: RoomRow.Question,
    nodeById: Map<Long, JsonObject>,
    githubUrl: String?,
    canReply: (Long) -> Boolean,
    onReply: (Long) -> Unit,
    onAnswer: (RoomMessage, String) -> Unit,
    openNode: (Long) -> Unit,
    openChanges: (Long) -> Unit,
) {
    val message = row.message
    val author = authorOf(message, nodeById)
    val node = message.nodeId?.let { nodeById[it] }
    val replyable = message.nodeId != null && canReply(message.nodeId)
    Surface(
        color = if (row.open) MeshColors.amber.copy(alpha = 0.10f) else Color.Transparent,
        shape = MaterialTheme.shapes.small,
        border = BorderStroke(1.dp, if (row.open) MeshColors.attentionRing else MeshColors.borderSubtle),
        modifier = Modifier.fillMaxWidth().testTag("chat-question-${message.nodeId ?: 0}"),
    ) {
        Column(Modifier.padding(10.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                AuthorName(message, author, MeshColors.text,
                    onOpen = if (node != null) ({ openNode(node.number("id")) }) else null, modifier = Modifier.weight(1f, fill = false))
                Text(row.label, style = MaterialTheme.typography.labelSmall, color = if (row.open) MeshColors.amberStrong else MeshColors.muted)
                Text(formatTime(message.at), style = MaterialTheme.typography.labelSmall, color = MeshColors.muted)
            }
            ChatMessageText(
                text = row.question,
                basePath = basePathOf(node),
                githubUrl = githubUrl,
                onOpenPath = { if (node != null) openChanges(node.number("id")) },
            )
            if (row.choices.isNotEmpty()) {
                val answerable = row.open && row.requestMode == "question" && replyable
                FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    row.choices.distinct().forEach { choice ->
                        val label = choice.replace("`", "")
                        if (answerable) ReplyChip(label, MeshColors.text, MeshColors.borderDefault, true) { onAnswer(message, choice) }
                        else Surface(
                            color = Color.Transparent,
                            shape = MaterialTheme.shapes.small,
                            border = BorderStroke(1.dp, MeshColors.borderSubtle),
                        ) {
                            Text(label, style = MaterialTheme.typography.labelSmall, color = MeshColors.secondary, modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp))
                        }
                    }
                }
            }
            if (row.open) {
                Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                    if (replyable) {
                        MeshTextButton(onClick = { onReply(message.nodeId!!) }, contentPadding = PaddingValues(horizontal = 6.dp, vertical = 2.dp)) {
                            Text("Reply", style = MaterialTheme.typography.labelSmall, color = MeshColors.secondary)
                        }
                    }
                    if (node != null) {
                        MeshTextButton(onClick = { openNode(node.number("id")) }, contentPadding = PaddingValues(horizontal = 6.dp, vertical = 2.dp)) {
                            Text("Open terminal", style = MaterialTheme.typography.labelSmall, color = MeshColors.secondary)
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun PullRequestRow(row: RoomRow.PullRequest, nodeById: Map<Long, JsonObject>) {
    val uriHandler = LocalUriHandler.current
    Row(
        modifier = Modifier.fillMaxWidth().clickable(role = Role.Button) { runCatching { uriHandler.openUri(row.pr.url) } }
            .heightIn(min = 48.dp).padding(vertical = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text(
            "#${row.pr.number} ${row.pr.title}",
            style = MaterialTheme.typography.bodyMedium,
            color = MeshColors.text,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f),
        )
        Text(authorOf(row.message, nodeById), style = MaterialTheme.typography.labelSmall, color = MeshColors.muted)
        Surface(color = MeshColors.cardHover, shape = MaterialTheme.shapes.small) {
            Text(
                row.chip,
                style = MaterialTheme.typography.labelSmall,
                color = when (row.chip) {
                    "Merged" -> MeshColors.greenStrong
                    "Closed" -> MeshColors.redStrong
                    else -> MeshColors.secondary
                },
                modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp),
            )
        }
    }
}

@Composable
private fun ActivityRow(row: RoomRow.Activity, nodeById: Map<Long, JsonObject>, openNode: (Long) -> Unit) {
    val message = row.message
    val node = message.nodeId?.let { nodeById[it] }
    val active = node != null && node.text("status") != "archived"
    val target = if (active && row.circuit == null) {
        Modifier.clickable(role = Role.Button) { openNode(node!!.number("id")) }.heightIn(min = 48.dp)
    } else Modifier
    Row(
        modifier = Modifier.fillMaxWidth().then(target).padding(vertical = 2.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Box(Modifier.size(8.dp).background(MeshColors.status(row.status), CircleShape))
        Text(
            if (row.circuit != null) "Circuits" else authorOf(message, nodeById),
            style = MaterialTheme.typography.labelMedium,
            color = if (active) MeshColors.text else MeshColors.muted,
        )
        Text(row.line, style = MaterialTheme.typography.bodySmall, color = MeshColors.secondary, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
        Text(formatTime(message.at), style = MaterialTheme.typography.labelSmall, color = MeshColors.muted)
    }
}

@Composable
private fun ActivityFoldRow(row: RoomRow.ActivityFold, nodeById: Map<Long, JsonObject>, openNode: (Long) -> Unit) {
    var expanded by remember(row.lastAt) { mutableStateOf(false) }
    Column {
        Row(
            modifier = Modifier.fillMaxWidth().clickable(role = Role.Button) { expanded = !expanded }
                .heightIn(min = 48.dp).padding(vertical = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Icon(if (expanded) Icons.Default.ExpandLess else Icons.Default.ExpandMore, null, tint = MeshColors.secondary)
            Text(row.foldedText, style = MaterialTheme.typography.bodySmall, color = MeshColors.secondary, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
            Text(formatTime(row.lastAt), style = MaterialTheme.typography.labelSmall, color = MeshColors.muted)
        }
        if (expanded) {
            row.rows.forEach { message -> ActivityRow(activityRowOf(message, nodeById), nodeById, openNode) }
        }
    }
}

@Composable
private fun CompanionStrip(step: String, confirmable: Boolean, busy: Boolean, onConfirm: () -> Unit, onCancel: () -> Unit) {
    Row(
        modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text("✦", color = MeshColors.violetStrong, style = MaterialTheme.typography.bodyMedium)
        Text(step, style = MaterialTheme.typography.bodySmall, color = MeshColors.violetStrong, maxLines = 2, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
        if (confirmable) {
            Button(
                onClick = onConfirm,
                enabled = !busy,
                colors = buildmeshButtonColors(),
                shape = MaterialTheme.shapes.small,
                contentPadding = PaddingValues(horizontal = 10.dp, vertical = 4.dp),
            ) { Text("Confirm action", style = MaterialTheme.typography.labelMedium) }
        }
        OutlinedButton(
            onClick = onCancel,
            enabled = !busy,
            colors = buildmeshSecondaryButtonColors(),
            border = BorderStroke(1.dp, MeshColors.borderDefault),
            shape = MaterialTheme.shapes.small,
            contentPadding = PaddingValues(horizontal = 10.dp, vertical = 4.dp),
        ) { Text("Cancel task", style = MaterialTheme.typography.labelMedium) }
    }
}

@Composable
private fun ChatComposer(
    draft: TextFieldValue,
    onDraft: (TextFieldValue) -> Unit,
    sending: Boolean,
    canSend: Boolean,
    placeholder: String,
    tagged: List<MentionTarget>,
    recipients: List<MentionTarget>,
    fallback: MentionTarget,
    menuOpen: Boolean,
    matches: List<MentionTarget>,
    error: String,
    notice: String,
    quickAsks: Boolean,
    short: Boolean,
    onQuickAsk: (String) -> Unit,
    onPick: (MentionTarget) -> Unit,
    onSend: () -> Unit,
    onFocus: (Boolean) -> Unit,
) {
    Column(
        modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        if (error.isNotEmpty()) Text(error, style = MaterialTheme.typography.labelSmall, color = MeshColors.redStrong)
        if (notice.isNotEmpty()) Text(notice, style = MaterialTheme.typography.labelSmall, color = MeshColors.muted)
        if (menuOpen) {
            Surface(
                color = MeshColors.overlay,
                shape = MaterialTheme.shapes.medium,
                border = BorderStroke(1.dp, MeshColors.borderDefault),
                modifier = Modifier.fillMaxWidth().testTag("mesh-chat-mention-menu"),
            ) {
                Column(Modifier.padding(vertical = 4.dp)) {
                    matches.forEach { item ->
                        Row(
                            modifier = Modifier.fillMaxWidth().clickable(role = Role.Button) { onPick(item) }
                                .heightIn(min = 48.dp).padding(horizontal = 12.dp, vertical = 8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            if (item.kind == "assistant") Text("✦", color = MeshColors.violetStrong, style = MaterialTheme.typography.bodyMedium)
                            else Box(Modifier.size(8.dp).background(MeshColors.status(item.status), CircleShape))
                            Text(item.name, style = MaterialTheme.typography.bodyMedium, color = MeshColors.text, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
                            Text(
                                if (item.kind == "assistant") "AI assistant" else MeshStatusTable.resolve(item.status).label,
                                style = MaterialTheme.typography.labelSmall,
                                color = MeshColors.muted,
                            )
                        }
                    }
                }
            }
        }
        if (quickAsks) {
            Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                QUICK_ASKS.forEach { (label, prompt) ->
                    ReplyChip("✦ $label", MeshColors.secondary, MeshColors.borderDefault, !sending) { onQuickAsk(prompt) }
                }
            }
        }
        val sendButton: @Composable () -> Unit = {
            Button(
                onClick = onSend,
                enabled = canSend,
                colors = buildmeshButtonColors(),
                shape = MaterialTheme.shapes.small,
                contentPadding = PaddingValues(horizontal = 16.dp, vertical = 6.dp),
            ) { Text(if (sending) "Sending…" else "Send") }
        }
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            OutlinedTextField(
                value = draft,
                onValueChange = onDraft,
                enabled = !sending,
                placeholder = { Text(placeholder, style = MaterialTheme.typography.bodyMedium, color = MeshColors.muted) },
                minLines = if (short) 1 else 2,
                maxLines = if (short) 2 else 6,
                colors = buildmeshTextFieldColors(),
                shape = MaterialTheme.shapes.medium,
                modifier = Modifier.weight(1f).testTag("mesh-chat-composer").onFocusChanged { onFocus(it.isFocused) },
            )
            if (short) sendButton()
        }
        if (!short || draft.text.isNotBlank()) Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Row(modifier = Modifier.weight(1f), horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                Text("To", style = MaterialTheme.typography.labelSmall, color = MeshColors.secondary)
                if (tagged.isEmpty()) {
                    Text(
                        if (fallback.kind == "assistant") "✦ Companion" else "@${fallback.name}",
                        style = MaterialTheme.typography.labelSmall,
                        color = if (fallback.kind == "assistant") MeshColors.violetStrong else MeshColors.text,
                    )
                    Text("· type @ to tag", style = MaterialTheme.typography.labelSmall, color = MeshColors.secondary)
                } else {
                    recipients.forEach { recipient ->
                        Surface(
                            color = if (recipient.kind == "assistant") MeshColors.violetStrongDim else MeshColors.cardHover,
                            shape = MaterialTheme.shapes.small,
                        ) {
                            Text(
                                if (recipient.kind == "assistant") "✦ Companion" else "@${recipient.name}",
                                style = MaterialTheme.typography.labelSmall,
                                color = if (recipient.kind == "assistant") MeshColors.violetStrong else MeshColors.text,
                                modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp),
                            )
                        }
                    }
                }
            }
            if (!short) sendButton()
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun RosterSheet(
    members: List<JsonObject>,
    activity: NodeActivity,
    openPrs: Map<Long, RoomPullRequest>,
    view: ChatView,
    companionBusy: Boolean,
    companionLine: String,
    now: Long,
    onSelect: (ChatView) -> Unit,
    openNode: (Long) -> Unit,
    onDismiss: () -> Unit,
) {
    val uriHandler = LocalUriHandler.current
    ModalBottomSheet(onDismissRequest = onDismiss, containerColor = MeshColors.surface) {
        Column(Modifier.fillMaxWidth().padding(horizontal = 12.dp).padding(bottom = 24.dp)) {
            Text("Team", style = MaterialTheme.typography.labelSmall, color = MeshColors.muted, modifier = Modifier.padding(horizontal = 4.dp, vertical = 6.dp))
            RosterRow(
                selected = view == ChatView.Companion,
                glyph = { Text("✦", color = MeshColors.violetStrong, style = MaterialTheme.typography.bodyMedium) },
                name = "Companion",
                line = companionLine,
                waiting = companionBusy,
                age = null,
                onClick = { onSelect(if (view == ChatView.Companion) ChatView.All else ChatView.Companion) },
                onOpen = null,
            )
            sortRoster(members).forEach { node ->
                val id = node.number("id")
                val selected = view is ChatView.Node && view.nodeId == id
                val pr = openPrs[id]
                Column {
                    RosterRow(
                        selected = selected,
                        glyph = { WorkStatusGlyph(node, null) },
                        name = node.text("name"),
                        line = rosterLine(node, activity.latest[id]),
                        waiting = node.text("status") == NEEDS_PERSON_STATUS,
                        age = activity.lastAt[id]?.let { shortAge(it, now) },
                        onClick = { onSelect(if (selected) ChatView.All else ChatView.Node(id)) },
                        onOpen = { openNode(id) },
                    )
                    if (pr != null) {
                        TapTarget({ runCatching { uriHandler.openUri(pr.url) } }, Modifier.padding(start = 40.dp)) {
                            Text(
                                "PR #${pr.number}${if (pr.draft) " · draft" else ""}",
                                style = MaterialTheme.typography.labelMedium,
                                color = MeshColors.accentStrong,
                            )
                        }
                    }
                }
            }
            if (members.isEmpty()) {
                Text(
                    "No nodes yet. Spawn one from the mesh page and it will report here.",
                    style = MaterialTheme.typography.bodySmall,
                    color = MeshColors.secondary,
                    modifier = Modifier.padding(8.dp),
                )
            }
        }
    }
}

@Composable
private fun RosterRow(
    selected: Boolean,
    glyph: @Composable () -> Unit,
    name: String,
    line: String,
    waiting: Boolean,
    age: String?,
    onClick: () -> Unit,
    onOpen: (() -> Unit)?,
) {
    Row(
        modifier = Modifier.fillMaxWidth().clip(MaterialTheme.shapes.small)
            .background(if (selected) MeshColors.cardHover else Color.Transparent)
            .selectable(selected = selected, role = Role.Button, onClick = onClick)
            .heightIn(min = 56.dp).padding(horizontal = 8.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Box(Modifier.size(24.dp), contentAlignment = Alignment.Center) { glyph() }
        Column(Modifier.weight(1f)) {
            Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                Text(name, style = MaterialTheme.typography.labelLarge, color = MeshColors.text, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f, fill = false))
                if (age != null) Text(age, style = MaterialTheme.typography.labelSmall, color = MeshColors.muted)
            }
            Text(line, style = MaterialTheme.typography.bodySmall, color = if (waiting) MeshColors.amberStrong else MeshColors.secondary, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        if (onOpen != null) {
            MeshTextButton(onClick = onOpen, contentPadding = PaddingValues(horizontal = 6.dp, vertical = 2.dp)) {
                Text("Terminal", style = MaterialTheme.typography.labelSmall, color = MeshColors.secondary)
            }
        }
    }
}
