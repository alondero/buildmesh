package dev.buildmesh.remote

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.ExpandLess
import androidx.compose.material.icons.filled.ExpandMore
import androidx.compose.material.icons.outlined.Terminal
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.repeatOnLifecycle
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject

enum class NodeView(val label: String) { Uplink("Uplink"), Details("Details") }

private const val FILES_DELAY_MS = 150L

internal fun uplinkMoment(node: JsonObject, resourceRevision: Int): String {
    val lifecycle = node.objectAt("lifecycle")
    return listOf(node.text("status"), lifecycle?.text("kind").orEmpty(), lifecycle?.text("timestamp").orEmpty(), resourceRevision).joinToString("|")
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun NodeViewBar(view: NodeView, onView: (NodeView) -> Unit, terminal: () -> Unit) {
    if (LocalWindowLayout.current.short && WindowInsets.isImeVisible) return
    Column(Modifier.fillMaxWidth().background(MeshColors.surface), horizontalAlignment = Alignment.CenterHorizontally) {
        Row(
            Modifier.widthIn(max = ReadableWidth).fillMaxWidth().padding(horizontal = 12.dp, vertical = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Row(Modifier.weight(1f).selectableGroup(), horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                NodeView.entries.forEach { item ->
                    val selected = item == view
                    Box(
                        Modifier.clip(MaterialTheme.shapes.small).background(if (selected) MeshColors.cardHover else Color.Transparent)
                            .selectable(selected = selected, role = Role.Tab, onClick = { onView(item) })
                            .heightIn(min = 48.dp).padding(horizontal = 12.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        Text(item.label, style = MaterialTheme.typography.labelLarge, color = if (selected) MeshColors.text else MeshColors.secondary, maxLines = 1)
                    }
                }
            }
            TerminalButton("Terminal", terminal)
        }
        HorizontalDivider(color = MeshColors.borderDefault)
    }
}

@Composable
private fun TerminalButton(label: String, onClick: () -> Unit) {
    Button(
        onClick = onClick, colors = buildmeshTonalButtonColors(), shape = MaterialTheme.shapes.small,
        contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp), modifier = Modifier.heightIn(min = 48.dp),
    ) {
        Icon(Icons.Outlined.Terminal, null, Modifier.size(18.dp))
        Spacer(Modifier.width(6.dp))
        Text(label, maxLines = 1)
    }
}

@Composable
private fun rememberClock(ticking: Boolean): Long {
    val now by produceState(System.currentTimeMillis(), ticking) {
        while (ticking) {
            value = System.currentTimeMillis()
            delay(1_000)
        }
    }
    return now
}

@Composable
fun UplinkPane(node: JsonObject, vm: BuildmeshViewModel, terminal: () -> Unit, changes: () -> Unit, modifier: Modifier = Modifier) {
    val id = node.number("id")
    val uplinks = vm.uplinks
    val state by vm.state.collectAsStateWithLifecycle()
    val latest by uplinks.reading.collectAsStateWithLifecycle()
    val outboxes by uplinks.outboxes.collectAsStateWithLifecycle()
    val reading = latest.takeIf { it.nodeId == id } ?: UplinkReading(id)
    val outbox = outboxes[id] ?: UplinkOutbox()
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    LaunchedEffect(uplinks, id, lifecycle) {
        uplinks.open(id)
        lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) { uplinks.follow(id) }
    }
    val moment = uplinkMoment(node, state.resourceRevision)
    var readMoment by remember(id) { mutableStateOf(moment) }
    LaunchedEffect(id, moment) {
        if (moment == readMoment) return@LaunchedEffect
        readMoment = moment
        uplinks.refresh(whole = true)
    }
    val meta = reading.uplink?.meta
    val request = nodeInputRequest(node)
    val reply = rememberNodeReply(request, id, vm, state.busy)
    val notice = meta?.let { syncNotice(it.sync) }
    var height by remember { mutableIntStateOf(0) }
    val cardMaxHeight = if (height == 0) 240.dp else with(LocalDensity.current) { (height / 2).toDp() }
    Column(modifier.widthIn(max = ReadableWidth).fillMaxWidth().onSizeChanged { height = it.height }) {
        if (notice != null) SyncStrip(notice, terminal)
        if (terminalHasNoProcess(node)) NoProcessNotice(node, state) { vm.restartNode(id) }
        UplinkFeed(node, reading, outbox.pending, uplinks::loadEarlier, terminal.takeIf { notice == null }, changes, Modifier.weight(1f))
        outbox.panel?.let { panel ->
            vm.api?.let { api -> TerminalSection(panel, { uplinks.hidePanel(id) }, Modifier.weight(1f)) { TerminalPane(api, id, vm, embedded = true) } }
        }
        if (meta?.working == true && request == null) {
            WorkingFooter(meta, reading.readAt, enabled = !state.busy) {
                vm.action { it.sendKeys(id, STOP_SEQUENCE); uplinks.refresh() }
            }
        }
        SemanticTurnBand(request, reply, maxHeight = cardMaxHeight, onChoose = { uplinks.answer(id, it, request?.choices.orEmpty()) }, onTerminal = terminal)
        if (meta?.readOnly != null) ReadOnlyLine(meta.readOnly, terminal)
        else UplinkComposer(node, state, uplinks, outbox) { keys ->
            uplinks.openPanel(id)
            vm.action { it.sendKeys(id, keys) }
        }
    }
}

@Composable
private fun TerminalSection(panel: TerminalPanel, close: () -> Unit, modifier: Modifier, terminal: @Composable () -> Unit) {
    Column(modifier.fillMaxWidth().testTag("uplink-terminal")) {
        HorizontalDivider(color = MeshColors.borderStrong)
        Row(Modifier.fillMaxWidth().background(MeshColors.surface).padding(start = 16.dp, end = 4.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Text("Live terminal", style = MaterialTheme.typography.labelLarge, color = MeshColors.text)
            Text(panel.command.orEmpty(), style = MaterialTheme.typography.bodySmall, color = MeshColors.secondary, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
            MeshTextButton(quiet = true, onClick = close, modifier = Modifier.semantics { contentDescription = "Close the terminal panel" }) { Text("Close") }
        }
        Box(Modifier.weight(1f)) { terminal() }
    }
}

@Composable
private fun CommandMenu(matches: List<HarnessCommand>, grouped: Boolean, reading: Boolean, maxHeight: Dp, pick: (HarnessCommand) -> Unit, terminal: (() -> Unit)?) {
    Surface(color = MeshColors.overlay, shape = MaterialTheme.shapes.medium, border = BorderStroke(1.dp, MeshColors.borderDefault), modifier = Modifier.fillMaxWidth().testTag("uplink-commands")) {
        LazyColumn(Modifier.heightIn(max = maxHeight)) {
            if (reading) item { Text("Asking the agent for its commands…", style = MaterialTheme.typography.bodySmall, color = MeshColors.secondary, modifier = Modifier.padding(12.dp)) }
            itemsIndexed(matches, key = { _, command -> command.insert }) { index, command ->
                if (grouped && command.origin != matches.getOrNull(index - 1)?.origin) {
                    Text(command.origin.label, style = MaterialTheme.typography.labelMedium, color = MeshColors.secondary, modifier = Modifier.padding(start = 12.dp, top = 8.dp))
                }
                CommandRow(listOfNotNull(command.insert, command.arguments).joinToString(" "), command.description) { pick(command) }
            }
            if (terminal != null) item { CommandRow("All commands", "Opens the agent’s own menu in its terminal", terminal) }
        }
    }
}

@Composable
private fun CommandRow(title: String, description: String?, onClick: () -> Unit) {
    Column(Modifier.fillMaxWidth().clickable(role = Role.Button, onClick = onClick).heightIn(min = 48.dp).padding(horizontal = 12.dp, vertical = 8.dp), verticalArrangement = Arrangement.Center) {
        Text(title, style = MaterialTheme.typography.bodyMedium, color = MeshColors.text, maxLines = 2, overflow = TextOverflow.Ellipsis)
        if (description != null) Text(description, style = MaterialTheme.typography.bodySmall, color = MeshColors.secondary, maxLines = 2, overflow = TextOverflow.Ellipsis)
    }
}

@Composable
private fun SyncStrip(notice: String, terminal: () -> Unit) {
    Column(Modifier.fillMaxWidth().background(MeshColors.card).testTag("uplink-sync")) {
        Row(Modifier.padding(horizontal = 12.dp, vertical = 4.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Text(notice, style = MaterialTheme.typography.bodySmall, color = MeshColors.text, modifier = Modifier.weight(1f))
            OutlinedButton(colors = buildmeshSecondaryButtonColors(), shape = MaterialTheme.shapes.small, onClick = terminal) { Text("Switch to Terminal") }
        }
        HorizontalDivider(color = MeshColors.borderDefault)
    }
}

@Composable
private fun WorkingFooter(meta: UplinkMeta, readAt: Long, enabled: Boolean, stop: () -> Unit) {
    val now = rememberClock(ticking = true)
    Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp), verticalAlignment = Alignment.CenterVertically) {
        Text(workingLine(meta, now - readAt), style = MaterialTheme.typography.bodySmall, color = MeshColors.statusText("running"), modifier = Modifier.weight(1f).testTag("uplink-working"))
        MeshTextButton(quiet = true, enabled = enabled, onClick = stop, modifier = Modifier.semantics { contentDescription = "Stop the agent" }) { Text("Stop") }
    }
}

@Composable
private fun ReadOnlyLine(reason: String, terminal: () -> Unit) {
    Column(Modifier.fillMaxWidth().background(MeshColors.surface)) {
        HorizontalDivider(color = MeshColors.borderStrong)
        Row(Modifier.padding(horizontal = 16.dp, vertical = 8.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Text(reason, style = MaterialTheme.typography.bodyMedium, color = MeshColors.secondary, modifier = Modifier.weight(1f))
            TerminalButton("Open terminal", terminal)
        }
    }
}

@Composable
private fun UplinkNote(title: String?, message: String, terminal: (() -> Unit)?) {
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()), horizontalAlignment = Alignment.CenterHorizontally) {
        if (title == null) CenterNote(message) else CenterNote(title, message)
        if (terminal != null) TerminalButton("Open terminal", terminal)
    }
}

@Composable
private fun UplinkFeed(
    node: JsonObject, reading: UplinkReading, pending: List<PendingPrompt>, loadEarlier: () -> Unit,
    terminal: (() -> Unit)?, changes: () -> Unit, modifier: Modifier,
) {
    val id = node.number("id")
    val uplink = reading.uplink
    val entries = uplink?.entries.orEmpty()
    val working = uplink?.meta?.working == true
    val now = rememberClock(ticking = pending.isNotEmpty())
    val waiting = unsettledPrompts(pending, entries, working, now)
    if (entries.isEmpty() && waiting.isEmpty()) {
        Box(modifier.fillMaxWidth()) {
            when {
                uplink != null -> UplinkNote(null, glanceUnavailableCopy(uplink.meta.unavailable ?: "empty"), terminal)
                reading.error.isNotEmpty() -> UplinkNote("Could not read this conversation", reading.error, terminal)
                else -> UplinkNote(null, "Reading the conversation…", null)
            }
        }
        return
    }
    val list = key(id) { rememberLazyListState() }
    val scope = rememberCoroutineScope()
    var following by rememberFollowing(list, id)
    var viewport by remember { mutableIntStateOf(0) }
    var anchor by remember(id) { mutableStateOf<String?>(null) }
    val keys = remember(entries) { rowKeys(entries) }
    val offset = if (reading.canLoadEarlier) 1 else 0
    val last = offset + entries.size + waiting.size - 1
    LaunchedEffect(entries, waiting, viewport) { if (following) list.scrollToEndOf(last) }
    LaunchedEffect(uplink?.turns) {
        val index = anchor?.let(keys::indexOf) ?: -1
        if (index >= 0) list.scrollToItem(offset + index)
        anchor = null
    }
    val settleFollowing: () -> Unit = {
        scope.launch {
            repeat(2) { withFrameNanos { } }
            following = !list.canScrollForward
        }
    }
    Column(modifier.fillMaxWidth()) {
        if (reading.error.isNotEmpty()) {
            Text("Refresh failed; showing the last reading.", style = MaterialTheme.typography.bodySmall, color = MeshColors.secondary, modifier = Modifier.padding(horizontal = 16.dp, vertical = 4.dp))
        }
        Box(Modifier.weight(1f).fillMaxWidth()) {
            LazyColumn(
                state = list,
                modifier = Modifier.fillMaxSize().onSizeChanged { viewport = it.height }.testTag("uplink-feed"),
                contentPadding = PaddingValues(horizontal = 16.dp, vertical = 12.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                if (reading.canLoadEarlier) item(key = "earlier") {
                    MeshTextButton(quiet = true, enabled = !reading.loadingEarlier, onClick = {
                        anchor = keys.firstOrNull()
                        following = false
                        loadEarlier()
                    }) { Text(if (reading.loadingEarlier) "Loading…" else "Load earlier") }
                }
                itemsIndexed(entries, key = { index, _ -> keys[index] }) { index, entry ->
                    when (entry) {
                        is UplinkEntry.Prompt -> PromptBubble(entry.text)
                        is UplinkEntry.Reply -> SelectionContainer {
                            ChatMessageText(entry.text, basePathOf(node), githubUrl = null, onOpenPath = { changes() }, modifier = Modifier.fillMaxWidth())
                        }
                        is UplinkEntry.Work -> WorkRow(entry, doing = working && index == entries.lastIndex, settleFollowing)
                    }
                }
                itemsIndexed(waiting, key = { _, prompt -> "pending-${prompt.key}" }) { _, prompt ->
                    PromptBubble(prompt.text, when (prompt.state) {
                        PromptState.Sending -> "Sending…"
                        PromptState.Queued -> QUEUED_NOTE
                        PromptState.Unconfirmed -> UNCONFIRMED_NOTE
                        PromptState.Sent -> null
                    })
                }
            }
            if (!following && list.canScrollForward) {
                Surface(
                    onClick = { scope.launch { list.scrollToEndOf(last); following = true } },
                    color = MeshColors.card,
                    shape = MaterialTheme.shapes.small,
                    border = BorderStroke(1.dp, MeshColors.borderStrong),
                    modifier = Modifier.align(Alignment.BottomEnd).padding(8.dp),
                ) {
                    Text("Jump to latest", style = MaterialTheme.typography.labelMedium, color = MeshColors.text, modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp))
                }
            }
        }
    }
}

@Composable
private fun PromptBubble(text: String, note: String? = null) {
    Column(Modifier.fillMaxWidth().padding(start = 40.dp), horizontalAlignment = Alignment.End, verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Surface(color = MeshColors.cardHover, shape = MaterialTheme.shapes.medium, modifier = Modifier.semantics { contentDescription = "Your message" }) {
            SelectionContainer {
                Text(text, style = MaterialTheme.typography.bodyMedium, color = MeshColors.text, modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp))
            }
        }
        if (note != null) Text(note, style = MaterialTheme.typography.labelMedium, color = MeshColors.secondary)
    }
}

