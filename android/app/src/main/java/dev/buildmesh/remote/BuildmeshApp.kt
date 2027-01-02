package dev.buildmesh.remote

import android.Manifest
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.*
import androidx.compose.material3.*
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.zIndex
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanOptions
import kotlin.math.roundToInt
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.json.*

private enum class Destination(val label: String, val icon: ImageVector, val screen: String) {
    Agents("Agents", Icons.Default.Hub, "home"),
    Relay("Relay", Icons.Default.Sensors, "relay"),
    Capture("Capture", Icons.Default.Add, "capture"),
    Usage("Usage", Icons.Default.BarChart, "usage"),
}

private fun destinationOf(screen: String) = when (screen) {
    "home" -> Destination.Agents
    "relay" -> Destination.Relay
    "capture" -> Destination.Capture
    "usage" -> Destination.Usage
    else -> null
}

internal fun needsYouLabel(count: Int): String = "$count ${if (count == 1) "node needs" else "nodes need"} you"

@Composable
private fun DestinationIcon(target: Destination, needsYou: Int) = when {
    target == Destination.Capture -> Box(
        Modifier.width(44.dp).height(26.dp).clip(RoundedCornerShape(13.dp)).background(MeshColors.accentRest),
        contentAlignment = Alignment.Center,
    ) { Icon(target.icon, null, tint = MeshColors.onAccent) }
    target == Destination.Relay && needsYou > 0 -> BadgedBox(badge = {
        Badge(
            containerColor = MeshColors.amber,
            contentColor = MeshColors.onAccent,
            modifier = Modifier.testTag("relay-needs-you").semantics { contentDescription = needsYouLabel(needsYou) },
        ) { Text(if (needsYou > 99) "99+" else needsYou.toString()) }
    }) { Icon(target.icon, null) }
    else -> Icon(target.icon, null)
}

@Composable
fun BuildmeshApp(vm: BuildmeshViewModel, invitation: String = "", requestedNodeId: Long = 0L, onNodeRequestConsumed: () -> Unit = {},
    sharedText: String = "", onSharedTextConsumed: () -> Unit = {}) {
    val direction = LocalLayoutDirection.current
    val start = appWindowInsets.asPaddingValues().calculateStartPadding(direction)
    val hinge = rememberHinge()
    BoxWithConstraints(Modifier.fillMaxSize()) {
        CompositionLocalProvider(LocalWindowLayout provides windowLayout(maxWidth, maxHeight, if (direction == LayoutDirection.Rtl) hinge?.mirrored(maxWidth) else hinge, start)) {
            BuildmeshShell(vm, invitation, requestedNodeId, onNodeRequestConsumed, sharedText, onSharedTextConsumed)
        }
    }
}

private val AgentSteps = setOf("node", "terminal", "changes", "diff", "pr")
private val FullWidthScreens = AgentSteps + setOf("home", "relay")
private val ListPaneWidth = 340.dp

