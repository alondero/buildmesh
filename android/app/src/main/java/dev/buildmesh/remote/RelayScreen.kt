package dev.buildmesh.remote

import androidx.compose.foundation.background
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.isImeVisible
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.sizeIn
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.wrapContentHeight
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.Tune
import androidx.compose.material3.Button
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.compose.currentStateAsState
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put

private const val RELAY_PAGE = 200
private val SHORT_SCREEN = 480.dp

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun RelayScreen(
    relay: RelayController,
    world: RoutingWorld,
    places: RelayPlaces,
    links: RelayLinks,
    runCommand: (RelayCommand) -> String,
) {
    val state by relay.state.collectAsStateWithLifecycle()
    val composerFocus = remember { FocusRequester() }
    var now by remember { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(Unit) {
        while (true) {
            delay(30_000)
            now = System.currentTimeMillis()
        }
    }
    val desktopNow = state.desktopNow(maxOf(now, state.rollupReadAt))
    val meshFilter = state.view.meshFilter?.takeIf(places::hasMesh)

    BoxWithConstraints(Modifier.fillMaxSize().testTag("relay")) {
        val short = maxHeight < SHORT_SCREEN
        val layout = LocalWindowLayout.current
        val beside = maxWidth >= if (short) 560.dp else 760.dp
        val overviewWidth = layout.leadingPane(maxWidth * 0.4f, NavigationRailWidth)
        val overviewHeight = maxHeight * if (short) 0.25f else 0.4f
        val overview: @Composable (Modifier) -> Unit = { modifier ->
            RelayOverview(state, desktopNow, modifier, places, links, relay) { draft, focus ->
                relay.writeDraft(draft)
                if (focus) composerFocus.requestFocus()
            }
        }
        Column(Modifier.fillMaxSize().imePadding()) {
            if (!WindowInsets.isImeVisible) {
                RelayFilters(state, meshFilter, places, relay)
                if (!beside) {
                    overview(Modifier.fillMaxWidth().heightIn(max = overviewHeight))
                    if (relayHasOverview(state)) HorizontalDivider(color = MeshColors.borderSubtle)
                }
            }
            Row(Modifier.weight(1f)) {
                if (beside && relayHasOverview(state) && !(short && WindowInsets.isImeVisible)) {
                    overview(Modifier.width(overviewWidth).fillMaxHeight())
                    Box(Modifier.width(layout.paneGap(1.dp)).fillMaxHeight().background(MeshColors.borderSubtle))
                }
                RelayTimeline(state, meshFilter, places, links, relay, Modifier.weight(1f))
            }
            HorizontalDivider(color = MeshColors.borderSubtle)
            RelayComposer(state, world, relay, composerFocus, short, runCommand)
        }
    }
}

@Composable
private fun FilterChip(label: String, selected: Boolean, description: String = label, onClick: () -> Unit) {
    Box(
        Modifier.toggleable(selected, role = Role.Checkbox) { onClick() }.sizeIn(minWidth = 48.dp, minHeight = 48.dp)
            .semantics { contentDescription = description },
        contentAlignment = Alignment.Center,
    ) {
        Surface(
            color = if (selected) MeshColors.cardHover else Color.Transparent,
            shape = MaterialTheme.shapes.small,
            border = if (selected) BorderStroke(1.dp, MeshColors.borderStrong) else null,
        ) {
            Text(
                label,
                style = MaterialTheme.typography.labelMedium,
                color = if (selected) MeshColors.text else MeshColors.secondary,
                maxLines = 1,
                modifier = Modifier.padding(horizontal = 8.dp, vertical = 6.dp),
            )
        }
    }
}

@Composable
private fun RelayFilters(state: RelayState, meshFilter: Long?, places: RelayPlaces, relay: RelayController) {
    val kinds = state.view.kinds
    var menuOpen by remember { mutableStateOf(false) }
    val meshes = remember(state.messages, meshFilter, places) {
        (state.messages.mapNotNull { it.meshId } + listOfNotNull(meshFilter)).distinct()
            .map { it to places.meshName(it) }.sortedBy { it.second.lowercase() }
    }
    Row(Modifier.fillMaxWidth().padding(start = 8.dp), verticalAlignment = Alignment.CenterVertically) {
        Row(Modifier.weight(1f).horizontalScroll(rememberScrollState()).testTag("relay-filters")) {
            if (meshFilter != null) {
                val name = places.meshName(meshFilter)
                FilterChip("$name ✕", true, "Showing $name only. Show all Meshes") { relay.filterMesh(null) }
            }
            FilterChip("All", kinds.isEmpty()) { relay.showAllKinds() }
            RelayKind.entries.forEach { kind -> FilterChip(kind.label, kind in kinds) { relay.toggleKind(kind) } }
        }
        Box {
            IconButton(onClick = { menuOpen = true }) {
                Icon(Icons.Default.Tune, "Relay view options", tint = if (state.view.fullMessages || meshFilter != null) MeshColors.text else MeshColors.secondary)
            }
            DropdownMenu(menuOpen, onDismissRequest = { menuOpen = false }, containerColor = MeshColors.overlay) {
                ViewOption("Full messages", state.view.fullMessages) { relay.setFullMessages(!state.view.fullMessages); menuOpen = false }
                HorizontalDivider(color = MeshColors.borderSubtle)
                ViewOption("All Meshes", meshFilter == null) { relay.filterMesh(null); menuOpen = false }
                meshes.forEach { (id, name) -> ViewOption(name, meshFilter == id) { relay.filterMesh(id); menuOpen = false } }
            }
        }
    }
    HorizontalDivider(color = MeshColors.borderSubtle)
}

@Composable
private fun ViewOption(label: String, selected: Boolean, onClick: () -> Unit) {
    DropdownMenuItem(
        text = { Text(label, color = MeshColors.text) },
        onClick = onClick,
        trailingIcon = if (selected) ({ Icon(Icons.Default.Check, "On", tint = MeshColors.text) }) else null,
    )
}

@Composable
private fun RetryLine(message: String, tag: String, onRetry: () -> Unit) {
    FlowRow(
        Modifier.fillMaxWidth().testTag(tag).semantics { liveRegion = LiveRegionMode.Polite },
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        itemVerticalAlignment = Alignment.CenterVertically,
    ) {
        Text(message, style = MaterialTheme.typography.bodySmall, color = MeshColors.redStrong)
        MeshTextButton(onClick = onRetry) { Text("Retry") }
    }
}

private fun relayHasOverview(state: RelayState): Boolean = state.rollupError.isNotEmpty() ||
    state.rollup?.let { it.needsYou.isNotEmpty() || it.stalled.isNotEmpty() || it.working.isNotEmpty() } == true

@Composable
private fun RelayOverview(
    state: RelayState,
    now: Long,
    modifier: Modifier,
    places: RelayPlaces,
    links: RelayLinks,
    relay: RelayController,
    draft: (text: String, focus: Boolean) -> Unit,
) {
    val rollup = state.rollup
    if (!relayHasOverview(state)) return
    Column(
        modifier.verticalScroll(rememberScrollState())
            .padding(horizontal = 12.dp, vertical = 6.dp).testTag("relay-overview"),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        if (state.rollupError.isNotEmpty()) {
            val lead = if (rollup != null) "Showing the last known state: " else "Live fleet state is unavailable: "
            RetryLine(lead + state.rollupError, "relay-rollup-error", relay::load)
        }
        rollup?.needsYou?.forEach { UrgentCard(it, true, now, places, links, draft) }
        rollup?.stalled?.forEach { UrgentCard(it, false, now, places, links, draft) }
        if (rollup != null && rollup.working.isNotEmpty()) RelayWorking(state, rollup.working, now, places, links, relay::toggleWorking)
    }
}

@Composable
private fun CardAction(label: String, color: Color = MeshColors.text, onClick: () -> Unit) =
    ReplyChip(label, color, MeshColors.borderStrong, enabled = true, onClick = onClick)

@Composable
private fun UrgentCard(
    card: RollupCard,
    needsYou: Boolean,
    now: Long,
    places: RelayPlaces,
    links: RelayLinks,
    draft: (text: String, focus: Boolean) -> Unit,
) {
    val edge = places.meshColor(card.meshId)
    val runNode = places.runNode(card.runId, card.nodeId)
    var open by remember(card.key) { mutableStateOf(false) }
    Surface(
        color = if (needsYou) MeshColors.amber.copy(alpha = 0.10f) else MeshColors.card,
        shape = MaterialTheme.shapes.small,
        border = BorderStroke(1.dp, if (needsYou) MeshColors.attentionRing else MeshColors.borderSubtle),
        modifier = Modifier.fillMaxWidth().testTag("relay-card-${card.key}"),
    ) {
        Column(
            Modifier.drawBehind { drawRect(edge, size = Size(4.dp.toPx(), size.height)) }.padding(start = 12.dp, end = 8.dp, bottom = 4.dp),
        ) {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                RelayIcon(if (needsYou) RelayIconKind.Waiting else RelayIconKind.Quiet)
                RelaySource(places, links, card.meshId, Modifier.weight(1f), card.meshName, card.nodeId, card.nodeName)
                Column(horizontalAlignment = Alignment.End) {
                    if (needsYou) RelayChip(signalLabel(card.signal), MeshColors.amberStrong, MeshColors.amber.copy(alpha = 0.15f), MeshColors.attentionRing)
                    else RelayChip(signalLabel(card.signal), MeshColors.secondary, MeshColors.cardHover, MeshColors.borderDefault)
                    Text(formatUsageRelativeAge(card.sinceMs, now), style = MaterialTheme.typography.labelSmall, color = MeshColors.secondary)
                }
            }
            if (card.text.isNotEmpty()) {
                Text(
                    card.text,
                    style = MaterialTheme.typography.bodyMedium,
                    color = MeshColors.text,
                    maxLines = if (open) Int.MAX_VALUE else 3,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.fillMaxWidth().clickable(onClickLabel = if (open) "Show less" else "Show all of it") { open = !open }
                        .heightIn(min = 48.dp).wrapContentHeight(Alignment.CenterVertically),
                )
            }
            FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                if (needsYou) {
                    card.choices.forEach { choice -> CardAction(choice) { draft(answerDraft(card, choice), false) } }
                    if (card.nodeId != null && card.choices.isEmpty()) CardAction("Draft a reply") { draft(answerDraft(card, ""), true) }
                } else {
                    CardAction("✦ Ask Companion to diagnose", MeshColors.violetStrong) { draft(diagnosisDraft(card), false) }
                }
                if (places.node(card.nodeId) != null) CardAction("Open node") { links.openNode(checkNotNull(card.nodeId)) }
                else if (runNode != null) CardAction("Open run") { links.openNode(runNode) }
            }
        }
    }
}