@Composable
private fun DisclosureRow(line: String, open: Boolean, onToggle: () -> Unit, maxLines: Int, modifier: Modifier = Modifier) {
    Row(
        modifier.fillMaxWidth().clickable(role = Role.Button, onClickLabel = if (open) "Collapse" else "Expand", onClick = onToggle)
            .semantics { stateDescription = if (open) "Expanded" else "Collapsed" }.heightIn(min = 48.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Text(line, style = MaterialTheme.typography.bodySmall, color = MeshColors.secondary, maxLines = maxLines, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f, fill = false))
        Icon(if (open) Icons.Default.ExpandLess else Icons.Default.ExpandMore, null, Modifier.size(18.dp), tint = MeshColors.secondary)
    }
}

@Composable
private fun WorkRow(entry: UplinkEntry.Work, doing: Boolean, onToggled: () -> Unit) {
    var open by rememberSaveable { mutableStateOf(false) }
    val current = entry.steps.lastOrNull()?.takeIf { doing }
    Column(Modifier.fillMaxWidth()) {
        DisclosureRow(current?.let { stepLine(it, doing = true) } ?: workSummary(entry.steps), open, { open = !open; onToggled() }, maxLines = 2)
        if (open) Column(Modifier.padding(start = 12.dp)) {
            entry.steps.forEachIndexed { index, step ->
                key(index) { StepRow(step, doing && index == entry.steps.lastIndex, onToggled) }
            }
        }
    }
}