@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@Composable
private fun BuildmeshShell(vm: BuildmeshViewModel, invitation: String, requestedNodeId: Long, onNodeRequestConsumed: () -> Unit,
    sharedText: String, onSharedTextConsumed: () -> Unit) {
    val layout = LocalWindowLayout.current
    val wide = layout.wide
    val state by vm.state.collectAsStateWithLifecycle()
    var screen by rememberSaveable { mutableStateOf("home") }
    var meshId by rememberSaveable { mutableLongStateOf(0) }
    var scopeMesh by rememberSaveable { mutableLongStateOf(0) }
    var nodeId by rememberSaveable { mutableLongStateOf(0) }
    var pendingShare by rememberSaveable { mutableStateOf("") }
    var shares by rememberSaveable { mutableIntStateOf(0) }
    val home = rememberHomeListState()
    var closingBeside by rememberSaveable { mutableStateOf<Long?>(null) }
    val scope = rememberCoroutineScope()
    LaunchedEffect(state.draftNamespace) { if (state.draftNamespace.isNotEmpty()) home.belongTo(state.draftNamespace) }
    val terminalTools = remember { TerminalTools() }
    var launch by rememberSaveable { mutableStateOf("") }
    var file by rememberSaveable { mutableStateOf("") }
    var pendingNodeId by rememberSaveable { mutableLongStateOf(0L) }
    var jumpOrigin by rememberSaveable { mutableStateOf("home") }
    var promptsOrigin by rememberSaveable { mutableStateOf("home") }
    var focusIssue by rememberSaveable { mutableLongStateOf(0L) }
    var focusPull by rememberSaveable { mutableLongStateOf(0L) }
    var cameFromRelay by rememberSaveable { mutableStateOf(false) }
    var agentsFromRelay by rememberSaveable { mutableStateOf(false) }
    val relayState by vm.relay.state.collectAsStateWithLifecycle()
    // An agent lives in a mesh, so opening one also selects that mesh. Back then
    // lands on the mesh the agent belongs to, however the agent was reached
    // (a notification, the waiting deck, an issue, a new task).
    fun openNode(id: Long, next: String = "node") {
        nodeId = id
        state.nodes.firstOrNull { it.number("id") == id }?.number("mesh_id")?.takeIf { it > 0L }?.let {
            meshId = it
            if (scopeMesh != 0L) scopeMesh = it
        }
        screen = next
    }
    fun openCapture(id: Long, option: String) {
        meshId = id
        launch = option
        screen = "capture"
    }
    fun showDestination(target: Destination) {
        cameFromRelay = target == Destination.Relay
        agentsFromRelay = false
        screen = target.screen
    }
    fun chooseDestination(target: Destination) {
        if (target == Destination.Agents && screen == target.screen) scope.launch { home.list.animateScrollToItem(0) }
        showDestination(target)
    }
    fun openAgentsFromRelay() {
        showDestination(Destination.Agents)
        agentsFromRelay = true
    }
    LaunchedEffect(state.paired) { if (!state.paired) showDestination(Destination.Agents) }
    // A notification names the node it is about, so opening it lands on that
    // node. The request waits for the inventory before it navigates: an empty
    // node list before the first read means "not loaded yet", not "that node
    // is gone". The request is consumed so the same tap opens it again later.
    LaunchedEffect(requestedNodeId) {
        if (requestedNodeId <= 0L) return@LaunchedEffect
        pendingNodeId = requestedNodeId
        onNodeRequestConsumed()
    }
    LaunchedEffect(pendingNodeId, state.nodes, state.loaded, state.refreshing) {
        if (pendingNodeId <= 0L) return@LaunchedEffect
        val present = state.nodes.any { it.number("id") == pendingNodeId }
        if (present || (state.loaded && !state.refreshing)) {
            cameFromRelay = false
            agentsFromRelay = false
            openNode(pendingNodeId)
            pendingNodeId = 0L
        }
    }
    LaunchedEffect(sharedText) {
        if (sharedText.isEmpty()) return@LaunchedEffect
        pendingShare = sharedText
        onSharedTextConsumed()
    }
    LaunchedEffect(pendingShare, state.paired, state.draftNamespace) {
        if (pendingShare.isEmpty() || !state.paired || state.draftNamespace.isEmpty()) return@LaunchedEffect
        vm.saveDraft("capture", appendToDraft(vm.draft("capture"), pendingShare))
        pendingShare = ""
        shares++
        showDestination(Destination.Capture)
    }
    // Back climbs one step: detail screens return to the screen that opened
    // them, and an agent, a resource list or the mesh page return to the mesh.
    // Everything else is a destination, whose Back is the start destination.
    fun back() {
        if (screen == "home" && agentsFromRelay) {
            showDestination(Destination.Relay)
            return
        }
        screen = when (screen) {
            "terminal", "changes", "pr" -> "node"
            "diff" -> "changes"
            "jump" -> jumpOrigin
            "prompts" -> promptsOrigin
            else -> if (cameFromRelay && screen != "relay") "relay" else "home"
        }
        if (screen == "home") cameFromRelay = false
    }
    BackHandler(state.paired && (screen != "home" || agentsFromRelay)) { back() }
    val destination = destinationOf(screen)
    val listBeside = state.paired && layout.listBeside && screen in AgentSteps
    val showNavigation = state.paired && (destination != null || listBeside)
    val currentDestination = destination ?: if (cameFromRelay) Destination.Relay else Destination.Agents
    val showAppBar = state.paired && !(layout.short && WindowInsets.isImeVisible)
    val selectedMesh = state.meshes.firstOrNull { it.number("id") == meshId }
    val selected = state.nodes.firstOrNull { it.number("id") == nodeId }
    val snackbar = remember { SnackbarHostState() }
    fun openMeshStep(id: Long, target: String) {
        meshId = id
        focusIssue = 0
        focusPull = 0
        promptsOrigin = "home"
        screen = target
    }
    fun answerRequest(id: Long, sequence: String, onDone: (Boolean) -> Unit): Boolean =
        vm.action(onFailed = { onDone(false) }) { api -> api.sendKeys(id, sequence); onDone(true) }
    fun chooseAnswer(id: Long, choice: String) {
        vm.uplinks.answer(id, choice, state.nodes.firstOrNull { it.number("id") == id }?.let(::nodeInputRequest)?.choices.orEmpty())
        openNode(id)
    }
    fun reachAgent(id: Long, step: String) = openNode(id, step)
    if (screen != "capture" && screen != "prompts") StartedAgentEffect(vm) { openNode(it) }
    LaunchedEffect(state.notice) {
        if (state.notice.isNotEmpty()) { snackbar.showSnackbar(state.notice); vm.dismissError() }
    }
    // The five-second poll is not an event the user asked for, so it must not
    // drive the chrome: the bar belongs to the first load and to a read the
    // user requested (`vm.retry()`), not to every idle snapshot.
    val showProgress = state.busy || state.manualRefresh || (state.refreshing && !state.loaded)
    var pulling by remember { mutableStateOf(false) }
    LaunchedEffect(state.refreshing) { if (pulling && !state.refreshing) pulling = false }
    val insets = appWindowInsets
    Scaffold(
        contentWindowInsets = insets,
        topBar = {
            if (showAppBar) TopAppBar(
                expandedHeight = if (layout.short && LocalDensity.current.fontScale <= InlineLabelMaxFontScale) 48.dp else TopAppBarDefaults.TopAppBarExpandedHeight,
                windowInsets = insets.only(WindowInsetsSides.Horizontal + WindowInsetsSides.Top),
                title = {
                if (screen == "home") Column {
                    BuildmeshWordmark()
                    if (state.stale) StaleWorkspaceLine(state.lastReadAt)
                } else {
                    val title = when (screen) {
                        "node", "terminal" -> selected?.text("name") ?: "Agent Node"
                        "changes" -> "Changes"; "diff" -> file.substringAfterLast('/'); "pr" -> "Create pull request"
                        "chat" -> selectedMesh?.text("name") ?: "Channel"
                        "issues" -> "Issues"; "pulls" -> "Pull requests"; "archive" -> "Archive"; "capture" -> "Capture"; "prompts" -> "Prompts"; "relay" -> "Relay"
                        "connection" -> "Settings"; "usage" -> "Usage"; "jump" -> "Jump"; else -> "Buildmesh"
                    }
                    val statusLabel = if (screen == "node" && selected != null) nodeLabel(selected) else null
                    val subtitle = when (screen) {
                        "terminal" -> selected?.let { listOf(nodeProviderLabel(it, state.providers), it.text("branch")).filter(String::isNotBlank).joinToString(" · ") }
                        "changes", "diff", "pr" -> selected?.text("name")
                        "issues", "pulls", "archive" -> selectedMesh?.text("name")
                        else -> null
                    }
                    Column {
                        Text(title, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        if (state.stale) StaleWorkspaceLine(state.lastReadAt)
                        else if (statusLabel != null && selected != null) {
                            Text(statusLabel, style = MaterialTheme.typography.labelMedium, color = MeshColors.statusText(selected.text("status")), maxLines = 1, overflow = TextOverflow.Ellipsis)
                        } else if (!subtitle.isNullOrBlank()) {
                            Text(subtitle, style = MaterialTheme.typography.labelMedium, color = MeshColors.secondary, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        }
                    }
                }
            }, colors = TopAppBarDefaults.topAppBarColors(
                containerColor = MeshColors.surface, scrolledContainerColor = MeshColors.surface,
                navigationIconContentColor = MeshColors.secondary, actionIconContentColor = MeshColors.secondary,
            ),
                navigationIcon = {
                    if (destination == null) IconButton(onClick = ::back) { Icon(Icons.AutoMirrored.Filled.ArrowBack, "Back") }
                }, actions = {
                    if (screen == "terminal" && selected != null) MeshTextButton(onClick = { screen = "changes" }) { Text("Changes") }
                    if (screen in setOf("home", "relay", "capture")) IconButton(onClick = {
                        jumpOrigin = screen
                        screen = "jump"
                    }) { Icon(Icons.Default.Search, "Jump to mesh, issue, pull request or agent") }
                    if (screen == "home") IconButton(onClick = { screen = "connection" }) { Icon(Icons.Default.Settings, "Settings") }
                    if (screen == "terminal") TerminalMenu(terminalTools)
                    else IconButton(onClick = vm::retry) { Icon(Icons.Default.Refresh, "Refresh") }
                })
        },
        bottomBar = {
            if (showNavigation && !wide) NavigationBar(Modifier.testTag("bottom-navigation"), containerColor = MeshColors.surface, tonalElevation = 0.dp,
                windowInsets = insets.only(WindowInsetsSides.Horizontal + WindowInsetsSides.Bottom)) {
                Destination.entries.forEach { target ->
                    val capture = target == Destination.Capture
                    NavigationBarItem(selected = target == destination, colors = NavigationBarItemDefaults.colors(
                        selectedIconColor = if (capture) MeshColors.onAccent else MeshColors.text,
                        selectedTextColor = MeshColors.text,
                        indicatorColor = if (capture) Color.Transparent else MeshColors.cardHover,
                        unselectedIconColor = if (capture) MeshColors.onAccent else MeshColors.secondary,
                        unselectedTextColor = if (capture) MeshColors.text else MeshColors.secondary,
                    ), onClick = { chooseDestination(target) }, icon = { DestinationIcon(target, relayState.needsYou) }, label = { Text(target.label) })
                }
            }
        },
        snackbarHost = { SnackbarHost(snackbar) },
    ) { padding ->
        Row(Modifier.fillMaxSize().padding(padding).consumeWindowInsets(padding)) {
            if (showNavigation && wide) NavigationRail(Modifier.testTag("navigation-rail"), containerColor = MeshColors.surface,
                windowInsets = WindowInsets(0)) {
                Column(Modifier.verticalScroll(rememberScrollState())) {
                    Destination.entries.forEach { target ->
                        val capture = target == Destination.Capture
                        NavigationRailItem(selected = target == currentDestination, colors = NavigationRailItemDefaults.colors(
                            selectedIconColor = if (capture) MeshColors.onAccent else MeshColors.text,
                            selectedTextColor = MeshColors.text,
                            indicatorColor = if (capture) Color.Transparent else MeshColors.cardHover,
                            unselectedIconColor = if (capture) MeshColors.onAccent else MeshColors.secondary,
                            unselectedTextColor = if (capture) MeshColors.text else MeshColors.secondary,
                        ), onClick = { chooseDestination(target) }, icon = { DestinationIcon(target, relayState.needsYou) }, label = { Text(target.label) })
                    }
                }
            }
            if (listBeside) {
                AgentsHome(state, scopeMesh, orderedMeshes(state), { openNode(it) }, ::openMeshStep, ::openCapture, closeNode = vm::closeNode, onRequestClose = { closingBeside = it }, home = home,
                    onChoose = ::chooseAnswer, answer = ::answerRequest, selectedNode = nodeId, onReachAgent = ::reachAgent,
                    modifier = Modifier.width(layout.leadingPane(ListPaneWidth, NavigationRailWidth)).fillMaxHeight().testTag("agent-list-pane"))
                Box(Modifier.width(layout.paneGap(1.dp)).fillMaxHeight().background(MeshColors.borderStrong))
            }
            CloseAgentDialog(state, closingBeside, { closingBeside = null }) { id ->
                vm.closeNode(id) { if (id == nodeId) screen = if (cameFromRelay) "relay" else "home" }
            }
            Column(Modifier.weight(1f).fillMaxHeight()) {
                if (state.error.isNotEmpty()) ErrorBanner(state.error, vm::dismissError)
                Box(Modifier.fillMaxWidth().height(0.dp).zIndex(1f)) {
                    if (showProgress) LinearProgressIndicator(Modifier.fillMaxWidth().wrapContentHeight(Alignment.Top, unbounded = true))
                }
                if (state.restoring) Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) { CircularProgressIndicator() }
                else if (!state.paired) Box(Modifier.fillMaxSize(), contentAlignment = Alignment.TopCenter) {
                    Box(Modifier.widthIn(max = 520.dp)) { PairScreen(invitation, state.busy, vm::pair) }
                }
                else DesktopStateBoundary(state.draftNamespace) {
                    val homeState = rememberSaveableStateHolder()
                    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.TopCenter) { Box(
                        if (screen in FullWidthScreens) Modifier.fillMaxSize() else Modifier.widthIn(max = ReadableWidth).fillMaxSize(),
                    ) { when (screen) {
                        // Pull-to-refresh is the phone's own gesture for a list the
                        // user is staring at; the app-bar action stays as the
                        // recovery affordance the error notice points at.
                        "home" -> PullToRefreshBox(
                            isRefreshing = pulling,
                            // The gesture owns its own indicator, so this read is not
                            // marked manual: only a started read spins, and only
                            // until it lands.
                            onRefresh = { if (vm.refresh()) pulling = true },
                            modifier = Modifier.fillMaxSize(),
                        ) {
                            homeState.SaveableStateProvider("home") {
                                Dashboard(state, scopeMesh, { scopeMesh = it; if (it != 0L) meshId = it }, { openNode(it) }, ::openMeshStep, ::openCapture,
                                    closeNode = { id -> vm.closeNode(id) },
                                    split = wide,
                                    onReachAgent = ::reachAgent,
                                    home = home,
                                    answer = ::answerRequest,
                                    onChoose = ::chooseAnswer)
                            }
                        }
                        "node" -> if (selected != null) NodeScreen(selected, vm, { screen = "terminal" }, { screen = "changes" }, { screen = "pr" }, { id -> nodeId = id; screen = "terminal" }, onClosed = { screen = if (cameFromRelay) "relay" else "home" })
                            else CenterNote(message = "This node is no longer available.")
                        "terminal" -> vm.api?.let { TerminalPane(it, nodeId, vm, terminalTools) }
                        "changes" -> vm.api?.let { ChangesScreen(it, nodeId, vm, { file = it; screen = "diff" }) }
                        "diff" -> vm.api?.let { DiffScreen(it, nodeId, file, vm) }
                        "relay" -> Box(Modifier.fillMaxSize()) {
                            val world = remember(state.meshes, state.nodes) { routingWorld(state.meshes, state.nodes) }
                            val places = remember(state.meshes, state.nodes, state.circuitRuns) { RelayPlaces(state.meshes, state.nodes, state.circuitRuns) }
                            fun openChannel(id: Long) { meshId = id; screen = "chat" }
                            fun openLiveNode(id: Long) {
                                if (places.node(id) != null) openNode(id) else vm.notice("That node is no longer available.")
                            }
                            fun runCommand(command: RelayCommand): String {
                                when (command) {
                                    RelayCommand.Help -> return RELAY_COMMANDS.joinToString("\n") { (usage, does) -> "$usage: $does" }
                                    RelayCommand.Workspace -> openAgentsFromRelay()
                                    is RelayCommand.Channel -> openChannel(command.meshId)
                                    is RelayCommand.Open -> if (command.nodeId != null) openNode(command.nodeId) else {
                                        meshId = command.meshId
                                        scopeMesh = command.meshId
                                        openAgentsFromRelay()
                                    }
                                    is RelayCommand.Spawn -> {
                                        if (command.prompt != null) {
                                            check(vm.draft("capture").isBlank()) { "Capture already holds an unsent prompt. Send or clear it first." }
                                            vm.saveDraft("capture", command.prompt)
                                        }
                                        openCapture(command.meshId, "")
                                    }
                                }
                                return ""
                            }
                            RelayScreen(vm.relay, world, places, RelayLinks(
                                openNode = ::openLiveNode,
                                openChanges = { id -> openNode(id, "changes") },
                                openChannel = ::openChannel,
                                openBuildmeshLink = { link, id ->
                                    if (link == GRID_LINK) {
                                        if (id != null) { meshId = id; scopeMesh = id }
                                        openAgentsFromRelay()
                                    } else openLiveNode(nodeIdFromLink(link))
                                },
                            ), ::runCommand)
                        }
                        "capture" -> key(shares) {
                            TaskScreen(state, vm, meshId, { meshId = it }, launch, { launch = it }, { id -> openNode(id) },
                                openPrompts = { promptsOrigin = "capture"; screen = "prompts" })
                        }
                        "prompts" -> vm.api?.let {
                            PromptsScreen(it, state, vm, meshId, { id -> meshId = id }, customise = { body ->
                                vm.saveDraft("capture", body)
                                if (promptsOrigin == "home") launch = ""
                                screen = "capture"
                            }, openNode = { id -> openNode(id) })
                        }
                        "issues", "archive" -> vm.api?.let { ResourceScreen(it, meshId, screen, state, vm, { id -> openNode(id) }, if (screen == "issues") focusIssue else 0L) }
                        "pulls" -> vm.api?.let { PullRequestsScreen(it, meshId, vm, { id -> openNode(id) }, focusPull.takeIf { n -> n > 0L }) }
                        "chat" -> vm.api?.let { api ->
                            Box(Modifier.fillMaxSize()) {
                                MeshChatScreen(api, meshId, state.nodes.filter { node -> node.number("mesh_id") == meshId }, vm,
                                    { id -> openNode(id) }, { id -> openNode(id, "changes") })
                            }
                        }
                        "usage" -> vm.api?.let { UsageScreen(it, vm) }
                        "pr" -> if (selected != null) vm.api?.let { CreatePrScreen(it, selected.number("mesh_id"), nodeId, vm) }
                            else CenterNote(message = "This node is no longer available.")
                        "connection" -> ConnectionScreen(state.origin, vm, {
                            meshId = 0; scopeMesh = 0; nodeId = 0; showDestination(Destination.Agents)
                        })
                        "jump" -> vm.api?.let { api ->
                            JumpScreen(
                                api,
                                state,
                                vm,
                                openNode = { id -> openNode(id) },
                                openMesh = { id ->
                                    meshId = id
                                    focusIssue = 0
                                    focusPull = 0
                                    scopeMesh = id
                                    showDestination(Destination.Agents)
                                },
                                openIssue = { id, number ->
                                    meshId = id
                                    focusIssue = number
                                    focusPull = 0
                                    screen = "issues"
                                },
                                openPull = { id, number ->
                                    meshId = id
                                    focusIssue = 0
                                    focusPull = number
                                    screen = "pulls"
                                },
                            )
                        }
                    } } }
                }
            }
        }
    }
}