@Composable
private fun RelayWorking(state: RelayState, working: List<RollupWork>, now: Long, places: RelayPlaces, links: RelayLinks, toggle: () -> Unit) {
    val open = state.view.workingOpen
    val updates = remember(open, state.messages) { if (open) latestUpdates(state.messages) else emptyMap() }
    TapTarget(toggle, Modifier.fillMaxWidth().testTag("relay-working").semantics { stateDescription = if (open) "Expanded" else "Collapsed" }) {
        Text("${if (open) "▾" else "▸"} ${working.size} working", style = MaterialTheme.typography.labelLarge, color = MeshColors.text)
    }
    if (!open) return
    working.forEach { work ->
        Row(Modifier.fillMaxWidth().testTag("relay-work-${work.key}"), horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
            WorkStatusGlyph(buildJsonObject { put("status", work.status) }, null)
            Column(Modifier.weight(1f)) {
                RelaySource(places, links, work.meshId, meshName = work.meshName, nodeId = work.nodeId ?: places.runNode(work.runId, null), name = work.name)
                val text = work.nodeId?.let(updates::get) ?: work.text
                if (text.isNotEmpty()) Text(text, style = MaterialTheme.typography.bodySmall, color = MeshColors.secondary, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
            Text("for ${formatElapsed(now - work.sinceMs)}", style = MaterialTheme.typography.labelSmall, color = MeshColors.secondary)
        }
    }
}

@Composable
private fun RelayTimeline(
    state: RelayState,
    meshFilter: Long?,
    places: RelayPlaces,
    links: RelayLinks,
    relay: RelayController,
    modifier: Modifier,
) {
    val scope = rememberCoroutineScope()
    val list = rememberLazyListState()
    val kinds = state.view.kinds
    val opened = remember { mutableStateListOf<String>() }
    var limit by remember { mutableIntStateOf(RELAY_PAGE) }
    var anchor by remember { mutableStateOf<String?>(null) }
    var following by rememberFollowing(list)
    var viewport by remember { mutableIntStateOf(0) }
    val matching = remember(state.messages, kinds, meshFilter) {
        state.messages.filter { matchesKinds(it, kinds) && (meshFilter == null || it.meshId == meshFilter) }
    }
    val rows = remember(matching, limit) { relayRows(matching.takeLast(limit)) }
    val earlier = matching.size > rows.size
    val offset = if (earlier) 1 else 0
    val decisions = remember(state.messages, state.task) { state.decisions() }
    val last = rows.lastOrNull()?.entry
    val lifecycle by LocalLifecycleOwner.current.lifecycle.currentStateAsState()
    val resumed = lifecycle.isAtLeast(Lifecycle.State.RESUMED)

    LaunchedEffect(last?.message?.id, last?.seq, kinds, meshFilter, state.view.fullMessages, viewport) {
        if (following && rows.isNotEmpty()) list.scrollToEndOf(offset + rows.lastIndex)
    }
    LaunchedEffect(limit) {
        val index = rows.indexOfFirst { it.entry.message.id == anchor }
        if (index >= 0) list.scrollToItem(offset + index)
        anchor = null
    }
    LaunchedEffect(state.messages.lastOrNull()?.message?.at, following, resumed) {
        if (following && resumed) relay.markRelayRead()
    }

    Column(modifier.fillMaxWidth()) {
        if (state.streamError.isNotEmpty()) {
            Box(Modifier.padding(horizontal = 12.dp)) {
                RetryLine("Relay could not load new messages: ${state.streamError}", "relay-stream-error", relay::load)
            }
        }
        Box(Modifier.weight(1f).fillMaxWidth()) {
            if (!state.loaded) CenterNote("Loading Relay…")
            else if (rows.isEmpty()) RelayEmpty(state.messages.isEmpty(), relay::showEverything)
            else LazyColumn(
                state = list,
                modifier = Modifier.fillMaxSize().onSizeChanged { viewport = it.height }.testTag("relay-timeline"),
                contentPadding = PaddingValues(horizontal = 8.dp, vertical = 8.dp),
            ) {
                if (earlier) item(key = "earlier") {
                    MeshTextButton(quiet = true, onClick = {
                        anchor = rows.first().entry.message.id
                        limit += RELAY_PAGE
                    }) { Text("Show earlier") }
                }
                itemsIndexed(rows, key = { _, row -> row.entry.message.id }) { _, row ->
                    val id = row.entry.message.id
                    Column {
                        if (row.newDay) DividerRow(dayLabel(row.entry.message.at), false)
                        RelayRow(
                            row, state, decisions,
                            open = id in opened,
                            onToggle = { if (!opened.remove(id)) opened.add(id) },
                            onDecide = relay::respondCompanion,
                            places = places,
                            links = links,
                        )
                    }
                }
            }
            if (!following && rows.isNotEmpty()) {
                Surface(
                    onClick = { scope.launch { list.scrollToEndOf(offset + rows.lastIndex); following = true } },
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
private fun RelayEmpty(nothingYet: Boolean, showEverything: () -> Unit) {
    Column(
        Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(16.dp).testTag("relay-empty"),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        if (nothingYet) {
            Text("Nothing has happened yet", style = MaterialTheme.typography.titleSmall, color = MeshColors.text)
            Text(
                "As agents work, this timeline shows what they report, the pull requests they merge, finished Circuit Runs, failures, and anything that needs you.",
                style = MaterialTheme.typography.bodyMedium, color = MeshColors.secondary,
            )
            Text("Ask Companion something below, or write @mesh/node to message a node directly.", style = MaterialTheme.typography.bodyMedium, color = MeshColors.secondary)
        } else {
            Text("Nothing matches these filters.", style = MaterialTheme.typography.bodyMedium, color = MeshColors.secondary)
            MeshTextButton(onClick = showEverything) { Text("Show everything") }
        }
    }
}

private fun liveStep(state: RelayState): String {
    val step = (state.task?.get("steps") as? JsonArray)?.lastOrNull() as? JsonPrimitive
    return step?.contentOrNull?.takeIf { it.isNotEmpty() } ?: "Starting"
}

@Composable
private fun CompanionBusyStrip(state: RelayState, onCancel: () -> Unit) {
    val confirming = state.task?.text("confirmation").orEmpty().isNotEmpty()
    Row(
        Modifier.fillMaxWidth().testTag("relay-companion-busy"),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text(
            "✦ Companion is ${if (confirming) "waiting for you to confirm an action" else "working"}: ${liveStep(state)}",
            style = MaterialTheme.typography.bodySmall,
            color = MeshColors.violetStrong,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f),
        )
        ReplyChip("Cancel task", MeshColors.text, MeshColors.borderDefault, enabled = !state.deciding, onClick = onCancel)
    }
}

@Composable
private fun CompanionBusyPrompt(onCancelAndSend: () -> Unit, onWait: () -> Unit) {
    Surface(
        color = MeshColors.amber.copy(alpha = 0.10f),
        shape = MaterialTheme.shapes.small,
        border = BorderStroke(1.dp, MeshColors.attentionRing),
        modifier = Modifier.fillMaxWidth().testTag("relay-busy-prompt").semantics { liveRegion = LiveRegionMode.Assertive },
    ) {
        Column(Modifier.padding(horizontal = 10.dp, vertical = 6.dp)) {
            Text("Companion is busy with another task, so this was not sent.", style = MaterialTheme.typography.bodySmall, color = MeshColors.text)
            FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Button(onClick = onCancelAndSend, colors = buildmeshButtonColors(), shape = MaterialTheme.shapes.small) { Text("Cancel & send") }
                ReplyChip("Keep waiting", MeshColors.text, MeshColors.borderDefault, enabled = true, onClick = onWait)
            }
        }
    }
}

@Composable
private fun MentionMenu(options: List<MentionOption>, onPick: (MentionOption) -> Unit) {
    Surface(
        color = MeshColors.overlay,
        shape = MaterialTheme.shapes.medium,
        border = BorderStroke(1.dp, MeshColors.borderDefault),
        modifier = Modifier.fillMaxWidth().testTag("relay-mention-menu"),
    ) {
        Column(Modifier.heightIn(max = 192.dp).verticalScroll(rememberScrollState())) {
            options.forEach { option ->
                Row(
                    Modifier.fillMaxWidth().clickable(role = Role.Button) { onPick(option) }.heightIn(min = 48.dp).padding(horizontal = 12.dp, vertical = 8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Text(option.label, style = MaterialTheme.typography.bodyMedium, color = MeshColors.text, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
                    Text(if (option.nodeId == null) "Mesh" else "Node", style = MaterialTheme.typography.labelSmall, color = MeshColors.muted)
                }
            }
        }
    }
}

@Composable
private fun RelayComposer(
    state: RelayState,
    world: RoutingWorld,
    relay: RelayController,
    focus: FocusRequester,
    short: Boolean,
    runCommand: (RelayCommand) -> String,
) {
    var field by remember { mutableStateOf(TextFieldValue(state.draft, TextRange(state.draft.length))) }
    var focused by remember { mutableStateOf(false) }
    LaunchedEffect(state.draftRevision) {
        if (field.text != state.draft) field = TextFieldValue(state.draft, TextRange(state.draft.length))
    }
    val route = remember(field.text, world) { routeComposer(field.text, world) }
    val trigger = if (focused && !state.sending) findMentionTrigger(field.text, field.selection.end) else null
    val options = remember(trigger?.query, world) {
        trigger?.query?.takeIf { query -> query.none(Char::isWhitespace) }?.let { mentionOptions(it, world) }.orEmpty()
    }

    Column(
        Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 6.dp).testTag("relay-composer-area"),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        if (state.companionBusy) CompanionBusyStrip(state, relay::cancelCompanion)
        if (state.busyPrompt) CompanionBusyPrompt({ relay.send(world, cancelRunning = true, runCommand) }, relay::keepWaiting)
        if (options.isNotEmpty() && trigger != null) {
            MentionMenu(options) { option ->
                val text = field.text.replaceRange(trigger.start, trigger.end, "${option.insert} ")
                field = TextFieldValue(text, TextRange(trigger.start + option.insert.length + 1))
                relay.editDraft(text)
            }
        }
        if (state.composerError.isNotEmpty()) {
            Text(
                state.composerError, style = MaterialTheme.typography.bodySmall, color = MeshColors.redStrong,
                modifier = Modifier.heightIn(max = 120.dp).verticalScroll(rememberScrollState()).testTag("relay-composer-error").semantics { liveRegion = LiveRegionMode.Assertive },
            )
        }
        if (state.composerNotice.isNotEmpty()) {
            Text(
                state.composerNotice, style = MaterialTheme.typography.bodySmall, color = MeshColors.secondary,
                modifier = Modifier.heightIn(max = 120.dp).verticalScroll(rememberScrollState()).testTag("relay-composer-notice"),
            )
        }
        val send: @Composable () -> Unit = {
            Button(
                onClick = { relay.send(world, runCommand = runCommand) },
                enabled = !state.sending && route != ComposerRoute.Empty,
                colors = buildmeshButtonColors(),
                shape = MaterialTheme.shapes.small,
            ) { Text(if (state.sending) "Sending…" else "Send") }
        }
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) { OutlinedTextField(
            value = field,
            onValueChange = { next ->
                val edited = next.text != field.text
                field = next
                if (edited) relay.editDraft(next.text)
            },
            enabled = !state.sending,
            placeholder = { Text("Ask Companion, @mesh, @mesh/node, or / for commands", style = MaterialTheme.typography.bodyMedium, color = MeshColors.muted) },
            minLines = if (short) 1 else 2,
            maxLines = if (short) 2 else 6,
            colors = buildmeshTextFieldColors(),
            shape = MaterialTheme.shapes.medium,
            modifier = Modifier.weight(1f).focusRequester(focus).onFocusChanged { focused = it.isFocused }
                .semantics { contentDescription = "Message Relay" }.testTag("relay-composer"),
        )
            if (short) send()
        }
        if (!short || route != ComposerRoute.Empty) Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Text(
                composerHint(route),
                style = MaterialTheme.typography.labelSmall,
                color = if (route is ComposerRoute.Error) MeshColors.amberStrong else MeshColors.secondary,
                maxLines = 4,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f).testTag("relay-composer-hint"),
            )
            if (!short) send()
        }
    }
}