@Composable
private fun StepRow(step: UplinkStep, doing: Boolean, onToggled: () -> Unit) {
    val line = stepLine(step, doing)
    if (step.diff == null && step.detail == null) {
        Box(Modifier.fillMaxWidth().heightIn(min = 32.dp), contentAlignment = Alignment.CenterStart) {
            Text(line, style = MaterialTheme.typography.bodySmall, color = MeshColors.secondary)
        }
        return
    }
    var open by rememberSaveable { mutableStateOf(false) }
    DisclosureRow(line, open, { open = !open; onToggled() }, maxLines = if (open) Int.MAX_VALUE else 3)
    if (!open) return
    Surface(color = MeshColors.input, shape = MaterialTheme.shapes.small, border = BorderStroke(1.dp, MeshColors.borderDefault), modifier = Modifier.fillMaxWidth().padding(bottom = 6.dp)) {
        SelectionContainer {
            Column(Modifier.padding(vertical = 6.dp)) {
                step.diff?.lines()?.forEach { StepText(it, diffLineKind(it)) }
                step.detail?.let { StepText(it, DiffLineKind.Plain) }
            }
        }
    }
}

@Composable
private fun StepText(text: String, kind: DiffLineKind) {
    val (tint, colour) = when (kind) {
        DiffLineKind.Added -> MeshColors.green.copy(alpha = 0.15f) to MeshColors.greenStrong
        DiffLineKind.Removed -> MeshColors.red.copy(alpha = 0.15f) to MeshColors.redStrong
        DiffLineKind.Plain -> Color.Transparent to MeshColors.text
    }
    Text(text, style = MaterialTheme.typography.bodySmall, fontFamily = FontFamily.Monospace, color = colour,
        modifier = Modifier.fillMaxWidth().background(tint).padding(horizontal = 8.dp, vertical = 1.dp))
}