internal fun staleWorkspaceCopy(lastReadAt: Long, now: Long, brief: Boolean = false): String = when {
    lastReadAt <= 0L -> "Desktop unreachable"
    brief -> "Unreachable · ${formatElapsed(now - lastReadAt).substringBefore(' ')} ago"
    else -> "Desktop unreachable · updated ${formatElapsed(now - lastReadAt)} ago"
}

@Composable
private fun NoMeshesNote(state: RemoteState) = when {
    state.stale -> CenterNote("Your desktop is not answering", "Agents appear here as soon as it does.")
    state.refreshing || (!state.loaded && state.error.isEmpty()) -> CenterNote(message = "Loading agents…")
    !state.loaded -> CenterNote("Your agents could not be loaded", "The message above says what went wrong.")
    else -> CenterNote("No meshes yet", "Add a repository in the desktop app and its meshes appear here.")
}

@Composable
fun StaleWorkspaceLine(lastReadAt: Long) {
    val fontScale = LocalDensity.current.fontScale
    var brief by remember(lastReadAt, fontScale) { mutableStateOf(false) }
    var now by remember { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(lastReadAt) {
        while (lastReadAt > 0L) {
            now = System.currentTimeMillis()
            delay(1_000)
        }
    }
    Text(
        staleWorkspaceCopy(lastReadAt, now, brief),
        onTextLayout = { if (it.isLineEllipsized(0)) brief = true },
        style = MaterialTheme.typography.labelMedium,
        color = MeshColors.amberStrong,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
        modifier = Modifier.testTag("stale-workspace"),
    )
}

@Composable
fun DesktopStateBoundary(identity: String, content: @Composable () -> Unit) {
    key(identity) { content() }
}

@Composable
fun ErrorBanner(message: String, dismiss: () -> Unit) {
    Surface(color = MaterialTheme.colorScheme.errorContainer) {
        Row(Modifier.fillMaxWidth().padding(12.dp), verticalAlignment = Alignment.CenterVertically) {
            Text(message, modifier = Modifier.weight(1f), color = MaterialTheme.colorScheme.onErrorContainer)
            IconButton(onClick = dismiss) { Icon(Icons.Default.Close, "Dismiss error") }
        }
    }
}

@Composable
fun PairScreen(invitation: String, busy: Boolean, pair: (String, String) -> Unit) {
    // A scanned QR is not redelivered after a rotation: MainActivity clears the
    // intent it arrived on, so `invitation` reads empty in the recreated
    // activity. Save the field or rotating wipes the pairing URL.
    var url by rememberSaveable { mutableStateOf(invitation) }
    var fingerprint by rememberSaveable { mutableStateOf("") }
    LaunchedEffect(invitation) { if (invitation.isNotEmpty()) url = invitation }
    val scanner = rememberLauncherForActivityResult(ScanContract()) { result -> result.contents?.let { url = it } }
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).imePadding().padding(24.dp), verticalArrangement = Arrangement.spacedBy(18.dp)) {
        Spacer(Modifier.height(28.dp))
        BuildmeshWordmark(markSize = 64.dp)
        Text("Your agents, wherever you are.", color = MeshColors.secondary)
        Text("On your desktop, enable Settings → Remote Access. Connect to the same network or VPN, then scan the pairing QR code.")
        Button(colors = buildmeshButtonColors(), shape = MaterialTheme.shapes.small, enabled = !busy, onClick = {
            scanner.launch(ScanOptions().setDesiredBarcodeFormats(ScanOptions.QR_CODE).setPrompt("Scan the Buildmesh pairing QR").setBeepEnabled(false).setOrientationLocked(false))
        }, modifier = Modifier.fillMaxWidth()) { Icon(Icons.Default.QrCodeScanner, null); Spacer(Modifier.width(8.dp)); Text("Scan pairing QR") }
        OutlinedTextField(colors = buildmeshTextFieldColors(), value = url, onValueChange = { url = it }, label = { Text("Pairing URL") }, supportingText = { Text("Or paste the complete URL, including #pair=…") }, modifier = Modifier.fillMaxWidth(), maxLines = 4, enabled = !busy)
        if (!url.contains("&ca=")) OutlinedTextField(colors = buildmeshTextFieldColors(), value = fingerprint, onValueChange = { fingerprint = it }, label = { Text("Root CA SHA-256 fingerprint") }, supportingText = { Text("For older desktops, copy this from Remote Access → Certificate.") }, modifier = Modifier.fillMaxWidth(), maxLines = 3, enabled = !busy)
        Button(colors = buildmeshButtonColors(), shape = MaterialTheme.shapes.small, enabled = !busy && url.isNotBlank(), onClick = { pair(url, fingerprint) }, modifier = Modifier.fillMaxWidth()) { Text(if (busy) "Pairing…" else "Pair with desktop") }
        Text("Invitations expire after five minutes and work once. Your paired device can be revoked from the desktop.", style = MaterialTheme.typography.bodySmall, color = MeshColors.secondary)
    }
}

// Match Sidebar.tsx: open nodes determine the band; both bands keep saved mesh order.
private fun orderedMeshes(state: RemoteState): List<JsonObject> {
    val populated = state.nodes.filter { it.text("status") != "archived" }.map { it.number("mesh_id") }.toSet()
    val (active, inactive) = state.meshes.partition { it.number("id") in populated }
    return active + inactive
}

@Composable
fun Dashboard(state: RemoteState, meshId: Long, selectMesh: (Long) -> Unit, openNode: (Long) -> Unit, openMesh: (Long, String) -> Unit,
    openCapture: (Long, String) -> Unit,
    closeNode: ((Long) -> Unit)? = null,
    split: Boolean = false,
    onReachAgent: ((nodeId: Long, step: String) -> Unit)? = null,
    home: HomeListState = rememberHomeListState(),
    onChoose: (nodeId: Long, choice: String) -> Unit = { _, _ -> },
    answer: (nodeId: Long, sequence: String, onDone: (accepted: Boolean) -> Unit) -> Boolean = { _, _, _ -> false }) {
    var closingId by rememberSaveable { mutableStateOf<Long?>(null) }
    if (closeNode != null) CloseAgentDialog(state, closingId, { closingId = null }, closeNode)
    val openNodes = state.nodes.filter { it.text("status") != "archived" }
    val nodesByMesh = openNodes.groupBy { it.number("mesh_id") }
    val meshes = orderedMeshes(state)
    val layout = LocalWindowLayout.current
    Row(Modifier.fillMaxSize()) {
        if (split) {
            MeshDirectory(meshes, nodesByMesh, state, meshId, selectMesh,
                Modifier.width(layout.leadingPane(if (layout.listBeside) 280.dp else 220.dp, NavigationRailWidth)).fillMaxHeight())
            Box(Modifier.width(layout.paneGap(1.dp)).fillMaxHeight().background(MeshColors.borderStrong))
        }
        AgentsHome(state, if (split) meshId else 0L, meshes, openNode, openMesh, openCapture, closeNode, { closingId = it }, home, onChoose, answer,
            Modifier.weight(1f).fillMaxHeight(), onReachAgent = onReachAgent)
    }
}