@Composable
private fun UplinkComposer(node: JsonObject, state: RemoteState, uplinks: UplinkController, outbox: UplinkOutbox, openMenu: (String) -> Unit) {
    val id = node.number("id")
    val short = LocalWindowLayout.current.short
    var field by remember(id, outbox.draftRevision) { mutableStateOf(TextFieldValue(outbox.draft, TextRange(outbox.draft.length))) }
    var focused by remember { mutableStateOf(false) }
    val noProcess = terminalHasNoProcess(node)
    val mention = if (focused && field.selection.collapsed) fileMentionAt(field.text, field.selection.end) else null
    var files by remember(id) { mutableStateOf(emptyList<String>()) }
    LaunchedEffect(id, mention?.query) {
        if (mention == null) files = emptyList()
        else {
            delay(FILES_DELAY_MS)
            files = uplinks.files(id, mention.query)
        }
    }
    fun edit(text: String, caret: Int) {
        field = TextFieldValue(text, TextRange(caret))
        uplinks.typed(id, text)
    }
    fun pick(path: String) {
        val at = mention ?: return
        val (text, caret) = insertAt(field.text, at.start, field.selection.end, "@$path")
        edit(text, caret)
    }
    val focusManager = LocalFocusManager.current
    val composer = remember { FocusRequester() }
    val asked = if (focused && field.selection.collapsed && !noProcess) commandMentionAt(field.text, field.selection.end) else null
    LaunchedEffect(id, focused, asked != null) {
        if (focused && (asked != null || outbox.commands == null)) uplinks.loadCommands(id)
    }
    LaunchedEffect(outbox.panel != null) { if (outbox.panel != null) focusManager.clearFocus() }
    val commands = outbox.commands?.commands.orEmpty()
    val matches = asked?.let { matchingCommands(commands, it) }.orEmpty()
    val menuKeys = outbox.commands?.menuKeys.orEmpty()
    val offersMenu = asked != null && asked.opening && !asked.skillsOnly && menuKeys.isNotEmpty() && (matches.isNotEmpty() || asked.query.isEmpty())
    val asking = asked != null && outbox.commands == null
    fun startCommand() {
        if (asked != null) return
        val start = if (field.text.isBlank()) 0 else field.selection.end
        val text = field.text.ifBlank { "" }
        val lead = if (start > 0 && !text[start - 1].isWhitespace()) " " else ""
        edit(text.take(start) + lead + "/" + text.drop(start), start + lead.length + 1)
        composer.requestFocus()
    }
    Column(Modifier.fillMaxWidth().background(MeshColors.surface)) {
        HorizontalDivider(color = MeshColors.borderStrong)
        Column(Modifier.padding(horizontal = 12.dp, vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            if (outbox.error.isNotEmpty()) Text(outbox.error, style = MaterialTheme.typography.bodySmall, color = MeshColors.redStrong, modifier = Modifier.testTag("uplink-send-error"))
            if (mention != null && files.isNotEmpty()) {
                Surface(color = MeshColors.overlay, shape = MaterialTheme.shapes.medium, border = BorderStroke(1.dp, MeshColors.borderDefault), modifier = Modifier.fillMaxWidth().testTag("uplink-files")) {
                    Column(Modifier.heightIn(max = if (short) 96.dp else 200.dp).verticalScroll(rememberScrollState())) {
                        files.forEach { path ->
                            Box(Modifier.fillMaxWidth().clickable(role = Role.Button, onClickLabel = "Mention this file") { pick(path) }
                                .heightIn(min = 48.dp).padding(horizontal = 12.dp, vertical = 8.dp), contentAlignment = Alignment.CenterStart) {
                                Text(path, style = MaterialTheme.typography.bodyMedium, color = MeshColors.text, maxLines = 2, overflow = TextOverflow.StartEllipsis)
                            }
                        }
                    }
                }
            }
            if (asked != null && (matches.isNotEmpty() || offersMenu || asking)) {
                CommandMenu(
                    matches, grouped = asked.query.isEmpty(), reading = asking, maxHeight = if (short) 96.dp else 240.dp,
                    pick = { command ->
                        val (text, caret) = insertAt(field.text, asked.start, field.selection.end, command.insert)
                        edit(text, caret)
                    },
                    terminal = if (!offersMenu) null else ({
                        edit(field.text.removeRange(asked.start, field.selection.end), asked.start)
                        openMenu(menuKeys)
                    }),
                )
            }
            commandHint(field.text, commands)?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = MeshColors.secondary) }
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.Bottom) {
                MeshTextButton(quiet = true, enabled = !noProcess && !outbox.sending, onClick = ::startCommand, contentPadding = PaddingValues(0.dp),
                    modifier = Modifier.size(48.dp).semantics { contentDescription = "Commands and skills" }) { Text("/") }
                OutlinedTextField(
                    colors = buildmeshTextFieldColors(),
                    value = field,
                    onValueChange = { next ->
                        if (next.text != field.text) uplinks.typed(id, next.text)
                        field = next
                    },
                    label = { Text(if (noProcess) replyUnavailableText(node, state.providers) else "Message the agent") },
                    keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences),
                    minLines = 1,
                    maxLines = if (short) 2 else 6,
                    modifier = Modifier.weight(1f).focusRequester(composer).onFocusChanged { focused = it.isFocused }.testTag("uplink-composer"),
                )
                Button(
                    colors = buildmeshButtonColors(), shape = MaterialTheme.shapes.small,
                    enabled = field.text.isNotBlank() && !outbox.sending && !noProcess,
                    onClick = { uplinks.send(id) },
                    modifier = Modifier.heightIn(min = 48.dp),
                ) { Text("Send") }
            }
        }
    }
}