@Composable
private fun CloseAgentDialog(state: RemoteState, id: Long?, dismiss: () -> Unit, close: (Long) -> Unit) {
    val closing = state.nodes.firstOrNull { it.number("id") == id && it.text("status") != "archived" } ?: return
    MeshAlertDialog(
        onDismissRequest = dismiss,
        title = { Text("Close ${closing.text("name")}?") },
        text = { Text("Stop this agent and remove it from Work? Its worktree and files will be kept.") },
        confirmButton = { MeshTextButton(enabled = !state.busy, onClick = {
            dismiss()
            close(closing.number("id"))
        }) { Text("Close agent", color = MeshColors.redStrong) } },
        dismissButton = { MeshTextButton(quiet = true, onClick = dismiss) { Text("Cancel") } },
    )
}

@Composable
private fun AgentsHome(
    workspace: RemoteState,
    scopeMesh: Long,
    allMeshes: List<JsonObject>,
    openNode: (Long) -> Unit,
    openMesh: (Long, String) -> Unit,
    openCapture: (Long, String) -> Unit,
    closeNode: ((Long) -> Unit)?,
    onRequestClose: (Long) -> Unit,
    home: HomeListState,
    onChoose: (nodeId: Long, choice: String) -> Unit,
    answer: (nodeId: Long, sequence: String, onDone: (accepted: Boolean) -> Unit) -> Boolean,
    modifier: Modifier = Modifier,
    selectedNode: Long = 0L,
    onReachAgent: ((nodeId: Long, step: String) -> Unit)? = null,
) {
    val scoped = allMeshes.any { it.number("id") == scopeMesh }
    val meshes = if (scoped) allMeshes.filter { it.number("id") == scopeMesh } else allMeshes
    val state = if (scoped) workspace.copy(nodes = workspace.nodes.filter { it.number("mesh_id") == scopeMesh }) else workspace
    val list = home.list
    var pressed by remember { mutableStateOf<JsonObject?>(null) }
    val hold: ((JsonObject) -> Unit)? = if (onReachAgent == null) null else ({ pressed = it })
    var filter by home::filter
    var query by home::query
    var actionsMesh by remember { mutableStateOf<JsonObject?>(null) }
    val glyphMotion = rememberWorkGlyphMotion()
    val openNodes = state.nodes.filter { it.text("status") != "archived" }
    val allActivities = remember(state.nodes, state.circuitOwnerships) { workActivities(state.nodes, state.circuitOwnerships) }
    val pairedIds = allActivities.filter { it.members.size > 1 }.flatMap { it.members }.map { it.number("id") }.toSet()
    val problemNodes = openNodes.filter { it.text("status") in setOf("error", "lost") }
    val problemIds = problemNodes.map { it.number("id") }.toSet()
    val circuitNodes = openNodes.filter { node ->
        val id = node.number("id")
        id !in problemIds && node.text("status") != "awaiting_input" &&
            state.circuitRuns.any { it.node_id == id && it.needs_you.isNotEmpty() }
    }
    val attentionIds = openNodes.filter { node ->
        val id = node.number("id")
        id in problemIds || node.text("status") == "awaiting_input" ||
            state.circuitRuns.any { it.node_id == id && it.needs_you.isNotEmpty() }
    }.map { it.number("id") }.toSet()
    val attentionCount = attentionIds.size
    val runningCount = openNodes.count { it.text("status") == "running" }
    val q = query.trim()
    val searching = q.isNotEmpty()
    val narrowed = searching || filter != HomeFilter.All
    val showAttention = !searching && filter != HomeFilter.Running
    fun meshNameOf(node: JsonObject): String? =
        meshes.firstOrNull { it.number("id") == node.number("mesh_id") }?.text("name")
    fun matches(node: JsonObject): Boolean {
        val textMatches = q.isEmpty() || listOf(node.text("name"), node.text("branch"), meshNameOf(node).orEmpty())
            .any { it.contains(q, ignoreCase = true) }
        val filterMatches = when (filter) {
            HomeFilter.All -> true
            HomeFilter.NeedYou -> node.number("id") in attentionIds
            HomeFilter.Running -> node.text("status") == "running"
        }
        return textMatches && filterMatches
    }
    val matchedActivities = if (narrowed) allActivities.filter { activity -> activity.members.any(::matches) } else allActivities
    val sectionActivities = when {
        narrowed && filter == HomeFilter.NeedYou && !searching -> matchedActivities.filter { it.members.size > 1 }
        narrowed -> matchedActivities
        else -> matchedActivities.filter { activity -> activity.members.size > 1 || activity.members.any { it.number("id") !in attentionIds } }
    }
    val showMeshes = searching || filter != HomeFilter.NeedYou || sectionActivities.isNotEmpty()
    val activitiesByMesh = sectionActivities.groupBy { it.root.number("mesh_id") }
    val anyMatch = openNodes.any(::matches)
    val emptyNote = narrowed && !anyMatch
    val showAttentionSections = showAttention && (problemNodes.any { it.number("id") !in pairedIds } || circuitNodes.any { it.number("id") !in pairedIds } || waitingForInput(openNodes.filter { it.number("id") !in pairedIds }).isNotEmpty())
    val meshSections = if (narrowed) meshes.filter { activitiesByMesh.containsKey(it.number("id")) } else meshes
    val terminalLaunch = launchOptions(state.providers, needsPrompt = false, includeUnavailable = true)
        .firstOrNull { it.text("harness_id") == "terminal" }?.text("id").orEmpty()
    BoxWithConstraints(modifier) {
    val labelled = maxWidth >= SpawnLabelMinWidth && LocalDensity.current.fontScale <= InlineLabelMaxFontScale
    LazyColumn(Modifier.fillMaxSize(), state = list, contentPadding = PaddingValues(start = 12.dp, top = 8.dp, end = 12.dp, bottom = 24.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp)) {
        if (meshes.isEmpty()) {
            item {
                NoMeshesNote(state)
            }
        } else {
            item(key = "summary-strip") {
                Box(Modifier.padding(horizontal = 4.dp)) {
                    SummaryStrip(attentionCount, runningCount, openNodes.size, filter, { filter = it })
                }
            }
            item(key = "agents-search") {
                SearchField(query, { query = it }, placeholder = "Search agents, meshes, branches…",
                    modifier = Modifier.fillMaxWidth().padding(horizontal = 4.dp).testTag("agents-search"))
            }
            if (emptyNote) item(key = "empty-note") {
                if (filter == HomeFilter.NeedYou && !searching) {
                    CenterNote("Nothing needs you right now", "New requests and problems appear here as they arrive.")
                } else {
                    CenterNote("No agents match", "Try another search or filter.")
                }
            }
            if (showAttentionSections) {
                val sectionProblems = problemNodes.filter { it.number("id") !in pairedIds }
                if (sectionProblems.isNotEmpty()) {
                    item(key = "problems-heading") { SectionHeading("Check these first", color = MeshColors.redStrong) }
                    items(sectionProblems, key = { "problem-${it.number("id")}" }) { node ->
                        Column(Modifier.fillMaxWidth()) {
                            WorkActivityRows(WorkActivity(node, listOf(node)), state, glyphMotion, openNode, closeNode = null, meshName = meshNameOf(node), selectedNode = selectedNode, onHold = hold)
                            Text(
                                "Agent reported an error. Open details to investigate.",
                                style = MaterialTheme.typography.bodySmall,
                                color = MeshColors.secondary,
                                modifier = Modifier.padding(start = 12.dp, end = 12.dp, bottom = 6.dp),
                            )
                        }
                    }
                }
                val sectionCircuit = circuitNodes.filter { it.number("id") !in pairedIds }
                if (sectionCircuit.isNotEmpty()) {
                    item(key = "circuit-heading") { SectionHeading("Circuit Runs need you", color = MeshColors.amberStrong) }
                    items(sectionCircuit, key = { "circuit-${it.number("id")}" }) { node ->
                        WorkActivityRows(WorkActivity(node, listOf(node)), state, glyphMotion, openNode, closeNode = null, meshName = meshNameOf(node), selectedNode = selectedNode, onHold = hold)
                    }
                }
                val deckScope = openNodes.filter { it.number("id") !in pairedIds }
                if (waitingForInput(deckScope).isNotEmpty()) {
                    item(key = "attention-deck") {
                        AttentionDeck(deckScope, state.meshes, state.providers, state.busy, openNode, onChoose, answer)
                    }
                }
            }
            if (showMeshes && !emptyNote) {
                meshSections.forEach { mesh ->
                    val id = mesh.number("id")
                    val meshActivities = activitiesByMesh[id].orEmpty()
                    item(key = "mesh-heading-$id") {
                        SectionHeading(
                            mesh.text("name"),
                            modifier = Modifier.testTag("mesh-heading-$id"),
                            swatch = meshSwatchColor(id, mesh.text("color").ifEmpty { null }),
                            actions = {
                                SpawnSplitButton(
                                    meshDefaultName(mesh, state.providers),
                                    launchOptions(state.providers, needsPrompt = false, includeUnavailable = true),
                                    "a new agent in ${mesh.text("name")}",
                                    !state.busy,
                                    { openCapture(id, "") },
                                    { openCapture(id, it.text("id")) },
                                    compact = true,
                                    compactLabel = "New agent".takeIf { labelled },
                                )
                                IconButton(onClick = { actionsMesh = mesh }, modifier = Modifier.size(48.dp)) {
                                    Icon(Icons.Default.MoreVert, contentDescription = "More actions for ${mesh.text("name")}")
                                }
                            },
                        )
                    }
                    if (meshActivities.isEmpty()) {
                        if (!narrowed) item(key = "mesh-note-$id") {
                            Text(
                                when {
                                    state.refreshing && !state.loaded -> "Loading agents…"
                                    openNodes.any { it.number("mesh_id") == id } -> "No other agents in this mesh"
                                    else -> "No agents yet"
                                },
                                style = MaterialTheme.typography.bodySmall,
                                color = MeshColors.muted,
                                modifier = Modifier.padding(start = 12.dp, end = 12.dp, bottom = 8.dp),
                            )
                        }
                    } else {
                        items(meshActivities, key = { "activity-$id-${it.root.number("id")}" }) { activity ->
                            WorkActivityRows(activity, state, glyphMotion, openNode, closeNode?.let { { closed -> onRequestClose(closed) } },
                                selectedNode = selectedNode, onHold = hold)
                        }
                    }
                }
            }
        }
    }
    }
    pressed?.let { node ->
        val id = node.number("id")
        NodeActionsSheet(node, onDismiss = { pressed = null },
            onReach = { step -> pressed = null; onReachAgent?.invoke(id, step) },
            onClose = closeNode?.takeIf { !state.busy }?.let { { pressed = null; onRequestClose(id) } })
    }
    actionsMesh?.let { mesh ->
        val id = mesh.number("id")
        MeshActionsSheet(
            mesh = mesh,
            onDismiss = { actionsMesh = null },
            onNewBlankNode = terminalLaunch.takeIf { it.isNotEmpty() }?.let {
                {
                    actionsMesh = null
                    openCapture(id, terminalLaunch)
                }
            },
            onOpenPrompts = { actionsMesh = null; openMesh(id, "prompts") },
            onOpenChannel = { actionsMesh = null; openMesh(id, "chat") },
            onOpenPulls = { actionsMesh = null; openMesh(id, "pulls") },
            onOpenIssues = { actionsMesh = null; openMesh(id, "issues") },
            onOpenArchive = { actionsMesh = null; openMesh(id, "archive") },
        )
    }
}

private val SpawnLabelMinWidth = 480.dp

@Composable
private fun MeshDirectory(
    meshes: List<JsonObject>,
    nodesByMesh: Map<Long, List<JsonObject>>,
    state: RemoteState,
    selectedMeshId: Long,
    selectMesh: (Long) -> Unit,
    modifier: Modifier = Modifier,
) {
    val all = meshes.none { it.number("id") == selectedMeshId }
    LazyColumn(modifier.testTag("mesh-directory"), contentPadding = PaddingValues(horizontal = 12.dp, vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp)) {
        if (meshes.isNotEmpty()) item(key = "all-meshes") {
            DirectoryCard(all, "View work in every mesh", { selectMesh(0L) }) {
                Text("All meshes", style = MaterialTheme.typography.titleMedium, color = MeshColors.text)
            }
        }
        items(meshes, key = { "mesh-${it.number("id")}" }) { mesh ->
            val members = nodesByMesh[mesh.number("id")].orEmpty()
            val id = mesh.number("id")
            DirectoryCard(id == selectedMeshId, "View work in ${mesh.text("name")}", { selectMesh(id) }) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Box(Modifier.width(4.dp).height(16.dp).clip(RoundedCornerShape(2.dp)).background(meshSwatchColor(id, mesh.text("color").ifEmpty { null })))
                    Text(mesh.text("name"), style = MaterialTheme.typography.titleMedium,
                        color = if (members.isEmpty()) MeshColors.muted else MeshColors.text,
                        maxLines = 2, overflow = TextOverflow.Ellipsis)
                }
                MeshActivitySummary(members)
            }
        }
        if (meshes.isEmpty()) item {
            NoMeshesNote(state)
        }
    }
}

@Composable
private fun DirectoryCard(selected: Boolean, action: String, onClick: () -> Unit, content: @Composable ColumnScope.() -> Unit) {
    Card(colors = CardDefaults.cardColors(containerColor = if (selected) MeshColors.selection else MeshColors.card)) {
        Column(
            Modifier.fillMaxWidth().clickable(role = Role.Button, onClickLabel = action, onClick = onClick)
                .semantics { this.selected = selected }
                .heightIn(min = 48.dp).padding(horizontal = 12.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(4.dp, Alignment.CenterVertically),
            content = content,
        )
    }
}

@Composable
private fun MeshActivitySummary(nodes: List<JsonObject>) {
    val count = nodes.size
    val summary = if (count == 0) "No agents yet" else
        "$count agent${if (count == 1) "" else "s"}: ${nodes.joinToString(", ") { nodeLabel(it) }}"
    Row(Modifier.fillMaxWidth().semantics(mergeDescendants = true) { contentDescription = summary },
        horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
        if (count == 0) Text("No agents yet", style = MaterialTheme.typography.bodySmall, color = MeshColors.muted)
        else {
            FlowRow(Modifier.weight(1f, fill = false), horizontalArrangement = Arrangement.spacedBy(3.dp),
                verticalArrangement = Arrangement.spacedBy(3.dp)) {
                nodes.forEach { node ->
                    Box(Modifier.size(6.dp).background(MeshColors.status(node.text("status")), CircleShape))
                }
            }
            Text("$count", style = MaterialTheme.typography.bodySmall, color = MeshColors.secondary)
        }
    }
}

@Composable
fun <T> Selector(label: String, choices: List<Pair<T, String>>, value: T, onChange: (T) -> Unit, enabled: Boolean = true) {
    var expanded by remember { mutableStateOf(false) }
    Box(Modifier.fillMaxWidth()) {
        OutlinedButton(colors = buildmeshSelectorColors(), border = buildmeshSelectorBorder(), shape = MaterialTheme.shapes.small, enabled = enabled, onClick = { expanded = true }, modifier = Modifier.fillMaxWidth()) {
            Text("$label: ${choices.firstOrNull { it.first == value }?.second ?: "Choose"}", modifier = Modifier.weight(1f))
            Icon(Icons.Default.ExpandMore, null)
        }
        MeshDropdownMenu(expanded = expanded, onDismissRequest = { expanded = false }) {
            choices.forEach { (id, name) -> DropdownMenuItem(enabled = enabled, text = { Text(name) },
                trailingIcon = if (id == value) ({ Icon(Icons.Default.Check, null) }) else null,
                modifier = Modifier.semantics { selected = id == value },
                onClick = { expanded = false; onChange(id) }) }
        }
    }
}

@Composable
fun ConnectionScreen(origin: String, vm: BuildmeshViewModel, onForgot: () -> Unit) {
    var confirm by remember { mutableStateOf(false) }
    val context = LocalContext.current
    var watching by remember { mutableStateOf(AgentWatchService.isEnabled(context)) }
    var refused by remember { mutableStateOf(false) }
    val askForNotices = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted) {
            AgentWatchService.setEnabled(context, true)
            watching = true
            refused = false
        } else {
            refused = true
        }
    }
    fun watch(enabled: Boolean) {
        if (!enabled) {
            AgentWatchService.setEnabled(context, false)
            watching = false
            refused = false
            return
        }
        if (!AgentNotifications.allowed(context)) {
            askForNotices.launch(Manifest.permission.POST_NOTIFICATIONS)
            return
        }
        AgentWatchService.setEnabled(context, true)
        watching = true
        refused = false
    }
    val display = LocalDisplaySettings.current
    val updateDisplay = LocalDisplaySettingsController.current
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(24.dp), verticalArrangement = Arrangement.spacedBy(16.dp)) {
        SectionHeading("Paired desktop", inset = false)
        Text(origin, color = MeshColors.secondary)
        Text("Your device session is encrypted on this phone. To revoke access, remove this device in the desktop's Authorized Devices settings.")
        Button(colors = buildmeshButtonColors(), shape = MaterialTheme.shapes.small, onClick = vm::refresh) { Text("Retry connection") }
        OutlinedButton(colors = buildmeshSecondaryButtonColors(), shape = MaterialTheme.shapes.small, onClick = { confirm = true }) { Text("Forget this desktop") }
        HorizontalDivider()
        SectionHeading("Appearance", inset = false)
        Selector(
            "Theme",
            listOf(
                ThemeChoice.System to "System",
                ThemeChoice.Light to "Light",
                ThemeChoice.Dark to "Dark",
            ),
            display.theme,
            { updateDisplay(display.copy(theme = it)) },
        )
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Text("Text size", modifier = Modifier.weight(1f))
            Text("${display.textScalePercent}%")
        }
        Slider(
            value = display.textScalePercent.toFloat(),
            onValueChange = {
                val snapped = ((it / TEXT_SCALE_STEP).roundToInt() * TEXT_SCALE_STEP).coerceIn(TEXT_SCALE_MIN, TEXT_SCALE_MAX)
                if (snapped != display.textScalePercent) updateDisplay(display.copy(textScalePercent = snapped))
            },
            valueRange = TEXT_SCALE_MIN.toFloat()..TEXT_SCALE_MAX.toFloat(),
            steps = 4,
            modifier = Modifier.fillMaxWidth().testTag("settings-text-size").semantics { contentDescription = "Text size" },
        )
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                Text("Reduce motion")
                Text("Stops pulses, sheet entrances and other interface animations.", style = MaterialTheme.typography.bodySmall, color = MeshColors.secondary)
            }
            Switch(
                checked = display.reducedMotion,
                onCheckedChange = { updateDisplay(display.copy(reducedMotion = it)) },
                modifier = Modifier.semantics { contentDescription = "Reduce motion" },
            )
        }
        HorizontalDivider()
        SectionHeading("Background notifications", inset = false)
        Text(
            "Keep this phone listening to the desktop while the app is closed, so an agent that asks a question or requests permission reaches you. Turning it off stops the background connection.",
            color = MeshColors.secondary,
        )
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Text(if (watching) "On" else "Off", modifier = Modifier.weight(1f))
            Switch(checked = watching, onCheckedChange = { watch(it) })
        }
        if (refused) {
            Text(
                "Buildmesh needs permission to post notifications before it can tell you about an agent.",
                color = MeshColors.secondary,
            )
        }
    }
    if (confirm) MeshAlertDialog(onDismissRequest = { confirm = false }, title = { Text("Forget this desktop?") }, text = { Text("You'll need a fresh invitation to connect again. Revoke this device on the desktop to remove its authorization there too.") },
        confirmButton = { MeshTextButton(onClick = { vm.forget(); onForgot() }) { Text("Forget", color = MeshColors.redStrong) } }, dismissButton = { MeshTextButton(quiet = true, onClick = { confirm = false }) { Text("Cancel") } })
}
